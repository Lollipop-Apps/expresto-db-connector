/**
 * expresto reference plugin entry (roadmap phase RP, docs/expresto-plugin.md).
 *
 * This module is the code people read when they ask "how does a real
 * expresto plugin look?". It maps the framework contract points from
 * docs/plugin-system.md / docs/service-registry.md (verified against
 * expresto-server 1.4.0) onto the connector's public surface:
 *
 * - `ctx.options` (opaque JSON) is parsed into a typed `DbPluginOptions`;
 *   anything missing or invalid throws in setup, so `createServer()`
 *   aborts fail-closed instead of serving against a half-configured DB.
 * - One lifecycle service per configured target (`db`, `db:reporting`,
 *   ...). Each service exposes `execute()` (the connector contract),
 *   a bounded `health()` vendor ping and an idempotent `shutdown()`
 *   that closes the pool under a hard budget (framework F1 shutdown
 *   hygiene: the runtime exit path caps its own work at 2s, so plugin
 *   shutdown must finish well inside it).
 * - `dependsOn` cannot travel through `ctx.registerService()` in
 *   framework 1.4.0 (no `ServiceRegisterOptions` passthrough yet,
 *   framework card t_2d87478e / PR #20). A config that declares
 *   `dependsOn` therefore throws instead of silently losing the
 *   ordering guarantee - fail-closed over best-effort.
 * - Namespaced EventBus events (`expresto-db-connector.connected`,
 *   `.disconnected`, `.error`) with secret-free payloads.
 * - An optional diagnostics route (opt-in, `secure: true`) that shows
 *   service statuses and never DSNs, users or passwords.
 * - Setup returns an idempotent cleanup closing every pool built so
 *   far, so framework startup rollback leaves no handles behind.
 *
 * The framework itself is a peerDependency: only types and the
 * documented `LifecycleHook` enum are used; nothing is bundled.
 */

import { LifecycleHook } from 'expresto-server';
import type {
  ExprestoPlugin,
  ExprestoPluginCleanup,
  ExprestoPluginContext,
  ExtRequest,
  ExtResponse,
  ServiceHealthResult,
} from 'expresto-server';

import { createConnection } from './connection.js';
import { createOracleAdapter, oracleConnectString } from './adapters/oracle.js';
import { createMariaDbAdapter } from './adapters/mariadb.js';
import { createPgAdapter } from './adapters/pg.js';
import type { DriverName } from './capabilities.js';
import type {
  Bindings,
  Capabilities,
  Connection,
  DriverAdapter,
  ExecuteOptions,
  ResultSet,
  TlsConfig,
  TlsMode,
} from './types.js';

/** Secret string for plugin options (named type keeps tooling quiet). */
export type DbPluginSecret = string;

/** Drivers the plugin accepts in `targets[].driver`. */
export type DbPluginDriver = DriverName;

/** Connection parameters of one database target (roadmap 4 vocabulary). */
export interface DbTargetOptions {
  driver: DbPluginDriver;
  /** Falls back to `DBCONN_<DRIVER>_HOST` when omitted. */
  host?: string;
  /** Falls back to `DBCONN_<DRIVER>_PORT`, then the driver default port. */
  port?: number;
  /** Falls back to `DBCONN_<DRIVER>_USER`. */
  user?: string;
  /** Falls back to `DBCONN_<DRIVER>_PASSWORD`; never logged or emitted. */
  password?: DbPluginSecret;
  /** Oracle service name, pg/MariaDB database name. Falls back to `DBCONN_<DRIVER>_SERVICE`/`_DBNAME`/`_DATABASE`. */
  database?: string;
  /** Unified TLS config; falls back to `DBCONN_<DRIVER>_TLS` (mode vocabulary). */
  tls?: TlsConfig;
  /** Pool sizing; keys are validated per driver (fail closed on typos). */
  pool?: Record<string, number>;
  /** Passed through to the underlying adapter unfiltered (roadmap 4, point 7). */
  vendorOptions?: Record<string, unknown>;
}

/** Optional diagnostics route (off by default, secured when enabled). */
export interface DbPluginDiagnosticsOptions {
  /** Register the route; default `false`. */
  enabled?: boolean;
  /** Controller route inside the context root; default `/db/health`. */
  route?: string;
}

