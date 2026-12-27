import { describe, expect, it } from 'vitest';
import { createConnection } from '../../src/connection';
import { deriveBindType } from '../../src/bind-normalize';
import { MemoryAdapter } from '../harness/memory-adapter';
import type { NormalizedBind } from '../../src/types';

/**
 * execute contract per roadmap 3.1: short form (implicit IN, type from
 * the JS value) and full form (val/dir/type/maxSize/maxArraySize,
 * outBinds), positional and named, all against the in-memory double.
 */

function setup(driver: 'oracle' | 'pg' | 'mariadb' = 'oracle') {
  const adapter = new MemoryAdapter(driver);
  return { adapter, conn: createConnection(adapter) };
}

describe('short form (roadmap 3.1)', () => {
  it('plain values bind implicit IN with the type derived from the JS value', async () => {
    const { adapter, conn } = setup();
    await conn.execute(
      `INSERT INTO countries VALUES (:country_id, :country_name)`,
      { country_id: 90, country_name: 'Tonga' },
    );
    const req = adapter.lastRequest();
    expect(req.bindMode).toBe('named');
    expect(req.binds).toEqual([
      { name: 'country_id', dir: 'in', val: 90, type: 'number', typeDerived: true },
      { name: 'country_name', dir: 'in', val: 'Tonga', type: 'string', typeDerived: true },
    ]);
  });

  it('positional short form fills ? placeholders in order', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (?, ?)`, [1, 'a']);
    const req = adapter.lastRequest();
    expect(req.bindMode).toBe('positional');
    expect(req.binds.map((b) => [b.index, b.val])).toEqual([[0, 1], [1, 'a']]);
  });

  it('numeric :n and dollar $n map values by 1-based index', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (:2, :1)`, ['first', 'second']);
    const req = adapter.lastRequest();
    expect(req.binds[0]?.val).toBe('first'); // slot 0 <- value 1
    expect(req.binds[1]?.val).toBe('second');
  });

  it('null binds pass through with no derived type', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (:x)`, { x: null });
    const bind = adapter.lastRequest().binds[0] as NormalizedBind;
    expect(bind.val).toBeNull();
    expect(bind.type).toBeUndefined();
    expect(bind.typeDerived).toBe(false);
  });
});

describe('full form (roadmap 3.1)', () => {
  it('the roadmap example normalizes exactly', async () => {
    const { adapter, conn } = setup();
    const res = await conn.execute(`BEGIN testproc(:i, :io, :o); END;`, {
      i: 'Chris',
      io: { val: 'Jones', dir: 'inout' },
      o: { dir: 'out', type: 'number' },
    });
    const req = adapter.lastRequest();
    expect(req.binds).toEqual([
      { name: 'i', dir: 'in', val: 'Chris', type: 'string', typeDerived: true },
      { name: 'io', dir: 'inout', val: 'Jones', type: 'string', typeDerived: true },
      { name: 'o', dir: 'out', val: undefined, type: 'number', typeDerived: false },
    ]);
    // Double echo: INOUT appends "!", pure OUT is deterministic.
    expect(res.outBinds).toEqual({ io: 'Jones!', o: 'OUT:o' });
  });

  it('maxSize and maxArraySize reach the adapter untouched', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`BEGIN p(:o); END;`, {
      o: { dir: 'out', type: 'string', maxSize: 4000, maxArraySize: 10 },
    });
    const bind = adapter.lastRequest().binds[0] as NormalizedBind;
    expect(bind.maxSize).toBe(4000);
    expect(bind.maxArraySize).toBe(10);
  });

  it('OUT binds without declared type surface a warning, not a surprise (roadmap 3.1)', async () => {
    const { adapter, conn } = setup();
    const warnings: string[] = [];
    conn.on('warning', (w) => warnings.push(w.code));
    await conn.execute(`BEGIN p(:o); END;`, { o: { dir: 'out' } });
    expect(warnings).toContain('out-default-type');
    expect(adapter.roundtripCount).toBe(1);
  });

  it('typed string OUT without maxSize warns about the vendor size default', async () => {
    const { conn } = setup();
    const warnings: string[] = [];
    conn.on('warning', (w) => warnings.push(w.code));
    await conn.execute(`BEGIN p(:o); END;`, { o: { dir: 'out', type: 'string' } });
    expect(warnings).toContain('out-default-size');
  });

  it('plain objects are BindSpecs; JSON values need { val: ... } (documented rule)', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (:doc)`, { doc: { val: { a: 1 } } });
    const bind = adapter.lastRequest().binds[0] as NormalizedBind;
    expect(bind.val).toEqual({ a: 1 });
    expect(bind.type).toBe('object');
  });
});

