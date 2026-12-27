/**
 * Shared LIVE corpus for the P5 unified-transaction suites (roadmap P5,
 * docs/transactions.md). Like the T1 shop corpus, the per-dialect data
 * (DDL, readback SQL, kill statements, pinned server facts) lives in
 * tx-dialects.json - structural test code only in here, byte-identical
 * data tables in three files would be a SonarJS clone.
 *
 * The corpus proves what ALL three drivers must do identically:
 * COMMIT on return, ROLLBACK on throw, guaranteed session return,
 * savepoint nesting (inner rollback keeps the outer work), and the
 * isolation levels the capability matrix promises. Driver-specific
 * proofs (pg aborted state + SSI hook, MariaDB dirty read + deadlock,
 * Oracle capability gating + seam rollback failure) live in the lanes.
 *
 * Skip semantics per docs/testing.md; suites are idempotent over their
 * own dbconn_p5_* objects (drop-before-create, safe for the required
 * double run).
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createConnection } from '../../src/connection';
import { isConnectorError } from '../../src/errors';
import type { AdapterExecuteRequest, Capabilities, ResultSet, TransactionIsolationLevel } from '../../src/types';
import { captureError } from '../harness/live-suite';
import { columnValues } from './shop-corpus';

/** One driver's dialect data from tx-dialects.json (guarded by tx-dialects.test.ts). */
export interface TxDialect {
  tableName: string;
  deferredTableName: string | null;
  dropStatements: string[];
  missingObjectCode: string;
  createStatements: string[];
  isolationReadback: string | null;
  defaultIsolation: string | null;
  supportedLevels: TransactionIsolationLevel[];
  isolationReadbackExpect?: Record<string, string>;
  gatedLevels?: TransactionIsolationLevel[];
  sessionPidSql: string | null;
  killSql: string | null;
  commitFailureKind: 'deferred-constraint' | 'kill';
  commitFailureCodes: string[];
  serializationVendorCode: string;
  releaseSavepointIsNoop: boolean;
}

/** The live adapter surface the corpus needs (all three adapters satisfy it). */
export interface TxLiveAdapter {
  readonly driver: string;
  readonly capabilities: Capabilities;
  execute(request: AdapterExecuteRequest): Promise<ResultSet>;
  close(): Promise<void>;
  connectionsInUse(): number | undefined;
}

