/**
 * Core contract types for the expresto database connector.
 *
 * Vendor-neutral shapes per roadmap.md sections 3 and 4. P1 implements
 * the core behavior behind these types (bind strictness, error family,
 * capabilities, event hooks); vendor adapters (P2-P4) implement the
 * DriverAdapter interface and nothing else.
 */
import type { ConnectorError } from './errors.js';
import type { ConnectionEventName, ConnectionEvents } from './events.js';
import type { ColumnCategory } from './result-metadata.js';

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

/**
 * Per-`executeMany` options (roadmap P6, docs/contract.md). The unified
 * surface carries no vendor knobs: vendor specifics travel exclusively in
 * `vendorOptions` (roadmap 4, point 7).
 */
export interface ExecuteManyOptions {
  /**
   * Commit on success. Unified default `true` (JDBC autocommit parity),
   * same semantics as `execute`.
   */
  autoCommit?: boolean;
  /** Strictness escape hatch for surplus bind values; default `error`. */
  extraBinds?: ExtraBindsPolicy;
  /**
   * Maximum rows per vendor roundtrip. Positive integer; the mechanism
   * may apply a stricter bound (pg shrinks chunks to the int16 parameter
   * limit of the FE/BE protocol, roadmap section 5). Without it the
   * mechanism decides: native batches send all rows in one call.
   */
  chunkSize?: number;
  /**
   * Collect per-row failures instead of aborting at the first one.
   * Requires `capabilities.perRowBatchErrors` (Oracle); requesting it on
   * an abort-on-first-error driver raises `unsupported-per-row-errors`
   * before any roundtrip.
   */
  perRowErrors?: boolean;
  /**
   * Explicit row-by-row escape hatch: loop `execute` over the rows.
   * Default `false` and there is NO silent fallback - a driver without a
   * batch mechanism refuses (`batch-unsupported`) instead of degrading.
   */
  rowByRow?: boolean;
  /** Passed through to the vendor call(s) unfiltered (roadmap 4, point 7). */
  vendorOptions?: Record<string, unknown>;
}

/**
 * ResultSet of one `executeMany` call (roadmap P6). `dmlRowCounts` and
 * `batchErrors` are present only where the mechanism can report them
 * (capabilities `perRowBatchErrors` / the vendor's own per-row counts);
 * row failures are `ConnectorError`s carrying the 0-based `rowIndex`.
 */
export interface ExecuteManyResult extends ResultSet {
  /** Per-row affected counts when the mechanism reports them. */
  dmlRowCounts?: number[];
  /** Per-row failures of a `perRowErrors` run (Oracle batchErrors). */
  batchErrors?: ConnectorError[];
}

/** Normalized column metadata (v1 subset per roadmap P7, docs/contract.md). */
export interface ColumnMetaData {
  name: string;
  /** Vendor type name as reported by the driver. */
  dbTypeName: string;
  /**
   * Normalized vendor-neutral type category (roadmap P7). Derived from
   * `dbTypeName` through the per-driver mapping table
   * (`normalizeColumnCategory`, src/result-metadata.ts); a vendor type
   * the table does not know is `'unknown'`, never a guess.
   */
  category: ColumnCategory;
  nullable?: boolean;
  precision?: number;
  scale?: number;
  /**
   * Unfiltered vendor type descriptor (roadmap P7 type-side passthrough):
   * the driver's own per-column metadata object, byte-for-byte.
   */
  vendorType?: unknown;
  /**
   * Unfiltered raw vendor type value beside `vendorType` (roadmap P7):
   * the driver's numeric type indicator for the column exactly as the
   * wire reported it (Oracle `dbType` code, MariaDB `columnType` wire
   * byte, pg `dataTypeID` OID). Never normalized - consumers who need
   * the stable vendor-level discriminator read this, not the name.
   */
  vendorValue?: unknown;
}

