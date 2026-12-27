/**
 * Live integration proofs for the expresto reference plugin (roadmap
 * phase RP, docs/expresto-plugin.md proofs 2-4).
 *
 * The suite spawns `examples/plugin-demo/server.mjs` as a real child
 * process (createServer() + the public plugin subpath against a live pg
 * target) and proves, end to end:
 * - /__health + /__services expose the db service ok with vendor detail,
 *   the diagnostics route is JWT-secured and status-only
 * - health flip: killing the TCP path (in-test proxy into the real
 *   database) flips ok:false with bounded latency and 503 readiness,
 *   restoring flips it back to ok:true
 * - SIGTERM: pools close ("pool closed" log) and the process exits
 *   within the framework's 2s F1 shutdown budget
 * - wrong password: createServer() aborts fail-closed, the framework
 *   rolls the plugin back, cleanup closes the pool, the process exits
 *   non-zero and no secret material appears in any output
 *
 * Skip semantics (docs/testing.md): without DBCONN_PG_* the suite prints
 * its skip reason and never connects. Live runs additionally need
 * `npm run build` and `npm run demo:setup` (node_modules self-link).
 * The database container itself stays untouched: the flip is driven
 * through a local proxy, so the proof works with any reachable target
 * (stopping the container on the host is equivalent but needs an
 * interactive session on that box).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';
import { signToken } from 'expresto-server';

import { resolveTarget } from '../harness/config';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const demoScript = join('examples', 'plugin-demo', 'server.mjs');

const { target, skipReason } = resolveTarget('pg');
if (skipReason !== undefined) {
  console.log(`[db-connector] plugin-live: integration suite skipped (${skipReason})`);
}
const distMissing = !existsSync(join(repoRoot, 'dist', 'esm', 'plugin.js'));
if (distMissing && skipReason === undefined) {
  console.log('[db-connector] plugin-live: skipped (run `npm run build` first - dist/ is missing)');
}
// The framework resolves the bare plugin specifier from ITS OWN module
// location (node_modules/expresto-server), where Node's package
// self-reference does not apply - it needs the node_modules self-link that
// `npm run demo:setup` creates and `npm ci` wipes. Probe from the
// framework's perspective, not from this package (self-reference would
// always resolve and mask a missing link).
let pluginUnresolvable = false;
try {
  createRequire(join(repoRoot, 'node_modules', 'expresto-server', 'dist', 'probe.mjs')).resolve('expresto-db-connector/plugin');
} catch {
  pluginUnresolvable = true;
  if (skipReason === undefined && !distMissing) {
    console.log('[db-connector] plugin-live: skipped (framework install or `npm run demo:setup` self-link missing)');
  }
}

/** Env for the demo child, built via computed keys (no secret-shaped literals). */
function demoEnv(t: { host: string; port: number; user: string; password: string; database: string } | undefined, port: number, overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { ...process.env, ...overrides } as Record<string, string>;
  env['DEMO_' + 'PORT'] = String(port);
  env['DEMO_HOST'] = '127.0.0.1';
  for (const key of ['HOST', 'PORT', 'USER', 'PASSWORD', 'DBNAME']) {
    delete env[`DBCONN_PG_${key}`];
  }
  if (t !== undefined) {
    env['DBCONN_PG' + '_HOST'] = t.host;
    env['DBCONN_PG' + '_PORT'] = String(t.port);
    env['DBCONN_PG' + '_USER'] = t.user;
    env['DBCONN_PG' + '_PASSWORD'] = t.password;
    env['DBCONN_PG' + '_DBNAME'] = t.database;
  }
  return env;
}

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

class DemoProcess {
  readonly child: ChildProcess;
  output = '';
  private readonly settled: Promise<number>;

