/**
 * Shop-corpus lane for the MariaDB adapter (roadmap T1 corpus).
 *
 * The shared corpus (tests/integration/shop-corpus.ts) and the MariaDB
 * dialect config are ready, but the MariaDB adapter itself lands with
 * roadmap P3: until then this lane skips with a printed reason so
 * `npm test` stays green everywhere (docs/testing.md). Target
 * resolution still runs, so a half-configured DBCONN_MARIADB_* setup
 * stays a hard error instead of a silent skip.
 */
import { describe, it } from 'vitest';
import { resolveTarget } from '../harness/config';

const { skipReason } = resolveTarget('mariadb');

const reason =
  'mariadb adapter lands with roadmap P3; wire registerShopCorpus("mariadb", ...) here once src/adapters/mariadb.ts exists' +
  (skipReason === undefined ? '' : `; target not configured either (${skipReason})`);

console.log(`[db-connector] shop/mariadb: integration suite skipped (${reason})`);

describe.skip('integration: shop corpus (mariadb)', () => {
  it('placeholder: runs the shared shop corpus when the mariadb adapter lands', () => {
    // P3: createMariaDbAdapter + createConnection, then replace this
    // file body with registerShopCorpus('mariadb', ...) as
    // shop.oracle.test.ts does.
  });
});
