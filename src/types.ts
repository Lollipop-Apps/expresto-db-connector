/**
 * Core contract types for the expresto database connector.
 *
 * Vendor-neutral shapes per roadmap.md sections 3 and 4. P1 implements
 * the core behavior behind these types (bind strictness, error family,
 * capabilities, event hooks); vendor adapters (P2-P4) implement the
 * DriverAdapter interface and nothing else.
 */
import type { ConnectionEventName, ConnectionEvents } from './events.js';

/** Bind direction, modeled on node-oracledb (roadmap 3.1). */
export type BindDirection = 'in' | 'out' | 'inout';

/**
 * Full-form bind value (roadmap 3.1). Short-form binds are plain JS
 * values with implicit direction `in` and type derived from the value.
 *
 * A plain object in bind position is always interpreted as a BindSpec;
 * unknown properties are a hard TypeError. To bind a plain JS object as
 * a value (e.g. JSON), wrap it explicitly: `{ val: { a: 1 } }`.
 */
export interface BindSpec {
  /** Bound value; required for IN and INOUT, omitted for pure OUT binds. */
  val?: unknown;
  /** Bind direction; defaults to `in`. `inout` is for stored programs only. */
  dir?: BindDirection;
  /** Vendor-neutral type name (e.g. 'string', 'number', 'date'); derived from `val` when omitted. */
  type?: string;
  /** OUT sizing in bytes. Oracle's silent default (STRING/200) surfaces as a connector warning, not truncation. */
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
 * Policy for bind values without a matching placeholder (roadmap 3.2).
 * Default `error`; `ignore` is the documented escape hatch for query
 * builders and silently drops the surplus values.
 */
export type ExtraBindsPolicy = 'error' | 'ignore';

/** Per-execution options (roadmap 3.2, 4). */
export interface ExecuteOptions {
  /**
   * Commit on success. Unified default is `true` (JDBC autocommit
   * semantics); the core resolves the value and passes the boolean to
   * the adapter, which maps it to the vendor call.
   */
  autoCommit?: boolean;
  /** Strictness escape hatch for surplus bind values; default `error`. */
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
 * first adapter ships. The flags describe what THIS CONNECTOR promises on
 * top of the vendor driver, not raw vendor theory.
 */
export interface Capabilities {
  /** OUT/INOUT binds deliverable through the unified API (all v1 drivers: true). */
  outBinds: boolean;
  /** OUT semantics are emulated rather than vendor-native (pg, MariaDB; roadmap 2.1). */
  outBindsEmulated: boolean;
  /** PL/SQL-style packages (Oracle only; false elsewhere, roadmap 2.2). */
  packages: boolean;
  /** Package introspection through the connector API (Oracle vendor concept; connector surface is v2). */
  packageIntrospection: boolean;
  /** Per-row batch error reporting like Oracle `batchErrors` (Oracle only, roadmap 2.3). */
  perRowBatchErrors: boolean;
  /** Batch aborts at the first failing row without per-row error detail (MariaDB `batch()`, pg loop). */
  batchAbortOnFirstError: boolean;
  /** The batching mechanism this vendor maps to. */
  batchMechanism: BatchMechanism;
  /** Connection tagging (Oracle thick mode only; false for all thin-mode v1 defaults). */
  connectionTagging: boolean;
  /** Driver natively understands `:name` binds (pg: false, connector lexer translates). */
  namedBinds: boolean;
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
 * driver codes stay preserved in the underlying `cause`. The case-to-code
 * mapping is specified in docs/contract.md.
 */
export type ConnectorErrorCode =
  | 'unknown-placeholder'
  | 'missing-placeholder'
  | 'extra-bind-value'
  | 'mixed-bind-modes'
  | 'unsupported-out-param';

/** Shape of connector-raised contract errors (implemented by ConnectorContractError). */
export interface ConnectorContractErrorInfo {
  code: ConnectorErrorCode;
  message: string;
  sqlState?: string;
  vendorCode?: string;
  cause?: unknown;
}

/** Bind mode resolved from statement text and bind shape. */
export type ResolvedBindMode = 'named' | 'positional' | 'none';

/**
 * One bind after core normalization: direction, value and type are
 * resolved (type derived from the JS value when not declared), so an
 * adapter never re-derives anything (roadmap 4: core owns the contract).
 */
export interface NormalizedBind {
  /** Bind name for named mode; absent for positional binds. */
  name?: string;
  /** 0-based placeholder slot for positional binds; absent for named binds. */
  index?: number;
  dir: BindDirection;
  val: unknown;
  /** Vendor-neutral type name; absent when it cannot be derived (e.g. null). */
  type?: string;
  /** True when `type` was derived by the core from the JS value. */
  typeDerived: boolean;
  maxSize?: number;
  maxArraySize?: number;
}

/**
 * What the core hands to an adapter per execution. `sql` is the original
 * statement text: the core never rewrites SQL (roadmap 4); translation to
 * vendor placeholder style is the adapter's job.
 */
export interface AdapterExecuteRequest {
  sql: string;
  bindMode: ResolvedBindMode;
  /** Named binds in placeholder first-appearance order; positional binds in index order. */
  binds: NormalizedBind[];
  /** Resolved autocommit decision (unified default true). */
  autoCommit: boolean;
  /**
   * Same object reference the caller passed to `execute`, never copied
   * or filtered (roadmap 4 passthrough). Undefined when not given.
   */
  vendorOptions?: Record<string, unknown>;
}

/**
 * Internal adapter contract (roadmap 4 "vendor adapters, thin"). Vendor
 * adapters (P2-P4) implement exactly this surface; the test double in
 * tests/harness implements it too. The core wraps every adapter into a
 * Connection and owns strictness, errors and events.
 */
export interface DriverAdapter {
  /** Driver id (e.g. 'oracle', 'pg', 'mariadb'); used in error messages. */
  readonly driver: string;
  /** Capability discovery for this adapter's driver (roadmap 1, P1). */
  readonly capabilities: Capabilities;
  /** One roundtrip: run a pre-normalized request, return a ResultSet. */
  execute(request: AdapterExecuteRequest): Promise<ResultSet>;
  /** Release the underlying connection / pool resource. */
  close(): Promise<void>;
}

/** Unsubscribe handle returned by `Connection.on`. */
export type Unsubscribe = () => void;

/**
 * Public connection contract (roadmap 3, 4): what applications see. The
 * core implements it by wrapping a DriverAdapter; adapters never expose
 * it directly.
 */
export interface Connection {
  /** Execute one statement with named or positional binds (roadmap 3). */
  execute(sql: string, binds?: Bindings, options?: ExecuteOptions): Promise<ResultSet>;
  /** Capability discovery for the underlying driver. */
  readonly capabilities: Capabilities;
  /**
   * Register an event listener (roadmap 4: event hooks are the seam).
   * Returns an unsubscribe function. Listener exceptions are caught and
   * ignored; they never break an execution.
   */
  on<K extends ConnectionEventName>(
    event: K,
    listener: (payload: ConnectionEvents[K]) => void,
  ): Unsubscribe;
  /** Release the connection back to the pool / close it. */
  close(): Promise<void>;
}
