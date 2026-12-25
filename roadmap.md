# Roadmap: expresto-db-connector

Standardized relational database connector for Node.js, modeled after JDBC:
one driver per vendor underneath, one stable interface on top. Drivers in
scope: Oracle (`oracledb`), PostgreSQL (`pg`), MariaDB (`mariadb`).

Status: draft 2026-12-25 (UTC). Driver facts below are verified against the
official driver documentation (links inline). Advisory input from the
Francesco decision-review (board card t_10e07a47) is tracked separately and
will be folded into this document.

## 1. Feasibility summary

All 13 feature points are implementable as a unified API. They fall into
three classes:

- **Driver-native** (pass-through with normalized naming): pooling,
  non-blocking, vendor options, TLS, Oracle-side tracing hooks, OTel for
  Oracle/pg.
- **Wrapper-implemented** (driver does not offer it, the connector must):
  transaction ergonomics on pg, batching strategies on pg, per-statement
  query statistics on all three vendors, OTel instrumentation for MariaDB,
  catalog metadata (tables/columns/procedures) via standard SQL.
- **Contract-level** (cannot be promised identically, only as capability
  flags or a documented common subset): full ANSI SQL, Oracle-style OUT
  binds and PL/SQL packages on non-Oracle vendors.

Consequence: the connector interface needs a **capability discovery** object
per driver (e.g. `outBinds`, `packages`, `perRowBatchErrors`,
`connectionTagging`) so applications can branch on real vendor support
instead of guessing.

## 2. Driver matrix (13 README points)

Legend: `native` = driver API covers it, adapter maps 1:1. `workaround` =
achievable, connector must add logic. `gap` = driver offers nothing usable,
connector must build it from scratch.

