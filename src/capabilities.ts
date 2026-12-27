/**
 * Capability discovery (roadmap.md section 1: "a capability discovery
 * object per driver must be specified before the first adapter"; P1).
 * The matrix below is the contract for v1; the per-driver values follow
 * the driver analysis in roadmap section 2 and the emulation decisions
 * in 2.1-2.3. It is pinned by a unit test, and P12 publishes the same
 * data as documentation (docs/capabilities.md).
 */
import type { Capabilities } from './types.js';

/** Drivers in v1 scope (roadmap header). */
export type DriverName = 'oracle' | 'pg' | 'mariadb';

const DRIVER_NAMES: readonly string[] = ['oracle', 'pg', 'mariadb'];

/**
 * The v1 capability matrix. Reading of the flags: what THIS connector
 * promises on top of the driver, per roadmap 2.1-2.3:
 * - outBinds is true for all three (the connector normalizes every
 *   vendor path into result.outBinds); outBindsEmulated marks pg and
 *   MariaDB, where the semantics are declared-type emulation, not the
 *   vendor-native OUT parameter.
 * - packages is the Oracle-only PL/SQL concept; pg and MariaDB map
 *   packages as schema-qualified call text only.
 * - packageIntrospection is vendor-native on Oracle, but the matrix
 *   describes the CONNECTOR API and that surface is explicitly v2
 *   (roadmap P9), so oracle reports false in v1.
 * - perRowBatchErrors is Oracle-only; MariaDB `batch()` and the pg loop
 *   abort at the first failing row (batchAbortOnFirstError).
 * - connectionTagging needs Oracle thick mode; all v1 defaults (thin)
 *   report false.
 * - namedBinds marks whether the driver understands `:name` itself;
 *   on pg the connector lexer translates.
 * - savepoints (P5): all three v1 drivers run named savepoints inside an
 *   open transaction. Oracle has no RELEASE SAVEPOINT statement (ORA-00900
 *   is the server's own answer); the connector maps release to the
 *   documented no-op there (docs/transactions.md).
 * - isolationLevels (P5) pins what withTransaction may set per driver,
 *   live-verified against the test instances: pg speaks all four levels
 *   (READ UNCOMMITTED is accepted but executed as READ COMMITTED - pg has
 *   no dirty reads); MariaDB defaults to REPEATABLE-READ and does all four;
 *   Oracle only knows READ COMMITTED (its default) and SERIALIZABLE -
 *   READ UNCOMMITTED and REPEATABLE READ are refused as
 *   `unsupported-isolation` before the roundtrip (server-side ORA-02179).
 */
export const CAPABILITY_MATRIX: Readonly<Record<DriverName, Capabilities>> = {
  oracle: {
    outBinds: true,
    outBindsEmulated: false,
    packages: true,
    packageIntrospection: false,
    perRowBatchErrors: true,
    batchAbortOnFirstError: false,
    batchMechanism: 'native-batch',
    connectionTagging: false,
    namedBinds: true,
    savepoints: true,
    isolationLevels: ['read-committed', 'serializable'],
  },
  mariadb: {
    outBinds: true,
    outBindsEmulated: true,
    packages: false,
    packageIntrospection: false,
    perRowBatchErrors: false,
    batchAbortOnFirstError: true,
    batchMechanism: 'native-batch',
    connectionTagging: false,
    namedBinds: true,
    savepoints: true,
    isolationLevels: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'],
  },
  pg: {
    outBinds: true,
    outBindsEmulated: true,
    packages: false,
    packageIntrospection: false,
    perRowBatchErrors: false,
    batchAbortOnFirstError: true,
    batchMechanism: 'multi-row-values',
    connectionTagging: false,
    namedBinds: false,
    savepoints: true,
    isolationLevels: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'],
  },
};

/** Frozen lookup by driver id; unknown ids are a programming error. */
export function getCapabilities(driver: string): Capabilities {
  if (!DRIVER_NAMES.includes(driver)) {
    throw new TypeError(
      `[db-connector] unknown driver "${driver}"; known: ${DRIVER_NAMES.join(', ')} ` +
        `(a fourth vendor must extend the capability matrix first, roadmap section 1)`,
    );
  }
  return CAPABILITY_MATRIX[driver as DriverName];
}
