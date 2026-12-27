/**
 * Unified `executeMany` (roadmap.md P6, docs/contract.md).
 *
 * `runExecuteMany` is the single implementation of the batch contract on
 * top of the adapter `executeBatch` primitive - the P5 pattern for
 * transactions repeated for batching. The core owns everything identical
 * across drivers: per-row strictness BEFORE any roundtrip, the empty
 * batch short-circuit, option validation, capability gating
 * (`perRowBatchErrors`), chunking policy, the unified result/error shape
 * and the event seam. The mechanism itself is whatever the adapter's
 * capability entry pins (`batchMechanism`); the core never branches on a
 * driver name (roadmap rule: no adapter special cases in the core).
 *
 * The silent row-by-row fallback is forbidden (roadmap P6): an adapter
 * without a batch primitive refuses (`batch-unsupported`) instead of
 * degrading; row-by-row execution happens only through the explicit
 * `rowByRow: true` option.
 */
import { normalizeBinds, requiresOutBinds } from './bind-normalize.js';
import { maskSql, scanPlaceholders } from './bind-scan.js';
import {
  asConnectorError,
  ConnectorContractError,
  ConnectorError,
  withRowIndex,
} from './errors.js';
import type { ConnectionEventName, ConnectionEvents } from './events.js';
import type {
  AdapterBatchResult,
  Bindings,
  ColumnMetaData,
  DriverAdapter,
  ExecuteManyOptions,
  ExecuteManyResult,
  ExecuteOptions,
  ExtraBindsPolicy,
  NormalizedBind,
  ResolvedBindMode,
  ResultSet,
} from './types.js';

/** The core `Connection.execute` injected for the explicit row-by-row path. */
export type CoreExecute = (
  sql: string,
  binds?: Bindings,
  options?: ExecuteOptions,
) => Promise<ResultSet>;

/** The connection's event emitter (same seam `execute` uses). */
export type ConnectionEmit = <K extends ConnectionEventName>(
  event: K,
  payload: ConnectionEvents[K],
) => void;

/**
 * Split rows into chunks of at most `chunkSize` rows (core-owned
 * chunking, roadmap section 4). `chunkSize` undefined or >= rows.length
 * means one chunk: the default batch stays a single vendor call, so its
 * atomicity is exactly the mechanism's (docs/contract.md).
 */
export function chunkRows<T>(rows: readonly T[], chunkSize: number | undefined): T[][] {
  if (chunkSize === undefined || chunkSize >= rows.length) return [rows.slice()];
  const chunks: T[][] = [];
  for (let start = 0; start < rows.length; start += chunkSize) {
    chunks.push(rows.slice(start, start + chunkSize));
  }
  return chunks;
}

function batchUnsupported(driver: string, mechanism: string): ConnectorError {
  return new ConnectorError(
    'batch-unsupported',
    `[db-connector] driver "${driver}" adapter provides no batch primitive ` +
      `(DriverAdapter.executeBatch missing; capabilities.batchMechanism: "${mechanism}"); ` +
      `executeMany refuses instead of silently degrading to row-by-row - pass ` +
      `options.rowByRow: true to run the rows one by one on purpose (roadmap P6)`,
  );
}

function unsupportedPerRowErrors(driver: string): ConnectorError {
  return new ConnectorError(
    'unsupported-per-row-errors',
    `[db-connector] driver "${driver}" does not collect per-row batch errors ` +
      `(capabilities.perRowBatchErrors = false, batchAbortOnFirstError = true: the batch ` +
      `aborts at the first failing row without per-row detail); perRowErrors refused ` +
      `before the roundtrip, see docs/capabilities.md (roadmap P6)`,
  );
}

/**
 * Execute `sql` once per row of `rows` on `adapter` through the unified
 * contract. `execute` is the core `Connection.execute` (used only by the
 * explicit `rowByRow` escape hatch, so per-row strictness and events stay
 * on the normal path); `emit` is the connection's event seam.
 */