| # | Feature | Oracle (node-oracledb) | MariaDB (mariadb) | PostgreSQL (pg) |
|---|---------|------------------------|-------------------|-----------------|
| 1 | Connection pooling | native: `createPool` (poolMin/Max/Increment, queueTimeout, poolTimeout, reconfigure, statistics). Thin mode: homogeneous pools only; connection tagging thick-only | native: `createPool` (connectionLimit, acquireTimeout, idleTimeout, leakDetectionTimeout, pool events) | native: `pg.Pool` (max/min, idleTimeoutMillis, connectionTimeoutMillis, maxUses, events) |
| 2 | Transaction handling | native: `autoCommit`, `commit()/rollback()`, savepoints via SQL, XA/TPC | native primitives: `beginTransaction()/commit()/rollback()`, auto-rollback on release; `withTransaction` wrapper must be built | workaround: raw `BEGIN/COMMIT/ROLLBACK` SQL, strict same-client rule, aborted-state check via `getTransactionStatus()`, wrapper transaction object required |
| 3 | Named binding variables | **native, reference API** (see section 3) | native: `namedPlaceholders: true`, same `:name` syntax, real lexer; must route through `execute()` for true prepared statements | gap: positional `$1..$n` only; connector needs a lexer-based `:name` -> `$n` translator (see section 3) |
| 4 | Standardized metadata | native: `result.metaData`/`resultset.metaData` (name, dbTypeName, nullable, precision, scale), `getStatementInfo()` describe-before-bind | native: non-enumerable `meta` per result (name, table, columnType, scale), `prepare()` gives columns + parameterCount | workaround: `result.fields` (name + dataTypeID) only; nullability/widths/relations need `information_schema`/`pg_catalog` queries |
| 5 | Non-blocking | native: all-Promise, thin mode is pure JS; thick runs OCI in libuv thread pool | native: pure JS, event-driven, pipelining on by default, streaming both directions | native: event/promise based; per-client serialization, parallelism via pool; optional `pipeline: true` |
| 6 | Batching | native: `executeMany` with `batchErrors`, per-row `dmlRowCounts`/`bindInfo` | native: `connection.batch()` (COM_STMT_BULK_EXECUTE, `fullResult` option); aborts on first error, no per-row error matrix | workaround: no JDBC-style batch; multi-row VALUES, prepared-statement loop, COPY via `pg-copy-streams`; multi-statement strings illegal with parameters (error 42601) |
| 7 | Vendor-specific driver options | native: connAttrs/poolAttrs/execute options/`initOracleClient` | native: extensive JSON/connection-string options (multipleStatements, sessionVariables, prepareCacheLength, ...) | native: Client/Pool config (statement_timeout, keepAlive, application_name, ...), env vars |
| 8 | Tracing | native: `module/action/clientId/ecid/dbOp` attributes + `TraceHandlerBase` hooks (6.7+), DB-side trace propagation | workaround: only `logger` callbacks (query/error) and pool events; no per-query hooks | workaround: no `query` event on Client (verified against source across versions); hook via wrapper-level spans or the Submittable/Query object |
| 9 | OpenTelemetry integration | native: official `@opentelemetry/instrumentation-oracledb` (spans + metrics, thin+thick) | gap: no mariadb package in opentelemetry-js-contrib; connector must ship its own instrumentation layer following DB semantic conventions | native: official `@opentelemetry/instrumentation-pg` (spans + pool metrics, SemConv stable) |
| 10 | Query statistics | workaround: pool statistics only (`enableStatistics`, `getStatistics()`); no per-statement API; per-statement data via OTel metrics or V$ views | workaround: none in driver (no result duration); only affectedRows/insertId; server-side via slow log/system views | workaround: none in driver (`rowCount`, `command` only); server-side via `EXPLAIN`/`pg_stat_statements` |
| 11 | ANSI SQL support | workaround: dialect pass-through, no abstraction (plus quoting helpers `isSimpleSqlName`/`enquoteName` since 26.1) | workaround: MySQL dialect pass-through; ANSI modes server-side via `sql_mode` (ANSI_QUOTES, PIPES_AS_CONCAT) `sessionVariables` | workaround: standards-close but not conform (READ UNCOMMITTED -> READ COMMITTED, SSI 40001 errors, `::`-casts, dollar quoting) |
| 12 | Function/Procedure/Package calling | native: procedures/functions/packages/anonymous blocks via `execute`, IN/OUT/INOUT, REF CURSOR, implicit results, `callTimeout` | workaround: `CALL` + session variables for OUT params (`CALL p(?, @o)` + `SELECT @o`); functions via SELECT; no packages (schemas only) | workaround: functions via `SELECT f(...)`, procedures via `CALL` (PG 11+), OUT params arrive as result row, named args `name => value`; no packages (schemas/extensions) |
| 13 | SSL/TLS connection | native: TCPS protocol in connect string, wallets (`walletLocation/Password`, mTLS, mandatory for ATP), DN matching (`ssl_server_cert_dn`), ezTLS (encrypt-only, 26.1) | native: `ssl: true|JSON` with ca/cert/key/pfx/passphrase/rejectUnauthorized, hostname check against SAN/CN, mTLS (`REQUIRE X509`), zero-config TLS with MariaDB >= 11.4 | native: `ssl` object passed to Node TLSSocket (ca/cert/key/rejectUnauthorized), mTLS; gotcha: `sslmode/sslcert/...` in the connection string silently replaces the `ssl` object; PG 17 direct negotiation (`sslnegotiation: 'direct'`), SCRAM channel binding (`enableChannelBinding`) |

### Where "not natively possible" touches the unified API

1. **OUT binds / INOUT**: Oracle native; pg returns OUT params as a result
   row of `CALL`; MariaDB requires session-variable round-trips. The unified
   API can offer OUT params on all three, but pg/MariaDB semantics are
   emulated (different typing, no REF CURSOR). Capability flag + documented
   emulation.
2. **Packages**: Oracle-only concept. Mapped as namespace convention
   (`schema.package` -> schema-qualified name) on pg/MariaDB; package state
   does not exist there. Capability flag `packages: false`.
3. **Per-row batch errors** (`batchErrors` like `executeMany`): only Oracle.
   MariaDB aborts on first error, pg has no native batch at all. Unified
   API returns per-row results only where the vendor can produce them;
   otherwise documented abort-on-first-error.
4. **ANSI SQL**: no driver translates. The connector promises a documented
   common SQL subset plus an explicit dialect layer for the known divergent
   constructs (paging, identifier quoting, isolation levels), never "ANSI
   everywhere".
5. **REF CURSOR / PL/SQL special types, heterogeneous pools, connection
   tagging**: Oracle-specific or thick-mode-only. Vendor layer, flagged.

## 3. Point 3: named binding, contract modeled on Oracle

Decision (fixed by Thomas): the Oracle named-bind API is the blueprint. The
unified call mirrors `connection.execute(sql, bindParams, options)`:

