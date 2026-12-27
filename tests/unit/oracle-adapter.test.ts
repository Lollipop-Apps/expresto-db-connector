/**
 * Oracle adapter unit suites (roadmap P2, criteria 1/3/6/7): option
 * validation, early thick-mode validation WITHOUT client libraries or a
 * database, vendor bind/result/error mapping - all against an injected
 * node-oracledb double. No network, no Oracle Client, CI-safe.
 */
import { describe, expect, it } from 'vitest';
import { createOracleAdapter, normalizeOracleMetaData, oracleConnectString } from '../../src/adapters/oracle';
import {
  initThickMode,
  mapOracleError,
  oracleErrorCode,
  ORACLE_SQLSTATE_CODES,
  ORACLE_TO_CONTRACT_CODES,
} from '../../src/adapters/oracle-errors';
import type {
  OracleAdapter,
  OracleDriverClient,
  OracleDriverConnection,
  OracleDriverPool,
  OracleAdapterOptions,
} from '../../src/adapters/oracle';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { createConnection } from '../../src/connection';
import {
  ConnectorContractError,
  ConnectorError,
  isConnectorError,
  VENDOR_ERROR_CODE,
} from '../../src/errors';
import type { AdapterExecuteRequest, DriverAdapter, NormalizedBind } from '../../src/types';

// ---------------------------------------------------------------------------
// node-oracledb double
// ---------------------------------------------------------------------------

interface CapturedCall {
  sql: string;
  binds: unknown;
  options?: Record<string, unknown>;
}

class FakeConnection implements OracleDriverConnection {
  readonly calls: CapturedCall[] = [];
  readonly manyCalls: CapturedCall[] = [];
  result: Record<string, unknown> = { rows: [[1]] };
  manyResult: Record<string, unknown> = { rowsAffected: 0 };
  /** Optional per-call results for executeMany (chunk tests); falls back to manyResult. */
  manyQueue: Record<string, unknown>[] = [];
  failWith: unknown;
  failManyWith: unknown;
  commits = 0;
  rollbacks = 0;
  closes = 0;
  pool: FakePool | undefined;

  async execute(sql: string, binds: unknown, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push({ sql, binds, options });
    if (this.failWith !== undefined) throw this.failWith;
    return this.result;
  }

  async executeMany(sql: string, binds: unknown, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.manyCalls.push({ sql, binds, options });
    if (this.failManyWith !== undefined) throw this.failManyWith;
    return this.manyQueue.length > 0 ? (this.manyQueue.shift() as Record<string, unknown>) : this.manyResult;
  }

  async commit(): Promise<void> {
    this.commits += 1;
  }

  async rollback(): Promise<void> {
    this.rollbacks += 1;
  }

  async close(): Promise<void> {
    this.closes += 1;
    this.pool?.release(this);
  }
}

class FakePool implements OracleDriverPool {
  connectionsInUse = 0;
  readonly connections: FakeConnection[] = [];
  closeCalls: (number | undefined)[] = [];
  closed = false;
  // canned per-call behavior; every fresh connection inherits it (the
  // adapter acquires a new session per autocommit execution)
  result: Record<string, unknown> = { rows: [[1]] };
  manyResult: Record<string, unknown> = { rowsAffected: 0 };
  manyQueue: Record<string, unknown>[] = [];
  failWith: unknown;
  failManyWith: unknown;

  async getConnection(): Promise<FakeConnection> {
    const conn = new FakeConnection();
    conn.pool = this;
    conn.result = this.result;
    conn.manyResult = this.manyResult;
    conn.manyQueue = this.manyQueue;
    conn.failWith = this.failWith;
    conn.failManyWith = this.failManyWith;
    this.connections.push(conn);
    this.connectionsInUse += 1;
    return conn;
  }

  release(conn: FakeConnection): void {
    if (conn.closes === 1) this.connectionsInUse -= 1;
  }

  async close(timeout?: number): Promise<void> {
    this.closeCalls.push(timeout);
    this.closed = true;
  }
}

interface FakeClient extends OracleDriverClient {
  readonly pools: FakePool[];
  readonly poolAttributes: Record<string, unknown>[];
  readonly initCalls: unknown[];
  initError: unknown;
}

