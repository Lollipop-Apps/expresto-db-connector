/**
 * MariaDB adapter unit suites (roadmap P3, criteria 1/2/4/5/6): option
 * validation, lazy pool attributes, the execute()-only bind routing with
 * native named passthrough and the positional :__dbconn_p rewrite, the
 * error family, metadata normalization and the OUT refusal - all against
 * an injected mariadb driver double. No network, CI-safe.
 */
import { describe, expect, it } from 'vitest';
import {
  createMariaDbAdapter,
  mariadbColumnTypeName,
  mariadbSslOptions,
  normalizeMariaDbMetaData,
  rewritePositionalPlaceholders,
} from '../../src/adapters/mariadb';
import type {
  MariaDbAdapter,
  MariaDbBatchCommand,
  MariaDbColumn,
  MariaDbCommand,
  MariaDbDriverClient,
  MariaDbDriverConnection,
  MariaDbDriverPool,
  MariaDbDriverResult,
  MariaDbAdapterOptions,
} from '../../src/adapters/mariadb';
import {
  mapMariaDbError,
  mariadbErrorCode,
  MARIADB_TO_CONTRACT_CODES,
} from '../../src/adapters/mariadb-errors';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { createConnection } from '../../src/connection';
import { ConnectorContractError, ConnectorError, isConnectorError, VENDOR_ERROR_CODE } from '../../src/errors';
import type { AdapterExecuteRequest, NormalizedBind, TransactionIsolationLevel } from '../../src/types';

// ---------------------------------------------------------------------------
// mariadb driver double
// ---------------------------------------------------------------------------

function sqlError(errno: number, sqlState: string, code: string, message: string): Error {
  const error = new Error(`(conn:1, no: ${errno}, SQLState: ${sqlState}) ${message}`) as Error & {
    errno: number;
    sqlState: string;
    code: string;
  };
  error.errno = errno;
  error.sqlState = sqlState;
  error.code = code;
  return error;
}

/**
 * Column-override shape for the helper below. Explicit fields, not
 * `Partial<MariaDbColumn>`: the vendor interface declares `name()` as a
 * METHOD and carries an index signature, so Partial/Omit intersections
 * collapse both (`name` becomes `(() => string) & string`, fields become
 * `unknown` - TS 6 rejects the literal call sites).
 */
interface ColumnOverrides {
  name: string;
  columnType?: number;
  columnLength?: number;
  flags?: number;
  scale?: number;
  type?: string;
  dataTypeName?: string;
  collation?: { name?: string; isBinary?: boolean; [extra: string]: unknown };
}

function column(overrides: ColumnOverrides): MariaDbColumn {
  const name = overrides.name;
  return {
    name: () => name,
    columnType: overrides.columnType ?? 3,
    columnLength: overrides.columnLength ?? 11,
    flags: overrides.flags ?? 0,
    scale: overrides.scale ?? 0,
    type: overrides.type,
    dataTypeName: overrides.dataTypeName,
    collation: overrides.collation,
  };
}

function rowsResult(rows: unknown[], meta?: MariaDbColumn[]): unknown[] {
  const result = [...rows];
  if (meta !== undefined) Object.defineProperty(result, 'meta', { value: meta, enumerable: false });
  return result;
}

function okPacket(affectedRows: number): { affectedRows: number } {
  return { affectedRows };
}

class FakeConnection implements MariaDbDriverConnection {
  readonly commands: MariaDbCommand[] = [];
  readonly batchCommands: MariaDbBatchCommand[] = [];
  // Ordered action log (execute:/beginTransaction/commit/rollback): the P5
  // dialect pins need the one-shot SET's position RELATIVE to
  // beginTransaction(), which per-method counters alone cannot show.
  readonly actions: string[] = [];
  result: unknown = rowsResult([]);
  batchResult: unknown = [okPacket(1)];
  failWith: unknown;
  failBatchWith: unknown;
  begins = 0;
  commits = 0;
  rollbacks = 0;
  releases = 0;
  pool: FakePool | undefined;

  async execute(command: MariaDbCommand): Promise<MariaDbDriverResult> {
    this.commands.push(command);
    this.actions.push(`execute:${command.sql}`);
    if (this.failWith !== undefined) throw this.failWith;
    return this.result as MariaDbDriverResult;
  }

  async batch(command: MariaDbBatchCommand): Promise<MariaDbDriverResult | readonly MariaDbDriverResult[]> {
    this.batchCommands.push(command);
    if (this.failBatchWith !== undefined) throw this.failBatchWith;
    return this.batchResult as MariaDbDriverResult | readonly MariaDbDriverResult[];
  }