describe('result normalization', () => {
  it('outBinds is always present when OUT binds were requested', async () => {
    const adapter = new MemoryAdapter('oracle', {
      outBinds: true,
      outBindsEmulated: false,
      packages: true,
      packageIntrospection: false,
      perRowBatchErrors: true,
      batchAbortOnFirstError: false,
      batchMechanism: 'native-batch',
      connectionTagging: false,
      namedBinds: true,
      savepoints: true,
      isolationLevels: ['read-committed', 'serializable'],
    });
    adapter.behavior = () => ({ rowCount: 1 }); // adapter forgot outBinds (no echo)
    const conn = createConnection(adapter);
    const res = await conn.execute(`BEGIN p(:o); END;`, { o: { dir: 'out', type: 'number' } });
    expect(res.outBinds).toEqual({});
  });

  it('rows, rowCount and metaData pass through', async () => {
    const adapter = new MemoryAdapter();
    adapter.behavior = {
      rows: [[1, 'a']],
      rowCount: 1,
      metaData: [{ name: 'ID', dbTypeName: 'NUMBER', category: 'integer' }],
    };
    const conn = createConnection(adapter);
    const res = await conn.execute(`SELECT id, name FROM t WHERE id = :id`, { id: 1 });
    expect(res.rows).toEqual([[1, 'a']]);
    expect(res.metaData?.[0]?.name).toBe('ID');
  });
});

describe('resolved options reach the adapter', () => {
  it('autoCommit defaults to true (unified JDBC-style default)', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (:x)`, { x: 1 });
    expect(adapter.lastRequest().autoCommit).toBe(true);
  });

  it('explicit autoCommit false travels to the adapter', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (:x)`, { x: 1 }, { autoCommit: false });
    expect(adapter.lastRequest().autoCommit).toBe(false);
  });

  it('sql text is never rewritten (roadmap 4)', async () => {
    const { adapter, conn } = setup();
    const sql = `SELECT "MixedCase", 'text' FROM t /* keep */ WHERE id = :id`;
    await conn.execute(sql, { id: 1 });
    expect(adapter.lastRequest().sql).toBe(sql);
  });
});

describe('close', () => {
  it('delegates to the adapter and clears listeners', async () => {
    const adapter = new MemoryAdapter();
    const conn = createConnection(adapter);
    let fired = 0;
    conn.on('after-execute', () => (fired += 1));
    await conn.execute(`SELECT 1`);
    expect(fired).toBe(1);
    await conn.close();
    expect(adapter.closed).toBe(1);
    // Listeners registered before close are gone afterwards.
    await conn.execute(`SELECT 1`);
    expect(fired).toBe(1);
  });
});

describe('deriveBindType', () => {
  it('covers the JS value vocabulary', () => {
    expect(deriveBindType(1)).toBe('number');
    expect(deriveBindType(1n)).toBe('bigint');
    expect(deriveBindType('s')).toBe('string');
    expect(deriveBindType(true)).toBe('boolean');
    expect(deriveBindType(new Date())).toBe('date');
    expect(deriveBindType(new Uint8Array(2))).toBe('binary');
    expect(deriveBindType(Buffer.from('x'))).toBe('binary');
    expect(deriveBindType([1, 2])).toBe('array');
    expect(deriveBindType({ a: 1 })).toBe('object');
    expect(deriveBindType(null)).toBeUndefined();
    expect(deriveBindType(undefined)).toBeUndefined();
  });

  it('rejects unbindable JS values', () => {
    expect(() => deriveBindType(() => 0)).toThrow(TypeError);
    expect(() => deriveBindType(Symbol('s'))).toThrow(TypeError);
  });
});