function makeFakeClient(): FakeClient {
  const pools: FakePool[] = [];
  const poolAttributes: Record<string, unknown>[] = [];
  const initCalls: unknown[] = [];
  const client = {
    thin: true,
    BIND_IN: 3001,
    BIND_OUT: 3003,
    BIND_INOUT: 3002,
    STRING: 2001,
    NUMBER: 2002,
    DATE: 2006,
    TIMESTAMP: 2007,
    BUFFER: 2004,
    BOOLEAN: 2005,
    pools,
    poolAttributes,
    initCalls,
    initError: undefined as unknown,
    initOracleClient(options?: Record<string, unknown>): unknown {
      initCalls.push(options);
      if (client.initError !== undefined) throw client.initError;
      return undefined;
    },
    createPool(attributes: Record<string, unknown>): Promise<FakePool> {
      poolAttributes.push(attributes);
      const pool = new FakePool();
      pools.push(pool);
      return Promise.resolve(pool);
    },
  };
  return client as FakeClient;
}

function baseOptions(extra?: Record<string, unknown>): OracleAdapterOptions {
  return {
    host: 'db.internal',
    port: 1521,
    service: 'FREEPDB1',
    user: 'tester',
    password: '***',
    ...extra,
  };
}

function request(partial: Partial<AdapterExecuteRequest> & { sql: string }): AdapterExecuteRequest {
  return { bindMode: 'none', binds: [], autoCommit: true, ...partial };
}

function namedBind(name: string, extra?: Partial<NormalizedBind>): NormalizedBind {
  return { name, dir: 'in', val: null, typeDerived: false, ...extra };
}

function positionalBind(index: number, extra?: Partial<NormalizedBind>): NormalizedBind {
  return { index, dir: 'in', val: null, typeDerived: false, ...extra };
}

// ---------------------------------------------------------------------------

describe('createOracleAdapter option validation (no database)', () => {
  it('defaults to thin and never touches initOracleClient', () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    expect(adapter.mode).toBe('thin');
    expect(adapter.driver).toBe('oracle');
    expect(client.initCalls).toHaveLength(0);
  });

  it('rejects an unknown mode with a TypeError', () => {
    const client = makeFakeClient();
    expect(() => createOracleAdapter(baseOptions({ mode: 'chubby' }), { client })).toThrow(TypeError);
  });

  it('rejects missing host/service/user and a bad port', () => {
    const client = makeFakeClient();
    expect(() => createOracleAdapter(baseOptions({ host: '' }), { client })).toThrow(/host/);
    expect(() => createOracleAdapter(baseOptions({ service: undefined }), { client })).toThrow(/service/);
    expect(() => createOracleAdapter(baseOptions({ user: 42 }), { client })).toThrow(/user/);
    expect(() => createOracleAdapter(baseOptions({ port: 70000 }), { client })).toThrow(/port/);
  });

  it('accepts an empty password string (harness parity) but not other types', () => {
    const client = makeFakeClient();
    expect(() => createOracleAdapter(baseOptions({ password: '' }), { client })).not.toThrow();
    expect(() => createOracleAdapter(baseOptions({ password: 7 }), { client })).toThrow(/password/);
  });

  it('rejects thick options without thick mode', () => {
    const client = makeFakeClient();
    expect(() => createOracleAdapter(baseOptions({ thick: { libDir: '/x' } }), { client })).toThrow(/thick/);
  });

  it('refuses any TLS mode other than disable instead of silently going plaintext (fail closed)', () => {
    const client = makeFakeClient();
    expect(() => createOracleAdapter(baseOptions({ tls: { mode: 'require' } }), { client })).toThrow(
      ConnectorError,
    );
    try {
      createOracleAdapter(baseOptions({ tls: { mode: 'verify-full' } }), { client });
      expect.unreachable();
    } catch (error) {
      const err = error as ConnectorError;
      expect(err.code).toBe('tls-not-yet-supported');
      expect(err.message).toMatch(/P8/);
    }
    expect(() => createOracleAdapter(baseOptions({ tls: { mode: 'disable' } }), { client })).not.toThrow();
  });

  it('validates pool options', () => {
    const client = makeFakeClient();
    expect(() => createOracleAdapter(baseOptions({ pool: { min: -1 } }), { client })).toThrow(/pool.min/);
    expect(() => createOracleAdapter(baseOptions({ pool: { max: 2, min: 5 } }), { client })).toThrow(/pool.max/);
    expect(() => createOracleAdapter(baseOptions({ pool: { queueTimeoutMs: 0 } }), { client })).toThrow(
      /queueTimeoutMs/,
    );
  });

  it('composes the Easy Connect string', () => {
    expect(oracleConnectString({ host: 'h', service: 'S' })).toBe('h:1521/S');
    expect(oracleConnectString({ host: 'h', port: 1600, service: 'S' })).toBe('h:1600/S');
  });
});

