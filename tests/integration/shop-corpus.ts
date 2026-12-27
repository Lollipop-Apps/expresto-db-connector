/**
 * Shared DDL/DML corpus for the `shop` model (roadmap T1,
 * docs/test-data-model.md): the ten corpus steps, identical assertions
 * on every driver, executed through the connector contract only
 * (`:name` binds, the unified `Connection.executeMany` since P6, the unified
 * error family). Vendor-specific SQL lives exclusively in the dialect
 * resource `shop-dialects.json` - nowhere else.
 *
 * The suite is the v1 release gate. It is repeatable back-to-back on
 * one instance: beforeAll drops-if-exists and recreates the four
 * tables, afterAll drops them again, and no assertion assumes identity
 * values (identity PKs are read back by business key).
 *
 * Measured pitfalls honored here (docs/test-data-model.md, 2026-12-25):
 * - Oracle thin never autocommits DDL-phase work implicitly the way the
 *   corpus expects, so setup ends with an explicit COMMIT via the
 *   adapter primitive before rollback/commit semantics are tested;
 * - `executeMany` reports a scalar `rowCount` unless per-row mode is
 *   requested, so the per-row sum is asserted when the vendor reports
 *   `dmlRowCounts` and via a COUNT(*) roundtrip otherwise;
 * - constraint failures must surface as `ConnectorError` with the exact
 *   vendor code preserved in `vendorCode` (never `.errorCode`);
 * - numeric columns may arrive as JS numbers (Oracle), strings (pg) or
 *   BigInts (MariaDB default), so every numeric assertion coerces via
 *   `Number()` and money compares in integer cents.
 *
 * Row shape is vendor passthrough until P7: Oracle returns arrays,
 * pg/MariaDB will return objects keyed in select order. `columnValues`
 * normalizes both readings; P7 will settle the canonical shape.
 *
 * Shared guards (error-family capture, drop-tolerant DDL) live once in
 * tests/harness/live-suite.ts, used by the P2 adapter suite as well.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { captureError, tryExecute } from '../harness/live-suite';
import type { Bindings, Connection, ExecuteManyResult } from '../../src/types';
import rawShopDialects from './shop-dialects.json';

export type ShopDriver = 'oracle' | 'pg' | 'mariadb';

/** One expected column of the step-1 metadata describe. */
export interface ShopColumn {
  name: string;
  dbTypeName: string;
  nullable: boolean;
  /** Expected normalized category (roadmap P7, docs/contract.md). */
  category: string;
}

/** Per-dialect facts the corpus cannot derive from the contract. */
export interface ShopDialect {
  /** DROP statements, children first; missing objects are tolerated. */
  drops: string[];
  /** CREATE statements from docs/test-data-model.md, dependency order. */
  creates: string[];
  /** Vendor codes meaning "object does not exist" (drop/describe probes). */
  missingObject: string[];
  /** Expected metadata describe of `customers` (corpus step 1). */
  customersMeta: ShopColumn[];
  /** Expected preserved vendor codes per violation family (step 7). */
  codes: { unique: string[]; check: string[]; fk: string[] };
}

/**
 * JSON resource shape: DDL verbatim, columns as [name, dbTypeName,
 * nullable, category] tuples. Kept minimal on purpose - the resource
 * is data.
 */
interface RawShopDialect {
  drops: string[];
  creates: string[];
  missingObject: string[];
  customersMeta: [string, string, boolean, string][];
  codes: { unique: string[]; check: string[]; fk: string[] };
}

/**
 * The dialect data itself lives in `shop-dialects.json`. Three
 * structurally identical per-dialect DDL/meta tables in TS are a
 * structural clone for the SonarCloud duplication engine even though
 * every SQL string differs (it flagged the oracle/pg pair as 105
 * duplicated lines); JSON is not duplication-analyzed. The resource
 * shape is guarded by tests/unit/shop-dialects.test.ts.
 */
const RAW_DIALECTS = rawShopDialects as unknown as Record<ShopDriver, RawShopDialect>;

export const SHOP_DIALECTS: Record<ShopDriver, ShopDialect> = Object.fromEntries(
  Object.entries(RAW_DIALECTS).map(([driver, raw]) => [
    driver,
    {
      drops: raw.drops,
      creates: raw.creates,
      missingObject: raw.missingObject,
      customersMeta: raw.customersMeta.map(([name, dbTypeName, nullable, category]) => ({
        name,
        dbTypeName,
        nullable,
        category,
      })),
      codes: raw.codes,
    } satisfies ShopDialect,
  ]),
) as Record<ShopDriver, ShopDialect>;

/** Batch result of the unified core entry (roadmap P6, docs/contract.md). */
export type ShopBatchResult = ExecuteManyResult;

/**
 * What a driver lane must provide: a contract connection plus the
 * remaining adapter-level seams the corpus needs (transaction end
 * primitives); array DML runs on the unified `Connection.executeMany`.
 */
