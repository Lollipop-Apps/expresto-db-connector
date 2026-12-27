---
title: Roadmap
description: Phased implementation plan (P0-P12 plus RP plugin phase) with per-phase acceptance criteria. Read before planning connector work or judging what is intentionally missing.
group: Repository
order: 10
full: false
---
# Roadmap: expresto-db-connector

Standardized relational database connector for Node.js, modeled after JDBC:
one driver per vendor underneath, one stable interface on top. Drivers in
scope: Oracle (`oracledb`), PostgreSQL (`pg`), MariaDB (`mariadb`).

Status 2026-12-25 (UTC): driver analysis verified against official driver
documentation; advisory review by Francesco (board card t_10e07a47)
integrated. Where Francesco's open assumptions met the driver analysis,
the resolution is stated explicitly (section 5).

## 1. Feasibility summary

Twelve of the thirteen README points are implementable as a unified API.
They fall into three classes:

- **Driver-native** (pass-through with normalized naming): pooling,
  non-blocking, vendor options, TLS, Oracle-side tracing hooks, OTel for
  Oracle/pg.
- **Wrapper-implemented** (driver does not offer it, the connector must):
  transaction ergonomics on pg, batching emulation on pg, per-execution
  metrics on all three vendors, catalog metadata (if ever built).
- **Contract-level** (cannot be promised identically, only as capability
  flags or documented emulation): OUT binds on pg/MariaDB, packages on
  non-Oracle vendors, per-row batch errors, TLS semantics.

**Point 11 (ANSI SQL Support) cannot be delivered as promised.** No vendor
driver runs in an ANSI conformance mode; no connector can erase dialect
differences in types, pagination, DDL, RETURNING or string semantics.
Decision (Thomas, 2026-12-25): the point is replaced as proposed by the
advisory - SQL passes through unchanged, dialect differences are
documented per driver; README point 11 updated accordingly.

Consequence for the interface: a **capability discovery** object per driver
(`outBinds`, `packages`, `perRowBatchErrors`, `batchMechanism`,
`connectionTagging`, ...) must be specified **before the first adapter**
is written, so a fourth vendor stays cheap and applications branch on real
support instead of guessing.

## 2. Driver matrix (13 README points)

Legend: `native` = driver API covers it, adapter maps 1:1. `workaround` =
achievable, connector must add logic. `gap` = driver offers nothing usable,
connector must build it from scratch.