/** Typed shape of `plugins[].options` for this plugin. */
export interface DbPluginOptions {
  /**
   * Lifecycle services keyed by registry name (`db`, `db:reporting`, ...).
   * Must contain at least one target.
   */
  targets: Record<string, DbTargetOptions>;
  /**
   * Ping every target in the STARTUP hook so an unreachable database
   * aborts `createServer()` instead of surfacing at first request.
   * Default `false` (pools open lazily on first use).
   */
  eager?: boolean;
  /** Internal budget of one `health()` ping in ms; default 1500. */
  healthTimeoutMs?: number;
  /** Hard budget of one pool close in ms; default 1500 (F1 exit path caps at 2000). */
  shutdownTimeoutMs?: number;
  /**
   * Startup ordering vs other registry services. Framework 1.4.0 cannot
   * forward this through `ctx.registerService()` yet (card t_2d87478e),
   * so setting it throws fail-closed instead of losing the guarantee.
   */
  dependsOn?: string[];
  /** Opt-in secured diagnostics route. */
  diagnostics?: DbPluginDiagnosticsOptions;
}

/** Construction seam: replaces adapter creation and env in unit tests. */
export interface DbPluginDeps {
  createAdapter?: (driver: DbPluginDriver, options: AdapterBuild) => DriverAdapter;
  env?: Record<string, string | undefined>;
}

/** Adapter options the plugin composes from a resolved target. */
export interface AdapterBuild {
  driver: DbPluginDriver;
  /** Registry name of the owning service (for diagnostics in custom factories). */
  service: string;
  host: string;
  port: number;
  user: string;
  password: DbPluginSecret;
  database: string;
  tls?: TlsConfig;
  pool?: Record<string, number>;
  vendorOptions?: Record<string, unknown>;
}

/** Event namespace of this plugin (docs/expresto-plugin.md). */
export const PLUGIN_EVENT_SOURCE = 'expresto-db-connector';

const DEFAULT_HEALTH_TIMEOUT_MS = 1500;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1500;
const DEFAULT_DIAGNOSTICS_ROUTE = '/db/health';

interface DriverEnvSpec {
  prefix: string;
  /** Suffix of the env var naming the service/database (harness vocabulary). */
  databaseVar: string;
  defaultPort: number;
  pingSql: string;
  /** Pool option keys the respective adapter understands. */
  poolKeys: readonly string[];
}

const DRIVER_SPECS: Record<DbPluginDriver, DriverEnvSpec> = {
  oracle: {
    prefix: 'DBCONN_ORACLE',
    databaseVar: 'SERVICE',
    defaultPort: 1521,
    pingSql: 'SELECT 1 FROM dual',
    poolKeys: ['min', 'max', 'increment', 'queueTimeoutMs'],
  },
  pg: {
    prefix: 'DBCONN_PG',
    databaseVar: 'DBNAME',
    defaultPort: 5432,
    pingSql: 'SELECT 1',
    poolKeys: ['max', 'connectionTimeoutMs', 'idleTimeoutMs', 'maxUses'],
  },
  mariadb: {
    prefix: 'DBCONN_MARIADB',
    databaseVar: 'DATABASE',
    defaultPort: 3306,
    pingSql: 'SELECT 1',
    poolKeys: ['min', 'max', 'queueTimeoutMs'],
  },
};

const TLS_MODES: readonly string[] = ['disable', 'require', 'verify-ca', 'verify-full'];

// Option keys the parser knows. Anything else in the config is a typo or
// drift and fails closed - a silently ignored option is a hidden behavior.
const KNOWN_OPTION_KEYS: readonly string[] = [
  'targets',
  'eager',
  'healthTimeoutMs',
  'shutdownTimeoutMs',
  'dependsOn',
  'diagnostics',
];
const KNOWN_TARGET_KEYS: readonly string[] = [
  'driver',
  'host',
  'port',
  'user',
  'password',
  'database',
  'tls',
  'pool',
  'vendorOptions',
];

/** A fully validated target: every required field resolved, env fallbacks applied. */
interface ResolvedTarget {
  name: string;
  build: AdapterBuild;
  /** Strings that must never surface in logs, events, details or routes. */
  secrets: readonly string[];
}