```js
// short form (IN binds, type derived from the JS value)
await conn.execute(
  `INSERT INTO countries VALUES (:country_id, :country_name)`,
  { country_id: 90, country_name: 'Tonga' }
);

// full form (types, direction, OUT)
const res = await conn.execute(
  `BEGIN testproc(:i, :io, :o); END;`,
  {
    i:  'Chris',
    io: { val: 'Jones', dir: 'inOut' },
    o:  { dir: 'out', type: 'number' }
  }
);
// res.outBinds -> { io: 'ChrisJones', o: 101 }
```

Contract rules taken from node-oracledb:

- Placeholders are `:name` in the statement text; the same name repeated
  still appears exactly once in the bind object.
- Bind object values are either plain values (short form) or objects with
  `dir` (`in` default | `out` | `inOut`; `inOut` for stored programs only),
  `val`, `type`, `maxSize` (OUT sizing), `maxArraySize` (array binds).
- OUT values are returned in `result.outBinds` (object for named binds).
- Named and positional binding must not be mixed in one statement
  (Oracle: NJS-055).
- Array binding: batch call takes an array of bind objects whose keys match
  the placeholders (bind by name).
- `type` is derived from the JS value for IN short forms
  (String/Number/Date/BigInt/Buffer); for OUT binds a full form is required
  or the connector must apply and document an explicit default (Oracle
  defaults OUT to STRING/200 bytes silently - the connector should surface
  this as a warning).

Adapter mapping:

- **Oracle**: native, pass-through. Map thin-mode local errors (NJS-097
  unknown placeholder name, NJS-098 placeholder/value count mismatch) and
  thick-mode OCI errors (ORA-01036, ORA-01008) to one connector error
  family. Known trap: DML `RETURNING` with a reused placeholder behaves
  differently thin (NJS-149) vs thick (silently wrong value) - document.
- **MariaDB**: set `namedPlaceholders: true` on every connection and route
  all bound statements through `execute()`/`prepare()` (server-side
  prepared), never `query()` (client-side substitution). The connector
  pre-validates bind keys so errors are early and clean instead of driver
  internal (HY000 "Placeholder ... is not defined"). OUT params are not
  expressible -> capability flag.
- **PostgreSQL**: translate `:name` -> `$n` before sending. This is the
  single highest-risk component and must be a real lexer over PostgreSQL
  lexical rules, not a regex: skip single-quoted strings (incl. `''` and
  `E''` escapes, and time/interval literals like `'12:30:00'`),
  dollar-quoted blocks, double-quoted identifiers, `--`/nested `/* */`
  comments; never touch `::` casts, `:=`, or array slices `a[1:2]`.
  Repeated names map to the same `$k`; the `values` array is built in first
  appearance order; mixing `:name` with existing `$n` is rejected;
  translation results are cached and reused as named prepared statements.
  Preferred: drive the lexer from the actual PG grammar (e.g. a libpg-query
  based parser) and keep a golden-file corpus of adversarial statements as
  a permanent regression gate.

Unified error normalization for all three: `unknown-placeholder`,
`missing-placeholder`, `extra-bind-value`, `mixed-bind-modes` - one error
code each, driver codes preserved in `cause`.

## 4. Architecture

```
app code
  -> connector API (execute, batch, transaction, metadata, TLS, call)
      -> bind engine (:name contract, error normalization, per-vendor translation)
      -> vendor adapters (oracledb | mariadb | pg)
      -> observability layer (wrapper-side timers + counters, OTel adapters)
      -> dialect layer (common subset rules, quoting helpers, isolation mapping)
```

Principles:

- The wrapper never rewrites SQL except the bind translation (pg) and
  explicit dialect opt-ins.
- Query statistics are measured in the wrapper (`performance.now()` around
  every call, normalized query template as key); no driver dependency,
  works identically on all three.
- OTel: enable and configure the official instrumentations for oracledb
  and pg; ship a mariadb instrumentation following the same DB semantic
  conventions (`db.system.name`, `db.query.text`, `db.namespace`). Wrapper
  spans live on connector level only, so auto-instrumentation stays child
  spans - no double spans. Bind values are never exported without an
  explicit opt-in flag (data protection).
