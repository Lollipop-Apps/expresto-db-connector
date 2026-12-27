/**
 * Oracle adapter (roadmap P2): the reference implementation of the
 * connector contract on node-oracledb. The core owns the contract
 * (strictness, events, error family); this adapter maps the normalized
 * request onto the vendor surface and nothing else:
 *
 * - thin mode is the default and the tested mode; thick mode is a
 *   validated option (early `initOracleClient` at adapter creation, clear
 *   `vendor-error` when the Oracle Client libraries are missing),
 * - binds pass through 1:1 (Oracle is the reference API, roadmap 3.3:
 *   no parsing, no rewriting), IN/OUT/INOUT land in `result.outBinds`,
 * - vendor failures map through `mapOracleError` (docs/adapters-oracle.md),
 * - pooling maps onto the vendor pool (roadmap 4: never a pool of our
 *   own); `autoCommit: false` keeps one pooled session held until the
 *   `commit()`/`rollback()` primitives end the transaction,
 * - the P5 primitives add eager `begin(isolation)` (Oracle has no BEGIN:
 *   the session is held and SERIALIZABLE arrives as `SET TRANSACTION
 *   ISOLATION LEVEL SERIALIZABLE`, the transaction's first statement -
 *   ORA-01453 proves "first" on 23ai), the savepoint statements and the
 *   documented RELEASE no-op (Oracle has no RELEASE SAVEPOINT, ORA-00900;
 *   docs/transactions.md),
 * - `result.metaData` normalizes to the `ColumnMetaData` contract with
 *   the unfiltered vendor descriptor under `vendorType`.
 *
 * Capabilities come exclusively from the pinned matrix
 * (`getCapabilities('oracle')`); this adapter promises nothing beyond it.
 */
import oracledb from 'oracledb';
import { getCapabilities } from '../capabilities.js';
import { chunkRows } from '../batch.js';
import { ConnectorError, withRowIndex } from '../errors.js';
import type { DriverName } from '../capabilities.js';
import type {
  AdapterBatchRequest,
  AdapterBatchResult,
  AdapterExecuteRequest,
  Capabilities,
  ColumnMetaData,
  DriverAdapter,
  NormalizedBind,
  ResolvedBindMode,
  ResultSet,
  TlsConfig,
  TransactionIsolationLevel,
  TransactionPrimitives,
} from '../types.js';
import { assertSavepointName } from '../transaction.js';
import { normalizeColumnCategory } from '../result-metadata.js';
import { initThickMode, mapOracleError } from './oracle-errors.js';

/** Secret string for the Oracle adapter (named type: keeps tooling quiet). */
export type OracleSecret = string;

/** Driver mode option (roadmap P2): thin is the default, thick validated early. */
export type OracleDriverMode = 'thin' | 'thick';

/** Options forwarded to `oracledb.initOracleClient()` (thick mode only). */
export interface OracleThickOptions {
  /** Directory holding the Oracle Client libraries (never on Linux). */
  libDir?: string;
  /** Driver name reported to the database (e.g. in V$SESSION_CONNECT_INFO). */
  driverName?: string;
  /** Custom install-instructions URL shown in init errors. */
  errorUrl?: string;
  /** Unknown keys pass through to the vendor untouched (escape hatch). */
  [extra: string]: unknown;
}

/** Pool sizing knobs the connector maps explicitly; everything else goes through `vendorOptions`. */
export interface OraclePoolOptions {
  min?: number;
  max?: number;
  increment?: number;
  /** Milliseconds a `getConnection()` waits for a free session. */
  queueTimeoutMs?: number;
}

/** Target and behavior of one Oracle adapter instance (one vendor pool). */
export interface OracleAdapterOptions {
  host: string;
  /** Listener port; default 1521. */
  port?: number;
  /** Service name (e.g. `FREEPDB1`); composed into the Easy Connect string. */
  service: string;
  user: string;
  password: OracleSecret;
  /** Default `'thin'`. `'thick'` loads Oracle Client libraries at creation. */
  mode?: OracleDriverMode;
  /** initOracleClient options; only valid with `mode: 'thick'`. */
  thick?: OracleThickOptions;
  /**
   * Unified TLS config (roadmap 4). Until the P8 security gate lands, any
   * mode other than `disable` is refused up front - no silent plaintext
   * fallback, fail closed.
   */
  tls?: TlsConfig;
  pool?: OraclePoolOptions;
  /**
   * Passed through to `oracledb.createPool()` unfiltered as the last
   * spread (roadmap 4, point 7 escape hatch).
   */
  vendorOptions?: Record<string, unknown>;
}