function fail(message: string): never {
  throw new Error(`[db-connector plugin] ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Race a promise against a budget; the loser is neutralized (no unhandled rejections). */
function withBudget<T>(work: PromiseLike<T>, budgetMs: number, budgetMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(budgetMessage)), budgetMs);
    timer.unref?.();
    void Promise.resolve(work).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Replace every occurrence of the target's secret material. */
function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    out = out.replaceAll(secret, '[redacted]');
  }
  return out.length > 240 ? `${out.slice(0, 237)}...` : out;
}

function parsePositiveInt(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(`${label} must be a positive integer number of milliseconds`);
  }
  return value;
}

function parseTls(value: unknown, label: string): TlsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail(`${label} must be an object with a mode`);
  const mode = value.mode;
  if (typeof mode !== 'string' || !TLS_MODES.includes(mode)) {
    fail(`${label}.mode must be one of ${TLS_MODES.join(', ')}`);
  }
  return value as unknown as TlsConfig;
}

function envString(env: Record<string, string | undefined>, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function envTls(env: Record<string, string | undefined>, key: string): TlsConfig | undefined {
  const mode = envString(env, key);
  if (mode === undefined) return undefined;
  if (!TLS_MODES.includes(mode)) {
    fail(`${key} must be one of ${TLS_MODES.join(', ')}, got "${mode}"`);
  }
  return { mode: mode as TlsMode };
}

/** Resolve one target entry; every failure throws before any resource exists. */
function resolveTarget(name: string, raw: unknown, env: Record<string, string | undefined>): ResolvedTarget {
  if (trimmedString(name) === undefined) {
    fail('target names must be non-empty strings');
  }
  if (!isRecord(raw)) fail(`target "${name}" must be an object`);
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TARGET_KEYS.includes(key)) {
      fail(`target "${name}": unknown key "${key}" (known: ${KNOWN_TARGET_KEYS.join(', ')})`);
    }
  }

  const driver = raw.driver;
  if (driver !== 'oracle' && driver !== 'pg' && driver !== 'mariadb') {
    fail(`target "${name}": driver must be one of oracle, pg, mariadb`);
  }
  const spec = DRIVER_SPECS[driver];

  const host = trimmedString(raw.host) ?? envString(env, `${spec.prefix}_HOST`);
  if (host === undefined) fail(`target "${name}": no host (set options.host or ${spec.prefix}_HOST)`);

  const user = trimmedString(raw.user) ?? envString(env, `${spec.prefix}_USER`);
  if (user === undefined) fail(`target "${name}": no user (set options.user or ${spec.prefix}_USER)`);

  const secretValue = raw.password;
  const password: DbPluginSecret | undefined =
    typeof secretValue === 'string' ? secretValue : envString(env, `${spec.prefix}_PASSWORD`);
  if (password === undefined) {
    fail(`target "${name}": no secret (set options.password or ${spec.prefix}_PASSWORD)`);
  }

  const database =
    trimmedString(raw.database) ?? envString(env, `${spec.prefix}_${spec.databaseVar}`);
  if (database === undefined) {
    fail(`target "${name}": no database/service (set options.database or ${spec.prefix}_${spec.databaseVar})`);
  }

  let port = trimmedString(raw.port) === undefined ? undefined : Number(raw.port);
  if (raw.port !== undefined && (port === undefined || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) {
    fail(`target "${name}": port must be an integer between 1 and 65535`);
  }
  if (port === undefined) {
    const envPort = envString(env, `${spec.prefix}_PORT`);
    port = envPort === undefined ? spec.defaultPort : Number(envPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`target "${name}": ${spec.prefix}_PORT must be an integer between 1 and 65535`);
    }
  }

  const tls = raw.tls !== undefined ? parseTls(raw.tls, `target "${name}".tls`) : envTls(env, `${spec.prefix}_TLS`);

  const pool = raw.pool;
  if (pool !== undefined) {
    if (!isRecord(pool)) fail(`target "${name}": pool must be an object`);
    for (const [key, value] of Object.entries(pool)) {
      if (!spec.poolKeys.includes(key)) {
        fail(`target "${name}": pool key "${key}" is not supported by driver ${driver} (known: ${spec.poolKeys.join(', ')})`);
      }
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        fail(`target "${name}": pool key "${key}" must be a non-negative integer`);
      }
    }
  }

  const vendorOptions = raw.vendorOptions;
  if (vendorOptions !== undefined && !isRecord(vendorOptions)) {
    fail(`target "${name}": vendorOptions must be an object`);
  }

  const build: AdapterBuild = {
    driver,
    service: name,
    host,
    port,
    user,
    password,
    database,
    ...(tls !== undefined ? { tls } : {}),
    ...(pool !== undefined ? { pool: pool as Record<string, number> } : {}),
    ...(vendorOptions !== undefined ? { vendorOptions } : {}),
  };

  const connectString =
    driver === 'oracle'
      ? oracleConnectString({ host, port, service: database })
      : `${host}:${port}/${database}`;
  // The bare database name travels too: pg quotes it verbatim in
  // "database \"x\" does not exist" abort messages, so it is scrubbed
  // like the rest of the target material (review N1, 2026-12-27).
  const secrets = [
    ...new Set([password, user, host, database, `${host}:${port}`, connectString]),
  ].sort(
    (a, b) => b.length - a.length,
  );

  return { name, build, secrets };
}

/** Parse and validate `ctx.options` completely before any resource is built. */
function parseOptions(raw: unknown, env: Record<string, string | undefined>): {
  targets: ResolvedTarget[];
  eager: boolean;
  healthTimeoutMs: number;
  shutdownTimeoutMs: number;
  diagnostics: { enabled: boolean; route: string };
} {
  if (!isRecord(raw)) fail('options must be an object (see docs/expresto-plugin.md)');
  for (const key of Object.keys(raw)) {
    if (!KNOWN_OPTION_KEYS.includes(key)) {
      fail(`unknown option "${key}" (known: ${KNOWN_OPTION_KEYS.join(', ')})`);
    }
  }

  // Framework 1.4.0 does not forward ServiceRegisterOptions through
  // ctx.registerService(); declaring dependsOn here would silently lose
  // the ordering guarantee, so refuse it until the passthrough lands.
  if (raw.dependsOn !== undefined) {
    fail(
      'dependsOn is not supported by expresto-server 1.4.0 plugin registration ' +
        '(framework card t_2d87478e / PR #20 tracks the ServiceRegisterOptions passthrough); ' +
        'remove the option or run on a framework version whose peer floor includes it',
    );
  }

  if (!isRecord(raw.targets) || Object.keys(raw.targets).length === 0) {
    fail('options.targets must be a non-empty object keyed by service name');
  }

  const eager = raw.eager;
  if (eager !== undefined && typeof eager !== 'boolean') fail('options.eager must be a boolean');

  const healthTimeoutMs = parsePositiveInt(raw.healthTimeoutMs, 'options.healthTimeoutMs', DEFAULT_HEALTH_TIMEOUT_MS);
  const shutdownTimeoutMs = parsePositiveInt(raw.shutdownTimeoutMs, 'options.shutdownTimeoutMs', DEFAULT_SHUTDOWN_TIMEOUT_MS);

  let diagnostics = { enabled: false, route: DEFAULT_DIAGNOSTICS_ROUTE };
  if (raw.diagnostics !== undefined) {
    if (!isRecord(raw.diagnostics)) fail('options.diagnostics must be an object');
    const enabled = raw.diagnostics.enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      fail('options.diagnostics.enabled must be a boolean');
    }
    const route = trimmedString(raw.diagnostics.route) ?? DEFAULT_DIAGNOSTICS_ROUTE;
    if (!route.startsWith('/')) fail('options.diagnostics.route must start with "/"');
    diagnostics = { enabled: enabled === true, route };
  }

  const targets = Object.entries(raw.targets).map(([name, target]) => resolveTarget(name, target, env));
  return {
    targets,
    eager: eager === true,
    healthTimeoutMs,
    shutdownTimeoutMs,
    diagnostics,
  };
}

function buildRealAdapter(build: AdapterBuild): DriverAdapter {
  const common = {
    host: build.host,
    port: build.port,
    user: build.user,
    password: build.password,
    ...(build.tls !== undefined ? { tls: build.tls } : {}),
    ...(build.vendorOptions !== undefined ? { vendorOptions: build.vendorOptions } : {}),
  };
  switch (build.driver) {
    case 'oracle':
      return createOracleAdapter({
        ...common,
        service: build.database,
        ...(build.pool !== undefined ? { pool: build.pool } : {}),
      });
    case 'pg':
      return createPgAdapter({
        ...common,
        database: build.database,
        ...(build.pool !== undefined ? { pool: build.pool } : {}),
      });
    case 'mariadb':
      return createMariaDbAdapter({
        ...common,
        database: build.database,
        ...(build.pool !== undefined ? { pool: build.pool } : {}),
      });
  }
}

/**
 * One registered lifecycle service. Public surface (what applications get
 * from `ctx.services.get('db')`): `execute`, `capabilities`,
 * `connectionsInUse`, `health`, `shutdown`.
 */
class DbTargetService {
  readonly name: string;
  readonly driver: DbPluginDriver;
  readonly capabilities: Capabilities;

  private readonly connection: Connection;
  private readonly adapter: DriverAdapter;
  private readonly secrets: readonly string[];
  private readonly spec: DriverEnvSpec;
  private readonly healthTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly ctx: ExprestoPluginContext;

  private connectedEmitted = false;
  private shutdownPromise: Promise<void> | undefined;
  private poolClosed = false;

  constructor(target: ResolvedTarget, ctx: ExprestoPluginContext, options: {
    healthTimeoutMs: number;
    shutdownTimeoutMs: number;
  }, createAdapter: (build: AdapterBuild) => DriverAdapter) {
    this.name = target.name;
    this.driver = target.build.driver;
    this.spec = DRIVER_SPECS[target.build.driver];
    this.secrets = target.secrets;
    this.healthTimeoutMs = options.healthTimeoutMs;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs;
    this.ctx = ctx;
    this.adapter = createAdapter(target.build);
    this.connection = createConnection(this.adapter);
    this.capabilities = this.connection.capabilities;
    this.connection.on('error', (event) => {
      this.emitEvent('error', {
        code: event.error.code,
        vendorCode: event.error.vendorCode,
        message: this.redact(event.error.message),
      });
    });
    this.connection.on('warning', (event) => {
      this.ctx.logger.app.warn(`db service '${this.name}': ${this.redact(event.message)}`, {
        module: PLUGIN_EVENT_SOURCE,
      });
    });
  }

  /** Execute through the connector contract (the app-facing surface). */
  async execute(sql: string, binds?: Bindings, options?: ExecuteOptions): Promise<ResultSet> {
    const result = await this.connection.execute(sql, binds, options);
    this.markConnected();
    return result;
  }

  /** Pooled sessions currently checked out (undefined until the pool exists). */
  connectionsInUse(): number | undefined {
    // connectionsInUse lives on the concrete adapters, not on the generic
    // DriverAdapter contract; reading it is a diagnostic nicety, so the
    // reference plugin probes for the method instead of widening the core.
    const probe = this.adapter as Partial<{ connectionsInUse: () => number | undefined }>;
    return typeof probe.connectionsInUse === 'function' ? probe.connectionsInUse() : undefined;
  }

  /**
   * Bounded vendor ping. Never throws and never hangs: the internal
   * budget caps the query, the framework's ops.healthContributorTimeoutMs
   * is the outer cap (ADR-017). The detail is secret-free by construction.
   */
  async health(): Promise<ServiceHealthResult> {
    if (this.poolClosed) {
      return { ok: false, detail: `${this.driver}: pool closed` };
    }
    const startedAt = Date.now();
    try {
      await withBudget(
        this.connection.execute(this.spec.pingSql),
        this.healthTimeoutMs,
        `${this.driver} health ping exceeded its ${this.healthTimeoutMs}ms budget`,
      );
      this.markConnected();
      const ms = Date.now() - startedAt;
      const inUse = this.connectionsInUse();
      const pool = inUse === undefined ? 'pool lazy' : `pool inUse ${inUse}`;
      return { ok: true, detail: this.redact(`${this.driver} ping ${ms}ms, ${pool}`) };
    } catch (error) {
      return { ok: false, detail: this.redact(`${this.driver} ping failed: ${errorMessage(error)}`) };
    }
  }

  /** Eager STARTUP probe: a failure aborts createServer() (fail closed). */
  async eagerStart(): Promise<void> {
    const result = await this.health();
    if (!result.ok) {
      fail(`startup aborted: db service '${this.name}' is not reachable (${result.detail})`);
    }
  }

  /** Idempotent pool close under a hard budget (framework F1 shutdown cap). */
  shutdown(): Promise<void> {
    if (this.shutdownPromise === undefined) {
      this.shutdownPromise = this.closePool();
    }
    return this.shutdownPromise;
  }

  get status(): 'open' | 'closed' {
    return this.poolClosed ? 'closed' : 'open';
  }

  private async closePool(): Promise<void> {
    this.poolClosed = true;
    try {
      await withBudget(
        this.connection.close(),
        this.shutdownTimeoutMs,
        `pool close exceeded its ${this.shutdownTimeoutMs}ms budget`,
      );
      this.ctx.logger.app.info(`db service '${this.name}': pool closed`, { module: PLUGIN_EVENT_SOURCE });
      this.emitEvent('disconnected', {});
    } catch (error) {
      // Resolve anyway: the framework exit path caps at 2s (F1), so a
      // stuck vendor close must not drag the process past it. The pool
      // close continues in the background; sockets die with the process.
      this.ctx.logger.app.warn(
        `db service '${this.name}': pool close did not complete cleanly: ${this.redact(errorMessage(error))}`,
        { module: PLUGIN_EVENT_SOURCE },
      );
      this.emitEvent('disconnected', { detail: this.redact(errorMessage(error)) });
    }
  }

  /** Diagnostics view: status plus a live bounded health probe. */
  async describe(): Promise<{ name: string; driver: DbPluginDriver; status: string; health: ServiceHealthResult }> {
    return { name: this.name, driver: this.driver, status: this.status, health: await this.health() };
  }

  private markConnected(): void {
    if (this.connectedEmitted || this.poolClosed) return;
    this.connectedEmitted = true;
    this.emitEvent('connected', {});
  }

  private emitEvent(suffix: 'connected' | 'disconnected' | 'error', extra: Record<string, unknown>): void {
    this.ctx.eventBus.emit(`${PLUGIN_EVENT_SOURCE}.${suffix}`, {
      ts: new Date().toISOString(),
      source: PLUGIN_EVENT_SOURCE,
      service: this.name,
      driver: this.driver,
      ...extra,
    });
  }

  private redact(text: string): string {
    return redact(text, this.secrets);
  }
}

/**
 * Build the plugin. `deps` is the unit-test seam: production callers use
 * the default export, contract tests inject a fake adapter factory and a
 * controlled env (docs/expresto-plugin.md, proof 4).
 */
export function createDbPlugin(deps: DbPluginDeps = {}): ExprestoPlugin {
  const env = deps.env ?? process.env;
  const createAdapter = deps.createAdapter ?? ((driver, build) => buildRealAdapter(build));

  return function dbConnectorPluginSetup(ctx: ExprestoPluginContext): ExprestoPluginCleanup {
    const parsed = parseOptions(ctx.options, env);
    const createForTarget = (build: AdapterBuild): DriverAdapter => createAdapter(build.driver, build);
    const services = parsed.targets.map(
      (target) =>
        new DbTargetService(
          target,
          ctx,
          { healthTimeoutMs: parsed.healthTimeoutMs, shutdownTimeoutMs: parsed.shutdownTimeoutMs },
          (build) => createForTarget(build),
        ),
    );

    for (const service of services) {
      // Duplicate registry names throw inside registerService: fail closed.
      ctx.registerService(service.name, service);
    }

    ctx.hooks.on(LifecycleHook.STARTUP, async () => {
      ctx.logger.app.info(
        `plugin '${ctx.name}' active: db services ${services.map((s) => s.name).join(', ')}`,
        { module: PLUGIN_EVENT_SOURCE },
      );
      if (parsed.eager) {
        await Promise.all(services.map((service) => service.eagerStart()));
      }
    });

    if (parsed.diagnostics.enabled) {
      ctx.registerController({
        route: parsed.diagnostics.route,
        handlers: [
          {
            method: 'get',
            path: '/',
            // Secured by the configured auth; statuses only, never DSNs.
            secure: true,
            handler: async (_req: ExtRequest, res: ExtResponse) => {
              const views = await Promise.all(services.map((service) => service.describe()));
              res.json({ plugin: ctx.name, services: views });
            },
          },
        ],
      });
    }

    // Startup rollback path: close every pool built so far, reverse
    // order, idempotent (the framework also shuts services down here).
    return async () => {
      for (const service of [...services].reverse()) {
        await service.shutdown();
      }
    };
  };
}

/** The plugin instance the framework loads from `expresto-db-connector/plugin`. */
export const dbConnectorPlugin: ExprestoPlugin = createDbPlugin();

export default dbConnectorPlugin;
