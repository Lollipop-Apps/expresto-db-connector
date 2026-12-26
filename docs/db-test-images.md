---
title: DB test images
description: Official images and standard-port expectations for the test instances behind the integration suites. Read when provisioning test targets; not needed for day-to-day coding (tests skip without targets).
group: Testing
order: 30
full: false
---
# DB test images

Integration tests run against real database instances on a dedicated
internal test host. Host provisioning, access and operations are out of
scope for this repository on purpose - the harness only expects the three
databases reachable on their standard ports with connection details
injected via environment variables (never committed). Dev machines stay
container-free (house rule). All three images are official/multi-arch
(linux/amd64 + linux/arm64).

Selection 2026-12-25 (UTC), verified against vendor/registry docs:

## PostgreSQL

- Image: `docker.io/library/postgres` (Docker Official Image)
- Pin: `postgres:18` (current stable minor line 18.x) for the main matrix;
  add `postgres:19` (released 2026-11-19) as the forward-look target.
  PG 17+ is required anyway for direct SSL negotiation tests.
- Bootstrap env: `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_USER`
- Port: 5432; readiness: `pg_isready`
- TLS (P8 gate): mount server cert/key, start with
  `-c ssl=on -c ssl_ca_file=...`; wrong-CA and wrong-host fixtures are
  built from a small local test CA.

## MariaDB

- Image: `docker.io/library/mariadb` (Docker Official Image)
- Pin: `mariadb:lts` (11.8 LTS line; server-side zero-configuration TLS
  needs >= 11.4, which the connector relies on)
- Bootstrap env: `MARIADB_ROOT_PASSWORD`, `MARIADB_DATABASE`,
  `MARIADB_USER`, `MARIADB_PASSWORD`
- Port: 3306; readiness: `mariadb-admin ping`
- TLS (P8 gate): `--require-secure-transport` plus cert/key mounts;
  `GRANT ... REQUIRE SSL/X509` for the mandatory-encryption user.

## Oracle Database Free

- Image: `container-registry.oracle.com/database/free` (Oracle Container
  Registry, anonymous pull, no SSO login for the Free edition)
- Pin: `:latest-lite` for CI (about half the size, ~4-5 GB vs ~9 GB);
  `:latest` if a component is missing in lite. Current content: Oracle
  Database 26ai Free (successor of 23ai Free).
- Bootstrap env: `ORACLE_PWD` (sets SYS/SYSTEM/PDBADMIN)
- Topology: CDB `FREE`, application PDB `FREEPDB1`, port 1521;
  connect string `host:1521/FREEPDB1` (service name). First boot runs a
  real database creation (several minutes); readiness marker in container
  logs: `DATABASE IS READY TO USE!`
- TLS (P8 gate): TCPS needs a wallet and listener setup the stock image
  does not ship; plan a derived test image or init scripts for TCPS, or
  run the Oracle TLS leg against thick mode + local wallet. Flag it in
  P8 planning as the most expensive of the three TLS fixtures.

## Live test instances (since 2026-12-25)

- One container per database, published on the standard ports above;
  application user `dbconn`, database/schema `dbconn_test` / `FREEPDB1`
  (Oracle smoke used SYSTEM). Credentials live in a 0600 env file
  outside the repository on the test host and in the operator's secret
  store on the dev machine - never in this repo, never in CI logs.
- Rootless-podman hosts have no active restart daemon: after a host
  reboot the containers must be started once manually (or covered by a
  systemd user service).
- First full DDL/DML corpus run (raw drivers): 12/12 green per driver,
  twice each. Pitfalls found are recorded in docs/test-data-model.md.

## Runtime notes (generic, host-agnostic)

- On rootless podman hosts `docker` is the docker-compatible wrapper:
  short image names fail there (no unqualified-search registries
  configured) - always use fully qualified names
  (`docker.io/library/...`).
- Pin-by-digest after the first successful pull so CI is reproducible.
- Oracle Free is resource-hungry (SGA up to 2 GB); schedule it as the only
  heavy workload while its test leg runs.
