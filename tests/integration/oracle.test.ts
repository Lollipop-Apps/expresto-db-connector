/**
 * Oracle integration suite (roadmap P2, criteria 2-5): runs the full
 * contract against a live Oracle Database in thin mode - named and
 * positional binds, IN/OUT/INOUT via outBinds, executeMany array DML,
 * live error mapping with preserved vendor codes, pool/transaction
 * visibility and metadata normalization.
 *
 * Target resolution and skip semantics: tests/harness/config.ts and
 * docs/testing.md. Without DBCONN_ORACLE_* the suite skips cleanly with
 * a printed reason; CI never connects. The suite is repeatable: schema
 * objects are dropped and recreated around the run, so it can execute
 * twice back-to-back on the same instance with identical results.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import oracledb from 'oracledb';
import { createOracleAdapter } from '../../src/adapters/oracle';
import type { OracleAdapter } from '../../src/adapters/oracle';
import { createConnection } from '../../src/connection';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { isConnectorError } from '../../src/errors';
import type { ConnectorError } from '../../src/errors';
import type { Connection } from '../../src/types';
import { resolveTarget } from '../harness/config';
import { captureError, tryExecute } from '../harness/live-suite';

const { target, skipReason } = resolveTarget('oracle');

if (skipReason !== undefined) {
  console.log(`[db-connector] oracle: integration suite skipped (${skipReason})`);
}

/** Schema objects owned by this suite (dropped in beforeAll and afterAll). */
const TABLE = 'dbconn_p2_probe';
const META = 'dbconn_p2_meta';
const PROC = 'dbconn_p2_testproc';

/** Oracle codes meaning "object does not exist" for drop-before-create. */
const MISSING_CODES = ['ORA-00942', 'ORA-04043'];

