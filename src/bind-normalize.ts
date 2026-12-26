/**
 * Bind normalization and strictness checks (roadmap.md 3.1, 3.2).
 * All checks run here, vendor-neutral, BEFORE any roundtrip; each
 * violation raises one code of the unified family (mapping documented in
 * docs/contract.md). Shape violations of a BindSpec are programming
 * errors and raise TypeError, contract violations raise
 * ConnectorContractError.
 */
import { ConnectorContractError } from './errors.js';
import type { PlaceholderScan } from './bind-scan.js';
import type {
  BindDirection,
  BindSpec,
  Bindings,
  ExtraBindsPolicy,
  NormalizedBind,
  ResolvedBindMode,
} from './types.js';

/** Non-fatal contract notice collected during normalization. */
export interface NormalizationWarning {
  code: 'out-default-type' | 'out-default-size' | 'extra-binds-ignored';
  message: string;
  bindName?: string;
}

export interface NormalizedBinds {
  mode: ResolvedBindMode;
  /** Named binds in placeholder first-appearance order; positional in index order. */
  binds: NormalizedBind[];
  warnings: NormalizationWarning[];
}

const DIRECTIONS: readonly string[] = ['in', 'out', 'inout'];
const SPEC_KEYS: readonly (keyof BindSpec)[] = ['val', 'dir', 'type', 'maxSize', 'maxArraySize'];

/**
 * Vendor-neutral type name derived from a JS value (roadmap 3.1 short
 * form). `undefined` means "no type to offer" (null/undefined binds);
 * the adapter's vendor default applies there.
 */
export function deriveBindType(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  switch (typeof value) {
    case 'number':
      return 'number';
    case 'bigint':
      return 'bigint';
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'function':
    case 'symbol':
      throw new TypeError(`[db-connector] cannot bind a ${typeof value} value`);
    default:
      break;
  }
  if (value instanceof Date) return 'date';
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || value instanceof DataView) {
    return 'binary';
  }
  if (Array.isArray(value)) return 'array';
  return 'object';
}

/** Plain objects (and null-prototype objects) in bind position are BindSpecs. */
function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function specFrom(value: unknown): BindSpec | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (!isPlainObject(value)) return undefined; // Date, Uint8Array, class instances: values
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!SPEC_KEYS.includes(key as keyof BindSpec)) {
      throw new TypeError(
        `[db-connector] unknown BindSpec property "${key}"; ` +
          `bind plain values as { val: ... } (roadmap 3.1)`,
      );
    }
  }
  return candidate as BindSpec;
}

function checkPositiveInt(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`[db-connector] BindSpec ${name} must be a positive integer`);
  }
  return value;
}

function normalizeEntry(
  raw: unknown,
  label: string,
  warnings: NormalizationWarning[],
): NormalizedBind {
  const spec = specFrom(raw);
  let val: unknown = raw;
  let dir: BindDirection = 'in';
  let type: string | undefined;
  let explicitType = false;
  let maxSize: number | undefined;
  let maxArraySize: number | undefined;

  if (spec !== undefined) {
    val = spec.val;
    if (spec.dir !== undefined) {
      if (typeof spec.dir !== 'string' || !DIRECTIONS.includes(spec.dir)) {
        throw new TypeError(
          `[db-connector] BindSpec dir must be one of ${DIRECTIONS.join(', ')}, got "${String(spec.dir)}"`,
        );
      }
      dir = spec.dir as BindDirection;
    }
    if (spec.type !== undefined) {
      if (typeof spec.type !== 'string' || spec.type === '') {
        throw new TypeError('[db-connector] BindSpec type must be a non-empty string');
      }
      type = spec.type;
      explicitType = true;
    }
    maxSize = checkPositiveInt('maxSize', spec.maxSize);
    maxArraySize = checkPositiveInt('maxArraySize', spec.maxArraySize);
  }

  if (dir === 'in' || dir === 'inout') {
    type = type ?? deriveBindType(val);
  } else if (!explicitType) {
    type = undefined;
  }

  if (dir !== 'in' && !explicitType) {
    warnings.push({
      code: 'out-default-type',
      bindName: label,
      message:
        `OUT bind "${label}" has no explicit type; vendor defaults apply ` +
        `(Oracle silently uses STRING/200). Declare type explicitly.`,
    });
  }
  if (dir !== 'in' && explicitType && maxSize === undefined && (type === 'string' || type === 'binary')) {
    warnings.push({
      code: 'out-default-size',
      bindName: label,
      message:
        `OUT bind "${label}" has no maxSize; the vendor default caps the value ` +
        `(Oracle: 200 bytes). Declare maxSize explicitly.`,
    });
  }

  const bind: NormalizedBind = { dir, val: dir === 'out' ? undefined : val, typeDerived: !explicitType && type !== undefined };
  if (type !== undefined) bind.type = type;
  if (maxSize !== undefined) bind.maxSize = maxSize;
  if (maxArraySize !== undefined) bind.maxArraySize = maxArraySize;
  return bind;
}

function hasOutBinds(binds: NormalizedBind[]): boolean {
  return binds.some((b) => b.dir !== 'in');
}

/**
 * Run all roadmap 3.2 checks and produce adapter-ready binds.
 * `policy` controls surplus values only (roadmap 3.2 row 3 and the
 * ExtraBindsPolicy escape hatch); missing values are always hard errors.
 */
