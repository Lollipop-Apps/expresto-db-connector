import { defineConfig } from 'vitest/config';

// Unit tests always run. Integration suites (tests/integration) collect
// always but skip cleanly per driver when no DB target is configured via
// DBCONN_* environment variables - see docs/testing.md.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
