/**
 * LIVE transaction suite, Oracle lane (roadmap P5).
 *
 * Shared corpus (commit/rollback/savepoints/READ COMMITTED+SERIALIZABLE
 * against the real 23ai instance) plus the Oracle-specific proofs:
 * - capability gating BEFORE the roundtrip: READ UNCOMMITTED and
 *   REPEATABLE READ are refused as `unsupported-isolation` without the
 *   vendor ever seeing the request (the server's own answer would be
 *   ORA-02179);
 * - deferred constraint: the COMMIT itself fails (ORA-02091), the
 *   session still returns;
 * - commit/rollback FAILURE via the deps seam: the real vendor session
 *   is closed under the adapter (dbconn has no ALTER SYSTEM privilege,
 *   so this is the honest live way to make COMMIT and ROLLBACK fail);
 *   the primary error wins and connectionsInUse returns to 0;
 * - SERIALIZABLE write-after-concurrent-commit surfaces the real
 *   ORA-08177; per contract the 40001 hook does NOT fire for it
 *   (Oracle serialization failures carry no SQLSTATE).
 */
import oracledb from 'oracledb';
import { describe, expect, it } from 'vitest';
import { createOracleAdapter } from '../../src/adapters/oracle';
import type {
  OracleAdapter,
  OracleAdapterOptions,
  OracleDriverClient,
  OracleDriverConnection,
  OracleDriverPool,
} from '../../src/adapters/oracle';
import { createConnection } from '../../src/connection';
import { resolveTarget } from '../harness/config';
import { captureError } from '../harness/live-suite';
import dialectData from './tx-dialects.json';
import { deferred, registerTxCorpus, scalar } from './tx-corpus';
import type { TxDialect } from './tx-corpus';

const dialect = dialectData.oracle as TxDialect;
const { target, skipReason } = resolveTarget('oracle');

if (skipReason !== undefined) {
  console.log(`[db-connector] tx oracle: integration suite skipped (${skipReason})`);
}

/** The real node-oracledb module behind the adapter's narrow seam. */
const REAL = oracledb as unknown as OracleDriverClient;

/**
 * Pass-through seam that hands the test the RAW session the adapter
 * last checked out - the honest way (dbconn lacks ALTER SYSTEM) to close
 * the session under the adapter and make COMMIT/ROLLBACK fail for real.
 */
function seamedClient(spy: { raw?: OracleDriverConnection }): OracleDriverClient {
  return {
    get thin() {
      return REAL.thin;
    },
    BIND_IN: REAL.BIND_IN,
    BIND_OUT: REAL.BIND_OUT,
    BIND_INOUT: REAL.BIND_INOUT,
    STRING: REAL.STRING,
    NUMBER: REAL.NUMBER,
    DATE: REAL.DATE,
    TIMESTAMP: REAL.TIMESTAMP,
    BUFFER: REAL.BUFFER,
    BOOLEAN: REAL.BOOLEAN,
    initOracleClient: (options) => REAL.initOracleClient(options),
    createPool: (attributes) =>
      Promise.resolve(REAL.createPool(attributes)).then((pool: OracleDriverPool): OracleDriverPool => ({
        get connectionsInUse() {
          return pool.connectionsInUse;
        },
        getConnection: () =>
          Promise.resolve(pool.getConnection()).then((conn: OracleDriverConnection) => {
            spy.raw = conn;
            return conn;
          }),
        close: (timeout) => pool.close(timeout),
      })),
  };
}

