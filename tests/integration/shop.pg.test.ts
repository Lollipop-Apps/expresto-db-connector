/**
 * Shop-corpus lane for the PostgreSQL adapter (roadmap T1 corpus, P4
 * adapter): runs the ten DDL/DML steps of docs/test-data-model.md
 * through createPgAdapter + createConnection. This lane is the P4
 * acceptance gate: it skipped until the adapter existed (docs/testing.md
 * skip semantics stay intact - without DBCONN_PG_* it skips with a
 * printed reason and CI never connects).
 */
import { describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../src/adapters/pg';
import type { PgAdapter } from '../../src/adapters/pg';
import { createConnection } from '../../src/connection';
import { CAPABILITY_MATRIX } from '../../src/capabilities';
import { resolveTarget } from '../harness/config';
import { registerShopCorpus } from './shop-corpus';

// Structural guard without a database (and Sonar-visible): the lane must
// wire a pg adapter whose pool stays lazy, so importing and building the
// context never opens a session. The ten real corpus steps are registered
// dynamically by registerShopCorpus below.
it('pg lane wiring builds the pg adapter offline (lazy pool: zero roundtrips)', async () => {
  const pw = 'structural-check';
  const probe = createPgAdapter({
    host: 'invalid.invalid',
    database: 'x',
    user: 'x',
    password: pw,
  });
  expect(probe.driver).toBe('pg');
  expect(probe.capabilities).toBe(CAPABILITY_MATRIX.pg);
  expect(probe.connectionsInUse()).toBeUndefined(); // lazy: nothing connected yet
  await probe.close();
});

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
      // array DML on the unified core entry (P6); tx end stays an adapter seam
      batch: (sql, rows) => conn.executeMany(sql, rows),
      commitTx: () => adapter.commit(),
      rollbackTx: () => adapter.rollback(),
    };
  });
});
