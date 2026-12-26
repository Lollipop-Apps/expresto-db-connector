/**
 * Integration suite skeleton for the MariaDB adapter (roadmap P3).
 *
 * P0 scope: the suite collects, resolves its target from DBCONN_MARIADB_*
 * (docs/testing.md), and skips cleanly with a printed reason when no
 * target is configured. Real assertions arrive with the P3 adapter.
 */
import { describe, expect, it } from 'vitest';
import { resolveTarget } from '../harness/config';

const { target, skipReason } = resolveTarget('mariadb');

if (skipReason !== undefined) {
  console.log(`[db-connector] mariadb: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: mariadb', () => {
  it('placeholder: connect and roundtrip a named bind', async () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    // P3 will replace this with: connect via mariadb execute() path,
    // namedPlaceholders roundtrip, capability assertions.
    expect(target.host).toBeTruthy();
  });
});