describe.skipIf(target === undefined)('integration: transactions oracle', () => {
  if (target === undefined) {
    return;
  }
  const pw = target.password;

  function adapterOptions(): OracleAdapterOptions {
    return {
      host: target!.host,
      port: target!.port,
      service: target!.database,
      user: target!.user,
      password: pw,
      pool: { max: 4 },
    };
  }

  function makeAdapter(): OracleAdapter {
    return createOracleAdapter(adapterOptions());
  }

  registerTxCorpus(dialect, makeAdapter);

  it('READ UNCOMMITTED and REPEATABLE READ are gated BEFORE the roundtrip', async () => {
    const adapter = makeAdapter();
    const conn = createConnection(adapter);
    await conn.withTransaction(async (tx) => tx.execute(`SELECT COUNT(*) FROM ${dialect.tableName}`)); // pool exists
    for (const level of dialect.gatedLevels ?? []) {
      const error = await captureError(() =>
        conn.withTransaction(async (tx) => tx.execute(`SELECT 1`), { isolation: level }),
      );
      expect(error.code).toBe('unsupported-isolation');
      expect(error.message).toMatch(/capabilities.isolationLevels/);
      expect(error.message).toContain(level);
      expect(adapter.connectionsInUse()).toBe(0); // nothing was even checked out
    }
    await adapter.close();
  });

  it('deferred constraint: COMMIT fails (ORA-02091), session returns anyway', async () => {
    const adapter = makeAdapter();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`DELETE FROM dbconn_p5_def`);
        await tx.execute(`INSERT INTO dbconn_p5_def VALUES (:id, :v)`, { id: 1, v: 7 });
        await tx.execute(`INSERT INTO dbconn_p5_def VALUES (:id, :v)`, { id: 2, v: 7 }); // deferred unique
      }),
    );
    expect(error.code).toBe('vendor-error');
    expect(error.vendorCode).toBe('ORA-02091'); // deferred constraint surfaces at COMMIT
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM dbconn_p5_def`))).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('session closed under the adapter: COMMIT fails for real, connectionsInUse back to 0', async () => {
    const spy: { raw?: OracleDriverConnection } = {};
    const adapter = createOracleAdapter(adapterOptions(), { client: seamedClient(spy) });
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO ${dialect.tableName} VALUES (:id, :v)`, { id: 71, v: 1 });
        await spy.raw!.close(); // kill the session under the adapter (vendor-side rollback)
      }),
    );
    expect(error.code).toBe('vendor-error'); // the real driver refuses to commit a closed session
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM ${dialect.tableName} WHERE id = 71`))).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0); // released despite the failing COMMIT
    await adapter.close();
  });

  it('session closed under the adapter: ROLLBACK fails too, primary error wins', async () => {
    const spy: { raw?: OracleDriverConnection } = {};
    const adapter = createOracleAdapter(adapterOptions(), { client: seamedClient(spy) });
    const conn = createConnection(adapter);
    const primary = new Error('app failure while the session is already dead');
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO ${dialect.tableName} VALUES (:id, :v)`, { id: 72, v: 1 });
        await spy.raw!.close(); // the runner's ROLLBACK must now fail as well
        throw primary;
      }),
    );
    expect(error.message).toContain('app failure while the session is already dead');
    expect(adapter.connectionsInUse()).toBe(0); // primary won, session still accounted back
    await adapter.close();
  });

  it('SERIALIZABLE write after a concurrent commit surfaces ORA-08177 without consulting the 40001 hook', async () => {
    const base = createConnection(makeAdapter());
    await base.execute(`DELETE FROM ${dialect.tableName} WHERE id = 61`);
    await base.execute(`INSERT INTO ${dialect.tableName} VALUES (61, 10)`);

    const adapterA = makeAdapter();
    const writer = makeAdapter();
    const connA = createConnection(adapterA);
    const writerConn = createConnection(writer);
    const aHasRead = deferred();
    const bCommitted = deferred();
    let hookConsulted = false;

    const runA = connA.withTransaction(
      async (tx) => {
        await tx.execute(`SELECT v FROM ${dialect.tableName} WHERE id = 61`);
        aHasRead.open();
        await bCommitted.promise;
        await tx.execute(`UPDATE ${dialect.tableName} SET v = v + 1 WHERE id = 61`);
      },
      {
        isolation: 'serializable',
        onSerializationFailure: () => {
          hookConsulted = true;
          return true;
        },
      },
    );

    await aHasRead.promise;
    await writerConn.execute(`UPDATE ${dialect.tableName} SET v = v + 1 WHERE id = 61`); // autoCommit
    bCommitted.open();

    const error = await captureError(() => runA);
    expect(error.vendorCode).toBe('ORA-08177'); // the pinned serialization-failure fact (docs/transactions.md)
    expect(error.sqlState).toBeUndefined(); // Oracle carries no SQLSTATE...
    expect(hookConsulted).toBe(false); // ...so the 40001 hook stays a pg/MariaDB mechanism
    expect(adapterA.connectionsInUse()).toBe(0);
    await writer.close();
    await adapterA.close();
    await base.close();
  });
});
