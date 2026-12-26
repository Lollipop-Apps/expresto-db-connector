/**
 * Placeholder scanner and SQL masker for the core strictness checks
 * (roadmap.md 3.2, 3.3). A real lexer over the shared lexical rules of
 * the three dialects, not a regex: it skips single-quoted strings (incl.
 * `''` doubling and backslash escapes as used by MariaDB and by pg `E''`
 * strings), double-quoted and backtick identifiers, `--` and nested
 * `/* *\/` comments, dollar-quoted blocks and Oracle `q'[...]'` quoted
 * literals, and it never mistakes `::` casts, `:=` assignments or array
 * slices `a[1:2]` for placeholders.
 *
 * Precedent for why this must be a lexer: oracle/node-oracledb#1605
 * (apostrophe in a comment caused a bogus NJS-097, fixed in 6.2). The pg
 * bind translation of P4 builds on this scanner; the MariaDB `#` line
 * comment is a documented limitation (docs/contract.md).
 */

/** Lexical element found at statement top level. */
export interface SqlToken {
  kind: 'string' | 'identifier' | 'comment' | 'placeholder';
  /** Offset of the first character. */
  start: number;
  /** Offset one past the last character. */
  end: number;
  /** Placeholder name (named style only). */
  name?: string;
  /** Placeholder index, 1-based (`:2`, `$2`). */
  index?: number;
  /** Placeholder spelling. */
  style?: 'named' | 'numeric' | 'dollar' | 'unnamed';
}

