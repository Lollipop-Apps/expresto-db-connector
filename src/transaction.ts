/**
 * Unified transactions (roadmap.md P5, docs/transactions.md).
 *
 * `runWithTransaction` is the single implementation of the withTransaction
 * contract on top of the adapter `transactions` primitives. All three
 * drivers share this file: commit-on-return, rollback-on-throw, the
 * guaranteed session release (the adapters release in their `finally`),
 * capability gating for isolation levels, savepoint name validation and
 * the SQLSTATE 40001 retry hook. Vendor dialect differences never leak in
 * here - they live in the adapters' primitives.
 */
import { asConnectorError, ConnectorError, isConnectorError } from './errors.js';
import type {
  DriverAdapter,
  ResultSet,
  Bindings,
  ExecuteOptions,
  Transaction,
  TransactionIsolationLevel,
  TransactionOptions,
  TransactionPrimitives,
} from './types.js';

/** SQLSTATE class `transaction_rollback` / serialization failure. */
const SERIALIZATION_SQLSTATE = '40001';

/**
 * Savepoint names are interpolated into the dialect statements, so they
 * arrive here as validated plain SQL identifiers: ASCII letter first,
 * letters/digits/underscore after, at most 63 characters (the shortest
 * v1 vendor limit is pg's 63-byte identifier cap). Anything else is a
 * programming error, never passed to the vendor.
 */
const SAVEPOINT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** All four unified levels; used for argument validation, not support. */
export const TRANSACTION_ISOLATION_LEVELS: readonly TransactionIsolationLevel[] = [
  'read-uncommitted',
  'read-committed',
  'repeatable-read',
  'serializable',
];

/** True when the error is a serialization failure (rerunnable by contract). */
export function isSerializationFailure(error: unknown): boolean {
  return isConnectorError(error) && error.sqlState === SERIALIZATION_SQLSTATE;
}

/** Validate a savepoint name or throw TypeError (argument validation). */
export function assertSavepointName(name: unknown): string {
  if (typeof name !== 'string' || !SAVEPOINT_NAME_RE.test(name)) {
    throw new TypeError(
      `[db-connector] savepoint name must be a plain SQL identifier ` +
        `(${SAVEPOINT_NAME_RE.source}), got ${JSON.stringify(String(name))}`,
    );
  }
  return name;
}

/** Refusal raised before any roundtrip when the driver lacks the level. */
function unsupportedIsolation(driver: string, level: string, supported: readonly string[]): ConnectorError {
  return new ConnectorError(
    'unsupported-isolation',
    `[db-connector] driver "${driver}" does not support isolation level "${level}" ` +
      `(capabilities.isolationLevels: ${supported.length > 0 ? supported.join(', ') : 'none'}); ` +
      `refused before the roundtrip, see docs/capabilities.md (roadmap P5)`,
  );
}

function transactionsUnsupported(driver: string, what: string): ConnectorError {
  return new ConnectorError(
    'transactions-unsupported',
    `[db-connector] driver "${driver}" adapter provides no transaction primitives ` +
      `(DriverAdapter.transactions missing); ${what} is unavailable (roadmap P5)`,
  );
}

/**
 * Execute `work` inside one transaction on `adapter`.
 *
 * `executeInTx` is the core `Connection.execute` (strictness, events and
 * error wrapping stay on the normal path); the runner only pins
 * `autoCommit: false`. See docs/transactions.md for the pinned semantics.
 */
