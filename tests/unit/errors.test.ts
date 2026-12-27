import { describe, expect, it } from 'vitest';
import {
  asConnectorError,
  ConnectorContractError,
  ConnectorError,
  CONTRACT_ERROR_CODES,
  isConnectorError,
  VENDOR_ERROR_CODE,
} from '../../src/errors';
import { createConnection } from '../../src/connection';
import { MemoryAdapter } from '../harness/memory-adapter';

/**
 * Unified error family (roadmap 3.4, criterion 3): the five codes are an
 * exported, documented family, and no path may throw a raw vendor error
 * over the connector boundary.
 */

describe('the family is exported and complete', () => {
  it('exposes exactly the five roadmap 3.4 codes', () => {
    expect([...CONTRACT_ERROR_CODES].sort()).toEqual([
      'extra-bind-value',
      'missing-placeholder',
      'mixed-bind-modes',
      'unknown-placeholder',
      'unsupported-out-param',
    ]);
  });

  it('all five codes are reachable through the core', async () => {
    const seen = new Set<string>();
    const doubleCaps = {
      outBinds: false,
      outBindsEmulated: false,
      packages: false,
      packageIntrospection: false,
      perRowBatchErrors: false,
      batchAbortOnFirstError: true,
      batchMechanism: 'prepared-loop' as const,
      connectionTagging: false,
      namedBinds: true,
      savepoints: true,
      isolationLevels: [],
    };
    const probes: Array<[() => Promise<unknown>, string]> = [
      [() => createConnection(new MemoryAdapter()).execute(`WHERE a = :a`), 'unknown-placeholder'],
      [() => createConnection(new MemoryAdapter()).execute(`SELECT 1`, { x: 1 }), 'missing-placeholder'],
      [() => createConnection(new MemoryAdapter()).execute(`WHERE a = ?`, [1, 2]), 'extra-bind-value'],
      [() => createConnection(new MemoryAdapter()).execute(`WHERE a = :a AND b = ?`, { a: 1 }), 'mixed-bind-modes'],
      [() => createConnection(new MemoryAdapter('pg', doubleCaps)).execute(`BEGIN p(:o); END;`, { o: { dir: 'out' } }), 'unsupported-out-param'],
    ];
    for (const [probe, code] of probes) {
      await expect(probe()).rejects.toBeInstanceOf(ConnectorContractError);
      try {
        await probe();
      } catch (error) {
        expect((error as ConnectorContractError).code).toBe(code);
        seen.add(code);
      }
    }
    expect([...seen].sort()).toEqual([...CONTRACT_ERROR_CODES].sort());
  });
});

describe('ConnectorError basics', () => {
  it('keeps code, sqlState, vendorCode and cause', () => {
    const root = new Error('root');
    const err = new ConnectorError('vendor-error', 'boom', {
      sqlState: '23000',
      vendorCode: 'ORA-00001',
      cause: root,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('vendor-error');
    expect(err.sqlState).toBe('23000');
    expect(err.vendorCode).toBe('ORA-00001');
    expect(err.cause).toBe(root);
    expect(isConnectorError(err)).toBe(true);
  });

  it('contract errors narrow the code to the family', () => {
    const err = new ConnectorContractError('extra-bind-value', 'too many');
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.code).toBe('extra-bind-value');
  });
});

describe('asConnectorError: no raw vendor throwable crosses the boundary', () => {
  it('wraps an oracledb-style error, preserving cause and codes', () => {
    const vendor = Object.assign(new Error('NJS-097: bind key does not appear'), {
      code: 'NJS-097',
    });
    const wrapped = asConnectorError(vendor);
    expect(wrapped.code).toBe(VENDOR_ERROR_CODE);
    expect(wrapped.vendorCode).toBe('NJS-097');
    expect(wrapped.cause).toBe(vendor);
    expect(wrapped.message).toContain('NJS-097');
  });

  it('extracts the ORA code from the message when no code property exists', () => {
    const vendor = new Error('ORA-01008: not all variables bound');
    const wrapped = asConnectorError(vendor);
    expect(wrapped.vendorCode).toBe('ORA-01008');
  });

  it('treats a five-character pg code as SQLSTATE too', () => {
    const vendor = Object.assign(new Error('duplicate key value'), {
      code: '23505',
      severity: 'ERROR',
    });
    const wrapped = asConnectorError(vendor);
    expect(wrapped.vendorCode).toBe('23505');
    expect(wrapped.sqlState).toBe('23505');
    expect(wrapped.cause).toBe(vendor);
  });

  it('wraps non-Error throwables (strings, null, objects)', () => {
    expect(asConnectorError('kaputt').message).toContain('kaputt');
    expect(asConnectorError(null).code).toBe(VENDOR_ERROR_CODE);
    const wrapped = asConnectorError({ message: 'weird', sqlState: 'HY000' });
    expect(wrapped.sqlState).toBe('HY000');
  });

  it('passes connector errors through unchanged (no double wrapping)', () => {
    const original = new ConnectorContractError('mixed-bind-modes', 'x');
    expect(asConnectorError(original)).toBe(original);
  });

  it('honors explicit adapter details', () => {
    const wrapped = asConnectorError(new Error('boom'), {
      vendorCode: 'ORA-02019',
      sqlState: '42000',
    });
    expect(wrapped.vendorCode).toBe('ORA-02019');
    expect(wrapped.sqlState).toBe('42000');
  });
});

describe('execute wraps adapter failures', () => {
  it('a vendor-shaped throw from the adapter surfaces as ConnectorError', async () => {
    const adapter = new MemoryAdapter('oracle');
    adapter.failWith = Object.assign(new Error('ORA-00001: unique constraint violated'), {
      code: 'ORA-00001',
      sqlState: '23000',
    });
    const conn = createConnection(adapter);
    try {
      await conn.execute(`INSERT INTO t VALUES (:x)`, { x: 1 });
      throw new Error('should have rejected');
    } catch (error) {
      expect(isConnectorError(error)).toBe(true);
      const ce = error as ConnectorError;
      expect(ce.code).toBe(VENDOR_ERROR_CODE);
      expect(ce.vendorCode).toBe('ORA-00001');
      expect(ce.sqlState).toBe('23000');
      expect((ce.cause as Error).message).toContain('ORA-00001');
    }
  });

  it('contract errors keep their family code through execute', async () => {
    const conn = createConnection(new MemoryAdapter());
    const error = await conn.execute(`WHERE a = :a AND b = ?`, { a: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(ConnectorContractError);
    expect((error as ConnectorContractError).code).toBe('mixed-bind-modes');
  });
});