/** Statement-level placeholder facts used by the strictness checks. */
export interface PlaceholderScan {
  /** Mode implied by the statement text alone. */
  mode: 'named' | 'positional' | 'none';
  /** Distinct `:name` placeholders in first-appearance order (roadmap 3.3). */
  named: string[];
  /** Count of unnamed `?` placeholders. */
  unnamed: number;
  /** Highest numeric index from `:n` or `$n` (0 when none). */
  maxNumeric: number;
  usesNamed: boolean;
  usesUnnamed: boolean;
  /** `:n` or `$n` placeholders present. */
  usesNumeric: boolean;
  /** `$n` placeholders present (pg spelling). */
  usesDollar: boolean;
  /** Named and positional placeholders in one statement (roadmap 3.1, NJS-055). */
  mixed: boolean;
  /** Unnamed `?` and numeric placeholders in one statement. */
  mixedPositional: boolean;
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_$#]/;
const DIGIT = /[0-9]/;

const Q_PAIRS: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' };

/** True when the char at `pos` continues an identifier (word-boundary guard). */
function prevIsIdent(sql: string, pos: number): boolean {
  return pos > 0 && IDENT_PART.test(sql[pos - 1] as string);
}

/**
 * Scan a single-quoted string starting at the quote at `start`.
 * `''` always escapes; a backslash escapes the next character (MariaDB
 * default and pg `E''` strings). The pg corner case "standard string
 * ending in a literal backslash" is inherently ambiguous across dialects
 * and resolved in favor of the escape reading (docs/contract.md).
 */
function scanString(sql: string, start: number): number {
  const n = sql.length;
  let j = start + 1;
  while (j < n) {
    const c = sql[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === "'") {
      if (sql[j + 1] === "'") {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return n; // unterminated literal: consume the rest
}

/** Scan a quoted identifier (`"` with `""` doubling, backtick with doubling). */
function scanQuotedIdentifier(sql: string, start: number, quote: string): number {
  const n = sql.length;
  let j = start + 1;
  while (j < n) {
    if (sql[j] === quote) {
      if (sql[j + 1] === quote) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return n;
}

/** Find the end of an Oracle q'<open>...<close>' literal starting at `q`. */
function scanOracleQLiteral(sql: string, start: number): number | undefined {
  const open = sql[start + 2];
  if (open === undefined) return undefined;
  const close = Q_PAIRS[open] ?? open;
  const needle = close + "'";
  const found = sql.indexOf(needle, start + 3);
  return found === -1 ? sql.length : found + 2;
}

/** Find the end of a dollar-quoted block `$$...$$` / `$tag$...$tag$`. */
function scanDollarQuote(sql: string, start: number): number | undefined {
  const match = /^\$([A-Za-z_][A-Za-z0-9_$]*)?\$/.exec(sql.slice(start));
  if (match === null) return undefined;
  const open = match[0];
  const found = sql.indexOf(open, start + open.length);
  return found === -1 ? sql.length : found + open.length;
}

/** Tokenize statement text; only top-level elements are reported. */
export function scanSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = sql.length;
  let i = 0;
  let bracketDepth = 0;

  while (i < n) {
    const c = sql[i] as string;

    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      tokens.push({ kind: 'comment', start: i, end: j });
      i = j;
      continue;
    }

    if (c === '-' && sql[i + 1] === '-') {
      let j = i + 2;
      while (j < n && sql[j] !== '\n') j += 1;
      tokens.push({ kind: 'comment', start: i, end: j });
      i = j;
      continue;
    }

    if (c === "'") {
      const end = scanString(sql, i);
      tokens.push({ kind: 'string', start: i, end });
      i = end;
      continue;
    }

    if ((c === 'e' || c === 'E') && sql[i + 1] === "'" && !prevIsIdent(sql, i)) {
      const end = scanString(sql, i + 1);
      tokens.push({ kind: 'string', start: i, end });
      i = end;
      continue;
    }

    if ((c === 'q' || c === 'Q') && sql[i + 1] === "'" && !prevIsIdent(sql, i)) {
      const end = scanOracleQLiteral(sql, i);
      if (end !== undefined) {
        tokens.push({ kind: 'string', start: i, end });
        i = end;
        continue;
      }
    }

    if (c === '"') {
      const end = scanQuotedIdentifier(sql, i, '"');
      tokens.push({ kind: 'identifier', start: i, end });
      i = end;
      continue;
    }

    if (c === '`') {
      const end = scanQuotedIdentifier(sql, i, '`');
      tokens.push({ kind: 'identifier', start: i, end });
      i = end;
      continue;
    }

    if (c === '$') {
      const dqEnd = scanDollarQuote(sql, i);
      if (dqEnd !== undefined) {
        tokens.push({ kind: 'string', start: i, end: dqEnd });
        i = dqEnd;
        continue;
      }
      const num = /^\$(\d+)/.exec(sql.slice(i));
      if (num !== null) {
        const index = Number(num[1]);
        tokens.push({
          kind: 'placeholder',
          start: i,
          end: i + num[0].length,
          index,
          style: 'dollar',
        });
        i += num[0].length;
        continue;
      }
      i += 1;
      continue;
    }

    if (c === ':') {
      const next = sql[i + 1];
      if (next === ':' || next === '=') {
        i += 2; // `::` cast, `:=` assignment: never a placeholder
        continue;
      }
      if (bracketDepth > 0 && next !== undefined && DIGIT.test(next)) {
        i += 1; // array slice `a[1:2]`
        continue;
      }
      if (next !== undefined && IDENT_START.test(next)) {
        let j = i + 1;
        while (j < n && IDENT_PART.test(sql[j] as string)) j += 1;
        tokens.push({
          kind: 'placeholder',
          start: i,
          end: j,
          name: sql.slice(i + 1, j),
          style: 'named',
        });
        i = j;
        continue;
      }
      if (next !== undefined && DIGIT.test(next)) {
        let j = i + 1;
        while (j < n && DIGIT.test(sql[j] as string)) j += 1;
        tokens.push({
          kind: 'placeholder',
          start: i,
          end: j,
          index: Number(sql.slice(i + 1, j)),
          style: 'numeric',
        });
        i = j;
        continue;
      }
      i += 1; // lone colon
      continue;
    }

    if (c === '?') {
      tokens.push({ kind: 'placeholder', start: i, end: i + 1, style: 'unnamed' });
      i += 1;
      continue;
    }

    if (c === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (c === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }

    i += 1;
  }

  return tokens;
}

/** Placeholder facts for the strictness checks. */
export function scanPlaceholders(sql: string): PlaceholderScan {
  const named: string[] = [];
  const seen = new Set<string>();
  let unnamed = 0;
  let maxNumeric = 0;
  let usesNamed = false;
  let usesDollar = false;

  for (const token of scanSql(sql)) {
    if (token.kind !== 'placeholder') continue;
    if (token.style === 'named') {
      usesNamed = true;
      if (!seen.has(token.name as string)) {
        seen.add(token.name as string);
        named.push(token.name as string);
      }
    } else if (token.style === 'unnamed') {
      unnamed += 1;
    } else {
      maxNumeric = Math.max(maxNumeric, token.index as number);
      if (token.style === 'dollar') usesDollar = true;
    }
  }

  const usesUnnamed = unnamed > 0;
  const usesNumeric = maxNumeric > 0;
  return {
    mode: usesNamed ? 'named' : usesUnnamed || usesNumeric ? 'positional' : 'none',
    named,
    unnamed,
    maxNumeric,
    usesNamed,
    usesUnnamed,
    usesNumeric,
    usesDollar,
    mixed: usesNamed && (usesUnnamed || usesNumeric),
    mixedPositional: usesUnnamed && usesNumeric,
  };
}

/**
 * Mask all string literals for event payloads: contents are replaced by
 * an ellipsis, placeholders and structure stay readable. Values bound as
 * parameters never appear here by construction.
 */
export function maskSql(sql: string): string {
  const parts: string[] = [];
  let last = 0;
  for (const token of scanSql(sql)) {
    if (token.kind !== 'string') continue;
    parts.push(sql.slice(last, token.start), "'\u2026'");
    last = token.end;
  }
  parts.push(sql.slice(last));
  return parts.join('');
}