/** The slice of node-oracledb this adapter calls; tests inject a double. */
export interface OracleDriverClient {
  readonly thin: boolean;
  readonly BIND_IN: number;
  readonly BIND_OUT: number;
  readonly BIND_INOUT: number;
  readonly STRING: number;
  readonly NUMBER: number;
  readonly DATE: number;
  readonly TIMESTAMP: number;
  readonly BUFFER: number;
  readonly BOOLEAN: number;
  initOracleClient(options?: Record<string, unknown>): unknown;
  createPool(attributes: Record<string, unknown>): PromiseLike<OracleDriverPool>;
}

export interface OracleDriverConnection {
  execute(sql: string, binds: unknown, options?: Record<string, unknown>): PromiseLike<OracleDriverResult>;
  executeMany(sql: string, binds: unknown, options?: Record<string, unknown>): PromiseLike<OracleDriverResult>;
  commit(): PromiseLike<unknown>;
  rollback(): PromiseLike<unknown>;
  close(): PromiseLike<unknown>;
}

export interface OracleDriverPool {
  readonly connectionsInUse: number;
  getConnection(): PromiseLike<OracleDriverConnection>;
  close(timeout?: number): PromiseLike<unknown>;
}

/** Column metadata as node-oracledb reports it (extra fields kept for passthrough). */
export interface OracleMetaDataEntry {
  name: string;
  dbTypeName?: string;
  dbType?: unknown;
  fetchType?: unknown;
  nullable?: boolean;
  precision?: number;
  scale?: number;
  [extra: string]: unknown;
}

/** Result shape as node-oracledb reports it (fields the adapter uses). */
export interface OracleDriverResult {
  rows?: unknown[];
  rowsAffected?: number;
  outBinds?: Record<string, unknown> | unknown[];
  metaData?: readonly OracleMetaDataEntry[];
  batchErrors?: readonly unknown[];
  dmlRowCounts?: number[];
}

/** The Oracle adapter: DriverAdapter plus the P2 pool/transaction primitives. */
export interface OracleAdapter extends DriverAdapter {
  readonly mode: OracleDriverMode;
  /**
   * Array DML on the vendor-native `executeMany` (capabilities
   * `batchMechanism: 'native-batch'`): the P6 batch primitive behind the
   * unified `Connection.executeMany` (docs/contract.md). Rows arrive
   * normalized by the core; `perRowErrors` arrives capability-gated.
   */
  executeBatch(request: AdapterBatchRequest): Promise<AdapterBatchResult>;
  /** Commit the held `autoCommit: false` transaction and release its session. */
  commit(): Promise<void>;
  /** Roll back the held `autoCommit: false` transaction and release its session. */
  rollback(): Promise<void>;
  /** P5 transaction primitives over the held session (docs/transactions.md). */
  readonly transactions: TransactionPrimitives;
  /** Pooled sessions currently checked out; undefined before the pool exists. */
  connectionsInUse(): number | undefined;
}

/**
 * The seam cast: node-oracledb ships its types via `export =` and exposes
 * far more than the connector calls. The narrow `OracleDriverClient`
 * interface keeps the public surface free of vendor types and gives unit
 * tests an injectable double without a database.
 */
const REAL_DRIVER = oracledb as unknown as OracleDriverClient;

/**
 * Unified isolation level -> Oracle transaction-start statement (P5,
 * docs/transactions.md). READ COMMITTED is the server default (no
 * statement); SERIALIZABLE must arrive as the transaction's first
 * statement (live 23ai: ORA-01453 when sent later). Oracle has no READ
 * UNCOMMITTED and no REPEATABLE READ (ORA-02179, live): the core gates
 * those against `capabilities.isolationLevels` before any roundtrip, but
 * the primitives are callable directly too, so this refuses defensively.
 */
