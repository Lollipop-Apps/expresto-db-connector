/**
 * The core connection (roadmap.md section 4): wraps a thin DriverAdapter
 * and owns everything that is identical across all three drivers -
 * placeholder scanning, strictness before the roundtrip, the unified
 * error model, capability gating, event hooks, unified transactions (P5)
 * and the vendorOptions passthrough. Adapters never see raw application
 * binds; the application never sees raw vendor errors.
 */
import { maskSql, scanPlaceholders } from './bind-scan.js';
import { normalizeBinds, requiresOutBinds } from './bind-normalize.js';
import { runExecuteMany } from './batch.js';
import { asConnectorError, ConnectorContractError } from './errors.js';
import type { ConnectorWarningEvent, ConnectionEventName, ConnectionEvents } from './events.js';
import { runWithTransaction } from './transaction.js';
import type {
  Bindings,
  Capabilities,
  Connection,
  DriverAdapter,
  ExecuteManyOptions,
  ExecuteManyResult,
  ExecuteOptions,
  ExtraBindsPolicy,
  ResultSet,
  Transaction,
  TransactionOptions,
  Unsubscribe,
} from './types.js';

/**
 * Create the application-facing connection around an adapter. Vendor
 * adapters (P2-P4) and the in-memory test double implement DriverAdapter
 * and nothing else; all contract behavior lives here.
 */
export function createConnection(adapter: DriverAdapter): Connection {
  const listeners = new Map<ConnectionEventName, Set<(payload: never) => void>>();

  function emit<K extends ConnectionEventName>(event: K, payload: ConnectionEvents[K]): void {
    const set = listeners.get(event);
    if (set === undefined) return;
    for (const listener of [...set]) {
      // Listener exceptions never break an execution (documented in
      // docs/events-and-vendor-options.md); consumers are observers.
      try {
        (listener as (p: ConnectionEvents[K]) => void)(payload);
      } catch {
        /* observer errors are swallowed by contract */
      }
    }
  }

  async function execute(
    sql: string,
    binds?: Bindings,
    options?: ExecuteOptions,
  ): Promise<ResultSet> {
    if (typeof sql !== 'string' || sql === '') {
      throw new TypeError('[db-connector] sql must be a non-empty string');
    }
    const extraBinds: ExtraBindsPolicy = options?.extraBinds ?? 'error';
    const autoCommit = options?.autoCommit ?? true;
    if (typeof autoCommit !== 'boolean') {
      throw new TypeError('[db-connector] options.autoCommit must be a boolean');
    }

    const masked = maskSql(sql);
    const started = performance.now();
    try {
      // 1-2. Scan + all roadmap 3.2 checks, vendor-neutral, pre-roundtrip.
      const scan = scanPlaceholders(sql);
      const normalized = normalizeBinds(scan, binds, extraBinds);
      for (const warning of normalized.warnings) {
        emit('warning', { ...warning } satisfies ConnectorWarningEvent);
      }

      // 3. Capability gate: refuse and explain instead of staying silent
      //    (roadmap 2: applications branch on real support).
      const hasOut = requiresOutBinds(normalized.binds);
      if (hasOut && !adapter.capabilities.outBinds) {
        const names = normalized.binds
          .filter((b) => b.dir !== 'in')
          .map((b) => b.name ?? `$${(b.index ?? 0) + 1}`)
          .join(', ');
        throw new ConnectorContractError(
          'unsupported-out-param',
          `driver "${adapter.driver}" does not support OUT/INOUT binds ` +
            `(capabilities.outBinds = false); requested: ${names} (roadmap 3.4)`,
        );
      }
      if (hasOut && adapter.capabilities.outBindsEmulated) {
        emit('warning', {
          code: 'out-binds-emulated',
          message:
            `driver "${adapter.driver}" emulates OUT binds (declared-type semantics, ` +
            `no REF CURSOR); see docs/capabilities.md (roadmap 2.1)`,
        });
      }

      // 4. Passthrough request: sql is never rewritten, vendorOptions
      //    travel by reference, unfiltered (roadmap 4).
      const request = {
        sql,
        bindMode: normalized.mode,
        binds: normalized.binds,
        autoCommit,
        vendorOptions: options?.vendorOptions,
      } as const;

      emit('before-execute', {
        maskedSql: masked,
        bindMode: normalized.mode,
        bindCount: normalized.binds.length,
        hasOutBinds: hasOut,
      });

      // 5. The roundtrip; adapter failures never cross raw (roadmap 4).
      const roundtripStarted = performance.now();
      let result: ResultSet;
      try {
        result = await adapter.execute({ ...request });
      } catch (error) {
        throw asConnectorError(error);
      }
      const durationMs = performance.now() - roundtripStarted;

      // 6. Result normalization: OUT binds are always present when asked
      //    for (roadmap 3.4: one normalized shape across three vendors).
      if (hasOut && result.outBinds === undefined) {
        result = { ...result, outBinds: {} };
      }

      emit('after-execute', {
        maskedSql: masked,
        durationMs,
        rowCount: result.rowCount,
      });
      return result;
    } catch (error) {
      // Programming errors (core TypeErrors from argument validation)
      // fail fast and keep their identity; the family and the error
      // event cover contract and vendor failures only.
      if (error instanceof TypeError) throw error;
      const wrapped = asConnectorError(error);
      emit('error', { maskedSql: masked, durationMs: performance.now() - started, error: wrapped });
      throw wrapped;
    }
  }

  return {
    get capabilities(): Capabilities {
      return adapter.capabilities;
    },

    on<K extends ConnectionEventName>(
      event: K,
      listener: (payload: ConnectionEvents[K]) => void,
    ): Unsubscribe {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener as (payload: never) => void);
      return () => {
        set?.delete(listener as (payload: never) => void);
      };
    },

    execute,

    executeMany(
      sql: string,
      rows: readonly Bindings[],
      options?: ExecuteManyOptions,
    ): Promise<ExecuteManyResult> {
      // P6 unified batching: per-row strictness and capability gates run
      // before any roundtrip, the mechanism comes from the adapter's
      // capability entry only (src/batch.ts, docs/contract.md).
      return runExecuteMany(adapter, execute, emit, sql, rows, options);
    },

    withTransaction<T>(
      work: (tx: Transaction) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> {
      // P5 unified transactions: the runner pins autoCommit:false on every
      // statement, so strictness and events keep running on the normal
      // path above; only the commit point moves to the runner.
      return runWithTransaction(adapter, execute, work, options);
    },

    close(): Promise<void> {
      listeners.clear();
      return adapter.close();
    },
  };
}
