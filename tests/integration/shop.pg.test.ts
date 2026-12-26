/**
 * Shop-corpus lane for the PostgreSQL adapter (roadmap T1 corpus, P4
 * adapter): runs the ten DDL/DML steps of docs/test-data-model.md
 * through createPgAdapter + createConnection. This lane is the P4
 * acceptance gate: it skipped until the adapter existed (docs/testing.md
 * skip semantics stay intact - without DBCONN_PG_* it skips with a
 * printed reason and CI never connects).
 */
import { describe } from 'vitest';
import { createPgAdapter } from '../../src/adapters/pg';
import type { PgAdapter } from '../../src/adapters/pg';
import { createConnection } from '../../src/connection';
import { resolveTarget } from '../harness/config';
import { registerShopCorpus } from './shop-corpus';

const { target, skipReason } = resolveTarget('pg');

if (skipReason !== undefined) {
  console.log(`[db-connector] shop/pg: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: shop corpus (pg)', () => {
  registerShopCorpus('pg', () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    const pw = target.password;
    const adapter: PgAdapter = createPgAdapter({
      host: target.host,
      port: target.port,
      database: target.database,
      user: target.user,
      password: pw,
      pool: { max: 4 },
    });
    const conn = createConnection(adapter);
    return {
      conn,
      // adapter-level seams until P6 unifies executeMany and tx control
      batch: (sql, rows) => adapter.executeMany(sql, rows),
      commitTx: () => adapter.commit(),
      rollbackTx: () => adapter.rollback(),
    };
  });
});
