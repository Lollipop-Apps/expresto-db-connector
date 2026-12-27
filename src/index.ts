/**
 * expresto-db-connector public entry point.
 *
 * P1 ships the vendor-neutral core: the execute contract with the full
 * named-bind rules (roadmap 3.1), strictness checks before every
 * roundtrip (3.2), the unified error family (3.4), the capability model
 * finalized before the first adapter (section 1/P1), event hooks and the
 * vendorOptions passthrough (section 4). Vendor adapters arrive in
 * P2-P4; they implement DriverAdapter and nothing else.
 */

// Contract types (roadmap 3, 4)
export type {
  AdapterExecuteRequest,
  BindDirection,
  BindSpec,
  BindValue,
  Bindings,
  BatchMechanism,
  Capabilities,
  ColumnMetaData,
  Connection,
  ConnectorContractErrorInfo,
  ConnectorErrorCode,
  DriverAdapter,
  ExecuteOptions,
  ExtraBindsPolicy,
  NormalizedBind,
  ResolvedBindMode,
  ResultSet,
  TlsConfig,
  TlsMode,
  Unsubscribe,
} from './types.js';

// Event-hook payloads (roadmap 4)
export type {
  AfterExecuteEvent,
  BeforeExecuteEvent,
  ConnectionEventName,
  ConnectionEvents,
  ConnectorWarningEvent,
  ExecuteErrorEvent,
} from './events.js';

// Unified error model (roadmap 3.4, 4)
export {
  asConnectorError,
  ConnectorContractError,
  ConnectorError,
  CONTRACT_ERROR_CODES,
  isConnectorError,
  VENDOR_ERROR_CODE,
} from './errors.js';

// Capability discovery (roadmap 1, P1)
export { CAPABILITY_MATRIX, getCapabilities } from './capabilities.js';
export type { DriverName } from './capabilities.js';

// Result metadata core (roadmap P7): normalized column category and the
// per-driver mapping table the adapters normalize through (docs/contract.md).
export { COLUMN_CATEGORIES, normalizeColumnCategory, TYPE_CATEGORY_MAP } from './result-metadata.js';
export type { ColumnCategory } from './result-metadata.js';

// Core implementation (roadmap 4)
export { createConnection } from './connection.js';
export { deriveBindType, normalizeBinds, requiresOutBinds } from './bind-normalize.js';
export type { NormalizationWarning, NormalizedBinds } from './bind-normalize.js';
// Unified executeMany kernel (roadmap P6): the entry `Connection.executeMany`
// runs; custom adapters may reuse the chunking helper for their batch primitive.
export { chunkRows, runExecuteMany } from './batch.js';
export type { ConnectionEmit, CoreExecute } from './batch.js';

// Oracle adapter (roadmap P2, reference implementation of the contract)
export {
  createOracleAdapter,
  normalizeOracleMetaData,
  oracleConnectString,
} from './adapters/oracle.js';
export type {
  OracleAdapter,
  OracleAdapterDeps,
  OracleAdapterOptions,
  OracleDriverClient,
  OracleDriverConnection,
  OracleDriverMode,
  OracleDriverPool,
  OracleDriverResult,
  OracleMetaDataEntry,
  OraclePoolOptions,
  OracleSecret,
  OracleThickOptions,
} from './adapters/oracle.js';
export {
  initThickMode,
  mapOracleError,
  oracleErrorCode,
  ORACLE_SQLSTATE_CODES,
  ORACLE_TO_CONTRACT_CODES,
} from './adapters/oracle-errors.js';

// MariaDB adapter (roadmap P3, roadmap 3.3: native named binds over
// mandatory execute()/prepared routing)
export {
  createMariaDbAdapter,
  mariadbColumnTypeName,
  mariadbSslOptions,
  normalizeMariaDbMetaData,
  rewritePositionalPlaceholders,
} from './adapters/mariadb.js';
export type {
  MariaDbAdapter,
  MariaDbAdapterDeps,
  MariaDbAdapterOptions,
  MariaDbBatchCommand,
  MariaDbColumn,
  MariaDbDriverClient,
  MariaDbDriverConnection,
  MariaDbDriverPool,
  MariaDbDriverResult,
  MariaDbPoolOptions,
  MariaDbSecret,
} from './adapters/mariadb.js';
export {
  mapMariaDbError,
  mariadbErrorCode,
  MARIADB_TO_CONTRACT_CODES,
} from './adapters/mariadb-errors.js';

// Core lexer, shared with adapters (strictness now, pg translation in P4)
export { maskSql, scanPlaceholders, scanSql } from './bind-scan.js';
export type { PlaceholderScan, SqlToken } from './bind-scan.js';

// PostgreSQL adapter (roadmap P4): bind engine + prepared-statement cache
export { createPgAdapter, describeColumn, PG_MAX_BIND_PARAMS, pgBatchChunkRows } from './adapters/pg.js';
export type {
  ColumnCatalogEntry,
  PgAdapter,
  PgAdapterDeps,
  PgAdapterOptions,
  PgDriverClient,
  PgDriverFactory,
  PgDriverPool,
  PgDriverResult,
  PgField,
  PgPoolOptions,
  PgQueryConfig,
  PgSecret,
} from './adapters/pg.js';
export { buildPgValues, translatePgSql, translatedScanAgrees } from './adapters/pg-bind.js';
export type { PgBindParam, PgTranslation } from './adapters/pg-bind.js';
export { mapPgError, pgSqlState, PG_SQLSTATE_FAMILIES } from './adapters/pg-errors.js';
