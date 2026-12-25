/**
 * Test-harness target resolution for the driver integration suites.
 *
 * Rules (docs/testing.md):
 * - A driver suite runs only when its target is FULLY configured via
 *   DBCONN_<DRIVER>_* environment variables.
 * - Without a configured target the suite skips cleanly and prints the
 *   reason; `npm test` stays green with zero database connections.
 * - A half-configured target (host set, essentials missing) is a hard
 *   configuration error: someone intended to run these suites and must
 *   not be fooled by silent skips.
 */

export type DriverName = 'oracle' | 'pg' | 'mariadb';

/** Same vocabulary as the connector's unified TlsConfig (roadmap 4). */
export type HarnessTlsMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

/** Password string for a harness target (opaque, never logged). */
export type HarnessSecret = string;

export interface DriverTarget {
  driver: DriverName;
  host: string;
  port: number;
  user: string;
  password: HarnessSecret;
  /** Oracle: service name (e.g. FREEPDB1). pg/MariaDB: database name. */
  database: string;
  tls: HarnessTlsMode;
}

export interface TargetResolution {
  target?: DriverTarget;
  skipReason?: string;
}

interface DriverSpec {
  prefix: string;
  defaultPort: number;
  /** Suffix of the variable naming the service/database. */
  databaseVar: string;
}

const DRIVER_SPECS: Record<DriverName, DriverSpec> = {
  oracle: { prefix: 'DBCONN_ORACLE', defaultPort: 1521, databaseVar: 'SERVICE' },
  pg: { prefix: 'DBCONN_PG', defaultPort: 5432, databaseVar: 'DBNAME' },
  mariadb: { prefix: 'DBCONN_MARIADB', defaultPort: 3306, databaseVar: 'DATABASE' },
};

const TLS_MODES: readonly string[] = ['disable', 'require', 'verify-ca', 'verify-full'];

/**
 * Resolve one driver's integration target from environment variables.
 * Returns either a target, or a skipReason (no target configured at all).
 * Throws on half-configured or invalid input.
 */
export function resolveTarget(
  driver: DriverName,
  env: Record<string, string | undefined> = process.env,
): TargetResolution {
  const spec = DRIVER_SPECS[driver];
  if (spec === undefined) {
    throw new Error(`[db-connector] unknown driver "${driver}" in harness config`);
  }

  const host = trimmed(env, `${spec.prefix}_HOST`);
  if (host === undefined) {
    return {
      skipReason:
        `${spec.prefix}_HOST is not set; export the ${spec.prefix}_* variables ` +
        `(see docs/testing.md) to run this suite`,
    };
  }

  const missing: string[] = [];
  const user = trimmed(env, `${spec.prefix}_USER`);
  if (user === undefined) missing.push(`${spec.prefix}_USER`);
  const password = env[`${spec.prefix}_PASSWORD`];
  if (password === undefined) missing.push(`${spec.prefix}_PASSWORD`);
  const database = trimmed(env, `${spec.prefix}_${spec.databaseVar}`);
  if (database === undefined) missing.push(`${spec.prefix}_${spec.databaseVar}`);
  if (missing.length > 0) {
    throw new Error(
      `[db-connector] ${driver} target is half-configured: ${spec.prefix}_HOST is set ` +
        `but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing ` +
        `(see docs/testing.md)`,
    );
  }

  const port = parsePort(env, `${spec.prefix}_PORT`, spec.defaultPort);
  const tls = parseTlsMode(env, `${spec.prefix}_TLS`);

  return {
    target: {
      driver,
      host,
      port,
      user: user as string,
      password: password as string,
      database: database as string,
      tls,
    },
  };
}

function trimmed(env: Record<string, string | undefined>, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

function parsePort(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = trimmed(env, key);
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`[db-connector] ${key} must be an integer between 1 and 65535, got "${raw}"`);
  }
  return port;
}

function parseTlsMode(
  env: Record<string, string | undefined>,
  key: string,
): HarnessTlsMode {
  const raw = trimmed(env, key);
  if (raw === undefined) return 'disable';
  if (!TLS_MODES.includes(raw)) {
    throw new Error(
      `[db-connector] ${key} must be one of ${TLS_MODES.join(', ')}, got "${raw}"`,
    );
  }
  return raw as HarnessTlsMode;
}