/** Result of one execution (roadmap 3, 3.4, P7). */
export interface ResultSet {
  /**
   * Row data: the value-side passthrough of the P7 contract
   * (docs/contract.md "Result metadata"). Each row is the driver's own
   * row shape unfiltered - Oracle thin default: positional arrays in
   * `metaData` order (`OUT_FORMAT_ARRAY`); pg and MariaDB: objects
   * keyed by column name. The connector never rewrites values - type
   * fidelity travels in `metaData`, numeric fidelity in the BigInt
   * policy (docs/contract.md).
   */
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
 * Unified transaction isolation levels (roadmap P5). The connector maps
 * these onto the vendor statement; support is per-driver through
 * `Capabilities.isolationLevels` (docs/capabilities.md). Oracle has no
 * READ UNCOMMITTED and no REPEATABLE READ (ORA-02179 is the server's own
 * answer); pg accepts READ UNCOMMITTED but executes it as READ COMMITTED.
 */
export type TransactionIsolationLevel =
  | 'read-uncommitted'
  | 'read-committed'
  | 'repeatable-read'
  | 'serializable';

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
  /** Named savepoints inside an open transaction (roadmap P5; all v1 drivers: true). */
  savepoints: boolean;
  /**
   * Isolation levels `withTransaction` may set on this driver (roadmap P5).
   * Anything outside this list fails as `unsupported-isolation` BEFORE the
   * roundtrip - the vendor never sees the refusal (docs/transactions.md).
   */
  isolationLevels: readonly TransactionIsolationLevel[];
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
 * What the core hands to an adapter for one batch (roadmap P6). Rows are
 * already normalized row-by-row with the same strictness as
 * `AdapterExecuteRequest`; the core guarantees a non-empty array. The
 * adapter implements the mechanism pinned in its capability matrix entry
 * (`capabilities.batchMechanism`) and nothing else.
 */
export interface AdapterBatchRequest {
  sql: string;
  bindMode: ResolvedBindMode;
  /** One normalized bind list per row; every row shares the statement shape. */
  rows: NormalizedBind[][];
  /** Resolved autocommit decision (unified default true). */
  autoCommit: boolean;
  /**
   * Maximum rows per vendor roundtrip (resolved from `ExecuteManyOptions`);
   * undefined means the mechanism decides. An adapter may only shrink the
   * chunk (protocol limits), never widen it.
   */
  chunkSize?: number;
  /**
   * Per-row error collection; the core has already gated this against
   * `capabilities.perRowBatchErrors` before the adapter is reached.
   */
  perRowErrors: boolean;
  /**
   * Same object reference the caller passed to `executeMany`, never
   * copied or filtered (roadmap 4 passthrough). Undefined when not given.
   */
  vendorOptions?: Record<string, unknown>;
}

/**
 * What an adapter returns from one batch. `batchErrors` entries are
 * mapped `ConnectorError`s whose `rowIndex` is the 0-based index into the
 * request's `rows` (global across chunks).
 */
export interface AdapterBatchResult {
  /** Total affected rows across all chunks. */
  rowCount: number;
  /**
   * Result rows of a result-producing batch (pg `RETURNING`): the vendor
   * rows of every statement (chunk or loop iteration), concatenated in
   * execution (row) order. Mechanisms that return no rows (native batch)
   * leave this undefined (docs/contract.md, result shape).
   */
  rows?: unknown[];
  /** Column metadata of `rows` when the mechanism reports result fields. */
  metaData?: ColumnMetaData[];
  /** Per-row affected counts when the vendor reports them. */
  dmlRowCounts?: number[];
  /** Per-row failures of a `perRowErrors` run. */
  batchErrors?: ConnectorError[];
  /**
   * OUT/INOUT values of the batch (roadmap 3.4): keyed by bind name (or
   * 1-based slot for positional), each value the per-row array. Only the
   * native-batch vendor with OUT support (Oracle) produces this.
   */
  outBinds?: Record<string, unknown>;
}

/**
 * Transaction primitives a driver exposes on top of `execute` (roadmap P5).
 * `withTransaction` is the unified layer over exactly this surface; the
 * dialect differences (BEGIN vs. implicit start, savepoint keywords, the
 * Oracle RELEASE no-op) live inside the adapters, never here.
 *
 * Rules every adapter must honor (docs/transactions.md):
 * - `begin` starts a transaction eagerly; a second begin while one is
 *   active raises `transaction-already-active`.
 * - `commit`/`rollback` end the held transaction and ALWAYS return the
 *   session to the pool, even when the vendor call itself fails (the
 *   error still propagates; the release happens in its `finally`).
 * - commit/rollback without a held transaction are a no-op (JDBC parity).
 * - savepoint primitives act on the held transaction, starting it when no
 *   statement has run yet; savepoint names arrive validated by the core.
 */
export interface TransactionPrimitives {
  /** Start the transaction eagerly, optionally at a capability-checked isolation level. */
  begin(isolation?: TransactionIsolationLevel): Promise<void>;
  /** COMMIT and release the session. */
  commit(): Promise<void>;
  /** ROLLBACK and release the session. */
  rollback(): Promise<void>;
  /** Declare a named savepoint in the open transaction. */
  savepoint(name: string): Promise<void>;
  /** Undo back to the named savepoint, keeping the transaction open. */
  rollbackToSavepoint(name: string): Promise<void>;
  /** Discard the named savepoint, keeping the transaction and its work. */
  releaseSavepoint(name: string): Promise<void>;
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
  /**
   * One batch on the mechanism pinned in this adapter's capability entry
   * (roadmap P6). Optional so minimal doubles and future drivers may omit
   * it; the unified `executeMany` then refuses with `batch-unsupported`
   * instead of silently degrading to row-by-row. All three v1 adapters
   * provide it.
   */
  executeBatch?(request: AdapterBatchRequest): Promise<AdapterBatchResult>;
  /** Release the underlying connection / pool resource. */
  close(): Promise<void>;
  /**
   * Transaction primitives (roadmap P5). Optional so minimal doubles and
   * future drivers may omit it; `withTransaction` then refuses with
   * `transactions-unsupported` instead of pretending. All three v1
   * adapters provide it.
   */
  readonly transactions?: TransactionPrimitives;
}

/** Unsubscribe handle returned by `Connection.on`. */
export type Unsubscribe = () => void;

/**
 * The transaction handle `withTransaction` passes to its callback
 * (roadmap P5, docs/transactions.md). Every `execute` on it runs with
 * `autoCommit: false` forced; asking for `autoCommit: true` inside the
 * callback is a `TypeError` (you cannot commit inside a transaction the
 * connector manages).
 */
export interface Transaction {
  /** Driver id, e.g. for logging. */
  readonly driver: string;
  /** The isolation level this transaction was started at, if any. */
  readonly isolation?: TransactionIsolationLevel;
  /** Execute one statement inside this transaction (autoCommit forced false). */
  execute(sql: string, binds?: Bindings, options?: ExecuteOptions): Promise<ResultSet>;
  /** Declare a named savepoint (capability `savepoints`). */
  savepoint(name: string): Promise<void>;
  /** Undo back to the named savepoint; the transaction stays open. */
  rollbackTo(name: string): Promise<void>;
  /** Discard the named savepoint (documented no-op on Oracle). */
  releaseSavepoint(name: string): Promise<void>;
}

/** Consulted by `withTransaction` before rerunning after 40001. */
export interface SerializationRetryInfo {
  /** 1-based number of the rerun the hook is approving. */
  attempt: number;
  /** The serialization failure (SQLSTATE 40001) that ended the attempt. */
  error: ConnectorError;
}

/** Options for `Connection.withTransaction` (roadmap P5). */
export interface TransactionOptions {
  /**
   * Start the transaction at this isolation level. Must be listed in
   * `capabilities.isolationLevels`, else `unsupported-isolation` before
   * any roundtrip.
   */
  isolation?: TransactionIsolationLevel;
  /**
   * Serialization-failure retry hook (SQLSTATE 40001, e.g. pg SERIALIZABLE
   * SSI conflicts, Oracle ORA-08177). Without the hook the failure simply
   * propagates - no silent rerun. Return `true` to rerun the WHOLE callback
   * (the failed attempt is fully rolled back); the connector reruns as often
   * as the hook approves, so the hook must count `attempt` and stop itself.
   */
  onSerializationFailure?: (info: SerializationRetryInfo) => boolean | Promise<boolean>;
}

/**
 * Public connection contract (roadmap 3, 4): what applications see. The
 * core implements it by wrapping a DriverAdapter; adapters never expose
 * it directly.
 */
export interface Connection {
  /** Execute one statement with named or positional binds (roadmap 3). */
  execute(sql: string, binds?: Bindings, options?: ExecuteOptions): Promise<ResultSet>;
  /**
   * Execute one statement for many bind rows (roadmap P6,
   * docs/contract.md): the same strictness rules as `execute`, checked
   * per row BEFORE any roundtrip; the batching mechanism follows
   * `capabilities.batchMechanism`, never a silent row-by-row fallback.
   */
  executeMany(
    sql: string,
    rows: readonly Bindings[],
    options?: ExecuteManyOptions,
  ): Promise<ExecuteManyResult>;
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
  /**
   * Run `work` inside one transaction (roadmap P5, docs/transactions.md):
   * COMMIT on return, ROLLBACK on any throw, and the callback's error -
   * wrapped as `ConnectorError` when it is not one yet - always wins over
   * secondary failures. The session returns to the pool on every path.
   */
  withTransaction<T>(
    work: (tx: Transaction) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  /** Release the connection back to the pool / close it. */
  close(): Promise<void>;
}
