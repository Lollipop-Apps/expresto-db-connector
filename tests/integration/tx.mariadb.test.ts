/**
 * LIVE transaction suite, MariaDB lane (roadmap P5).
 *
 * Shared corpus (commit/rollback/savepoints/isolation read-back against
 * the real 12.3 instance) plus the MariaDB-specific proofs:
 * - READ UNCOMMITTED actually reads dirty: the one-shot isolation level
 *   lets one session observe another session's UNCOMMITTED update (and
 *   the default REPEATABLE-READ control does not);
 * - KILL under a held transaction: COMMIT fails, ROLLBACK fails, the
 *   primary error wins, connectionsInUse back to 0;
 * - a forced InnoDB deadlock (lock-wait cycle) drives the
 *   onSerializationFailure retry hook end to end.
 */
import { describe, expect, it } from 'vitest';
import { createMariaDbAdapter } from '../../src/adapters/mariadb';
import type { MariaDbAdapter } from '../../src/adapters/mariadb';
import { createConnection } from '../../src/connection';
import { resolveTarget } from '../harness/config';
import { captureError } from '../harness/live-suite';
import dialectData from './tx-dialects.json';
import { columnValues } from './shop-corpus';
import { deferred, registerTxCorpus, scalar } from './tx-corpus';
import type { TxDialect } from './tx-corpus';
import type { ResultSet, Transaction } from '../../src/types';

const dialect = dialectData.mariadb as TxDialect;
const { target, skipReason } = resolveTarget('mariadb');

if (skipReason !== undefined) {
  console.log(`[db-connector] tx mariadb: integration suite skipped (${skipReason})`);
}

async function txScalar(tx: Transaction, sql: string): Promise<unknown> {
  const result: ResultSet = await tx.execute(sql);
  const row = result.rows?.[0];
  return row === undefined ? undefined : columnValues(row)[0];
}