function oracleIsolationStatement(
  isolation: TransactionIsolationLevel | undefined,
): string | undefined {
  switch (isolation) {
    case undefined:
    case 'read-committed':
      return undefined;
    case 'serializable':
      return 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE';
    default:
      throw new ConnectorError(
        'unsupported-isolation',
        `[db-connector] oracle: isolation level "${String(isolation)}" is not supported ` +
          `(capabilities.isolationLevels: read-committed, serializable; docs/capabilities.md)`,
      );
  }
}

/** Compose the Easy Connect string (host:port/service); never logs the password. */
export function oracleConnectString(options: Pick<OracleAdapterOptions, 'host' | 'port' | 'service'>): string {
  return `${options.host}:${options.port ?? 1521}/${options.service}`;
}

/** Test seam: replaces the node-oracledb module (unit tests, no database). */
export interface OracleAdapterDeps {
  client?: OracleDriverClient;
}

/**
 * Create an Oracle adapter. Validates options synchronously and, for
 * `mode: 'thick'`, loads the Oracle Client libraries right here - before
 * any connection exists (roadmap P2 criterion 6: early, clear failure).
 * The vendor pool is created lazily on first use.
 */
export function createOracleAdapter(
  options: OracleAdapterOptions,
  deps?: OracleAdapterDeps,
): OracleAdapter {
  const mode = validateOptions(options);
  const client = deps?.client ?? REAL_DRIVER;
  if (mode === 'thick') {
    initThickMode(client, options.thick);
  }
  return new OracleAdapterImpl(options, client, mode);
}

function validateOptions(options: OracleAdapterOptions): OracleDriverMode {
  requireNonEmptyString(options, 'host');
  requireNonEmptyString(options, 'service');
  requireNonEmptyString(options, 'user');
  if (typeof options.password !== 'string') {
    throw new TypeError('[db-connector] oracle: password must be a string');
  }
  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new TypeError('[db-connector] oracle: port must be an integer between 1 and 65535');
    }
  }
  const mode = options.mode ?? 'thin';
  if (mode !== 'thin' && mode !== 'thick') {
    throw new TypeError(
      `[db-connector] oracle: mode must be 'thin' or 'thick', got ${JSON.stringify(mode)}`,
    );
  }
  if (options.thick !== undefined && mode !== 'thick') {
    throw new TypeError('[db-connector] oracle: thick options are only valid with mode: \'thick\'');
  }
  if (options.tls !== undefined && options.tls.mode !== 'disable') {
    throw new ConnectorError(
      'tls-not-yet-supported',
      `[db-connector] oracle: TLS mode "${options.tls.mode}" is not implemented yet; the Oracle TLS mapping (TCPS/wallet) lands with the P8 security gate (roadmap section 6). Refusing to connect rather than falling back to plaintext silently.`,
    );
  }
  const pool = options.pool;
  if (pool !== undefined) {
    for (const key of ['min', 'max', 'increment', 'queueTimeoutMs'] as const) {
      const value = pool[key];
      if (value !== undefined && (!Number.isInteger(value) || value < (key === 'queueTimeoutMs' ? 1 : 0))) {
        throw new TypeError(`[db-connector] oracle: pool.${key} must be a non-negative integer`);
      }
    }
    if (pool.min !== undefined && pool.max !== undefined && pool.max < pool.min) {
      throw new TypeError('[db-connector] oracle: pool.max must be >= pool.min');
    }
  }
  return mode;
}

function requireNonEmptyString(options: OracleAdapterOptions, key: 'host' | 'service' | 'user'): void {
  const value = options[key];
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`[db-connector] oracle: ${key} must be a non-empty string`);
  }
}

class OracleAdapterImpl implements OracleAdapter {
  readonly driver: DriverName = 'oracle';
  readonly mode: OracleDriverMode;
  private readonly options: OracleAdapterOptions;
  private readonly client: OracleDriverClient;
  private poolPromise?: Promise<OracleDriverPool>;
  private pool?: OracleDriverPool;
  /** Session held for the open `autoCommit: false` transaction. */
  private held?: OracleDriverConnection;

