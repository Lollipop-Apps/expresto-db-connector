/**
 * pg adapter unit tests (roadmap P4, no database): the driver seam
 * (`deps.factory`) receives a fake pool/client double, so every adapter
 * promise is provable in CI - bind translation end-to-end, the
 * prepared-statement cache (name reuse, per-client validity, no leak
 * over end/close), the client-scoped transaction rules, the
 * SQLSTATE-preserving error mapping, catalog-backed metadata
 * normalization and the executeMany loop semantics.
 */
import { describe, expect, it } from 'vitest';
import { createPgAdapter, PG_MAX_BIND_PARAMS, pgBatchChunkRows } from '../../src/adapters/pg';
import type {
  PgAdapter,
  PgAdapterOptions,
  PgDriverClient,
  PgDriverFactory,
  PgDriverPool,
  PgDriverResult,
  PgField,
  PgQueryConfig,
} from '../../src/adapters/pg';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { createConnection } from '../../src/connection';
import { isConnectorError } from '../../src/errors';
import type {
  AdapterExecuteRequest,
  NormalizedBind,
  ResolvedBindMode,
  TransactionIsolationLevel,
} from '../../src/types';

// ---------------------------------------------------------------------------
// doubles
// ---------------------------------------------------------------------------

const CATALOG_PREFIX = 'SELECT a.attnum';

class FakeClient implements PgDriverClient {
  readonly calls: PgQueryConfig[] = [];
  behavior?: (config: PgQueryConfig) => PgDriverResult;
  released = false;
  destroyFlag = false;
  onRelease?: () => void;
  private readonly listeners = new Map<string, ((error?: unknown) => void)[]>();

