import { describe, expect, it } from 'vitest';
import { createConnection } from '../../src/connection';
import { MemoryAdapter } from '../harness/memory-adapter';
import type { AfterExecuteEvent, BeforeExecuteEvent, ExecuteErrorEvent } from '../../src/events';

/**
 * Event hooks are the seam (roadmap 4): before/after/error per execution
 * with masked SQL, duration and rowCount. The unit test COUNTS the hooks
 * (acceptance criterion 5) and proves bind values never leak.
 */

function countingSetup(driver: 'oracle' | 'pg' | 'mariadb' = 'oracle') {
  const adapter = new MemoryAdapter(driver);
  const conn = createConnection(adapter);
  const counts = { before: 0, after: 0, error: 0, warning: 0 };
  conn.on('before-execute', () => (counts.before += 1));
  conn.on('after-execute', () => (counts.after += 1));
  conn.on('error', () => (counts.error += 1));
  conn.on('warning', () => (counts.warning += 1));
  return { adapter, conn, counts };
}

describe('hook counting', () => {
  it('successful execution: exactly one before and after, no error', async () => {
    const { conn, counts } = countingSetup();
    await conn.execute(`SELECT * FROM t WHERE id = :id`, { id: 1 });
    expect(counts).toEqual({ before: 1, after: 1, error: 0, warning: 0 });
  });

  it('adapter failure: before fires, after does not, error fires once', async () => {
    const { adapter, conn, counts } = countingSetup();
    adapter.failWith = new Error('ORA-00942: table or view does not exist');
    await expect(conn.execute(`SELECT * FROM nope`, { })).rejects.toThrow();
    expect(counts).toEqual({ before: 1, after: 0, error: 1, warning: 0 });
  });

  it('strictness failure: error fires WITHOUT before (pre-roundtrip, roadmap 3.2)', async () => {
    const { adapter, conn, counts } = countingSetup();
    await expect(conn.execute(`SELECT * FROM t WHERE id = :id`)).rejects.toThrow();
    expect(counts).toEqual({ before: 0, after: 0, error: 1, warning: 0 });
    expect(adapter.roundtripCount).toBe(0);
  });

  it('ten executions, ten of each hook (counting over two calls)', async () => {
    const { conn, counts } = countingSetup();
    for (let i = 0; i < 5; i += 1) await conn.execute(`SELECT :n FROM dual`, { n: i });
    for (let i = 0; i < 5; i += 1) {
      await conn.execute(`SELECT :n FROM dual`, { n: i }).catch(() => undefined);
    }
    expect(counts.before).toBe(10);
    expect(counts.after).toBe(10);
    expect(counts.error).toBe(0);
  });
});

describe('payload content', () => {
  it('before carries masked SQL, mode and bind count; after carries duration and rowCount', async () => {
    const adapter = new MemoryAdapter();
    adapter.behavior = { rowCount: 42 };
    const conn = createConnection(adapter);
    const before: BeforeExecuteEvent[] = [];
    const after: AfterExecuteEvent[] = [];
    conn.on('before-execute', (e) => before.push(e));
    conn.on('after-execute', (e) => after.push(e));
    await conn.execute(`INSERT INTO t VALUES ('hunter2', :id)`, { id: 7 });
    expect(before).toHaveLength(1);
    expect(before[0]?.maskedSql).toBe(`INSERT INTO t VALUES ('\u2026', :id)`);
    expect(before[0]?.bindMode).toBe('named');
    expect(before[0]?.bindCount).toBe(1);
    expect(before[0]?.hasOutBinds).toBe(false);
    expect(after[0]?.rowCount).toBe(42);
    expect(after[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('bind values never appear in any payload (data protection, roadmap 4)', async () => {
    const adapter = new MemoryAdapter();
    const conn = createConnection(adapter);
    const seen: unknown[] = [];
    for (const event of ['before-execute', 'after-execute', 'error', 'warning'] as const) {
      conn.on(event, (payload) => seen.push(payload));
    }
    await conn.execute(`INSERT INTO t VALUES (:ssn)`, { ssn: 'SSN-123-45-6789' });
    const serialized = JSON.stringify(seen);
    expect(serialized).not.toContain('SSN-123-45-6789');
    expect(serialized).not.toContain('123-45');
  });

  it('error payload carries the wrapped ConnectorError', async () => {
    const adapter = new MemoryAdapter();
    adapter.failWith = Object.assign(new Error('duplicate key'), { code: '23505' });
    const conn = createConnection(adapter);
    const errors: ExecuteErrorEvent[] = [];
    conn.on('error', (e) => errors.push(e));
    await conn.execute(`INSERT INTO t VALUES (:x)`, { x: 1 }).catch(() => undefined);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error.code).toBe('vendor-error');
    expect(errors[0]?.error.vendorCode).toBe('23505');
    expect(errors[0]?.maskedSql).toContain(':x');
    expect(errors[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('listener management', () => {
  it('unsubscribe stops delivery', async () => {
    const { conn } = countingSetup();
    let hits = 0;
    const off = conn.on('after-execute', () => (hits += 1));
    await conn.execute(`SELECT 1`);
    off();
    await conn.execute(`SELECT 1`);
    expect(hits).toBe(1);
  });

  it('a throwing listener never breaks the execution', async () => {
    const { conn, counts } = countingSetup();
    conn.on('before-execute', () => {
      throw new Error('listener exploded');
    });
    const result = await conn.execute(`SELECT 1`);
    expect(result).toBeDefined();
    expect(counts.after).toBe(1);
  });

  it('multiple listeners all fire', async () => {
    const { conn } = countingSetup();
    let extra = 0;
    conn.on('before-execute', () => (extra += 1));
    conn.on('before-execute', () => (extra += 1));
    await conn.execute(`SELECT 1`);
    expect(extra).toBe(2);
  });
});