  constructor(options: OracleAdapterOptions, client: OracleDriverClient, mode: OracleDriverMode) {
    this.options = options;
    this.client = client;
    this.mode = mode;
  }

  /** Capabilities come from the pinned matrix only (criterion 1). */
  get capabilities(): Capabilities {
    return getCapabilities(this.driver);
  }

  async execute(request: AdapterExecuteRequest): Promise<ResultSet> {
    const held = !request.autoCommit;
    const conn = held ? await this.acquireTransaction() : await this.acquire();
    const binds = toVendorBinds(request.binds, request.bindMode, this.client);
    const vendorOptions = { ...(request.vendorOptions ?? {}), autoCommit: request.autoCommit };
    let raw: OracleDriverResult;
    try {
      raw = await conn.execute(request.sql, binds, vendorOptions);
    } catch (error) {
      if (!held) await this.releaseQuietly(conn);
      throw mapOracleError(error);
    }
    if (!held) await this.release(conn);
    return normalizeResult(raw, request.binds);
  }

  /**
   * P6 batch primitive (mechanism `native-batch`): array DML on the
   * vendor `executeMany`, one call per chunk of at most `chunkSize` rows
   * (core chunking via `chunkRows`). The vendor quirk honored since P2
   * (verified live, driver JSDoc confirms): with `batchErrors` the driver
   * starts a transaction but NEVER commits it, even when autoCommit is
   * true - the contract's autoCommit means "successful work persists"
   * (JDBC parity), so the connector commits the valid rows itself before
   * releasing the session; with autoCommit:false the session stays held
   * for the application's commit()/rollback().
   */
  async executeBatch(request: AdapterBatchRequest): Promise<AdapterBatchResult> {
    const { sql, bindMode, rows, autoCommit, perRowErrors } = request;
    const chunks = chunkRows(rows, request.chunkSize);
    const held = !autoCommit;
    const conn = held ? await this.acquireTransaction() : await this.acquire();
    const dmlRowCounts: number[] = [];
    const batchErrors: ConnectorError[] = [];
    let outBinds: Record<string, unknown[]> | undefined;
    let rowCount = 0;
    let rowOffset = 0;
    try {
      for (const chunk of chunks) {
        const bindDefs = buildExecuteManyBindDefs(chunk, bindMode, this.client);
        const vendorRows = chunk.map((row) => toVendorBinds(row, bindMode, this.client));
        const vendorOptions: Record<string, unknown> = {
          ...(request.vendorOptions ?? {}),
          autoCommit,
          ...(perRowErrors ? { batchErrors: true } : {}),
          ...(bindDefs === undefined ? {} : { bindDefs }),
        };
        const raw: OracleDriverResult = await conn.executeMany(sql, vendorRows, vendorOptions);
        if (typeof raw.rowsAffected === 'number') rowCount += raw.rowsAffected;
        if (raw.dmlRowCounts !== undefined) dmlRowCounts.push(...raw.dmlRowCounts);
        if (raw.batchErrors !== undefined) {
          raw.batchErrors.forEach((entry, position) => {
            // Vendor fact (P2, live): batchErrors entries carry the
            // 0-based row of the failing iteration in `offset`; the array
            // position is the fallback. Both are chunk-local, the
            // contract wants the global row index.
            const offset = (entry as { offset?: unknown }).offset;
            const local = typeof offset === 'number' ? offset : position;
            batchErrors.push(withRowIndex(mapOracleError(entry), rowOffset + local));
          });
        }
        if (raw.outBinds !== undefined) {
          const transposed = transposeManyOutBinds(raw.outBinds, chunk[0] ?? []);
          outBinds = mergeManyOutBinds(outBinds, transposed);
        }
        rowOffset += chunk.length;
      }
      if (!held && perRowErrors) {
        await conn.commit();
      }
    } catch (error) {
      if (!held) await this.releaseQuietly(conn);
      throw mapOracleError(error);
    }
    if (!held) await this.release(conn);

    const result: AdapterBatchResult = { rowCount };
    if (dmlRowCounts.length > 0) result.dmlRowCounts = dmlRowCounts;
    if (batchErrors.length > 0) result.batchErrors = batchErrors;
    if (outBinds !== undefined) result.outBinds = outBinds;
    return result;
  }