describe('thick mode is a validated option (criterion 6, no live access)', () => {
  it('fails early with a clear vendor-error when client libraries are missing', () => {
    const client = makeFakeClient();
    client.initError = Object.assign(new Error('DPI-1047: Cannot locate a 64-bit Oracle Client library'), {
      code: 'DPI-1047',
    });
    let thrown: unknown;
    try {
      createOracleAdapter(baseOptions({ mode: 'thick' }), { client });
    } catch (error) {
      thrown = error;
    }
    expect(isConnectorError(thrown)).toBe(true);
    const err = thrown as ConnectorError;
    expect(err.code).toBe(VENDOR_ERROR_CODE);
    expect(err.vendorCode).toBe('DPI-1047');
    expect(err.message).toMatch(/Oracle Client libraries/);
    expect(err.message).toMatch(/thin/);
    expect(err.cause).toBe(client.initError);
    // and it failed BEFORE any pool existed
    expect(client.pools).toHaveLength(0);
  });

  it('calls initOracleClient once with the thick options when the client has libraries', () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions({ mode: 'thick', thick: { libDir: '/opt/ic' } }), { client });
    expect(adapter.mode).toBe('thick');
    expect(client.initCalls).toEqual([{ libDir: '/opt/ic' }]);
  });

  it('initThickMode surfaces NJS-118 (thick after thin use) with the vendor code preserved', () => {
    const client = makeFakeClient();
    client.initError = Object.assign(new Error('NJS-118: node-oracledb Thick mode cannot be enabled because a Thin mode connection has already been created'), {
      code: 'NJS-118',
    });
    expect(() => initThickMode(client)).toThrow(/NJS-118/);
  });
});

describe('capabilities come exclusively from the matrix (criterion 1)', () => {
  it('exposes the pinned oracle matrix row by reference', () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    expect(adapter.capabilities).toBe(CAPABILITY_MATRIX.oracle);
    const conn = createConnection(adapter);
    expect(conn.capabilities).toBe(CAPABILITY_MATRIX.oracle);
    expect(conn.capabilities.packageIntrospection).toBe(false);
    expect(conn.capabilities.connectionTagging).toBe(false);
  });
});

describe('bind mapping onto the vendor (roadmap 3.3 passthrough)', () => {
  async function capturedBinds(binds: NormalizedBind[], mode: AdapterExecuteRequest['bindMode'] = 'named') {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL', binds, bindMode: mode }));
    const pool = client.pools[0] as FakePool;
    return pool.connections[0]?.calls[0]?.binds;
  }

  it('passes derived IN binds through in vendor short form', async () => {
    const binds = await capturedBinds([
      namedBind('id', { val: 90, type: 'number', typeDerived: true }),
      namedBind('name', { val: 'Tonga', type: 'string', typeDerived: true }),
    ]);
    expect(binds).toEqual({ id: 90, name: 'Tonga' });
  });

  it('maps declared types to vendor constants', async () => {
    const binds = await capturedBinds([
      namedBind('s', { val: 'a', type: 'string' }),
      namedBind('n', { val: 1n, type: 'bigint' }),
      namedBind('b', { val: new Uint8Array([1]), type: 'binary' }),
    ]);
    expect(binds).toEqual({
      s: { dir: 3001, val: 'a', type: 2001 },
      n: { dir: 3001, val: 1n, type: 2002 },
      b: { dir: 3001, val: new Uint8Array([1]), type: 2004 },
    });
  });

  it('passes derived dates through untouched and maps explicit date to the vendor DATE type', async () => {
    const derived = new Date('2026-12-26T12:00:00.500Z');
    const binds = (await capturedBinds([
      namedBind('d1', { val: derived, type: 'date', typeDerived: true }),
      namedBind('d2', { val: derived, type: 'date' }),
    ])) as Record<string, unknown>;
    // derived: short form, the vendor keeps fractional seconds by default
    expect(binds['d1']).toBe(derived);
    // explicit contract name `date` -> vendor DATE constant
    expect(binds['d2']).toEqual({ dir: 3001, val: derived, type: 2006 });
  });

  it('passes explicit unknown type names through as vendor types (object/collection escape hatch)', async () => {
    const binds = await capturedBinds([
      namedBind('list', { val: ['a', 'b'], type: 'SYS.ODCIVARCHAR2LIST' }),
    ]);
    expect(binds).toEqual({ list: { dir: 3001, val: ['a', 'b'], type: 'SYS.ODCIVARCHAR2LIST' } });
  });

  it('maps OUT and INOUT with direction, type and maxSize', async () => {
    const binds = (await capturedBinds([
      namedBind('i', { val: 'Chris', type: 'string', typeDerived: true }),
      namedBind('io', { val: 'Jones', dir: 'inout', type: 'string', maxSize: 100 }),
      namedBind('o', { dir: 'out', type: 'number' }),
    ])) as Record<string, Record<string, unknown>>;
    expect(binds['io']).toEqual({ dir: 3002, val: 'Jones', type: 2001, maxSize: 100 });
    expect(binds['o']).toEqual({ dir: 3003, val: null, type: 2002 });
  });

  it('builds positional arrays in index order', async () => {
    const binds = await capturedBinds(
      [
        positionalBind(0, { val: 'Chris', type: 'string', typeDerived: true }),
        positionalBind(1, { val: 'Jones', dir: 'inout', type: 'string', maxSize: 50 }),
        positionalBind(2, { dir: 'out', type: 'number' }),
      ],
      'positional',
    );
    expect(binds).toEqual([
      'Chris',
      { dir: 3002, val: 'Jones', type: 2001, maxSize: 50 },
      { dir: 3003, val: null, type: 2002 },
    ]);
  });

  it('maps autoCommit onto the vendor options and lets the contract win over vendorOptions', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(
      request({ sql: 'SELECT 1 FROM DUAL', autoCommit: true, vendorOptions: { fetchArraySize: 7, autoCommit: false } }),
    );
    const pool = client.pools[0] as FakePool;
    const options = pool.connections[0]?.calls[0]?.options;
    expect(options).toMatchObject({ fetchArraySize: 7, autoCommit: true });
  });

  it('passes connect vendorOptions into createPool unfiltered as the last word', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions({ vendorOptions: { stmtCacheSize: 128 } }), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    expect(client.poolAttributes[0]).toMatchObject({ stmtCacheSize: 128, poolMin: 1, poolMax: 4 });
  });
});

