/**
 * Shop-corpus lane for the Oracle adapter (roadmap T1 corpus, P2
 * adapter): runs the ten DDL/DML steps of docs/test-data-model.md
 * through createOracleAdapter + createConnection in thin mode.
 *
 * Target resolution and skip semantics: tests/harness/config.ts and
 * docs/testing.md. Without DBCONN_ORACLE_* the lane skips cleanly with
 * a printed reason; CI never connects. The corpus itself is repeatable
 * back-to-back on one instance (see shop-corpus.ts).
 */
import { describe } from 'vitest';
import { createOracleAdapter } from '../../src/adapters/oracle';
import type { OracleAdapter } from '../../src/adapters/oracle';
import { createConnection } from '../../src/connection';
import { resolveTarget } from '../harness/config';
import { registerShopCorpus } from './shop-corpus';

const { target, skipReason } = resolveTarget('oracle');

if (skipReason !== undefined) {
  console.log(`[db-connector] shop/oracle: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: shop corpus (oracle)', () => {
  registerShopCorpus('oracle', () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    const pw = target.password;
    const adapter: OracleAdapter = createOracleAdapter({
      host: target.host,
      port: target.port,
      service: target.database,
      user: target.user,
      password: pw,
      pool: { min: 1, max: 4 },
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
