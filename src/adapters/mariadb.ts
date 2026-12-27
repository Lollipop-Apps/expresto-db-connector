/**
 * MariaDB adapter (roadmap P3): the connector contract on the official
 * `mariadb` driver. The core owns the contract (strictness, events, error
 * family); this adapter maps the normalized request onto the vendor
 * surface and nothing else:
 *
 * - every statement routes through the vendor `execute()` (prepared
 *   statements, roadmap 3.3: never `query()` with client-side
 *   substitution), on a pool created with `namedPlaceholders: true`;
 * - named binds pass through untouched (the driver's own lexer maps
 *   `:name` to positional binary parameters - live-verified);
 * - positional binds (`?`, `:n`, `$n`) are rewritten to connector-internal
 *   named placeholders `:__dbconn_p<slot>` with the core scanner: with
 *   `namedPlaceholders: true` the vendor cannot express `?` + array
 *   (live-verified: server rejects with 1835 malformed packet), so this
 *   bind translation is the explicit dialect opt-in of roadmap section 4;
 * - vendor failures map through `mapMariaDbError` (docs/adapters-mariadb.md);
 * - pooling maps onto `mariadb.createPool()` (roadmap 4: never a pool of
 *   our own); `autoCommit: false` keeps one pooled session held inside a
 *   vendor transaction until `commit()`/`rollback()` ends it;
 * - `result.metaData` normalizes from the driver's column definitions
 *   (non-enumerable `meta` on the rows result) with the unfiltered vendor
 *   descriptor under `vendorType`;
 * - OUT/INOUT binds are REFUSED with `unsupported-out-param`: the session
 *   variable emulation of roadmap 3.4 ships with P9 (stored programs);
 *   an honest error beats half-emulation (roadmap risk 3).
 * - the P5 primitives add eager `begin(isolation)` (one-shot
 *   `SET TRANSACTION ISOLATION LEVEL ...` sent BEFORE `beginTransaction()`,
 *   which live 12.3 proved to scope exactly the next transaction; the
 *   session reverts to its default afterwards) and the savepoint
 *   statements `SAVEPOINT`/`ROLLBACK TO SAVEPOINT`/`RELEASE SAVEPOINT`,
 *   all on the mandatory prepared route (docs/transactions.md).
 *
 * Capabilities come exclusively from the pinned matrix
 * (`getCapabilities('mariadb')`); this adapter promises nothing beyond it.
 */
import mariadb from 'mariadb';
import { normalizeBinds } from '../bind-normalize.js';
import { scanPlaceholders, scanSql } from '../bind-scan.js';
import { getCapabilities } from '../capabilities.js';
import { ConnectorContractError, ConnectorError } from '../errors.js';
import type { PlaceholderScan } from '../bind-scan.js';
import type { DriverName } from '../capabilities.js';
import type {
  AdapterExecuteRequest,
  Bindings,
  Capabilities,
  ColumnMetaData,
  DriverAdapter,
  ExtraBindsPolicy,
  NormalizedBind,
  ResultSet,
  TlsConfig,
  TransactionIsolationLevel,
  TransactionPrimitives,
} from '../types.js';
import { assertSavepointName } from '../transaction.js';
import { mapMariaDbError } from './mariadb-errors.js';

/** Secret string for the MariaDB adapter (named type: keeps tooling quiet). */
export type MariaDbSecret = string;

/** Pool sizing knobs the connector maps explicitly; everything else goes through `vendorOptions`. */
export interface MariaDbPoolOptions {
  /** Minimum idle connections kept warm (`minimumIdle`). */
  min?: number;
  /** Hard connection ceiling (`connectionLimit`); the pool grows on demand - there is no `increment` on this driver. */
  max?: number;
  /** Milliseconds `getConnection()` waits for a free session (`acquireTimeout`). */
  queueTimeoutMs?: number;
}