  async commit(): Promise<void> {
    await this.endTransaction((conn) => conn.commit());
  }

  async rollback(): Promise<void> {
    await this.endTransaction((conn) => conn.rollback());
  }

  /**
   * P5 transaction primitives (docs/transactions.md). Oracle has no BEGIN:
   * eager begin holds the session and, for SERIALIZABLE, sends
   * `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE` as the transaction's
   * first statement (live 23ai: ORA-01453 when it arrives later; READ
   * COMMITTED is the server default and needs no statement). There is no
   * RELEASE SAVEPOINT statement (ORA-00900), so release is the documented
   * no-op - Oracle drops savepoints at COMMIT/ROLLBACK anyway.
   */
  readonly transactions: TransactionPrimitives = {
    begin: async (isolation?: TransactionIsolationLevel): Promise<void> => {
      if (this.held !== undefined) {
        throw new ConnectorError(
          'transaction-already-active',
          '[db-connector] oracle: a transaction is already open on this adapter; ' +
            'one adapter holds one transaction at a time (docs/transactions.md)',
        );
      }
      const statement = oracleIsolationStatement(isolation);
      let conn: OracleDriverConnection;
      this.held = conn = await this.acquire().catch((error: unknown) => {
        throw mapOracleError(error);
      });
      if (statement === undefined) return;
      try {
        await conn.execute(statement, [], { autoCommit: false });
      } catch (error) {
        this.held = undefined;
        await this.releaseQuietly(conn);
        throw mapOracleError(error);
      }
    },
    commit: (): Promise<void> => this.commit(),
    rollback: (): Promise<void> => this.rollback(),
    savepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      // A savepoint may legitimately be the first statement of the
      // transaction (live: SAVEPOINT on a fresh pooled session starts it).
      const conn = await this.acquireTransaction();
      try {
        await conn.execute(`SAVEPOINT ${name}`, [], { autoCommit: false });
      } catch (error) {
        throw mapOracleError(error);
      }
    },
    rollbackToSavepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      const conn = this.requireHeld('ROLLBACK TO SAVEPOINT');
      try {
        await conn.execute(`ROLLBACK TO SAVEPOINT ${name}`, [], { autoCommit: false });
      } catch (error) {
        throw mapOracleError(error);
      }
    },
    releaseSavepoint: (name: string): Promise<void> => {
      assertSavepointName(name);
      this.requireHeld('RELEASE SAVEPOINT');
      // Documented no-op: Oracle has no RELEASE SAVEPOINT statement
      // (ORA-00900 is the server's own answer, live). The savepoint
      // namespace ends with the transaction; nothing to do here.
      return Promise.resolve();
    },
  };

  private requireHeld(op: string): OracleDriverConnection {
    const conn = this.held;
    if (conn === undefined) {
      throw new ConnectorError(
        'no-active-transaction',
        `[db-connector] oracle: ${op} requires an open transaction (none held; docs/transactions.md)`,
      );
    }
    return conn;
  }

  connectionsInUse(): number | undefined {
    return this.pool?.connectionsInUse;
  }

  async close(): Promise<void> {
    const held = this.held;
    this.held = undefined;
    if (held !== undefined) {
      // An unfinished transaction is rolled back on close (JDBC parity);
      // secondary failures must not mask the close itself.
      try {
        await held.rollback();
      } catch {
        /* session may already be dead; release below still runs */
      }
      try {
        await held.close();
      } catch {
        /* ditto */
      }
    }
    const poolPromise = this.poolPromise;
    this.poolPromise = undefined;
    this.pool = undefined;
    if (poolPromise !== undefined) {
      const pool = await poolPromise;
      await pool.close(10);
    }
  }

  private async endTransaction(
    action: (conn: OracleDriverConnection) => PromiseLike<unknown>,
  ): Promise<void> {
    const conn = this.held;
    if (conn === undefined) return; // commit/rollback without a transaction: no-op (JDBC autocommit parity)
    this.held = undefined;
    try {
      await action(conn);
    } finally {
      await this.releaseQuietly(conn);
    }
  }

  private ensurePool(): Promise<OracleDriverPool> {
    if (this.poolPromise === undefined) {
      const attributes: Record<string, unknown> = {
        user: this.options.user,
        password: this.options.password,
        connectString: oracleConnectString(this.options),
        poolMin: this.options.pool?.min ?? 1,
        poolMax: this.options.pool?.max ?? 4,
        poolIncrement: this.options.pool?.increment ?? 1,
        ...(this.options.pool?.queueTimeoutMs !== undefined
          ? { queueTimeout: this.options.pool.queueTimeoutMs }
          : {}),
        ...(this.options.vendorOptions ?? {}),
      };
      const created = Promise.resolve(this.client.createPool(attributes)).then((pool) => {
        this.pool = pool;
        return pool;
      });
      this.poolPromise = created;
      return created;
    }
    return this.poolPromise;
  }

  private async acquire(): Promise<OracleDriverConnection> {
    const pool = await this.ensurePool();
    return pool.getConnection();
  }

  private async acquireTransaction(): Promise<OracleDriverConnection> {
    if (this.held === undefined) {
      this.held = await this.acquire();
    }
    return this.held;
  }

  private async release(conn: OracleDriverConnection): Promise<void> {
    await conn.close();
  }

  private async releaseQuietly(conn: OracleDriverConnection): Promise<void> {
    try {
      await conn.close();
    } catch {
      /* never mask the primary error */
    }
  }
}

