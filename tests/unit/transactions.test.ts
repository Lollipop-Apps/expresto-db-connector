/**
 * Unified transactions (roadmap P5, docs/transactions.md) - offline
 * contract tests against the MemoryAdapter double for all three pinned
 * drivers. The LIVE proof per instance lives in
 * tests/integration/tx.{oracle,pg,mariadb}.test.ts.
 *
 * Pinned semantics (docs/contract.md "Transactions"):
 * - COMMIT on callback return, ROLLBACK on any throw;
 * - the callback error (wrapped as ConnectorError when needed) wins over
 *   secondary rollback failures;
 * - the session always comes back (adapters release in their finally);
 * - capability gates (isolation levels, savepoints) refuse BEFORE the
 *   roundtrip - the vendor never sees the refused request;
 * - SQLSTATE 40001 reruns happen only through the explicit hook.
 */
import { describe, expect, it } from 'vitest';
import { createConnection } from '../../src/connection';
import { ConnectorError, isConnectorError } from '../../src/errors';
import type { Capabilities } from '../../src/types';
import { MemoryAdapter } from '../harness/memory-adapter';

function serializationFailure(message = 'could not serialize access due to concurrent update'): ConnectorError {
  return new ConnectorError('vendor-error', message, { sqlState: '40001', vendorCode: '40001' });
}

describe('withTransaction: commit/rollback core contract (all three drivers)', () => {
  for (const driver of ['oracle', 'pg', 'mariadb'] as const) {
    it(`${driver}: COMMIT on return, result passes through, primitives in order`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const result = await conn.withTransaction(async (tx) => {
        expect(tx.driver).toBe(driver);
        await tx.execute(`UPDATE t SET a = :a`, { a: 1 });
        return 'done';
      });
      expect(result).toBe('done');
      expect(adapter.txLog).toEqual(['begin', 'commit']);
      expect(adapter.lastRequest().autoCommit).toBe(false); // tx pins autoCommit
      expect(adapter.txOpen).toBe(false); // session back
    });

    it(`${driver}: ROLLBACK on throw, ConnectorError identity kept, session back`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const boom = new ConnectorError('vendor-error', `${driver} exploded`, { vendorCode: 'ORA-99999' });
      await expect(
        conn.withTransaction(async (tx) => {
          await tx.execute(`INSERT INTO t VALUES (:v)`, { v: 1 });
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect(adapter.txLog).toEqual(['begin', 'rollback']);
      expect(adapter.txOpen).toBe(false);
    });

    it(`${driver}: plain Error from the callback becomes a ConnectorError (no raw throwable crosses)`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const error = await conn
        .withTransaction(async () => {
          throw new Error('app bug');
        })
        .catch((e: unknown) => e);
      expect(isConnectorError(error)).toBe(true);
      expect((error as ConnectorError).code).toBe('vendor-error');
      expect((error as Error).cause).toBeInstanceOf(Error);
      expect(adapter.txLog).toEqual(['begin', 'rollback']);
    });

    it(`${driver}: core TypeErrors keep their identity through the runner`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      await expect(
        conn.withTransaction(async (tx) => {
          await tx.execute(`UPDATE t SET a = :a AND b = :b`, { a: 1 });
          return 0;
        }),
      ).rejects.toBeInstanceOf(ConnectorError); // missing-placeholder is family
      expect(adapter.txLog).toEqual(['begin', 'rollback']);
      // a core TypeError (argument validation) is NOT wrapped:
      await expect(
        conn.withTransaction(async () => {
          throw new TypeError('programming error');
        }),
      ).rejects.toBeInstanceOf(TypeError);
    });

    it(`${driver}: tx.execute forces autoCommit:false; asking for true is a TypeError`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      await expect(
        conn.withTransaction(async (tx) => tx.execute(`SELECT 1`, undefined, { autoCommit: true })),
      ).rejects.toBeInstanceOf(TypeError);
      expect(adapter.calls).toHaveLength(0); // refused before the roundtrip
    });

    it(`${driver}: statement failures ride the normal core path (error event included)`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const events: string[] = [];
      conn.on('error', () => events.push('error'));
      conn.on('before-execute', () => events.push('before'));
      adapter.failWith = new Error('vendor said no');
      await expect(
        conn.withTransaction(async (tx) => tx.execute(`SELECT 1`)),
      ).rejects.toBeInstanceOf(ConnectorError);
      expect(events).toEqual(['before', 'error']);
      expect(adapter.txLog).toEqual(['begin', 'rollback']);
    });
  }
});

