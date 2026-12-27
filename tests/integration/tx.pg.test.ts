/**
 * LIVE transaction suite, pg lane (roadmap P5).
 *
 * Shared corpus (commit/rollback/savepoints/isolation read-back, all
 * against the real PostgreSQL instance) plus the pg-specific proofs:
 * - deferred constraint: the COMMIT itself fails (23505 at commit time),
 *   the session still returns to the pool;
 * - aborted state: after a failed statement the NEXT statement fails
 *   with the pinned 25P02 family error, never silently;
 * - pg_terminate_backend under a held transaction: rollback also fails,
 *   the primary error wins, connectionsInUse back to 0;
 * - SERIALIZABLE 40001: a real SSI write-write conflict drives the
 *   onSerializationFailure retry hook end to end.
 */
import { describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../src/adapters/pg';
import type { PgAdapter } from '../../src/adapters/pg';
import { createConnection } from '../../src/connection';
import { resolveTarget } from '../harness/config';
import { captureError } from '../harness/live-suite';
import dialectData from './tx-dialects.json';
import { deferred, registerTxCorpus, scalar } from './tx-corpus';
import type { TxDialect } from './tx-corpus';

const dialect = dialectData.pg as TxDialect;
const { target, skipReason } = resolveTarget('pg');

if (skipReason !== undefined) {
  console.log(`[db-connector] tx pg: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: transactions pg', () => {
  if (target === undefined) {
    return;
  }
  const pw = target.password;

  function makeAdapter(): PgAdapter {
    return createPgAdapter({
      host: target!.host,
      port: target!.port,
      database: target!.database,
      user: target!.user,
      password: pw,
      pool: { max: 4 },
    });
  }

  registerTxCorpus(dialect, makeAdapter);

  it('deferred constraint: COMMIT fails (23505 at commit), session returns anyway', async () => {
    const adapter = makeAdapter();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO dbconn_p5_def VALUES (:id, :v)`, { id: 1, v: 7 });
        await tx.execute(`INSERT INTO dbconn_p5_def VALUES (:id, :v)`, { id: 2, v: 7 }); // deferred unique
      }),
    );
    expect(error.code).toBe('vendor-error');
    expect(error.sqlState).toBe('23505'); // the violation surfaces at COMMIT
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM dbconn_p5_def`))).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0); // commit failure released the client
    await adapter.close();
  });

  it('aborted state: the statement after a failure fails with the pinned 25P02', async () => {
    const adapter = makeAdapter();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        const first = await captureError(() => tx.execute(`SELECT * FROM dbconn_p5_no_such_table`));
        expect(first.sqlState).toBe('42P01');
        // pg poisons the transaction; the connector must pass 25P02 through honestly
        const second = await captureError(() => tx.execute(`SELECT 1`));
        expect(second.sqlState).toBe('25P02');
        throw second;
      }),
    );
    expect(error.sqlState).toBe('25P02'); // currentFailedSqlTransaction family (pg-errors pin)
    expect(adapter.connectionsInUse()).toBe(0); // aborted AND released
    await adapter.close();
  });

  it('terminated backend: rollback fails too, primary wins, connectionsInUse back to 0', async () => {
    const adapter = makeAdapter();
    const killer = makeAdapter();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO dbconn_p5_tx VALUES (:id, :v)`, { id: 31, v: 1 });
        const pid = Number(await scalar(tx, dialect.sessionPidSql!));
        await killer.execute({
          sql: dialect.killSql!,
          bindMode: 'named',
          binds: [{ name: 'pid', dir: 'in', val: pid, typeDerived: true }],
          autoCommit: true,
        });
        let died = false;
        let lastError: unknown;
        for (let attempt = 0; attempt < 5 && !died; attempt += 1) {
          try {
            await tx.execute(`SELECT 1`);
            await new Promise((resolve) => setTimeout(resolve, 50));
          } catch (e: unknown) {
            died = true;
            lastError = e;
          }
        }
        if (!died) throw new Error('backend survived pg_terminate_backend');
        throw lastError; // primary rides the rollback-fails path
      }),
    );
    expect(error.code).toBe('vendor-error');
    expect(adapter.connectionsInUse()).toBe(0); // dead client still returned (P4 end/error rule)
    await killer.close();
    await adapter.close();
  });

  it('SERIALIZABLE 40001: real SSI conflict drives the onSerializationFailure hook to success', async () => {
    const adapterA = makeAdapter();
    const adapterB = makeAdapter();
    const connA = createConnection(adapterA);
    const connB = createConnection(adapterB);
    const base = createConnection(makeAdapter());
    await base.execute(`DELETE FROM dbconn_p5_tx WHERE id = 41`);
    await base.execute(`INSERT INTO dbconn_p5_tx VALUES (41, 10)`);

    const bHasRead = deferred();
    const aCommitted = deferred();
    const hookStates: number[] = [];

    const runB = connB.withTransaction(
      async (tx) => {
        await tx.execute(`SELECT v FROM dbconn_p5_tx WHERE id = 41`); // SSI read set
        bHasRead.open();
        await aCommitted.promise; // deterministic: A commits between B's read and write
        await tx.execute(`UPDATE dbconn_p5_tx SET v = v + 1 WHERE id = 41`); // rw-conflict -> 40001
      },
      {
        isolation: 'serializable',
        onSerializationFailure: (info) => {
          hookStates.push(info.attempt);
          expect(info.error.sqlState).toBe('40001');
          return info.attempt <= 2; // the hook caps its own reruns
        },
      },
    );

    await bHasRead.promise;
    await connA.withTransaction(
      async (tx) => {
        await tx.execute(`UPDATE dbconn_p5_tx SET v = v + 1 WHERE id = 41`);
      },
      { isolation: 'serializable' },
    );
    aCommitted.open();
    await runB; // the retried attempt must succeed

    expect(hookStates.length).toBeGreaterThanOrEqual(1); // the conflict was real
    expect(Number(await scalar(base, `SELECT v FROM dbconn_p5_tx WHERE id = 41`))).toBe(12); // both increments landed
    expect(adapterA.connectionsInUse()).toBe(0);
    expect(adapterB.connectionsInUse()).toBe(0);
    await base.close();
    await adapterB.close();
    await adapterA.close();
  });

  it('connectionsInUse stays 0 across mixed success and failure runs', async () => {
    const adapter = makeAdapter();
    const conn = createConnection(adapter);
    for (let i = 0; i < 3; i += 1) {
      await conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO dbconn_p5_tx VALUES (:id, :v)`, { id: 900 + i, v: i });
      });
      await expect(
        conn.withTransaction(async (tx) => {
          await tx.execute(`INSERT INTO dbconn_p5_tx VALUES (:id, :v)`, { id: 910 + i, v: i });
          throw new Error(`planned failure ${i}`);
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(adapter.connectionsInUse()).toBe(0);
    }
    const leftover = await scalar(conn, `SELECT COUNT(*) FROM dbconn_p5_tx WHERE id >= 910`);
    expect(Number(leftover)).toBe(0);
    const kept = await scalar(conn, `SELECT COUNT(*) FROM dbconn_p5_tx WHERE id >= 900 AND id < 910`);
    expect(Number(kept)).toBe(3);
    await adapter.close();
  });
});
