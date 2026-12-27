/**
 * P7 offline contract test (card criterion 2 + 3): the identical logical
 * column set - the six parity families integer/numeric/text/date/
 * timestamp/binary - is pushed through all three adapter normalizers and
 * checked against the published mapping table (docs/contract.md "Result
 * metadata"). The per-driver vendor descriptors live in
 * result-metadata.json (JSON resource, same SonarJS-clone rationale as
 * shop-dialects.json); this file is the shape guard and the harness.
 *
 * The Oracle `dbType` codes in the resource are SYNTHETIC: the
 * vendorValue assertion is identity through the normalizer, never a
 * claim about which numeric code node-oracledb reports.
 */
import { describe, expect, it } from 'vitest';
import raw from './result-metadata.json';
import { normalizeOracleMetaData } from '../../src/adapters/oracle';
import type { OracleMetaDataEntry } from '../../src/adapters/oracle';
import { normalizeMariaDbMetaData } from '../../src/adapters/mariadb';
import type { MariaDbColumn } from '../../src/adapters/mariadb';
import { describeColumn } from '../../src/adapters/pg';
import type { ColumnCatalogEntry, PgField } from '../../src/adapters/pg';
import {
  COLUMN_CATEGORIES,
  normalizeColumnCategory,
  TYPE_CATEGORY_MAP,
} from '../../src/result-metadata';
import type { ColumnCategory } from '../../src/result-metadata';
import type { DriverName } from '../../src/capabilities';

// ---------------------------------------------------------------------------
// resource shape (loose cast like shop-dialects.json; guarded below)
// ---------------------------------------------------------------------------

interface ParityFamily {
  family: string;
  category: string;
}

interface OracleExtra {
  entry: OracleMetaDataEntry;
  dbTypeName?: string;
  category: string;
}

interface MariaDbExtra {
  column: Record<string, unknown> & { name: string };
  dbTypeName: string;
  nullable?: boolean;
  category: string;
}

interface PgExtra {
  field: PgField;
  entry: { notNull: boolean; typName: string; typMod: number } | null;
  dbTypeName?: string;
  category: string;
}

interface RawData {
  parity: ParityFamily[];
  oracle: { parity: OracleMetaDataEntry[]; extra: OracleExtra[] };
  mariadb: { parity: Record<string, unknown>[]; extra: MariaDbExtra[] };
  pg: { parity: { field: PgField; entry: ColumnCatalogEntry | null }[]; extra: PgExtra[] };
}

const data = raw as unknown as RawData;

/** MariaDB wire columns carry `name()` as a method; the resource is plain data. */
function asMariaDbColumn(spec: Record<string, unknown>): MariaDbColumn {
  const { name, ...rest } = spec;
  return { ...rest, name: () => String(name) } as unknown as MariaDbColumn;
}

const isCategory = (value: string): boolean => (COLUMN_CATEGORIES as readonly string[]).includes(value);

// ---------------------------------------------------------------------------
// shape guard: the resource may never drift silently
// ---------------------------------------------------------------------------

describe('result-metadata.json shape guard', () => {
  it('carries exactly the six parity families the P7 contract names', () => {
    expect(data.parity.map((entry) => entry.family)).toEqual([
      'integer',
      'numeric',
      'text',
      'date',
      'timestamp',
      'binary',
    ]);
    for (const entry of data.parity) expect(isCategory(entry.category)).toBe(true);
  });

  it('gives every driver the same parity column count (identical dataset)', () => {
    for (const driver of ['oracle', 'mariadb', 'pg'] as const) {
      expect(data[driver].parity).toHaveLength(data.parity.length);
    }
  });

  it('expects only known categories everywhere', () => {
    for (const extra of data.oracle.extra) expect(isCategory(extra.category)).toBe(true);
    for (const extra of data.mariadb.extra) expect(isCategory(extra.category)).toBe(true);
    for (const extra of data.pg.extra) expect(isCategory(extra.category)).toBe(true);
  });
});

describe('mapping table (src/result-metadata.ts)', () => {
  it('covers all three drivers with valid categories and lowercase keys', () => {
    const drivers: DriverName[] = ['oracle', 'mariadb', 'pg'];
    for (const driver of drivers) {
      const table = TYPE_CATEGORY_MAP[driver];
      for (const [name, category] of Object.entries(table)) {
        expect(name).toBe(name.toLowerCase());
        expect(isCategory(category)).toBe(true);
      }
    }
  });

  it('categories every name case-insensitively (oracle reports uppercase)', () => {
    expect(normalizeColumnCategory('oracle', 'VARCHAR2')).toBe('text');
    expect(normalizeColumnCategory('oracle', 'varchar2')).toBe('text');
    expect(normalizeColumnCategory('pg', 'INT8')).toBe('integer');
  });

  it('falls back to unknown for unmapped names and the UNKNOWN sentinel - never a guess', () => {
    expect(normalizeColumnCategory('pg', 'geometry')).toBe('unknown');
    expect(normalizeColumnCategory('mariadb', 'UNKNOWN')).toBe('unknown');
    expect(normalizeColumnCategory('oracle', 'UNKNOWN')).toBe('unknown');
  });

  it('pins the Oracle NUMBER scale rule at every documented boundary', () => {
    expect(normalizeColumnCategory('oracle', 'NUMBER')).toBe('numeric'); // no scale reported
    expect(normalizeColumnCategory('oracle', 'NUMBER', 2)).toBe('numeric');
    expect(normalizeColumnCategory('oracle', 'NUMBER', 0)).toBe('integer');
    expect(normalizeColumnCategory('oracle', 'NUMBER', -2)).toBe('integer');
    expect(normalizeColumnCategory('oracle', 'NUMBER', -84)).toBe('integer'); // last valid declared scale
    expect(normalizeColumnCategory('oracle', 'NUMBER', -85)).toBe('numeric'); // below the declared range
    expect(normalizeColumnCategory('oracle', 'NUMBER', -127)).toBe('numeric'); // unconstrained marker
  });
});