  async beginTransaction(): Promise<void> {
    this.begins += 1;
    this.actions.push('beginTransaction');
  }

  async commit(): Promise<void> {
    this.commits += 1;
    this.actions.push('commit');
  }

  async rollback(): Promise<void> {
    this.rollbacks += 1;
    this.actions.push('rollback');
  }

  release(): void {
    this.releases += 1;
    this.pool?.released(this);
  }
}

class FakePool implements MariaDbDriverPool {
  readonly connections: FakeConnection[] = [];
  private inUse = 0;
  ended = 0;
  result: unknown = rowsResult([]);
  batchResult: unknown = [okPacket(1)];
  failWith: unknown;
  failBatchWith: unknown;

  async getConnection(): Promise<FakeConnection> {
    const conn = new FakeConnection();
    conn.pool = this;
    conn.result = this.result;
    conn.batchResult = this.batchResult;
    conn.failWith = this.failWith;
    conn.failBatchWith = this.failBatchWith;
    this.connections.push(conn);
    this.inUse += 1;
    return conn;
  }

  released(conn: FakeConnection): void {
    if (conn.releases === 1) this.inUse -= 1;
  }

  activeConnections(): number {
    return this.inUse;
  }

  idleConnections(): number {
    return 0;
  }

  totalConnections(): number {
    return this.connections.length;
  }

  async end(): Promise<void> {
    this.ended += 1;
  }
}

class FakeClient implements MariaDbDriverClient {
  readonly attrs: Record<string, unknown>[] = [];
  readonly pools: FakePool[] = [];
  poolResult: unknown = rowsResult([]);
  poolBatchResult: unknown = [okPacket(1)];
  failWith: unknown;
  failBatchWith: unknown;

  createPool(options: Record<string, unknown>): PromiseLike<MariaDbDriverPool> {
    this.attrs.push(options);
    const pool = new FakePool();
    pool.result = this.poolResult;
    pool.batchResult = this.poolBatchResult;
    pool.failWith = this.failWith;
    pool.failBatchWith = this.failBatchWith;
    this.pools.push(pool);
    return Promise.resolve(pool);
  }
}

function baseOptions(overrides: Partial<MariaDbAdapterOptions> = {}): MariaDbAdapterOptions {
  return {
    host: 'db.internal',
    database: 'app',
    user: 'appuser',
    password: 'secret',
    ...overrides,
  };
}

function inBind(name: string, val: unknown): NormalizedBind {
  return { name, dir: 'in', val, typeDerived: false };
}

function posBind(index: number, val: unknown): NormalizedBind {
  return { index, dir: 'in', val, typeDerived: false };
}

function request(partial: Partial<AdapterExecuteRequest> & { sql: string }): AdapterExecuteRequest {
  return { bindMode: 'named', binds: [], autoCommit: true, ...partial };
}

function firstConn(client: FakeClient): FakeConnection {
  return (client.pools[0] as FakePool).connections[0] as FakeConnection;
}

function lastPool(client: FakeClient): FakePool {
  return client.pools[client.pools.length - 1] as FakePool;
}

// ---------------------------------------------------------------------------
// option validation (no pool, no network)
// ---------------------------------------------------------------------------

