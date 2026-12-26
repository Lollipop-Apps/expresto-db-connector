/**
 * Golden corpus for the pg bind translation (roadmap P4, criterion 2):
 * the permanent CI gate for the `:name` -> `$n` lexer. Every case pins
 * exact output text and parameter slots; any mis-translation of a
 * placeholder is a red test here, without a database, forever.
 *
 * The case DATA lives in `pg-bind-golden.json` (structurally identical
 * case literals in TS are a duplication trap; the shop-dialects.json
 * precedent moved the same class of data out of TS). The corpus itself
 * is adversarial on purpose (roadmap 3.3): quote-in-quote, `E''`
 * escapes, dollar quoting (plain, tagged, unterminated), `::type` casts,
 * `:=` assignments, array slices, `--`/nested `/* *\/` comments carrying
 * `:name` decoys (including the node-oracledb#1605 precedent: apostrophe
 * inside a comment), time/interval literals, JSON path operators,
 * double-quoted identifiers and literal-proximity colons. The shared
 * core scanner (`src/bind-scan.ts`) must keep every one of these out of
 * the placeholder reading.
 */
import { describe, expect, it } from 'vitest';
import { isConnectorError } from '../../src/errors';
import { scanPlaceholders } from '../../src/bind-scan';
import { buildPgValues, translatePgSql, translatedScanAgrees } from '../../src/adapters/pg-bind';
import type { PgBindParam, PgTranslation } from '../../src/adapters/pg-bind';
import type { NormalizedBind, ResolvedBindMode } from '../../src/types';
import rawGolden from './pg-bind-golden.json';

interface GoldenCase {
  name: string;
  sql: string;
  mode: ResolvedBindMode;
  /** Expected translated statement text, byte-exact. */
  wantSql: string;
  /** Expected parameter slots ($1..$k), in order. */
  wantParams: PgBindParam[];
}

/**
 * The JSON resource is data, not code: its shape is guarded here before
 * any expectation runs (same pattern as tests/unit/shop-dialects.test.ts).
 */
const RAW_GOLDEN = rawGolden as unknown as readonly Record<string, unknown>[];
const MODES: readonly string[] = ['named', 'positional', 'none'];

function validateRawCase(raw: Record<string, unknown>): GoldenCase {
  const name = raw['name'];
  const sql = raw['sql'];
  const mode = raw['mode'];
  const wantSql = raw['wantSql'];
  const wantParams = raw['wantParams'];
  if (typeof name !== 'string' || name === '') throw new Error('golden case needs a non-empty name');
  if (typeof sql !== 'string' || typeof wantSql !== 'string') {
    throw new Error(`golden case "${name}" needs sql and wantSql strings`);
  }
  if (typeof mode !== 'string' || !MODES.includes(mode)) {
    throw new Error(`golden case "${name}" has an unknown mode`);
  }
  if (!Array.isArray(wantParams)) throw new Error(`golden case "${name}" needs a wantParams array`);
  for (const param of wantParams as Record<string, unknown>[]) {
    const hasName = typeof param['name'] === 'string';
    const hasIndex = typeof param['index'] === 'number';
    if (hasName === hasIndex) throw new Error(`golden case "${name}" has a malformed param slot`);
  }
  return { name, sql, mode: mode as ResolvedBindMode, wantSql, wantParams: wantParams as PgBindParam[] };
}

const GOLDEN: readonly GoldenCase[] = RAW_GOLDEN.map(validateRawCase);

describe('pg bind translation: golden corpus (permanent CI gate, roadmap 3.3)', () => {
  it('corpus resource is well-formed and covers the adversarial classes', () => {
    expect(GOLDEN.length).toBeGreaterThanOrEqual(30);
    const names = GOLDEN.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length); // unique case names
    // every mode is exercised, and the documented deception classes are in
    const classes = [
      'quote-in-quote',
      'dollar',
      '::type cast',
      ':=',
      'array slice',
      'line comment',
      'block comment',
      '1605',
      'backslash',
    ];
    for (const needle of classes) {
      expect(names.some((n) => n.toLowerCase().includes(needle.toLowerCase())), needle).toBe(true);
    }
  });

  for (const testCase of GOLDEN) {
    it(testCase.name, () => {
      const translation = translatePgSql(testCase.sql, testCase.mode);
      expect(translation.sql).toBe(testCase.wantSql);
      expect(translation.params).toEqual(testCase.wantParams);
      expect(translation.paramCount).toBe(testCase.wantParams.length);
    });
  }

  it('every translation leaves no named placeholder behind', () => {
    for (const testCase of GOLDEN) {
      const translation = translatePgSql(testCase.sql, testCase.mode);
      const rescan = scanPlaceholders(translation.sql);
      expect(rescan.usesNamed, testCase.name).toBe(false);
      expect(translatedScanAgrees(rescan, translation), testCase.name).toBe(true);
    }
  });

  it('named parameter order equals the core scan first-appearance order', () => {
    for (const testCase of GOLDEN.filter((c) => c.mode === 'named' && c.wantParams.length > 0)) {
      const translation = translatePgSql(testCase.sql, 'named');
      const names = translation.params.map((param) => param.name);
      expect(names, testCase.name).toEqual(scanPlaceholders(testCase.sql).named);
    }
  });

  it('non-placeholder bytes survive byte-exact (spotless pass-through)', () => {
    const sql = 'SELECT\t 1 /* keep */ ,\n  :x  /* me */ ;';
    expect(translatePgSql(sql, 'named').sql).toBe('SELECT\t 1 /* keep */ ,\n  $1  /* me */ ;');
  });

  it('mixing named and $n placeholders is rejected (defensive; core checks first)', () => {
    expect(() => translatePgSql('SELECT :a, $1', 'named')).toThrowError(/mix/i);
    expect(() => translatePgSql('SELECT ? + :a', 'positional')).toThrowError(/mix/i);
    try {
      translatePgSql('SELECT :a, $1', 'named');
    } catch (error) {
      expect(isConnectorError(error) && error.code).toBe('mixed-bind-modes');
    }
  });
});

describe('pg value building (slot order, roadmap 3.3)', () => {
  const bind = (props: Partial<NormalizedBind> & { val: unknown }): NormalizedBind => ({
    dir: 'in',
    typeDerived: false,
    ...props,
  });

  it('named values follow the $n slots, repeated names reuse their slot', () => {
    const translation: PgTranslation = translatePgSql('(:b, :a, :b)', 'named');
    const binds = [bind({ name: 'a', val: 1 }), bind({ name: 'b', val: 2 })];
    // one value per DISTINCT parameter: the third occurrence reuses $1
    expect(translation.sql).toBe('($1, $2, $1)');
    expect(buildPgValues(translation, binds)).toEqual([2, 1]);
  });

  it('positional values fill slots by index, not by appearance', () => {
    const translation: PgTranslation = translatePgSql('(:2, :1)', 'positional');
    const binds = [bind({ index: 0, val: 'first' }), bind({ index: 1, val: 'second' })];
    expect(buildPgValues(translation, binds)).toEqual(['first', 'second']);
  });

  it('a missing bind binds NULL (core strictness normally fires first)', () => {
    const translation: PgTranslation = translatePgSql(':a, :b', 'named');
    expect(buildPgValues(translation, [bind({ name: 'a', val: 7 })])).toEqual([7, null]);
  });

  it('statements without parameters build an empty values array', () => {
    const translation: PgTranslation = translatePgSql('SELECT 1', 'none');
    expect(buildPgValues(translation, [])).toEqual([]);
  });
});
