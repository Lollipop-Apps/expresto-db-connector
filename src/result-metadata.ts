/**
 * Result metadata core (roadmap P7): the vendor-neutral column category
 * and its per-driver mapping table. The adapters normalize their raw
 * vendor descriptors onto `ColumnMetaData` (src/types.ts) and derive the
 * `category` through `normalizeColumnCategory`; the table below is the
 * published mapping (docs/contract.md "Result metadata") and is pinned
 * offline by `tests/unit/result-metadata.test.ts` on an identical
 * logical column set across all three drivers.
 *
 * Rule 6 (no vendor leakage) holds: this module is pure data keyed by
 * the vendor's type NAME string - it never imports a vendor type and
 * never inspects values. A type the table does not know categories as
 * `'unknown'` (honest fallback, never a guess); consumers then read the
 * unfiltered `vendorType`/`vendorValue` passthrough.
 */
import type { DriverName } from './capabilities.js';

/**
 * Vendor-neutral column category (v1 set). The six families the P7
 * contract test proves identical across the three drivers are
 * `integer`, `numeric`, `text`, `date`, `timestamp`, `binary`; the rest
 * cover what the v1 drivers can report.
 */
export type ColumnCategory =
  | 'boolean'
  | 'integer'
  | 'numeric'
  | 'floating'
  | 'text'
  | 'binary'
  | 'date'
  | 'time'
  | 'timestamp'
  | 'interval'
  | 'json'
  | 'rowid'
  | 'unknown';

/** Every category value, in declaration order (guards and docs). */
export const COLUMN_CATEGORIES: readonly ColumnCategory[] = [
  'boolean',
  'integer',
  'numeric',
  'floating',
  'text',
  'binary',
  'date',
  'time',
  'timestamp',
  'interval',
  'json',
  'rowid',
  'unknown',
];

/**
 * Per-driver mapping table: lowercased vendor type name -> category.
 * Keyed by the `dbTypeName` the respective adapter's normalizer emits
 * (oracle: node-oracledb `dbTypeName`; mariadb: the wire name from
 * `mariadbColumnTypeName` including the binary-collation split; pg: the
 * `pg_type.typname` catalog name or the static OID map fallback).
 * Names absent here category as `'unknown'` on purpose: an unmapped
 * vendor type is stated, not guessed.
 */
export const TYPE_CATEGORY_MAP: Readonly<Record<DriverName, Readonly<Record<string, ColumnCategory>>>> = {
  oracle: {
    // NUMBER is the one name whose category depends on the declared
    // scale - handled by the documented rule in normalizeColumnCategory.
    number: 'numeric',
    float: 'floating',
    real: 'floating',
    'binary_float': 'floating',
    'binary_double': 'floating',
    char: 'text',
    nchar: 'text',
    varchar2: 'text',
    nvarchar2: 'text',
    clob: 'text',
    nclob: 'text',
    blob: 'binary',
    bfile: 'binary',
    raw: 'binary',
    'long raw': 'binary',
    date: 'date',
    timestamp: 'timestamp',
    'timestamp with time zone': 'timestamp',
    'timestamp with local time zone': 'timestamp',
    'interval year to month': 'interval',
    'interval day to second': 'interval',
    rowid: 'rowid',
    urowid: 'rowid',
  },
  mariadb: {
    decimal: 'numeric',
    tinyint: 'integer',
    smallint: 'integer',
    int: 'integer',
    mediumint: 'integer',
    bigint: 'integer',
    year: 'integer',
    float: 'floating',
    double: 'floating',
    char: 'text',
    varchar: 'text',
    tinytext: 'text',
    text: 'text',
    mediumtext: 'text',
    longtext: 'text',
    enum: 'text',
    set: 'text',
    binary: 'binary',
    varbinary: 'binary',
    tinyblob: 'binary',
    blob: 'binary',
    mediumblob: 'binary',
    longblob: 'binary',
    date: 'date',
    time: 'time',
    datetime: 'timestamp',
    timestamp: 'timestamp',
    json: 'json',
  },
  pg: {
    bool: 'boolean',
    int2: 'integer',
    int4: 'integer',
    int8: 'integer',
    numeric: 'numeric',
    float4: 'floating',
    real: 'floating',
    float8: 'floating',
    bpchar: 'text',
    varchar: 'text',
    text: 'text',
    name: 'text',
    uuid: 'text',
    bytea: 'binary',
    date: 'date',
    time: 'time',
    timetz: 'time',
    timestamp: 'timestamp',
    timestamptz: 'timestamp',
    interval: 'interval',
    json: 'json',
    jsonb: 'json',
  },
};

/**
 * Oracle NUMBER carries the integer-or-decimal decision in the declared
 * scale, not in the name (all three shop-identity facts live in one
 * type). Pinned rule: a declared scale in [-84, 0] (0 = integer,
 * negative = rounded to a power of ten, both integral) categories as
 * `integer`; anything else - unconstrained NUMBER (internal marker
 * scale -127 or no scale reported) and scale > 0 - categories as
 * `numeric`, the honest superset for a value that may have decimals.
 */
const ORACLE_NUMBER_INTEGER_MIN_SCALE = -84;

/**
 * Category of one column from the driver id and the normalized vendor
 * type name. `scale` is consulted only for Oracle NUMBER (the documented
 * rule above); other names ignore it. Unknown names (and the adapters'
 * `'UNKNOWN'` fallback) category as `'unknown'`.
 */
export function normalizeColumnCategory(
  driver: DriverName,
  dbTypeName: string,
  scale?: number,
): ColumnCategory {
  const key = dbTypeName.toLowerCase();
  if (driver === 'oracle' && key === 'number') {
    return scale !== undefined && scale <= 0 && scale >= ORACLE_NUMBER_INTEGER_MIN_SCALE
      ? 'integer'
      : 'numeric';
  }
  return TYPE_CATEGORY_MAP[driver][key] ?? 'unknown';
}