- TLS unified as `tls: { mode: 'disable'|'encrypt'|'verify-ca'|'verify-full',
  ca, clientCert, clientKey, passphrase, serverNameHint }` mapped to
  TCPS+wallet params (Oracle), `ssl` JSON (MariaDB), `ssl` TLSSocket object
  (pg). `rejectUnauthorized: false` only with a loud warning; pg's
  connection-string-overwrites-ssl gotcha handled centrally.

## 5. Implementation phases

Each package: own branch, code + tests + docs together, green gates before
merge (house rules; no build artifacts or node_modules in the repo).

- **P0 - Scaffolding**: TypeScript, npm package `expresto-db-connector`,
  CI (lint, build, unit tests), test harness design. No Docker (house
  rule): integration tests run against locally installed/managed DB
  instances, driver suites skip cleanly when their target is not
  configured.
- **P1 - Core contract + Oracle adapter**: connection/pool API, `execute`
  with the full named-bind contract, metadata normalization, thin/thick
  mode option, error family. Oracle first because it defines the
  blueprint.
- **P2 - MariaDB adapter**: named binds via `namedPlaceholders`+`execute`,
  metadata `meta` mapping, pool options, TLS.
- **P3 - PostgreSQL adapter + bind engine**: the `:name` -> `$n` lexer with
  the adversarial golden corpus, prepared-statement cache, pool/tx client
  rules.
- **P4 - Unified transactions**: `withTransaction()`, savepoints (SQL
  templates), isolation-level mapping incl. pg SERIALIZABLE 40001 retry
  hook, aborted-transaction handling, guaranteed release in `finally`.
- **P5 - Batching**: unified `executeBatch(sql, bindSets, {errors})`;
  Oracle -> `executeMany` (per-row errors possible), MariaDB ->
  `batch()`/`fullResult`, pg -> generated multi-row VALUES with chunking +
  prepared loop fallback + COPY as vendor opt-in; abort-on-first-error
  documented where per-row results are impossible.
- **P6 - Metadata & catalog**: normalized column metadata everywhere;
  catalog API (tables/columns/FK/procedures) via `information_schema`
  (pg, MariaDB) and `ALL_*` views (Oracle).
- **P7 - Observability**: wrapper-side query statistics API (count,
  duration histogram, rowCount, errors per normalized template), tracing
  hooks (Oracle attributes/TraceHandler, wrapper spans for all), OTel
  enablement for oracledb/pg, own mariadb instrumentation.
- **P8 - TLS unification**: the `tls` config object, per-vendor mapping,
  mTLS, `verify-full` hostname/DN checks, pg connection-string guard,
  Oracle ezTLS behind vendorOptions.
- **P9 - Stored programs**: `callFunction`/`callProcedure` with
  IN/OUT/INOUT across vendors (Oracle native, pg result-row OUT, MariaDB
  session-variable emulation), REF CURSOR as Oracle capability, package
  namespacing convention.
- **P10 - SQL dialect contract**: documented common subset, quoting helpers
  (`isSimpleSqlName`/`enquoteName` equivalents for all vendors), paging and
  isolation differences, MariaDB `sql_mode` presets via sessionVariables.
- **P11 - Docs, examples, 1.0.0 gate**: quickstart per vendor, capability
  matrix published from code, full driver-matrix test run, release.

## 6. Top risks

1. **pg bind translation correctness** - a wrong lexer silently corrupts
   SQL (colons in literals, `::` casts, array slices). Mitigation: grammar
   based lexer + adversarial golden corpus as a permanent CI gate, plus
   prepared statements so translated text is stable and cacheable.
2. **Oracle thin vs thick divergence** (error codes NJS vs ORA, DML
   RETURNING trap, NLS handling, pool homogeneity, tagging). Mitigation:
   mode documented per feature, error normalization family, capability
   flags.
3. **MariaDB OTel gap** - no official instrumentation exists. Mitigation:
   own instrumentation package built on the shared sql-common contrib base
   so it behaves like the official ones.
4. **Emulated OUT params on pg/MariaDB** invite false expectations.
   Mitigation: capability flags, docs, no silent data-type drift
   (explicit type conversion in the emulation paths).
5. **Double spans** once official OTel instrumentations and wrapper spans
   are both active. Mitigation: wrapper spans only at connector level,
   integration tests asserting parent/child structure.
6. **Security by configuration**: client-side substitution (MariaDB
   `query()`), `multipleStatements`, `rejectUnauthorized: false`, bind
   values in telemetry - all opt-in with warnings, off by default.
