/**
 * Integration suite skeleton for the PostgreSQL adapter (roadmap P4).
 *
 * P0 scope: the suite collects, resolves its target from DBCONN_PG_*
 * (docs/testing.md), and skips cleanly with a printed reason when no
 * target is configured. Real assertions arrive with the P4 adapter.
 */
import { describe, expect, it } from 'vitest';
import { resolveTarget } from '../harness/config';

const { target, skipReason } = resolveTarget('pg');

if (skipReason !== undefined) {
  console.log(`[db-connector] pg: integration suite skipped (${skipReason})`);
}

describe.skipIf(target === undefined)('integration: pg', () => {
  it('placeholder: connect and roundtrip a named bind', async () => {
    if (target === undefined) {
      throw new Error('unreachable: suite runs only with a resolved target');
    }
    // P4 will replace this with: connect via pg, SELECT 1,
    // :name -> $n lexer roundtrip, capability assertions.
    expect(target.host).toBeTruthy();
  });
});