describe('withTransaction: guaranteed release on every path', () => {
  it('commit failure: rollback still runs, its own failure never masks the primary error', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    const commitBoom = new ConnectorError('vendor-error', 'commit failed', { sqlState: '08006' });
    adapter.commitFailWith = commitBoom;
    adapter.rollbackFailWith = new Error('rollback failed too');
    await expect(
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO t VALUES (:v)`, { v: 1 });
      }),
    ).rejects.toBe(commitBoom); // primary wins over the secondary rollback failure
    expect(adapter.txLog).toEqual(['begin', 'commit', 'rollback']);
    expect(adapter.txOpen).toBe(false); // release guarantee holds even here
  });

  it('rollback failure: the primary statement error stays visible', async () => {
    const adapter = new MemoryAdapter('oracle');
    const conn = createConnection(adapter);
    const primary = new ConnectorError('vendor-error', 'statement died mid-flight');
    adapter.failWith = primary;
    adapter.rollbackFailWith = new Error('session already dead');
    await expect(
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO t VALUES (:v)`, { v: 1 });
      }),
    ).rejects.toBe(primary);
    expect(adapter.txLog).toEqual(['begin', 'rollback']);
    expect(adapter.txOpen).toBe(false);
  });

  it('begin failure: the rollback guard still runs (no-op on a clean adapter), nothing held', async () => {
    const adapter = new MemoryAdapter('mariadb');
    const conn = createConnection(adapter);
    adapter.beginFailWith = new Error('pool exhausted');
    await expect(
      conn.withTransaction(async (tx) => tx.execute(`SELECT 1`)),
    ).rejects.toBeInstanceOf(ConnectorError);
    expect(adapter.txLog).toEqual(['begin', 'rollback']); // rollback is the release guard, no-op here
    expect(adapter.txOpen).toBe(false);
    expect(adapter.calls).toHaveLength(0); // the callback never ran
  });
});

