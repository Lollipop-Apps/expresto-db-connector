/**
 * PostgreSQL error mapping (roadmap P4, roadmap 3.3/3.4): pg errors carry
 * the SQLSTATE directly in `.code`, so the vendor code and the SQLSTATE
 * class are the same five characters and both survive on the wrapped
 * `ConnectorError` (`vendorCode`/`sqlState`, original throwable as
 * `cause`). No raw vendor error ever crosses the connector boundary.
 *
 * The families named in the P4 acceptance were verified live against the
 * dbconn-pg instance (docs/adapters-postgres.md): unique `23505`, check
 * `23514`, FK violated `23503`, FK not found `23504`, syntax `42601`.
 * Unlike Oracle, pg needs no synthesized SQLSTATE table - the server
 * sends the standard class itself; `PG_SQLSTATE_FAMILIES` below is the
 * documentation/pin of the classes the contract relies on.
 */
import { asConnectorError, isConnectorError } from '../errors.js';
import type { ConnectorError } from '../errors.js';

/**
 * SQLSTATE classes the connector contract names explicitly (roadmap 3.4,
 * docs/adapters-postgres.md). pg sends them natively; the table exists so
 * a regression (a driver or mapping change swallowing `.code`) fails a
 * unit test instead of an application.
 */
export const PG_SQLSTATE_FAMILIES = {
  uniqueViolation: '23505',
  checkViolation: '23514',
  foreignKeyViolation: '23503',
  foreignKeyNotFound: '23504',
  notNullViolation: '23502',
  syntaxError: '42601',
  undefinedTable: '42P01',
  undefinedColumn: '42703',
  inFailedSqlTransaction: '25P02',
} as const;

/** Shape of a node-postgres server error (`.code` is the SQLSTATE). */
interface PgErrorShape {
  code?: unknown;
}

/** Exact SQLSTATE of a pg failure, or undefined for non-server throwables. */
export function pgSqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as PgErrorShape).code;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/**
 * Map anything thrown by node-postgres onto the connector error family.
 * pg's `.code` is already the SQLSTATE, so `vendorCode` and `sqlState`
 * carry the same exact value (unlike Oracle, nothing is synthesized);
 * the original error stays reachable as `cause`. Already-wrapped errors
 * pass through unchanged.
 */
export function mapPgError(error: unknown): ConnectorError {
  if (isConnectorError(error)) return error;
  const sqlState = pgSqlState(error);
  return asConnectorError(error, { vendorCode: sqlState, sqlState });
}