describe('option validation', () => {
  it('rejects missing host/database/user, a bad port and bad pool sizes', () => {
    expect(() => createMariaDbAdapter({ ...baseOptions(), host: '' })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), database: '' })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), user: '' })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), password: 7 as unknown as string })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), port: 0 })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), port: 70000 })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), pool: { min: 4, max: 2 } })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), pool: { max: 1.5 } })).toThrow(TypeError);
    expect(() => createMariaDbAdapter({ ...baseOptions(), pool: { queueTimeoutMs: 0 } })).toThrow(TypeError);
  });

  it('rejects an unknown tls.mode synchronously', () => {
    expect(() =>
      createMariaDbAdapter(baseOptions({ tls: { mode: 'encrypt-maybe' as never } })),
    ).toThrow(TypeError);
  });

  it('creates lazily: no pool until the first execution', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    expect(client.attrs).toHaveLength(0);
    await adapter.execute(request({ sql: 'SELECT 1' }));
    expect(client.attrs).toHaveLength(1);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// criterion 1: capabilities exclusively from the pinned matrix
// ---------------------------------------------------------------------------

describe('capabilities from the pinned matrix (criterion 1)', () => {
  it('reports the matrix entry by reference, adapter and core alike', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    expect(adapter.driver).toBe('mariadb');
    expect(adapter.capabilities).toBe(CAPABILITY_MATRIX.mariadb);
    const conn = createConnection(adapter);
    expect(conn.capabilities).toBe(CAPABILITY_MATRIX.mariadb);
    expect(conn.capabilities.outBinds).toBe(true);
    expect(conn.capabilities.outBindsEmulated).toBe(true);
    expect(conn.capabilities.batchMechanism).toBe('native-batch');
    expect(conn.capabilities.namedBinds).toBe(true);
    expect(conn.capabilities.connectionTagging).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// pool attributes (roadmap 4: vendor pool, mapping, escape hatch)
// ---------------------------------------------------------------------------

describe('pool attributes (roadmap 4 mapping)', () => {
  it('maps target, pool options and re-asserts namedPlaceholders last', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(
      baseOptions({
        port: 3307,
        pool: { min: 2, max: 8, queueTimeoutMs: 1500 },
        vendorOptions: { connectTimeout: 5000, namedPlaceholders: false },
      }),
      { client },
    );
    await adapter.execute(request({ sql: 'SELECT 1' }));
    const attrs = client.attrs[0] as Record<string, unknown>;
    expect(attrs.host).toBe('db.internal');
    expect(attrs.port).toBe(3307);
    expect(attrs.database).toBe('app');
    expect(attrs.user).toBe('appuser');
    expect(attrs.minimumIdle).toBe(2);
    expect(attrs.connectionLimit).toBe(8);
    expect(attrs.acquireTimeout).toBe(1500);
    expect(attrs.connectTimeout).toBe(5000); // vendorOptions pass through
    expect(attrs.namedPlaceholders).toBe(true); // ... except the bind contract
    await adapter.close();
  });

  it('defaults port 3306, minimumIdle 1, connectionLimit 4 and no ssl key', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1' }));
    const attrs = client.attrs[0] as Record<string, unknown>;
    expect(attrs.port).toBe(3306);
    expect(attrs.minimumIdle).toBe(1);
    expect(attrs.connectionLimit).toBe(4);
    expect(attrs.ssl).toBeUndefined();
    expect(attrs.acquireTimeout).toBeUndefined();
    await adapter.close();
  });

  it('maps the unified TLS config onto the vendor ssl attribute', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(
      baseOptions({ tls: { mode: 'require' } }),
      { client },
    );
    await adapter.execute(request({ sql: 'SELECT 1' }));
    const ssl = (client.attrs[0] as { ssl: Record<string, unknown> }).ssl;
    expect(ssl.rejectUnauthorized).toBe(false);
    await adapter.close();
  });

  it('connectionsInUse follows the pool', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    expect(adapter.connectionsInUse()).toBeUndefined();
    await adapter.execute(request({ sql: 'SELECT 1' }));
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.execute(request({ sql: 'SELECT 2', autoCommit: false }));
    expect(adapter.connectionsInUse()).toBe(1);
    await adapter.commit();
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// criterion 2: namedPlaceholders routing (execute() only) + core strictness
// ---------------------------------------------------------------------------

describe('bind routing (criterion 2: mandatory execute(), native named)', () => {
  it('passes named binds through untouched over execute()', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(
      request({ sql: 'SELECT * FROM t WHERE a = :a AND b = :b', binds: [inBind('a', 1), inBind('b', 'x')] }),
    );
    const command = firstConn(client).commands[0] as MariaDbCommand;
    expect(command.sql).toBe('SELECT * FROM t WHERE a = :a AND b = :b'); // untouched
    expect(command.values).toEqual({ a: 1, b: 'x' });
    await adapter.close();
  });

  it('rewrites positional ? / :n / $n to :__dbconn_p slots', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(
      request({
        sql: 'INSERT INTO t (a, b, c) VALUES (?, :2, $1)',
        bindMode: 'positional',
        binds: [posBind(0, 'first'), posBind(1, 'second')],
      }),
    );
    const command = firstConn(client).commands[0] as MariaDbCommand;
    expect(command.sql).toBe('INSERT INTO t (a, b, c) VALUES (:__dbconn_p0, :__dbconn_p1, :__dbconn_p0)');
    expect(command.values).toEqual({ __dbconn_p0: 'first', __dbconn_p1: 'second' });
    await adapter.close();
  });

  it('sends unbound statements through execute() without values', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'CREATE TABLE t (a INT)' }));
    const command = firstConn(client).commands[0] as MariaDbCommand;
    expect(command.sql).toBe('CREATE TABLE t (a INT)');
    expect('values' in command).toBe(false);
    await adapter.close();
  });

  it('vendorOptions reach the vendor call but never override sql/values', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(
      request({
        sql: 'SELECT :a',
        binds: [inBind('a', 1)],
        vendorOptions: { rowsAsArray: true, sql: 'DROP TABLE users' },
      }),
    );
    const command = firstConn(client).commands[0] as MariaDbCommand;
    expect(command.rowsAsArray).toBe(true);
    expect(command.sql).toBe('SELECT :a'); // contract key wins
    await adapter.close();
  });

  it('core strictness rejects mixed and unknown binds before any roundtrip', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await expect(conn.execute('SELECT :a FROM t WHERE b = ?', [{ a: 1, 0: 2 } as never])).rejects.toThrow(
      ConnectorContractError,
    );
    await expect(conn.execute('SELECT :a FROM t', [{ b: 1 } as never])).rejects.toThrow(ConnectorContractError);
    try {
      await conn.execute('SELECT :a FROM t', { b: 1 } as never);
      expect.unreachable();
    } catch (error) {
      expect((error as ConnectorContractError).code).toBe('unknown-placeholder');
    }
    expect(client.attrs).toHaveLength(0); // nothing even reached the pool
    await conn.close();
  });
});