describe('withTransaction: capability gates refuse BEFORE the roundtrip', () => {
  it('oracle + read-uncommitted: unsupported-isolation, zero primitive calls, zero roundtrips', async () => {
    const adapter = new MemoryAdapter('oracle');
    const conn = createConnection(adapter);
    const error = await conn
      .withTransaction(async (tx) => tx.execute(`SELECT 1`), { isolation: 'read-uncommitted' })
      .catch((e: unknown) => e);
    expect(isConnectorError(error)).toBe(true);
    expect((error as ConnectorError).code).toBe('unsupported-isolation');
    expect(adapter.txLog).toEqual([]); // the vendor never saw the request
    expect(adapter.calls).toHaveLength(0);
    expect((error as ConnectorError).message).toMatch(/capabilities.isolationLevels/);
  });

  it('oracle + repeatable-read is gated too; the two supported levels pass through', async () => {
    const adapter = new MemoryAdapter('oracle');
    const conn = createConnection(adapter);
    await expect(
      conn.withTransaction(async (tx) => tx.execute(`SELECT 1`), { isolation: 'repeatable-read' }),
    ).rejects.toMatchObject({ code: 'unsupported-isolation' });
    for (const level of ['read-committed', 'serializable'] as const) {
      await conn.withTransaction(async (tx) => tx.execute(`SELECT 1`), { isolation: level });
    }
    expect(adapter.txLog).toEqual(['begin:read-committed', 'commit', 'begin:serializable', 'commit']);
  });

  it('pg and mariadb accept all four unified levels (matrix-pinned) and pass them to begin', async () => {
    for (const driver of ['pg', 'mariadb'] as const) {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      for (const level of ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] as const) {
        await conn.withTransaction(async (tx) => {
          expect(tx.isolation).toBe(level);
          await tx.execute(`SELECT 1`);
        }, { isolation: level });
      }
      expect(adapter.txLog).toEqual([
        'begin:read-uncommitted', 'commit',
        'begin:read-committed', 'commit',
        'begin:repeatable-read', 'commit',
        'begin:serializable', 'commit',
      ]);
    }
  });

  it('adapter without transaction primitives: transactions-unsupported, zero roundtrips', async () => {
    const adapter = new MemoryAdapter('pg');
    adapter.provideTransactions = false;
    const conn = createConnection(adapter);
    await expect(
      conn.withTransaction(async (tx) => tx.execute(`SELECT 1`)),
    ).rejects.toMatchObject({ code: 'transactions-unsupported' });
    expect(adapter.calls).toHaveLength(0);
  });

  it('driver without the savepoints capability: unsupported-savepoint before any primitive call', async () => {
    const noSavepoints: Capabilities = {
      outBinds: true,
      outBindsEmulated: false,
      packages: false,
      packageIntrospection: false,
      perRowBatchErrors: false,
      batchAbortOnFirstError: true,
      batchMechanism: 'prepared-loop',
      connectionTagging: false,
      namedBinds: true,
      savepoints: false,
      isolationLevels: [],
    };
    const adapter = new MemoryAdapter('futuredb', noSavepoints);
    const conn = createConnection(adapter);
    await expect(
      conn.withTransaction(async (tx) => {
        await tx.execute(`SELECT 1`);
        await tx.savepoint(`sp1`);
      }),
    ).rejects.toMatchObject({ code: 'unsupported-savepoint' });
    expect(adapter.txLog).toEqual(['begin', 'rollback']); // savepoint never reached the adapter
  });
});

describe('withTransaction: savepoint names and primitive failures', () => {
  it('savepoint names are validated identifiers, injection never reaches the vendor', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    for (const bad of ['sp; DROP TABLE t', '1abc', 'sp name', '', 'spü', 'a'.repeat(64)]) {
      await expect(
        conn.withTransaction(async (tx) => {
          await tx.savepoint(bad);
        }),
      ).rejects.toBeInstanceOf(TypeError); // argument validation: fast, unwrapped
    }
    expect(adapter.txLog.filter((entry) => entry.startsWith('savepoint'))).toEqual([]);
  });

  it('savepoint sequence is logged in dialect-neutral order; primitives get the open transaction', async () => {
    const adapter = new MemoryAdapter('oracle');
    const conn = createConnection(adapter);
    await conn.withTransaction(async (tx) => {
      await tx.execute(`INSERT INTO t VALUES (:v)`, { v: 1 });
      await tx.savepoint(`outer_sp`);
      await tx.execute(`INSERT INTO t VALUES (:v)`, { v: 2 });
      await tx.rollbackTo(`outer_sp`);
      await tx.releaseSavepoint(`outer_sp`);
    });
    expect(adapter.txLog).toEqual([
      'begin',
      'savepoint:outer_sp',
      'rollbackTo:outer_sp',
      'release:outer_sp',
      'commit',
    ]);
  });

  it('failing savepoint primitive surfaces as a wrapped ConnectorError and rolls the transaction back', async () => {
    const adapter = new MemoryAdapter('mariadb');
    const conn = createConnection(adapter);
    adapter.savepointFailWith = new Error('vendor refused the savepoint');
    const error = await conn
      .withTransaction(async (tx) => {
        await tx.savepoint(`sp1`);
      })
      .catch((e: unknown) => e);
    expect(isConnectorError(error)).toBe(true);
    expect((error as ConnectorError).code).toBe('vendor-error');
    expect(adapter.txLog).toEqual(['begin', 'savepoint:sp1', 'rollback']);
  });
});

