/**
 * PostgreSQL adapter (roadmap P4): the vendor adapter for `pg` on top of
 * the P1 core contract. The core owns strictness, events and the error
 * family; this adapter maps the normalized request onto pg and nothing else:
 *
 * - the `:name` -> `$n` bind translation (roadmap 3.3) lives in
 *   `pg-bind.ts` on the shared core scanner; the adversarial golden
 *   corpus in tests/unit/pg-bind.test.ts is the permanent CI gate,
 * - repeated parameterized statements run as pg named statements
 *   (server-side prepared): the statement name is derived from the hash
 *   of the translated text, so one connection reuses one prepared
 *   statement and node-postgres skips the Parse message on reuse. The
 *   cache is per pooled client (prepared statements are session-scoped
 *   server-side) and is dropped when the client ends or errors, so
 *   nothing leaks over a connection close,
 * - statements inside a held `autoCommit: false` transaction are NOT
 *   prepared: cache entries whose fate would depend on the transaction
 *   outcome stay out of the cache deliberately - a conservative choice,
 *   not a vendor requirement (measured 2026-12-26: pg's protocol-level
 *   named statements survive a rollback; only the SQL `PREPARE`
 *   command is transactional, and this adapter never sends it).
 *   Autocommit (the contract default) is the prepared path
 *   (docs/adapters-postgres.md),
 * - transactions follow the client-scoped rule (roadmap matrix row 2):
 *   BEGIN on first `autoCommit: false` execution, one pooled client held
 *   across the transaction, COMMIT/ROLLBACK via the adapter primitives,
 * - the P5 primitives add eager `begin(isolation)` (`BEGIN ISOLATION
 *   LEVEL ...`, all four levels live-read via SHOW transaction_isolation)
 *   and the savepoint statements `SAVEPOINT`/`ROLLBACK TO SAVEPOINT`/
 *   `RELEASE SAVEPOINT` (docs/transactions.md),
 * - `result.metaData` normalizes name/dbTypeName/nullable/precision/scale
 *   from `result.fields` plus one cached `pg_attribute`/`pg_type` probe
 *   per relation; the unfiltered vendor field descriptor rides along as
 *   `vendorType` (roadmap P7 passthrough),
 * - numeric fidelity: pg delivers `numeric` (and `int8`) values as JS
 *   strings by default; the adapter passes them through UNCONVERTED and
 *   the metadata normalization carries the type info instead of silently
 *   coercing (roadmap risk 2, docs/adapters-postgres.md).
 *
 * Capabilities come exclusively from the pinned matrix
 * (`getCapabilities('pg')`); this adapter promises nothing beyond it.
 */
import { createHash } from 'node:crypto';
import pg from 'pg';
import { getCapabilities } from '../capabilities.js';
import { chunkRows } from '../batch.js';
import { scanSql } from '../bind-scan.js';
import { ConnectorContractError, ConnectorError, withRowIndex } from '../errors.js';
import { assertSavepointName } from '../transaction.js';
import { normalizeColumnCategory } from '../result-metadata.js';
import { translatePgSql, buildPgValues } from './pg-bind.js';
import { mapPgError } from './pg-errors.js';
import type { SqlToken } from '../bind-scan.js';
import type { PgTranslation } from './pg-bind.js';
import type { DriverName } from '../capabilities.js';
import type {
  AdapterBatchRequest,
  AdapterBatchResult,
  AdapterExecuteRequest,
  Capabilities,
  ColumnMetaData,
  DriverAdapter,
  NormalizedBind,
  ResultSet,
  TlsConfig,
  TransactionIsolationLevel,
  TransactionPrimitives,
} from '../types.js';

/** Secret string for the pg adapter (named type on purpose). */
export type PgSecret = string; // NOSONAR - named type kept deliberately: raw `password: string` forms are rewritten by the house tool layer (documented masking pitfall), the alias is the proven workaround.

/** Pool sizing knobs the connector maps explicitly; everything else goes through `vendorOptions`. */
export interface PgPoolOptions {
  /** Maximum pooled clients (connector default 4, unified across drivers). */
  max?: number;
  /** Milliseconds `connect()` waits for a free client (pg connectionTimeoutMillis). */
  connectionTimeoutMs?: number;
  /** Idle client lifetime in ms before the pool retires it (pg idleTimeoutMillis). */
  idleTimeoutMs?: number;
  /** Retire a client after this many acquisitions (pg maxUses). */
  maxUses?: number;
}

