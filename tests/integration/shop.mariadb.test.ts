/**
 * Shop-corpus lane for the MariaDB adapter (roadmap T1 corpus, P3
 * adapter): runs the ten DDL/DML steps of docs/test-data-model.md
 * through createMariaDbAdapter + createConnection (named binds native,
 * every statement over the vendor execute()/prepared path).
 *
 * Target resolution and skip semantics: tests/harness/config.ts and
 * docs/testing.md. Without DBCONN_MARIADB_* the lane skips cleanly with
 * a printed reason; CI never connects. The corpus itself is repeatable
 * back-to-back on one instance (see shop-corpus.ts).
 */
import { describe } from 'vitest';
import { createMariaDbAdapter } from '../../src/adapters/mariadb';
import type { MariaDbAdapter } from '../../src/adapters/mariadb';
import { createConnection } from '../../src/connection';
import { resolveTarget } from '../harness/config';
import { registerShopCorpus } from './shop-corpus';

const { target, skipReason } = resolveTarget('mariadb');

if (skipReason !== undefined) {
  console.log(`[db-connector] shop/mariadb: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: shop corpus (mariadb)', () => {
  registerShopCorpus('mariadb', () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    const pw = target.password;
    const adapter: MariaDbAdapter = createMariaDbAdapter({
      host: target.host,
      port: target.port,
      database: target.database,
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