describe('rewritePositionalPlaceholders', () => {
  it('numbers unnamed placeholders in appearance order', () => {
    expect(rewritePositionalPlaceholders('INSERT INTO t VALUES (?, ?, ?)')).toBe(
      'INSERT INTO t VALUES (:__dbconn_p0, :__dbconn_p1, :__dbconn_p2)',
    );
  });

  it('maps numeric and dollar placeholders to index-1 slots, repeats included', () => {
    expect(rewritePositionalPlaceholders('SELECT :2, $2, :1 FROM DUAL')).toBe(
      'SELECT :__dbconn_p1, :__dbconn_p1, :__dbconn_p0 FROM DUAL',
    );
  });

  it('never touches strings, comments or quoted identifiers', () => {
    const sql = `SELECT 'a ? b :c' AS lit, "col?x" FROM t -- ? :d\nWHERE x = ? /* :e ? */`;
    expect(rewritePositionalPlaceholders(sql)).toBe(
      `SELECT 'a ? b :c' AS lit, "col?x" FROM t -- ? :d\nWHERE x = :__dbconn_p0 /* :e ? */`,
    );
  });

  it('returns statements without positional placeholders unchanged', () => {
    expect(rewritePositionalPlaceholders('SELECT :a FROM t')).toBe('SELECT :a FROM t');
    expect(rewritePositionalPlaceholders('SELECT 1')).toBe('SELECT 1');
  });
});

// ---------------------------------------------------------------------------
// criterion 5: result and metadata normalization
// ---------------------------------------------------------------------------

describe('result normalization', () => {
  it('rows result -> rows/rowCount/metaData', async () => {
    const client = new FakeClient();
    const meta = [column({ name: 'id', columnType: 8, flags: 1 | 2, scale: 0 })];
    client.poolResult = rowsResult([{ id: 1n }], meta);
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const result = await adapter.execute(request({ sql: 'SELECT id FROM t' }));
    expect(result.rows).toEqual([{ id: 1n }]);
    expect(result.rowCount).toBe(1);
    expect(result.metaData).toHaveLength(1);
    expect(result.metaData?.[0]?.dbTypeName).toBe('bigint');
    await adapter.close();
  });

  it('OkPacket -> rowCount from affectedRows, no rows', async () => {
    const client = new FakeClient();
    client.poolResult = okPacket(3);
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const result = await adapter.execute(request({ sql: 'UPDATE t SET a = :a', binds: [inBind('a', 1)] }));
    expect(result.rowCount).toBe(3);
    expect(result.rows).toBeUndefined();
    await adapter.close();
  });
});