| # | Feature | Oracle (node-oracledb) | MariaDB (mariadb) | PostgreSQL (pg) |
|---|---------|------------------------|-------------------|-----------------|
| 1 | Connection pooling | native: `createPool` (poolMin/Max/Increment, queueTimeout, poolTimeout, reconfigure, statistics). Thin mode: homogeneous pools only; connection tagging thick-only | native: `createPool` (connectionLimit, acquireTimeout, idleTimeout, leakDetectionTimeout, pool events) | native: `pg.Pool` (max/min, idleTimeoutMillis, connectionTimeoutMillis, maxUses, events) |
| 2 | Transaction handling | native: `autoCommit`, `commit()/rollback()`, savepoints via SQL, XA/TPC | native primitives: `beginTransaction()/commit()/rollback()`, auto-rollback on release; `withTransaction` wrapper must be built | workaround: raw `BEGIN/COMMIT/ROLLBACK` SQL, strict same-client rule, aborted-state check via `getTransactionStatus()`, wrapper transaction object required |
| 3 | Named binding variables | **native, reference API** (see section 3) | native: `namedPlaceholders: true`, same `:name` syntax, real lexer, applies to `query()` AND `execute()`/`prepare()` (verified); must route through `execute()` for true prepared statements | gap: positional `$1..$n` only; connector needs a lexer-based `:name` -> `$n` translator (see section 3) |
| 4 | Standardized metadata | native: `result.metaData`/`resultset.metaData` (name, dbTypeName, nullable, precision, scale), `getStatementInfo()` describe-before-bind | native: non-enumerable `meta` per result (name, table, columnType, scale), `prepare()` gives columns + parameterCount | workaround: `result.fields` (name + dataTypeID) only; nullability/widths/relations need `information_schema`/`pg_catalog` queries |
| 5 | Non-blocking | native: all-Promise, thin mode is pure JS; thick runs OCI in libuv thread pool | native: pure JS, event-driven, pipelining on by default, streaming both directions | native: event/promise based; per-client serialization, parallelism via pool; optional `pipeline: true` |
| 6 | Batching | native: `executeMany` with `batchErrors`, per-row `dmlRowCounts`/`bindInfo` | native: `connection.batch()` (COM_STMT_BULK_EXECUTE, `fullResult` option); aborts on first error, no per-row error matrix | workaround: no JDBC-style batch; multi-row VALUES (chunked under the 65535-parameter protocol limit: the Bind message parameter count is int16 in the PostgreSQL FE/BE protocol), prepared-statement loop, COPY via `pg-copy-streams`; multi-statement strings illegal with parameters (error 42601) |
| 7 | Vendor-specific driver options | native: connAttrs/poolAttrs/execute options/`initOracleClient` | native: extensive JSON/connection-string options (multipleStatements, sessionVariables, prepareCacheLength, ...) | native: Client/Pool config (statement_timeout, keepAlive, application_name, ...), env vars |
| 8 | Tracing | native: `module/action/clientId/ecid/dbOp` attributes + `TraceHandlerBase` hooks (6.7+), DB-side trace propagation | workaround: only `logger` callbacks (query/error) and pool events; no per-query hooks | workaround: no `query` event on Client (verified against source across versions); hook via wrapper-level spans or the Submittable/Query object |
| 9 | OpenTelemetry integration | native: official `@opentelemetry/instrumentation-oracledb` (spans + metrics, thin+thick) | gap: no mariadb package in opentelemetry-js-contrib; a mariadb instrumentation would have to be built following DB semantic conventions | native: official `@opentelemetry/instrumentation-pg` (spans + pool metrics, SemConv stable) |
| 10 | Query statistics | workaround: pool statistics only (`enableStatistics`, `getStatistics()`); no per-statement API; per-statement data via OTel metrics or V$ views | workaround: none in driver (no result duration); only affectedRows/insertId; server-side via slow log/system views | workaround: none in driver (`rowCount`, `command` only); server-side via `EXPLAIN`/`pg_stat_statements` |
| 11 | ANSI SQL support | workaround: dialect pass-through, no abstraction (plus quoting helpers `isSimpleSqlName`/`enquoteName` since 26.1) | workaround: MySQL dialect pass-through; ANSI modes server-side via `sql_mode` (ANSI_QUOTES, PIPES_AS_CONCAT) `sessionVariables` | workaround: standards-close but not conform (READ UNCOMMITTED -> READ COMMITTED, SSI 40001 errors, `::`-casts, dollar quoting) |
| 12 | Function/Procedure/Package calling | native: procedures/functions/packages/anonymous blocks via `execute`, IN/OUT/INOUT, REF CURSOR, implicit results, `callTimeout` | workaround: `CALL` + session variables for OUT params (`CALL p(?, @o)` + `SELECT @o` on the same session); functions via SELECT; no packages (schemas only) | workaround: functions via `SELECT f(...)`, procedures via `CALL` (PG 11+), OUT params arrive as a result row (verified), named args `name => value`; no packages (schemas/extensions) |
| 13 | SSL/TLS connection | native: TCPS protocol in connect string, wallets (`walletLocation/Password`, mTLS, mandatory for ATP), DN matching (`ssl_server_cert_dn`), ezTLS (encrypt-only, 26.1) | native: `ssl: true|JSON` with ca/cert/key/pfx/passphrase/rejectUnauthorized, hostname check against SAN/CN, mTLS (`REQUIRE X509`), zero-config TLS with MariaDB >= 11.4 | native: `ssl` object passed to Node TLSSocket (ca/cert/key/rejectUnauthorized), mTLS; gotcha: `sslmode/sslcert/...` in the connection string silently replaces the `ssl` object; PG 17 direct negotiation (`sslnegotiation: 'direct'`), SCRAM channel binding (`enableChannelBinding`) |

### Where "not natively possible" touches the unified API

