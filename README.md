---
title: README
description: Project entry point - what the connector is, driver list, current status (P1 core + Oracle + MariaDB adapters), docs map. Read first.
group: Getting Started
order: 10
full: true
---
# expresto-db-connector

Node.js does not offer a standardized way to connect to relational databases like JDBC does. A driver for each vendor, but a standardized interface.
This project is an attempt to offer such a standardized way, so projects can switch to a different database if the have the need to do so. The main reason for this project is how querying the tables is handled. Some drivers offer named binding variables, others have positional variables and others offer both.

1. Connection pooling
2. Transaction Handling
3. Named Binding Variables
4. Standardized metadata
5. Non-Blocking
6. Batching
7. Vendor-specific driver options
8. Tracing
9. OpenTelemetry Integration
10. Query statistics
11. SQL dialect pass-through with documented per-driver differences (replaces "ANSI SQL Support", no compatibility promise)
12. Function/Procedure/Package-Calling
13. SSL/TLS Connection
14. expresto Referenz-Plugin (docs/expresto-plugin.md)

Since every vendor offers its own driver implementation, this will serve as a unified wrapper that uses each vendor driver underneath.

1. Oracle ([https://github.com/oracle/node-oracledb](https://github.com/oracle/node-oracledb))
2. PostgreSQL ([https://node-postgres.com](https://node-postgres.com))
3. MariaDB ([https://www.npmjs.com/package/mariadb](https://www.npmjs.com/package/mariadb))

## Development & testing

The implementation plan lives in [roadmap.md](roadmap.md). The package
currently ships the P1 core (the vendor-neutral execute contract with
the full named-bind rules, strictness checks before every roundtrip,
the unified error family, the capability model and event hooks -
[docs/contract.md](docs/contract.md),
[docs/capabilities.md](docs/capabilities.md),
[docs/events-and-vendor-options.md](docs/events-and-vendor-options.md))
plus the P2 **Oracle adapter** as the reference implementation of the
contract: node-oracledb thin by default, thick as a validated option,
vendor pool, transaction primitives and error/metadata mapping
([docs/adapters-oracle.md](docs/adapters-oracle.md)), and the P3
**MariaDB adapter**: native named placeholders over the mandatory
`execute()`/prepared routing, vendor pool, native batch and
error/metadata mapping ([docs/adapters-mariadb.md](docs/adapters-mariadb.md)).
The PostgreSQL adapter follows in P4. No database is required for any
test.

`npm test` is green without any database: unit tests always run, and the
per-driver integration suites (oracle, pg, mariadb) skip cleanly until a
target is configured via `DBCONN_*` environment variables. See
[docs/testing.md](docs/testing.md) for the full configuration reference
and [docs/db-test-images.md](docs/db-test-images.md) for the test
instances on the internal test host.

## AI-agent-ready documentation

This repository is prepared for consumption by coding agents:

- [llms.txt](llms.txt) - curated index of every doc page (llmstxt.org
  convention), each entry stating what the page is and when an agent must
  read it.
- [llms-full.txt](llms-full.txt) - all app-relevant pages concatenated for
  a single context load.
- [AGENTS.md](AGENTS.md) - rules for agents working **on** this repo
  (commands, gates, contract duty, git hygiene).

Both generated files are derived artifacts: edit the docs and run
`npm run docs:llms`; a freshness and link gate in
`tests/unit/agent-docs.test.ts` keeps them honest.