/** Target and behavior of one MariaDB adapter instance (one vendor pool). */
export interface MariaDbAdapterOptions {
  host: string;
  /** Server port; default 3306. */
  port?: number;
  /** Database name. */
  database: string;
  user: string;
  password: MariaDbSecret;
  /**
   * Unified TLS config mapped to the vendor `ssl` option (roadmap 4):
   * `require` encrypts without identity checks, `verify-ca`/`verify-full`
   * validate the certificate chain (via pinned `ca` or, on MariaDB
   * >= 11.4.1, the driver's zero-config fingerprint handshake);
   * `verify-full` additionally checks the server identity against the
   * host (or `serverNameHint`). No silent plaintext fallback.
   */
  tls?: TlsConfig;
  pool?: MariaDbPoolOptions;
  /**
   * Passed through to `mariadb.createPool()` unfiltered (roadmap 4, point
   * 7 escape hatch). `namedPlaceholders` is the adapter's bind contract
   * and is re-asserted AFTER the spread - the one key vendorOptions may
   * not override (parity with the Oracle adapter's autoCommit rule).
   */
  vendorOptions?: Record<string, unknown>;
}

/** One vendor `execute()` call; the object form also carries per-call options. */
export interface MariaDbCommand {
  sql: string;
  values?: Record<string, unknown>;
  [option: string]: unknown;
}

/** One vendor `batch()` call: same shape, `values` is one entry per row. */
export interface MariaDbBatchCommand {
  sql: string;
  values: readonly unknown[];
  [option: string]: unknown;
}

/** Rows result (array-like with non-enumerable `meta`) or OkPacket. */
export type MariaDbDriverResult =
  | (unknown[] & { meta?: readonly MariaDbColumn[] })
  | { affectedRows?: number };

/**
 * Column definition as the driver reports it (`ColumnDef`): `name` is a
 * METHOD, `scale`/`flags`/`columnType`/`columnLength` are properties,
 * `dataTypeName` only exists with extended metadata (may be undefined).
 */
export interface MariaDbColumn {
  name(): string;
  columnType: number;
  columnLength: number;
  flags: number;
  scale: number;
  type?: string;
  dataTypeName?: string;
  collation?: { name?: string; isBinary?: boolean; [extra: string]: unknown };
  [extra: string]: unknown;
}

/** The slice of the mariadb driver this adapter calls; tests inject a double. */
export interface MariaDbDriverClient {
  createPool(options: Record<string, unknown>): PromiseLike<MariaDbDriverPool>;
}

export interface MariaDbDriverConnection {
  execute(command: MariaDbCommand): PromiseLike<MariaDbDriverResult>;
  batch(command: MariaDbBatchCommand): PromiseLike<MariaDbDriverResult | readonly MariaDbDriverResult[]>;
  beginTransaction(): PromiseLike<unknown>;
  commit(): PromiseLike<unknown>;
  rollback(): PromiseLike<unknown>;
  /** Return the session to the pool (synchronous in the promise API). */
  release(): void;
}

export interface MariaDbDriverPool {
  getConnection(): PromiseLike<MariaDbDriverConnection>;
  activeConnections(): number;
  idleConnections(): number;
  totalConnections(): number;
  end(): PromiseLike<unknown>;
}

/** Per-`executeMany` options (P3 adapter-level; P6 unifies it in the core). */
export interface MariaDbExecuteManyOptions {
  /** Unified default `true` (JDBC autocommit parity). */
  autoCommit?: boolean;
  /** Strictness escape hatch for surplus bind values; default `error`. */
  extraBinds?: ExtraBindsPolicy;
  /** Passed through to the vendor `batch()` call unfiltered. */
  vendorOptions?: Record<string, unknown>;
}

/** Batch result; `dmlRowCounts` holds the per-statement affected counts the vendor reports. */
export interface MariaDbExecuteManyResult extends ResultSet {
  dmlRowCounts?: number[];
}

/** The MariaDB adapter: DriverAdapter plus the P3 pool/transaction primitives. */
export interface MariaDbAdapter extends DriverAdapter {
  /**
   * Array DML on the vendor-native `batch()` (capabilities
   * `batchMechanism: 'native-batch'`, roadmap P6 mechanism): COM_STMT_BULK_
   * EXECUTE aborts at the first failing row WITHOUT per-row error detail
   * (capabilities `batchAbortOnFirstError: true`); the mapped error is
   * thrown. Live-verified on 12.3: an aborted bulk left no rows applied,
   * not even the ones before the failing row.
   */
  executeMany(
    sql: string,
    rows: readonly Bindings[],
    options?: MariaDbExecuteManyOptions,
  ): Promise<MariaDbExecuteManyResult>;
  /** Commit the held `autoCommit: false` transaction and release its session. */
  commit(): Promise<void>;
  /** Roll back the held `autoCommit: false` transaction and release its session. */
  rollback(): Promise<void>;
  /** P5 transaction primitives over the strict one-transaction rule (docs/transactions.md). */
  readonly transactions: TransactionPrimitives;
  /** Pooled sessions currently checked out; undefined before the pool exists. */
  connectionsInUse(): number | undefined;
}

