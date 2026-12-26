/**
 * MariaDB error mapping (roadmap P3, roadmap 3.3/3.4): the driver raises
 * `SqlError`s carrying a numeric `errno`, a real `sqlState` and a symbolic
 * `code` (e.g. `ER_DUP_ENTRY`). The connector contract pins the NUMERIC
 * code as `vendorCode` (the dialect resource and the T1 corpus assert on
 * `'1062'`, `'4025'`, ...), so `errno` wins over the symbolic name; the
 * SQLSTATE is the driver's own (no synthesis needed, unlike Oracle).
 *
 * The families were verified live against the 12.3 test instance
 * (prepared AND text protocol both report the same codes):
 * unique `1062`, CHECK violation `4025` (NOT the documented `3819` -
 * MariaDB raises 4025 ER_CONSTRAINT_FAILED for CHECK failures; the
 * mapping carries reality, docs/contract.md expectation), FK child
 * `1452`, FK parent `1451`, syntax `1064`, missing table `1146`,
 * drop of a missing table `1051`.
 */
import {
  asConnectorError,
  ConnectorContractError,
  ConnectorError,
  isConnectorError,
} from '../errors.js';
import type { ConnectorErrorCode } from '../types.js';

/**
 * Vendor codes that ARE a contract violation (roadmap 3.2/3.3 mapping).
 * The core runs every strictness check before the roundtrip, so these
 * only fire through the vendorOptions escape hatch or when the driver's
 * own lexer sees more than the core scanner did (the `#`-comment
 * boundary, docs/contract.md).
 */
export const MARIADB_TO_CONTRACT_CODES: Readonly<Record<string, ConnectorErrorCode>> = {
  // driver-side "Parameter named x is not set" (roadmap 3.2 row 1)
  '45017': 'unknown-placeholder',
};

/** `(conn:13, no: 1062, SQLState: 23000) ...` message fallback. */
const MESSAGE_CODE_RE = /\bno:\s*(\d+)/;

interface MariaDbErrorShape {
  errno?: unknown;
  code?: unknown;
  sqlState?: unknown;
  message?: unknown;
}

/**
 * Exact numeric vendor code of a mariadb failure: `errno` first (the
 * contract pins numeric codes), then the symbolic/string `code`, then a
 * `no: <digits>` regex over the message for loose throwables.
 */
export function mariadbErrorCode(error: unknown): string | undefined {
  if (typeof error === 'string') return MESSAGE_CODE_RE.exec(error)?.[1];
  if (typeof error !== 'object' || error === null) return undefined;
  const shape = error as MariaDbErrorShape;
  if (typeof shape.errno === 'number' && Number.isFinite(shape.errno)) return String(shape.errno);
  if (typeof shape.errno === 'string' && shape.errno !== '') return shape.errno;
  if (typeof shape.code === 'string' && shape.code !== '') return shape.code;
  if (typeof shape.message === 'string') return MESSAGE_CODE_RE.exec(shape.message)?.[1];
  return undefined;
}

/** Driver SQLSTATE (already standard-shaped; no synthesis). */
export function mariadbSqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const state = (error as MariaDbErrorShape).sqlState;
  return typeof state === 'string' && state !== '' ? state : undefined;
}

/**
 * Map anything thrown by the mariadb driver onto the connector error
 * family. Contract-violating vendor codes become `ConnectorContractError`
 * (vendor code preserved); everything else becomes `vendor-error` through
 * the shared core wrapper, keeping `vendorCode`, the driver's `sqlState`
 * and `cause`. Already-wrapped errors pass through unchanged.
 */
export function mapMariaDbError(error: unknown): ConnectorError {
  if (isConnectorError(error)) return error;
  const vendorCode = mariadbErrorCode(error);
  const sqlState = mariadbSqlState(error);
  const contractCode = vendorCode === undefined ? undefined : MARIADB_TO_CONTRACT_CODES[vendorCode];
  if (contractCode !== undefined) {
    const message =
      error instanceof Error && error.message !== ''
        ? error.message
        : `MariaDB error ${vendorCode}`;
    return new ConnectorContractError(contractCode, message, error, { vendorCode, sqlState });
  }
  return asConnectorError(error, { vendorCode, sqlState });
}