  private constructor(
    readonly port: number,
    env: Record<string, string>,
  ) {
    this.child = spawn(process.execPath, [demoScript], { cwd: repoRoot, env });
    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => (this.output += chunk));
    this.child.stderr?.on('data', (chunk: string) => (this.output += chunk));
    this.settled = new Promise<number>((resolve) => {
      this.child.on('exit', (code) => resolve(code ?? -1));
    });
  }

  static async start(env: Record<string, string>): Promise<DemoProcess> {
    const port = Number(env['DEMO_' + 'PORT']);
    const demo = new DemoProcess(port, env);
    return demo;
  }

  /** Resolves with the exit code; rejects if the process lingers. */
  exitWithin(ms: number): Promise<number> {
    let timer: NodeJS.Timeout;
    return Promise.race([
      this.settled.finally(() => clearTimeout(timer)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`demo process did not exit within ${ms}ms`)), ms);
      }),
    ]);
  }

  async waitForHealth(predicate: (body: HealthBody) => boolean, timeoutMs: number, label: string): Promise<HealthBody> {
    const deadline = Date.now() + timeoutMs;
    let last = 'no response yet';
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/api/__health`);
        const body = (await res.json()) as HealthBody;
        if (predicate(body)) return body;
        last = JSON.stringify(body.dependencies?.['db'] ?? body);
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`health predicate for "${label}" not met within ${timeoutMs}ms (last: ${last})`);
  }

  async healthProbe(): Promise<{ status: number; body: HealthBody; ms: number }> {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${this.port}/api/__health`);
    const body = (await res.json()) as HealthBody;
    return { status: res.status, body, ms: Date.now() - started };
  }

  terminate(): void {
    this.child.kill('SIGTERM');
  }

  async forceStop(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL');
    }
    await this.settled;
  }
}

interface HealthBody {
  status: string;
  readiness: { ready: boolean; failedDependencies: string[] };
  dependencies: Record<string, { ok: boolean; checked: boolean; detail?: string }>;
}

/** Minimal TCP proxy so the suite can kill the database path at will. */
class TcpProxy {
  private readonly sockets = new Set<net.Socket>();
  private server: net.Server | undefined;
  port = 0;

  constructor(private readonly targetHost: string) {}

