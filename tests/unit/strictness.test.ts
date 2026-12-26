import { describe, expect, it } from 'vitest';
import { ConnectorContractError, isConnectorError } from '../../src/errors';
import { createConnection } from '../../src/connection';
import { MemoryAdapter } from '../harness/memory-adapter';

/**
 * Roadmap 3.2: every strictness check runs vendor-neutral BEFORE the
 * roundtrip and raises its family code. Each check gets its own test;
 * every negative case asserts ZERO roundtrips, the positive case asserts
 * one roundtrip happened (acceptance criterion 2).
 */

function setup(driver: 'oracle' | 'pg' | 'mariadb' = 'oracle') {
  const adapter = new MemoryAdapter(driver);
  return { adapter, conn: createConnection(adapter) };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<ConnectorContractError> {
  try {
    await promise;
  } catch (error) {
    expect(isConnectorError(error), `expected ConnectorError, got ${String(error)}`).toBe(true);
    expect((error as ConnectorContractError).code).toBe(code);
    expect(error).toBeInstanceOf(ConnectorContractError);
    return error as ConnectorContractError;
  }
  throw new Error(`expected rejection with code ${code}, promise resolved`);
}

describe('strictness: placeholder without value -> unknown-placeholder', () => {
  it('named placeholder missing in the bind object, no roundtrip', async () => {
    const { adapter, conn } = setup();
    const err = await expectCode(
      conn.execute(`INSERT INTO c VALUES (:country_id, :country_name)`, { country_id: 90 }),
      'unknown-placeholder',
    );
    expect(err.message).toContain(':country_name');
    expect(adapter.roundtripCount).toBe(0);
  });

  it('named statement executed without any binds, no roundtrip', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`SELECT * FROM t WHERE id = :id`), 'unknown-placeholder');
    expect(adapter.roundtripCount).toBe(0);
  });

  it('positional: fewer values than placeholders, no roundtrip', async () => {
    const { adapter, conn } = setup();
    await expectCode(
      conn.execute(`INSERT INTO t VALUES (?, ?)`, ['only-one']),
      'unknown-placeholder',
    );
    expect(adapter.roundtripCount).toBe(0);
  });

  it('positional numeric: value for the highest index missing, no roundtrip', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`INSERT INTO t VALUES (:1, :2)`, [1]), 'unknown-placeholder');
    expect(adapter.roundtripCount).toBe(0);
  });
});

describe('strictness: bind key without placeholder -> missing-placeholder', () => {
  it('extra named key errors by default, no roundtrip', async () => {
    const { adapter, conn } = setup();
    const err = await expectCode(
      conn.execute(`INSERT INTO c VALUES (:country_id)`, { country_id: 90, country_nmae: 'Tonga' }),
      'missing-placeholder',
    );
    expect(err.message).toContain('country_nmae');
    expect(adapter.roundtripCount).toBe(0);
  });

  it('statement without placeholders plus named binds errors, no roundtrip', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`SELECT 1 FROM dual`, { unused: 1 }), 'missing-placeholder');
    expect(adapter.roundtripCount).toBe(0);
  });

  it("extraBinds: 'ignore' drops surplus keys and DOES roundtrip (escape hatch)", async () => {
    const { adapter, conn } = setup();
    const warnings: string[] = [];
    conn.on('warning', (w) => warnings.push(w.code));
    await conn.execute(`INSERT INTO c VALUES (:country_id)`, { country_id: 90, typo: 'x' }, {
      extraBinds: 'ignore',
    });
    expect(adapter.roundtripCount).toBe(1);
    expect(adapter.lastRequest().binds.map((b) => b.name)).toEqual(['country_id']);
    expect(warnings).toContain('extra-binds-ignored');
  });
});

describe('strictness: too many values -> extra-bind-value', () => {
  it('surplus positional values error by default, no roundtrip', async () => {
    const { adapter, conn } = setup();
    const err = await expectCode(
      conn.execute(`INSERT INTO t VALUES (?)`, [1, 2]),
      'extra-bind-value',
    );
    expect(err.message).toContain('too many values');
    expect(adapter.roundtripCount).toBe(0);
  });

  it("extraBinds: 'ignore' drops surplus values and roundtrips", async () => {
    const { adapter, conn } = setup();
    await conn.execute(`INSERT INTO t VALUES (?)`, [1, 2], { extraBinds: 'ignore' });
    expect(adapter.roundtripCount).toBe(1);
    expect(adapter.lastRequest().binds).toHaveLength(1);
  });
});