/**
 * The seam cast: the driver exposes far more than the connector calls.
 * The narrow `MariaDbDriverClient` interface keeps the public surface free
 * of vendor types and gives unit tests an injectable double without a
 * database.
 */
const REAL_DRIVER = mariadb as unknown as MariaDbDriverClient;

/** Connector-internal named placeholder for positional slots (rewrite target). */
const POSITIONAL_PREFIX = ':__dbconn_p';

/**
 * Unified isolation level -> MariaDB SQL (P5, docs/transactions.md). All
 * four levels are live-verified on 12.3 (one-shot scope + read-back); the
 * session default is REPEATABLE-READ. An unknown level can only arrive on
 * a direct primitive call (the core gates capabilities first) and is
 * refused defensively.
 */
function mariadbIsolationSql(isolation: TransactionIsolationLevel): string {
  switch (isolation) {
    case 'read-uncommitted':
      return 'READ UNCOMMITTED';
    case 'read-committed':
      return 'READ COMMITTED';
    case 'repeatable-read':
      return 'REPEATABLE READ';
    case 'serializable':
      return 'SERIALIZABLE';
    default:
      throw new ConnectorError(
        'unsupported-isolation',
        `[db-connector] mariadb: isolation level "${String(isolation)}" is not a ` +
          `unified level (capabilities.isolationLevels lists the supported four; docs/capabilities.md)`,
      );
  }
}

/** Wire flag bit 0: NOT NULL (column-definition packet). */
const NOT_NULL_FLAG = 1;

/** Test seam: replaces the mariadb module (unit tests, no database). */
export interface MariaDbAdapterDeps {
  client?: MariaDbDriverClient;
}

/**
 * Create a MariaDB adapter. Options are validated synchronously (no pool,
 * no connection until the first execution - lazy like the Oracle adapter).
 */
export function createMariaDbAdapter(
  options: MariaDbAdapterOptions,
  deps?: MariaDbAdapterDeps,
): MariaDbAdapter {
  validateOptions(options);
  const client = deps?.client ?? REAL_DRIVER;
  return new MariaDbAdapterImpl(options, client);
}

function validateOptions(options: MariaDbAdapterOptions): void {
  requireNonEmptyString(options, 'host');
  requireNonEmptyString(options, 'database');
  requireNonEmptyString(options, 'user');
  if (typeof options.password !== 'string') {
    throw new TypeError('[db-connector] mariadb: password must be a string');
  }
  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new TypeError('[db-connector] mariadb: port must be an integer between 1 and 65535');
    }
  }
  if (options.tls !== undefined) {
    const mode = options.tls.mode;
    if (mode !== 'disable' && mode !== 'require' && mode !== 'verify-ca' && mode !== 'verify-full') {
      throw new TypeError(
        `[db-connector] mariadb: tls.mode must be 'disable', 'require', 'verify-ca' or 'verify-full', got ${JSON.stringify(mode)}`,
      );
    }
  }
  const pool = options.pool;
  if (pool !== undefined) {
    for (const key of ['min', 'max', 'queueTimeoutMs'] as const) {
      const value = pool[key];
      if (value !== undefined && (!Number.isInteger(value) || value < (key === 'queueTimeoutMs' ? 1 : 0))) {
        throw new TypeError(`[db-connector] mariadb: pool.${key} must be a non-negative integer`);
      }
    }
    if (pool.min !== undefined && pool.max !== undefined && pool.max < pool.min) {
      throw new TypeError('[db-connector] mariadb: pool.max must be >= pool.min');
    }
  }
}

function requireNonEmptyString(options: MariaDbAdapterOptions, key: 'host' | 'database' | 'user'): void {
  const value = options[key];
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`[db-connector] mariadb: ${key} must be a non-empty string`);
  }
}

