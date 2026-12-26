import { describe, expect, it } from 'vitest';
import { createConnection } from '../../src/connection';
import { MemoryAdapter } from '../harness/memory-adapter';

/**
 * vendorOptions passthrough (roadmap 4, point 7): "pass through
 * unfiltered. The connector never invents lowest-common-denominator
 * knobs". The double records object identity; the semantics themselves
 * are documented in docs/events-and-vendor-options.md.
 */

function setup() {
  const adapter = new MemoryAdapter('oracle');
  return { adapter, conn: createConnection(adapter) };
}

describe('vendorOptions passthrough', () => {
  it('the adapter receives the SAME object reference the caller passed', async () => {
    const { adapter, conn } = setup();
    const vendorOptions = { callTimeout: 5000, engine: 'DBMS_PARALLEL' };
    await conn.execute(`BEGIN p(:x); END;`, { x: 1 }, { vendorOptions });
    expect(adapter.lastRequest().vendorOptions).toBe(vendorOptions);
  });

  it('nothing is filtered, renamed or defaulted: exotic vendor knobs survive', async () => {
    const { adapter, conn } = setup();
    const vendorOptions = {
      multipleStatements: true,
      sessionVariables: 'sql_mode=ANSI_QUOTES',
      totallyUnknownKnob: { nested: [1, 2, 3] },
    };
    await conn.execute(`SELECT 1`, undefined, { vendorOptions });
    expect(adapter.lastRequest().vendorOptions).toEqual(vendorOptions);
    expect(Object.keys(adapter.lastRequest().vendorOptions ?? {})).toEqual([
      'multipleStatements',
      'sessionVariables',
      'totallyUnknownKnob',
    ]);
  });

  it('the connector does not mutate the caller object', async () => {
    const { adapter, conn } = setup();
    const vendorOptions = { keep: 'me' };
    await conn.execute(`SELECT 1`, undefined, { vendorOptions });
    expect(vendorOptions).toEqual({ keep: 'me' });
    expect(Object.getOwnPropertyNames(vendorOptions)).toEqual(['keep']);
    expect(adapter.calls[0]?.vendorOptionsRef).toBe(vendorOptions);
  });

  it('absent vendorOptions stay absent (undefined, not {})', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`SELECT 1`);
    expect(adapter.lastRequest().vendorOptions).toBeUndefined();
  });

  it('core-owned options are separated: extraBinds/autoCommit never leak into vendorOptions', async () => {
    const { adapter, conn } = setup();
    await conn.execute(
      `INSERT INTO t VALUES (:x)`,
      { x: 1 },
      { autoCommit: false, extraBinds: 'ignore', vendorOptions: { callTimeout: 1 } },
    );
    const req = adapter.lastRequest();
    expect(req.autoCommit).toBe(false);
    expect(req.vendorOptions).toEqual({ callTimeout: 1 });
    expect(req.vendorOptions).not.toHaveProperty('extraBinds');
    expect(req.vendorOptions).not.toHaveProperty('autoCommit');
  });
});
