/**
 * Shape and parity guard for tests/integration/tx-dialects.json (same
 * pattern as shop-dialects.test.ts: the dialect DATA lives in JSON, this
 * test pins its SHAPE and keeps it honest against the capability matrix,
 * so a lane can never assert facts the matrix denies.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import dialectData from '../integration/tx-dialects.json';

const DRIVERS = ['oracle', 'mariadb', 'pg'] as const;

describe('tx-dialects.json (P5 corpus data)', () => {
  for (const driver of DRIVERS) {
    const dialect = dialectData[driver];

    it(`${driver}: every required field is present and typed`, () => {
      expect(typeof dialect.tableName).toBe('string');
      expect(Array.isArray(dialect.dropStatements)).toBe(true);
      expect(Array.isArray(dialect.createStatements)).toBe(true);
      expect(dialect.dropStatements.length).toBeGreaterThanOrEqual(1);
      expect(dialect.createStatements.length).toBeGreaterThanOrEqual(1);
      expect(typeof dialect.missingObjectCode).toBe('string');
      expect(['deferred-constraint', 'kill']).toContain(dialect.commitFailureKind);
      expect(typeof dialect.releaseSavepointIsNoop).toBe('boolean');
      expect(dialect.serializationVendorCode).toBeTruthy();
    });

    it(`${driver}: supportedLevels match capabilities.isolationLevels exactly`, () => {
      expect([...dialect.supportedLevels].sort()).toEqual(
        [...CAPABILITY_MATRIX[driver].isolationLevels].sort(),
      );
      expect(CAPABILITY_MATRIX[driver].savepoints).toBe(true);
    });

    it(`${driver}: gated levels are exactly the matrix denials`, () => {
      const gated = 'gatedLevels' in dialect ? (dialect.gatedLevels ?? []) : [];
      for (const level of gated) {
        expect(CAPABILITY_MATRIX[driver].isolationLevels).not.toContain(level);
      }
      if (driver === 'oracle') {
        expect([...gated].sort()).toEqual(['read-uncommitted', 'repeatable-read']);
      } else {
        expect(gated).toEqual([]);
      }
    });

    it(`${driver}: readback data is coherent with the readback variable`, () => {
      if (dialect.isolationReadback === null) {
        expect(dialect.defaultIsolation).toBeNull();
        expect('isolationReadbackExpect' in dialect).toBe(false);
      } else {
        expect(typeof dialect.isolationReadback).toBe('string');
        expect(typeof dialect.defaultIsolation).toBe('string');
        const readbackExpect = dialect.isolationReadbackExpect as
          | Record<string, string | undefined>
          | undefined;
        for (const level of dialect.supportedLevels) {
          expect(readbackExpect?.[level]).toBeTruthy();
        }
      }
    });

    it(`${driver}: kill data exists exactly where kill-based proofs run`, () => {
      if (dialect.commitFailureKind === 'kill') {
        expect(dialect.killSql).toBeTruthy();
        expect(dialect.sessionPidSql).toBeTruthy();
      }
    });
  }

  it('only Oracle maps RELEASE SAVEPOINT to the documented no-op', () => {
    expect(dialectData.oracle.releaseSavepointIsNoop).toBe(true);
    expect(dialectData.pg.releaseSavepointIsNoop).toBe(false);
    expect(dialectData.mariadb.releaseSavepointIsNoop).toBe(false);
  });
});