/** Simple awaitable gate for deterministic cross-session interleavings. */
export function deferred(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Read one scalar (first column of first row), vendor-neutral. */
export async function scalar(conn: { execute(sql: string): Promise<ResultSet> }, sql: string): Promise<unknown> {
  const result = await conn.execute(sql);
  const row = result.rows?.[0];
  return row === undefined ? undefined : columnValues(row)[0];
}

function ddl(adapter: TxLiveAdapter, sql: string, tolerateMissing: boolean, missingCode: string): Promise<unknown> {
  return adapter.execute({ sql, bindMode: 'none', binds: [], autoCommit: true }).catch((error: unknown) => {
    const code = isConnectorError(error) ? error.vendorCode : undefined;
    if (tolerateMissing && code === missingCode) return undefined;
    throw error;
  });
}

/**
 * Register the shared live tests. Call from inside a
 * `describe.skipIf(target === undefined)` block; `makeAdapter` must hand
 * out INDEPENDENT adapter instances (own pools) so cross-session proofs
 * are real sessions, not the same client twice.
 */
export function registerTxCorpus(dialect: TxDialect, makeAdapter: () => TxLiveAdapter): void {
  const t = dialect.tableName;

  async function setup(): Promise<TxLiveAdapter> {
    const adapter = makeAdapter();
    for (const sql of dialect.dropStatements) {
      await ddl(adapter, sql, true, dialect.missingObjectCode);
    }
    for (const sql of dialect.createStatements) {
      await ddl(adapter, sql, false, dialect.missingObjectCode);
    }
    return adapter;
  }

  beforeAll(async () => {
    const adapter = await setup();
    await adapter.close();
  });

  afterAll(async () => {
    const adapter = makeAdapter();
    for (const sql of dialect.dropStatements) {
      // best-effort hygiene: a failed earlier test may still hold locks;
      // the next run's beforeAll/setup recreates everything anyway.
      await ddl(adapter, sql, true, dialect.missingObjectCode).catch(() => undefined);
    }
    await adapter.close().catch(() => undefined);
  });

  it('withTransaction commits on return; the row is visible to another session', async () => {
    const adapter = await setup();
    const conn = createConnection(adapter);
    const value = await conn.withTransaction(async (tx) => {
      await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 11, v: 100 });
      return 100;
    });
    expect(value).toBe(100);
    expect(adapter.connectionsInUse()).toBe(0); // committed and released
    const other = makeAdapter();
    const otherConn = createConnection(other);
    const seen = await scalar(otherConn, `SELECT v FROM ${t} WHERE id = 11`);
    expect(Number(seen)).toBe(100);
    await other.close();
    await adapter.close();
  });

  it('withTransaction rolls back on throw; the error surfaces as ConnectorError', async () => {
    const adapter = await setup();
    const conn = createConnection(adapter);
    const error = await captureError(() =>
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 12, v: 200 });
        throw new Error('callback decided to fail');
      }),
    );
    expect(error.code).toBe('vendor-error'); // wrapped app error (contract)
    expect(error.message).toContain('callback decided to fail');
    const count = await scalar(conn, `SELECT COUNT(*) FROM ${t} WHERE id = 12`);
    expect(Number(count)).toBe(0); // rolled back
    expect(adapter.connectionsInUse()).toBe(0); // released on the error path too
    await adapter.close();
  });

  it('savepoint nesting: inner rollback keeps the outer work; commit persists the rest', async () => {
    const adapter = await setup();
    const conn = createConnection(adapter);
    await conn.withTransaction(async (tx) => {
      await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 21, v: 1 }); // outer work
      await tx.savepoint(`sp_inner`);
      await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 22, v: 2 }); // inner work
      await tx.rollbackTo(`sp_inner`); // undo only the inner insert
      await tx.releaseSavepoint(`sp_inner`); // Oracle: documented no-op
    });
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM ${t} WHERE id = 21`))).toBe(1);
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM ${t} WHERE id = 22`))).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('savepoint rollback without commit loses everything (rollback path is unconditional)', async () => {
    const adapter = await setup();
    const conn = createConnection(adapter);
    await expect(
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 23, v: 1 });
        await tx.savepoint(`sp_a`);
        await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 24, v: 2 });
        await tx.rollbackTo(`sp_a`);
        throw new Error('fail after partial savepoint work');
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM ${t} WHERE id IN (23, 24)`))).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('isolation levels from the capability matrix open the transaction and read back', async () => {
    const adapter = await setup();
    const conn = createConnection(adapter);
    for (const level of dialect.supportedLevels) {
      await conn.withTransaction(
        async (tx) => {
          expect(tx.isolation).toBe(level);
          if (dialect.isolationReadback !== undefined && dialect.isolationReadback !== null) {
            const result = await tx.execute(dialect.isolationReadback);
            const row = result.rows?.[0];
            const seen = row === undefined ? undefined : columnValues(row)[0];
            expect(String(seen)).toBe(dialect.isolationReadbackExpect?.[level]);
          } else {
            await tx.execute(`SELECT COUNT(*) FROM ${t}`); // vendor has no readback variable
          }
        },
        { isolation: level },
      );
      expect(adapter.connectionsInUse()).toBe(0);
    }
    if (dialect.defaultIsolation !== null && dialect.isolationReadback !== null) {
      // one-shot scope proof: the NEXT default transaction sees the default level
      const seen = await conn.withTransaction(async (tx) => {
        const result = await tx.execute(dialect.isolationReadback!);
        const row = result.rows?.[0];
        return row === undefined ? undefined : String(columnValues(row)[0]);
      });
      expect(seen).toBe(dialect.defaultIsolation);
    }
    await adapter.close();
  });

  it('an invalid savepoint name is a TypeError before anything reaches the server', async () => {
    const adapter = await setup();
    const conn = createConnection(adapter);
    await expect(
      conn.withTransaction(async (tx) => {
        await tx.execute(`INSERT INTO ${t} VALUES (:id, :v)`, { id: 25, v: 1 });
        await tx.savepoint(`sp; DROP TABLE ${t}`);
      }),
    ).rejects.toBeInstanceOf(TypeError);
    // the table survived AND the insert was rolled back by the release guard
    expect(Number(await scalar(conn, `SELECT COUNT(*) FROM ${t} WHERE id = 25`))).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });
}
