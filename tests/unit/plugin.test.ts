/**
 * Contract tests for the expresto reference plugin (docs/expresto-plugin.md,
 * acceptance proof 4). Pure unit tests: a fake plugin context and fake
 * adapters stand in for expresto-server and the vendor pools, so the suite
 * is green with no database and no server process.
 *
 * Coverage mirrors the contract mapping:
 * - happy path: registration, STARTUP, execute, health, shutdown, events
 * - fail-closed config: every invalid/missing option throws before any
 *   adapter (i.e. pool) is created
 * - rollback: setup cleanup closes partially-built pools idempotently
 * - health flip: ok -> not-ok (error) -> ok, plus bounded timeout on a
 *   hanging probe (never waits for the vendor)
 * - redaction: password, user, host and the bare database name never
 *   appear in events, logs, health details or the diagnostics route payload
 */
import { describe, expect, it } from 'vitest';
import type {
  ExprestoPluginCleanup,
  ExprestoPluginContext,
  ExprestoPluginSetupResult,
  ExtRequest,
  ExtResponse,
} from 'expresto-server';

import { createDbPlugin, PLUGIN_EVENT_SOURCE } from '../../src/plugin';
import type { AdapterBuild, DbPluginOptions, DbPluginSecret, DbTargetOptions } from '../../src/plugin';
import { getCapabilities } from '../../src/capabilities';
import type { DriverName } from '../../src/capabilities';
import type {
  AdapterExecuteRequest,
  Capabilities,
  DriverAdapter,
  ResultSet,
} from '../../src/types';

// Distinctive sentinel material so an accidental leak is unmistakable.
const SECRET_USER = 'sentineluser';
const SECRET_HOST = 'sentinel-host.internal';
const SECRET_PASSWORD: DbPluginSecret = 'Sup3rSentinelPw!';
const SECRET_DB = 'sentineldb';

// ---------------------------------------------------------------------------
// fake adapter (stands in for createOracleAdapter/createPgAdapter/...)
// ---------------------------------------------------------------------------

type FakeBehavior =
  | { kind: 'ok' }
  | { kind: 'throw'; message: string }
  | { kind: 'hang' };

class FakeAdapter implements DriverAdapter {
  readonly driver: string;
  readonly capabilities: Capabilities;
  readonly requests: AdapterExecuteRequest[] = [];
  closes = 0;
  behavior: FakeBehavior = { kind: 'ok' };
  closeHangs = false;
  inUse: number | undefined = undefined;

  constructor(readonly build: AdapterBuild) {
    this.driver = build.driver;
    this.capabilities = getCapabilities(build.driver);
  }

  async execute(request: AdapterExecuteRequest): Promise<ResultSet> {
    this.requests.push(request);
    if (this.behavior.kind === 'hang') {
      return new Promise<ResultSet>(() => undefined);
    }
    if (this.behavior.kind === 'throw') {
      throw new Error(this.behavior.message);
    }
    return { rows: [] };
  }

  async close(): Promise<void> {
    if (this.closeHangs) {
      return new Promise<void>(() => undefined);
    }
    this.closes += 1;
  }

  connectionsInUse(): number | undefined {
    return this.inUse;
  }
}

// ---------------------------------------------------------------------------
// fake plugin context (the members docs/plugin-system.md lists for plugins)
// ---------------------------------------------------------------------------

interface EmittedEvent {
  name: string;
  payload: unknown;
}

interface LogLine {
  level: 'info' | 'warn' | 'error';
  message: string;
  data?: unknown;
}

interface FakeCtxBundle {
  ctx: ExprestoPluginContext;
  services: Map<string, unknown>;
  events: EmittedEvent[];
  logs: LogLine[];
  hooks: Map<string, Array<() => Promise<void>>>;
  controllers: Array<{ route: string; handler: (req: ExtRequest, res: ExtResponse) => Promise<void> }>;
}

