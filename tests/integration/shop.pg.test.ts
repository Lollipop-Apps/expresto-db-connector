/**
 * Shop-corpus lane for the PostgreSQL adapter (roadmap T1 corpus).
 *
 * The shared corpus (tests/integration/shop-corpus.ts) and the pg
 * dialect config are ready, but the pg adapter itself lands with
 * roadmap P4: until then this lane skips with a printed reason so
 * `npm test` stays green everywhere (docs/testing.md). Target
 * resolution still runs, so a half-configured DBCONN_PG_* setup stays
 * a hard error instead of a silent skip.
 */
import { describe, it } from 'vitest';
import { resolveTarget } from '../harness/config';

const { skipReason } = resolveTarget('pg');

const reason =
  'pg adapter lands with roadmap P4; wire registerShopCorpus("pg", ...) here once src/adapters/pg.ts exists' +
  (skipReason === undefined ? '' : `; target not configured either (${skipReason})`);

console.log(`[db-connector] shop/pg: integration suite skipped (${reason})`);

describe.skip('integration: shop corpus (pg)', () => {
  it('placeholder: runs the shared shop corpus when the pg adapter lands', () => {
    // P4: createPgAdapter + createConnection, then replace this file
    // body with registerShopCorpus('pg', ...) as shop.oracle.test.ts does.
  });
});