// ---------------------------------------------------------------------------
// bind mapping (roadmap 3.3: Oracle passthrough - the core already
// normalized everything; the adapter only spells it in vendor notation)
// ---------------------------------------------------------------------------

/** Vendor-neutral type name -> node-oracledb bind constant. */
function vendorBindType(
  bind: NormalizedBind,
  client: OracleDriverClient,
): number | string | undefined {
  if (bind.type === undefined) return undefined;
  switch (bind.type) {
    case 'string':
      return client.STRING;
    case 'number':
    case 'bigint':
      return client.NUMBER;
    case 'boolean':
      return client.BOOLEAN;
    case 'binary':
      return client.BUFFER;
    case 'date':
      // A derived `date` came from a JS Date: keep the vendor default
      // (TIMESTAMP) so fractional seconds never truncate. An explicit
      // `type: 'date'` is the contract name for Oracle DATE.
      return bind.typeDerived ? client.TIMESTAMP : client.DATE;
    default:
      // Derived `array`/`object`: the vendor derives from the value.
      // An explicit unknown name passes through as a vendor type name
      // (object/collection types, roadmap 4 escape hatch).
      return bind.typeDerived ? undefined : bind.type;
  }
}

function vendorBindDirection(bind: NormalizedBind, client: OracleDriverClient): number {
  switch (bind.dir) {
    case 'out':
      return client.BIND_OUT;
    case 'inout':
      return client.BIND_INOUT;
    default:
      return client.BIND_IN;
  }
}

function toVendorBind(bind: NormalizedBind, client: OracleDriverClient): unknown {
  const type = vendorBindType(bind, client);
  // Derived types (from the JS value) keep the vendor's own derivation:
  // plain IN binds pass through in short form (roadmap 3.3: 1:1). Only
  // explicit declarations, OUT/INOUT directions or size hints force the
  // full vendor bind object.
  const explicitType = bind.type !== undefined && !bind.typeDerived;
  const full =
    bind.dir !== 'in' || explicitType || bind.maxSize !== undefined || bind.maxArraySize !== undefined;
  if (!full) return bind.val;
  const entry: Record<string, unknown> = { dir: vendorBindDirection(bind, client), val: bind.val };
  if (type !== undefined) entry.type = type;
  if (bind.maxSize !== undefined) entry.maxSize = bind.maxSize;
  if (bind.maxArraySize !== undefined) entry.maxArraySize = bind.maxArraySize;
  return entry;
}

