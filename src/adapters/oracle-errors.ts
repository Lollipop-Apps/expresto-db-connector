/**
 * Oracle error mapping (roadmap P2, roadmap 3.3): vendor NJS-/ORA-codes
 * land on the five contract codes where they mean the same contract
 * violation, everything else on `vendor-error` with `vendorCode`,
 * `sqlState` and `cause` preserved. Oracle reports no SQLSTATE of its own;
 * the SQLSTATE column below is the connector's documented class mapping
 * (docs/adapters-oracle.md), never a claim about what Oracle sent.
 *
 * The code families were verified against the live 23.x instance during
 * P2 (thin mode): missing table `ORA-00942`, server-side string-to-number
 * conversion `ORA-01722`, driver-side bind value/type mismatch `NJS-011`,
 * unique constraint `ORA-00001`, not-null `ORA-01400`, thick init without
 * client libraries `DPI-1047`, thick init after thin use `NJS-118`.
 * Oracledb errors carry the code in `.code` (not `.errorCode`).
 */
import {
  asConnectorError,
  ConnectorContractError,
  ConnectorError,
  isConnectorError,
  VENDOR_ERROR_CODE,
} from '../errors.js';
import type { ConnectorErrorCode } from '../types.js';

/** Vendor codes that ARE a contract violation (roadmap 3.2/3.3 mapping). */
export const ORACLE_TO_CONTRACT_CODES: Readonly<Record<string, ConnectorErrorCode>> = {
  // placeholder without value (roadmap 3.2 row 1): thin and thick spellings
  'NJS-098': 'unknown-placeholder',
  'ORA-01008': 'unknown-placeholder',
  // bind key without placeholder (roadmap 3.2 row 2): thin and thick spellings
  'NJS-097': 'missing-placeholder',
  'ORA-01036': 'missing-placeholder',
  // named and positional mixed (roadmap 3.1; the core catches this first,
  // the mapping covers vendorOptions escape hatches and thick mode)
  'NJS-055': 'mixed-bind-modes',
};

/**
 * Connector-synthesized SQLSTATE classes for common Oracle failures.
 * Oracle itself sends no SQLSTATE; applications switching vendors get the
 * standard class here while `vendorCode` keeps the exact ORA code.
 */
export const ORACLE_SQLSTATE_CODES: Readonly<Record<string, string>> = {
  'ORA-00001': '23000', // unique constraint violated (integrity constraint class)
  'ORA-01400': '23502', // cannot insert NULL (ISO not-null violation)
  'ORA-02291': '23503', // integrity constraint violated - parent key not found
  'ORA-02292': '23503', // integrity constraint violated - child record found
  'ORA-01438': '22003', // value larger than specified precision
  'ORA-01722': '22018', // invalid character: string-to-number conversion failed
  'ORA-00942': '42S02', // table or view does not exist
  'ORA-00904': '42S22', // invalid identifier
  'ORA-01017': '28000', // invalid credential / logon denied
};

const VENDOR_CODE_RE = /\b((?:ORA|NJS|DPI)-\d+)\b/;

interface OracleErrorShape {
  code?: unknown;
  message?: unknown;
}

/** Exact vendor code of an oracledb failure: `.code` first, message prefix as fallback. */
export function oracleErrorCode(error: unknown): string | undefined {
  if (typeof error === 'string') return VENDOR_CODE_RE.exec(error)?.[1];
  if (typeof error !== 'object' || error === null) return undefined;
  const shape = error as OracleErrorShape;
  if (typeof shape.code === 'string' && shape.code !== '') return shape.code;
  if (typeof shape.code === 'number' && Number.isFinite(shape.code)) return String(shape.code);
  if (typeof shape.message === 'string') return VENDOR_CODE_RE.exec(shape.message)?.[1];
  return undefined;
}

/**
 * Map anything thrown by node-oracledb onto the connector error family.
 * Contract-violating vendor codes become `ConnectorContractError` (with the
 * vendor code preserved); everything else becomes `vendor-error` through
 * the shared core wrapper, keeping `vendorCode`, mapped `sqlState` and
 * `cause`. Already-wrapped errors pass through unchanged.
 */
export function mapOracleError(error: unknown): ConnectorError {
  if (isConnectorError(error)) return error;
  const vendorCode = oracleErrorCode(error);
  const contractCode = vendorCode === undefined ? undefined : ORACLE_TO_CONTRACT_CODES[vendorCode];
  if (contractCode !== undefined) {
    const message =
      error instanceof Error && error.message !== ''
        ? error.message
        : `Oracle error ${vendorCode}`;
    return new ConnectorContractError(contractCode, message, error, { vendorCode });
  }
  return asConnectorError(error, {
    vendorCode,
    sqlState: vendorCode === undefined ? undefined : ORACLE_SQLSTATE_CODES[vendorCode],
  });
}

/**
 * Enable node-oracledb thick mode (roadmap P2: validated option, thin
 * stays the default). Must run before any connection or pool exists.
 * Without Oracle Client libraries the driver fails with DPI-1047; after
 * thin connections exist with NJS-118 - both surface as `vendor-error`
 * with the vendor code and original cause, plus actionable guidance.
 */
export function initThickMode(
  client: { initOracleClient(options?: Record<string, unknown>): unknown },
  thickOptions?: Record<string, unknown>,
): void {
  try {
    client.initOracleClient(thickOptions);
  } catch (error) {
    const vendorCode = oracleErrorCode(error);
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConnectorError(
      VENDOR_ERROR_CODE,
      `[db-connector] oracle: mode 'thick' needs Oracle Client libraries (19 or later) on this host; loading them failed${vendorCode === undefined ? '' : ` with ${vendorCode}`}. Install an Oracle Instant Client (or run on a host that has one), or use mode 'thin' - the default, no client libraries needed. Driver detail: ${detail}`,
      { vendorCode, cause: error },
    );
  }
}