describe('outBinds normalization (roadmap 3.4)', () => {
  it('passes named outBinds through unchanged', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    (client.pools[0] as FakePool).result = { outBinds: { io: 'ChrisJones', o: 101 } };
    const result = await adapter.execute(
      request({
        sql: 'BEGIN p(:i, :io, :o); END;',
        bindMode: 'named',
        binds: [
          namedBind('i', { val: 'Chris', type: 'string', typeDerived: true }),
          namedBind('io', { val: 'J', dir: 'inout', type: 'string', maxSize: 10 }),
          namedBind('o', { dir: 'out', type: 'number' }),
        ],
      }),
    );
    expect(result.outBinds).toEqual({ io: 'ChrisJones', o: 101 });
  });

  it('keys positional vendor arrays by the 1-based placeholder slot', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    (client.pools[0] as FakePool).result = { outBinds: ['ChrisJones', 101] };
    const result = await adapter.execute(
      request({
        sql: 'BEGIN p(:1, :2, :3); END;',
        bindMode: 'positional',
        binds: [
          positionalBind(0, { val: 'Chris', type: 'string', typeDerived: true }),
          positionalBind(1, { val: 'J', dir: 'inout', type: 'string', maxSize: 10 }),
          positionalBind(2, { dir: 'out', type: 'number' }),
        ],
      }),
    );
    expect(result.outBinds).toEqual({ '2': 'ChrisJones', '3': 101 });
  });
});

describe('metadata normalization (criterion 5, offline half)', () => {
  it('normalizes the probed vendor fields and keeps the raw descriptor', () => {
    const raw = [
      { name: 'N_PREC', dbTypeName: 'NUMBER', nullable: true, precision: 10, scale: 2, dbType: 'DB_TYPE_NUMBER' },
      { name: 'V_STR', dbTypeName: 'VARCHAR2', nullable: true, byteSize: 64 },
      { name: 'C_LOB', dbTypeName: 'CLOB', nullable: true },
      { name: 'ODD' },
    ];
    const [prec, str, lob, odd] = normalizeOracleMetaData(raw);
    expect(prec).toMatchObject({ name: 'N_PREC', dbTypeName: 'NUMBER', nullable: true, precision: 10, scale: 2 });
    expect(prec?.vendorType).toBe(raw[0]); // unfiltered passthrough (vendorValue)
    expect(str).toMatchObject({ name: 'V_STR', dbTypeName: 'VARCHAR2', nullable: true });
    expect(str).not.toHaveProperty('precision');
    expect(lob).toMatchObject({ dbTypeName: 'CLOB' });
    expect(odd?.dbTypeName).toBe('UNKNOWN');
    // P7: normalized category from the mapping table, vendorValue = raw dbType
    expect(prec?.category).toBe('numeric'); // NUMBER(10,2)
    expect(str?.category).toBe('text');
    expect(lob?.category).toBe('text');
    expect(odd?.category).toBe('unknown');
    expect(prec?.vendorValue).toBe('DB_TYPE_NUMBER');
    expect(str).not.toHaveProperty('vendorValue'); // not reported -> absent, never guessed
  });

  it('BigInt policy (offline half): NUMBER values pass through the adapter untouched', async () => {
    // The connector NEVER rewrites fetched values (docs/contract.md BigInt
    // policy): whatever node-oracledb produced is what the caller sees.
    // The driver-side lossiness of NUMBER beyond 2^53 is pinned live.
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    const pool = client.pools[0] as FakePool;
    const rows = [{ N: Number('9007199254740993') }]; // driver-native JS number (double-rounded, as documented)
    pool.result = { rows };
    const result = await adapter.execute(request({ sql: 'SELECT 9007199254740993 AS N FROM DUAL' }));
    expect(result.rows).toBe(rows); // same array, same objects, no mapping pass
    expect(result.rows?.[0]).toBe(rows[0]);
    await adapter.close();
  });
});