describe('metadata normalization (criterion 5)', () => {
  it('normalizes name, type name, nullable and scale field-wise', () => {
    const columns = [
      column({ name: 'i', columnType: 3, columnLength: 11, flags: 1, scale: 0, type: 'INT' }),
      column({ name: 'amount', columnType: 246, columnLength: 12, flags: 0, scale: 2, type: 'NEWDECIMAL' }),
      column({ name: 'label', columnType: 253, columnLength: 200, flags: 0, scale: 0, type: 'VAR_STRING' }),
      column({ name: 'ts', columnType: 12, columnLength: 19, flags: 128, scale: 0, type: 'DATETIME' }),
      column({ name: 'txt', columnType: 252, columnLength: 65535, flags: 16, scale: 0, type: 'BLOB', collation: { name: 'UTF8MB4_GENERAL_CI' } }),
    ];
    const [i, amount, label, ts, txt] = normalizeMariaDbMetaData(columns);
    expect(i).toMatchObject({ name: 'i', dbTypeName: 'int', nullable: false, scale: 0 });
    expect(amount).toMatchObject({ name: 'amount', dbTypeName: 'decimal', nullable: true, scale: 2 });
    expect(label).toMatchObject({ name: 'label', dbTypeName: 'varchar', nullable: true });
    expect(ts).toMatchObject({ name: 'ts', dbTypeName: 'datetime', nullable: true });
    expect(txt).toMatchObject({ name: 'txt', dbTypeName: 'text', nullable: true });
    // unfiltered vendor descriptor survives
    expect(i?.vendorType).toBe(columns[0]);
    // precision is NOT guessed from the display width
    expect(i?.precision).toBeUndefined();
    expect(amount?.precision).toBeUndefined();
    // P7: normalized category from the mapping table, vendorValue = wire byte
    expect(i?.category).toBe('integer');
    expect(amount?.category).toBe('numeric');
    expect(label?.category).toBe('text');
    expect(ts?.category).toBe('timestamp');
    expect(txt?.category).toBe('text');
    expect(i?.vendorValue).toBe(3); // the raw columnType, not a mapping
  });

  it('BigInt policy (offline half): BIGINT values pass through as driver BigInts', async () => {
    // The connector never rewrites values (docs/contract.md BigInt policy);
    // the mariadb driver's native BIGINT shape is BigInt, and it survives.
    const client = new FakeClient();
    const meta = [column({ name: 'big', columnType: 8, flags: 1, scale: 0 })];
    client.poolResult = rowsResult([{ big: 9223372036854775807n }], meta);
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const result = await adapter.execute(request({ sql: 'SELECT 9223372036854775807 AS big' }));
    expect(result.rows).toEqual([{ big: 9223372036854775807n }]);
    expect(typeof (result.rows?.[0] as { big: unknown }).big).toBe('bigint');
    expect(result.metaData?.[0]).toMatchObject({ category: 'integer', vendorValue: 8 });
    await adapter.close();
  });

  it('splits the text/blob family on the binary collation', () => {
    expect(
      mariadbColumnTypeName(column({ name: 'b', columnType: 252, collation: { name: 'BINARY' } })),
    ).toBe('blob');
    expect(
      mariadbColumnTypeName(column({ name: 't', columnType: 252, collation: { name: 'UTF8MB4_BIN' } })),
    ).toBe('text');
    expect(mariadbColumnTypeName(column({ name: 'x', columnType: 251 }))).toBe('longtext');
    expect(mariadbColumnTypeName(column({ name: 'x', columnType: 251, collation: { isBinary: true } }))).toBe(
      'longblob',
    );
  });

  it('prefers extended-metadata dataTypeName and falls back to UNKNOWN', () => {
    expect(mariadbColumnTypeName(column({ name: 'a', columnType: 253, dataTypeName: 'varchar' }))).toBe('varchar');
    expect(mariadbColumnTypeName(column({ name: 'a', columnType: 9999 }))).toBe('UNKNOWN');
  });
});

// ---------------------------------------------------------------------------
// criterion 4: error family
// ---------------------------------------------------------------------------