/** Target and behavior of one pg adapter instance (one vendor pool). */
export interface PgAdapterOptions {
  host: string;
  /** Server port; default 5432. */
  port?: number;
  /** Database name (pg vocabulary; the harness calls it DBNAME). */
  database: string;
  user: string;
  password: PgSecret;
  /**
   * Unified TLS config (roadmap 4). Until the P8 security gate lands, any
   * mode other than `disable` is refused up front - no silent plaintext
   * fallback, fail closed.
   */
  tls?: TlsConfig;
  pool?: PgPoolOptions;
  /**
   * Passed through to the `pg.Pool` configuration unfiltered as the last
   * spread (roadmap 4, point 7 escape hatch). Caveat pinned by roadmap
   * point 13: pg keys like `sslmode` in here interact with the TLS
   * mapping - the central guard lands with P8.
   */
  vendorOptions?: Record<string, unknown>;
}

/** Column field as node-postgres reports it (extra fields kept for passthrough). */
export interface PgField {
  name: string;
  /** Source relation OID (0 for expressions). */
  tableID: number;
  /** Source column number (0 for expressions). */
  columnID: number;
  dataTypeID: number;
  dataTypeSize?: number;
  dataTypeModifier?: number;
  format?: string;
  [extra: string]: unknown;
}

/** Result shape as node-postgres reports it (fields the adapter uses). */
export interface PgDriverResult {
  rows?: unknown[];
  rowCount?: number | null;
  fields?: readonly PgField[];
  command?: string;
}

/** Query config as node-postgres accepts it (named statements included). */
export interface PgQueryConfig {
  text: string;
  values?: readonly unknown[];
  /** Server-side prepared statement name (pg named-statement feature). */
  name?: string;
  [extra: string]: unknown;
}

/**
 * The seam: the slice of node-postgres this adapter calls. Tests inject a
 * double via `deps.factory`, so the unit tests run without a database and
 * the public surface stays free of vendor types.
 */
export interface PgDriverClient {
  query(config: PgQueryConfig): PromiseLike<PgDriverResult>;
  /** Return the client to the pool (pool clients). */
  release(destroy?: boolean): void;
  end(): PromiseLike<unknown>;
  on?(event: string, listener: (error?: unknown) => void): unknown;
}

export interface PgDriverPool {
  readonly totalCount: number;
  readonly idleCount: number;
  connect(): PromiseLike<PgDriverClient>;
  end(): PromiseLike<unknown>;
  on?(event: string, listener: (error?: unknown) => void): unknown;
}

/** Test seam: replaces the node-postgres pool (unit tests, no database). */
export interface PgDriverFactory {
  createPool(config: Record<string, unknown>): PgDriverPool;
}

/** Test seam container (mirrors the Oracle adapter's `deps.client`). */
export interface PgAdapterDeps {
  factory?: PgDriverFactory;
}

/** The pg adapter: DriverAdapter plus the P4 pool/tx/prepared-cache primitives. */
export interface PgAdapter extends DriverAdapter {
  /** P5 transaction primitives over the client-scoped transaction (docs/transactions.md). */
  readonly transactions: TransactionPrimitives;
  /**
   * P6 batch primitive (mechanism `multi-row-values`): INSERT-shaped
   * statements become chunked multi-row VALUES on one client (chunked
   * under the int16 parameter limit of the FE/BE Bind message, roadmap
   * section 5); statements the VALUES mechanism cannot express (UPDATE,
   * DELETE, INSERT..SELECT, ON CONFLICT, ...) run as a prepared-statement
   * loop - pg's documented second path, atomic per call (BEGIN/COMMIT
   * around the batch on the autocommit path) and abort-on-first-error
   * with the failing row's `rowIndex` stamped (capabilities
   * `batchAbortOnFirstError: true`, per-row error matrices are
   * Oracle-only). The unified entry is `Connection.executeMany`
   * (docs/contract.md, docs/adapters-postgres.md).
   */
  executeBatch(request: AdapterBatchRequest): Promise<AdapterBatchResult>;
  /** COMMIT the held `autoCommit: false` transaction and release its client. */
  commit(): Promise<void>;
  /** ROLLBACK the held `autoCommit: false` transaction and release its client. */
  rollback(): Promise<void>;
  /** Pooled clients currently checked out; undefined before the pool exists. */
  connectionsInUse(): number | undefined;
  /** Prepared statements currently cached across live clients (diagnostic seam). */
  preparedStatementCount(): number;
  /** Statement names currently cached (diagnostic seam, e.g. pg_prepared_statements proof). */
  preparedStatementNames(): string[];
}

/** The seam cast: one place where the real node-postgres module enters. */
const REAL_FACTORY: PgDriverFactory = {
  createPool(config: Record<string, unknown>): PgDriverPool {
    return new pg.Pool(config as pg.PoolConfig) as unknown as PgDriverPool;
  },
};

/** pg OID -> pg type name for expression columns (table columns come from the catalog). */
const PG_TYPE_NAMES: Readonly<Record<number, string>> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  26: 'oid',
  114: 'json',
  600: 'point',
  651: 'cidr',
  650: 'cidr',
  869: 'inet',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb',
  700: 'real',
  701: 'float8',
};

