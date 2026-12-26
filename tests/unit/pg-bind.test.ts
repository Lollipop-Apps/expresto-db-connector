/**
 * Golden corpus for the pg bind translation (roadmap P4, criterion 2):
 * the permanent CI gate for the `:name` -> `$n` lexer. Every case pins
 * exact output text and parameter slots; any mis-translation of a
 * placeholder is a red test here, without a database, forever.
 *
 * The corpus is adversarial on purpose (roadmap 3.3): quote-in-quote,
 * `E''` escapes, dollar quoting (plain, tagged, unterminated), `::type`
 * casts, `:=` assignments, array slices, `--`/nested `/* *\/` comments
 * carrying `:name` decoys (including the node-oracledb#1605 precedent:
 * apostrophe inside a comment), time/interval literals, JSON path
 * operators, double-quoted identifiers and literal-proximity colons.
 * The shared core scanner (`src/bind-scan.ts`) must keep every one of
 * these out of the placeholder reading.
 */
import { describe, expect, it } from 'vitest';
import { isConnectorError } from '../../src/errors';
import { scanPlaceholders } from '../../src/bind-scan';
import { buildPgValues, translatePgSql, translatedScanAgrees } from '../../src/adapters/pg-bind';
import type { PgBindParam, PgTranslation } from '../../src/adapters/pg-bind';
import type { NormalizedBind, ResolvedBindMode } from '../../src/types';

interface GoldenCase {
  name: string;
  sql: string;
  mode: ResolvedBindMode;
  /** Expected translated statement text, byte-exact. */
  wantSql: string;
  /** Expected parameter slots ($1..$k), in order. */
  wantParams: PgBindParam[];
}

const named = (name: string): PgBindParam => ({ name });
const slot = (index: number): PgBindParam => ({ index });