describe('vendor error mapping (criterion 3)', () => {
  function oraError(code: string, message?: string): Error {
    return Object.assign(new Error(message ?? `${code}: simulated`), { code });
  }

  it('maps contract-violating vendor codes onto the family with codes preserved', () => {
    for (const [vendorCode, contractCode] of Object.entries(ORACLE_TO_CONTRACT_CODES)) {
      const err = mapOracleError(oraError(vendorCode));
      expect(err).toBeInstanceOf(ConnectorContractError);
      expect((err as ConnectorContractError).code).toBe(contractCode);
      expect(err.vendorCode).toBe(vendorCode);
      expect(err.cause).toBeDefined();
    }
  });

  it('wraps vendor failures as vendor-error with vendorCode, sqlState and cause', () => {
    const missing = mapOracleError(oraError('ORA-00942'));
    expect(missing.code).toBe(VENDOR_ERROR_CODE);
    expect(missing.vendorCode).toBe('ORA-00942');
    expect(missing.sqlState).toBe('42S02');

    const converted = mapOracleError(oraError('ORA-01722'));
    expect(converted.sqlState).toBe(ORACLE_SQLSTATE_CODES['ORA-01722']);

    const clientSide = mapOracleError(oraError('NJS-011'));
    expect(clientSide.code).toBe(VENDOR_ERROR_CODE);
    expect(clientSide.vendorCode).toBe('NJS-011');
    expect(clientSide.sqlState).toBeUndefined();
  });

  it('reads the code from the message when .code is absent', () => {
    const loose = new Error('ORA-02291: integrity constraint violated - parent key not found');
    expect(oracleErrorCode(loose)).toBe('ORA-02291');
    expect(mapOracleError(loose).sqlState).toBe('23503');
  });

  it('never lets a non-Error throwable cross the boundary raw', () => {
    const mapped = mapOracleError('DPI-1072: connection failed');
    expect(isConnectorError(mapped)).toBe(true);
    expect(mapped.vendorCode).toBe('DPI-1072');
  });

  it('passes already-wrapped connector errors through unchanged', () => {
    const original = new ConnectorError('vendor-error', 'already mapped');
    expect(mapOracleError(original)).toBe(original);
  });

  it('wraps adapter failures inside execute (no raw vendor error escapes)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    (client.pools[0] as FakePool).failWith = oraError('ORA-00942');
    await expect(adapter.execute(request({ sql: 'SELECT * FROM nope' }))).rejects.toMatchObject({
      name: 'ConnectorError',
      code: VENDOR_ERROR_CODE,
      vendorCode: 'ORA-00942',
      sqlState: '42S02',
    });
  });
});