export interface ShopContext {
  conn: Connection;
  /** Array DML through the unified core entry (roadmap P6). */
  batch(sql: string, rows: readonly Bindings[]): Promise<ShopBatchResult>;
  /** End the held autoCommit:false transaction by committing. */
  commitTx(): Promise<void>;
  /** End the held autoCommit:false transaction by rolling back. */
  rollbackTx(): Promise<void>;
}

/** Money helper: integer cents keep float noise out of the assertions. */
function cents(amount: number): number {
  return Math.round(amount * 100);
}

/** Vendor-passthrough row access (array today on Oracle, object later). */
export function columnValues(row: unknown): unknown[] {
  if (Array.isArray(row)) return row as unknown[];
  if (typeof row === 'object' && row !== null) return Object.values(row);
  return [row];
}

/**
 * Materialize a binary column to Buffer through plain JS protocols only:
 * eager bytes (pg bytea, MariaDB blob, any typed array) pass through,
 * stream-shaped vendor LOBs (node-oracledb thin `Lob`) are consumed via
 * async iteration. No vendor API names.
 */
async function toBytes(value: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in (value as object)
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of value as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new TypeError(`[shop-corpus] cannot materialize binary column of type ${typeof value}`);
}

/** INSERT statements reused across steps 2/4/6/7 (single spelling). */
const INSERT_CUSTOMER_SQL =
  'INSERT INTO customers (name, email, credit_limit, active) VALUES (:name, :email, :credit, :active)';
const INSERT_ITEM_SQL =
  'INSERT INTO order_items (order_id, position, product_name, qty, unit_price, amount) VALUES (:order_id, :position, :product_name, :qty, :unit_price, :amount)';

/** Steps 7a-7c share the shape: a violating action must surface as a
 * vendor-error ConnectorError whose preserved code belongs to the family. */
async function expectViolation(
  codes: readonly string[],
  action: () => Promise<unknown>,
): Promise<void> {
  const error = await captureError(action);
  expect(error.code).toBe('vendor-error');
  expect(codes).toContain(error.vendorCode);
  expect(error.cause).toBeInstanceOf(Error);
}

/**
 * Register the ten corpus steps of docs/test-data-model.md against the
 * current vitest suite. Called from inside a per-driver `describe`; the
 * factory runs lazily in beforeAll so pool creation matches suite timing.
 */