/** Named binds become a vendor bind object, positional binds a vendor array. */
function toVendorBinds(
  binds: readonly NormalizedBind[],
  mode: ResolvedBindMode,
  client: OracleDriverClient,
): unknown {
  if (mode === 'named') {
    const named: Record<string, unknown> = {};
    for (const bind of binds) named[bind.name as string] = toVendorBind(bind, client);
    return named;
  }
  return binds.map((bind) => toVendorBind(bind, client));
}

// ---------------------------------------------------------------------------
// result normalization
// ---------------------------------------------------------------------------

/**
 * Normalize `result.metaData` onto the `ColumnMetaData` contract (roadmap
 * P7 subset): name, vendor type name, nullable, precision/scale - plus
 * the unfiltered vendor descriptor as `vendorType` (the vendorValue
 * passthrough; includes `dbType`, `fetchType`, `byteSize`, ...).
 */
export function normalizeOracleMetaData(
  entries: readonly OracleMetaDataEntry[],
): ColumnMetaData[] {
  return entries.map((entry) => {
    const dbTypeName = entry.dbTypeName ?? 'UNKNOWN';
    const column: ColumnMetaData = {
      name: entry.name,
      dbTypeName,
      category: normalizeColumnCategory('oracle', dbTypeName, entry.scale),
      vendorType: entry,
    };
    if (entry.dbType !== undefined) column.vendorValue = entry.dbType;
    if (entry.nullable !== undefined) column.nullable = entry.nullable;
    if (entry.precision !== undefined) column.precision = entry.precision;
    if (entry.scale !== undefined) column.scale = entry.scale;
    return column;
  });
}

/**
 * Positional OUT binds arrive from the vendor as an array in OUT-bind
 * order (not aligned to bind indices). The contract wants a keyed object,
 * so positional entries are keyed by their 1-based placeholder slot
 * (`:2` -> `'2'`); named entries pass through unchanged.
 */
function normalizeOutBinds(
  vendorOut: Record<string, unknown> | readonly unknown[],
  binds: readonly NormalizedBind[],
): Record<string, unknown> {
  if (!Array.isArray(vendorOut)) return vendorOut as Record<string, unknown>;
  const outs = binds.filter((bind) => bind.dir !== 'in');
  const record: Record<string, unknown> = {};
  vendorOut.forEach((value, position) => {
    const bind = outs[position];
    const key = String((bind?.index ?? position) + 1);
    record[key] = value;
  });
  return record;
}

function normalizeResult(raw: OracleDriverResult, binds: readonly NormalizedBind[]): ResultSet {
  const result: ResultSet = {};
  if (raw.rows !== undefined) result.rows = raw.rows;
  if (typeof raw.rowsAffected === 'number') {
    result.rowCount = raw.rowsAffected;
  } else if (Array.isArray(raw.rows)) {
    result.rowCount = raw.rows.length;
  }
  if (raw.outBinds !== undefined) result.outBinds = normalizeOutBinds(raw.outBinds, binds);
  if (raw.metaData !== undefined) result.metaData = normalizeOracleMetaData(raw.metaData);
  return result;
}

/**
 * `executeMany` outBinds are per-iteration arrays (of objects for named
 * binds, of values for positional OUTs); the contract keys by bind name
 * (or 1-based slot for positional) with one array per key.
 */
function transposeManyOutBinds(
  vendorOut: Record<string, unknown> | readonly unknown[],
  rows: readonly NormalizedBind[],
): Record<string, unknown[]> {
  const transposed: Record<string, unknown[]> = {};
  if (!Array.isArray(vendorOut)) {
    // named binds without per-iteration array (defensive: vendor shape
    // is an array here, pass through anything else unchanged)
    return { ...(vendorOut as Record<string, unknown[]>) };
  }
  const firstBinds = rows;
  if (firstBinds.some((bind) => bind.name !== undefined)) {
    for (const iteration of vendorOut as readonly Record<string, unknown>[]) {
      for (const [name, value] of Object.entries(iteration ?? {})) {
        (transposed[name] ??= []).push(value);
      }
    }
    return transposed;
  }
  const outs = firstBinds.filter((bind) => bind.dir !== 'in');
  (vendorOut as readonly unknown[]).forEach((iteration, position) => {
    const bind = outs[position];
    const key = String((bind?.index ?? position) + 1);
    (transposed[key] ??= []).push(iteration);
  });
  return transposed;
}