describe('withTransaction: SQLSTATE 40001 serialization retry hook (contract.md)', () => {
  it('no hook: a 40001 failure just propagates (no silent rerun)', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    let first = true;
    adapter.behavior = () => {
      if (first) {
        first = false;
        throw serializationFailure();
      }
      return { rowCount: 0 };
    };
    await expect(
      conn.withTransaction(async (tx) => {
        await tx.execute(`UPDATE acct SET v = v + 1`);
      }, { isolation: 'serializable' }),
    ).rejects.toMatchObject({ sqlState: '40001' });
    expect(adapter.txLog).toEqual(['begin:serializable', 'rollback']);
  });

  it('hook approves once: whole callback reruns after a full rollback of the failed attempt', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    let first = true;
    adapter.behavior = () => {
      if (first) {
        first = false;
        throw serializationFailure();
      }
      return { rowCount: 1 };
    };
    const hookCalls: number[] = [];
    const rows = await conn.withTransaction(
      async (tx) => {
        const result = await tx.execute(`UPDATE acct SET v = v + 1`);
        return result.rowCount;
      },
      {
        isolation: 'serializable',
        onSerializationFailure: (info) => {
          hookCalls.push(info.attempt);
          expect(info.error.sqlState).toBe('40001');
          return info.attempt <= 2; // the hook caps its own reruns
        },
      },
    );
    expect(rows).toBe(1);
    expect(hookCalls).toEqual([1]);
    expect(adapter.txLog).toEqual(['begin:serializable', 'rollback', 'begin:serializable', 'commit']);
  });

  it('hook denial ends the loop: the serialization failure surfaces', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    adapter.behavior = () => {
      throw serializationFailure();
    };
    let seen = 0;
    await expect(
      conn.withTransaction(
        async (tx) => {
          await tx.execute(`UPDATE acct SET v = v + 1`);
        },
        {
          isolation: 'serializable',
          onSerializationFailure: () => {
            seen += 1;
            return false;
          },
        },
      ),
    ).rejects.toMatchObject({ sqlState: '40001' });
    expect(seen).toBe(1);
  });

  it('a throwing hook wins as a ConnectorError with the serialization failure kept as cause', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    adapter.behavior = () => {
      throw serializationFailure();
    };
    const hookBoom = new Error('hook itself broke');
    const error = await conn
      .withTransaction(
        async (tx) => {
          await tx.execute(`UPDATE acct SET v = v + 1`);
        },
        { isolation: 'serializable', onSerializationFailure: () => { throw hookBoom; } },
      )
      .catch((e: unknown) => e);
    expect(isConnectorError(error)).toBe(true);
    expect((error as Error).cause).toBe(hookBoom);
    expect(adapter.txLog).toEqual(['begin:serializable', 'rollback']);
  });

  it('non-40001 failures never consult the hook', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    adapter.failWith = new ConnectorError('vendor-error', 'deadlock-ish', { sqlState: '40P01' });
    let consulted = false;
    await expect(
      conn.withTransaction(
        async (tx) => {
          await tx.execute(`SELECT 1`);
        },
        { onSerializationFailure: () => { consulted = true; return true; } },
      ),
    ).rejects.toMatchObject({ sqlState: '40P01' });
    expect(consulted).toBe(false);
  });
});

describe('withTransaction: argument validation (core TypeErrors, no roundtrip)', () => {
  it('non-function work, bad isolation, non-function hook are all rejected up front', async () => {
    const adapter = new MemoryAdapter('pg');
    const conn = createConnection(adapter);
    await expect(
      (conn.withTransaction as unknown as (w: unknown) => Promise<unknown>)('not a function'),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      conn.withTransaction(async () => 1, { isolation: 'read-something' as never }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      conn.withTransaction(async () => 1, { onSerializationFailure: 'nope' as never }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(adapter.calls).toHaveLength(0);
    expect(adapter.txLog).toEqual([]);
  });
});
