/**
 * Core contract types for the expresto database connector.
 *
 * Type-only skeleton as specified by roadmap.md sections 3 and 4
 * (P0 scope: definitions without implementation). The first real
 * behavior behind these shapes lands in P1 (core contract) and the
 * vendor adapters in P2-P4.
 */

/** Bind direction, modeled on node-oracledb (roadmap 3.1). */
export type BindDirection = 'in' | 'out' | 'inout';

/**
 * Full-form bind value (roadmap 3.1). Short-form binds are plain JS
 * values with implicit direction `in` and type derived from the value.
 */
export interface BindSpec {
  /** Bound value; required for IN and INOUT, omitted for pure OUT binds. */
  val?: unknown;
  /** Bind direction; defaults to `in`. `inout` is for stored programs only. */
  dir?: BindDirection;
  /** Vendor-neutral type name (e.g. 'string', 'number', 'date'); derived from `val` when omitted. */
  type?: string;
  /** OUT sizing in bytes. Oracle's silent default (STRING/200) must surface as a connector warning, not truncation. */
  maxSize?: number;
  /** Element cap for array binds. */
  maxArraySize?: number;
}

/** A single bind value: short form (plain value) or full form (BindSpec). */
export type BindValue = unknown;

/**
 * Bind parameters for one execution: named object (the reference API) or
 * positional array. Named and positional binding must not be mixed in one
 * statement (roadmap 3.1, Oracle NJS-055).
 */
export type Bindings = Record<string, BindValue | BindSpec> | BindValue[];

/**
 * Policy for bind keys without a matching placeholder (roadmap 3.2).
 * Default `error`; `ignore` is the documented escape hatch for query builders.
 */
export type ExtraBindsPolicy = 'error' | 'ignore';

/** Per-execution options (roadmap 3.2, 4). */
export interface ExecuteOptions {
  /** Commit on success. Default is vendor-normalized in P1. */
  autoCommit?: boolean;
  /** Strictness escape hatch for extra bind keys; default `error`. */
  extraBinds?: ExtraBindsPolicy;
  /** Passed through to the vendor driver unfiltered (roadmap 4, point 7). */
  vendorOptions?: Record<string, unknown>;
}

/** Normalized column metadata (v1 subset per roadmap P7). */
export interface ColumnMetaData {
  name: string;
  /** Vendor type name as reported by the driver. */
  dbTypeName: string;
  nullable?: boolean;
  precision?: number;
  scale?: number;
  /** Unfiltered vendor type descriptor (roadmap P7 passthrough). */
  vendorType?: unknown;
}

/** Result of one execution (roadmap 3, 3.4, P7). */
export interface ResultSet {
  /** Row data; normalized shape is defined in P7 (vendor passthrough until then). */
  rows?: unknown[];
  /** Affected rows for DML, returned rows for queries. */
  rowCount?: number;
  /** OUT/INOUT values of named binds, keyed by bind name (roadmap 3.4). */
  outBinds?: Record<string, unknown>;
  /** Column metadata for result-producing statements. */
  metaData?: ColumnMetaData[];
}

/** How a vendor actually performs batching (roadmap 1, P6). */
export type BatchMechanism =
  | 'native-batch'
  | 'multi-row-values'
  | 'prepared-loop'
  | 'copy';

/**
 * Capability discovery per driver (roadmap 1 and P1). Applications branch
 * on these flags instead of guessing; the model is finalized before the
 * first adapter ships.
 */
export interface Capabilities {
  /** Native OUT/INOUT binds (Oracle true; pg/MariaDB emulated semantics). */
  outBinds: boolean;
  /** PL/SQL-style packages (Oracle only; false elsewhere). */
  packages: boolean;
  /** Per-row batch error reporting like Oracle `batchErrors` (Oracle only). */
  perRowBatchErrors: boolean;
  /** The batching mechanism this vendor maps to. */
  batchMechanism: BatchMechanism;
  /** Connection tagging (Oracle thick mode only). */
  connectionTagging: boolean;
}

/** Unified TLS mode in libpq vocabulary (roadmap 4). */
export type TlsMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

/**
 * Unified TLS config, mapped per vendor by the connector (roadmap 4):
 * TCPS + wallet params (Oracle), `ssl` JSON (MariaDB), TLSSocket `ssl`
 * object (pg). Default with TLS active is the strictest tier; no silent
 * plaintext fallback.
 */
export interface TlsConfig {
  mode: TlsMode;
  /** PEM CA bundle for chain verification. */
  ca?: string;
  /** PEM client certificate for mTLS. */
  clientCert?: string;
  /** PEM client private key for mTLS. */
  clientKey?: string;
  /** Passphrase for an encrypted client key. */
  passphrase?: string;
  /** Expected server name for verify-full when it differs from the connection host. */
  serverNameHint?: string;
}

/**
 * Unified error family (roadmap 3.4). One code per contract violation;
 * driver codes stay preserved in the underlying `cause`.
 */
export type ConnectorErrorCode =
  | 'unknown-placeholder'
  | 'missing-placeholder'
  | 'extra-bind-value'
  | 'mixed-bind-modes'
  | 'unsupported-out-param';

/** Shape of connector-raised contract errors (implementation in P1). */
export interface ConnectorContractErrorInfo {
  code: ConnectorErrorCode;
  message: string;
  sqlState?: string;
  vendorCode?: string;
  cause?: unknown;
}

/**
 * Minimal connection surface for the P0 skeleton. The full interface
 * (executeMany, transactions/savepoints, metadata access, close semantics)
 * grows with P1, P5 and P6; adapters implement it in P2-P4.
 */
export interface Connection {
  /** Execute one statement with named or positional binds (roadmap 3). */
  execute(sql: string, binds?: Bindings, options?: ExecuteOptions): Promise<ResultSet>;
  /** Capability discovery for the underlying driver. */
  readonly capabilities: Capabilities;
  /** Release the connection back to the pool / close it. */
  close(): Promise<void>;
}
