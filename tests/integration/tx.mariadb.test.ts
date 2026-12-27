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

  // Live 12.3 facts this lane pins (docs/transactions.md):
  // - `SELECT @@transaction_isolation` shows ONLY the session default
  //   (REPEATABLE-READ) - a pending one-shot SET TRANSACTION is NEVER
  //   visible in the variable, so the suite proves the one-shot scope
  //   BEHAVIORALLY: real dirty reads under READ UNCOMMITTED, snapshot
  //   discrimination READ COMMITTED vs REPEATABLE READ, lock blocking
  //   under SERIALIZABLE.
  // - an autoCommit:false statement without beginTransaction() runs in
  //   the driver's autocommit mode and commits immediately; a writer that
  //   must hold work UNCOMMITTED goes through the transactions.begin()
  //   primitive first.
  async function holdUncommitted(writer: MariaDbAdapter, sql: string): Promise<void> {
    await writer.transactions!.begin();
    await writer.execute({ sql, bindMode: 'none', binds: [], autoCommit: false });
  }

  it('session default is REPEATABLE-READ (variable read-back)', async () => {
    const adapter = makeAdapter();
    const conn = createConnection(adapter);
    expect(String(await scalar(conn, `SELECT @@transaction_isolation`))).toBe('REPEATABLE-READ');
    await adapter.close();
  });

  it('READ UNCOMMITTED reads dirty (one-shot behaviour), REPEATABLE-READ control does not', async () => {
    const base = createConnection(makeAdapter());
    await base.execute(`DELETE FROM dbconn_p5_tx WHERE id = 31`);
    await base.execute(`INSERT INTO dbconn_p5_tx VALUES (31, 10)`);

    // dirty read under the one-shot READ UNCOMMITTED level
    const dirtyAdapter = makeAdapter();
    const dirtyConn = createConnection(dirtyAdapter);
    const dirtyWriter = makeAdapter();
    const r1 = deferred();
    const u = deferred();
    const dirtyRun = dirtyConn.withTransaction(
      async (tx) => {
        const before = Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`));
        r1.open();
        await u.promise;
        const during = Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`));
        return { before, during };
      },
      { isolation: 'read-uncommitted' },
    );
    await r1.promise; // the reader's snapshot read happened first
    await holdUncommitted(dirtyWriter, `UPDATE dbconn_p5_tx SET v = 99 WHERE id = 31`);
    u.open();
    const observed = await dirtyRun;
    expect(observed.before).toBe(10);
    expect(observed.during).toBe(99); // dirty read: the one-shot level is real, not a label
    await dirtyWriter.transactions!.rollback(); // the dirty value disappears again

    // control: the same interleaving at the REPEATABLE-READ default sees no dirty value
    const controlAdapter = makeAdapter();
    const controlConn = createConnection(controlAdapter);
    const controlWriter = makeAdapter();
    const cRead = deferred();
    const cUpdated = deferred();
    const controlRun = controlConn.withTransaction(async (tx) => {
      const before = Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`));
      cRead.open();
      await cUpdated.promise;
      return { before, during: Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 31`)) };
    });
    await cRead.promise;
    await holdUncommitted(controlWriter, `UPDATE dbconn_p5_tx SET v = 77 WHERE id = 31`);
    cUpdated.open();
    const control = await controlRun;
    await controlWriter.transactions!.rollback(); // the uncommitted value disappears again
    expect(control.before).toBe(10);
    expect(control.during).toBe(10); // no dirty read at the default level

    expect(dirtyAdapter.connectionsInUse()).toBe(0);
    expect(controlAdapter.connectionsInUse()).toBe(0);
    expect(Number(await scalar(base, `SELECT v FROM dbconn_p5_tx WHERE id = 31`))).toBe(10);
    await controlWriter.close();
    await dirtyWriter.close();
    await controlAdapter.close();
    await dirtyAdapter.close();
    await base.close();
  });

  it('one-shot snapshot discrimination: READ COMMITTED sees the mid-tx commit, REPEATABLE READ does not', async () => {
    const seed = makeAdapter();
    const seedConn = createConnection(seed);
    await seedConn.execute(`DELETE FROM dbconn_p5_tx WHERE id = 32`);
    await seedConn.execute(`INSERT INTO dbconn_p5_tx VALUES (32, 10)`);

    async function readTwice(level: 'read-committed' | 'repeatable-read', newValue: number): Promise<number[]> {
      await seedConn.execute(`UPDATE dbconn_p5_tx SET v = 10 WHERE id = 32`); // fresh baseline per phase
      const readerAdapter = makeAdapter();
      const readerConn = createConnection(readerAdapter);
      const firstRead = deferred();
      const updated = deferred();
      const run = readerConn.withTransaction(
        async (tx) => {
          const before = Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 32`));
          firstRead.open();
          await updated.promise;
          return [before, Number(await txScalar(tx, `SELECT v FROM dbconn_p5_tx WHERE id = 32`))];
        },
        { isolation: level },
      );
      await firstRead.promise;
      await seedConn.execute(`UPDATE dbconn_p5_tx SET v = ${newValue} WHERE id = 32`); // autoCommit
      updated.open();
      const seen = await run;
      expect(readerAdapter.connectionsInUse()).toBe(0);
      await readerAdapter.close();
      return seen;
    }

    expect(await readTwice('read-committed', 55)).toEqual([10, 55]); // fresh read per statement
    expect(await readTwice('repeatable-read', 66)).toEqual([10, 10]); // snapshot holds
    expect(Number(await scalar(seedConn, `SELECT v FROM dbconn_p5_tx WHERE id = 32`))).toBe(66);
    await seed.close();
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