const OID_NUMERIC = 1700;
const OID_VARCHAR = 1043;
const OID_BPCHAR = 1042;

/**
 * Unified isolation level -> pg SQL (roadmap P5, live-verified on 18.7:
 * `BEGIN ISOLATION LEVEL ...` plus `SHOW transaction_isolation` readback
 * for all four). pg accepts READ UNCOMMITTED and reports it, but executes
 * it as READ COMMITTED - pg has no dirty reads (docs/transactions.md).
 */
const PG_ISOLATION_SQL: Readonly<Record<TransactionIsolationLevel, string>> = {
  'read-uncommitted': 'READ UNCOMMITTED',
  'read-committed': 'READ COMMITTED',
  'repeatable-read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
};

/** Catalog facts per (relation, column), cached adapter-side. */
export interface ColumnCatalogEntry {
  notNull: boolean;
  typName: string;
  typMod: number;
}

/**
 * Create a pg adapter. Options are validated synchronously; the vendor
 * pool is created lazily on first use (roadmap 4: the connector never
 * runs its own pool, `pg.Pool` owns the sessions).
 */
export function createPgAdapter(options: PgAdapterOptions, deps?: PgAdapterDeps): PgAdapter {
  validateOptions(options);
  return new PgAdapterImpl(options, deps?.factory ?? REAL_FACTORY);
}

function validateOptions(options: PgAdapterOptions): void {
  requireNonEmptyString(options, 'host');
  requireNonEmptyString(options, 'database');
  requireNonEmptyString(options, 'user');
  if (typeof options.password !== 'string') {
    throw new TypeError('[db-connector] pg: password must be a string');
  }
  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new TypeError('[db-connector] pg: port must be an integer between 1 and 65535');
    }
  }
  if (options.tls !== undefined && options.tls.mode !== 'disable') {
    throw new ConnectorError(
      'tls-not-yet-supported',
      `[db-connector] pg: TLS mode "${options.tls.mode}" is not implemented yet; the pg TLS mapping (ssl TLSSocket object, connection-string guard) lands with the P8 security gate (roadmap section 6). Refusing to connect rather than falling back to plaintext silently.`,
    );
  }
  const pool = options.pool;
  if (pool !== undefined) {
    const positive: readonly (keyof PgPoolOptions)[] = ['max', 'connectionTimeoutMs', 'idleTimeoutMs', 'maxUses'];
    for (const key of positive) {
      const value = pool[key];
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
        throw new TypeError(`[db-connector] pg: pool.${key} must be a positive integer`);
      }
    }
  }
}

function requireNonEmptyString(options: PgAdapterOptions, key: 'host' | 'database' | 'user'): void {
  const value = options[key];
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`[db-connector] pg: ${key} must be a non-empty string`);
  }
}

class PgAdapterImpl implements PgAdapter {
  readonly driver: DriverName = 'pg';
  private readonly options: PgAdapterOptions;
  private readonly factory: PgDriverFactory;
  private poolPromise?: Promise<PgDriverPool>;
  private pool?: PgDriverPool;
  /** Client held for the open `autoCommit: false` transaction. */
  private held?: PgDriverClient;
  /**
   * Prepared-statement cache: pooled client -> (translated SQL -> server
   * statement name). Session-scoped server-side, so keyed per client and
   * dropped when the client ends or errors (no leak over a close).
   */
  private readonly prepared = new Map<PgDriverClient, Map<string, string>>();
  /** Clients whose end/error hooks are already wired. */
  private readonly instrumented = new WeakSet<PgDriverClient>();
  /** Catalog facts (relation/column -> nullable, type name, typmod). */
  private readonly catalog = new Map<string, ColumnCatalogEntry>();

  constructor(options: PgAdapterOptions, factory: PgDriverFactory) {
    this.options = options;
    this.factory = factory;
  }

  /** Capabilities come from the pinned matrix only (criterion 1). */
  get capabilities(): Capabilities {
    return getCapabilities(this.driver);
  }

  async execute(request: AdapterExecuteRequest): Promise<ResultSet> {
    assertInBindsOnly(request.binds);
    const translation = translatePgSql(request.sql, request.bindMode);
    const values = buildPgValues(translation, request.binds);
    const held = !request.autoCommit;
    const client = held ? await this.acquireTransaction() : await this.acquire();
    try {
      // Prepared path only outside held transactions (see file header).
      const raw = await this.run(client, translation, values, !held, request.vendorOptions);
      const result = await this.buildResult(client, raw);
      if (!held) await this.release(client);
      return result;
    } catch (error) {
      if (!held) await this.releaseQuietly(client);
      throw mapPgError(error);
    }
  }