/**
 * Map the unified TLS config onto the vendor `ssl` option (roadmap 4).
 * The driver spreads this object into Node's `tls.connect`, so identity
 * semantics follow Node: `rejectUnauthorized` validates the chain (via
 * `ca`, or via the driver's zero-config fingerprint handshake against a
 * MariaDB >= 11.4.1 server certificate), `servername` drives SNI and the
 * hostname check. `require` is the documented explicit opt-out of
 * identity checks (libpq parity): encryption only.
 */
export function mariadbSslOptions(
  tls: TlsConfig | undefined,
  host: string,
): Record<string, unknown> | undefined {
  if (tls === undefined || tls.mode === 'disable') return undefined;
  const ssl: Record<string, unknown> = {};
  if (tls.ca !== undefined) ssl.ca = tls.ca;
  if (tls.clientCert !== undefined) ssl.cert = tls.clientCert;
  if (tls.clientKey !== undefined) ssl.key = tls.clientKey;
  if (tls.passphrase !== undefined) ssl.passphrase = tls.passphrase;
  switch (tls.mode) {
    case 'require':
      // encryption without identity verification (libpq `require` parity)
      ssl.rejectUnauthorized = false;
      break;
    case 'verify-ca':
      // chain validation only, no hostname check (libpq `verify-ca` parity)
      ssl.rejectUnauthorized = true;
      ssl.checkServerIdentity = (): Error | undefined => undefined;
      break;
    case 'verify-full':
      // chain + hostname (libpq `verify-full` parity); SNI/identity name
      ssl.rejectUnauthorized = true;
      ssl.servername = tls.serverNameHint ?? host;
      break;
  }
  return ssl;
}

class MariaDbAdapterImpl implements MariaDbAdapter {
  readonly driver: DriverName = 'mariadb';
  private readonly options: MariaDbAdapterOptions;
  private readonly client: MariaDbDriverClient;
  private poolPromise?: Promise<MariaDbDriverPool>;
  private pool?: MariaDbDriverPool;
  /** Session held for the open `autoCommit: false` transaction. */
  private held?: MariaDbDriverConnection;

  constructor(options: MariaDbAdapterOptions, client: MariaDbDriverClient) {
    this.options = options;
    this.client = client;
  }

  /** Capabilities come from the pinned matrix only (criterion 1). */
  get capabilities(): Capabilities {
    return getCapabilities(this.driver);
  }

  async execute(request: AdapterExecuteRequest): Promise<ResultSet> {
    assertNoOutBinds(request.binds);
    const held = !request.autoCommit;
    const conn = held ? await this.acquireTransaction() : await this.acquire();
    const command = toVendorCommand(request);
    let raw: MariaDbDriverResult;
    try {
      raw = await conn.execute(command);
    } catch (error) {
      if (!held) this.releaseQuietly(conn);
      throw mapMariaDbError(error);
    }
    if (!held) this.releaseQuietly(conn);
    return normalizeResult(raw);
  }

  async executeMany(
    sql: string,
    rows: readonly Bindings[],
    options: MariaDbExecuteManyOptions = {},
  ): Promise<MariaDbExecuteManyResult> {
    if (!Array.isArray(rows)) {
      throw new TypeError('[db-connector] mariadb executeMany: rows must be an array of bind sets');
    }
    if (rows.length === 0) {
      return { rowCount: 0 }; // no roundtrip for an empty batch (JDBC parity)
    }
    const autoCommit = options.autoCommit ?? true;
    const policy = options.extraBinds ?? 'error';
    const scan: PlaceholderScan = scanPlaceholders(sql);
    const normalizedRows = rows.map((row) => normalizeBinds(scan, row, policy));
    for (const row of normalizedRows) assertNoOutBinds(row.binds);
    // the vendor batch rewrites once for all rows; every row must share
    // the statement's bind mode (homogeneity is a batch requirement)
    const boundSql =
      normalizedRows[0]?.mode === 'positional' ? rewritePositionalPlaceholders(sql) : sql;
    const values = normalizedRows.map((row) => toVendorValues(row.binds));
    const command: MariaDbBatchCommand = {
      ...(options.vendorOptions ?? {}),
      sql: boundSql,
      values,
    };

    const held = !autoCommit;
    const conn = held ? await this.acquireTransaction() : await this.acquire();
    let raw: MariaDbDriverResult | readonly MariaDbDriverResult[];
    try {
      raw = await conn.batch(command);
    } catch (error) {
      if (!held) this.releaseQuietly(conn);
      throw mapMariaDbError(error);
    }
    if (!held) this.releaseQuietly(conn);

    // batch() reports one OkPacket per statement row
    const list: readonly MariaDbDriverResult[] = Array.isArray(raw)
      ? (raw as readonly MariaDbDriverResult[])
      : [raw as MariaDbDriverResult];
    const dmlRowCounts = list.map((entry) =>
      typeof (entry as { affectedRows?: unknown }).affectedRows === 'number'
        ? ((entry as { affectedRows: number }).affectedRows as number)
        : 0,
    );
    return {
      rowCount: dmlRowCounts.reduce((sum, n) => sum + n, 0),
      dmlRowCounts,
    };
  }

