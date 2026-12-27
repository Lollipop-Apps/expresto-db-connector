import { describe, expect, it } from 'vitest';
import { CAPABILITY_MATRIX, getCapabilities } from '../../src/capabilities';
import { ConnectorContractError } from '../../src/errors';
import { createConnection } from '../../src/connection';
import { MemoryAdapter } from '../harness/memory-adapter';
import type { Capabilities } from '../../src/types';

/**
 * Capability model (roadmap section 1: finalized BEFORE the first
 * adapter). The matrix is pinned here; docs/capabilities.md mirrors it,
 * and the API refuses/explains non-capabilities instead of staying
 * silent (acceptance criterion 4).
 */

const ORACLE: Capabilities = {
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
};

const MARIADB: Capabilities = {
  outBinds: true,
  outBindsEmulated: true,
  packages: false,
  packageIntrospection: false,
  perRowBatchErrors: false,
  batchAbortOnFirstError: true,
  batchMechanism: 'native-batch',
  connectionTagging: false,
  namedBinds: true,
  savepoints: true,
  isolationLevels: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'],
};

const PG: Capabilities = {
  outBinds: true,
  outBindsEmulated: true,
  packages: false,
  packageIntrospection: false,
  perRowBatchErrors: false,
  batchAbortOnFirstError: true,
  batchMechanism: 'multi-row-values',
  connectionTagging: false,
  namedBinds: false,
  savepoints: true,
  isolationLevels: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'],
};

describe('capability matrix (roadmap 2 driver analysis, pinned)', () => {
  it('oracle matches the reference API analysis', () => {
    expect(CAPABILITY_MATRIX.oracle).toEqual(ORACLE);
  });

  it('mariadb matches the analysis (native batch aborts on first error, OUT emulated)', () => {
    expect(CAPABILITY_MATRIX.mariadb).toEqual(MARIADB);
  });

  it('pg matches the analysis (no native batch, no native named binds, OUT emulated)', () => {
    expect(CAPABILITY_MATRIX.pg).toEqual(PG);
  });

  it('getCapabilities is the frozen lookup by driver id', () => {
    expect(getCapabilities('oracle')).toBe(CAPABILITY_MATRIX.oracle);
    expect(getCapabilities('pg')).toBe(CAPABILITY_MATRIX.pg);
    expect(getCapabilities('mariadb')).toBe(CAPABILITY_MATRIX.mariadb);
  });

  it('unknown drivers are refused with guidance (fourth vendor must extend the matrix)', () => {
    expect(() => getCapabilities('mssql')).toThrow(/unknown driver "mssql"/);
    expect(() => getCapabilities('mssql')).toThrow(/capability matrix/);
  });

  it('emulation flags are coherent: emulated OUT still delivers outBinds', () => {
    for (const caps of Object.values(CAPABILITY_MATRIX)) {
      if (caps.outBindsEmulated) expect(caps.outBinds).toBe(true);
      if (caps.perRowBatchErrors) expect(caps.batchAbortOnFirstError).toBe(false);
      if (!caps.packages) expect(caps.packageIntrospection).toBe(false);
    }
  });
});

describe('API refuses and explains non-capabilities', () => {
  const NO_OUT: Capabilities = {
    outBinds: false,
    outBindsEmulated: false,
    packages: false,
    packageIntrospection: false,
    perRowBatchErrors: false,
    batchAbortOnFirstError: true,
    batchMechanism: 'prepared-loop',
    connectionTagging: false,
    namedBinds: true,
    savepoints: true,
    isolationLevels: [],
  };

  it('OUT bind on a driver without the capability: unsupported-out-param, zero roundtrips', async () => {
    const adapter = new MemoryAdapter('somedb', NO_OUT);
    const conn = createConnection(adapter);
    const error = await conn
      .execute(`BEGIN p(:i, :o); END;`, { i: 1, o: { dir: 'out', type: 'number' } })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ConnectorContractError);
    expect((error as ConnectorContractError).code).toBe('unsupported-out-param');
    expect((error as ConnectorContractError).message).toContain('"somedb"');
    expect((error as ConnectorContractError).message).toContain('o');
    expect(adapter.roundtripCount).toBe(0);
  });

  it('INOUT is covered by the same gate', async () => {
    const adapter = new MemoryAdapter('somedb', NO_OUT);
    const conn = createConnection(adapter);
    const error = await conn
      .execute(`BEGIN p(:io); END;`, { io: { val: 'x', dir: 'inout' } })
      .catch((e) => e);
    expect((error as ConnectorContractError).code).toBe('unsupported-out-param');
  });

  it('pure IN binds are unaffected by a missing OUT capability', async () => {
    const adapter = new MemoryAdapter('somedb', NO_OUT);
    const conn = createConnection(adapter);
    await conn.execute(`SELECT * FROM t WHERE id = :id`, { id: 1 });
    expect(adapter.roundtripCount).toBe(1);
  });

  it('emulated OUT (pg, MariaDB) works but warns about the emulation', async () => {
    for (const driver of ['pg', 'mariadb'] as const) {
      const adapter = new MemoryAdapter(driver);
      const conn = createConnection(adapter);
      const warnings: string[] = [];
      conn.on('warning', (w) => warnings.push(w.code));
      const res = await conn.execute(`CALL p(:i, :o)`, { i: 1, o: { dir: 'out', type: 'number' } });
      expect(adapter.roundtripCount).toBe(1);
      expect(res.outBinds).toEqual({ o: 'OUT:o' });
      expect(warnings).toContain('out-binds-emulated');
    }
  });

  it('native OUT (oracle) does not warn about emulation', async () => {
    const adapter = new MemoryAdapter('oracle');
    const conn = createConnection(adapter);
    const warnings: string[] = [];
    conn.on('warning', (w) => warnings.push(w.code));
    await conn.execute(`BEGIN p(:o); END;`, { o: { dir: 'out', type: 'number' } });
    expect(warnings).not.toContain('out-binds-emulated');
  });

  it('capabilities are visible on the connection for application branching', () => {
    const conn = createConnection(new MemoryAdapter('pg'));
    expect(conn.capabilities.namedBinds).toBe(false);
    expect(conn.capabilities.batchMechanism).toBe('multi-row-values');
  });
});
