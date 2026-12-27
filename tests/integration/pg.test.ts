/**
 * Integration suite for the PostgreSQL adapter (roadmap P4).
 *
 * Proves the P4 acceptance criteria against the live dbconn-pg instance
 * (docs/db-test-images.md): named-bind roundtrip through the real wire
 * protocol, server-side preparation with the pg_prepared_statements
 * proof plus the no-leak-over-close check, client-scoped transaction
 * visibility across two independent sessions, connectionsInUse back to
 * 0 on every path, the error family with preserved vendorCode (unique
 * 23505, check 23514, fk 23503, syntax 42601 - all four stabbed live)
 * and the numeric fidelity rule: pg sends numeric as a JS string and
 * the adapter passes it through UNCONVERTED while the metadata
 * normalization carries precision/scale (docs/adapters-postgres.md).
 *
 * Skip semantics per docs/testing.md: no DBCONN_PG_HOST -> clean skip
 * with printed reason (CI stays green); half-configured -> hard error.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../src/adapters/pg';
import type { PgAdapter } from '../../src/adapters/pg';
import { createConnection } from '../../src/connection';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { resolveTarget } from '../harness/config';
import { captureError } from '../harness/live-suite';

const { target, skipReason } = resolveTarget('pg');

if (skipReason !== undefined) {
  console.log(`[db-connector] pg: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: pg', () => {
  if (target === undefined) {
    return;
  }
  const pw = target.password;

  function makeAdapter(): PgAdapter {
    return createPgAdapter({
      host: target!.host,
      port: target!.port,
      database: target!.database,
      user: target!.user,
      password: pw,
      pool: { max: 4 },
    });
  }

  let adapter: PgAdapter;

  beforeAll(async () => {
    adapter = makeAdapter();
    // Fixture tables (drop-before-create is idempotent in pg).
    await adapter.execute({ sql: 'DROP TABLE IF EXISTS dbconn_p4_child', bindMode: 'none', binds: [], autoCommit: true });
    await adapter.execute({ sql: 'DROP TABLE IF EXISTS dbconn_p4_master', bindMode: 'none', binds: [], autoCommit: true });
    await adapter.execute({
      sql:
        'CREATE TABLE dbconn_p4_master (' +
        'id integer PRIMARY KEY, ' +
        'code text NOT NULL UNIQUE, ' +
        'amount numeric(12,2) NOT NULL CONSTRAINT dbconn_p4_amount_ck CHECK (amount > 0))',
      bindMode: 'none',
      binds: [],
      autoCommit: true,
    });
    await adapter.execute({
      sql:
        'CREATE TABLE dbconn_p4_child (' +
        'id integer PRIMARY KEY, ' +
        'master_id integer NOT NULL REFERENCES dbconn_p4_master (id))',
      bindMode: 'none',
      binds: [],
      autoCommit: true,
    });
  });

  afterAll(async () => {
    if (adapter !== undefined) {
      await adapter.execute({ sql: 'DROP TABLE IF EXISTS dbconn_p4_child', bindMode: 'none', binds: [], autoCommit: true });
      await adapter.execute({ sql: 'DROP TABLE IF EXISTS dbconn_p4_master', bindMode: 'none', binds: [], autoCommit: true });
      await adapter.close();
    }
  });

  it('roundtrips a named bind over the real wire and reports the pinned capabilities', async () => {
    const result = await adapter.execute({
      sql: "SELECT :v AS echoed, 1 + :n AS sum WHERE :v <> 'other'",
      bindMode: 'named',
      binds: [
        { name: 'v', dir: 'in', val: 'hello pg', typeDerived: true },
        { name: 'n', dir: 'in', val: 41, typeDerived: true },
      ],
      autoCommit: true,
    });
    expect(result.rows).toEqual([{ echoed: 'hello pg', sum: 42 }]);
    const conn = createConnection(adapter);
    expect(conn.capabilities).toBe(CAPABILITY_MATRIX.pg);
    await conn.close();
  });

  it('prepares repeated statements server-side and leaks nothing over close', async () => {
    const sql = 'SELECT id FROM dbconn_p4_master WHERE id = :id';
    for (const id of [1, 2, 3]) {
      await adapter.execute({
        sql,
        bindMode: 'named',
        binds: [{ name: 'id', dir: 'in', val: id, typeDerived: true }],
        autoCommit: true,
      });
    }
    expect(adapter.preparedStatementCount()).toBe(1);
    const names = adapter.preparedStatementNames();
    expect(names).toHaveLength(1);
    // Server-side proof: the vendor session itself lists the statement.
    const proof = await adapter.execute({
      sql: 'SELECT name FROM pg_prepared_statements WHERE name LIKE ' + "'expresto_%'",
      bindMode: 'none',
      binds: [],
      autoCommit: true,
    });
    const serverNames = (proof.rows ?? []).map((row) => (row as { name: string }).name);
    expect(serverNames).toEqual(names);
    // No leak over a connection close: a fresh adapter means a fresh
    // session, and session-scoped prepared statements are gone with it.
    await adapter.close();
    adapter = makeAdapter();
    const afterClose = await adapter.execute({
      sql: 'SELECT name FROM pg_prepared_statements WHERE name LIKE ' + "'expresto_%'",
      bindMode: 'none',
      binds: [],
      autoCommit: true,
    });
    expect(afterClose.rows ?? []).toEqual([]);
  });

  it('shows commit/rollback visibility across two independent sessions', async () => {
    const other = makeAdapter();
    try {
      const insert = (id: number, code: string, amount: string) =>
        adapter.execute({
          sql: 'INSERT INTO dbconn_p4_master (id, code, amount) VALUES (:id, :code, :amount)',
          bindMode: 'named',
          binds: [
            { name: 'id', dir: 'in', val: id, typeDerived: true },
            { name: 'code', dir: 'in', val: code, typeDerived: true },
            { name: 'amount', dir: 'in', val: amount, typeDerived: true },
          ],
          autoCommit: false,
        });
      const countIn = async (session: PgAdapter): Promise<number> => {
        const r = await session.execute({
          sql: 'SELECT COUNT(*) AS n FROM dbconn_p4_master',
          bindMode: 'none',
          binds: [],
          autoCommit: true,
        });
        return Number((r.rows?.[0] as { n: string }).n);
      };

      await insert(101, 'tx-visible', '10.25');
      expect(await countIn(other)).toBe(0); // uncommitted: invisible to session 2
      await adapter.commit();
      expect(await countIn(other)).toBe(1); // committed: visible

      await insert(102, 'tx-gone', '20.50');
      await adapter.rollback();
      expect(await countIn(other)).toBe(1); // rolled back: never visible
      expect(adapter.connectionsInUse()).toBe(0);
      expect(other.connectionsInUse()).toBe(0);
    } finally {
      await other.close();
    }
  });

  it('normalizes metadata and keeps numeric values as strings (no silent conversion)', async () => {
    const result = await adapter.execute({
      sql: 'SELECT id, code, amount FROM dbconn_p4_master WHERE id = :id',
      bindMode: 'named',
      binds: [{ name: 'id', dir: 'in', val: 101, typeDerived: true }],
      autoCommit: true,
    });
    const meta = result.metaData ?? [];
    expect(meta.map((column) => [column.name, column.dbTypeName, column.nullable])).toEqual([
      ['id', 'int4', false],
      ['code', 'text', false],
      ['amount', 'numeric', false],
    ]);
    expect(meta[2]).toMatchObject({ precision: 12, scale: 2 });
    // The measured pitfall: numeric arrives as a string and stays one.
    const row = result.rows?.[0] as { id: number; amount: unknown };
    expect(typeof row.amount).toBe('string');
    expect(String(row.amount)).toBe('10.25');
  });

  it('BigInt policy (live): int8 and numeric arrive as driver strings, untouched', async () => {
    // Documented direction (docs/contract.md): the connector NEVER converts
    // values - the pg driver's native shape for int8/numeric is a lossless
    // string, and it passes through byte-exact even beyond 2^53.
    const result = await adapter.execute({
      sql: 'SELECT 9223372036854775807::int8 AS big, 123456789012345678901234567890.12345::numeric AS exact',
      bindMode: 'none',
      binds: [],
      autoCommit: true,
    });
    const row = result.rows?.[0] as { big: unknown; exact: unknown };
    expect(row.big).toBe('9223372036854775807');
    expect(row.exact).toBe('123456789012345678901234567890.12345');
    const [big, exact] = result.metaData ?? [];
    expect(big).toMatchObject({ category: 'integer', vendorValue: 20 });
    expect(exact).toMatchObject({ category: 'numeric', vendorValue: 1700 });
  });

  it('maps the live error family with preserved vendorCode (23505/23514/23503/42601)', async () => {
    const dup = await captureError(() =>
      adapter.execute({
        sql: 'INSERT INTO dbconn_p4_master (id, code, amount) VALUES (:id, :code, :amount)',
        bindMode: 'named',
        binds: [
          { name: 'id', dir: 'in', val: 201, typeDerived: true },
          { name: 'code', dir: 'in', val: 'tx-visible', typeDerived: true },
          { name: 'amount', dir: 'in', val: '1.00', typeDerived: true },
        ],
        autoCommit: true,
      }),
    );
    expect(dup.vendorCode).toBe('23505'); // unique_violation

    const check = await captureError(() =>
      adapter.execute({
        sql: 'INSERT INTO dbconn_p4_master (id, code, amount) VALUES (:id, :code, :amount)',
        bindMode: 'named',
        binds: [
          { name: 'id', dir: 'in', val: 202, typeDerived: true },
          { name: 'code', dir: 'in', val: 'negative', typeDerived: true },
          { name: 'amount', dir: 'in', val: '-5.00', typeDerived: true },
        ],
        autoCommit: true,
      }),
    );
    expect(check.vendorCode).toBe('23514'); // check_violation

    const fk = await captureError(() =>
      adapter.execute({
        sql: 'INSERT INTO dbconn_p4_child (id, master_id) VALUES (:id, :master)',
        bindMode: 'named',
        binds: [
          { name: 'id', dir: 'in', val: 1, typeDerived: true },
          { name: 'master', dir: 'in', val: 99999, typeDerived: true },
        ],
        autoCommit: true,
      }),
    );
    expect(fk.vendorCode).toBe('23503'); // foreign_key_violation

    const syntax = await captureError(() =>
      adapter.execute({
        sql: 'SELECT FROM dbconn_p4_master WHERE',
        bindMode: 'none',
        binds: [],
        autoCommit: true,
      }),
    );
    expect(syntax.vendorCode).toBe('42601'); // syntax_error

    expect(adapter.connectionsInUse()).toBe(0); // every failure path released
  });
});