// ---------------------------------------------------------------------------
// parity: one identical logical column set through all three normalizers
// ---------------------------------------------------------------------------

describe('parity families through all three normalizers (identical dataset)', () => {
  it('oracle: categories, name path and vendorValue identity', () => {
    const columns = normalizeOracleMetaData(data.oracle.parity);
    columns.forEach((column, i) => {
      const expected = data.parity[i]!;
      expect(column.category, `${column.name} -> ${expected.family}`).toBe(expected.category);
      expect(column.vendorValue).toBe(data.oracle.parity[i]!.dbType);
      expect(column.vendorType).toBe(data.oracle.parity[i]);
    });
  });

  it('mariadb: categories, binary-collation split and vendorValue identity', () => {
    const columns = normalizeMariaDbMetaData(data.mariadb.parity.map(asMariaDbColumn));
    columns.forEach((column, i) => {
      const expected = data.parity[i]!;
      expect(column.category, `${column.name} -> ${expected.family}`).toBe(expected.category);
      const spec = data.mariadb.parity[i] as { columnType: number };
      expect(column.vendorValue).toBe(spec.columnType);
    });
    // the binary column stayed binary and the text column stayed text
    expect(columns[5]?.dbTypeName).toBe('blob');
    expect(columns[2]?.dbTypeName).toBe('varchar');
  });

  it('pg: categories, catalog-backed nullability and vendorValue = OID', () => {
    data.pg.parity.forEach((spec, i) => {
      const column = describeColumn(spec.field, spec.entry ?? undefined);
      const expected = data.parity[i]!;
      expect(column.category, `${spec.field.name} -> ${expected.family}`).toBe(expected.category);
      expect(column.vendorValue).toBe(spec.field.dataTypeID);
      expect(column.vendorType).toBe(spec.field);
      expect(column.nullable).toBe(!(spec.entry?.notNull ?? false));
    });
    // numeric(12,2) typmod still yields precision/scale (P4 behavior kept)
    const dec = describeColumn(data.pg.parity[1]!.field, data.pg.parity[1]!.entry!);
    expect(dec).toMatchObject({ precision: 12, scale: 2 });
  });

  it('the same six families come out identical on all three drivers', () => {
    const oracle = normalizeOracleMetaData(data.oracle.parity).map((column) => column.category);
    const mariadb = normalizeMariaDbMetaData(data.mariadb.parity.map(asMariaDbColumn)).map(
      (column) => column.category,
    );
    const pg = data.pg.parity.map((spec) => describeColumn(spec.field, spec.entry ?? undefined).category);
    const expected = data.parity.map((entry) => entry.category) as ColumnCategory[];
    expect(oracle).toEqual(expected);
    expect(mariadb).toEqual(expected);
    expect(pg).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// per-driver coverage beyond the parity set (mapping table rows)
// ---------------------------------------------------------------------------

describe('per-driver mapping coverage', () => {
  it('oracle: scale rule, floating, LOB, TZ, interval, ROWID and the UNKNOWN fallback', () => {
    const columns = normalizeOracleMetaData(data.oracle.extra.map((spec) => spec.entry));
    columns.forEach((column, i) => {
      const spec = data.oracle.extra[i]!;
      expect(column.category, `${spec.entry.name} (${spec.entry.dbTypeName})`).toBe(spec.category);
      if (spec.dbTypeName !== undefined) expect(column.dbTypeName).toBe(spec.dbTypeName);
      if (spec.entry.dbType === undefined) expect(column).not.toHaveProperty('vendorValue');
    });
  });

  it('mariadb: name-path types, binary collation, dataTypeName preference and UNKNOWN', () => {
    const columns = normalizeMariaDbMetaData(data.mariadb.extra.map((spec) => asMariaDbColumn(spec.column)));
    columns.forEach((column, i) => {
      const spec = data.mariadb.extra[i]!;
      expect(column.category, `${spec.column.name} (${spec.dbTypeName})`).toBe(spec.category);
      expect(column.dbTypeName).toBe(spec.dbTypeName);
      if (spec.nullable !== undefined) expect(column.nullable).toBe(spec.nullable);
    });
  });

  it('pg: OID-map fallback for expressions, catalog names, UNKNOWN OIDs', () => {
    data.pg.extra.forEach((spec) => {
      const column = describeColumn(spec.field, spec.entry ?? undefined);
      expect(column.category, `${spec.field.name}`).toBe(spec.category);
      if (spec.dbTypeName !== undefined) expect(column.dbTypeName).toBe(spec.dbTypeName);
      if (spec.entry === null) expect(column).not.toHaveProperty('nullable');
      expect(column.vendorValue).toBe(spec.field.dataTypeID);
    });
  });
});
