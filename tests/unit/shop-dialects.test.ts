/**
 * Shape guard for the shop dialect resource (tests/integration/shop-
 * dialects.json). The corpus consumes the JSON untyped (structural
 * cast in shop-corpus.ts), so this suite is what fails fast when the
 * resource drifts - without needing any database.
 */
import { describe, expect, it } from 'vitest';
import { SHOP_DIALECTS } from '../integration/shop-corpus';
import type { ShopDriver } from '../integration/shop-corpus';
import { COLUMN_CATEGORIES } from '../../src/result-metadata';

const DRIVERS: ShopDriver[] = ['oracle', 'pg', 'mariadb'];

describe('shop dialect resource (shop-dialects.json)', () => {
  for (const driver of DRIVERS) {
    describe(driver, () => {
      const dialect = SHOP_DIALECTS[driver];

      it('exists with the full field set', () => {
        expect(dialect).toBeDefined();
        expect(dialect.drops.length).toBeGreaterThan(0);
        expect(dialect.creates.length).toBeGreaterThan(0);
        expect(dialect.missingObject.length).toBeGreaterThan(0);
        for (const list of [dialect.codes.unique, dialect.codes.check, dialect.codes.fk]) {
          expect(list.length).toBeGreaterThan(0);
          for (const code of list) expect(typeof code).toBe('string');
        }
      });

      it('carries the four model tables: drops recycle what creates build', () => {
        expect(dialect.drops).toHaveLength(4); // order_items, orders, customers, raw_payload
        expect(dialect.creates).toHaveLength(6); // 4 tables + 2 indexes
        for (const sql of [...dialect.drops, ...dialect.creates]) {
          expect(typeof sql).toBe('string');
          expect(sql.length).toBeGreaterThan(0);
        }
        for (const table of ['customers', 'orders', 'order_items', 'raw_payload']) {
          expect(dialect.creates.some((sql) => sql.includes(`TABLE ${table}`))).toBe(true);
          expect(dialect.drops.some((sql) => sql.includes(table))).toBe(true);
        }
      });

      it('describes the six customers columns for the step-1 metadata check', () => {
        expect(dialect.customersMeta).toHaveLength(6);
        expect(dialect.customersMeta.map((column) => column.name)).toEqual([
          expect.any(String),
          expect.any(String),
          expect.any(String),
          expect.any(String),
          expect.any(String),
          expect.any(String),
        ]);
        for (const column of dialect.customersMeta) {
          expect(typeof column.name).toBe('string');
          expect(typeof column.dbTypeName).toBe('string');
          expect(typeof column.nullable).toBe('boolean');
          // P7: every expected column names a category of the shared set
          expect(COLUMN_CATEGORIES).toContain(column.category);
        }
      });
    });
  }

  it('pins the live category vector per dialect, with parity except the documented identity divergence', () => {
    // The offline identical-dataset parity (tests/unit/result-metadata.test.ts)
    // uses a DECLARED integer column per driver; the live shop model spells
    // its identity NUMBER unconstrained on Oracle (measured: precision 0 /
    // scale -127), which honestly categories as `numeric` - the one
    // documented divergence. Everything else must stay identical.
    const parity = ['text', 'text', 'numeric', 'integer', 'timestamp']; // columns 2..6
    for (const driver of DRIVERS) {
      const categories = SHOP_DIALECTS[driver].customersMeta.map((column) => column.category);
      expect(categories.slice(1), driver).toEqual(parity);
    }
    expect(SHOP_DIALECTS.oracle.customersMeta[0]?.category).toBe('numeric');
    expect(SHOP_DIALECTS.pg.customersMeta[0]?.category).toBe('integer');
    expect(SHOP_DIALECTS.mariadb.customersMeta[0]?.category).toBe('integer');
  });
});
