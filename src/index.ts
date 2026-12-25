/**
 * expresto-db-connector public entry point.
 *
 * P0 ships the contract skeleton only (type definitions per roadmap.md
 * sections 3 and 4, no runtime behavior). Implementations arrive with
 * P1 (core) and the vendor adapters P2-P4.
 */
export type {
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
  ExecuteOptions,
  ExtraBindsPolicy,
  ResultSet,
  TlsConfig,
  TlsMode,
} from './types.js';