export function registerShopCorpus(driver: ShopDriver, makeContext: () => ShopContext): void {
  const dialect = SHOP_DIALECTS[driver];

  let ctx: ShopContext;

  // State carried between steps (identity PKs are never assumed).
  const customerIds = new Map<string, number>(); // by email
  const orderIds = new Map<string, number>(); // by order_no
  const expectedTotals = new Map<string, number>(); // order_no -> cents
  let adaItems = 0;

  async function scalar(sql: string, binds?: Bindings): Promise<unknown> {
    const result = await ctx.conn.execute(sql, binds);
    const row = result.rows?.[0];
    return row === undefined ? undefined : columnValues(row)[0];
  }

  async function count(sql: string, binds?: Bindings): Promise<number> {
    return Number(await scalar(sql, binds));
  }

  /** COUNT(*) of orders rows for one order_no (steps 6a, 6b). */
  function orderCount(orderNo: string): Promise<number> {
    return count('SELECT COUNT(*) FROM orders WHERE order_no = :no', { no: orderNo });
  }

  /** COUNT(*) of order_items rows for one order (steps 4, 6a, 8). */
  function itemCount(orderId: number | undefined): Promise<number> {
    return count('SELECT COUNT(*) FROM order_items WHERE order_id = :id', { id: orderId });
  }

  /** Steps 6a/6b share the shape: an insert + delete held in one
   * autoCommit:false transaction, ended by the lane's tx primitive. */
  async function probeHeldTx(
    orderNo: string,
    probe: { name: string; email: string; credit: number },
  ): Promise<void> {
    await ctx.conn.execute(
      INSERT_CUSTOMER_SQL,
      { name: probe.name, email: probe.email, credit: probe.credit, active: 1 },
      { autoCommit: false },
    );
    await ctx.conn.execute('DELETE FROM orders WHERE order_no = :no', { no: orderNo }, {
      autoCommit: false,
    });
  }


  async function dropAll(): Promise<void> {
    for (const sql of dialect.drops) {
      await tryExecute(ctx.conn, sql, dialect.missingObject);
    }
    await ctx.commitTx();
  }

  beforeAll(async () => {
    ctx = makeContext();
    await dropAll(); // repeatable back-to-back: recycle the model first
    for (const sql of dialect.creates) {
      await ctx.conn.execute(sql);
    }
    // Oracle thin never autocommits implicitly: the setup phase ends with
    // an explicit COMMIT before rollback/commit semantics are tested.
    await ctx.commitTx();
  }, 120_000);

  afterAll(async () => {
    if (ctx === undefined) return;
    try {
      await dropAll();
    } finally {
      await ctx.conn.close();
    }
  }, 120_000);

  it('step 1: DDL is in place and the metadata describe of customers matches', async () => {
    const result = await ctx.conn.execute('SELECT * FROM customers');
    expect(result.rows ?? []).toHaveLength(0);
    const meta = result.metaData ?? [];
    expect(meta).toHaveLength(dialect.customersMeta.length); // 6 columns
    for (const expected of dialect.customersMeta) {
      const actual = meta.find((column) => column.name === expected.name);
      expect(actual, `column ${expected.name} present`).toBeDefined();
      expect(actual?.dbTypeName).toBe(expected.dbTypeName);
      expect(actual?.nullable).toBe(expected.nullable);
      // P7 live extension: normalized category on the same describe
      expect(actual?.category, `column ${expected.name} category`).toBe(expected.category);
    }
  });

  it('step 2: inserts 3 customers via named binds; read-back by :email, PKs distinct', async () => {
    const customers = [
      { name: 'Ada Lovelace', email: 'ada@shop.test', credit: 1000.5, active: 1 },
      { name: 'Grace Hopper', email: 'grace@shop.test', credit: 250, active: 1 },
      { name: 'Alan Turing', email: 'alan@shop.test', credit: null, active: 1 },
    ];
    for (const customer of customers) {
      const insert = await ctx.conn.execute(INSERT_CUSTOMER_SQL, {
        name: customer.name,
        email: customer.email,
        credit: customer.credit,
        active: customer.active,
      });
      expect(insert.rowCount).toBe(1);
    }
    for (const customer of customers) {
      const read = await ctx.conn.execute(
        'SELECT id, name, credit_limit, active FROM customers WHERE email = :email',
        { email: customer.email },
      );
      expect(read.rowCount).toBe(1);
      const row = columnValues(read.rows![0]);
      expect(String(row[1])).toBe(customer.name);
      expect(row[2] === null ? null : Number(row[2])).toBe(customer.credit);
      expect(Number(row[3])).toBe(customer.active);
      customerIds.set(customer.email, Number(row[0]));
    }
    expect(customerIds.size).toBe(3);
    const ids = [...customerIds.values()];
    expect(new Set(ids).size).toBe(3); // identity PKs are distinct
  });

  it('step 3: inserts one order per customer (ORD-<id>, status created)', async () => {
    const placedAt = new Date(Date.UTC(2026, 11, 20, 12, 0, 0));
    for (const [email, id] of customerIds) {
      const orderNo = `ORD-${id}`;
      const insert = await ctx.conn.execute(
        'INSERT INTO orders (customer_id, order_no, status, total, placed_at, note) VALUES (:customer_id, :order_no, :status, :total, :placed_at, :note)',
        {
          customer_id: id,
          order_no: orderNo,
          status: 'created',
          total: 0,
          placed_at: placedAt,
          note: `first order for ${email}`,
        },
      );
      expect(insert.rowCount).toBe(1);
      orderIds.set(orderNo, Number(await scalar('SELECT id FROM orders WHERE order_no = :no', { no: orderNo })));
    }
    expect(await count('SELECT COUNT(*) FROM orders')).toBe(3);
  });

  it('step 4: executeMany of 10 order_items; per-row rowCount sum is 10', async () => {
    const orderNos = [...orderIds.keys()];
    const prices = [19.99, 5.0, 120.5, 0.99, 42.0, 7.77, 13.0, 88.88, 3.33, 64.0];
    const qtys = [2, 1, 1, 10, 2, 3, 1, 1, 6, 2];
    const rows: Bindings[] = [];
    for (let i = 0; i < 10; i++) {
      const orderNo = orderNos[i % 3]!;
      const amount = (qtys[i]! * cents(prices[i]!)) / 100;
      expectedTotals.set(orderNo, (expectedTotals.get(orderNo) ?? 0) + cents(amount));
      rows.push({
        order_id: orderIds.get(orderNo) as number,
        position: i + 1,
        product_name: `product-${i + 1}`,
        qty: qtys[i]!,
        unit_price: prices[i]!,
        amount,
      });
    }
    const batch = await ctx.batch(INSERT_ITEM_SQL, rows);
    expect(batch.rowCount).toBe(10); // scalar rowsAffected unless per-row mode
    if (Array.isArray(batch.dmlRowCounts)) {
      expect(batch.dmlRowCounts.reduce((sum: number, n: number) => sum + n, 0)).toBe(10);
    }
    expect(await count('SELECT COUNT(*) FROM order_items')).toBe(10);
    adaItems = await itemCount(orderIds.get(`ORD-${customerIds.get('ada@shop.test')}`));
    expect(adaItems).toBeGreaterThan(0);
  });

  it('step 5: update totals from item sums; rowsAffected 3 and totals match', async () => {
    const update = await ctx.conn.execute(
      'UPDATE orders SET total = (SELECT SUM(amount) FROM order_items WHERE order_items.order_id = orders.id)',
    );
    expect(update.rowCount).toBe(3);
    const read = await ctx.conn.execute('SELECT order_no, total FROM orders');
    expect(read.rowCount).toBe(3);
    for (const row of read.rows ?? []) {
      const [orderNo, total] = columnValues(row);
      expect(cents(Number(total))).toBe(expectedTotals.get(String(orderNo)));
    }
  });

  it('step 6a: rollback of insert + delete leaves the model unchanged', async () => {
    const adaNo = `ORD-${customerIds.get('ada@shop.test')}`;
    await probeHeldTx(adaNo, { name: 'Rollback Probe', email: 'rollback@shop.test', credit: 1 });
    await ctx.rollbackTx();
    expect(await count("SELECT COUNT(*) FROM customers WHERE email = 'rollback@shop.test'")).toBe(0);
    expect(await orderCount(adaNo)).toBe(1);
    // the cascaded items came back with the rolled-back delete
    expect(await itemCount(orderIds.get(adaNo))).toBe(adaItems);
  });

  it('step 6b: commit of insert + delete persists both changes', async () => {
    const graceNo = `ORD-${customerIds.get('grace@shop.test')}`;
    await probeHeldTx(graceNo, { name: 'Commit Probe', email: 'commit@shop.test', credit: 2 });
    await ctx.commitTx();
    expect(await count("SELECT COUNT(*) FROM customers WHERE email = 'commit@shop.test'")).toBe(1);
    expect(await orderCount(graceNo)).toBe(0);
  });

  it('step 7a: duplicate email raises the unique-violation family with the vendor code', async () => {
    await expectViolation(dialect.codes.unique, () =>
      ctx.conn.execute(INSERT_CUSTOMER_SQL, {
        name: 'Ada Duplicate',
        email: 'ada@shop.test',
        credit: 0,
        active: 1,
      }),
    );
  });

  it('step 7b: qty = 0 raises the check-violation family with the vendor code', async () => {
    await expectViolation(dialect.codes.check, () =>
      ctx.conn.execute(INSERT_ITEM_SQL, {
        order_id: orderIds.get(`ORD-${customerIds.get('ada@shop.test')}`) as number,
        position: 90,
        product_name: 'zero-qty',
        qty: 0,
        unit_price: 1,
        amount: 0,
      }),
    );
  });

  it('step 7c: FK-orphan order_item raises the FK-violation family with the vendor code', async () => {
    await expectViolation(dialect.codes.fk, () =>
      ctx.conn.execute(INSERT_ITEM_SQL, {
        order_id: 999999999,
        position: 1,
        product_name: 'orphan',
        qty: 1,
        unit_price: 1,
        amount: 1,
      }),
    );
  });

  it('step 8: deleting a customer cascades its orders and order_items away', async () => {
    const adaId = customerIds.get('ada@shop.test') as number;
    const adaNo = `ORD-${adaId}`;
    const deleteResult = await ctx.conn.execute('DELETE FROM customers WHERE id = :id', {
      id: adaId,
    });
    expect(deleteResult.rowCount).toBe(1);
    expect(await count('SELECT COUNT(*) FROM orders WHERE customer_id = :id', { id: adaId })).toBe(
      0,
    );
    expect(await itemCount(orderIds.get(adaNo))).toBe(0);
  });

  it('step 9: 4 KB binary round-trip is byte-exact and the checksum matches', async () => {
    const payload = randomBytes(4096);
    const checksum = createHash('sha256').update(payload).digest('hex');
    const insert = await ctx.conn.execute(
      'INSERT INTO raw_payload (payload, checksum) VALUES (:payload, :checksum)',
      { payload, checksum },
    );
    expect(insert.rowCount).toBe(1);
    const read = await ctx.conn.execute(
      'SELECT checksum, payload FROM raw_payload WHERE checksum = :checksum',
      { checksum },
    );
    expect(read.rowCount).toBe(1);
    const [dbChecksum, dbPayload] = columnValues(read.rows![0]);
    expect(String(dbChecksum)).toBe(checksum);
    const bytes = await toBytes(dbPayload);
    expect(bytes.length).toBe(4096);
    expect(bytes.equals(payload)).toBe(true);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(checksum);
  });

  it('step 10: cleanup drops all four tables', async () => {
    await dropAll();
    const error = await captureError(() => ctx.conn.execute('SELECT * FROM customers'));
    expect(error.code).toBe('vendor-error');
    expect(dialect.missingObject).toContain(error.vendorCode);
  });
}