  query(config: PgQueryConfig): Promise<PgDriverResult> {
    this.calls.push(config);
    try {
      const result =
        this.behavior?.(config) ??
        (config.text.startsWith(CATALOG_PREFIX)
          ? { rows: [], rowCount: 0 }
          : { rows: [], rowCount: 1 });
      return Promise.resolve(result);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  release(destroy?: boolean): void {
    this.released = true;
    this.destroyFlag = destroy === true;
    this.onRelease?.();
  }

  end(): Promise<unknown> {
    this.emit('end');
    return Promise.resolve();
  }

  on(event: string, listener: (error?: unknown) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, error?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(error);
  }

  texts(): string[] {
    return this.calls.map((call) => call.text);
  }
}

/**
 * Pool double with real `pg.Pool` checkout semantics: released clients go
 * back to the idle list and the next `connect()` reuses them; prepared
 * statements therefore survive across autocommit executions on the same
 * session, exactly like the vendor pool.
 */
class FakePool implements PgDriverPool {
  readonly clients: FakeClient[] = [];
  ended = false;
  private readonly idle: FakeClient[] = [];
  private readonly preregistered: FakeClient[] = [];
  private connectCount = 0;

  get totalCount(): number {
    return this.clients.length;
  }

  get idleCount(): number {
    return this.idle.length;
  }

  connects(): number {
    return this.connectCount;
  }

  /** Pre-register a fully wired client: the next `connect()` hands it out. */
  pushClient(client: FakeClient): void {
    client.onRelease = () => {
      this.idle.push(client);
    };
    this.clients.push(client);
    this.preregistered.push(client);
  }

  connect(): Promise<FakeClient> {
    this.connectCount += 1;
    let client = this.idle.shift() ?? this.preregistered.shift();
    if (client === undefined) {
      client = new FakeClient();
      const created = client;
      created.onRelease = () => {
        this.idle.push(created);
      };
      this.clients.push(created);
    } else {
      client.released = false;
    }
    return Promise.resolve(client);
  }

  end(): Promise<unknown> {
    this.ended = true;
    for (const client of this.clients) void client.end();
    return Promise.resolve();
  }
}

function makeAdapter(
  optionOverrides: Partial<PgAdapterOptions> = {},
): { adapter: PgAdapter; pool: FakePool; lastConfig: () => Record<string, unknown> } {
  const pool = new FakePool();
  let config: Record<string, unknown> = {};
  const factory: PgDriverFactory = {
    createPool: (created) => {
      config = created;
      return pool;
    },
  };
  const pw = 'unit-secret';
  const adapter = createPgAdapter(
    { host: 'db.internal', database: 'appdb', user: 'app', password: pw, ...optionOverrides },
    { factory },
  );
  return { adapter, pool, lastConfig: () => config };
}

function inBind(
  props: Partial<Omit<NormalizedBind, 'dir' | 'typeDerived' | 'val'>> & { val?: unknown },
): NormalizedBind {
  return { dir: 'in', typeDerived: true, val: undefined, ...props };
}

function request(
  sql: string,
  binds: NormalizedBind[],
  bindMode: ResolvedBindMode = 'named',
  extra: Partial<Pick<AdapterExecuteRequest, 'autoCommit' | 'vendorOptions'>> = {},
): AdapterExecuteRequest {
  return { sql, bindMode, binds, autoCommit: extra.autoCommit ?? true, vendorOptions: extra.vendorOptions };
}

// ---------------------------------------------------------------------------
// capabilities and validation
// ---------------------------------------------------------------------------

describe('pg adapter: capabilities and option validation', () => {
  it('reports the pinned matrix identity and the pg driver id', async () => {
    const { adapter } = makeAdapter();
    expect(adapter.driver).toBe('pg');
    expect(adapter.capabilities).toBe(CAPABILITY_MATRIX.pg);
    expect(adapter.capabilities.namedBinds).toBe(false);
    expect(adapter.capabilities.outBindsEmulated).toBe(true);
    await adapter.close();
  });

  it('refuses invalid options before any pool exists', () => {
    const base: Omit<PgAdapterOptions, 'port'> = {
      host: 'h',
      database: 'd',
      user: 'u',
      password: '***',
    };
    expect(() => createPgAdapter({ ...base, port: 0 })).toThrowError(TypeError);
    expect(() => createPgAdapter({ ...base, port: 70000 })).toThrowError(TypeError);
    expect(() => createPgAdapter({ ...base, host: '' })).toThrowError(TypeError);
    expect(() => createPgAdapter({ ...base, database: '' })).toThrowError(TypeError);
    expect(() => createPgAdapter({ ...base, password: 123 as unknown as string })).toThrowError(TypeError);
    expect(() => createPgAdapter({ ...base, pool: { max: 0 } })).toThrowError(TypeError);
    expect(() => createPgAdapter({ ...base, pool: { connectionTimeoutMs: -1 } })).toThrowError(TypeError);
  });

  it('refuses any TLS mode other than disable (fail closed until P8)', () => {
    const base = { host: 'h', database: 'd', user: 'u', password: '***' };
    try {
      createPgAdapter({ ...base, tls: { mode: 'verify-full' } });
      expect.unreachable();
    } catch (error) {
      expect(isConnectorError(error) && error.code).toBe('tls-not-yet-supported');
    }
  });

  it('maps the pool config and lets vendorOptions win last (escape hatch)', async () => {
    const { adapter, lastConfig } = makeAdapter({
      port: 5544,
      pool: { max: 8, connectionTimeoutMs: 2500 },
      vendorOptions: { max: 9, application_name: 'expresto' },
    });
    await adapter.execute(request('SELECT 1', [], 'none'));
    const config = lastConfig();
    expect(config).toMatchObject({
      host: 'db.internal',
      port: 5544,
      database: 'appdb',
      user: 'app',
      max: 9,
      connectionTimeoutMillis: 2500,
      application_name: 'expresto',
    });
    expect(config.password).toBe('unit-secret');
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// bind translation end-to-end
// ---------------------------------------------------------------------------

describe('pg adapter: translated roundtrips through the seam', () => {
  it('sends named binds as a translated named statement with values', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('SELECT name FROM t WHERE id = :id AND ok = :flag', [
        inBind({ name: 'id', val: 90 }),
        inBind({ name: 'flag', val: true }),
      ]),
    );
    const call = pool.clients[0]!.calls[0]!;
    expect(call.text).toBe('SELECT name FROM t WHERE id = $1 AND ok = $2');
    expect(call.values).toEqual([90, true]);
    expect(call.name).toMatch(/^expresto_s[0-9a-f]{48}$/);
    await adapter.close();
  });

  it('sends positional values in slot order', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('INSERT INTO t VALUES (:2, :1)', [
        inBind({ index: 0, val: 'first' }),
        inBind({ index: 1, val: 'second' }),
      ], 'positional'),
    );
    const call = pool.clients[0]!.calls[0]!;
    expect(call.text).toBe('INSERT INTO t VALUES ($2, $1)');
    expect(call.values).toEqual(['first', 'second']);
    await adapter.close();
  });

  it('passes parameterless statements unnamed and unprepared', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(request('CREATE TABLE t (id int)', [], 'none'));
    const call = pool.clients[0]!.calls[0]!;
    expect(call.name).toBeUndefined();
    expect(call.values).toBeUndefined();
    expect(adapter.preparedStatementCount()).toBe(0);
    await adapter.close();
  });

  it('vendorOptions ride along but can never rewrite mapped fields', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('SELECT :x', [inBind({ name: 'x', val: 1 })], 'named', {
        vendorOptions: { rowMode: 'array', text: 'DROP TABLE t', values: ['evil'], name: 'evil' },
      }),
    );
    const call = pool.clients[0]!.calls[0]!;
    expect(call.rowMode).toBe('array');
    expect(call.text).toBe('SELECT $1');
    expect(call.values).toEqual([1]);
    expect(call.name).not.toBe('evil');
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// prepared-statement cache
// ---------------------------------------------------------------------------

describe('pg adapter: prepared-statement cache (per connection, no leak)', () => {
  it('reuses one statement name per SQL and client, different SQL gets its own', async () => {
    const { adapter, pool } = makeAdapter();
    const first = request('SELECT id FROM t WHERE id = :id', [inBind({ name: 'id', val: 1 })]);
    await adapter.execute(first);
    await adapter.execute(first);
    await adapter.execute(
      request('SELECT name FROM t WHERE id = :id', [inBind({ name: 'id', val: 2 })]),
    );
    const client = pool.clients[0]!;
    const names = client.calls.map((call) => call.name);
    expect(names[0]).toBe(names[1]);
    expect(names[2]).toBeDefined();
    expect(names[2]).not.toBe(names[0]);
    expect(adapter.preparedStatementCount()).toBe(2);
    expect(adapter.preparedStatementNames()).toHaveLength(2);
    await adapter.close();
  });

  it('does NOT prepare inside a held transaction (rollback would drop the Parse)', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('INSERT INTO t VALUES (:v)', [inBind({ name: 'v', val: 1 })], 'named', {
        autoCommit: false,
      }),
    );
    const client = pool.clients[0]!;
    expect(client.texts()[0]).toBe('BEGIN');
    expect(client.calls[1]!.name).toBeUndefined();
    await adapter.rollback();
    await adapter.close();
  });

  it('drops the cache when the client session ends (no leak over close)', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(request('SELECT :v', [inBind({ name: 'v', val: 1 })]));
    expect(adapter.preparedStatementCount()).toBe(1);
    pool.clients[0]!.emit('end');
    expect(adapter.preparedStatementCount()).toBe(0);
    expect(adapter.preparedStatementNames()).toEqual([]);
    await adapter.close();
  });

  it('close() clears the cache and ends the pool', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(request('SELECT :v', [inBind({ name: 'v', val: 1 })]));
    expect(adapter.preparedStatementCount()).toBe(1);
    await adapter.close();
    expect(pool.ended).toBe(true);
    expect(adapter.preparedStatementCount()).toBe(0);
    expect(adapter.connectionsInUse()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// client-scoped transactions
// ---------------------------------------------------------------------------

describe('pg adapter: client-scoped transactions (roadmap matrix row 2)', () => {
  it('holds one client across autoCommit:false executions until commit', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('INSERT INTO t VALUES (:v)', [inBind({ name: 'v', val: 1 })], 'named', {
        autoCommit: false,
      }),
    );
    expect(pool.connects()).toBe(1);
    expect(adapter.connectionsInUse()).toBe(1);
    await adapter.execute(
      request('INSERT INTO t VALUES (:v)', [inBind({ name: 'v', val: 2 })], 'named', {
        autoCommit: false,
      }),
    );
    expect(pool.connects()).toBe(1); // same client, not a second session
    expect(pool.clients).toHaveLength(1);
    await adapter.commit();
    const texts = pool.clients[0]!.texts();
    expect(texts[0]).toBe('BEGIN');
    expect(texts.at(-1)).toBe('COMMIT');
    expect(pool.clients[0]!.released).toBe(true);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('rollback ends the held transaction and releases the client', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('DELETE FROM t WHERE id = :v', [inBind({ name: 'v', val: 1 })], 'named', {
        autoCommit: false,
      }),
    );
    await adapter.rollback();
    expect(pool.clients[0]!.texts()).toEqual(['BEGIN', 'DELETE FROM t WHERE id = $1', 'ROLLBACK']);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('commit/rollback without a held transaction are no-ops (JDBC parity)', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.commit();
    await adapter.rollback();
    expect(pool.connects()).toBe(0);
    expect(pool.clients).toHaveLength(0);
    await adapter.close();
  });

  it('a failing statement keeps the client held; rollback still works (25P02 path)', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    client.behavior = (config) => {
      if (config.text.includes('$1')) throw { code: '23505', message: 'duplicate key' };
      return { rows: [], rowCount: 0 };
    };
    await expect(
      adapter.execute(
        request('INSERT INTO t VALUES (:v)', [inBind({ name: 'v', val: 1 })], 'named', {
          autoCommit: false,
        }),
      ),
    ).rejects.toMatchObject({ code: 'vendor-error', vendorCode: '23505' });
    expect(client.released).toBe(false); // still held: the app decides via rollback
    client.behavior = undefined;
    await adapter.rollback();
    expect(client.texts()).toEqual(['BEGIN', 'INSERT INTO t VALUES ($1)', 'ROLLBACK']);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('close() rolls back an unfinished transaction (JDBC parity)', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(
      request('INSERT INTO t VALUES (:v)', [inBind({ name: 'v', val: 1 })], 'named', {
        autoCommit: false,
      }),
    );
    await adapter.close();
    expect(pool.clients[0]!.texts()).toContain('ROLLBACK');
    expect(pool.ended).toBe(true);
  });

  it('autocommit acquires and releases around each statement', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.execute(request('SELECT :v', [inBind({ name: 'v', val: 1 })]));
    const client = pool.clients[0]!;
    expect(client.released).toBe(true);
    expect(client.texts()).toEqual(['SELECT $1']);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// P5 dialect pins (roadmap P5, docs/transactions.md)
//
// The unified runner suite (tests/unit/transactions.test.ts) runs against a
// dialect-neutral double, so these fake-driver pins are the ONLY offline
// guard on the adapter-side SQL templates. Swapping a template between
// dialects (e.g. handing Oracle the pg `RELEASE SAVEPOINT x` sentence) must
// turn THIS suite red - not only the live lane (review N1, t_ad4c61a6).
// ---------------------------------------------------------------------------

describe('pg adapter: P5 dialect pins (savepoint/isolation SQL over the fake driver)', () => {
  it('eager begin maps every unified level to BEGIN ISOLATION LEVEL <pg SQL>', async () => {
    const expected: ReadonlyArray<[TransactionIsolationLevel, string]> = [
      ['read-uncommitted', 'BEGIN ISOLATION LEVEL READ UNCOMMITTED'],
      ['read-committed', 'BEGIN ISOLATION LEVEL READ COMMITTED'],
      ['repeatable-read', 'BEGIN ISOLATION LEVEL REPEATABLE READ'],
      ['serializable', 'BEGIN ISOLATION LEVEL SERIALIZABLE'],
    ];
    for (const [level, sql] of expected) {
      const { adapter, pool } = makeAdapter();
      await adapter.transactions.begin(level);
      expect(pool.clients[0]!.texts()).toEqual([sql]);
      await adapter.close();
    }
  });

  it('begin without a level stays a plain BEGIN (no isolation clause)', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.transactions.begin();
    expect(pool.clients[0]!.texts()).toEqual(['BEGIN']);
    await adapter.close();
  });

  it('savepoint triple is pg dialect over the wire, in call order', async () => {
    const { adapter, pool } = makeAdapter();
    await adapter.transactions.begin();
    await adapter.transactions.savepoint('x');
    await adapter.transactions.rollbackToSavepoint('x');
    await adapter.transactions.releaseSavepoint('x');
    await adapter.transactions.commit();
    expect(pool.clients[0]!.texts()).toEqual([
      'BEGIN',
      'SAVEPOINT x',
      'ROLLBACK TO SAVEPOINT x',
      'RELEASE SAVEPOINT x',
      'COMMIT',
    ]);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// error mapping
// ---------------------------------------------------------------------------

describe('pg adapter: error mapping with preserved SQLSTATE (criterion 6)', () => {
  it('maps unique (23505), check (23514), fk (23503/23504) and syntax (42601)', async () => {
    for (const code of ['23505', '23514', '23503', '23504', '42601']) {
      const { adapter, pool } = makeAdapter();
      const client = new FakeClient();
      pool.pushClient(client);
      client.behavior = () => {
        throw Object.assign(new Error(`vendor says ${code}`), { code });
      };
      const error = await adapter
        .execute(request('SELECT :v', [inBind({ name: 'v', val: 1 })]))
        .catch((caught: unknown) => caught);
      expect(isConnectorError(error)).toBe(true);
      const wrapped = error as { code: string; vendorCode: string; sqlState: string; cause: unknown };
      expect(wrapped.code).toBe('vendor-error');
      expect(wrapped.vendorCode).toBe(code);
      expect(wrapped.sqlState).toBe(code); // pg sends the SQLSTATE itself
      expect(wrapped.cause).toBeInstanceOf(Error);
      expect(client.released).toBe(true);
      await adapter.close();
    }
  });

  it('wraps non-error throwables without losing the cause', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    client.behavior = () => {
      throw 'plain string boom';
    };
    const error = (await adapter
      .execute(request('SELECT :v', [inBind({ name: 'v', val: 1 })]))
      .catch((caught: unknown) => caught)) as { code: string; vendorCode?: string; cause: unknown };
    expect(error.code).toBe('vendor-error');
    expect(error.vendorCode).toBeUndefined();
    expect(error.cause).toBe('plain string boom');
    await adapter.close();
  });

  it('rejects OUT/INOUT binds as unsupported until P9 (honest, not silent)', async () => {
    const { adapter } = makeAdapter();
    const error = (await adapter
      .execute(request('CALL p(:o)', [{ dir: 'out', val: undefined, typeDerived: false }]))
      .catch((caught: unknown) => caught)) as { code: string };
    expect(error.code).toBe('unsupported-out-param');
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// metadata normalization
// ---------------------------------------------------------------------------

describe('pg adapter: catalog-backed metadata normalization', () => {
  const field = (props: Partial<PgField> & { name: string }): PgField => ({
    tableID: 0,
    columnID: 0,
    dataTypeID: 25,
    dataTypeModifier: -1,
    ...props,
  });

  it('fills dbTypeName/nullable/precision/scale from pg_attribute and caches the probe', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    const idField = field({ name: 'id', tableID: 16384, columnID: 1, dataTypeID: 20 });
    // numeric(12,2): typmod = ((12 << 16) | 2) + 4
    const amountField = field({ name: 'amount', tableID: 16384, columnID: 2, dataTypeID: 1700 });
    client.behavior = (config) => {
      if (config.text.startsWith(CATALOG_PREFIX)) {
        return {
          rows: [
            { attnum: 1, attnotnull: true, typname: 'int8', atttypmod: -1 },
            { attnum: 2, attnotnull: false, typname: 'numeric', atttypmod: 786438 },
          ],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0, fields: [idField, amountField] };
    };
    const first = await adapter.execute(request('SELECT id, amount FROM t WHERE id = :v', [inBind({ name: 'v', val: 1 })]));
    const meta = first.metaData ?? [];
    expect(meta.map((column) => column.name)).toEqual(['id', 'amount']);
    expect(meta[0]).toMatchObject({ dbTypeName: 'int8', nullable: false });
    expect(meta[1]).toMatchObject({ dbTypeName: 'numeric', nullable: true, precision: 12, scale: 2 });
    expect(meta[0]?.vendorType).toBe(idField);
    expect(meta[1]?.vendorType).toBe(amountField);
    // P7: normalized category from the mapping table, vendorValue = raw OID
    expect(meta[0]?.category).toBe('integer');
    expect(meta[1]?.category).toBe('numeric');
    expect(meta[0]?.vendorValue).toBe(20);
    expect(meta[1]?.vendorValue).toBe(1700);
    const probesAfterFirst = client.texts().filter((text) => text.startsWith(CATALOG_PREFIX)).length;
    await adapter.execute(request('SELECT id, amount FROM t WHERE id = :v', [inBind({ name: 'v', val: 2 })]));
    const probesAfterSecond = client.texts().filter((text) => text.startsWith(CATALOG_PREFIX)).length;
    expect(probesAfterFirst).toBe(1);
    expect(probesAfterSecond).toBe(1); // cached: no second probe
    await adapter.close();
  });

  it('expression columns fall back to the OID map and report no nullability', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    client.behavior = () => ({
      rows: [{ c: 1 }],
      rowCount: 1,
      fields: [field({ name: 'c', dataTypeID: 20 })],
    });
    const result = await adapter.execute(request('SELECT COUNT(*) AS c FROM t', [], 'none'));
    const meta = result.metaData ?? [];
    expect(meta[0]).toMatchObject({ name: 'c', dbTypeName: 'int8' });
    expect(meta[0]?.nullable).toBeUndefined();
    await adapter.close();
  });

  it('BigInt policy (offline half): int8 values pass through as driver strings', async () => {
    // The connector never converts numeric values (docs/contract.md BigInt
    // policy): the pg driver's native int8/numeric shape is a string, and
    // the string survives normalization untouched.
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    const bigField = field({ name: 'big', tableID: 16384, columnID: 1, dataTypeID: 20 });
    client.behavior = (config) => {
      if (config.text.startsWith(CATALOG_PREFIX)) {
        return { rows: [{ attnum: 1, attnotnull: false, typname: 'int8', atttypmod: -1 }], rowCount: 1 };
      }
      return { rows: [{ big: '9223372036854775807' }], rowCount: 1, fields: [bigField] };
    };
    const result = await adapter.execute(request('SELECT 9223372036854775807::int8 AS big', [], 'none'));
    expect(result.rows).toEqual([{ big: '9223372036854775807' }]);
    expect(typeof (result.rows?.[0] as { big: unknown }).big).toBe('string');
    expect(result.metaData?.[0]).toMatchObject({ category: 'integer', vendorValue: 20 });
    await adapter.close();
  });

  it('keeps rowCount/rows passthrough and omits rowCount for DDL (null)', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    client.behavior = (config) =>
      config.text.startsWith('CREATE') ? { rows: [], rowCount: null, command: 'CREATE' } : { rows: [{ n: 1 }], rowCount: 1 };
    const ddl = await adapter.execute(request('CREATE TABLE t (id int)', [], 'none'));
    expect(ddl.rowCount).toBeUndefined();
    expect(ddl.rows).toEqual([]);
    expect(ddl.metaData).toBeUndefined();
    const select = await adapter.execute(request('SELECT 1 AS n', [], 'none'));
    expect(select.rowCount).toBe(1);
    expect(select.rows).toEqual([{ n: 1 }]);
    await adapter.close();
  });
});

// ---------------------------------------------------------------------------
// executeMany (roadmap P6): chunked multi-row VALUES + prepared-loop fallback
// ---------------------------------------------------------------------------

/**
 * Emulate pg's binding semantics for `... VALUES (tuple)[, ...]
 * RETURNING b * $k AS scaled` (review N2, dbconn-p6-2026-12-27): pg
 * evaluates the RETURNING body once per inserted row, but every Bind
 * parameter is statement-wide - the body always reads `values[k-1]`,
 * whichever tuple a row came from. The rewriter must therefore never
 * emit a body placeholder: it would read row 0's value for every row
 * while the later rows' values sit unreferenced in the array.
 */
function pgReturningSemantics(config: PgQueryConfig): PgDriverResult {
  if (config.text.startsWith(CATALOG_PREFIX)) return { rows: [], rowCount: 0 };
  const returningAt = config.text.indexOf('RETURNING');
  if (returningAt < 0) return { rows: [], rowCount: 1 };
  const valuesAt = config.text.indexOf('VALUES');
  const tuples =
    (config.text.slice(valuesAt, returningAt).match(/\(\$\d/g) ?? []).length || 1;
  const slot = Number(/\$(\d+)/.exec(config.text.slice(returningAt))?.[1] ?? '0');
  const values = config.values ?? [];
  const rows = Array.from({ length: tuples }, () => ({ scaled: values[slot - 1] }));
  return { rows, rowCount: rows.length };
}

describe('pg adapter: executeMany unified via the core (roadmap P6)', () => {
  it('INSERT lands as ONE multi-row VALUES statement inside BEGIN/COMMIT', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a, :b)', [
      { a: 1, b: 2 },
      { a: 3, b: 4 },
    ]);
    const client = pool.clients[0]!;
    expect(client.texts()).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES ($1, $2), ($3, $4)',
      'COMMIT',
    ]);
    // row-major parameter order matching the renumbered placeholders
    expect(client.calls[1]!.values).toEqual([1, 2, 3, 4]);
    expect(result.rowCount).toBe(1); // fake reports one affected row per statement
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('RETURNING survives the rewrite', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (:a) RETURNING id', [{ a: 1 }, { a: 2 }]);
    expect(pool.clients[0]!.texts()[1]).toBe('INSERT INTO t VALUES ($1), ($2) RETURNING id');
    await adapter.close();
  });

  it('string literals in the tuple are copied byte-exact, only placeholders renumber', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await conn.executeMany("INSERT INTO t VALUES (:a, 'unbalanced ) paren')", [{ a: 1 }, { a: 2 }]);
    expect(pool.clients[0]!.texts()[1]).toBe(
      "INSERT INTO t VALUES ($1, 'unbalanced ) paren'), ($2, 'unbalanced ) paren')",
    );
    expect(pool.clients[0]!.calls[1]!.values).toEqual([1, 2]);
    await adapter.close();
  });

  it('chunkSize splits into one multi-row statement per chunk', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }, { a: 2 }, { a: 3 }], {
      chunkSize: 2,
    });
    expect(pool.clients[0]!.texts()).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES ($1), ($2)',
      'INSERT INTO t VALUES ($1)',
      'COMMIT',
    ]);
    // the remainder chunk is a one-row statement with its own text (and
    // therefore its own prepared name); values show the chunk boundary
    expect(pool.clients[0]!.calls[1]!.values).toEqual([1, 2]);
    expect(pool.clients[0]!.calls[2]!.values).toEqual([3]);
    await adapter.close();
  });

