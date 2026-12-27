/**
 * In-memory DriverAdapter double for the core unit tests (P1).
 * This is TEST INFRASTRUCTURE, not a vendor adapter: it records what the
 * core sends it, echoes OUT binds, and can be told to fail like a vendor
 * would. No network, no database, no vendor driver.
 *
 * P5 added the transaction primitives: every call lands in `txLog` in
 * order, and `beginFailWith`/`commitFailWith`/`rollbackFailWith`/
 * `savepointFailWith` inject one-shot primitive failures (the runner's
 * error-priority and release guarantees are proven against these).
 */
import { ConnectorError } from '../../src/errors';
import { chunkRows } from '../../src/batch';
import type {
  AdapterBatchRequest,
  AdapterBatchResult,
  AdapterExecuteRequest,
  Capabilities,
  DriverAdapter,
  ResultSet,
  TransactionIsolationLevel,
  TransactionPrimitives,
} from '../../src/types.js';
import { CAPABILITY_MATRIX, type DriverName } from '../../src/capabilities.js';

export interface RecordedCall {
  request: AdapterExecuteRequest;
  /** Identity of the vendorOptions object the caller passed (passthrough proof). */
  vendorOptionsRef: unknown;
}

/** One recorded executeMany primitive call (P6 batch seam). */
export interface RecordedBatchCall {
  request: AdapterBatchRequest;
  /** Chunks the double sent per request (chunkRows over request.chunkSize). */
  chunks: number;
  /** Identity of the vendorOptions object the caller passed (passthrough proof). */
  vendorOptionsRef: unknown;
}

/** Default success shape, or a function computing a result per request. */
export type DoubleBehavior = ResultSet | ((request: AdapterExecuteRequest) => ResultSet);

/** Batch success shape, or a function computing a result per batch request. */
export type DoubleBatchBehavior =
  | AdapterBatchResult
  | ((request: AdapterBatchRequest) => AdapterBatchResult);

export class MemoryAdapter implements DriverAdapter {
  readonly driver: string;
  readonly capabilities: Capabilities;

  /** One entry per roundtrip actually attempted. */
  readonly calls: RecordedCall[] = [];
  /** Successful roundtrips only (calls that did not throw). */
  roundTrips = 0;

  behavior: DoubleBehavior = { rowCount: 0 };
  /** When set, the next execute throws this and clears it. */
  failWith?: unknown;
  /** When set, close() throws this (close-path tests). */
  closeFailWith?: unknown;
  closed = 0;

  // --- P5 transaction double state -------------------------------------
  /** Transaction primitive calls in order, e.g. `begin:serializable`, `savepoint:sp1`. */
  readonly txLog: string[] = [];
  /** One-shot primitive failures (thrown once, then cleared). */
  beginFailWith?: unknown;
  commitFailWith?: unknown;
  rollbackFailWith?: unknown;
  savepointFailWith?: unknown;
  /** False omits the whole `transactions` surface (transactions-unsupported path). */
  provideTransactions = true;
  /** True between begin and commit/rollback (mirrors a held vendor session). */
  txOpen = false;

  // --- P6 batch double state -------------------------------------------
  /** One entry per executeMany primitive call; `chunks` simulates vendor roundtrips. */
  readonly batchCalls: RecordedBatchCall[] = [];
  /** Success shape; default reports one affected row per batch row. */
  batchBehavior: DoubleBatchBehavior = (request) => ({
    rowCount: request.rows.length,
    dmlRowCounts: request.rows.map(() => 1),
  });
  /** When set, the next executeBatch throws this and clears it. */
  batchFailWith?: unknown;
  /** False omits the whole `executeBatch` surface (batch-unsupported path). */
  provideBatch = true;

  constructor(driver: DriverName | string = 'oracle', capabilities?: Capabilities) {
    this.driver = driver;
    this.capabilities = capabilities ?? CAPABILITY_MATRIX[driver as DriverName] ?? {
      outBinds: true,
      outBindsEmulated: false,
      packages: false,
      packageIntrospection: false,
      perRowBatchErrors: false,
      batchAbortOnFirstError: true,
      batchMechanism: 'prepared-loop',
      connectionTagging: false,
      namedBinds: true,
      savepoints: true,
      isolationLevels: [],
    };
  }

