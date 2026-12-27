/**
 * Unified `executeMany` (roadmap P6, docs/contract.md) - offline core
 * contract tests against the MemoryAdapter double for all three pinned
 * drivers. The mechanism itself is proven per adapter in
 * tests/unit/{oracle,mariadb,pg}-adapter.test.ts; this suite pins what
 * the CORE owns: per-row strictness before any roundtrip, capability
 * routing (perRowBatchErrors, outBinds, batch primitive presence),
 * chunking, the rowByRow escape hatch and the unified result/error shape.
 */
import { describe, expect, it } from 'vitest';
import { chunkRows } from '../../src/batch';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { createConnection } from '../../src/connection';
import { ConnectorError } from '../../src/errors';
import { MemoryAdapter } from '../harness/memory-adapter';

describe('chunkRows (core chunking policy)', () => {
  it('undefined or oversized chunkSize keeps one chunk (single vendor call)', () => {
    expect(chunkRows([1, 2, 3], undefined)).toEqual([[1, 2, 3]]);
    expect(chunkRows([1, 2, 3], 3)).toEqual([[1, 2, 3]]);
    expect(chunkRows([1, 2, 3], 9)).toEqual([[1, 2, 3]]);
  });

  it('splits evenly and keeps the remainder', () => {
    expect(chunkRows([1, 2, 3, 4], 2)).toEqual([[1, 2], [3, 4]]);
    expect(chunkRows([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe('executeMany core contract (MemoryAdapter, all three drivers)', () => {
  for (const driver of ['oracle', 'pg', 'mariadb'] as const) {
    it(`${driver}: normalized rows arrive at the primitive, result passes through`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const result = await conn.executeMany('INSERT INTO t VALUES (:a, :b)', [
        { a: 1, b: 2 },
        { a: 3, b: 4 },
      ]);
      expect(adapter.batchCalls).toHaveLength(1);
      const request = adapter.batchCalls[0]!.request;
      expect(request.bindMode).toBe('named');
      expect(request.rows).toHaveLength(2);
      expect(request.rows[0]!.map((bind) => [bind.name, bind.val])).toEqual([
        ['a', 1],
        ['b', 2],
      ]);
      expect(request.autoCommit).toBe(true);
      expect(request.perRowErrors).toBe(false);
      expect(result.rowCount).toBe(2);
      expect(result.dmlRowCounts).toEqual([1, 1]);
    });

    it(`${driver}: chunkSize reaches the primitive and the double chunks roundtrips`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      await conn.executeMany(
        'INSERT INTO t VALUES (:a)',
        [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }, { a: 5 }],
        { chunkSize: 2 },
      );
      expect(adapter.batchCalls).toHaveLength(1);
      expect(adapter.batchCalls[0]!.chunks).toBe(3);
      expect(adapter.batchCalls[0]!.request.chunkSize).toBe(2);
    });

    it(`${driver}: empty batch short-circuits without roundtrip and without events`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const events: string[] = [];
      conn.on('before-execute', () => events.push('before'));
      conn.on('after-execute', () => events.push('after'));
      const result = await conn.executeMany('INSERT INTO t VALUES (:a)', []);
      expect(result).toEqual({ rowCount: 0 });
      expect(adapter.batchCalls).toHaveLength(0);
      expect(adapter.calls).toHaveLength(0);
      expect(events).toEqual([]);
    });

    it(`${driver}: every row is checked strictly BEFORE the primitive sees anything`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      await expect(
        conn.executeMany('INSERT INTO t VALUES (:a, :b)', [
          { a: 1, b: 2 },
          { a: 3 }, // :b missing - rejected before any roundtrip
        ]),
      ).rejects.toMatchObject({ name: 'ConnectorContractError', code: 'unknown-placeholder' });
      expect(adapter.batchCalls).toHaveLength(0);
    });

    it(`${driver}: vendor failures from the primitive cross the seam as ConnectorError`, async () => {
      const adapter = new MemoryAdapter(driver);
      adapter.batchFailWith = new Error(`${driver} bulk died`);
      const conn = createConnection(adapter);
      const error = await conn
        .executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }])
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConnectorError);
      expect((error as ConnectorError).code).toBe('vendor-error');
    });

    it(`${driver}: rowByRow runs the normal execute path and stamps the abort row`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const result = await conn.executeMany(
        'INSERT INTO t VALUES (:a)',
        [{ a: 1 }, { a: 2 }],
        { rowByRow: true },
      );
      expect(adapter.batchCalls).toHaveLength(0);
      expect(adapter.calls).toHaveLength(2);
      expect(result.rowCount).toBe(0); // double's default execute reports rowCount 0
      expect(result.dmlRowCounts).toEqual([0, 0]);

      let roundtrips = 0;
      adapter.behavior = () => {
        roundtrips += 1;
        if (roundtrips === 2) throw new ConnectorError('vendor-error', 'second row dies');
        return { rowCount: 1 };
      };
      const error = await conn
        .executeMany('INSERT INTO t VALUES (:a)', [{ a: 3 }, { a: 4 }], { rowByRow: true })
        .then(() => undefined, (caught: unknown) => caught);
      expect((error as ConnectorError).code).toBe('vendor-error');
      expect((error as ConnectorError).rowIndex).toBe(1);
    });

    it(`${driver}: rowByRow merges the per-row result rows into one ResultSet (review N2)`, async () => {
      const adapter = new MemoryAdapter(driver);
      adapter.behavior = (request) => ({
        rowCount: 1,
        rows: [{ v: request.binds[0]!.val }],
      });
      const conn = createConnection(adapter);
      const result = await conn.executeMany(
        'INSERT INTO t VALUES (:a) RETURNING v',
        [{ a: 1 }, { a: 2 }],
        { rowByRow: true },
      );
      expect(result.rowCount).toBe(2);
      expect(result.rows).toEqual([{ v: 1 }, { v: 2 }]);
    });

    it(`${driver}: an adapter without a batch primitive refuses instead of degrading`, async () => {
      const adapter = new MemoryAdapter(driver);
      adapter.provideBatch = false;
      const conn = createConnection(adapter);
      await expect(conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }])).rejects.toMatchObject({
        code: 'batch-unsupported',
      });
      expect(adapter.calls).toHaveLength(0); // refusal, not a silent loop
    });

    it(`${driver}: perRowErrors follows the capability matrix, never the option alone`, async () => {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      if (adapter.capabilities.perRowBatchErrors) {
        await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { perRowErrors: true });
        expect(adapter.batchCalls[0]!.request.perRowErrors).toBe(true);
      } else {
        await expect(
          conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { perRowErrors: true }),
        ).rejects.toMatchObject({ code: 'unsupported-per-row-errors' });
        expect(adapter.batchCalls).toHaveLength(0);
      }
    });
  }

  it('OUT binds on a driver without outBinds capability refuse before the roundtrip', async () => {
    // the v1 matrix pins outBinds true for all three drivers (pg and
    // mariadb emulated), so the refusal path is proven with a custom
    // capability entry - exactly how a future no-OUT driver arrives
    const adapter = new MemoryAdapter('noout', {
      ...CAPABILITY_MATRIX.oracle,
      outBinds: false,
      outBindsEmulated: false,
    });
    const conn = createConnection(adapter);
    await expect(
      conn.executeMany('CALL p(:o)', [{ o: { val: null, dir: 'out', type: 'number' } }]),
    ).rejects.toMatchObject({ code: 'unsupported-out-param' });
    expect(adapter.batchCalls).toHaveLength(0);
  });

  it('emulated OUT drivers get exactly one out-binds-emulated warning per call', async () => {
    const adapter = new MemoryAdapter('pg'); // pg matrix: outBindsEmulated = true
    const conn = createConnection(adapter);
    const warnings: string[] = [];
    conn.on('warning', (event) => warnings.push(event.code));
    await conn.executeMany('CALL p(:o)', [
      { o: { val: null, dir: 'out', type: 'number' } },
      { o: { val: null, dir: 'out', type: 'number' } },
    ]);
    expect(warnings).toEqual(['out-binds-emulated']);
  });

  it('rows and metaData of the batch primitive reach the ExecuteManyResult (review N2)', async () => {
    const adapter = new MemoryAdapter('pg');
    adapter.batchBehavior = (request) => ({
      rowCount: request.rows.length,
      rows: request.rows.map((row) => ({ id: row[0]!.val })),
      metaData: [{ name: 'id', dbTypeName: 'int4', category: 'integer' }],
    });
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a) RETURNING id', [
      { a: 1 },
      { a: 2 },
    ]);
    expect(result.rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result.metaData).toEqual([{ name: 'id', dbTypeName: 'int4', category: 'integer' }]);
  });

  it('native-batch primitives without rows keep the batch result rows-free', async () => {
    const adapter = new MemoryAdapter('oracle'); // default batchBehavior: no rows
    const conn = createConnection(adapter);
    const result = await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }]);
    expect(result.rowCount).toBe(1);
    expect('rows' in result).toBe(false);
    expect('metaData' in result).toBe(false);
  });

  it('vendorOptions travel to the primitive untouched (roadmap rule 6)', async () => {
    const adapter = new MemoryAdapter('oracle');
    const conn = createConnection(adapter);
    const vendorOptions = { tag: 'p6-core' };
    await conn.executeMany('INSERT INTO t VALUES (:a)', [{ a: 1 }], { vendorOptions });
    expect(adapter.batchCalls[0]!.vendorOptionsRef).toBe(vendorOptions);
  });
});