describe.skipIf(target === undefined)('integration: transactions mariadb', () => {
  if (target === undefined) {
    return;
  }
  const pw = target.password;

  function makeAdapter(): MariaDbAdapter {
    return createMariaDbAdapter({
      host: target!.host,
      port: target!.port,
      database: target!.database,
      user: target!.user,
      password: pw,
      pool: { max: 4 },
    });
  }

  registerTxCorpus(dialect, makeAdapter);

  it('READ UNCOMMITTED reads dirty (one-shot behaviour), REPEATABLE-READ control does not', async () => {
    const base = createConnection(makeAdapter());
    await base.execute(`DELETE FROM dbconn_p5_tx WHERE id = 31`);
    await base.execute(`INSERT INTO dbconn_p5_tx VALUES (31, 10)`);

    // dirty read under the one-shot READ UNCOMMITTED level
    const dirtyAdapter = makeAdapter();
    const dirtyConn = createConnection(dirtyAdapter);
    const writer = makeAdapter();
    const bUpdated = deferred();
    const dirtyRun = dirtyConn.withTransaction(
      async (tx) => {
        const before = Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`));
        await bUpdated.promise;
        const during = Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`));
        return { before, during };
      },
      { isolation: 'read-uncommitted' },
    );
    await writer.execute({
      sql: `UPDATE dbconn_p5_tx SET v = 99 WHERE id = 31`,
      bindMode: 'none',
      binds: [],
      autoCommit: false, // stays uncommitted on purpose
    });
    bUpdated.open();
    const observed = await dirtyRun;
    await writer.rollback(); // the dirty value disappears again
    expect(observed.before).toBe(10);
    expect(observed.during).toBe(99); // dirty read: the capability is real, not just a label

    // control: the same interleaving at the REPEATABLE-READ default sees no dirty value
    const controlAdapter = makeAdapter();
    const controlConn = createConnection(controlAdapter);
    const cUpdated = deferred();
    const controlRun = controlConn.withTransaction(async (tx) => {
      await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`);
      await cUpdated.promise;
      return Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`));
    });
    await writer.execute({
      sql: `UPDATE dbconn_p5_tx SET v = 77 WHERE id = 31`,
      bindMode: 'none',
      binds: [],
      autoCommit: false,
    });
    cUpdated.open();
    const controlSeen = await controlRun;
    await writer.rollback();
    expect(controlSeen).toBe(10); // no dirty read at the default level

    expect(dirtyAdapter.connectionsInUse()).toBe(0);
    expect(controlAdapter.connectionsInUse()).toBe(0);
    expect(Number(await scalar(base, `SELECT v FROM dbconn_p5_tx WHERE id = 31`))).toBe(10);
    await writer.close();
    await controlAdapter.close();
    await dirtyAdapter.close();
    await base.close();
  });

  it('KILL before COMMIT: commit fails, error surfaces, connectionsInUse back to 0', async () => {
    const adapter = makeAdapter();
    const killer = makeAdapter();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO dbconn_p5_tx VALUES (:id, :v)`, { id: 51, v: 1 });
        const pid = Number(await txScalar(tx, dialect.sessionPidSql!));
        await killer.execute({
          sql: dialect.killSql!,
          bindMode: 'named',
          binds: [{ name: 'pid', dir: 'in', val: pid, typeDerived: true }],
          autoCommit: true,
        });
        // return cleanly: the COMMIT itself must now hit the dead session
      }),
    );
    expect(error.code).toBe('vendor-error');
    expect(adapter.connectionsInUse()).toBe(0); // dead session still released (finally rule)
    await killer.close();
    await adapter.close();
  });

  it('KILL mid-transaction: rollback fails too, primary wins, connectionsInUse back to 0', async () => {
    const adapter = makeAdapter();
    const killer = makeAdapter();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO dbconn_p5_tx VALUES (:id, :v)`, { id: 52, v: 1 });
        const pid = Number(await txScalar(tx, dialect.sessionPidSql!));
        await killer.execute({
          sql: dialect.killSql!,
          bindMode: 'named',
          binds: [{ name: 'pid', dir: 'in', val: pid, typeDerived: true }],
          autoCommit: true,
        });
        let died = false;
        let lastError: unknown;
        for (let attempt = 0; attempt < 10 && !died; attempt += 1) {
          try {
            await tx.execute(`SELECT 1`);
            await new Promise((resolve) => setTimeout(resolve, 50));
          } catch (e: unknown) {
            died = true;
            lastError = e;
          }
        }
        if (!died) throw new Error('session survived KILL');
        throw lastError; // primary rides the rollback-fails path
      }),
    );
    expect(error.code).toBe('vendor-error');
    expect(adapter.connectionsInUse()).toBe(0);
    await killer.close();
    await adapter.close();
  });

  it('forced InnoDB deadlock drives the onSerializationFailure hook to success', async () => {
    const base = createConnection(makeAdapter());
    await base.execute(`DELETE FROM dbconn_p5_tx WHERE id IN (41, 42)`);
    await base.execute(`INSERT INTO dbconn_p5_tx VALUES (41, 1)`);
    await base.execute(`INSERT INTO dbconn_p5_tx VALUES (42, 1)`);

    const adapterA = makeAdapter();
    const adapterB = makeAdapter();
    const connA = createConnection(adapterA);
    const connB = createConnection(adapterB);
    const aHasFirst = deferred();
    const bHasSecond = deferred();
    const hookAttempts: number[] = [];
    const hook = (info: { attempt: number }): boolean => {
      hookAttempts.push(info.attempt);
      return info.attempt <= 3; // the hook caps its own reruns
    };

    // lock-order inversion: A takes 41 then 42, B takes 42 then 41 - InnoDB
    // must detect the wait cycle and kill one victim (1213), the other wins.
    const runA = connA.withTransaction(
      async (tx) => {
        await tx.execute(`UPDATE dbconn_p5_tx SET v = v + 1 WHERE id = 41`);
        aHasFirst.open();
        await bHasSecond.promise;
        await tx.execute(`UPDATE dbconn_p5_tx SET v = v + 1 WHERE id = 42`);
      },
      { onSerializationFailure: hook },
    );
    await aHasFirst.promise;
    const runB = connB.withTransaction(
      async (tx) => {
        await tx.execute(`UPDATE dbconn_p5_tx SET v = v + 1 WHERE id = 42`);
        bHasSecond.open();
        await tx.execute(`UPDATE dbconn_p5_tx SET v = v + 1 WHERE id = 41`); // completes the cycle
      },
      { onSerializationFailure: hook },
    );
    await Promise.all([runA, runB]); // the victim reran after the deadlock and both landed

    expect(hookAttempts.length).toBeGreaterThanOrEqual(1); // the deadlock was real
    expect(Number(await scalar(base, `SELECT v FROM dbconn_p5_tx WHERE id = 41`))).toBe(3);
    expect(Number(await scalar(base, `SELECT v FROM dbconn_p5_tx WHERE id = 42`))).toBe(3);
    expect(adapterA.connectionsInUse()).toBe(0);
    expect(adapterB.connectionsInUse()).toBe(0);
    await base.close();
    await adapterB.close();
    await adapterA.close();
  });
});
