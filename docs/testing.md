---
title: Testing the connector
description: Unit plus per-driver integration suites, DBCONN_* environment configuration, clean-skip behavior. Read before running or extending tests.
group: Testing
order: 10
full: true
---
# Testing the connector

Two layers, one command:

- **Unit tests** (`tests/unit`): pure Node, no database, always run.
- **Integration suites** (`tests/integration`): one per driver
  (oracle, pg, mariadb). They collect always but **skip cleanly** when
  their target is not configured, printing the reason. `npm test` is
  green on any machine with zero database connections (CI included).

```sh
npm ci
npm run lint
npm run build
npm test
```

Integration test instances run on the internal test host (image selection
and runtime facts: [db-test-images.md](db-test-images.md)). Dev machines
stay container-free (house rule); nothing here starts a container.

## Configuring a driver target

Each driver suite reads its target from `DBCONN_<DRIVER>_*` environment
variables. A suite runs only when its target is **fully** configured.

### PostgreSQL (`DBCONN_PG_*`)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DBCONN_PG_HOST` | to enable the suite | unset | Server host |
| `DBCONN_PG_PORT` | no | `5432` | Server port |
| `DBCONN_PG_USER` | yes (once host is set) | unset | Test user |
| `DBCONN_PG_PASSWORD` | yes (once host is set) | unset | Password (may be empty) |
| `DBCONN_PG_DBNAME` | yes (once host is set) | unset | Database name |
| `DBCONN_PG_TLS` | no | `disable` | TLS mode (see below) |

### MariaDB (`DBCONN_MARIADB_*`)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DBCONN_MARIADB_HOST` | to enable the suite | unset | Server host |
| `DBCONN_MARIADB_PORT` | no | `3306` | Server port |
| `DBCONN_MARIADB_USER` | yes (once host is set) | unset | Test user |
| `DBCONN_MARIADB_PASSWORD` | yes (once host is set) | unset | Password (may be empty) |
| `DBCONN_MARIADB_DATABASE` | yes (once host is set) | unset | Database name |
| `DBCONN_MARIADB_TLS` | no | `disable` | TLS mode (see below) |

### Oracle (`DBCONN_ORACLE_*`)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DBCONN_ORACLE_HOST` | to enable the suite | unset | Server host |
| `DBCONN_ORACLE_PORT` | no | `1521` | Listener port |
| `DBCONN_ORACLE_USER` | yes (once host is set) | unset | Test user |
| `DBCONN_ORACLE_PASSWORD` | yes (once host is set) | unset | Password (may be empty) |
| `DBCONN_ORACLE_SERVICE` | yes (once host is set) | unset | Service name (e.g. `FREEPDB1`) |
| `DBCONN_ORACLE_TLS` | no | `disable` | TLS mode (see below) |

The Oracle suite (roadmap P2) runs the full contract in **thin mode**:
named/positional binds, OUT/INOUT via `outBinds`, `executeMany` array
DML including the `batchErrors` path, live error mapping with
preserved vendor codes, pool/transaction visibility and metadata
normalization (adapter behavior: [adapters-oracle.md](adapters-oracle.md)).
The user needs `CREATE TABLE`/`CREATE PROCEDURE` privileges in its own
schema; the suite owns and recycles only its `dbconn_p2_*` objects and
is repeatable back-to-back on the same instance. Thick mode is
validated at adapter creation but never exercised live here (the test
hosts carry no Oracle Client libraries, by acceptance). Oracle instances
are heavy (SGA up to 2 GB): never run heavy work parallel to this suite
(see [db-test-images.md](db-test-images.md)).

### TLS modes

Same libpq vocabulary as the connector's unified `TlsConfig` (roadmap
section 4): `disable`, `require`, `verify-ca`, `verify-full`. Anything
else is a configuration error. Certificates/fixtures arrive with the P8
security gate; until then the flag only reaches the harness target
object, not a live connection.

## Skip and error semantics

- **No target** (`*_HOST` unset or blank): the suite skips and prints
  e.g. `[db-connector] pg: integration suite skipped (DBCONN_PG_HOST is
  not set; ...)`. Test run stays green.
- **Half-configured** (host set, but user/password/database missing):
  hard error, not a skip. Someone meant to run these tests; silently
  skipping would lie about coverage.
- **Invalid values** (port outside 1-65535, unknown TLS mode): hard
  error naming the offending variable.

## Shop corpus lanes (roadmap T1)

The v1 release gate lives in `tests/integration/shop-corpus.ts`: the
ten DDL/DML steps of the `shop` model
([test-data-model.md](test-data-model.md)) with identical assertions
per driver, executed through the connector contract only (`:name`
binds, the unified `Connection.executeMany` since P6, the unified error
family; vendor SQL only inside the dialect resource
[shop-dialects.json](../tests/integration/shop-dialects.json), whose
shape a unit test guards). The lanes
`shop.oracle.test.ts`, `shop.pg.test.ts` and `shop.mariadb.test.ts`
resolve their targets with the same skip semantics as above; the pg
lane skips with a printed reason until the P4 adapter lands. The Oracle
and MariaDB lanes are the mandatory ones: each must be green twice
back-to-back on the same instance (repeat property). The corpus owns
only the four model tables and recycles them in `beforeAll`/`afterAll`,
so runs are repeatable and collide with nothing else in the schema.

## Running against the test host

Instances are managed per [db-test-images.md](db-test-images.md)
(always fully qualified image names there, podman wrapper caveat).
Example for a locally reachable PostgreSQL test instance:

```sh
export DBCONN_PG_HOST=internal test host.lan
export DBCONN_PG_PORT=5432
export DBCONN_PG_USER=connector_test
export DBCONN_PG_PASSWORD=<from keychain, never committed>
export DBCONN_PG_DBNAME=connector_test
npm test
```

The same pattern applies per driver with the `DBCONN_MARIADB_*` and
`DBCONN_ORACLE_*` prefixes. Suites for drivers you did not configure
keep skipping, so partial target sets are fine during P2-P4 bring-up.

## Roadmap context

P0 shipped the harness skeleton, P1 the vendor-neutral core, P2 the
Oracle adapter and P3 the MariaDB adapter, each with its live contract
suite (roadmap section 6). The remaining placeholder assertions in
`tests/integration` are replaced as the other adapters land: P4
(PostgreSQL). The TLS acceptance fixtures (valid CA passes, wrong CA
fails, wrong hostname fails) arrive with P8.
