#!/usr/bin/env node
/**
 * expresto plugin demo (docs/expresto-plugin.md, acceptance proof 1).
 *
 * Boots a real expresto server via createServer() with an INLINE config
 * and this repository as the plugin (`expresto-db-connector/plugin`),
 * against the live database targets configured via DBCONN_<DRIVER>_*
 * environment variables (same vocabulary as the integration harness,
 * docs/testing.md). Every driver whose HOST variable is set becomes a
 * lifecycle service: the first is `db`, the others `db:<driver>`.
 *
 * What to look at while it runs:
 *   curl localhost:3141/api/__health     # db service ok with vendor detail
 *   curl localhost:3141/api/__services   # registry inventory + health
 *   curl -H "Authorization: Bearer <jwt>" localhost:3141/api/db/health
 *
 * Run `npm run demo:setup` once per install (self-link so the framework
 * resolves the bare plugin specifier) and `npm run build` first.
 */
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { createServer } from 'expresto-server';

const DEMO_PORT = Number(process.env.DEMO_PORT ?? 3141);
const DEMO_HOST = process.env.DEMO_HOST ?? '127.0.0.1';

const DRIVER_VARS = {
  pg: { prefix: 'DBCONN_PG', database: 'DBNAME', defaultPort: 5432 },
  mariadb: { prefix: 'DBCONN_MARIADB', database: 'DATABASE', defaultPort: 3306 },
  oracle: { prefix: 'DBCONN_ORACLE', database: 'SERVICE', defaultPort: 1521 },
};

function collectTargets() {
  const targets = {};
  for (const [driver, spec] of Object.entries(DRIVER_VARS)) {
    const host = process.env[`${spec.prefix}_HOST`];
    if (host === undefined || host.trim() === '') continue;
    const name = Object.keys(targets).length === 0 ? 'db' : `db:${driver}`;
    // The plugin resolves host/port/user/password/database itself from
    // the same DBCONN_* variables (fail closed when half-configured);
    // the demo only decides WHICH drivers become services.
    targets[name] = { driver };
  }
  return targets;
}

// Fail early and loudly if the FRAMEWORK cannot resolve the plugin
// specifier from its own module location (missing self-link). Note:
// resolving from this file would succeed via Node package self-reference
// even without the link - the framework importer has no such fallback.
try {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  createRequire(join(repoRoot, 'node_modules', 'expresto-server', 'dist', 'probe.mjs')).resolve(
    'expresto-db-connector/plugin',
  );
} catch {
  console.error(
    'expresto-db-connector/plugin is not resolvable from the framework. Run `npm run demo:setup` ' +
      '(creates the node_modules self-link) and `npm run build` first.',
  );
  process.exit(1);
}

const targets = collectTargets();
if (Object.keys(targets).length === 0) {
  console.error(
    'No database target configured. Export at least one complete\n' +
      `  ${DRIVER_VARS.pg.prefix}_HOST/PORT/USER/PASSWORD/${DRIVER_VARS.pg.database}\n` +
      'set (see docs/testing.md). Passwords stay in your environment/secret store.',
  );
  process.exit(1);
}

// Dev-only ephemeral JWT secret for the secured routes; printed so the
// demo caller can sign a token. Never reuse a secret like this anywhere real.
// (The live integration suite injects its own via DEMO_JWT_SECRET.)
const jwtSecret = process.env.DEMO_JWT_SECRET ?? randomUUID();

const logDir = process.env.DEMO_LOG_DIR ?? join(tmpdir(), 'expresto-db-connector-demo-logs');
const config = {
  port: DEMO_PORT,
  host: DEMO_HOST,
  contextRoot: '/api',
  controllersPath: fileURLToPath(new URL('./controllers', import.meta.url)),
  log: {
    access: join(logDir, 'access.log'),
    application: join(logDir, 'application.log'),
    level: 'info',
    service: 'db-connector-demo',
  },
  auth: { jwt: { enabled: true, secret: jwtSecret, expiresIn: '1h' } },
  ops: { enabled: true, secure: 'none', healthContributorTimeoutMs: 3000 },
  plugins: [
    {
      name: 'db-connector',
      module: 'expresto-db-connector/plugin',
      options: {
        // eager: unreachable databases abort createServer() (fail closed)
        eager: true,
        // diagnostics route GET /api/db/health, JWT-secured, status only
        diagnostics: { enabled: true },
        targets,
      },
    },
  ],
};

const runtime = await createServer(config);
const server = runtime.app.listen(DEMO_PORT, DEMO_HOST);

const base = `http://${DEMO_HOST}:${DEMO_PORT}/api`;
server.once('listening', () => {
  console.log(`plugin demo listening on ${base}`);
  console.log(`  services: ${Object.keys(targets).join(', ')}`);
  console.log('  curl ' + base + '/__health');
  console.log('  curl ' + base + '/__services');
  console.log(`  diagnostics route (secure): curl -H "Authorization: Bearer $(node examples/plugin-demo/sign-demo-token.mjs '<secret>')" ${base}/db/health`);
  console.log(`  JWT secret for signing: ${jwtSecret}`);
});