describe('strictness: mixed bind modes -> mixed-bind-modes (NJS-055)', () => {
  it('named placeholders with a positional bind array', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`WHERE x = :name`, [1]), 'mixed-bind-modes');
    expect(adapter.roundtripCount).toBe(0);
  });

  it('positional placeholders with a named bind object', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`WHERE x = ?`, { name: 1 }), 'mixed-bind-modes');
    expect(adapter.roundtripCount).toBe(0);
  });

  it(':name and ? in one statement', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`WHERE a = :a AND b = ?`, { a: 1 }), 'mixed-bind-modes');
    expect(adapter.roundtripCount).toBe(0);
  });

  it(':name and $n in one statement (roadmap 3.3 pg rejection)', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`WHERE a = :a AND b = $1`, { a: 1 }), 'mixed-bind-modes');
    expect(adapter.roundtripCount).toBe(0);
  });

  it('? and $n in one statement', async () => {
    const { adapter, conn } = setup();
    await expectCode(conn.execute(`WHERE a = ? AND b = $1`, [1]), 'mixed-bind-modes');
    expect(adapter.roundtripCount).toBe(0);
  });
});

describe('strictness: positive case', () => {
  it('a fully valid call triggers exactly one roundtrip', async () => {
    const { adapter, conn } = setup();
    const result = await conn.execute(
      `INSERT INTO countries VALUES (:country_id, :country_name)`,
      { country_id: 90, country_name: 'Tonga' },
    );
    expect(adapter.roundtripCount).toBe(1);
    expect(result).toBeDefined();
    expect(adapter.lastRequest().sql).toBe(
      `INSERT INTO countries VALUES (:country_id, :country_name)`,
    );
  });

  it('statement without placeholders and without binds roundtrips', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`SELECT 1 FROM dual`);
    expect(adapter.roundtripCount).toBe(1);
    expect(adapter.lastRequest().bindMode).toBe('none');
  });

  it('repeated placeholder with one bind entry is valid (roadmap 3.1)', async () => {
    const { adapter, conn } = setup();
    await conn.execute(`WHERE a = :v OR b = :v`, { v: 7 });
    expect(adapter.lastRequest().binds).toHaveLength(1);
    expect(adapter.lastRequest().binds[0]?.type).toBe('number');
  });
});

describe('strictness: argument shape errors are TypeErrors (not family codes)', () => {
  it('empty sql', async () => {
    const { conn } = setup();
    await expect(conn.execute('')).rejects.toThrow(TypeError);
  });

  it('primitive binds', async () => {
    const { conn } = setup();
    await expect(conn.execute(`SELECT 1`, 'nope' as unknown as undefined)).rejects.toThrow(TypeError);
  });

  it('unknown BindSpec property (typo guard, roadmap 3.1)', async () => {
    const { conn } = setup();
    await expect(
      conn.execute(`WHERE x = :x`, { x: { dirr: 'out' } }),
    ).rejects.toThrow(/unknown BindSpec property "dirr"/);
  });

  it('invalid dir / maxSize / maxArraySize / type', async () => {
    const { conn } = setup();
    await expect(conn.execute(`WHERE x = :x`, { x: { val: 1, dir: 'sideways' } })).rejects.toThrow(TypeError);
    await expect(conn.execute(`WHERE x = :x`, { x: { val: 1, maxSize: 0 } })).rejects.toThrow(TypeError);
    await expect(conn.execute(`WHERE x = :x`, { x: { val: 1, maxArraySize: 1.5 } })).rejects.toThrow(TypeError);
    await expect(conn.execute(`WHERE x = :x`, { x: { val: 1, type: '' } })).rejects.toThrow(TypeError);
  });

  it('invalid extraBinds policy', async () => {
    const { conn } = setup();
    await expect(
      conn.execute(`SELECT 1`, undefined, { extraBinds: 'maybe' as 'error' }),
    ).rejects.toThrow(TypeError);
  });
});