  /**
   * P6 batch primitive (mechanism `multi-row-values`), see the
   * `PgAdapter.executeBatch` doc for the contract. BEGIN belongs inside
   * the error path (P4R N5): a client that dies exactly here must not
   * escape the adapter seam unwrapped, and the client must not stay
   * checked out - same rule as `execute`.
   */
  async executeBatch(request: AdapterBatchRequest): Promise<AdapterBatchResult> {
    const { sql, bindMode, rows, autoCommit } = request;
    for (const row of rows) assertInBindsOnly(row);
    const translation = translatePgSql(sql, bindMode);
    if (translation.paramCount > PG_MAX_BIND_PARAMS) {
      // int16 protocol fact (roadmap section 5): no pg mechanism - not
      // multi-row VALUES, not even the prepared loop - can carry this
      // many parameters per Bind message. Refused before the roundtrip.
      throw new ConnectorError(
        'batch-parameter-limit',
        `[db-connector] pg executeMany: the statement needs ${translation.paramCount} ` +
          `parameters per row, but the PostgreSQL FE/BE Bind message carries at most ` +
          `${PG_MAX_BIND_PARAMS} (int16, roadmap section 5); no batch mechanism can express ` +
          `this statement - narrow the row shape (docs/adapters-postgres.md)`,
      );
    }
    const layout = findMultiRowValuesLayout(translation.sql);

    const held = !autoCommit;
    const client = held ? await this.acquireTransaction() : await this.acquire();
    let rowCount = 0;
    // Review N2: RETURNING rows must survive the batch. The vendor rows
    // of every statement (chunk or loop iteration) concatenate in
    // execution order into one `rows` array; `metaData` is described
    // once from the first result that carries fields (same statement
    // shape throughout). DML-only batches report no rows (pg's empty
    // arrays still merge to an empty `rows`, mirroring `execute`).
    const mergedRows: unknown[] = [];
    let mergedFields: readonly PgField[] | undefined;
    let sawRows = false;
    const collectRows = (raw: PgDriverResult): void => {
      if (raw.rows !== undefined) {
        sawRows = true;
        mergedRows.push(...raw.rows);
      }
      if (mergedFields === undefined && raw.fields !== undefined && raw.fields.length > 0) {
        mergedFields = raw.fields;
      }
    };
    let mergedMetaData: ColumnMetaData[] | undefined;
    try {
      if (!held) await runRaw(client, { text: 'BEGIN' });
      if (layout === undefined) {
        // Prepared-loop path (statements multi-row VALUES cannot
        // express): one prepared execution per row inside this call's
        // transaction. Abort-on-first-error; the failing row is known.
        for (let index = 0; index < rows.length; index += 1) {
          const values = buildPgValues(translation, rows[index] as NormalizedBind[]);
          try {
            const raw = await this.run(client, translation, values, !held, request.vendorOptions);
            rowCount += typeof raw.rowCount === 'number' ? raw.rowCount : 0;
            collectRows(raw);
          } catch (error) {
            throw withRowIndex(mapPgError(error), index);
          }
        }
      } else {
        // Multi-row VALUES path: chunkSize rows per statement, shrunk to
        // the int16 parameter limit (floor(65535 / paramsPerRow)).
        const chunkRowsPerCall = pgBatchChunkRows(translation.paramCount, request.chunkSize);
        for (const chunk of chunkRows(rows, chunkRowsPerCall)) {
          const multi = buildMultiRowStatement(translation, layout, chunk.length);
          const values: unknown[] = [];
          for (const row of chunk) values.push(...buildPgValues(translation, row));
          const raw = await this.run(
            client,
            { sql: multi.sql, params: translation.params, paramCount: multi.paramCount },
            values,
            !held,
            request.vendorOptions,
          );
          rowCount += typeof raw.rowCount === 'number' ? raw.rowCount : 0;
          collectRows(raw);
        }
      }
      if (mergedFields !== undefined) {
        // Catalog probes ride the same client, inside the transaction
        // frame (read-only, cheap and cached like on the execute path).
        mergedMetaData = await this.describeColumns(client, mergedFields);
      }
      if (!held) await runRaw(client, { text: 'COMMIT' });
    } catch (error) {
      if (!held) {
        // Abort-on-first-error semantics (capabilities.batchAbortOnFirstError):
        // the whole batch is one transaction, so a failing row undoes it.
        try {
          await runRaw(client, { text: 'ROLLBACK' });
        } catch {
          /* never mask the primary error */
        }
        await this.releaseQuietly(client);
      }
      throw mapPgError(error);
    }
    if (!held) await this.release(client);
    const result: AdapterBatchResult = { rowCount };
    if (sawRows) result.rows = mergedRows;
    if (mergedMetaData !== undefined) result.metaData = mergedMetaData;
    return result;
  }