  /**
   * P5 transaction primitives mirroring the vendor adapters' rules:
   * eager begin (double begin refused), commit/rollback end the held
   * state (no-op without one, JDBC parity), savepoint operations need an
   * open transaction. Everything is logged for assertions.
   */
  get transactions(): TransactionPrimitives | undefined {
    if (!this.provideTransactions) return undefined;
    return {
      begin: async (isolation?: TransactionIsolationLevel): Promise<void> => {
        this.txLog.push(isolation === undefined ? 'begin' : `begin:${isolation}`);
        if (this.beginFailWith !== undefined) {
          const failure = this.beginFailWith;
          this.beginFailWith = undefined;
          throw failure;
        }
        if (this.txOpen) {
          throw new ConnectorError('transaction-already-active', 'double: transaction already open');
        }
        this.txOpen = true;
      },
      commit: async (): Promise<void> => {
        this.txLog.push('commit');
        this.txOpen = false;
        if (this.commitFailWith !== undefined) {
          const failure = this.commitFailWith;
          this.commitFailWith = undefined;
          throw failure;
        }
      },
      rollback: async (): Promise<void> => {
        this.txLog.push('rollback');
        this.txOpen = false;
        if (this.rollbackFailWith !== undefined) {
          const failure = this.rollbackFailWith;
          this.rollbackFailWith = undefined;
          throw failure;
        }
      },
      savepoint: async (name: string): Promise<void> => {
        this.txLog.push(`savepoint:${name}`);
        if (this.savepointFailWith !== undefined) {
          const failure = this.savepointFailWith;
          this.savepointFailWith = undefined;
          throw failure;
        }
        this.txOpen = true; // savepoints may start the transaction (vendor lazy rule)
      },
      rollbackToSavepoint: async (name: string): Promise<void> => {
        this.txLog.push(`rollbackTo:${name}`);
        this.requireTxOpen('ROLLBACK TO SAVEPOINT');
        this.failSavepointOp();
      },
      releaseSavepoint: async (name: string): Promise<void> => {
        this.txLog.push(`release:${name}`);
        this.requireTxOpen('RELEASE SAVEPOINT');
        this.failSavepointOp();
      },
    };
  }

  private requireTxOpen(op: string): void {
    if (!this.txOpen) {
      throw new ConnectorError('no-active-transaction', `double: ${op} without an open transaction`);
    }
  }

  private failSavepointOp(): void {
    if (this.savepointFailWith !== undefined) {
      const failure = this.savepointFailWith;
      this.savepointFailWith = undefined;
      throw failure;
    }
  }

  get roundtripCount(): number {
    return this.calls.length;
  }

  /**
   * P6 batch primitive double: records every unified `executeMany` call
   * and simulates the chunked vendor roundtrips (`chunkRows` over the
   * request), so tests can assert chunk boundaries without a database.
   * `provideBatch = false` omits the surface (batch-unsupported path).
   */
  get executeBatch():
    | ((request: AdapterBatchRequest) => Promise<AdapterBatchResult>)
    | undefined {
    if (!this.provideBatch) return undefined;
    return async (request: AdapterBatchRequest): Promise<AdapterBatchResult> => {
      const chunks = chunkRows(request.rows, request.chunkSize).length;
      this.batchCalls.push({ request, chunks, vendorOptionsRef: request.vendorOptions });
      if (this.batchFailWith !== undefined) {
        const failure = this.batchFailWith;
        this.batchFailWith = undefined;
        throw failure;
      }
      if (typeof this.batchBehavior === 'function') return this.batchBehavior(request);
      return { ...this.batchBehavior };
    };
  }

  /** Last recorded request, for assertions on the normalized contract surface. */
  lastRequest(): AdapterExecuteRequest {
    const call = this.calls[this.calls.length - 1];
    if (call === undefined) throw new Error('MemoryAdapter: no roundtrip recorded');
    return call.request;
  }

  async execute(request: AdapterExecuteRequest): Promise<ResultSet> {
    this.calls.push({ request, vendorOptionsRef: request.vendorOptions });
    if (this.failWith !== undefined) {
      const failure = this.failWith;
      this.failWith = undefined;
      throw failure;
    }
    this.roundTrips += 1;
    if (typeof this.behavior === 'function') return this.behavior(request);

    const result: ResultSet = { ...this.behavior };
    // Echo OUT/INOUT values so the outBinds normalization path is real:
    // INOUT returns val + marker, pure OUT returns a deterministic value.
    const outs = request.binds.filter((b) => b.dir !== 'in');
    if (outs.length > 0 && result.outBinds === undefined) {
      const outBinds: Record<string, unknown> = {};
      for (const bind of outs) {
        const key = bind.name ?? `$${(bind.index ?? 0) + 1}`;
        outBinds[key] = bind.dir === 'inout' ? `${String(bind.val)}!` : `OUT:${key}`;
      }
      result.outBinds = outBinds;
    }
    return result;
  }

  async close(): Promise<void> {
    this.closed += 1;
    if (this.closeFailWith !== undefined) throw this.closeFailWith;
  }
}
