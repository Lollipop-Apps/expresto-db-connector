import { describe, expect, it } from 'vitest';
import { maskSql, scanPlaceholders, scanSql } from '../../src/bind-scan';

/**
 * Adversarial corpus (roadmap 3.3: "a golden corpus of adversarial SQL
 * from all three dialects"). Precedent: oracle/node-oracledb#1605 - an
 * apostrophe in a comment caused a bogus NJS-097. Every case here pins
 * that the scanner sees EXACTLY the real placeholders.
 */

function names(sql: string): string[] {
  return scanPlaceholders(sql).named;
}

describe('placeholder lexer: strings and literals are inert', () => {
  it('time/interval literals do not leak placeholders', () => {
    expect(names(`SELECT '12:30:00' AS t FROM dual WHERE id = :id`)).toEqual(['id']);
  });

  it("doubled '' escapes keep strings closed (it''s)", () => {
    expect(names(`WHERE s = 'it''s :not' AND x = :x`)).toEqual(['x']);
  });

  it('backslash escapes inside strings (MariaDB default, pg E-string)', () => {
    expect(names(`WHERE s = E'quote \\' inside :no' AND x = :x`)).toEqual(['x']);
    expect(names(`WHERE s = 'a\\' :no' AND x = :x`)).toEqual(['x']);
  });

  it('dollar-quoted blocks are skipped, $n is a positional placeholder', () => {
    expect(names(`SELECT $$ body :no $$, $tag$ also :no $tag$ FROM t WHERE x = :x`)).toEqual(['x']);
    const scan = scanPlaceholders(`SELECT f($1, $2, $1)`);
    expect(scan.usesDollar).toBe(true);
    expect(scan.maxNumeric).toBe(2);
    expect(scan.mode).toBe('positional');
  });

  it('double-quoted and backtick identifiers are skipped', () => {
    expect(names(`SELECT "odd:name", \`a:b\` FROM t WHERE x = :x`)).toEqual(['x']);
    expect(names(`SELECT "doubled""quote:x" FROM t WHERE x = :x`)).toEqual(['x']);
  });

  it("Oracle q'[...]' quoted literals are skipped", () => {
    expect(names(`SELECT q'[literal :no here]' FROM dual WHERE x = :x`)).toEqual(['x']);
    expect(names(`SELECT q'{curly :no}' FROM dual WHERE x = :x`)).toEqual(['x']);
    expect(names(`SELECT q'!bang :no!' FROM dual WHERE x = :x`)).toEqual(['x']);
  });
});

describe('placeholder lexer: comments are inert', () => {
  it("apostrophe in a line comment does not swallow the statement (node-oracledb#1605)", () => {
    expect(names(`SELECT 1 -- it's fine, really\nFROM t WHERE x = :x`)).toEqual(['x']);
  });

  it('quote and colon inside a block comment are ignored', () => {
    expect(names(`SELECT /* don't : touch */ 1 FROM t WHERE x = :x`)).toEqual(['x']);
  });

  it('nested block comments unwind correctly', () => {
    expect(names(`SELECT /* a /* nested :no */ still :no */ 1 FROM t WHERE x = :x`)).toEqual(['x']);
  });

  it('placeholder after a comment that ends the line still counts', () => {
    expect(names(`DELETE -- cleanup\nFROM t WHERE id = :id`)).toEqual(['id']);
  });
});

describe('placeholder lexer: colon lookalikes are not placeholders', () => {
  it(':: casts are skipped', () => {
    expect(names(`SELECT amount::numeric FROM t WHERE id = :id`)).toEqual(['id']);
  });

  it(':= assignments are skipped', () => {
    const scan = scanPlaceholders(`BEGIN counter := counter + :delta; END;`);
    expect(scan.named).toEqual(['delta']);
  });

  it('array slices a[1:2] are skipped but :v inside brackets still binds', () => {
    expect(names(`SELECT * FROM t WHERE tags[1:2] = :v`)).toEqual(['v']);
    expect(names(`SELECT tags[1:2] FROM t`)).toEqual([]);
  });

  it('lone colons are text', () => {
    expect(names(`SELECT 'x' FROM t`)).toEqual([]);
    expect(scanSql(`SELECT 1`).filter((t) => t.kind === 'placeholder')).toEqual([]);
  });
});

describe('placeholder lexer: modes and shapes', () => {
  it('repeated names appear once, in first-appearance order (roadmap 3.1/3.3)', () => {
    const scan = scanPlaceholders(`WHERE a = :second OR b = :first OR c = :second`);
    expect(scan.named).toEqual(['second', 'first']);
  });

  it('unnamed ? placeholders are counted in order', () => {
    const scan = scanPlaceholders(`INSERT INTO t VALUES (?, ?, ?)`);
    expect(scan).toMatchObject({ mode: 'positional', unnamed: 3, maxNumeric: 0, mixed: false });
  });

  it('numeric :n placeholders set maxNumeric', () => {
    const scan = scanPlaceholders(`INSERT INTO t VALUES (:1, :2, :1)`);
    expect(scan).toMatchObject({ mode: 'positional', maxNumeric: 2, unnamed: 0 });
  });

  it('named mixed with any positional style is flagged (NJS-055, roadmap 3.3)', () => {
    expect(scanPlaceholders(`WHERE a = :name AND b = ?`).mixed).toBe(true);
    expect(scanPlaceholders(`WHERE a = :name AND b = $1`).mixed).toBe(true);
    expect(scanPlaceholders(`WHERE a = :name AND b = :2`).mixed).toBe(true);
  });

  it('? mixed with numeric/$n is flagged as mixedPositional', () => {
    expect(scanPlaceholders(`WHERE a = ? AND b = $2`).mixedPositional).toBe(true);
    expect(scanPlaceholders(`WHERE a = ? AND b = :2`).mixedPositional).toBe(true);
  });

  it('statement without placeholders reports mode none', () => {
    expect(scanPlaceholders(`SELECT 1 FROM dual`).mode).toBe('none');
  });
});

describe('maskSql', () => {
  it('replaces literal contents but keeps structure and placeholders', () => {
    const masked = maskSql(`INSERT INTO t VALUES ('secret text', :bind, 'x''y')`);
    expect(masked).toBe(`INSERT INTO t VALUES ('\u2026', :bind, '\u2026')`);
  });

  it('leaves comments intact (they carry no bound data)', () => {
    expect(maskSql(`SELECT 1 -- keep me\nWHERE x = :x`)).toBe(`SELECT 1 -- keep me\nWHERE x = :x`);
  });

  it('masks dollar-quoted and q-quoted literals too', () => {
    expect(maskSql(`SELECT $$ hidden $$ FROM t WHERE x = :x`)).toBe(
      `SELECT '\u2026' FROM t WHERE x = :x`,
    );
    expect(maskSql(`SELECT q'[hidden :no]' FROM t WHERE x = :x`)).toBe(
      `SELECT '\u2026' FROM t WHERE x = :x`,
    );
  });
});