function makeCtx(options: unknown): FakeCtxBundle {
  const services = new Map<string, unknown>();
  const events: EmittedEvent[] = [];
  const logs: LogLine[] = [];
  const hooks = new Map<string, Array<() => Promise<void>>>();
  const controllers: FakeCtxBundle['controllers'] = [];

  const log = (level: LogLine['level']) => (message: string, data?: unknown) => {
    logs.push({ level, message, data });
  };
  const ctx = {
    name: 'db-plugin',
    options,
    config: {},
    logger: {
      app: { info: log('info'), warn: log('warn'), error: log('error') },
      access: { info: () => undefined },
    },
    eventBus: {
      on: () => () => undefined,
      off: () => undefined,
      emit: (name: string, payload: unknown) => {
        events.push({ name, payload });
      },
      emitAsync: async () => undefined,
    },
    services: {
      get: <T>(name: string): T => services.get(name) as T,
      has: (name: string) => services.has(name),
      list: () => [...services.keys()],
    },
    hooks: {
      on: (hook: string, cb: () => Promise<void>) => {
        const list = hooks.get(hook) ?? [];
        list.push(cb);
        hooks.set(hook, list);
      },
      off: () => undefined,
    },
    registerService: (name: string, instance: unknown) => {
      if (services.has(name)) {
        throw new Error(`service "${name}" is already registered`);
      }
      services.set(name, instance);
      return instance;
    },
    registerController: (controller: {
      route: string;
      handlers: Array<{ handler: (req: ExtRequest, res: ExtResponse) => Promise<void> }>;
    }) => {
      const handler = controller.handlers[0]?.handler;
      if (handler === undefined) throw new Error('controller without handler');
      controllers.push({ route: controller.route, handler });
    },
  } as unknown as ExprestoPluginContext;

  return { ctx, services, events, logs, hooks, controllers };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const pgTarget: DbTargetOptions = {
  driver: 'pg',
  host: SECRET_HOST,
  user: SECRET_USER,
  password: SECRET_PASSWORD,
  database: SECRET_DB,
};

const baseOptions: DbPluginOptions = { targets: { db: pgTarget } };

const fakeBuild: AdapterBuild = { driver: 'pg', service: 'db', host: SECRET_HOST, port: 5432, user: SECRET_USER, password: SECRET_PASSWORD, database: SECRET_DB };

/** Narrow the documented setup-result union down to its cleanup function. */
function asCleanup(result: ExprestoPluginSetupResult | Promise<ExprestoPluginSetupResult>): ExprestoPluginCleanup {
  if (typeof result === 'function') return result;
  if (result && typeof result === 'object' && 'cleanup' in result && result.cleanup !== null) {
    return (result as { cleanup?: ExprestoPluginCleanup }).cleanup ?? (async () => undefined);
  }
  return async () => undefined;
}

interface Harness {
  bundle: FakeCtxBundle;
  adapters: FakeAdapter[];
  cleanup: () => Promise<void>;
  fireStartup: () => Promise<void>;
}

function runPlugin(options: unknown, env: Record<string, string | undefined> = {}): Harness {
  const bundle = makeCtx(options);
  const adapters: FakeAdapter[] = [];
  const plugin = createDbPlugin({
    env,
    createAdapter: (driver: DriverName, build: AdapterBuild): DriverAdapter => {
      const adapter = new FakeAdapter({ ...build, driver });
      adapters.push(adapter);
      return adapter;
    },
  });
  const cleanup = asCleanup(plugin(bundle.ctx) as ExprestoPluginSetupResult);
  return {
    bundle,
    adapters,
    cleanup: async () => {
      await cleanup();
    },
    fireStartup: async () => {
      for (const cb of bundle.hooks.get('startup') ?? []) {
        await cb();
      }
    },
  };
}

interface DbService {
  execute: (sql: string) => Promise<ResultSet>;
  health: () => Promise<{ ok: boolean; detail?: string }>;
  shutdown: () => Promise<void>;
  driver: string;
}

function service(bundle: FakeCtxBundle, name = 'db'): DbService {
  return bundle.services.get(name) as DbService;
}

function eventNames(events: EmittedEvent[]): string[] {
  return events.map((event) => event.name);
}

// ---------------------------------------------------------------------------
// happy path
// ---------------------------------------------------------------------------

describe('plugin happy path', () => {
  it('registers one lifecycle service per target and activates on STARTUP', async () => {
    const h = runPlugin({
      targets: {
        db: pgTarget,
        'db:reporting': { ...pgTarget, driver: 'mariadb' },
      },
    });
    expect([...h.bundle.services.keys()]).toEqual(['db', 'db:reporting']);
    expect(h.adapters).toHaveLength(2);

    await h.fireStartup();
    const activation = h.bundle.logs.find((line) => line.message.includes('db-plugin'));
    expect(activation?.message).toContain('db, db:reporting');
    expect(JSON.stringify(h.bundle.logs)).not.toContain(SECRET_PASSWORD);

    const db = service(h.bundle);
    expect(db.driver).toBe('pg');
    await db.execute('SELECT 1');
    expect(h.adapters[0]?.requests).toHaveLength(1);
    // first successful roundtrip surfaces exactly one connected event
    expect(eventNames(h.bundle.events)).toEqual([`${PLUGIN_EVENT_SOURCE}.connected`]);

    await h.cleanup();
    expect(h.adapters[0]?.closes).toBe(1);
    expect(h.adapters[1]?.closes).toBe(1);
    expect(eventNames(h.bundle.events)).toContain(`${PLUGIN_EVENT_SOURCE}.disconnected`);
  });

  it('health() pings the vendor dialect and reports bounded detail', async () => {
    const h = runPlugin(baseOptions);
    const result = await service(h.bundle).health();
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(/^pg ping \d+ms, pool/);
    expect(h.adapters[0]?.requests[0]?.sql).toBe('SELECT 1');
    await h.cleanup();

    const oracle = runPlugin({ targets: { db: { ...pgTarget, driver: 'oracle', database: 'FREEPDB1' } } });
    await service(oracle.bundle).health();
    expect(oracle.adapters[0]?.requests[0]?.sql).toBe('SELECT 1 FROM dual');
    await oracle.cleanup();
  });

  it('lazy by default: STARTUP without eager does not touch the database', async () => {
    const h = runPlugin(baseOptions);
    await h.fireStartup();
    expect(h.adapters[0]?.requests).toHaveLength(0);
    await h.cleanup();
  });
});

// ---------------------------------------------------------------------------
// fail-closed configuration
// ---------------------------------------------------------------------------

describe('fail-closed options', () => {
  const cases: Array<[string, unknown]> = [
    ['options must be an object', undefined],
    ['empty targets', { targets: {} }],
    ['targets must be an object', { targets: [pgTarget] }],
    ['unknown driver', { targets: { db: { ...pgTarget, driver: 'mysql' } } }],
    ['missing host without env', { targets: { db: { driver: 'pg', user: SECRET_USER, password: SECRET_PASSWORD, database: SECRET_DB } } }],
    ['invalid pool key type', { targets: { db: { ...pgTarget, pool: { maxUses: 'lots' } } } }],
    ['driver-incompatible pool key', { targets: { db: { ...pgTarget, driver: 'oracle', pool: { maxUses: 5 } } } }],
    ['dependsOn is refused on 1.4.0', { ...baseOptions, dependsOn: ['cache'] }],
    ['diagnostics route must start with /', { ...baseOptions, diagnostics: { enabled: true, route: 'db' } }],
    ['healthTimeoutMs must be a positive integer', { ...baseOptions, healthTimeoutMs: 0 }],
    ['eager must be boolean', { ...baseOptions, eager: 'yes' }],
    ['unknown top-level option key (typo protection)', { ...baseOptions, eagerly: true }],
    ['unknown target key (typo protection)', { targets: { db: { ...pgTarget, passwort: 'x' } } }],
  ];

  for (const [label, options] of cases) {
    it(`throws for ${label} before creating any adapter`, () => {
      const bundle = makeCtx(options);
      const created: FakeAdapter[] = [];
      const plugin = createDbPlugin({
        env: {},
        createAdapter: (driver, build) => {
          const adapter = new FakeAdapter({ ...build, driver });
          created.push(adapter);
          return adapter;
        },
      });
      expect(() => plugin(bundle.ctx)).toThrow(/db-connector plugin/);
      expect(created).toHaveLength(0);
    });
  }

  it('error messages never carry the secret material', () => {
    const bundle = makeCtx({ targets: { db: { driver: 'pg', host: SECRET_HOST } } });
    const plugin = createDbPlugin({ env: {}, createAdapter: () => new FakeAdapter(fakeBuild) });
    let message = '';
    try {
      plugin(bundle.ctx);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('user');
    expect(message).not.toContain(SECRET_PASSWORD);
  });

  it('duplicate service names fail closed (registry semantics)', () => {
    // A Record cannot hold duplicate keys, but a name colliding with a
    // service registered by another plugin must still abort setup.
    const bundle = makeCtx(baseOptions);
    bundle.ctx.registerService('db', { foreign: true });
    const plugin = createDbPlugin({ env: {}, createAdapter: () => new FakeAdapter(fakeBuild) });
    expect(() => plugin(bundle.ctx)).toThrow(/already registered/);
  });

  it('half-configured env (host set, password missing) is a hard error, not a skip', () => {
    expect(() =>
      runPlugin(
        { targets: { db: { driver: 'pg' } } },
        { DBCONN_PG_HOST: SECRET_HOST, DBCONN_PG_USER: SECRET_USER, DBCONN_PG_DBNAME: SECRET_DB },
      ),
    ).toThrow(/DBCONN_PG_PASSWORD/);
  });

  it('env fallback resolves a complete target', async () => {
    const h = runPlugin(
      { targets: { db: { driver: 'mariadb' } } },
      {
        DBCONN_MARIADB_HOST: SECRET_HOST,
        DBCONN_MARIADB_PORT: '3307',
        DBCONN_MARIADB_USER: SECRET_USER,
        DBCONN_MARIADB_PASSWORD: SECRET_PASSWORD,
        DBCONN_MARIADB_DATABASE: SECRET_DB,
        DBCONN_MARIADB_TLS: 'require',
      },
    );
    const build = h.adapters[0]?.build;
    expect(build?.port).toBe(3307);
    expect(build?.tls).toEqual({ mode: 'require' });
    // explicit options win over env
    const explicit = runPlugin(
      { targets: { db: { driver: 'pg', host: 'explicit.host', user: SECRET_USER, password: SECRET_PASSWORD, database: SECRET_DB } } },
      { DBCONN_PG_HOST: SECRET_HOST },
    );
    expect(explicit.adapters[0]?.build.host).toBe('explicit.host');
    await h.cleanup();
    await explicit.cleanup();
  });
});

// ---------------------------------------------------------------------------
// rollback / shutdown
// ---------------------------------------------------------------------------

describe('rollback and shutdown', () => {
  it('cleanup closes every pool exactly once, idempotently, in reverse order', async () => {
    const closeOrder: string[] = [];
    const bundle = makeCtx({
      targets: { db: pgTarget, 'db:audit': { ...pgTarget, driver: 'oracle', database: 'FREEPDB1' } },
    });
    const plugin = createDbPlugin({
      env: {},
      createAdapter: (driver, build) => {
        const adapter = new FakeAdapter({ ...build, driver });
        const originalClose = adapter.close.bind(adapter);
        adapter.close = async () => {
          closeOrder.push(build.service);
          await originalClose();
        };
        return adapter;
      },
    });
    const cleanup = asCleanup(plugin(bundle.ctx) as ExprestoPluginSetupResult);
    const services = [...bundle.services.values()] as DbService[];

    await cleanup();
    await cleanup();
    await services[0]?.shutdown();
    expect(closeOrder).toEqual(['db:audit', 'db']);
    expect(closeOrder).toHaveLength(2);
  });

  it('eager STARTUP with a failing login aborts and leaves closed pools', async () => {
    const failure = `ORA-01017: invalid username/password; logon denied [${SECRET_HOST}] user=${SECRET_USER}`;
    const h = runPlugin({ eager: true, targets: { db: { ...pgTarget, driver: 'oracle', database: 'FREEPDB1' } } });
    h.adapters[0]!.behavior = { kind: 'throw', message: failure };
    await expect(h.fireStartup()).rejects.toThrow(/startup aborted/);
    await h.cleanup();
    expect(h.adapters[0]?.closes).toBe(1);
    // the abort message is redacted: no password, no user, no host
    const abortLog = JSON.stringify(h.bundle.logs) + JSON.stringify(h.bundle.events);
    expect(abortLog).not.toContain(SECRET_PASSWORD);
    expect(abortLog).not.toContain(SECRET_USER);
    expect(abortLog).not.toContain(SECRET_HOST);
  });

  it('shutdown resolves within budget even when the vendor close hangs', async () => {
    const h = runPlugin({ ...baseOptions, shutdownTimeoutMs: 120 });
    h.adapters[0]!.closeHangs = true;
    const started = Date.now();
    await h.cleanup();
    expect(Date.now() - started).toBeLessThan(1000);
    const warning = h.bundle.logs.find((line) => line.level === 'warn');
    expect(warning?.message).toContain('pool close did not complete cleanly');
  });
});

// ---------------------------------------------------------------------------
// health flip
// ---------------------------------------------------------------------------

describe('health flip', () => {
  it('ok -> failing database -> ok again, plus bounded timeout for a hanging probe', async () => {
    const h = runPlugin(baseOptions);
    const db = service(h.bundle);
    expect((await db.health()).ok).toBe(true);

    dbBehavior(h, `connection to ${SECRET_HOST} refused (user ${SECRET_USER})`);
    const down = await db.health();
    expect(down.ok).toBe(false);
    expect(down.detail).toContain('[redacted]');
    expect(down.detail).not.toContain(SECRET_HOST);
    expect(down.detail).not.toContain(SECRET_USER);

    dbBehavior(h);
    expect((await db.health()).ok).toBe(true);
    await h.cleanup();

    // a probe that never settles is rated failed at the internal budget
    const slow = runPlugin({ ...baseOptions, healthTimeoutMs: 100 });
    slow.adapters[0]!.behavior = { kind: 'hang' };
    const started = Date.now();
    const result = await service(slow.bundle).health();
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('budget');
    expect(elapsed).toBeLessThan(1000);
    await slow.cleanup();
  });

  it('health after shutdown reports closed without touching the vendor', async () => {
    const h = runPlugin(baseOptions);
    await h.cleanup();
    const requestsBefore = h.adapters[0]?.requests.length ?? 0;
    const result = await service(h.bundle).health();
    expect(result).toEqual({ ok: false, detail: 'pg: pool closed' });
    expect(h.adapters[0]?.requests.length).toBe(requestsBefore);
  });
});

function dbBehavior(h: Harness, message?: string): void {
  h.adapters[0]!.behavior = message === undefined ? { kind: 'ok' } : { kind: 'throw', message };
}

// ---------------------------------------------------------------------------
// redaction across every emitted surface
// ---------------------------------------------------------------------------

describe('redaction (proof: no password, user or DSN in any plugin output)', () => {
  it('scrubs secrets from forwarded error events, health details and the diagnostics route', async () => {
    const h = runPlugin({ ...baseOptions, diagnostics: { enabled: true } });
    const db = service(h.bundle);
    const vendorFailure = `password authentication failed for user "${SECRET_USER}" against ${SECRET_HOST}:5432/${SECRET_DB} (secret was ${SECRET_PASSWORD})`;
    h.adapters[0]!.behavior = { kind: 'throw', message: vendorFailure };

    await expect(db.execute('SELECT 1')).rejects.toBeDefined();
    const down = await db.health();

    expect(eventNames(h.bundle.events)).toContain(`${PLUGIN_EVENT_SOURCE}.error`);

    // diagnostics route payload
    const controller = h.bundle.controllers[0];
    expect(controller?.route).toBe('/db/health');
    let payload: unknown;
    await controller?.handler({} as ExtRequest, {
      json: (body: unknown) => {
        payload = body;
      },
    } as ExtResponse);

    const allOutput = JSON.stringify({
      events: h.bundle.events,
      logs: h.bundle.logs,
      health: down,
      route: payload,
    });
    expect(allOutput).not.toContain(SECRET_PASSWORD);
    expect(allOutput).not.toContain(SECRET_USER);
    expect(allOutput).not.toContain(SECRET_HOST);
    expect(allOutput).toContain('[redacted]');
    // the route still says what it must: status and bounded health
    const route = payload as { services: Array<{ name: string; status: string; health: { ok: boolean } }> };
    expect(route.services[0]?.name).toBe('db');
    expect(route.services[0]?.health.ok).toBe(false);
    await h.cleanup();
  });

  it('the connect-string form is redacted as a whole, not per fragment', async () => {
    const h = runPlugin(baseOptions);
    h.adapters[0]!.behavior = {
      kind: 'throw',
      message: `connect failed: ${SECRET_HOST}:5432/${SECRET_DB}`,
    };
    const result = await service(h.bundle).health();
    expect(result.detail).toBe('pg ping failed: connect failed: [redacted]');
    await h.cleanup();
  });

  // Review N1 (2026-12-27): the bare database name travels in pg's
  // `database "x" does not exist` vendor message. It is scrubbed like the
  // rest of the target material on every emitted surface.
  it('the bare database name is redacted in events, logs, health and the route', async () => {
    const h = runPlugin({ ...baseOptions, diagnostics: { enabled: true } });
    const db = service(h.bundle);
    h.adapters[0]!.behavior = {
      kind: 'throw',
      message: `database "${SECRET_DB}" does not exist`,
    };

    await expect(db.execute('SELECT 1')).rejects.toBeDefined();
    const down = await db.health();
    expect(down.ok).toBe(false);
    expect(down.detail).toContain('[redacted]');

    let payload: unknown;
    await h.bundle.controllers[0]?.handler({} as ExtRequest, {
      json: (body: unknown) => {
        payload = body;
      },
    } as ExtResponse);

    const allOutput = JSON.stringify({
      events: h.bundle.events,
      logs: h.bundle.logs,
      health: down,
      route: payload,
    });
    expect(allOutput).not.toContain(SECRET_DB);
    expect(allOutput).toContain('[redacted]');
    await h.cleanup();
  });
});