export async function runExecuteMany(
  adapter: DriverAdapter,
  execute: CoreExecute,
  emit: ConnectionEmit,
  sql: string,
  rows: readonly Bindings[],
  options?: ExecuteManyOptions,
): Promise<ExecuteManyResult> {
  if (typeof sql !== 'string' || sql === '') {
    throw new TypeError('[db-connector] sql must be a non-empty string');
  }
  if (!Array.isArray(rows)) {
    throw new TypeError('[db-connector] executeMany: rows must be an array of bind sets');
  }
  const autoCommit = options?.autoCommit ?? true;
  if (typeof autoCommit !== 'boolean') {
    throw new TypeError('[db-connector] options.autoCommit must be a boolean');
  }
  const perRowErrors = options?.perRowErrors ?? false;
  if (typeof perRowErrors !== 'boolean') {
    throw new TypeError('[db-connector] options.perRowErrors must be a boolean');
  }
  const rowByRow = options?.rowByRow ?? false;
  if (typeof rowByRow !== 'boolean') {
    throw new TypeError('[db-connector] options.rowByRow must be a boolean');
  }
  if (perRowErrors && rowByRow) {
    throw new TypeError(
      '[db-connector] executeMany: perRowErrors and rowByRow contradict each other; ' +
        'a row-by-row run aborts at the first failing row and never collects ' +
        'per-row errors (docs/contract.md)',
    );
  }
  const chunkSize = options?.chunkSize;
  if (chunkSize !== undefined && (!Number.isInteger(chunkSize) || chunkSize <= 0)) {
    throw new TypeError('[db-connector] options.chunkSize must be a positive integer');
  }
  const extraBinds: ExtraBindsPolicy = options?.extraBinds ?? 'error';

  // Empty batch: no roundtrip, no events (JDBC parity; the pre-P6
  // adapter-level seam already short-circuited this way).
  if (rows.length === 0) return { rowCount: 0 };

  const masked = maskSql(sql);
  const started = performance.now();

  // 1. Per-row strictness, all of it BEFORE any roundtrip (criterion 1):
  //    the same scan for every row, so every row faces the identical
  //    placeholder contract (roadmap 3.1 array binding).
  let normalizedRows: NormalizedBind[][];
  let bindMode: ResolvedBindMode;
  let hasOut = false;
  try {
    const scan = scanPlaceholders(sql);
    const seenWarnings = new Set<string>();
    const perRow: NormalizedBind[][] = [];
    let mode: ResolvedBindMode = 'none';
    for (const row of rows) {
      const normalized = normalizeBinds(scan, row, extraBinds);
      mode = normalized.mode;
      for (const warning of normalized.warnings) {
        // One row's warning shape repeats across homogeneous rows: emit
        // each distinct notice once per call, not once per row.
        const key = `${warning.code}\u0000${warning.message}\u0000${warning.bindName ?? ''}`;
        if (seenWarnings.has(key)) continue;
        seenWarnings.add(key);
        emit('warning', { ...warning });
      }
      if (requiresOutBinds(normalized.binds)) hasOut = true;
      perRow.push(normalized.binds);
    }
    normalizedRows = perRow;
    bindMode = mode;

    // 2. Capability gates, before the roundtrip (roadmap 2: refuse and
    //    explain, never stay silent).
    if (hasOut && !adapter.capabilities.outBinds) {
      throw new ConnectorContractError(
        'unsupported-out-param',
        `driver "${adapter.driver}" does not support OUT/INOUT binds ` +
          `(capabilities.outBinds = false); executeMany rows requested them (roadmap 3.4)`,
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
    if (perRowErrors && !adapter.capabilities.perRowBatchErrors) {
      throw unsupportedPerRowErrors(adapter.driver);
    }
  } catch (error) {
    if (error instanceof TypeError) throw error;
    const wrapped = asConnectorError(error);
    emit('error', { maskedSql: masked, durationMs: performance.now() - started, error: wrapped });
    throw wrapped;
  }

  // 3. Explicit row-by-row escape hatch: loop the core execute, which
  //    keeps per-row events and error wrapping on the normal path. It
  //    aborts at the first failing row (that failure carries `rowIndex`);
  //    it is never reached implicitly.
  if (rowByRow) {
    const dmlRowCounts: number[] = [];
    let rowCount = 0;
    const mergedRows: unknown[] = [];
    let mergedMetaData: ColumnMetaData[] | undefined;
    let sawRows = false;
    for (let index = 0; index < rows.length; index += 1) {
      let result: ResultSet;
      try {
        result = await execute(sql, rows[index], {
          autoCommit,
          extraBinds,
          vendorOptions: options?.vendorOptions,
        });
      } catch (error) {
        if (error instanceof ConnectorError) throw withRowIndex(error, index);
        throw error; // core TypeErrors keep their identity (contract)
      }
      const affected = result.rowCount ?? 0;
      dmlRowCounts.push(affected);
      rowCount += affected;
      // Review N2: the escape hatch is row-wise `execute`, so result
      // rows (RETURNING) merge across the rows exactly like the
      // mechanism paths do; outBinds stay array-DML-only (contract).
      if (result.rows !== undefined) {
        sawRows = true;
        mergedRows.push(...result.rows);
      }
      if (mergedMetaData === undefined && result.metaData !== undefined) {
        mergedMetaData = result.metaData;
      }
    }
    const merged: ExecuteManyResult = { rowCount, dmlRowCounts };
    if (sawRows) merged.rows = mergedRows;
    if (mergedMetaData !== undefined) merged.metaData = mergedMetaData;
    return merged;
  }

  // 4. Mechanism path: the adapter implements the mechanism pinned in its
  //    capability entry; a missing primitive is a refusal, never a
  //    silent degradation (criterion: no implicit row-by-row).
  const startedRoundtrip = performance.now();
  try {
    const executeBatch = adapter.executeBatch;
    if (typeof executeBatch !== 'function') {
      throw batchUnsupported(adapter.driver, adapter.capabilities.batchMechanism);
    }

    emit('before-execute', {
      maskedSql: masked,
      bindMode,
      bindCount: normalizedRows[0]?.length ?? 0,
      hasOutBinds: hasOut,
      rowCount: rows.length,
    });

    const batchResult: AdapterBatchResult = await executeBatch.call(adapter, {
      sql,
      bindMode,
      rows: normalizedRows,
      autoCommit,
      chunkSize,
      perRowErrors,
      vendorOptions: options?.vendorOptions,
    });

    const result: ExecuteManyResult = { rowCount: batchResult.rowCount };
    if (batchResult.rows !== undefined) result.rows = batchResult.rows;
    if (batchResult.metaData !== undefined) result.metaData = batchResult.metaData;
    if (batchResult.dmlRowCounts !== undefined) result.dmlRowCounts = batchResult.dmlRowCounts;
    if (batchResult.batchErrors !== undefined) result.batchErrors = batchResult.batchErrors;
    if (batchResult.outBinds !== undefined) result.outBinds = batchResult.outBinds;
    if (hasOut && result.outBinds === undefined) result.outBinds = {};

    emit('after-execute', {
      maskedSql: masked,
      durationMs: performance.now() - startedRoundtrip,
      rowCount: result.rowCount,
    });
    return result;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    const wrapped = asConnectorError(error);
    emit('error', { maskedSql: masked, durationMs: performance.now() - started, error: wrapped });
    throw wrapped;
  }
}