export function normalizeBinds(
  scan: PlaceholderScan,
  bindsIn: Bindings | undefined,
  policy: ExtraBindsPolicy,
): NormalizedBinds {
  const binds = bindsIn ?? undefined; // null binds mean "no binds" (node-oracledb parity)
  if (policy !== 'error' && policy !== 'ignore') {
    throw new TypeError(`[db-connector] extraBinds must be 'error' or 'ignore'`);
  }
  const warnings: NormalizationWarning[] = [];
  const isPositionalInput = Array.isArray(binds);
  const isNamedInput =
    binds !== undefined && !isPositionalInput && typeof binds === 'object';

  // Statement-internal mixing is always a contract error (roadmap 3.1).
  if (scan.mixed || scan.mixedPositional) {
    throw new ConnectorContractError(
      'mixed-bind-modes',
      'statement mixes named and positional placeholders; use one bind mode per statement ' +
        '(roadmap 3.1, Oracle NJS-055)',
    );
  }

  if (isPositionalInput) {
    if (scan.usesNamed) {
      throw new ConnectorContractError(
        'mixed-bind-modes',
        'positional bind array given but the statement uses named :name placeholders ' +
          '(roadmap 3.1, Oracle NJS-055)',
      );
    }
    return { ...positionals(scan, binds, policy, warnings), warnings };
  }

  if (isNamedInput) {
    if (scan.mode === 'positional') {
      throw new ConnectorContractError(
        'mixed-bind-modes',
        'named bind object given but the statement uses positional placeholders ' +
          '(roadmap 3.1, Oracle NJS-055)',
      );
    }
    return { ...nameds(scan, binds as Record<string, unknown>, policy, warnings), warnings };
  }

  if (binds !== undefined && typeof binds !== 'object') {
    throw new TypeError('[db-connector] binds must be an object, an array, or undefined');
  }

  // No binds given: legal only when the statement has no placeholders.
  if (scan.usesNamed) {
    throw new ConnectorContractError(
      'unknown-placeholder',
      `statement has placeholder(s) :${scan.named.join(', :')} but no bind values were given ` +
        `(roadmap 3.2: placeholder without value)`,
    );
  }
  const required = Math.max(scan.unnamed, scan.maxNumeric);
  if (required > 0) {
    throw new ConnectorContractError(
      'unknown-placeholder',
      `statement has ${required} placeholder(s) but no bind values were given ` +
        `(roadmap 3.2: placeholder without value)`,
    );
  }
  return { mode: 'none', binds: [], warnings };
}

function nameds(
  scan: PlaceholderScan,
  input: Record<string, unknown>,
  policy: ExtraBindsPolicy,
  warnings: NormalizationWarning[],
): { mode: ResolvedBindMode; binds: NormalizedBind[] } {
  const keys = new Set(Object.keys(input));
  for (const name of scan.named) {
    if (!keys.has(name)) {
      throw new ConnectorContractError(
        'unknown-placeholder',
        `placeholder :${name} has no bind value (roadmap 3.2: placeholder without value)`,
      );
    }
  }

  const surplus = [...keys.keys()].filter((key) => !scan.named.includes(key));
  if (surplus.length > 0 && policy === 'error') {
    throw new ConnectorContractError(
      'missing-placeholder',
      `bind key(s) ${surplus.map((k) => `"${k}"`).join(', ')} have no placeholder in the statement ` +
        `(roadmap 3.2: bind key without placeholder; extraBinds: 'ignore' is the escape hatch)`,
    );
  }
  if (surplus.length > 0) {
    warnings.push({
      code: 'extra-binds-ignored',
      message:
        `bind key(s) ${surplus.map((k) => `"${k}"`).join(', ')} have no placeholder and were ` +
        `dropped via extraBinds: 'ignore' (roadmap 3.2 escape hatch)`,
    });
  }

  const binds = scan.named.map((name) => {
    const bind = normalizeEntry(input[name], name, warnings);
    bind.name = name;
    return bind;
  });
  return { mode: scan.mode === 'none' ? 'named' : scan.mode, binds };
}

function positionals(
  scan: PlaceholderScan,
  input: unknown[],
  policy: ExtraBindsPolicy,
  warnings: NormalizationWarning[],
): { mode: ResolvedBindMode; binds: NormalizedBind[] } {
  const useNumeric = scan.maxNumeric > 0;
  const required = useNumeric ? scan.maxNumeric : scan.unnamed;

  if (input.length < required) {
    throw new ConnectorContractError(
      'unknown-placeholder',
      `statement has ${required} placeholder(s) but only ${input.length} value(s) were given ` +
        `(roadmap 3.2: placeholder without value)`,
    );
  }
  if (input.length > required) {
    if (policy === 'error') {
      throw new ConnectorContractError(
        'extra-bind-value',
        `${input.length} values were given but the statement has only ${required} placeholder(s) ` +
          `(roadmap 3.2: too many values; extraBinds: 'ignore' is the escape hatch)`,
      );
    }
    warnings.push({
      code: 'extra-binds-ignored',
      message:
        `${input.length - required} surplus value(s) were dropped via extraBinds: 'ignore' ` +
        `(roadmap 3.2 escape hatch)`,
    });
  }

  const binds: NormalizedBind[] = [];
  for (let slot = 0; slot < required; slot += 1) {
    const bind = normalizeEntry(input[slot], String(slot + 1), warnings);
    bind.index = slot;
    binds.push(bind);
  }
  return { mode: required > 0 ? 'positional' : 'none', binds };
}

/** True when the normalized binds carry OUT/INOUT entries (capability gate). */
export function requiresOutBinds(binds: NormalizedBind[]): boolean {
  return hasOutBinds(binds);
}