export async function runWithTransaction<T>(
  adapter: DriverAdapter,
  executeInTx: (sql: string, binds?: Bindings, options?: ExecuteOptions) => Promise<ResultSet>,
  work: (tx: Transaction) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  if (typeof work !== 'function') {
    throw new TypeError('[db-connector] withTransaction: work must be an async function');
  }
  if (options !== undefined && typeof options !== 'object') {
    throw new TypeError('[db-connector] withTransaction: options must be an object');
  }
  const isolation = options?.isolation;
  if (isolation !== undefined && !TRANSACTION_ISOLATION_LEVELS.includes(isolation)) {
    throw new TypeError(
      `[db-connector] withTransaction: options.isolation must be one of ` +
        `${TRANSACTION_ISOLATION_LEVELS.join(', ')}, got ${JSON.stringify(String(isolation))}`,
    );
  }
  const hook = options?.onSerializationFailure;
  if (hook !== undefined && typeof hook !== 'function') {
    throw new TypeError(
      '[db-connector] withTransaction: options.onSerializationFailure must be a function',
    );
  }

  const txs = adapter.transactions;
  if (txs === undefined) throw transactionsUnsupported(adapter.driver, 'withTransaction');

  // Capability gate BEFORE any roundtrip (criterion: Oracle has no READ
  // UNCOMMITTED - the vendor must never see the request, docs/contract.md).
  if (isolation !== undefined && !adapter.capabilities.isolationLevels.includes(isolation)) {
    throw unsupportedIsolation(
      adapter.driver,
      isolation,
      adapter.capabilities.isolationLevels,
    );
  }

  const tx = makeTransaction(adapter, txs, executeInTx, isolation);
  let attempt = 0;
  for (;;) {
    try {
      await txs.begin(isolation);
      const result = await work(tx);
      await txs.commit();
      return result;
    } catch (error) {
      // Guaranteed release on EVERY path (acceptance criterion): the
      // rollback attempt runs first, even for programming errors. The
      // adapters' rollback() releases in their `finally` and is a no-op
      // when nothing is held, so this is safe after a failed begin too.
      try {
        await txs.rollback();
      } catch {
        /* secondary failure swallowed by contract */
      }
      // Programming errors keep their identity (contract: TypeError fast-fails).
      if (error instanceof TypeError) throw error;
      const primary = asConnectorError(error);
      // A secondary rollback failure never masks the primary error (JDBC parity).
      if (hook !== undefined && isSerializationFailure(primary)) {
        let approved: boolean;
        try {
          approved = (await hook({ attempt: attempt + 1, error: primary })) === true;
        } catch (hookError) {
          if (hookError instanceof TypeError) throw hookError;
          throw new ConnectorError(
            'vendor-error',
            `[db-connector] withTransaction: onSerializationFailure hook threw while deciding ` +
              `whether to rerun after SQLSTATE ${SERIALIZATION_SQLSTATE}; the hook error wins, ` +
              `the serialization failure stays visible as its cause`,
            { cause: hookError },
          );
        }
        if (approved) {
          attempt += 1;
          continue;
        }
      }
      throw primary;
    }
  }
}

function makeTransaction(
  adapter: DriverAdapter,
  txs: TransactionPrimitives,
  executeInTx: (sql: string, binds?: Bindings, options?: ExecuteOptions) => Promise<ResultSet>,
  isolation: TransactionIsolationLevel | undefined,
): Transaction {
  function requireSavepoints(what: string): void {
    if (!adapter.capabilities.savepoints) {
      throw new ConnectorError(
        'unsupported-savepoint',
        `[db-connector] driver "${adapter.driver}" does not support savepoints ` +
          `(capabilities.savepoints = false); ${what} refused before the roundtrip ` +
          `(roadmap P5)`,
      );
    }
  }
  async function runPrimitive(
    what: string,
    name: string,
    primitive: ((n: string) => Promise<void>) | undefined,
  ): Promise<void> {
    const opName = `${what} savepoint operation`;
    requireSavepoints(opName);
    if (typeof primitive !== 'function') throw transactionsUnsupported(adapter.driver, opName);
    try {
      await primitive.call(txs, name);
    } catch (error) {
      throw asConnectorError(error);
    }
  }

  return {
    driver: adapter.driver,
    isolation,
    execute(sql, binds, options) {
      if (options?.autoCommit === true) {
        throw new TypeError(
          '[db-connector] tx.execute: autoCommit cannot be true inside withTransaction; ' +
            'the transaction owns the commit point (docs/transactions.md)',
        );
      }
      return executeInTx(sql, binds, { ...options, autoCommit: false });
    },
    savepoint(name) {
      return runPrimitive('SAVEPOINT', assertSavepointName(name), txs.savepoint);
    },
    rollbackTo(name) {
      return runPrimitive('ROLLBACK TO', assertSavepointName(name), txs.rollbackToSavepoint);
    },
    releaseSavepoint(name) {
      return runPrimitive('RELEASE SAVEPOINT', assertSavepointName(name), txs.releaseSavepoint);
    },
  };
}