  async commit(): Promise<void> {
    await this.endTransaction((conn) => conn.commit());
  }

  async rollback(): Promise<void> {
    await this.endTransaction((conn) => conn.rollback());
  }

  /**
   * P5 transaction primitives (docs/transactions.md). Isolation arrives
   * as a ONE-SHOT `SET TRANSACTION ISOLATION LEVEL ...` sent before
   * `beginTransaction()`: live 12.3 proved it scopes exactly the next
   * transaction and the session falls back to its REPEATABLE-READ default
   * afterwards (read-back via `SELECT @@transaction_isolation` in the
   * suite). Savepoints are native on this vendor, all on the mandatory
   * prepared route.
   */
  readonly transactions: TransactionPrimitives = {
    begin: async (isolation?: TransactionIsolationLevel): Promise<void> => {
      if (this.held !== undefined) {
        throw new ConnectorError(
          'transaction-already-active',
          '[db-connector] mariadb: a transaction is already open on this adapter; ' +
            'one adapter holds one transaction at a time (docs/transactions.md)',
        );
      }
      const sql = isolation === undefined ? undefined : `SET TRANSACTION ISOLATION LEVEL ${mariadbIsolationSql(isolation)}`;
      const conn = await this.acquire().catch((error: unknown) => {
        throw mapMariaDbError(error);
      });
      try {
        if (sql !== undefined) {
          await conn.execute({ sql });
        }
        await conn.beginTransaction();
      } catch (error) {
        this.releaseQuietly(conn);
        throw mapMariaDbError(error);
      }
      this.held = conn;
    },
    commit: (): Promise<void> => this.commit(),
    rollback: (): Promise<void> => this.rollback(),
    savepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      // A savepoint may legitimately be the first statement of the
      // transaction, so start it when nothing ran yet (strict rule).
      const conn = await this.acquireTransaction();
      await this.runControl(conn, `SAVEPOINT ${name}`);
    },
    rollbackToSavepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      await this.runControl(this.requireHeld('ROLLBACK TO SAVEPOINT'), `ROLLBACK TO SAVEPOINT ${name}`);
    },
    releaseSavepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      await this.runControl(this.requireHeld('RELEASE SAVEPOINT'), `RELEASE SAVEPOINT ${name}`);
    },
  };

  /** Transaction-control statement on the mandatory prepared route. */
  private async runControl(conn: MariaDbDriverConnection, sql: string): Promise<void> {
    try {
      await conn.execute({ sql });
    } catch (error) {
      throw mapMariaDbError(error);
    }
  }

  private requireHeld(op: string): MariaDbDriverConnection {
    const conn = this.held;
    if (conn === undefined) {
      throw new ConnectorError(
        'no-active-transaction',
        `[db-connector] mariadb: ${op} requires an open transaction (none held; docs/transactions.md)`,
      );
    }
    return conn;
  }

  connectionsInUse(): number | undefined {
    return this.pool?.activeConnections();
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
      this.releaseQuietly(held);
    }
    const poolPromise = this.poolPromise;
    this.poolPromise = undefined;
    this.pool = undefined;
    if (poolPromise !== undefined) {
      const pool = await poolPromise;
      await pool.end();
    }
  }

  private async endTransaction(
    action: (conn: MariaDbDriverConnection) => PromiseLike<unknown>,
  ): Promise<void> {
    const conn = this.held;
    if (conn === undefined) return; // commit/rollback without a transaction: no-op (JDBC autocommit parity)
    this.held = undefined;
    try {
      await action(conn);
    } finally {
      this.releaseQuietly(conn);
    }
  }

  private async ensurePool(): Promise<MariaDbDriverPool> {
    if (this.poolPromise === undefined) {
      const options = this.options;
      const ssl = mariadbSslOptions(options.tls, options.host);
      const attributes: Record<string, unknown> = {
        user: options.user,
        password: options.password,
        host: options.host,
        port: options.port ?? 3306,
        database: options.database,
        minimumIdle: options.pool?.min ?? 1,
        connectionLimit: options.pool?.max ?? 4,
        ...(options.pool?.queueTimeoutMs !== undefined
          ? { acquireTimeout: options.pool.queueTimeoutMs }
          : {}),
        ...(ssl !== undefined ? { ssl } : {}),
        ...(options.vendorOptions ?? {}),
        // bind contract, re-asserted last: the adapter's routing (named
        // passthrough + :__dbconn_p rewrite) only holds with it enabled.
        // vendorOptions may not disable it (parity with the Oracle
        // adapter's autoCommit-wins rule, docs/adapters-oracle.md).
        namedPlaceholders: true,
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

  private async acquire(): Promise<MariaDbDriverConnection> {
    const pool = await this.ensurePool();
    return pool.getConnection();
  }

  private async acquireTransaction(): Promise<MariaDbDriverConnection> {
    if (this.held === undefined) {
      const conn = await this.acquire();
      await conn.beginTransaction();
      this.held = conn;
    }
    return this.held;
  }

  private releaseQuietly(conn: MariaDbDriverConnection): void {
    try {
      conn.release();
    } catch {
      /* never mask the primary error */
    }
  }
}

// ---------------------------------------------------------------------------
// bind routing and mapping (roadmap 3.3: named passthrough, positional
// bind translation; the core already normalized everything else)
// ---------------------------------------------------------------------------

/**
 * OUT/INOUT refusal (roadmap 3.4 + risk 3 "honest errors instead of
 * half-emulation"): the session-variable emulation (`CALL p(:a, @__a)` +
 * `SELECT @__a`) is scoped to P9 (stored programs). Until then the
 * adapter refuses loudly rather than silently dropping OUT values.
 */
function assertNoOutBinds(binds: readonly NormalizedBind[]): void {
  const outs = binds.filter((bind) => bind.dir !== 'in');
  if (outs.length === 0) return;
  const names = outs
    .map((bind) => bind.name ?? `$${(bind.index ?? 0) + 1}`)
    .join(', ');
  throw new ConnectorContractError(
    'unsupported-out-param',
    `driver "mariadb" has no native OUT parameters and the session-variable emulation ` +
      `(roadmap 3.4: CALL p(:a, @__a) + SELECT @__a) ships with roadmap P9 (stored programs); ` +
      `requested OUT/INOUT binds: ${names}`,
  );
}

/** Named binds become the vendor named-values object; positional become `:__dbconn_p<slot>`. */
function toVendorValues(binds: readonly NormalizedBind[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const bind of binds) {
    const key = bind.name !== undefined ? bind.name : `${POSITIONAL_PREFIX.slice(1)}${bind.index ?? 0}`;
    values[key] = bind.val;
  }
  return values;
}

/** Build the vendor `execute()` command: vendorOptions first, contract keys win. */
function toVendorCommand(request: AdapterExecuteRequest): MariaDbCommand {
  const command: MariaDbCommand = {
    ...(request.vendorOptions ?? {}),
    sql: request.bindMode === 'positional' ? rewritePositionalPlaceholders(request.sql) : request.sql,
  };
  if (request.binds.length > 0) command.values = toVendorValues(request.binds);
  return command;
}

/**
 * Rewrite positional placeholders (`?`, `:n`, `$n`) to the connector's
 * internal named form `:__dbconn_p<0-based slot>` (live-verified
 * necessity: with `namedPlaceholders: true` the vendor cannot express
 * `?` + array - the server rejects it with 1835). The rewrite runs over
 * the core lexer, so strings, comments and quoted identifiers are never
 * touched; unnamed placeholders number in appearance order, numeric and
 * dollar placeholders map `:n`/`$n` to slot `n-1` (repeated references
 * reuse the slot, mirroring the named-mode repetition rule).
 */
export function rewritePositionalPlaceholders(sql: string): string {
  const tokens = scanSql(sql).filter(
    (token) => token.kind === 'placeholder' && token.style !== 'named',
  );
  if (tokens.length === 0) return sql;
  let out = '';
  let last = 0;
  let unnamedSlot = 0;
  for (const token of tokens) {
    out += sql.slice(last, token.start);
    const slot = token.style === 'unnamed' ? unnamedSlot++ : (token.index as number) - 1;
    out += `${POSITIONAL_PREFIX}${slot}`;
    last = token.end;
  }
  out += sql.slice(last);
  return out;
}

// ---------------------------------------------------------------------------
// result and metadata normalization
// ---------------------------------------------------------------------------

/** Protocol types whose MariaDB name depends on the binary-vs-text collation. */
const TEXT_BLOB_FAMILY: Readonly<Record<number, readonly [text: string, blob: string]>> = {
  249: ['tinytext', 'tinyblob'],
  250: ['mediumtext', 'mediumblob'],
  251: ['longtext', 'longblob'],
  252: ['text', 'blob'],
};

/**
 * Column-definition protocol type -> MariaDB column type name (live
 * probed against the 12.3 instance; the extended-metadata `dataTypeName`
 * takes precedence when the server sends it).
 */
const COLUMN_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  6: 'null',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  14: 'date',
  15: 'varchar',
  16: 'bit',
  18: 'geometry',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  253: 'varchar',
  254: 'char',
  255: 'geometry',
};

function isBinaryColumn(column: MariaDbColumn): boolean {
  const collation = column.collation;
  if (collation === undefined) return false;
  if (collation.isBinary === true) return true;
  return typeof collation.name === 'string' && collation.name.toUpperCase() === 'BINARY';
}

/** MariaDB type name of one column definition (never a silent UNKNOWN guess). */
export function mariadbColumnTypeName(column: MariaDbColumn): string {
  if (typeof column.dataTypeName === 'string' && column.dataTypeName !== '') {
    return column.dataTypeName;
  }
  const family = TEXT_BLOB_FAMILY[column.columnType];
  if (family !== undefined) return isBinaryColumn(column) ? family[1] : family[0];
  return COLUMN_TYPE_NAMES[column.columnType] ?? 'UNKNOWN';
}

/**
 * Normalize the driver column definitions onto the `ColumnMetaData`
 * contract (roadmap P7 subset; live field-wise proof in the integration
 * suite): name via the driver's `name()` accessor, MariaDB type name,
 * nullable from the NOT NULL wire flag, `scale` exactly as the wire
 * reports it - plus the unfiltered descriptor as `vendorType`.
 * `precision` is deliberately NOT mapped: the wire column definition
 * carries the display width (`columnLength`, e.g. 12 for DECIMAL(10,2),
 * 200 for utf8mb4 VARCHAR(50)), not a precision, and guessing would lie;
 * the exact value is a P7/information_schema topic. `vendorType` carries
 * `columnLength` for consumers that want it.
 */
export function normalizeMariaDbMetaData(columns: readonly MariaDbColumn[]): ColumnMetaData[] {
  return columns.map((column) => {
    const normalized: ColumnMetaData = {
      name: column.name(),
      dbTypeName: mariadbColumnTypeName(column),
      nullable: (column.flags & NOT_NULL_FLAG) === 0,
      vendorType: column,
    };
    if (typeof column.scale === 'number') normalized.scale = column.scale;
    return normalized;
  });
}

/** Rows result -> rows/rowCount/metaData; OkPacket -> rowCount from affectedRows. */
function normalizeResult(raw: MariaDbDriverResult): ResultSet {
  const result: ResultSet = {};
  if (Array.isArray(raw)) {
    result.rows = raw;
    result.rowCount = raw.length;
    const meta = (raw as { meta?: readonly MariaDbColumn[] }).meta;
    if (meta !== undefined) result.metaData = normalizeMariaDbMetaData(meta);
    return result;
  }
  if (typeof raw.affectedRows === 'number') result.rowCount = raw.affectedRows;
  return result;
}