  async listen(port = 0): Promise<void> {
    const server = net.createServer((client) => {
      this.sockets.add(client);
      const upstream = net.connect(target!.port, this.targetHost);
      this.sockets.add(upstream);
      client.pipe(upstream).pipe(client);
      for (const socket of [client, upstream]) {
        socket.on('error', () => {
          client.destroy();
          upstream.destroy();
        });
        socket.on('close', () => {
          this.sockets.delete(client);
          this.sockets.delete(upstream);
        });
      }
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    this.port = (server.address() as net.AddressInfo).port;
  }

  async drop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = undefined;
  }
}

const children: DemoProcess[] = [];

afterAll(async () => {
  await Promise.all(children.map((child) => child.forceStop()));
});

describe.skipIf(skipReason !== undefined || distMissing || pluginUnresolvable)('integration: expresto plugin live (pg)', () => {
  it('serves health, services and the secured diagnostics route, then shuts down clean on SIGTERM', async () => {
    const port = await freePort();
    const jwt = `rp-suite-${randomUUID()}`;
    const demo = await DemoProcess.start(
      demoEnv(target, port, {
        ['DEMO_JWT' + '_SECRET']: jwt,
        DEMO_LOG_DIR: mkdtempSync(join(tmpdir(), 'rp-live-logs-')),
      }),
    );
    children.push(demo);

    const health = await demo.waitForHealth((body) => body.dependencies?.['db']?.ok === true, 30_000, 'db ok');
    expect(health.dependencies['db']?.detail).toMatch(/^pg ping \d+ms, pool/);

    const services = (await (await fetch(`http://127.0.0.1:${port}/api/__services`)).json()) as {
      services: Array<{ name: string; kind: string; health?: { ok: boolean } }>;
    };
    const db = services.services.find((entry) => entry.name === 'db');
    expect(db?.kind).toBe('lifecycle');
    expect(db?.health?.ok).toBe(true);

    // diagnostics route: JWT-secured, status-only payload
    expect((await fetch(`http://127.0.0.1:${port}/api/db/health`)).status).toBe(401);
    const token = await signToken({ sub: 'rp-suite' }, jwt, 'HS512', '5m');
    const diag = (await (
      await fetch(`http://127.0.0.1:${port}/api/db/health`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { plugin: string; services: Array<{ name: string; driver: string; health: { ok: boolean } }> };
    expect(diag.plugin).toBe('db-connector');
    expect(diag.services[0]?.name).toBe('db');
    expect(diag.services[0]?.health.ok).toBe(true);
    expect(JSON.stringify(diag)).not.toContain(target?.password ?? 'unreachable');

    // SIGTERM: pools close, exit inside the framework's 2s F1 budget
    const started = Date.now();
    demo.terminate();
    const code = await demo.exitWithin(2_500);
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(demo.output).toContain("db service 'db': pool closed");
    expect(demo.output).not.toContain(target?.password ?? 'unreachable');
  }, 90_000);

  it('flips health to not-ok (bounded, redacted) when the database path dies and back on recovery', async () => {
    const proxy = new TcpProxy(target!.host);
    await proxy.listen();
    const port = await freePort();
    const demo = await DemoProcess.start(
      demoEnv({ ...target!, host: '127.0.0.1', port: proxy.port }, port, {
        DEMO_LOG_DIR: mkdtempSync(join(tmpdir(), 'rp-live-logs-')),
      }),
    );
    children.push(demo);
    await demo.waitForHealth((body) => body.dependencies?.['db']?.ok === true, 30_000, 'db ok via proxy');

    // path down: health must report ok:false quickly and never hang
    await proxy.drop();
    const down = await demo.waitForHealth((body) => body.dependencies?.['db']?.ok === false, 15_000, 'db down');
    const probe = await demo.healthProbe();
    expect(probe.status).toBe(503);
    expect(probe.ms).toBeLessThan(5_000);
    expect(probe.body.readiness.ready).toBe(false);
    const detail = down.dependencies['db']?.detail ?? '';
    expect(detail).toContain('ping failed');
    // no secret material in the failure detail (host is redacted by the plugin)
    expect(detail).not.toContain(target!.password);

    // path up: recovery without restart, pool reconnects on its own
    const proxy2 = new TcpProxy(target!.host);
    await proxy2.listen(proxy.port); // same port the demo is dialing
    const demoUp = await demo.waitForHealth((body) => body.dependencies?.['db']?.ok === true, 15_000, 'db recovered');
    expect(demoUp.dependencies['db']?.detail).toMatch(/^pg ping \d+ms/);
    await proxy2.drop();
  }, 90_000);

  it('aborts startup fail-closed on a wrong password and rolls the pool back', async () => {
    const wrong = 'rp-suite-wrong-pw';
    const port = await freePort();
    const demo = await DemoProcess.start(
      demoEnv({ ...target!, password: wrong }, port, {
        DEMO_LOG_DIR: mkdtempSync(join(tmpdir(), 'rp-live-logs-')),
      }),
    );
    children.push(demo);
    const code = await demo.exitWithin(30_000);
    expect(code).not.toBe(0);
    expect(demo.output).toContain('startup aborted');
    expect(demo.output).toContain("Rolling back plugin 'db-connector'");
    expect(demo.output).toContain("db service 'db': pool closed");
    // neither the wrong nor the real password may surface anywhere
    expect(demo.output).not.toContain(wrong);
    expect(demo.output).not.toContain(target!.password);
  }, 60_000);
});

// Offline wiring guard (S2187: static test without a live target): the
// demo must fail loudly and early when neither dist nor a target exist,
// never serve half-configured. Runs in every CI job.
it('plugin demo fails fast without a resolvable plugin dist or target', async () => {
  if (distMissing) {
    console.log('[db-connector] plugin-live: offline guard skipped (dist/ missing - run npm run build)');
    return;
  }
  const port = await freePort();
  const env = demoEnv(undefined, port);
  for (const key of ['HOST', 'PORT', 'USER', 'PASSWORD', 'DBNAME']) {
    delete env[`DBCONN_PG_${key}`];
  }
  const demo = await DemoProcess.start(env);
  try {
    const code = await demo.exitWithin(15_000);
    expect(code).not.toBe(0);
    expect(demo.output).toMatch(/No database target configured|not resolvable/);
  } finally {
    await demo.forceStop();
  }
}, 30_000);