1. **OUT binds / INOUT**: Oracle native; pg returns OUT params as a result
   row of `CALL`; MariaDB requires session-variable round-trips. The
   connector normalizes all three into `result.outBinds`, but pg/MariaDB
   semantics are emulated (typing via the declared bind type, no REF
   CURSOR). Capability flag + documented emulation.
2. **Packages**: Oracle-only concept. Mapped as namespace convention
   (`schema.package` -> schema-qualified call text) on pg/MariaDB; no
   package introspection or package state there. Capability flag
   `packages: false`.
3. **Per-row batch errors** (like Oracle's `batchErrors`): only Oracle.
   MariaDB aborts on first error, pg has no native batch at all. Unified
   API returns per-row results only where the vendor can produce them;
   otherwise abort-on-first-error, documented and capability-flagged.
4. **ANSI SQL**: not deliverable as a compatibility promise (section 1).
5. **REF CURSOR / PL/SQL special types, heterogeneous pools, connection
   tagging**: Oracle-specific or thick-mode-only. Vendor layer, flagged;
   REF CURSOR is explicitly a v2 topic.

## 3. Point 3: named binding, contract modeled on Oracle

Decision (fixed by Thomas): the Oracle named-bind API is the blueprint -
it is the only one of the three that natively covers every side of the
contract (IN/OUT/INOUT, named and positional, array DML, REF CURSOR). The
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
    io: { val: 'Jones', dir: 'inout' },
    o:  { dir: 'out', type: 'number' }
  }
);
// res.outBinds -> { io: 'ChrisJones', o: 101 }
```

### 3.1 Contract rules (from node-oracledb)

- Placeholders are `:name` in the statement text; a repeated name still
  appears exactly once in the bind object.
- Bind values are plain (short form, implicit IN, type derived from the JS
  value) or objects with `dir` (`in` default | `out` | `inout`; inout for
  stored programs only), `val`, `type`, `maxSize` (OUT sizing),
  `maxArraySize` (array binds).
- OUT values are returned in `result.outBinds` (object for named binds).
- Named and positional binding must not be mixed in one statement
  (Oracle: NJS-055).
- Array binding: `executeMany` takes an array of bind objects whose keys
  match the placeholders.
- `maxSize` (Oracle default 200 bytes) becomes a dialect-neutral guard:
  enforced where the vendor can check it, warned where it cannot. The
  silent Oracle OUT default STRING/200 must surface as a connector
  warning, not a surprise truncation.

### 3.2 Strictness (identical on all three, before the roundtrip)

| Case | Vendor reality today | Connector contract |
|---|---|---|
| placeholder without value | ORA-01008 / NJS-098 | error before roundtrip |
| bind key without placeholder | NJS-097 (thin); MariaDB/pg drivers stay silent | error before roundtrip |
| too many values | not supported by Oracle | error by default; `extraBinds: 'ignore'` is the documented escape hatch for query builders |

Silently ignoring extra binds is the classic source of typos in WHERE
clauses with wrong row counts; identical strictness on all three drivers
is itself part of the switchability promise.

### 3.3 Translation per adapter

| Driver | Mechanism |
|---|---|
| Oracle | passthrough, no parsing; map thin errors (NJS-097/098) and thick OCI errors (ORA-01036/01008) into the connector error family |
| MariaDB | native `namedPlaceholders: true` (verified to apply to `execute()`/`prepare()`, mapping names to positional binary parameters); every bound statement routes through `execute()`, never `query()` (client-side substitution); connector adds the strictness checks of 3.2 on top |
| PostgreSQL | connector lexer translates `:name` -> `$n`; repeated names reuse the same `$n`; `values` built in first-appearance order; mixing `:name` with existing `$n` rejected; translated text cached and reused as named prepared statements |

The pg lexer is the single highest-risk component and must be a real lexer
over PostgreSQL lexical rules, not a regex: skip single-quoted strings
(incl. `''` and `E''` escapes, time/interval literals like `'12:30:00'`),
dollar-quoted blocks, double-quoted identifiers, `--`/nested `/* */`
comments; never touch `::` casts, `:=`, or array slices `a[1:2]`.
Precedent that this class of bug is real: node-oracledb itself shipped a
scanner bug where an apostrophe in a comment caused spurious NJS-097
(oracle/node-oracledb#1605, fixed in 6.2). Mitigation from day one: a
golden corpus of adversarial SQL from all three dialects, property-based
tests, versioned parser, and the vendorOptions passthrough as escape
hatch. Preferred basis: the actual PG grammar (e.g. a libpg-query based
parser).

### 3.4 OUT params per driver

- Oracle: native, incl. REF CURSOR as ResultSet in `outBinds` (v2 scope).
- pg: OUT/INOUT arrive as the result row of `CALL` (verified) or columns
  of `SELECT func()`; connector normalizes into `outBinds`. The
  refcursor analogue is explicitly v2.
- MariaDB: connector rewrites `CALL p(:a, :o)` to
  `CALL p(?, @__o)` + `SELECT @__o` on the same connection (OUT at top
  level requires user variables; verified against server docs). Native
  OUT through `execute()` does **not** exist in connector 3.x (the old
  1.x `connection.call()` is gone).

Unified error family for 3.2-3.4: `unknown-placeholder`,
`missing-placeholder`, `extra-bind-value`, `mixed-bind-modes`,
`unsupported-out-param` - one code each, driver codes preserved in
`cause`.

## 4. Architecture

Rule of thumb (Francesco): anything needing protocol or dialect knowledge
is a vendor adapter; anything identical across three drivers is core;
anything attachable is a plugin. The product is the contract, not the
three adapters.

```
app code
  -> connector API (execute, executeMany, transaction, metadata, TLS, capabilities)
      -> CORE (driver-free, once):
           bind parser + strictness, executeMany chunking,
           event hooks (before/after/error), result/metadata normalization,
           unified error model (class + sqlState + vendorCode + cause),
           capabilities model, TLS config mapping
      -> vendor adapters (oracledb | mariadb | pg), thin:
           connect/pool, execute, executeMany, tx/savepoints,
           metadata, capabilities, close, raw-handle + vendorOptions
      -> attachable consumers (NOT in the driver interface):
           query statistics aggregation, OpenTelemetry package, tracing