describe('pool and transaction primitives (criterion 4, offline half)', () => {
  it('acquires and releases around an autocommit execution', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    expect(adapter.connectionsInUse()).toBeUndefined(); // pool not created yet
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    const pool = client.pools[0] as FakePool;
    expect(pool.connections).toHaveLength(1);
    expect(pool.connections[0]?.closes).toBe(1);
    expect(adapter.connectionsInUse()).toBe(0);
  });

  it('holds one session across autoCommit:false executions until commit', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'INSERT INTO t VALUES (1)', autoCommit: false }));
    await adapter.execute(request({ sql: 'INSERT INTO t VALUES (2)', autoCommit: false }));
    const pool = client.pools[0] as FakePool;
    expect(pool.connections).toHaveLength(1); // same session reused
    expect(adapter.connectionsInUse()).toBe(1); // still held
    const conn = pool.connections[0] as FakeConnection;
    expect(conn.calls).toHaveLength(2);
    await adapter.commit();
    expect(conn.commits).toBe(1);
    expect(adapter.connectionsInUse()).toBe(0); // released
  });

  it('rollback ends the held transaction without committing', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'INSERT INTO t VALUES (1)', autoCommit: false }));
    await adapter.rollback();
    const conn = (client.pools[0] as FakePool).connections[0] as FakeConnection;
    expect(conn.rollbacks).toBe(1);
    expect(conn.commits).toBe(0);
    expect(adapter.connectionsInUse()).toBe(0);
  });

  it('commit/rollback without a held transaction are no-ops (JDBC autocommit parity)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await expect(adapter.commit()).resolves.toBeUndefined();
    await expect(adapter.rollback()).resolves.toBeUndefined();
    expect(client.pools).toHaveLength(0); // not even a pool was needed
  });

  it('close rolls back an unfinished transaction and closes the pool', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'INSERT INTO t VALUES (1)', autoCommit: false }));
    await adapter.close();
    const pool = client.pools[0] as FakePool;
    const conn = pool.connections[0] as FakeConnection;
    expect(conn.rollbacks).toBe(1);
    expect(conn.closes).toBe(1);
    expect(pool.closeCalls).toEqual([10]);
  });

  it('releases the session even when the roundtrip failed', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    await adapter.execute(request({ sql: 'SELECT 1 FROM DUAL' }));
    const pool = client.pools[0] as FakePool;
    pool.failWith = Object.assign(new Error('ORA-00942: table or view does not exist'), { code: 'ORA-00942' });
    await expect(adapter.execute(request({ sql: 'SELECT * FROM nope' }))).rejects.toBeInstanceOf(ConnectorError);
    expect(adapter.connectionsInUse()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P5 dialect pins (roadmap P5, docs/transactions.md)
//
// Oracle dialect facts (live 23ai): there is no BEGIN statement at all,
// SERIALIZABLE arrives as the transaction's FIRST statement
// `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`, and there is NO RELEASE
// SAVEPOINT statement (ORA-00900) - release is the documented no-op. The
// unified runner suite is dialect-neutral, so these fake-connection pins
// are the only offline guard: handing Oracle the pg/Maria `RELEASE
// SAVEPOINT x` template must turn THIS suite red (review N1, t_ad4c61a6).
// ---------------------------------------------------------------------------

describe('oracle adapter: P5 dialect pins (savepoint/isolation SQL over the fake connection)', () => {
  function wired(): { client: FakeClient; adapter: OracleAdapter; pool: () => FakePool; conn: () => FakeConnection } {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const pool = () => client.pools[0] as FakePool;
    const conn = () => pool().connections[0] as FakeConnection;
    return { client, adapter, pool, conn };
  }

  function primitives(adapter: OracleAdapter) {
    const tx = adapter.transactions;
    if (tx === undefined) throw new Error('oracle adapter must provide transaction primitives (P5)');
    return tx;
  }

  it('serializable arrives as SET TRANSACTION ISOLATION LEVEL SERIALIZABLE, the first statement', async () => {
    const { adapter, conn } = wired();
    await primitives(adapter).begin('serializable');
    const calls = conn().calls;
    expect(calls.map((call) => call.sql)).toEqual(['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE']);
    expect(calls[0]!.options).toMatchObject({ autoCommit: false });
    await adapter.close();
  });

  it('read-committed is the server default: session held, no statement at all (Oracle has no BEGIN)', async () => {
    const { adapter, pool, conn } = wired();
    await primitives(adapter).begin('read-committed');
    expect(pool().connections).toHaveLength(1);
    expect(conn().calls).toEqual([]);
    await adapter.close();
  });

  it('unsupported levels refuse before the roundtrip: not even a pool is created', async () => {
    const { client, adapter } = wired();
    for (const level of ['read-uncommitted', 'repeatable-read'] as const) {
      await expect(primitives(adapter).begin(level)).rejects.toMatchObject({ code: 'unsupported-isolation' });
    }
    expect(client.pools).toHaveLength(0); // zero checkouts, zero statements (K4 gate)
    await adapter.close();
  });

  it('SAVEPOINT and ROLLBACK TO SAVEPOINT cross the wire; RELEASE never does (no-op, ORA-00900)', async () => {
    const { adapter, conn } = wired();
    const tx = primitives(adapter);
    await tx.begin();
    await tx.savepoint('x');
    await tx.rollbackToSavepoint('x');
    await tx.releaseSavepoint('x'); // documented no-op: Oracle drops savepoints at COMMIT/ROLLBACK
    const calls = conn().calls;
    expect(calls.map((call) => call.sql)).toEqual(['SAVEPOINT x', 'ROLLBACK TO SAVEPOINT x']);
    expect(calls.some((call) => /RELEASE/i.test(call.sql))).toBe(false);
    await tx.commit();
    expect(conn().commits).toBe(1);
    await adapter.close();
  });
});

describe('executeMany unified via the core (roadmap P6, criterion 2, offline half)', () => {
  it('short-circuits an empty batch without a roundtrip', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a)', []);
    expect(result).toEqual({ rowCount: 0 });
    expect(client.pools).toHaveLength(0);
  });

  it('lets the vendor infer bindDefs for plain IN rows and maps rowsAffected to rowCount', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = { rowsAffected: 3 };
    const result = await conn.executeMany('INSERT INTO t VALUES (:a, :b)', [
      { a: 1, b: 'one' },
      { a: 2, b: 'two' },
      { a: 3, b: 'three' },
    ]);
    expect(result.rowCount).toBe(3);
    const fconn = pool.connections.at(-1) as FakeConnection;
    const call = fconn.manyCalls[0] as CapturedCall;
    expect(call.binds).toEqual([
      { a: 1, b: 'one' },
      { a: 2, b: 'two' },
      { a: 3, b: 'three' },
    ]);
    expect((call.options as Record<string, unknown>)).not.toHaveProperty('bindDefs');
    expect(call.options).toMatchObject({ autoCommit: true });
  });

  it('reports the batch row count on before-execute (event seam, P6)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = { rowsAffected: 2 };
    const seen: { rowCount?: number; bindCount: number }[] = [];
    conn.on('before-execute', (event) => seen.push({ rowCount: event.rowCount, bindCount: event.bindCount }));
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }, { a: 2 }]);
    expect(seen).toEqual([{ rowCount: 2, bindCount: 1 }]);
  });

  it('builds named bindDefs with a derived maxSize for STRING IN binds when types are declared', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = { rowsAffected: 2 };
    await conn.executeMany('INSERT INTO t VALUES (:id, :name)', [
      { id: { val: 1, type: 'number' }, name: 'short' },
      { id: { val: 2, type: 'number' }, name: 'viel-länger-ü' },
    ]);
    const fconn = pool.connections.at(-1) as FakeConnection;
    const call = fconn.manyCalls[0] as CapturedCall;
    const defs = (call.options as Record<string, Record<string, unknown>>).bindDefs as Record<string, Record<string, unknown>>;
    expect(defs['id']).toEqual({ dir: 3001, type: 2002 });
    expect(defs['name']?.dir).toBe(3001);
    // 'viel-länger-ü' is the longest value: 15 bytes in UTF-8
    expect(defs['name']?.maxSize).toBe(Buffer.byteLength('viel-länger-ü', 'utf8'));
  });

  it('maps batchErrors entries to connector errors with the row index and transposes named outBinds', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = {
      rowsAffected: 1,
      batchErrors: [Object.assign(new Error('ORA-00001: unique constraint violated'), { code: 'ORA-00001', offset: 1 })],
      outBinds: [{ o: 2 }, { o: 4 }],
    };
    const result = await conn.executeMany(
      'BEGIN p(:n, :o); END;',
      [
        { n: { val: 1, type: 'number' }, o: { val: null, dir: 'out', type: 'number' } },
        { n: { val: 2, type: 'number' }, o: { val: null, dir: 'out', type: 'number' } },
      ],
      { perRowErrors: true },
    );
    expect(result.batchErrors?.[0]).toMatchObject({
      code: VENDOR_ERROR_CODE,
      vendorCode: 'ORA-00001',
      rowIndex: 1, // vendor `offset` mapped to the global row index
    });
    expect(result.outBinds).toEqual({ o: [2, 4] });
    const fconn = pool.connections.at(-1) as FakeConnection;
    expect(fconn.manyCalls[0]?.options).toMatchObject({ batchErrors: true });
  });

  it('keeps row indexes global across chunks (chunkSize 2 over 3 rows)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyQueue = [
      { rowsAffected: 2 },
      {
        rowsAffected: 0,
        batchErrors: [Object.assign(new Error('ORA-00001: unique constraint violated'), { code: 'ORA-00001', offset: 0 })],
      },
    ];
    const result = await conn.executeMany(
      'INSERT INTO t VALUES (:id)',
      [{ id: 1 }, { id: 2 }, { id: 3 }],
      { perRowErrors: true, chunkSize: 2 },
    );
    const fconn = pool.connections.at(-1) as FakeConnection;
    expect(fconn.manyCalls.map((call) => (call.binds as unknown[]).length)).toEqual([2, 1]);
    expect(result.batchErrors?.[0]?.rowIndex).toBe(2); // chunk-local offset 0 + 2 rows before
  });

  it('commits valid batchErrors rows itself (vendor never autocommits a batchErrors run)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = {
      rowsAffected: 1,
      batchErrors: [Object.assign(new Error('ORA-00001: unique constraint violated'), { code: 'ORA-00001' })],
    };
    await conn.executeMany(
      'INSERT INTO t VALUES (:id)',
      [{ id: { val: 1, type: 'number' } }, { id: { val: 2, type: 'number' } }],
      { perRowErrors: true },
    );
    const fconn = pool.connections.at(-1) as FakeConnection;
    expect(fconn.commits).toBe(1); // the connector commits the valid rows itself
    expect(adapter.connectionsInUse()).toBe(0); // and only then releases
  });

  it('holds the transaction session for autoCommit:false batches', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { autoCommit: false });
    expect(adapter.connectionsInUse()).toBe(1);
    await adapter.rollback();
    expect(adapter.connectionsInUse()).toBe(0);
  });

  it('runs the explicit rowByRow escape hatch on the normal execute path (executeMany never called)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    const result = await conn.executeMany(
      'INSERT INTO t VALUES (:a)',
      [{ a: 1 }, { a: 2 }, { a: 3 }],
      { rowByRow: true },
    );
    const pool = client.pools[0] as FakePool;
    const fconn = pool.connections.at(-1) as FakeConnection;
    expect(fconn.manyCalls).toHaveLength(0);
    // autocommit acquires a fresh session per execute: the three rows land
    // on three connections; none of them may touch the vendor executeMany
    expect(pool.connections.flatMap((c) => c.manyCalls)).toHaveLength(0);
    expect(pool.connections.reduce((sum, c) => sum + c.calls.length, 0)).toBe(3);
    expect(result.dmlRowCounts).toEqual([1, 1, 1]); // fake execute returns one row per call
    expect(result.rowCount).toBe(3);
  });

  it('stamps the failing row index on a rowByRow abort', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL'); // warm up the pool
    const pool = client.pools[0] as FakePool;
    pool.failWith = Object.assign(new Error('ORA-00001: boom'), { code: 'ORA-00001' });
    let captured: ConnectorError | undefined;
    try {
      await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { rowByRow: true });
    } catch (error) {
      captured = error as ConnectorError;
    }
    expect(captured).toBeInstanceOf(ConnectorError);
    expect(captured?.code).toBe(VENDOR_ERROR_CODE);
    expect(captured?.rowIndex).toBe(0);
  });

  it('refuses with batch-unsupported when the adapter has no batch primitive (no silent degradation)', async () => {
    const client = makeFakeClient();
    const full = createOracleAdapter(baseOptions(), { client });
    // minimal DriverAdapter double: same driver/capabilities, no batch primitive
    const stripped: DriverAdapter = {
      driver: full.driver,
      capabilities: full.capabilities,
      execute: (request) => full.execute(request),
      close: () => full.close(),
    };
    const conn = createConnection(stripped);
    await expect(conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }])).rejects.toMatchObject({
      name: 'ConnectorError',
      code: 'batch-unsupported',
    });
    // the explicit escape hatch still works on the very same connection
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { rowByRow: true });
    const pool = client.pools[0] as FakePool;
    expect(pool.connections.flatMap((c) => c.manyCalls)).toHaveLength(0);
  });

  it('checks every row strictly BEFORE the roundtrip (row 2 violation, zero vendor calls)', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a, :b)', [
        { a: 1, b: 2 },
        { a: 1 }, // missing :b
      ]),
    ).rejects.toMatchObject({ name: 'ConnectorContractError', code: 'unknown-placeholder' });
    expect(pool.connections.at(-1)?.manyCalls ?? []).toHaveLength(0);
  });

  it('emits each duplicate normalization warning once per call, not once per row', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = { rowsAffected: 3 };
    const warnings: string[] = [];
    conn.on('warning', (event) => warnings.push(event.code));
    await conn.executeMany(
      'INSERT INTO t VALUES (:a)',
      [{ a: 1, extra: 'x' }, { a: 2, extra: 'y' }, { a: 3, extra: 'z' }],
      { extraBinds: 'ignore' },
    );
    expect(warnings).toEqual(['extra-binds-ignored']);
  });

  it('passes vendorOptions through to the vendor executeMany unfiltered', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await conn.execute('SELECT 1 FROM DUAL');
    const pool = client.pools[0] as FakePool;
    pool.manyResult = { rowsAffected: 1 };
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], {
      vendorOptions: { tag: 'p6-passthrough' },
    });
    const fconn = pool.connections.at(-1) as FakeConnection;
    expect(fconn.manyCalls[0]?.options).toMatchObject({ tag: 'p6-passthrough', autoCommit: true });
  });

  it('rejects contradictory and malformed options with TypeErrors before any roundtrip', async () => {
    const client = makeFakeClient();
    const adapter = createOracleAdapter(baseOptions(), { client });
    const conn = createConnection(adapter);
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { perRowErrors: true, rowByRow: true }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { chunkSize: 0 }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { chunkSize: 1.5 }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', { a: 1 } as unknown as never[]),
    ).rejects.toBeInstanceOf(TypeError);
    expect(client.pools).toHaveLength(0);
  });
});
