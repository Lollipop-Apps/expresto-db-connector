/**
 * Integration suite skeleton for the Oracle adapter (roadmap P2).
 *
 * P0 scope: the suite collects, resolves its target from DBCONN_ORACLE_*
 * (docs/testing.md), and skips cleanly with a printed reason when no
 * target is configured. Real assertions arrive with the P2 adapter.
 */
import { describe, expect, it } from 'vitest';
import { resolveTarget } from '../harness/config';

const { target, skipReason } = resolveTarget('oracle');

if (skipReason !== undefined) {
  console.log(`[db-connector] oracle: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: oracle', () => {
  it('placeholder: connect and roundtrip a named bind', async () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    // P2 will replace this with: connect via oracledb thin, SELECT 1,
    // named-bind roundtrip, capability assertions.
    expect(target.host).toBeTruthy();
  });
});