/** Append one chunk's transposed OUT rows to the batch accumulator. */
function mergeManyOutBinds(
  acc: Record<string, unknown[]> | undefined,
  chunkOut: Record<string, unknown>,
): Record<string, unknown[]> {
  const merged: Record<string, unknown[]> = { ...(acc ?? {}) };
  for (const [key, value] of Object.entries(chunkOut)) {
    const list = (merged[key] ??= []);
    if (Array.isArray(value)) list.push(...value);
    else list.push(value);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// executeMany bindDefs (vendor requirement: bindDefs entries for STRING
// need a maxSize; verified live: omitting it raises NJS-057)
// ---------------------------------------------------------------------------

/**
 * Build vendor `bindDefs` when a batch needs them (any OUT/INOUT bind,
 * any declared type or size). When every row is plain IN with derived
 * types, `undefined` is returned and the vendor infers from the data -
 * the probe-verified default path. Rows are core-normalized and
 * homogeneous; the first row defines the slot shape (vendor requirement).
 */
function buildExecuteManyBindDefs(
  rows: readonly NormalizedBind[][],
  bindMode: ResolvedBindMode,
  client: OracleDriverClient,
): Record<string, unknown> | unknown[] | undefined {
  const first = rows[0];
  if (first === undefined || first.length === 0) return undefined;
  const positional = bindMode === 'positional';

  const needsDefs = rows.some((row) =>
    row.some(
      (bind) => bind.dir !== 'in' || (!bind.typeDerived && bind.type !== undefined) || bind.maxSize !== undefined || bind.maxArraySize !== undefined,
    ),
  );
  if (!needsDefs) return undefined;

  const slotCount = first.length;
  const defs: unknown[] = [];
  for (let slot = 0; slot < slotCount; slot += 1) {
    const slotBinds = rows.map((row) => row[slot]).filter((bind): bind is NormalizedBind => bind !== undefined);
    const exemplar = slotBinds.find((bind) => bind.dir !== 'in') ?? slotBinds[0];
    if (exemplar === undefined) continue;
    const type = vendorBindType(exemplar, client);
    if (type === undefined && exemplar.dir !== 'in') {
      throw new TypeError(
        `[db-connector] oracle executeMany: OUT/INOUT bind "${exemplar.name ?? `#${slot + 1}`}" needs a declared type; null values alone cannot infer one (roadmap 3.1: declare type explicitly)`,
      );
    }
    const entry: Record<string, unknown> = { dir: vendorBindDirection(exemplar, client) };
    if (type !== undefined) entry.type = type;
    const declaredMaxSize = slotBinds.find((bind) => bind.maxSize !== undefined)?.maxSize;
    if (declaredMaxSize !== undefined) {
      entry.maxSize = declaredMaxSize;
    } else if (exemplar.type === 'string' && exemplar.dir === 'in') {
      // Vendor rule: STRING in bindDefs requires maxSize; the connector
      // derives it as the longest bound value (docs/adapters-oracle.md).
      entry.maxSize = maxStringValueBytes(slotBinds);
    }
    const maxArraySize = slotBinds.find((bind) => bind.maxArraySize !== undefined)?.maxArraySize;
    if (maxArraySize !== undefined) entry.maxArraySize = maxArraySize;
    defs.push(entry);
  }

  if (positional) return defs;
  const named: Record<string, unknown> = {};
  first.forEach((bind, slot) => {
    named[bind.name as string] = defs[slot];
  });
  return named;
}

function maxStringValueBytes(binds: readonly NormalizedBind[]): number {
  let max = 1;
  for (const bind of binds) {
    if (typeof bind.val === 'string') {
      max = Math.max(max, Buffer.byteLength(bind.val, 'utf8'));
    }
  }
  return max;
}
