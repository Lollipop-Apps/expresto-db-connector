/**
 * PostgreSQL bind translation (roadmap.md 3.3, P4): the connector lexer
 * that turns vendor-neutral placeholders into pg's positional `$n`
 * notation. A real lexer over the shared `scanSql` scanner (P1), never a
 * regex: single-quoted strings (incl. `''` and `E''` escapes and time
 * literals like `'12:30:00'`), dollar-quoted blocks, double-quoted
 * identifiers, `--` and nested `/* *\/` comments are skipped verbatim,
 * and `::` casts, `:=` assignments and array slices `a[1:2]` are never
 * touched. Precedent for the paranoia: oracle/node-oracledb#1605
 * (apostrophe in a comment caused a bogus NJS-055-class error, fixed in
 * 6.2). The adversarial golden corpus lives in
 * `tests/unit/pg-bind.test.ts` and is a permanent CI gate (roadmap 3.3).
 *
 * Translation rules (roadmap 3.3, pinned):
 * - repeated `:name` placeholders reuse the same `$n`; values are built
 *   in first-appearance order (identical to the core's normalized bind
 *   order, because both read the same scan),
 * - unnamed `?` placeholders become `$1..$k` in appearance order,
 * - numeric placeholders `:n` / `$n` keep their slot: `:2` -> `$2`
 *   (values fill slots in index order),
 * - statement text outside placeholder tokens passes through byte-exact;
 *   the wrapper rewrites nothing else (roadmap 4).
 */
import { ConnectorContractError } from '../errors.js';
import { scanSql } from '../bind-scan.js';
import type { PlaceholderScan } from '../bind-scan.js';
import type { NormalizedBind, ResolvedBindMode } from '../types.js';

/** Which normalized bind supplies one `$n` parameter. */
export interface PgBindParam {
  /** Bind name (named mode). */
  name?: string;
  /** 0-based normalized bind slot (positional mode). */
  index?: number;
}

/** Result of translating one statement into pg placeholder notation. */
export interface PgTranslation {
  /** Statement text with all placeholders spelled `$1..$n`. */
  sql: string;
  /**
   * Parameter slots: `params[k]` describes which bind feeds `$${k + 1}`.
   * Length is the highest placeholder number; positional statements may
   * leave no holes (the core fills every slot up to the highest index).
   */
  params: PgBindParam[];
  /** Highest placeholder number (0 for statements without placeholders). */
  paramCount: number;
}

function rejectMixed(): never {
  throw new ConnectorContractError(
    'mixed-bind-modes',
    'pg adapter: statement mixes named :name and positional $n/:n placeholders; ' +
      'use one bind mode per statement (roadmap 3.1, Oracle NJS-055)',
  );
}

/**
 * Translate one statement into pg `$n` notation using the shared core
 * scanner. `mode` is the core-resolved bind mode; it pins the reading of
 * numeric/unnamed placeholders and makes cross-mode tokens (which the
 * core strictness already rejects over the public surface) a hard error
 * here as well, because the adapter may be driven directly.
 */
export function translatePgSql(sql: string, mode: ResolvedBindMode): PgTranslation {
  const tokens = scanSql(sql);
  const params: PgBindParam[] = [];
  const namedSlots = new Map<string, number>();
  let unnamedSeen = 0;

  const assignNamed = (name: string): number => {
    const existing = namedSlots.get(name);
    if (existing !== undefined) return existing;
    const slot = params.length + 1;
    params.push({ name });
    namedSlots.set(name, slot);
    return slot;
  };

  const assignSlot = (slot: number): number => {
    while (params.length < slot) params.push({ index: params.length });
    params[slot - 1] = { index: slot - 1 };
    return slot;
  };

  const parts: string[] = [];
  let last = 0;
  for (const token of tokens) {
    if (token.kind !== 'placeholder') continue;
    let number: number;
    switch (token.style) {
      case 'named':
        if (mode === 'positional') rejectMixed();
        number = assignNamed(token.name as string);
        break;
      case 'unnamed':
        if (mode === 'named') rejectMixed();
        unnamedSeen += 1;
        number = assignSlot(unnamedSeen);
        break;
      case 'numeric':
      case 'dollar':
        if (mode === 'named') rejectMixed();
        number = assignSlot(token.index as number);
        break;
      default:
        number = 0; // unreachable: the scanner emits exactly the four styles
    }
    parts.push(sql.slice(last, token.start), `$${number}`);
    last = token.end;
  }
  parts.push(sql.slice(last));

  return { sql: parts.join(''), params, paramCount: params.length };
}

/**
 * Consistency guard used by the golden corpus: a translated statement
 * must contain no named placeholders left, and its scan must agree with
 * the translation on the parameter count.
 */
export function translatedScanAgrees(scan: PlaceholderScan, translation: PgTranslation): boolean {
  if (scan.usesNamed) return false;
  return scan.maxNumeric === translation.paramCount;
}

/**
 * Build the pg `values` array for one translation: `values[k]` feeds
 * `$${k + 1}`. Named binds are looked up by name (the core's first-
 * appearance order and the translation agree by construction, the lookup
 * keeps the adapter safe when driven directly); positional binds fill
 * their slot. Missing binds bind NULL (the core strictness normally
 * rules this out before the adapter is reached).
 */
export function buildPgValues(
  translation: PgTranslation,
  binds: readonly NormalizedBind[],
): unknown[] {
  const values: unknown[] = [];
  let byName: Map<string, NormalizedBind> | undefined;
  for (let slot = 0; slot < translation.paramCount; slot += 1) {
    const param: PgBindParam | undefined = translation.params[slot];
    let bind: NormalizedBind | undefined;
    if (param?.name !== undefined) {
      byName ??= new Map(binds.map((entry) => [entry.name ?? '', entry]));
      bind = byName.get(param.name);
    } else if (param?.index !== undefined) {
      bind = binds[param.index];
    }
    values.push(bind === undefined ? null : bind.val);
  }
  return values;
}