describe('error family (criterion 4)', () => {
  const families: readonly [number, string, string][] = [
    [1062, '23000', 'ER_DUP_ENTRY'],
    [4025, '23000', 'ER_CONSTRAINT_FAILED'],
    [1452, '23000', 'ER_NO_REFERENCED_ROW_2'],
    [1451, '23000', 'ER_ROW_IS_REFERENCED_2'],
    [1064, '42000', 'ER_PARSE_ERROR'],
    [1146, '42S02', 'ER_NO_SUCH_TABLE'],
    [1051, '42S02', 'ER_BAD_TABLE_ERROR'],
  ];

  it.each(families)('maps errno %i to vendor-error with vendorCode and sqlState preserved', async (errno, state, code) => {
    const client = new FakeClient();
    client.failWith = sqlError(errno, state, code, 'vendor message');
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    try {
      await adapter.execute(request({ sql: 'SELECT 1' }));
      expect.unreachable();
    } catch (error) {
      expect(isConnectorError(error)).toBe(true);
      const mapped = error as ConnectorError;
      expect(mapped.code).toBe(VENDOR_ERROR_CODE);
      expect(mapped.vendorCode).toBe(String(errno));
      expect(mapped.sqlState).toBe(state);
      expect(mapped.cause).toBe(client.failWith);
    }
    await adapter.close();
  });

  it('maps the driver-side unset-parameter error to unknown-placeholder', () => {
    const err = mapMariaDbError(sqlError(45017, 'HY000', 'ER_PARAMETER_UNDEFINED', "Parameter named 'x' is not set"));
    expect(err).toBeInstanceOf(ConnectorContractError);
    expect((err as ConnectorContractError).code).toBe('unknown-placeholder');
    expect(err.vendorCode).toBe('45017');
  });

  it('reads the numeric code from errno first, then message fallback', () => {
    expect(mariadbErrorCode(sqlError(1062, '23000', 'ER_DUP_ENTRY', 'x'))).toBe('1062');
    expect(mariadbErrorCode(new Error('(conn:13, no: 1062, SQLState: 23000) dup'))).toBe('1062');
    expect(mariadbErrorCode('plain string')).toBeUndefined();
    expect(mariadbErrorCode(undefined)).toBeUndefined();
  });

  it('passes already-wrapped errors through and wraps non-errors', () => {
    const original = new ConnectorError(VENDOR_ERROR_CODE, 'already mapped');
    expect(mapMariaDbError(original)).toBe(original);
    const wrapped = mapMariaDbError('boom');
    expect(isConnectorError(wrapped)).toBe(true);
    expect(wrapped.code).toBe(VENDOR_ERROR_CODE);
  });

  it('keeps the mapping table honest', () => {
    expect(MARIADB_TO_CONTRACT_CODES['45017']).toBe('unknown-placeholder');
  });

  it('releases the session when the vendor fails (no pool leak)', async () => {
    const client = new FakeClient();
    client.failWith = sqlError(1146, '42S02', 'ER_NO_SUCH_TABLE', 'nope');
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await expect(adapter.execute(request({ sql: 'SELECT * FROM nope' }))).rejects.toBeInstanceOf(ConnectorError);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// OUT binds: honest refusal until P9 (roadmap 3.4/9, risk 3)
// ---------------------------------------------------------------------------

describe('OUT bind refusal (P9 pointer, roadmap risk 3)', () => {
  it('refuses out/inout binds with unsupported-out-param', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await expect(
      adapter.execute(
        request({ sql: 'CALL p(:a, :o)', binds: [inBind('a', 1), { name: 'o', dir: 'out', val: null, typeDerived: false }] }),
      ),
    ).rejects.toMatchObject({ code: 'unsupported-out-param' });
    await expect(
      createConnection(adapter).executeMany('CALL p(?, ?)', [[{ val: 1 }, { val: null, dir: 'out' }]]),
    ).rejects.toMatchObject({ code: 'unsupported-out-param' });
    expect(client.attrs).toHaveLength(0);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// transactions (autoCommit:false held session)
// ---------------------------------------------------------------------------

describe('transactions', () => {
  it('holds one session across autoCommit:false executions until commit', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'INSERT INTO t VALUES (:a)', binds: [inBind('a', 1)], autoCommit: false }));
    await adapter.execute(request({ sql: 'INSERT INTO t VALUES (:a)', binds: [inBind('a', 2)], autoCommit: false }));
    const pool = client.pools[0] as FakePool;
    expect(pool.connections).toHaveLength(1);
    const held = pool.connections[0] as FakeConnection;
    expect(held.begins).toBe(1);
    expect(held.commands).toHaveLength(2);
    expect(held.releases).toBe(0);
    await adapter.commit();
    expect(held.commits).toBe(1);
    expect(held.releases).toBe(1);
    await adapter.close();
  });

  it('rolls back the held transaction on close (JDBC parity)', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'DELETE FROM t', autoCommit: false }));
    const held = (client.pools[0] as FakePool).connections[0] as FakeConnection;
    await adapter.close();
    expect(held.rollbacks).toBe(1);
    expect(held.releases).toBe(1);
    expect((client.pools[0] as FakePool).ended).toBe(1);
  });

  it('commit/rollback without a held transaction are no-ops', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await adapter.commit();
    await adapter.rollback();
    expect(client.attrs).toHaveLength(0);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// P5 dialect pins (roadmap P5, docs/transactions.md)
//
// MariaDB dialect facts (live 12.3): isolation is a ONE-SHOT
// `SET TRANSACTION ISOLATION LEVEL ...` that must arrive BEFORE
// beginTransaction() (inside an open transaction the server answers 1568),
// and savepoints are native statements on the mandatory prepared route.
// The unified runner suite is dialect-neutral, so these fake-driver pins
// are the only offline guard on these templates (review N1, t_ad4c61a6).
// ---------------------------------------------------------------------------

describe('mariadb adapter: P5 dialect pins (one-shot isolation, prepared-route savepoints)', () => {
  function primitives(adapter: MariaDbAdapter) {
    const tx = adapter.transactions;
    if (tx === undefined) throw new Error('mariadb adapter must provide transaction primitives (P5)');
    return tx;
  }

  it('isolation arrives as ONE-SHOT SET TRANSACTION on the prepared route BEFORE beginTransaction', async () => {
    const expected: ReadonlyArray<[TransactionIsolationLevel, string]> = [
      ['read-uncommitted', 'SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED'],
      ['read-committed', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'],
      ['repeatable-read', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'],
      ['serializable', 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE'],
    ];
    for (const [level, sql] of expected) {
      const client = new FakeClient();
      const adapter = createMariaDbAdapter(baseOptions(), { client });
      await primitives(adapter).begin(level);
      const held = firstConn(client);
      expect(held.actions).toEqual([`execute:${sql}`, 'beginTransaction']);
      expect(held.commands.map((command) => command.sql)).toEqual([sql]);
      await adapter.close();
    }
  });

  it('begin without a level sends no SET, only the vendor beginTransaction', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    await primitives(adapter).begin();
    expect(firstConn(client).actions).toEqual(['beginTransaction']);
    await adapter.close();
  });

  it('savepoint triple rides the mandatory prepared route in dialect order', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const tx = primitives(adapter);
    await tx.begin();
    const held = firstConn(client);
    await tx.savepoint('x');
    await tx.rollbackToSavepoint('x');
    await tx.releaseSavepoint('x');
    expect(held.commands.map((command) => command.sql)).toEqual([
      'SAVEPOINT x',
      'ROLLBACK TO SAVEPOINT x',
      'RELEASE SAVEPOINT x',
    ]);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// native batch (capabilities.batchMechanism: native-batch)
// ---------------------------------------------------------------------------

describe('executeMany unified via the core on vendor batch() (roadmap P6)', () => {
  it('empty rows -> rowCount 0 without a roundtrip', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a)', []);
    expect(result.rowCount).toBe(0);
    expect(client.attrs).toHaveLength(0);
    await adapter.close();
  });

  it('named rows: one batch call, rowCount summed, dmlRowCounts per row', async () => {
    const client = new FakeClient();
    client.poolBatchResult = [okPacket(1), okPacket(1), okPacket(1)];
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }, { a: 2 }, { a: 3 }]);
    expect(result.rowCount).toBe(3);
    expect(result.dmlRowCounts).toEqual([1, 1, 1]);
    const pool = lastPool(client);
    const command = pool.connections[0]?.batchCommands[0] as MariaDbBatchCommand;
    expect(command.sql).toBe('INSERT INTO t VALUES (:a)');
    expect(command.values).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    await adapter.close();
  });

  it('positional rows: the rewrite happens once for the statement', async () => {
    const client = new FakeClient();
    client.poolBatchResult = [okPacket(1), okPacket(1)];
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (?, ?)', [[1, 'a'], [2, 'b']]);
    const command = lastPool(client).connections[0]?.batchCommands[0] as MariaDbBatchCommand;
    expect(command.sql).toBe('INSERT INTO t VALUES (:__dbconn_p0, :__dbconn_p1)');
    expect(command.values).toEqual([
      { __dbconn_p0: 1, __dbconn_p1: 'a' },
      { __dbconn_p0: 2, __dbconn_p1: 'b' },
    ]);
    await adapter.close();
  });

  it('chunkSize splits the bulk into per-chunk vendor batch calls', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    const result = await conn.executeMany(
      'INSERT INTO t VALUES (:a)',
      [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }, { a: 5 }],
      { chunkSize: 2 },
    );
    const commands = lastPool(client).connections[0]?.batchCommands as MariaDbBatchCommand[];
    expect(commands).toHaveLength(3);
    expect(commands.map((command) => command.values.length)).toEqual([2, 2, 1]);
    expect(result.rowCount).toBe(3); // one okPacket(1) canned per batch call
    await adapter.close();
  });

  it('autoCommit:false runs the batch inside the held transaction', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { autoCommit: false });
    const held = (client.pools[0] as FakePool).connections[0] as FakeConnection;
    expect(held.begins).toBe(1);
    expect(held.releases).toBe(0);
    await adapter.rollback();
    expect(held.releases).toBe(1);
    await adapter.close();
  });

  it('abort-on-first-error: the mapped vendor error is thrown, session released, no rowIndex (vendor is silent)', async () => {
    const client = new FakeClient();
    client.failBatchWith = sqlError(1062, '23000', 'ER_DUP_ENTRY', 'dup in bulk');
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    const error = await conn
      .executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }])
      .then(() => undefined, (caught: unknown) => caught as ConnectorError);
    expect(error).toMatchObject({ code: VENDOR_ERROR_CODE, vendorCode: '1062' });
    // COM_STMT_BULK_EXECUTE names no failing row: the connector must not invent one
    expect((error as ConnectorError).rowIndex).toBeUndefined();
    expect(lastPool(client).activeConnections()).toBe(0);
    await adapter.close();
  });

  it('perRowErrors is refused up front (matrix: perRowBatchErrors = false)', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { perRowErrors: true }),
    ).rejects.toMatchObject({ code: 'unsupported-per-row-errors' });
    expect(client.attrs).toHaveLength(0); // gate fired before any pool
    await adapter.close();
  });

  it('OUT binds stay refused on the batch path too (P9 pointer)', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await expect(
      conn.executeMany('CALL p(:a, :o)', [
        { a: 1, o: { val: null, dir: 'out', type: 'number' } },
      ]),
    ).rejects.toMatchObject({ code: 'unsupported-out-param' });
    await adapter.close();
  });

  it('rowByRow escape hatch runs the normal execute route, never batch()', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }, { a: 2 }], { rowByRow: true });
    const pool = lastPool(client);
    expect(pool.connections.flatMap((conn2) => conn2.batchCommands)).toHaveLength(0);
    expect(pool.connections.reduce((sum, conn2) => sum + conn2.commands.length, 0)).toBe(2);
    await adapter.close();
  });

  it('rejects non-array rows', async () => {
    const client = new FakeClient();
    const adapter = createMariaDbAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await expect(conn.executeMany('INSERT INTO t VALUES (:a)', 'nope' as never)).rejects.toThrow(TypeError);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// TLS mapping (roadmap 4 tiers)
// ---------------------------------------------------------------------------

describe('mariadbSslOptions', () => {
  it('disable/undefined produce no ssl option', () => {
    expect(mariadbSslOptions(undefined, 'h')).toBeUndefined();
    expect(mariadbSslOptions({ mode: 'disable' }, 'h')).toBeUndefined();
  });

  it('require encrypts without identity checks', () => {
    expect(mariadbSslOptions({ mode: 'require' }, 'h')).toEqual({ rejectUnauthorized: false });
  });

  it('verify-ca validates the chain without the hostname check', () => {
    const ssl = mariadbSslOptions({ mode: 'verify-ca', ca: 'PEM' }, 'h') as Record<string, unknown>;
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(ssl.ca).toBe('PEM');
    expect(ssl.servername).toBeUndefined();
    expect(typeof ssl.checkServerIdentity).toBe('function');
    expect((ssl.checkServerIdentity as () => unknown)()).toBeUndefined();
  });

  it('verify-full checks the identity against host or serverNameHint', () => {
    expect(mariadbSslOptions({ mode: 'verify-full' }, 'db.example')?.servername).toBe('db.example');
    expect(
      mariadbSslOptions({ mode: 'verify-full', serverNameHint: 'alias.example' }, 'db.example')?.servername,
    ).toBe('alias.example');
  });

  it('maps client certificate material (REQUIRE X509 parity)', () => {
    const ssl = mariadbSslOptions(
      { mode: 'require', clientCert: 'CERT', clientKey: 'KEY', passphrase: 'PW' },
      'h',
    ) as Record<string, unknown>;
    expect(ssl.cert).toBe('CERT');
    expect(ssl.key).toBe('KEY');
    expect(ssl.passphrase).toBe('PW');
  });
});