```

- **Event hooks are the seam**: the core emits before/after/error per
  execution with masked SQL, duration, rowCount. Points 8/9/10 are
  consumers of these events, never part of the adapter interface - that
  keeps adapters thin and a fourth vendor cheap.
- **OpenTelemetry lives in a separate package** (e.g. `expresto-otel`)
  consuming those events, plus enabling the official
  `instrumentation-oracledb`/`instrumentation-pg` where they exist. The
  OTel SDK and its version churn must not weigh down the connector. Bind
  values are never exported without explicit opt-in (data protection).
- **Query statistics**: core provides per-execution metrics via events;
  percentiles/top-N/histograms are consumer-side. No half-baked APM in
  the core.
- **Pooling**: always map onto the vendor pool, never a pool
  implementation of our own (a project inside the project).
- **TLS unified config in libpq vocabulary** (pg maps it natively):
  `tls: { mode: 'disable'|'require'|'verify-ca'|'verify-full', ca,
  clientCert, clientKey, passphrase, serverNameHint }`, mapped to
  TCPS+wallet params (Oracle), `ssl` JSON (MariaDB), `ssl` TLSSocket
  object (pg). Default with TLS active is the strictest tier;
  `rejectUnauthorized: false` only as explicit opt-out with a warning
  event; no silent plaintext fallback; the
  pg connection-string-overwrites-ssl gotcha is handled centrally.
- **Vendor options** (`vendorOptions` on connect and execute) pass
  through unfiltered. The connector never invents lowest-common-denominator
  knobs for vendor features; this escape hatch keeps points 1-6 honest.
- The wrapper never rewrites SQL except the pg bind translation and
  explicit dialect opt-ins.

## 5. Advisory integration (Francesco, card t_10e07a47)

Per-point verdicts adopted: implement 1, 2, 3, 5, 6, 7, 8, 13; modify 4,
9, 10, 12; remove 11 (approved by Thomas 2026-12-25, see section 1).
Premortem top 3: the bind parser, type/metadata fidelity, and the
stored-routine layer, all three reflected in the phases and risks below.

His open assumptions, resolved by the driver documentation analysis:

| Assumption | Resolution |
|---|---|
| MariaDB `namedPlaceholders` applies to `execute()` too | **Confirmed** - names map to positional binary parameters (`placeHolderIndex` in execute.js); the core parser therefore shrinks to pg-only, MariaDB uses native binds plus core strictness checks |
| MariaDB OUT comes natively via `execute()` | **False** - OUT requires the user-variable rewrite (3.4); emulation stays in scope |
| pg OUT arrives as result row of `CALL` | **Confirmed** (PG 11+ docs); normalization into `outBinds` is straightforward |
| pg 65535-parameter limit for chunked multi-row VALUES | **Confirmed** as protocol fact (Bind message parameter count is int16 in the PostgreSQL FE/BE protocol) |
| Parser bugs are theoretical | **Refuted** - oracle/node-oracledb#1605 (apostrophe in comment -> bogus NJS-097, fixed in 6.2); golden corpus mandated in 3.3 |

Scenarios that would change the shape of this roadmap (from the advisory):
if the first real workload is an Oracle procedure legacy, point 12 grows
to full v1 scope and point 6 recedes. If a fourth vendor (e.g. MSSQL) is
realistic, the capabilities model must be finalized before adapter one
(reflected in P1).

## 6. Implementation phases

Each package: own branch, code + tests + docs together, green gates
before merge (house rules; no build artifacts or node_modules in the
repo). v1 milestone = bind contract + pooling + transactions +
executeMany + result-metadata subset + TLS mapping + TLS security gate
+ reference-plugin proofs (`docs/expresto-plugin.md`)
+ the full DDL/DML integration suite of
`docs/test-data-model.md` (data model `shop`) green on all three
drivers, run twice per instance.

- **P0 - Scaffolding**: TypeScript, npm package `expresto-db-connector`,
  CI (lint, build, unit tests), test harness design. Integration tests
  run against DB container instances on a dedicated internal test host
  (image selection in `docs/db-test-images.md`); dev machines stay
  container-free (house rule), driver suites skip cleanly when their
  target is not configured.
- **P1 - Core contract + capabilities model**: `execute` with the full
  named-bind contract (3.1-3.4), strictness checks, unified error model,
  event hooks, capabilities model (before the first adapter),
  vendorOptions passthrough.
- **P2 - Oracle adapter**: reference implementation of the contract,
  thin/thick mode option, error mapping NJS/ORA, pool + tx primitives,
  metadata normalization from `result.metaData`.
- **P3 - MariaDB adapter**: `namedPlaceholders` + mandatory `execute()`
  routing, core strictness on top, `meta` mapping, pool options, TLS.
- **P4 - PostgreSQL adapter + bind engine**: the `:name` -> `$n` lexer
  with the adversarial golden corpus as a permanent CI gate,
  prepared-statement cache, client-scoped transaction rules.
- **P5 - Unified transactions** ✅ (delivered on the P5 card):
  `withTransaction()`, savepoints (SQL
  templates), isolation levels behind capabilities checks (Oracle has no
  READ UNCOMMITTED), pg aborted-state handling (40001 retry hook for
  SERIALIZABLE), guaranteed release in `finally`.
- **P6 - executeMany** ✅ (delivered on the P6 card): unified
  `executeMany(sql, rows, options?)` on the Connection; Oracle ->
  native `executeMany` (per-row errors via `perRowErrors`), MariaDB ->
  `batch()` (chunked), pg -> chunked multi-row VALUES + prepared loop
  fallback (any placeholder outside the VALUES tuple, e.g. a RETURNING
  body, reroutes to the loop - review N2; RETURNING rows merge into the
  batch result); mechanism routed via capabilities only, `chunkSize`
  configurable (pg shrinks to the int16 Bind limit), silent row-by-row
  fallback forbidden (explicit `rowByRow` option only); row failures are
  `ConnectorError`s with `rowIndex`.
- **T1 - Data-model integration suite**: implement the DDL/DML corpus of
  `docs/test-data-model.md` (model `shop`) as the shared suite; green on
  every adapter as it lands (Oracle first). This suite is the v1 release
  gate.
- **RP - expresto reference plugin**: package the connector as the
  model expresto plugin per `docs/expresto-plugin.md` (plugin entry,
  lifecycle service with health/shutdown, rollback cleanup, event
  namespacing, peerDependency packaging, plugin-demo example, contract
  tests). The five acceptance proofs in that file are the gate.
- **P7 - Result metadata (v1 subset)** ✅ (delivered on the P7 card):
  `ColumnMetaData` carries the normalized vendor-neutral `category`
  (mapping table documented in docs/contract.md, pinned offline on an
  identical three-driver dataset and live on the shop step-1 describe),
  plus the unfiltered passthrough pair: `vendorType` (raw descriptor)
  and `vendorValue` (raw type value: Oracle `dbType`, MariaDB
  `columnType` byte, pg OID); `ResultSet.rows` is the documented
  value-side passthrough; BigInt policy explicit in docs/contract.md
  (driver-native shapes, never connector-converted, per-driver live
  pins, Oracle lossless escape hatch via `vendorOptions.fetchTypeHandler`).
  Catalog metadata (tables/FKs/routines) remains out of scope here
  (a separate information_schema project if ever needed).
- **P8 - TLS unification + security gate**: the libpq-vocabulary `tls`
  config, per-vendor mapping, mTLS, `verify-full` hostname/DN checks, pg
  connection-string guard, Oracle ezTLS behind vendorOptions.
  Acceptance gate per driver against a real TLS server: valid certificate
  passes, wrong CA fails, wrong hostname fails (fail closed, not
  warnings-only).
- **P9 - Stored programs v1**: procedures/functions through `execute()`
  with OUT binds per 3.4 (no second API); Oracle packages as qualified
  call text only; REF CURSOR and package introspection explicitly v2.
- **P10 - Dialect documentation** (replaces README point 11, approved by
  Thomas 2026-12-25): SQL passes through unchanged; per-driver dialect
  notes (paging, quoting, isolation, date/number semantics); quoting
  helpers per vendor; MariaDB `sql_mode` presets via sessionVariables.
- **P11 - Attachable consumers**: `expresto-otel` package (events ->
  spans/metrics, official oracledb/pg instrumentation enabled, mariadb
  instrumentation following DB semantic conventions), statistics
  aggregation example. These ship after the connector core is stable;
  the event hooks make them possible without touching the interface.
- **P12 - Docs, examples, 1.0.0 gate**: quickstart per vendor, capability
  matrix published from code, full driver-matrix test run, release.

## 7. Top risks

1. **Bind parser correctness** (premortem 1) - a wrong lexer silently
   corrupts SQL. Grammar-based lexer, golden corpus CI gate, versioned
   parser, vendorOptions escape hatch. Warning sign: first "works on pg,
   fails on Oracle" report.
2. **Type/metadata fidelity** (premortem 2) - silent precision and date
   errors (Oracle NUMBER in JS number, pg numeric as string, MariaDB
   BigInt default, timezone semantics). vendorType/vendorValue
   passthrough, explicit mapping table + BigInt policy, identical-dataset
   contract test on all three. If users get wrong numbers, they drop to
   the raw driver and the connector's reason to exist dies.
3. **Stored-routine rabbit hole** (premortem 3) - vendor special paths
   get underestimated. Honest capability flags and errors instead of
   half-emulation; REF CURSOR is v2; do not let the procedure layer eat
   the budget that pooling and batching need daily.
4. **Oracle thin vs thick divergence** (error codes NJS vs ORA, DML
   RETURNING trap thin NJS-149 vs silently wrong thick value, NLS
   handling, pool homogeneity). Mode documented per feature, error
   normalization family, capability flags.
5. **TLS misconfiguration is operational, not architectural** - single
   highest per-incident damage. Mitigation is the fail-closed acceptance
   gate in P8, not more code.
6. **Security by configuration**: client-side substitution (MariaDB
   `query()`), `multipleStatements`, `rejectUnauthorized: false`, bind
   values in telemetry - all opt-in with warnings, off by default.
7. **Double spans** once official OTel instrumentations and the
   `expresto-otel` consumer are both active. Connector-level spans stay
   parents; integration tests assert parent/child structure.
