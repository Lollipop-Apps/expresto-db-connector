/**
 * Unified error model (roadmap.md section 4): one error class family for
 * all contract violations, plus a wrapper that guarantees no raw vendor
 * error ever crosses the connector boundary (roadmap 3.2-3.4).
 *
 * The five contract codes are the family named in roadmap 3.4; the
 * case-to-code mapping is specified in docs/contract.md. Vendor failures
 * surface as `ConnectorError` with code `vendor-error`, the vendor's own
 * code preserved in `vendorCode`/`sqlState` and the original throwable
 * as `cause`.
 */
import type { ConnectorErrorCode, ConnectorContractErrorInfo } from './types.js';

/** The five contract error codes of the unified family (roadmap 3.4). */
export const CONTRACT_ERROR_CODES: readonly ConnectorErrorCode[] = [
  'unknown-placeholder',
  'missing-placeholder',
  'extra-bind-value',
  'mixed-bind-modes',
  'unsupported-out-param',
];

/** Wrapper code for wrapped vendor failures (not a contract code). */
export const VENDOR_ERROR_CODE = 'vendor-error';

export interface ConnectorErrorOptions {
  sqlState?: string;
  vendorCode?: string;
  cause?: unknown;
  /**
   * 0-based row index within a batch (roadmap P6): set on row failures of
   * `executeMany` so consumers can locate the row without vendor detail.
   */
  rowIndex?: number;
}

/** Base of the connector error family. Nothing else may cross the boundary. */
export class ConnectorError extends Error {
  readonly code: string;
  readonly sqlState?: string;
  readonly vendorCode?: string;
  /** Batch row this error belongs to (roadmap P6); undefined for single executes. */
  readonly rowIndex?: number;

  constructor(code: string, message: string, options?: ConnectorErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ConnectorError';
    this.code = code;
    this.sqlState = options?.sqlState;
    this.vendorCode = options?.vendorCode;
    this.rowIndex = options?.rowIndex;
  }
}

/**
 * Contract violation raised by the core before any roundtrip
 * (strictness, bind-mode mixing, unsupported OUT params).
 */
export class ConnectorContractError extends ConnectorError implements ConnectorContractErrorInfo {
  override readonly code: ConnectorErrorCode;

  /**
   * `info` carries the vendor codes when a contract error was MAPPED from a
   * vendor failure (e.g. Oracle ORA-01008 -> `unknown-placeholder`, roadmap
   * 3.3): the vendor code and SQLSTATE must survive the mapping, not only
   * the wrapped throwable in `cause`.
   */
  constructor(
    code: ConnectorErrorCode,
    message: string,
    cause?: unknown,
    info?: { sqlState?: string; vendorCode?: string },
  ) {
    const options =
      cause === undefined && info === undefined
        ? undefined
        : { cause, sqlState: info?.sqlState, vendorCode: info?.vendorCode };
    super(code, message, options);
    this.name = 'ConnectorContractError';
    this.code = code;
  }
}

/** Type guard for the whole family (contract errors included). */
export function isConnectorError(error: unknown): error is ConnectorError {
  return error instanceof ConnectorError;
}

/**
 * Stamp the 0-based batch row onto an error without changing its class
 * (roadmap P6): an already-stamped error passes through untouched, so the
 * adapter that knows the row keeps priority over any later stamper. The
 * field is contract metadata, not a vendor field, hence stamped rather
 * than copied; `rowIndex` stays readonly for consumers.
 */
export function withRowIndex<T extends ConnectorError>(error: T, rowIndex: number): T {
  if (error.rowIndex === undefined) {
    Object.defineProperty(error, 'rowIndex', {
      value: rowIndex,
      enumerable: false,
      configurable: true,
    });
  }
  return error;
}

interface VendorErrorShape {
  message?: unknown;
  code?: unknown;
  sqlState?: unknown;
}

// Vendor code tokens visible in message text (Oracle families; adapters
// pass exact codes explicitly, this is the fallback for loose throwables).
const MESSAGE_CODE_RE = /\b((?:ORA|NJS)-\d+)\b/;
const SQLSTATE_RE = /^\d{5}$/;

function readStringOrNumber(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/**
 * Normalize anything thrown by an adapter (or worse) into a
 * ConnectorError. Already-wrapped errors pass through unchanged. The
 * original throwable is always kept as `cause`; vendor codes are lifted
 * into `vendorCode`/`sqlState` when recognizable (generic shape:
 * `.code`/`.sqlState` properties, plus the Oracle ORA-/NJS- message
 * prefix). Adapters with richer vendor error shapes pass `details`.
 */
export function asConnectorError(
  error: unknown,
  details?: { vendorCode?: string; sqlState?: string },
): ConnectorError {
  if (isConnectorError(error)) return error;

  const shape: VendorErrorShape =
    typeof error === 'object' && error !== null ? (error as VendorErrorShape) : {};
  const message =
    typeof shape.message === 'string' && shape.message !== ''
      ? shape.message
      : `Non-error thrown by driver: ${String(error)}`;

  let vendorCode = details?.vendorCode ?? readStringOrNumber(shape.code);
  let sqlState = details?.sqlState ?? readStringOrNumber(shape.sqlState);
  if (vendorCode === undefined) vendorCode = MESSAGE_CODE_RE.exec(message)?.[1];
  // pg-style: the SQLSTATE lives in `.code` as a five-character string.
  if (sqlState === undefined && vendorCode !== undefined && SQLSTATE_RE.test(vendorCode)) {
    sqlState = vendorCode;
  }

  return new ConnectorError(VENDOR_ERROR_CODE, message, {
    vendorCode,
    sqlState,
    cause: error,
  });
}