describe.skipIf(target === undefined)('integration: oracle (thin mode)', () => {
  let adapter: OracleAdapter;
  let conn: Connection;

  /** Drop-tolerant DDL on this suite's connection (shared harness guard). */
  const dropTolerant = (sql: string): Promise<void> => tryExecute(conn, sql, MISSING_CODES);

  async function countRows(id: number): Promise<number> {
    const result = await conn.execute(
      `SELECT COUNT(*) AS c FROM ${TABLE} WHERE id = :id`,
      { id },
    );
    return Number((result.rows?.[0] as unknown[])[0]);
  }

  beforeAll(async () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    const pw = target.password;
    adapter = createOracleAdapter({
      host: target.host,
      port: target.port,
      service: target.database,
      user: target.user,
      password: pw,
      pool: { min: 1, max: 4 },
    });
    conn = createConnection(adapter);
    await dropTolerant(`DROP TABLE ${TABLE}`);
    await dropTolerant(`DROP TABLE ${META}`);
    await dropTolerant(`DROP PROCEDURE ${PROC}`);
    await conn.execute(
      `CREATE TABLE ${TABLE} (id NUMBER(6) NOT NULL CONSTRAINT ${TABLE}_pk PRIMARY KEY, name VARCHAR2(50))`,
    );
    await conn.execute(
      `CREATE TABLE ${META} (n_num NUMBER, n_prec NUMBER(10,2), v_str VARCHAR2(64), d_date DATE, ts_stamp TIMESTAMP, c_lob CLOB, n_req NUMBER(5) NOT NULL)`,
    );
    await conn.execute(
      `CREATE OR REPLACE PROCEDURE ${PROC} (p_in IN VARCHAR2, p_io IN OUT VARCHAR2, p_out OUT NUMBER) AS BEGIN p_io := p_in || p_io; p_out := 101; END;`,
    );
  }, 120000);

  afterAll(async () => {
    if (adapter === undefined) return;
    try {
      await dropTolerant(`DROP TABLE ${TABLE}`);
      await dropTolerant(`DROP TABLE ${META}`);
      await dropTolerant(`DROP PROCEDURE ${PROC}`);
    } finally {
      await adapter.close();
    }
  }, 120000);

  it('roundtrips SELECT 1 in thin mode and exposes the pinned matrix', async () => {
    const result = await conn.execute('SELECT 1 AS n FROM DUAL');
    expect(result.rows?.[0]).toEqual([1]);
    expect(result.rowCount).toBe(1);
    expect(conn.capabilities).toBe(CAPABILITY_MATRIX.oracle);
    expect(conn.capabilities.packageIntrospection).toBe(false);
  });

  it('roundtrips named IN binds (short form) through the core connection', async () => {
    const insert = await conn.execute(
      `INSERT INTO ${TABLE} (id, name) VALUES (:id, :name)`,
      { id: 1, name: 'one' },
    );
    expect(insert.rowCount).toBe(1);
    const select = await conn.execute(
      `SELECT name FROM ${TABLE} WHERE id = :id`,
      { id: 1 },
    );
    expect(select.rows).toEqual([['one']]);
  });

  it('roundtrips positional IN binds by appearance order', async () => {
    const insert = await conn.execute(
      `INSERT INTO ${TABLE} (id, name) VALUES (:1, :2)`,
      [2, 'two'],
    );
    expect(insert.rowCount).toBe(1);
    const select = await conn.execute(
      `SELECT name FROM ${TABLE} WHERE id = :1`,
      [2],
    );
    expect(select.rows).toEqual([['two']]);
  });

  it('returns named OUT and INOUT results via outBinds', async () => {
    const result = await conn.execute(
      `BEGIN ${PROC}(:i, :io, :o); END;`,
      {
        i: 'Chris',
        io: { val: 'Jones', dir: 'inout', type: 'string', maxSize: 100 },
        o: { dir: 'out', type: 'number' },
      },
    );
    expect(result.outBinds).toEqual({ io: 'ChrisJones', o: 101 });
  });

  it('warns (out-default-type) when an OUT bind declares no type', async () => {
    const warnings: string[] = [];
    const off = conn.on('warning', (payload) => {
      if (payload.code === 'out-default-type') warnings.push(payload.bindName ?? '');
    });
    try {
      const result = await conn.execute('BEGIN :o := \'text\'; END;', {
        o: { dir: 'out' },
      });
      expect(result.outBinds).toEqual({ o: 'text' });
    } finally {
      off();
    }
    expect(warnings).toEqual(['o']);
  });

  it('keys positional OUT results by the 1-based placeholder slot', async () => {
    const result = await conn.execute(
      `BEGIN ${PROC}(:1, :2, :3); END;`,
      [
        'Chris',
        { val: 'Jones', dir: 'inout', type: 'string', maxSize: 100 },
        { dir: 'out', type: 'number' },
      ],
    );
    expect(result.outBinds).toEqual({ '2': 'ChrisJones', '3': 101 });
  });

  it('executes array DML via the unified executeMany (native batch)', async () => {
    // Vendor fact (oracledb 26 thin, live): executeMany reports per-row
    // counts only when the caller asks for them (dmlRowCounts option,
    // off by default for performance). The contract keeps dmlRowCounts
    // optional - "where the vendor reports them" (docs/contract.md) -
    // so this live suite opts in through the sanctioned vendorOptions
    // passthrough, which doubles as the batch-path passthrough proof.
    const result = await conn.executeMany(
      `INSERT INTO ${TABLE} (id, name) VALUES (:id, :name)`,
      [
        { id: 10, name: 'ten' },
        { id: 11, name: 'eleven' },
        { id: 12, name: 'twelve' },
      ],
      { vendorOptions: { dmlRowCounts: true } },
    );
    expect(result.rowCount).toBe(3);
    expect(result.dmlRowCounts).toEqual([1, 1, 1]);
    for (const id of [10, 11, 12]) {
      expect(await countRows(id)).toBe(1);
    }
  });

  it('collects per-row batchErrors with preserved vendor codes and rowIndex', async () => {
    await conn.execute(`INSERT INTO ${TABLE} (id, name) VALUES (20, 'twenty')`);
    const result = await conn.executeMany(
      `INSERT INTO ${TABLE} (id, name) VALUES (:id, :name)`,
      [
        { id: 20, name: 'dupe' },
        { id: 21, name: 'twenty-one' },
      ],
      { perRowErrors: true },
    );
    expect(result.batchErrors ?? []).toHaveLength(1);
    expect(result.batchErrors?.[0]).toMatchObject({ code: 'vendor-error', vendorCode: 'ORA-00001', rowIndex: 0 });
    // the vendor reports the failing iteration as `offset` on the raw error
    expect((result.batchErrors?.[0]?.cause as { offset?: number }).offset).toBe(0);
    expect(await countRows(21)).toBe(1); // the good row landed (connector committed it)
    await conn.execute(`DELETE FROM ${TABLE} WHERE id IN (20, 21)`);
  });

  it('maps a missing table to vendor-error with vendorCode and sqlState preserved', async () => {
    const error = await captureError(() =>
      conn.execute('SELECT * FROM dbconn_p2_does_not_exist'),
    );
    expect(error.code).toBe('vendor-error');
    expect(error.vendorCode).toBe('ORA-00942');
    expect(error.sqlState).toBe('42S02');
    expect(error.cause).toBeInstanceOf(Error);
  });

  it('maps a bind type conflict to vendor-error with the vendor code preserved', async () => {
    const error = await captureError(() =>
      conn.execute(`INSERT INTO ${TABLE} (id, name) VALUES (:id, :name)`, {
        id: { val: 'not_a_number', type: 'number' },
        name: 'conflict',
      }),
    );
    expect(error.code).toBe('vendor-error');
    // thin mode rejects client-side (NJS-011) or the server rejects the
    // conversion (ORA-01722); both spellings must preserve the exact code
    expect(['NJS-011', 'ORA-01722']).toContain(error.vendorCode);
    expect(error.cause).toBeInstanceOf(Error);
  });

  it('maps constraint violations (unique, not-null) with preserved codes', async () => {
    await conn.execute(`INSERT INTO ${TABLE} (id, name) VALUES (30, 'thirty')`);
    const unique = await captureError(() =>
      conn.execute(`INSERT INTO ${TABLE} (id, name) VALUES (30, 'again')`),
    );
    expect(unique.vendorCode).toBe('ORA-00001');
    expect(unique.sqlState).toBe('23000');
    const notNull = await captureError(() =>
      conn.execute(`INSERT INTO ${META} (n_num, n_req) VALUES (1, NULL)`),
    );
    expect(notNull.vendorCode).toBe('ORA-01400');
    expect(notNull.sqlState).toBe('23502');
    await conn.execute(`DELETE FROM ${TABLE} WHERE id = 30`);
  });

  it('emits the wrapped error on the connection error event', async () => {
    const seen: ConnectorError[] = [];
    const off = conn.on('error', (payload) => {
      if (isConnectorError(payload.error)) seen.push(payload.error);
    });
    try {
      await captureError(() => conn.execute('SELECT * FROM dbconn_p2_does_not_exist'));
    } finally {
      off();
    }
    expect(seen.map((error) => error.vendorCode)).toContain('ORA-00942');
  });

  it('shows committed rows to a second session and hides rolled-back ones', async () => {
    // commit path: invisible while held, visible after commit
    await conn.execute(
      `INSERT INTO ${TABLE} (id, name) VALUES (:id, :name)`,
      { id: 40, name: 'committed' },
      { autoCommit: false },
    );
    expect(adapter.connectionsInUse()).toBe(1); // transaction session held
    expect(await countRows(40)).toBe(0); // read from a DIFFERENT pooled session
    await adapter.commit();
    expect(await countRows(40)).toBe(1);
    expect(adapter.connectionsInUse()).toBe(0); // released after commit

    // rollback path: never visible anywhere
    await conn.execute(
      `INSERT INTO ${TABLE} (id, name) VALUES (:id, :name)`,
      { id: 41, name: 'rolled-back' },
      { autoCommit: false },
    );
    await adapter.rollback();
    expect(await countRows(41)).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0);

    await conn.execute(`DELETE FROM ${TABLE} WHERE id = 40`);
  });

  it('normalizes result.metaData field-wise across NUMBER, VARCHAR2, DATE, TIMESTAMP and CLOB', async () => {
    const result = await conn.execute(`SELECT * FROM ${META} WHERE n_req = :id`, { id: -1 });
    const meta = result.metaData ?? [];
    const byName = Object.fromEntries(meta.map((column) => [column.name, column]));
    expect(meta.map((column) => column.name)).toEqual([
      'N_NUM', 'N_PREC', 'V_STR', 'D_DATE', 'TS_STAMP', 'C_LOB', 'N_REQ',
    ]);

    expect(byName['N_NUM']).toMatchObject({ dbTypeName: 'NUMBER', nullable: true });
    expect(typeof byName['N_NUM']?.precision).toBe('number');
    expect(byName['N_PREC']).toMatchObject({ dbTypeName: 'NUMBER', nullable: true, precision: 10, scale: 2 });
    expect(byName['V_STR']).toMatchObject({ dbTypeName: 'VARCHAR2', nullable: true });
    expect((byName['V_STR']?.vendorType as { byteSize?: number }).byteSize).toBe(64);
    expect(byName['D_DATE']).toMatchObject({ dbTypeName: 'DATE', nullable: true });
    expect(byName['TS_STAMP']).toMatchObject({ dbTypeName: 'TIMESTAMP', nullable: true });
    expect(byName['C_LOB']).toMatchObject({ dbTypeName: 'CLOB', nullable: true });
    expect(byName['N_REQ']).toMatchObject({ dbTypeName: 'NUMBER', nullable: false });
    // the unfiltered vendor descriptor rides along for every column (P7 passthrough)
    for (const column of meta) {
      expect(column.vendorType).toBeDefined();
      // P7: the raw vendor type value (dbType code) passes through unfiltered
      expect(column.vendorValue).toBeDefined();
    }
    // P7: normalized categories from the published mapping table
    expect(byName['N_PREC']?.category).toBe('numeric'); // NUMBER(10,2)
    expect(byName['V_STR']?.category).toBe('text');
    expect(byName['D_DATE']?.category).toBe('date');
    expect(byName['TS_STAMP']?.category).toBe('timestamp');
    expect(byName['C_LOB']?.category).toBe('text');
  });

  it('BigInt policy (live): NUMBER arrives as JS number; fetchTypeHandler opts into lossless text', async () => {
    // Documented direction (docs/contract.md): the connector NEVER converts
    // values - node-oracledb's native NUMBER shape is a JS number, so a
    // NUMBER beyond 2^53 carries double precision (the probe value arrives
    // double-rounded). The escape hatch is the sanctioned vendorOptions
    // passthrough: a fetchTypeHandler that asks the driver to fetch NUMBER
    // as text (lossless, per call, opt-in). Rows are the driver's own shape:
    // thin default outFormat is ARRAY, so the value sits at column position 0.
    const sql = 'SELECT CAST(9007199254740993 AS NUMBER(19,0)) AS N FROM DUAL';
    const plain = await conn.execute(sql);
    expect(plain.metaData?.[0]).toMatchObject({
      dbTypeName: 'NUMBER', category: 'integer', precision: 19, scale: 0,
    });
    const plainRow = plain.rows?.[0] as unknown[];
    expect(Array.isArray(plainRow)).toBe(true); // thin default: positional rows
    expect(typeof plainRow[0]).toBe('number');

    const lossless = await conn.execute(sql, [], {
      vendorOptions: { fetchTypeHandler: () => ({ type: oracledb.DB_TYPE_VARCHAR }) },
    });
    const fetched = (lossless.rows?.[0] as unknown[])[0];
    expect(typeof fetched).toBe('string');
    expect(String(fetched)).toBe('9007199254740993');
  });

  it('leaves the pool drained after the whole contract ran', async () => {
    expect(adapter.connectionsInUse()).toBe(0);
  });
});