  it('non-INSERT statements take the prepared loop with BEGIN/COMMIT around', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    const result = await conn.executeMany('UPDATE t SET a = :a WHERE b = :b', [
      { a: 1, b: 2 },
      { a: 3, b: 4 },
    ]);
    expect(result.rowCount).toBe(2);
    expect(pool.clients[0]!.texts()).toEqual([
      'BEGIN',
      'UPDATE t SET a = $1 WHERE b = $2',
      'UPDATE t SET a = $1 WHERE b = $2',
      'COMMIT',
    ]);
    await adapter.close();
  });

  it('the loop path aborts at the first failing row and stamps its rowIndex', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    let updates = 0;
    client.behavior = (config) => {
      if (config.text.startsWith('UPDATE')) {
        updates += 1;
        if (updates === 2) throw Object.assign(new Error('dup'), { code: '23505' });
      }
      return { rows: [], rowCount: 1 };
    };
    const conn = createConnection(adapter);
    const error = (await conn
      .executeMany('UPDATE t SET a = :a WHERE b = :b', [
        { a: 1, b: 1 },
        { a: 2, b: 2 },
        { a: 3, b: 3 },
      ])
      .catch((caught: unknown) => caught)) as { code: string; vendorCode: string; rowIndex?: number };
    expect(error.code).toBe('vendor-error');
    expect(error.vendorCode).toBe('23505');
    expect(error.rowIndex).toBe(1); // the loop knows exactly which row failed
    expect(client.texts()).toEqual([
      'BEGIN',
      'UPDATE t SET a = $1 WHERE b = $2',
      'UPDATE t SET a = $1 WHERE b = $2',
      'ROLLBACK',
    ]);
    expect(client.released).toBe(true);
    await adapter.close();
  });

  it('wraps a BEGIN failure on the autocommit path and releases the client (P4R N5)', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    pool.pushClient(client);
    // A dead idle client handed out by the pool dies exactly at BEGIN.
    client.behavior = (config) => {
      if (config.text === 'BEGIN') {
        throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P01' });
      }
      return { rows: [], rowCount: 1 };
    };
    const conn = createConnection(adapter);
    const error = (await conn
      .executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }])
      .catch((caught: unknown) => caught)) as { code: string; vendorCode: string; cause: unknown };
    expect(isConnectorError(error)).toBe(true);
    expect(error.code).toBe('vendor-error');
    expect(error.vendorCode).toBe('57P01');
    expect(error.cause).toBeInstanceOf(Error);
    expect(client.released).toBe(true);
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('empty rows means no roundtrip (JDBC parity)', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a)', []);
    expect(result.rowCount).toBe(0);
    expect(pool.clients).toHaveLength(0);
    await adapter.close();
  });

  it('autoCommit:false joins the held transaction and stays open', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    const result = await conn.executeMany(
      'INSERT INTO t VALUES (:a)',
      [{ a: 1 }, { a: 2 }],
      { autoCommit: false },
    );
    expect(result.rowCount).toBe(1);
    expect(pool.clients[0]!.texts()).toEqual(['BEGIN', 'INSERT INTO t VALUES ($1), ($2)']);
    await adapter.commit();
    expect(pool.clients[0]!.texts().at(-1)).toBe('COMMIT');
    expect(adapter.connectionsInUse()).toBe(0);
    await adapter.close();
  });

  it('respects the int16 Bind limit: chunk math and hard refusal past 65535 params/row', async () => {
    // pure math pins (roadmap section 5 int16 fact)
    expect(PG_MAX_BIND_PARAMS).toBe(65535);
    expect(pgBatchChunkRows(3, undefined)).toBe(21845);
    expect(pgBatchChunkRows(3, 1000)).toBe(1000); // caller may shrink
    expect(pgBatchChunkRows(3, 1_000_000)).toBe(21845); // but never widen
    expect(pgBatchChunkRows(65535, undefined)).toBe(1);
    expect(pgBatchChunkRows(0, undefined)).toBe(Infinity); // static tuple: no parameters

    // a single row beyond the protocol bound: no mechanism can express it
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    const sql = `INSERT INTO t VALUES (${Array.from({ length: 65536 }, () => '?').join(', ')})`;
    const row = Array.from({ length: 65536 }, (_, i) => i);
    await expect(conn.executeMany(sql, [row])).rejects.toMatchObject({
      code: 'batch-parameter-limit',
    });
    expect(pool.clients).toHaveLength(0); // refused before the roundtrip
    await adapter.close();
  });

  it('rejects malformed rows, OUT binds and perRowErrors (matrix: abort-on-first-error)', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await expect(conn.executeMany('INSERT INTO t VALUES (:a)', 'nope' as never)).rejects.toThrowError(TypeError);
    await expect(
      conn.executeMany('CALL p(:o)', [{ o: { val: null, dir: 'out', type: 'number' } }]),
    ).rejects.toMatchObject({ code: 'unsupported-out-param' });
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { perRowErrors: true }),
    ).rejects.toMatchObject({ code: 'unsupported-per-row-errors' });
    expect(pool.clients).toHaveLength(0);
    await adapter.close();
  });

  it('core strictness runs per row before any roundtrip', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await expect(
      conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }, { a: 2, b: 3 }]),
    ).rejects.toThrowError(/missing-placeholder|bind key/);
    expect(pool.clients).toHaveLength(0);
    await adapter.close();
  });

  it('rowByRow escape hatch: single-row executes, no VALUES rewrite, no batch BEGIN', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }, { a: 2 }], { rowByRow: true });
    const texts = pool.clients.flatMap((client) => client.texts());
    expect(texts).toEqual([
      'INSERT INTO t VALUES ($1)',
      'INSERT INTO t VALUES ($1)',
    ]);
    await adapter.close();
  });

  // --- review N2 (dbconn-p6-2026-12-27): RETURNING body placeholders -------

  it('N2: RETURNING body placeholders bind each row own value, never row 0', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    client.behavior = pgReturningSemantics;
    pool.pushClient(client);
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t (a) VALUES (:a) RETURNING b * :f AS scaled', [
      { a: 1, f: 10 },
      { a: 2, f: 20 },
    ]);
    const inserts = client.calls.filter((call) => call.text.includes('INSERT'));
    // What pg would emit for the statement(s) actually issued: every
    // inserted row must see its own f. The multi-row rewrite binds the
    // body to $2 for BOTH rows (10 twice) while row 1's f sits as an
    // unreferenced $4 in the values array.
    const emitted = inserts.flatMap((call) => pgReturningSemantics(call).rows ?? []);
    expect(emitted).toEqual([{ scaled: 10 }, { scaled: 20 }]);
    await adapter.close();
  });

  it('N2: RETURNING body placeholders reroute the batch to the prepared loop', async () => {
    const { adapter, pool } = makeAdapter();
    const conn = createConnection(adapter);
    await conn.executeMany('INSERT INTO t (a) VALUES (:a) RETURNING b * :f AS scaled', [
      { a: 1, f: 10 },
      { a: 2, f: 20 },
    ]);
    const client = pool.clients[0]!;
    expect(client.texts()).toEqual([
      'BEGIN',
      'INSERT INTO t (a) VALUES ($1) RETURNING b * $2 AS scaled',
      'INSERT INTO t (a) VALUES ($1) RETURNING b * $2 AS scaled',
      'COMMIT',
    ]);
    // per-row binding: each execution carries its own f
    expect(client.calls[1]!.values).toEqual([1, 10]);
    expect(client.calls[2]!.values).toEqual([2, 20]);
    await adapter.close();
  });

  it('N2: loop-path RETURNING rows merge into one ResultSet in row order', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    client.behavior = pgReturningSemantics;
    pool.pushClient(client);
    const conn = createConnection(adapter);
    const result = await conn.executeMany(
      'INSERT INTO t (a) VALUES (:a) RETURNING b * :f AS scaled',
      [
        { a: 1, f: 10 },
        { a: 2, f: 20 },
      ],
    );
    expect(result.rows).toEqual([{ scaled: 10 }, { scaled: 20 }]);
    expect(result.rowCount).toBe(2);
    await adapter.close();
  });

  it('N2: multi-row RETURNING rows merge across chunks and the hot path stays single-statement', async () => {
    const { adapter, pool } = makeAdapter();
    const client = new FakeClient();
    let nextId = 1;
    client.behavior = (config) => {
      if (config.text.startsWith(CATALOG_PREFIX)) return { rows: [], rowCount: 0 };
      const returningAt = config.text.indexOf('RETURNING');
      if (returningAt < 0) return { rows: [], rowCount: 1 };
      const tuples = (config.text.slice(0, returningAt).match(/\(\$\d/g) ?? []).length || 1;
      const rows = Array.from({ length: tuples }, () => ({ id: nextId++ }));
      return { rows, rowCount: tuples };
    };
    pool.pushClient(client);
    const conn = createConnection(adapter);
    const result = await conn.executeMany(
      'INSERT INTO t VALUES (:a) RETURNING id',
      [{ a: 1 }, { a: 2 }, { a: 3 }],
      { chunkSize: 2 },
    );
    // hot path pin: no placeholder outside the tuple, so the rewrite
    // must NOT degrade to the loop - still one statement per chunk
    expect(client.texts().filter((text) => text.includes('INSERT'))).toEqual([
      'INSERT INTO t VALUES ($1), ($2) RETURNING id',
      'INSERT INTO t VALUES ($1) RETURNING id',
    ]);
    expect(result.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(result.rowCount).toBe(3);
    await adapter.close();
  });
});
