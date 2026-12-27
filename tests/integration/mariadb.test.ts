/**
 * Integration suite for the MariaDB adapter (roadmap P3). Runs against a
 * live server configured via DBCONN_MARIADB_* (docs/testing.md); without
 * the environment it skips cleanly with a printed reason so `npm test`
 * stays green everywhere.
 *
 * Live evidence per card criterion: named binds over the execute() path
 * and the positional rewrite (2), the error family with 4025 re-probed
 * (4), field-wise metadata against a self-created table (5), TLS and
 * pool options effective on the wire (6).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMariaDbAdapter } from '../../src/adapters/mariadb';
import type { MariaDbAdapter } from '../../src/adapters/mariadb';
import { createConnection } from '../../src/connection';
import type { Connection } from '../../src/types';
import { resolveTarget } from '../harness/config';
import { captureError, tryExecute } from '../harness/live-suite';

const { target, skipReason } = resolveTarget('mariadb');

if (skipReason !== undefined) {
  console.log(`[db-connector] mariadb: integration suite skipped (${skipReason})`);
}

/** MariaDB "object does not exist" codes (shop-dialects.json missingObject). */
const MISSING_CODES = ['1051', '1146'];

describe.skipIf(target === undefined)('integration: mariadb', () => {
  let adapter: MariaDbAdapter;
  let conn: Connection;

  function requireTarget(): NonNullable<typeof target> {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    return target;
  }

  const dropTolerant = (sql: string): Promise<void> => tryExecute(conn, sql, MISSING_CODES);

  beforeAll(async () => {
    const t = requireTarget();
    const pw = t.password;
    adapter = createMariaDbAdapter({
      host: t.host,
      port: t.port,
      database: t.database,
      user: t.user,
      password: pw,
      tls: { mode: t.tls },
      pool: { min: 1, max: 4 },
    });
    conn = createConnection(adapter);
  });

  afterAll(async () => {
    await conn.close();
  });

  it('roundtrips a named bind over the execute() path (criterion 2)', async () => {
    const result = await conn.execute('SELECT :a AS a, :b AS b', { a: 7, b: 'x' });
    expect(result.rowCount).toBe(1);
    expect(result.rows?.[0]).toMatchObject({ a: 7, b: 'x' });
    // the driver reports field metadata on every select
    expect(result.metaData?.map((column) => column.name)).toEqual(['a', 'b']);
  });

  it('roundtrips positional placeholders through the rewrite', async () => {
    const viaQuestion = await conn.execute('SELECT ? AS v', [9]);
    expect(viaQuestion.rows?.[0]).toMatchObject({ v: 9 });
    const viaNumeric = await conn.execute('SELECT :2 AS second, :1 AS first', ['a', 'b']);
    expect(viaNumeric.rows?.[0]).toMatchObject({ first: 'a', second: 'b' });
    const viaDollar = await conn.execute('SELECT $1 AS v', ['dollar']);
    expect(viaDollar.rows?.[0]).toMatchObject({ v: 'dollar' });
  });

  it('core strictness refuses mixed binds before any roundtrip (criterion 2)', async () => {
    const error = await captureError(() =>
      conn.execute('SELECT :a FROM DUAL WHERE 1 = ?', [{ a: 1, 0: 1 } as never]),
    );
    expect(error.code).toBe('mixed-bind-modes');
  });

  it('maps the vendor error family with vendorCode and sqlState preserved (criterion 4)', async () => {
    await dropTolerant('DROP TABLE dbconn_p3_err_child');
    await dropTolerant('DROP TABLE dbconn_p3_err_parent');
    await conn.execute(
      `CREATE TABLE dbconn_p3_err_parent (
         id INT PRIMARY KEY,
         amount DECIMAL(10,2),
         CONSTRAINT p3_amount_positive CHECK (amount > 0)
       )`,
    );
    await conn.execute(
      'CREATE TABLE dbconn_p3_err_child (id INT, p INT REFERENCES dbconn_p3_err_parent(id))',
    );
    await conn.execute('INSERT INTO dbconn_p3_err_parent (id, amount) VALUES (:id, 1.5)', { id: 1 });

    const cases: readonly [string, readonly string[], () => Promise<unknown>][] = [
      ['unique', ['1062'], () => conn.execute('INSERT INTO dbconn_p3_err_parent (id, amount) VALUES (1, 1)')],
      // MariaDB raises CHECK violations as 4025 ER_CONSTRAINT_FAILED, not
      // the documented 3819 (roadmap P3 measured case; re-probed live here)
      ['check', ['3819', '4025'], () => conn.execute('INSERT INTO dbconn_p3_err_parent (id, amount) VALUES (2, -1)')],
      ['fk child', ['1452'], () => conn.execute('INSERT INTO dbconn_p3_err_child (id, p) VALUES (1, 999999)')],
    ];
    for (const [name, codes, action] of cases) {
      const error = await captureError(action);
      expect(error.code, name).toBe('vendor-error');
      expect(codes, name).toContain(error.vendorCode);
      expect(error.sqlState, name).toBe('23000');
      expect(error.cause, name).toBeInstanceOf(Error);
    }
    await conn.execute('INSERT INTO dbconn_p3_err_child (id, p) VALUES (1, 1)');
    const parent = await captureError(() => conn.execute('DELETE FROM dbconn_p3_err_parent WHERE id = 1'));
    expect(parent.code).toBe('vendor-error');
    expect(parent.vendorCode).toBe('1451');
    const syntax = await captureError(() => conn.execute('SELEKT 1 FROM DUAL'));
    expect(syntax.code).toBe('vendor-error');
    expect(syntax.vendorCode).toBe('1064');
    const missing = await captureError(() => conn.execute('SELECT * FROM dbconn_p3_absent WHERE x = :x', { x: 1 }));
    expect(missing.code).toBe('vendor-error');
    expect(missing.vendorCode).toBe('1146');
    // the dedicated 4025 re-probe on the card: name the exact live code
    const check = await captureError(() => conn.execute('INSERT INTO dbconn_p3_err_parent (id, amount) VALUES (3, -5)'));
    expect(check.vendorCode).toBe('4025');

    await dropTolerant('DROP TABLE dbconn_p3_err_child');
    await dropTolerant('DROP TABLE dbconn_p3_err_parent');
  });

  it('normalizes column metadata field-wise against a self-created table (criterion 5)', async () => {
    await dropTolerant('DROP TABLE dbconn_p3_meta');
    await conn.execute(
      `CREATE TABLE dbconn_p3_meta (
         i INT NOT NULL PRIMARY KEY,
         amount DECIMAL(10,2) NOT NULL,
         label VARCHAR(50),
         ts DATETIME,
         txt TEXT
       )`,
    );
    const result = await conn.execute('SELECT i, amount, label, ts, txt FROM dbconn_p3_meta');
    const [i, amount, label, ts, txt] = result.metaData ?? [];
    expect(i).toMatchObject({ name: 'i', dbTypeName: 'int', nullable: false, scale: 0 });
    expect(amount).toMatchObject({ name: 'amount', dbTypeName: 'decimal', nullable: false, scale: 2 });
    expect(label).toMatchObject({ name: 'label', dbTypeName: 'varchar', nullable: true });
    expect(ts).toMatchObject({ name: 'ts', dbTypeName: 'datetime', nullable: true });
    expect(txt).toMatchObject({ name: 'txt', dbTypeName: 'text', nullable: true });
    // the unfiltered vendor descriptor survives on every column
    for (const column of result.metaData ?? []) {
      expect(typeof column.vendorType).toBe('object');
      // P7: the raw vendor type value (columnType wire byte) passes through
      expect(column.vendorValue).toBeDefined();
    }
    // P7: normalized categories from the published mapping table
    expect(i?.category).toBe('integer');
    expect(amount?.category).toBe('numeric');
    expect(label?.category).toBe('text');
    expect(ts?.category).toBe('timestamp');
    expect(txt?.category).toBe('text');
    await dropTolerant('DROP TABLE dbconn_p3_meta');
  });

  it('BigInt policy (live): BIGINT arrives as driver BigInt, DECIMAL as string, untouched', async () => {
    // Documented direction (docs/contract.md): the connector NEVER converts
    // values - the mariadb driver's native shapes are BigInt for BIGINT and
    // string for DECIMAL; both pass through beyond 2^53 without loss.
    const result = await conn.execute('SELECT 9223372036854775807 AS big, 123456789012345678901234567890.12345 AS exact');
    const row = result.rows?.[0] as { big: unknown; exact: unknown };
    expect(row.big).toBe(9223372036854775807n);
    expect(typeof row.big).toBe('bigint');
    expect(String(row.exact)).toBe('123456789012345678901234567890.12345');
    const [big, exact] = result.metaData ?? [];
    expect(big).toMatchObject({ category: 'integer', vendorValue: 8 });
    expect(exact?.category).toBe('numeric');
  });

  it('TLS mode from the target is effective on the wire (criterion 6)', async () => {
    const t = requireTarget();
    // The session status variable Ssl_cipher is the cipher negotiated on
    // THIS connection ('' when the session is plaintext). The system
    // variable @@ssl_cipher is only the server's global list of allowed
    // ciphers (NULL by default) and says nothing about this session, so
    // it cannot prove the mode on the wire (review B1).
    const status = await conn.execute("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    const row = status.rows?.[0] as { Variable_name: string; Value: string } | undefined;
    expect(row?.Variable_name).toBe('Ssl_cipher');
    const cipher = row?.Value;
    if (t.tls === 'disable') {
      expect(cipher).toBe(''); // plaintext session, exactly as configured
    } else {
      expect(typeof cipher).toBe('string');
      expect((cipher as string).length).toBeGreaterThan(0); // TLS active on this session
    }
  });

  it('pool max and queue timeout from the target are effective (criterion 6)', async () => {
    const t = requireTarget();
    const pw = t.password;
    // one connection, 250ms queue: a held transaction blocks any other
    // execution, and the acquire timeout must fire instead of a hang
    const tightAdapter = createMariaDbAdapter({
      host: t.host,
      port: t.port,
      database: t.database,
      user: t.user,
      password: pw,
      tls: { mode: t.tls },
      pool: { min: 0, max: 1, queueTimeoutMs: 250 },
    });
    const tight = createConnection(tightAdapter);
    try {
      await tight.execute('SELECT 1 AS one', undefined, { autoCommit: false }); // holds the only session
      const started = Date.now();
      const error = await captureError(() => tight.execute('SELECT 2 AS two'));
      expect(error.code).toBe('vendor-error'); // driver acquire timeout surfaces as vendor failure
      expect(String(error.message)).toMatch(/acquire.*timeout|timeout/i);
      expect(Date.now() - started).toBeLessThan(5000); // fired, did not hang
      await tightAdapter.rollback();
    } finally {
      await tightAdapter.close();
    }
  });

  it('commits are visible across sessions and rollbacks discard (live)', async () => {
    await dropTolerant('DROP TABLE dbconn_p3_tx');
    await conn.execute('CREATE TABLE dbconn_p3_tx (i INT NOT NULL PRIMARY KEY)');
    await conn.execute('INSERT INTO dbconn_p3_tx (i) VALUES (:i)', { i: 1 }, { autoCommit: false });
    await conn.execute('INSERT INTO dbconn_p3_tx (i) VALUES (:i)', { i: 2 }, { autoCommit: false });
    await adapter.commit();

    const other = createConnection(adapter);
    const visible = await other.execute('SELECT COUNT(*) AS c FROM dbconn_p3_tx');
    const row = visible.rows?.[0] as { c: number | bigint } | undefined;
    expect(Number(row?.c)).toBe(2);
    await other.close();

    await conn.execute('DELETE FROM dbconn_p3_tx', undefined, { autoCommit: false });
    await adapter.rollback();
    const still = await conn.execute('SELECT COUNT(*) AS c FROM dbconn_p3_tx');
    expect(Number((still.rows?.[0] as { c: number | bigint } | undefined)?.c)).toBe(2);

    await dropTolerant('DROP TABLE dbconn_p3_tx');
  });
});