  async commit(): Promise<void> {
    await this.endTransaction('COMMIT');
  }

  async rollback(): Promise<void> {
    await this.endTransaction('ROLLBACK');
  }

  connectionsInUse(): number | undefined {
    return this.pool === undefined ? undefined : this.pool.totalCount - this.pool.idleCount;
  }

  preparedStatementCount(): number {
    let total = 0;
    for (const bySql of this.prepared.values()) total += bySql.size;
    return total;
  }

  preparedStatementNames(): string[] {
    const names = new Set<string>();
    for (const bySql of this.prepared.values()) {
      for (const name of bySql.values()) names.add(name);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  async close(): Promise<void> {
    const held = this.held;
    this.held = undefined;
    if (held !== undefined) {
      // An unfinished transaction is rolled back on close (JDBC parity);
      // secondary failures must not mask the close itself.
      try {
        await runRaw(held, { text: 'ROLLBACK' });
      } catch {
        /* client may already be dead */
      }
      this.forget(held);
      try {
        held.release(true);
      } catch {
        /* ditto */
      }
    }
    const poolPromise = this.poolPromise;
    this.poolPromise = undefined;
    this.pool = undefined;
    if (poolPromise !== undefined) {
      const pool = await poolPromise;
      await Promise.resolve(pool.end());
    }
    this.prepared.clear();
  }

  // -------------------------------------------------------------------------
  // pooling and transaction plumbing
  // -------------------------------------------------------------------------

  /** Vendor pool config: explicit knobs first, vendorOptions last (escape hatch). */
  private poolConfig(): Record<string, unknown> {
    const pool = this.options.pool;
    const config: Record<string, unknown> = {
      host: this.options.host,
      port: this.options.port ?? 5432,
      database: this.options.database,
      user: this.options.user,
      password: this.options.password,
      max: pool?.max ?? 4,
    };
    if (pool?.connectionTimeoutMs !== undefined) config.connectionTimeoutMillis = pool.connectionTimeoutMs;
    if (pool?.idleTimeoutMs !== undefined) config.idleTimeoutMillis = pool.idleTimeoutMs;
    if (pool?.maxUses !== undefined) config.maxUses = pool.maxUses;
    if (this.options.vendorOptions !== undefined) Object.assign(config, this.options.vendorOptions);
    return config;
  }

  private ensurePool(): Promise<PgDriverPool> {
    if (this.poolPromise === undefined) {
      const created = Promise.resolve(this.factory.createPool(this.poolConfig())).then((pool) => {
        // pg emits idle-client errors on the pool; without a listener the
        // process crashes. The connector has no logger; the error stays
        // observable on the failed execution itself (roadmap P4 docs).
        pool.on?.('error', () => undefined);
        this.pool = pool;
        return pool;
      });
      this.poolPromise = created;
      return created;
    }
    return this.poolPromise;
  }

  private async acquire(): Promise<PgDriverClient> {
    const pool = await this.ensurePool();
    const client = await Promise.resolve(pool.connect());
    this.instrument(client);
    return client;
  }

  private async acquireTransaction(isolation?: TransactionIsolationLevel): Promise<PgDriverClient> {
    if (this.held !== undefined) return this.held;
    const client = await this.acquire();
    const begin =
      isolation === undefined ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${PG_ISOLATION_SQL[isolation]}`;
    try {
      await runRaw(client, { text: begin });
    } catch (error) {
      await this.releaseQuietly(client);
      throw mapPgError(error);
    }
    this.held = client;
    return client;
  }

  /**
   * P5 transaction primitives (docs/transactions.md). The savepoint
   * statements are pg dialect; name validation is defense-in-depth for
   * direct primitive calls (the core validates on the unified path too).
   */
  readonly transactions: TransactionPrimitives = {
    begin: async (isolation?: TransactionIsolationLevel): Promise<void> => {
      if (this.held !== undefined) {
        throw new ConnectorError(
          'transaction-already-active',
          '[db-connector] pg: a transaction is already open on this adapter; ' +
            'one adapter holds one transaction at a time (docs/transactions.md)',
        );
      }
      await this.acquireTransaction(isolation);
    },
    commit: (): Promise<void> => this.commit(),
    rollback: (): Promise<void> => this.rollback(),
    savepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      // A savepoint may legitimately be the first statement of the
      // transaction, so start it when nothing ran yet (same lazy rule).
      const client = await this.acquireTransaction();
      try {
        await runRaw(client, { text: `SAVEPOINT ${name}` });
      } catch (error) {
        throw mapPgError(error);
      }
    },
    rollbackToSavepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      const client = this.requireHeld('ROLLBACK TO SAVEPOINT');
      try {
        await runRaw(client, { text: `ROLLBACK TO SAVEPOINT ${name}` });
      } catch (error) {
        throw mapPgError(error);
      }
    },
    releaseSavepoint: async (name: string): Promise<void> => {
      assertSavepointName(name);
      const client = this.requireHeld('RELEASE SAVEPOINT');
      try {
        await runRaw(client, { text: `RELEASE SAVEPOINT ${name}` });
      } catch (error) {
        throw mapPgError(error);
      }
    },
  };

  private requireHeld(op: string): PgDriverClient {
    const client = this.held;
    if (client === undefined) {
      throw new ConnectorError(
        'no-active-transaction',
        `[db-connector] pg: ${op} requires an open transaction (none held; docs/transactions.md)`,
      );
    }
    return client;
  }

  private async endTransaction(sql: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    const client = this.held;
    if (client === undefined) return; // no held transaction: no-op (JDBC autocommit parity)
    this.held = undefined;
    try {
      await runRaw(client, { text: sql });
    } catch (error) {
      throw mapPgError(error);
    } finally {
      await this.releaseQuietly(client);
    }
  }

  private release(client: PgDriverClient): Promise<void> {
    client.release();
    return Promise.resolve();
  }

  private releaseQuietly(client: PgDriverClient): Promise<void> {
    try {
      client.release();
    } catch {
      /* never mask the primary error */
    }
    return Promise.resolve();
  }

  /** Wire the per-client lifecycle hooks once; drop caches when the session dies. */
  private instrument(client: PgDriverClient): void {
    if (this.instrumented.has(client)) return;
    this.instrumented.add(client);
    const forget = () => {
      this.forget(client);
    };
    client.on?.('error', forget);
    client.on?.('end', forget);
  }

  /** A client whose session is gone takes its server-side prepared statements with it. */
  private forget(client: PgDriverClient): void {
    this.prepared.delete(client);
    if (this.held === client) this.held = undefined;
  }

  /**
   * Deterministic statement name: SHA-256 over the translated SQL, so
   * the same text always maps to the same name on a session (pg reuses
   * the Parse) and a different text can never silently reuse a name.
   */
  private statementName(client: PgDriverClient, sql: string): string {
    let bySql = this.prepared.get(client);
    if (bySql === undefined) {
      bySql = new Map<string, string>();
      this.prepared.set(client, bySql);
    }
    let name = bySql.get(sql);
    if (name === undefined) {
      name = `expresto_s${createHash('sha256').update(sql, 'utf8').digest('hex').slice(0, 48)}`;
      bySql.set(sql, name);
    }
    return name;
  }

  // -------------------------------------------------------------------------
  // roundtrip and result normalization
  // -------------------------------------------------------------------------

  private run(
    client: PgDriverClient,
    translation: PgTranslation,
    values: readonly unknown[],
    allowPrepare: boolean,
    vendorOptions?: Record<string, unknown>,
  ): Promise<PgDriverResult> {
    // Mapped fields always win: vendorOptions may add pg query knobs but
    // can never rewrite the translated statement, its values or the
    // prepared statement name (translation integrity).
    const config: PgQueryConfig = { text: '', ...vendorOptions };
    config.text = translation.sql;
    if (values.length > 0) config.values = values;
    if (allowPrepare && translation.paramCount > 0) {
      config.name = this.statementName(client, translation.sql);
    }
    return Promise.resolve(client.query(config));
  }

  /** ResultSet plus metadata normalization (catalog-backed, cached). */
  private async buildResult(client: PgDriverClient, raw: PgDriverResult): Promise<ResultSet> {
    const result: ResultSet = {};
    if (raw.rows !== undefined) result.rows = raw.rows;
    if (typeof raw.rowCount === 'number') result.rowCount = raw.rowCount;
    if (raw.fields !== undefined && raw.fields.length > 0) {
      result.metaData = await this.describeColumns(client, raw.fields);
    }
    return result;
  }

  /**
   * Normalize `result.fields` onto the `ColumnMetaData` contract. pg
   * reports only name + OIDs on the wire, so nullable/type name/typmod
   * come from one `pg_attribute`+`pg_type` probe per source relation,
   * cached for the adapter's lifetime (new relations get new OIDs, so a
   * recreated table never reads stale entries). Expression columns keep
   * the static OID map and report no nullability.
   */
  private async describeColumns(
    client: PgDriverClient,
    fields: readonly PgField[],
  ): Promise<ColumnMetaData[]> {
    const missing = new Map<number, Set<number>>();
    for (const field of fields) {
      if (field.tableID <= 0 || field.columnID <= 0) continue;
      if (this.catalog.has(catalogKey(field.tableID, field.columnID))) continue;
      let attnums = missing.get(field.tableID);
      if (attnums === undefined) {
        attnums = new Set<number>();
        missing.set(field.tableID, attnums);
      }
      attnums.add(field.columnID);
    }
    for (const [relid, attnums] of missing) {
      const probe = {
        text:
          'SELECT a.attnum, a.attnotnull, t.typname, a.atttypmod ' +
          'FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid ' +
          'WHERE a.attrelid = $1 AND a.attnum = ANY($2::int[])',
        values: [relid, [...attnums]] as unknown[],
      };
      const raw = await Promise.resolve(client.query(probe));
      for (const row of raw.rows ?? []) {
        const entry = row as { attnum: number; attnotnull: boolean; typname: string; atttypmod: number };
        this.catalog.set(catalogKey(relid, entry.attnum), {
          notNull: entry.attnotnull,
          typName: entry.typname,
          typMod: entry.atttypmod,
        });
      }
    }
    return fields.map((field) =>
      describeColumn(field, this.catalog.get(catalogKey(field.tableID, field.columnID))),
    );
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Run a raw vendor query (transaction control, catalog probes, batch rows). */
function runRaw(client: PgDriverClient, config: PgQueryConfig): Promise<PgDriverResult> {
  return Promise.resolve(client.query(config));
}

function catalogKey(relid: number, attnum: number): string {
  return `${relid}:${attnum}`;
}

// ---------------------------------------------------------------------------
// multi-row VALUES mechanism (roadmap P6, matrix `multi-row-values`)
// ---------------------------------------------------------------------------

/**
 * Hard protocol fact (roadmap section 5, confirmed by the advisory): the
 * Bind message parameter count is int16 in the PostgreSQL FE/BE protocol,
 * so one statement carries at most 65535 parameters - the bound the pg
 * batch mechanism shrinks its chunks to.
 */
export const PG_MAX_BIND_PARAMS = 65535;

/**
 * Rows per multi-row VALUES call: `min(chunkSize, floor(65535 /
 * paramsPerRow))` - the caller's chunkSize may only shrink, never widen,
 * past the int16 protocol bound. Exported for the offline unit pins.
 */
export function pgBatchChunkRows(paramsPerRow: number, chunkSize: number | undefined): number {
  const byProtocol = paramsPerRow <= 0 ? Infinity : Math.floor(PG_MAX_BIND_PARAMS / paramsPerRow);
  return Math.min(byProtocol, chunkSize ?? Infinity);
}

/** Tuple geometry of a rewritable INSERT (offsets into the translated text). */
interface MultiRowValuesLayout {
  /** Offset of the `(` that opens the sole top-level VALUES tuple. */
  tupleStart: number;
  /** Offset one past the `)` that closes it. */
  tupleEnd: number;
  /** Placeholder tokens inside the tuple, in text order. */
  placeholders: readonly SqlToken[];
}

function isWordChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_$]/.test(c);
}

function skipWs(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i] as string)) i += 1;
  return i;
}

/** True when `word` occurs at `pos` of `text` as a whole word (case-insensitive). */
function matchesWord(text: string, pos: number, word: string): boolean {
  if (pos + word.length > text.length) return false;
  if (isWordChar(text[pos - 1])) return false;
  const end = pos + word.length;
  if (isWordChar(text[end])) return false;
  return text.slice(pos, end).toUpperCase() === word;
}

/**
 * Detect the one statement shape the multi-row mechanism can replicate:
 * `INSERT ... VALUES (tuple) [RETURNING ...]` with exactly one top-level
 * VALUES clause, one tuple and no placeholder outside that tuple.
 * Everything else (UPDATE, DELETE, INSERT..SELECT, multi-tuple VALUES,
 * ON CONFLICT, DEFAULT VALUES, a RETURNING body carrying a placeholder)
 * is `undefined` and takes the prepared-loop path. The structure scan runs
 * over a copy where literals, comments and quoted identifiers are
 * neutralized to spaces (same length, so offsets survive); the tuple's
 * interior is only ever edited at placeholder token positions, so string
 * contents are never rewritten (roadmap 4: no silent SQL rewriting
 * beyond the pinned pg translation and this mechanism).
 */
function findMultiRowValuesLayout(sql: string): MultiRowValuesLayout | undefined {
  const masked = Array.from(sql);
  const placeholders: SqlToken[] = [];
  for (const token of scanSql(sql)) {
    if (token.kind === 'placeholder') {
      placeholders.push(token);
      continue;
    }
    for (let i = token.start; i < token.end; i += 1) masked[i] = ' ';
  }
  const text = masked.join('');

  const insertAt = skipWs(text, 0);
  if (!matchesWord(text, insertAt, 'INSERT')) return undefined;

  // first top-level VALUES keyword (paren depth 0; parenthesized
  // sub-selects may contain their own VALUES, those are not ours)
  let i = insertAt + 'INSERT'.length;
  let depth = 0;
  let valuesEnd = -1;
  for (; i < text.length; i += 1) {
    const c = text[i] as string;
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (depth === 0 && (c === 'V' || c === 'v') && matchesWord(text, i, 'VALUES')) {
      valuesEnd = i + 'VALUES'.length;
      break;
    }
  }
  if (valuesEnd < 0) return undefined;

  const open = skipWs(text, valuesEnd);
  if (text[open] !== '(') return undefined; // `DEFAULT VALUES` etc.
  depth = 0;
  let close = open;
  for (; close < text.length; close += 1) {
    const c = text[close] as string;
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (close >= text.length) return undefined; // unbalanced: not our business
  const tupleEnd = close + 1;
  const tail = text.slice(tupleEnd);
  const tailTrimmed = tail.replace(/^\s+/, '');
  if (tailTrimmed !== '' && !matchesWord(tailTrimmed, 0, 'RETURNING')) return undefined;

  // Review N2 (dbconn-p6-2026-12-27): a placeholder OUTSIDE the tuple
  // (typical: a RETURNING body like `b * $2`) cannot survive tuple
  // replication - the renumbering only reaches into the tuple, so every
  // emitted row would read the same statement-wide slot (row 0's value)
  // while the later rows' values sit unreferenced in the array. Such a
  // statement is not expressible as multi-row VALUES: report no layout
  // and let the prepared loop bind each row's own values.
  const tuplePlaceholders = placeholders.filter(
    (token) => token.start >= open && token.end <= tupleEnd,
  );
  if (tuplePlaceholders.length !== placeholders.length) return undefined;
  return { tupleStart: open, tupleEnd, placeholders: tuplePlaceholders };
}

/**
 * Replicate the VALUES tuple `rowCount` times, renumbering each row's
 * placeholders to `$${row * paramCount + n}` (row-major parameter order,
 * matching the concatenated values array). Text outside placeholder
 * tokens is copied byte-exact.
 */
function buildMultiRowStatement(
  translation: PgTranslation,
  layout: MultiRowValuesLayout,
  rowCount: number,
): { sql: string; paramCount: number } {
  const sql = translation.sql;
  const stride = translation.paramCount;
  const parts: string[] = [sql.slice(0, layout.tupleStart)];
  for (let row = 0; row < rowCount; row += 1) {
    if (row > 0) parts.push(', ');
    parts.push('(');
    let last = layout.tupleStart + 1;
    for (const token of layout.placeholders) {
      parts.push(sql.slice(last, token.start), `$${row * stride + (token.index as number)}`);
      last = token.end;
    }
    parts.push(sql.slice(last, layout.tupleEnd - 1), ')');
  }
  parts.push(sql.slice(layout.tupleEnd));
  return { sql: parts.join(''), paramCount: stride * rowCount };
}

/** OUT/INOUT emulation for pg (CALL result rows, roadmap 3.4) is P9 scope. */
function assertInBindsOnly(binds: readonly NormalizedBind[]): void {
  const out = binds.find((bind) => bind.dir !== 'in');
  if (out !== undefined) {
    const label = out.name ?? `$${(out.index ?? 0) + 1}`;
    throw new ConnectorContractError(
      'unsupported-out-param',
      'pg: OUT/INOUT binds are emulated via CALL result rows (roadmap 3.4) and land with P9; ' +
        `the P4 adapter executes IN binds only (offending bind: ${label})`,
    );
  }
}

/** Precision/scale from the numeric typmod (pg encoding: ((p << 16) | s) + 4). */
function numericPrecisionScale(typMod: number): { precision?: number; scale?: number } {
  if (typMod < 4) return {};
  const modifier = typMod - 4;
  return { precision: (modifier >> 16) & 0xffff, scale: modifier & 0xffff };
}

export function describeColumn(
  field: PgField,
  entry: ColumnCatalogEntry | undefined,
): ColumnMetaData {
  const dbTypeName = entry?.typName ?? PG_TYPE_NAMES[field.dataTypeID] ?? 'UNKNOWN';
  const column: ColumnMetaData = {
    name: field.name,
    dbTypeName,
    category: normalizeColumnCategory('pg', dbTypeName),
    vendorType: field,
    vendorValue: field.dataTypeID,
  };
  if (entry !== undefined) column.nullable = !entry.notNull;
  const typMod = entry?.typMod ?? field.dataTypeModifier ?? -1;
  if (field.dataTypeID === OID_NUMERIC) {
    const { precision, scale } = numericPrecisionScale(typMod);
    if (precision !== undefined) column.precision = precision;
    if (scale !== undefined) column.scale = scale;
  } else if (field.dataTypeID === OID_VARCHAR || field.dataTypeID === OID_BPCHAR) {
    if (typMod > 4) column.precision = typMod - 4;
  }
  return column;
}