const GOLDEN: readonly GoldenCase[] = [
  // --- plain named translation -------------------------------------------------
  {
    name: 'single named placeholder',
    sql: 'SELECT * FROM t WHERE id = :id',
    mode: 'named',
    wantSql: 'SELECT * FROM t WHERE id = $1',
    wantParams: [named('id')],
  },
  {
    name: 'repeated name reuses its slot',
    sql: 'SELECT :a + :b + :a FROM t WHERE :b > 0',
    mode: 'named',
    wantSql: 'SELECT $1 + $2 + $1 FROM t WHERE $2 > 0',
    wantParams: [named('a'), named('b')],
  },
  {
    name: 'first-appearance order, not alphabetical',
    sql: 'INSERT INTO t (b, a, b2) VALUES (:second, :first, :second)',
    mode: 'named',
    wantSql: 'INSERT INTO t (b, a, b2) VALUES ($1, $2, $1)',
    wantParams: [named('second'), named('first')],
  },
  {
    name: 'mode none passes through untouched',
    sql: 'SELECT 1',
    mode: 'none',
    wantSql: 'SELECT 1',
    wantParams: [],
  },

  // --- strings and quote-in-quote ----------------------------------------------
  {
    name: 'time literal string is skipped',
    sql: "SELECT '12:30:00' AS t, :id AS i",
    mode: 'named',
    wantSql: "SELECT '12:30:00' AS t, $1 AS i",
    wantParams: [named('id')],
  },
  {
    name: 'quote-in-quote (doubled single quote) keeps decoy out',
    sql: "SELECT * FROM t WHERE note = 'it''s :not_a_bind' AND id = :id",
    mode: 'named',
    wantSql: "SELECT * FROM t WHERE note = 'it''s :not_a_bind' AND id = $1",
    wantParams: [named('id')],
  },
  {
    name: "E'' string with escaped quote keeps decoy out",
    sql: "SELECT E'esc\\'s :nope' AS s, :x AS x",
    mode: 'named',
    wantSql: "SELECT E'esc\\'s :nope' AS s, $1 AS x",
    wantParams: [named('x')],
  },
  {
    name: 'literal-proximity colon (colon + space + word in string)',
    sql: "SELECT * FROM t WHERE label = 'user: alice' AND id = :id",
    mode: 'named',
    wantSql: "SELECT * FROM t WHERE label = 'user: alice' AND id = $1",
    wantParams: [named('id')],
  },
  {
    name: 'colon-only string is skipped',
    sql: "SELECT CAST(1 AS text) || ':' || :x",
    mode: 'named',
    wantSql: "SELECT CAST(1 AS text) || ':' || $1",
    wantParams: [named('x')],
  },
  {
    name: 'empty string literal is skipped',
    sql: "SELECT '' AS e, :x AS x",
    mode: 'named',
    wantSql: "SELECT '' AS e, $1 AS x",
    wantParams: [named('x')],
  },
  {
    name: 'documented escape reading: standard string ending in backslash',
    // Inherently ambiguous across dialects (docs/contract.md); the escape
    // reading wins, so the closing quote is consumed and the rest of the
    // statement stays untouched. This test pins the documented choice.
    sql: "WHERE s = 'a\\' AND t = :x",
    mode: 'named',
    wantSql: "WHERE s = 'a\\' AND t = :x",
    wantParams: [],
  },

  // --- dollar quoting -------------------------------------------------------------
  {
    name: 'plain dollar-quoted block hides decoys',
    sql: 'SELECT $$ body :nope here $$ AS doc, :id AS id',
    mode: 'named',
    wantSql: 'SELECT $$ body :nope here $$ AS doc, $1 AS id',
    wantParams: [named('id')],
  },
  {
    name: 'tagged dollar quoting with apostrophe and inner $$',
    sql: "SELECT $tag$ don't $$ close? $tag$ AS doc, :id AS id",
    mode: 'named',
    wantSql: "SELECT $tag$ don't $$ close? $tag$ AS doc, $1 AS id",
    wantParams: [named('id')],
  },
  {
    name: 'dollar-quoted function body with assignment decoy',
    sql: "DO $do$ BEGIN x := :nope; y := ':also_nope'; END $do$; SELECT :yes",
    mode: 'named',
    wantSql: "DO $do$ BEGIN x := :nope; y := ':also_nope'; END $do$; SELECT $1",
    wantParams: [named('yes')],
  },
  {
    name: 'unterminated dollar quote swallows the rest (no translation)',
    sql: 'SELECT $$ :dangling',
    mode: 'named',
    wantSql: 'SELECT $$ :dangling',
    wantParams: [],
  },

  // --- casts, assignments, slices ---------------------------------------------------
  {
    name: '::type cast right behind a name is preserved',
    sql: 'SELECT :id::int8, :v::numeric(10,2)',
    mode: 'named',
    wantSql: 'SELECT $1::int8, $2::numeric(10,2)',
    wantParams: [named('id'), named('v')],
  },
  {
    name: 'cast operator without a name is untouched',
    sql: 'SELECT val::text FROM t WHERE id = :id',
    mode: 'named',
    wantSql: 'SELECT val::text FROM t WHERE id = $1',
    wantParams: [named('id')],
  },
  {
    name: 'named-argument assignment := is not a placeholder',
    sql: 'CALL p(a := :v)',
    mode: 'named',
    wantSql: 'CALL p(a := $1)',
    wantParams: [named('v')],
  },
  {
    name: 'array slice colon is not a placeholder',
    sql: 'SELECT arr[1:2] FROM t WHERE id = :id',
    mode: 'named',
    wantSql: 'SELECT arr[1:2] FROM t WHERE id = $1',
    wantParams: [named('id')],
  },
  {
    name: 'JSON path operator # is not a comment',
    sql: "SELECT data #> '{a}' FROM t WHERE id = :id",
    mode: 'named',
    wantSql: "SELECT data #> '{a}' FROM t WHERE id = $1",
    wantParams: [named('id')],
  },
  {
    name: 'JSON arrow with colon inside the key string',
    sql: "SELECT data->'a:b' FROM t WHERE id = :id",
    mode: 'named',
    wantSql: "SELECT data->'a:b' FROM t WHERE id = $1",
    wantParams: [named('id')],
  },
  {
    name: 'time literal with cast before the real placeholder',
    sql: "SELECT * FROM t WHERE t > '12:30:00'::time AND id = :id",
    mode: 'named',
    wantSql: "SELECT * FROM t WHERE t > '12:30:00'::time AND id = $1",
    wantParams: [named('id')],
  },

  // --- comments carrying deceptions -------------------------------------------------
  {
    name: 'line comment decoy is skipped',
    sql: '-- touch :fake here\nSELECT :real',
    mode: 'named',
    wantSql: '-- touch :fake here\nSELECT $1',
    wantParams: [named('real')],
  },
  {
    name: "apostrophe inside line comment must not open a string (node-oracledb#1605)",
    sql: "-- don't do this :fake\nSELECT :real",
    mode: 'named',
    wantSql: "-- don't do this :fake\nSELECT $1",
    wantParams: [named('real')],
  },
  {
    name: 'nested block comment decoys are skipped',
    sql: '/* outer :fake1 /* inner :fake2 */ still :fake3 */ SELECT :real',
    mode: 'named',
    wantSql: '/* outer :fake1 /* inner :fake2 */ still :fake3 */ SELECT $1',
    wantParams: [named('real')],
  },
  {
    name: 'block comment between two placeholders',
    sql: 'SELECT :a /* :fake */ + :b',
    mode: 'named',
    wantSql: 'SELECT $1 /* :fake */ + $2',
    wantParams: [named('a'), named('b')],
  },
  {
    name: 'trailing line comment after placeholders',
    sql: 'SELECT :a -- trailing :fake\nWHERE b = :b',
    mode: 'named',
    wantSql: 'SELECT $1 -- trailing :fake\nWHERE b = $2',
    wantParams: [named('a'), named('b')],
  },

  // --- identifiers -------------------------------------------------------------------
  {
    name: 'double-quoted identifier with colon inside is untouched',
    sql: 'SELECT "weird:name" FROM t WHERE "col x" = :v',
    mode: 'named',
    wantSql: 'SELECT "weird:name" FROM t WHERE "col x" = $1',
    wantParams: [named('v')],
  },
  {
    name: 'double-quoted identifier with doubled quote and colon',
    sql: 'SELECT "a""b:c" AS c, :x AS x',
    mode: 'named',
    wantSql: 'SELECT "a""b:c" AS c, $1 AS x',
    wantParams: [named('x')],
  },

  // --- positional modes ----------------------------------------------------------------
  {
    name: 'unnamed ? placeholders become $1..$k in appearance order',
    sql: 'INSERT INTO t VALUES (?, ?, ?)',
    mode: 'positional',
    wantSql: 'INSERT INTO t VALUES ($1, $2, $3)',
    wantParams: [slot(0), slot(1), slot(2)],
  },
  {
    name: 'numeric :n keeps its slot',
    sql: 'SELECT :2, :1',
    mode: 'positional',
    wantSql: 'SELECT $2, $1',
    wantParams: [slot(0), slot(1)],
  },
  {
    name: 'native $n spelling passes through',
    sql: 'SELECT $2, $1',
    mode: 'positional',
    wantSql: 'SELECT $2, $1',
    wantParams: [slot(0), slot(1)],
  },

  // --- combined deception soup ---------------------------------------------------------
  {
    name: 'combined: comment, string, cast and repeat in one statement',
    sql:
      "UPDATE t SET v = :v::numeric(10,2) -- don't :fake it\n" +
      "WHERE tag = 'a:b' AND (id = :id OR parent = :id) /* :fake2 */",
    mode: 'named',
    wantSql:
      "UPDATE t SET v = $1::numeric(10,2) -- don't :fake it\n" +
      "WHERE tag = 'a:b' AND (id = $2 OR parent = $2) /* :fake2 */",
    wantParams: [named('v'), named('id')],
  },
];

describe('pg bind translation: golden corpus (permanent CI gate, roadmap 3.3)', () => {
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
