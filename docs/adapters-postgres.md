---
title: PostgreSQL adapter (P4)
description: PostgreSQL adapter on node-postgres - :name bind translation with golden corpus, per-client prepared-statement cache, vendor pool and transaction primitives, error and metadata mapping. Read when working on or against the PostgreSQL adapter.
group: Adapters
order: 30
full: true
---
# PostgreSQL adapter (P4)

The pg adapter maps the vendor-neutral core contract (docs/contract.md)
onto node-postgres (`pg` 8.x, verified against PostgreSQL 18.7). Capabilities
come exclusively from the pinned `CAPABILITY_MATRIX.pg`
(docs/capabilities.md); the adapter promises nothing beyond it.

Entry point: `createPgAdapter(options, deps?)` from `src/adapters/pg.ts`.
`deps.factory` is the test seam (unit tests run without a database); the
public surface carries no vendor types.

## Connecting and pooling

- One adapter owns one `pg.Pool`; the connector never runs its own pool
  (roadmap 4). The pool is created lazily on first execution.
- Options: `host`, `port` (default 5432), `database`, `user`, `password`,
  plus `pool` (`max` default 4, `connectionTimeoutMs`, `idleTimeoutMs`,
  `maxUses` - mapped to pg's `connectionTimeoutMillis`/`idleTimeoutMillis`/
  `maxUses`).
- `vendorOptions` is spread into the pool config as the last escape hatch
  (roadmap 4 point 7). It can also ride per-statement via
  `request.vendorOptions`, where it may add pg query knobs but can never
  rewrite the translated text, the values or the statement name.
- TLS: any mode other than `disable` is refused up front with
  `tls-not-yet-supported` (fail closed, no silent plaintext). The ssl
  TLSSocket mapping and the connection-string guard land with the P8
  security gate (roadmap section 6).
- Idle-client errors emitted on the pool are swallowed by a registered
  listener (without one, node-postgres crashes the process); the failure
  stays observable on the execution that touches the dead client.

## Bind mapping (the P4 core: `:name` -> `$n`)

node-postgres speaks `$1..$k` natively but knows nothing about `:name`
(`namedBinds = false` in the matrix), so the adapter translates
(roadmap 3.3). The lexer lives in `src/adapters/pg-bind.ts` on the shared
core scanner (`src/bind-scan.ts`, the node-oracledb#1605 hardened
masking) and is guarded by an adversarial golden corpus
(`tests/unit/pg-bind.test.ts`) that runs in every CI job without a
database:

- repeated names reuse one slot (`:a ... :a` -> `$1 ... $1`), slot order
  is first appearance;
- `::type` casts, `:=` assignments, array slices (`arr[1:2]`) and JSON
  path operators are never placeholders;
- single/double quoted strings (incl. quote-in-quote and `E''` escapes),
  dollar quoting (plain, tagged, unterminated), `--` comments and nested
  `/* */` comments hide `:name` decoys;
- positional binds: `?` becomes `$1..$k` in appearance order, `:n` keeps
  its slot, native `$n` passes through; mixing styles is rejected
  (`mixed-bind-modes`, defensive - the core already rejects it);
- documented edge: a standard string ending in a backslash is read in
  escape interpretation (the closing quote is consumed), pinning the
  choice made in docs/contract.md.

Values are positional `unknown[]` built from the normalized binds; a
missing bind sends NULL (the core strictness rules this out before the
adapter is reached).

## Prepared statements

Repeated parameterized statements are prepared server-side via pg's named
statements: the adapter derives a deterministic name
(`expresto_s<sha256-of-translated-sql>`) and passes it with
`{ name, text, values }`, so node-postgres skips the Parse message on
reuse (protocol reference: extended-query flow, named statements).

- The cache is per pooled client (prepared statements are session-scoped
  server-side) and keyed by the translated SQL.
- It is dropped when a client emits `end` or `error`, and `close()` ends
  the pool and clears everything: nothing leaks over a connection close.
- Statements inside a held `autoCommit: false` transaction are NOT
  prepared: cache entries whose fate would depend on the transaction
  outcome stay out of the cache deliberately - a conservative choice,
  not a vendor requirement (measured 2026-12-26: pg's protocol-level
  named statements survive a rollback; only the SQL `PREPARE` command
  is transactional, and this adapter never sends it). Autocommit (the
  contract default) is the prepared path.
- Diagnostics seam: `preparedStatementCount()` /
  `preparedStatementNames()` (used by the live suite to cross-check
  against `pg_prepared_statements`).

## Transactions

Client-scoped per the roadmap matrix (row 2): the first
`autoCommit: false` execution issues `BEGIN` on a pooled client and holds
that one client for the whole transaction; every later execution reuses
it. `commit()`/`rollback()` run the vendor command and return the client
to the pool; without a held transaction they are no-ops (JDBC autocommit
parity). `close()` rolls back an unfinished transaction (JDBC parity). A
statement error keeps the client held: the session enters aborted state
(25P02) and the application decides via `rollback()`, exactly like JDBC.
`connectionsInUse()` reports `totalCount - idleCount` from the vendor
pool (undefined before the pool exists).

## executeMany (multi-row VALUES + prepared loop, unified since P6)

The unified `Connection.executeMany` (P6, docs/contract.md) routes here
through `capabilities.batchMechanism: 'multi-row-values'`; the adapter
primitive behind it is `executeBatch`. Two mechanism paths, chosen by
statement shape, never by caller flag:

- **INSERT-shaped statements** (`INSERT ... VALUES (tuple) [RETURNING
  ...]`, exactly one top-level VALUES clause and no placeholder outside
  the tuple) are rewritten to chunked multi-row VALUES: one statement per
  at most `chunkSize` rows, further
  shrunk to `floor(65535 / paramsPerRow)` because the Bind message
  parameter count is int16 (roadmap section 5; a row shape exceeding 65535
  parameters is refused up front as `batch-parameter-limit` - no pg
  mechanism can carry it). Only placeholder tokens are renumbered
  (`$row*params+n`, row-major, matching the concatenated values array);
  literals and quoted identifiers inside the tuple are copied byte-exact.
- **Everything else** (UPDATE, DELETE, INSERT..SELECT, ON CONFLICT,
  multi-tuple VALUES, an INSERT whose RETURNING body carries a
  placeholder, ...) runs as a prepared-statement loop on one client.
  The RETURNING case is review N2 (dbconn-p6-2026-12-27): a body
  placeholder outside the tuple cannot be renumbered per row, so the
  replicated statement would make every emitted row read row 0's value
  while the later rows' values sit unreferenced - not expressible as
  multi-row VALUES, and the loop binds each row's own values anyway.

Both paths share the transaction frame: autocommit wraps the batch in
BEGIN/COMMIT (abort on first error rolls the whole batch back),
`autoCommit: false` joins the held transaction. Both paths also
concatenate the vendor result rows of a result-producing statement
(`RETURNING`) in execution order into the batch result's `rows`, with
`metaData` described once from the first result carrying fields; a
DML-only batch reports no rows. The loop path aborts at
the first failing row and stamps its `rowIndex` (it knows the row);
multi-row VALUES failures are statement-level and carry no `rowIndex`.
Per-row error matrices stay Oracle-only (`perRowErrors` is gated as
`unsupported-per-row-errors`). Empty rows means no roundtrip. Core bind
strictness runs per row before any roundtrip.

## Error mapping

`src/adapters/pg-errors.ts` wraps every vendor failure into
`ConnectorError` with code `vendor-error` and the SQLSTATE preserved in
`vendorCode` (pg sends it in `error.code`); `sqlState` is filled from the
same value. The family table (the four codes marked `live` are stabbed
against the instance in `tests/integration/pg.test.ts`; the others are
pinned by `tests/unit/pg-adapter.test.ts`):

| Family | SQLSTATE | Probe |
| --- | --- | --- |
| unique violation | 23505 | live |
| check violation | 23514 | live |
| foreign key violation | 23503 / 23504 | live / unit |
| syntax error | 42601 | live |
| aborted transaction (context) | 25P02 | unit |

23504 cannot be live-probed on pg: a foreign key referencing a missing
table already fails at DDL time, so only the unit suite pins the code.

Contract violations from the core (`ConnectorContractError`) pass
through unchanged. Non-error throwables are wrapped with the cause kept.

## Numeric fidelity (measured pitfall)

pg delivers `numeric` (and `int8`) values as JS strings by default. The
adapter passes them through UNCONVERTED - no silent `Number()` coercion
(roadmap risk 2): the metadata normalization carries the type facts
instead. Precision/scale come from the numeric typmod
(`((precision << 16) | scale) + 4`), e.g. `numeric(12,2)` reports
`precision: 12, scale: 2`.

## Metadata normalization

pg reports only name + OIDs on the wire, so the adapter normalizes
`ColumnMetaData` from `result.fields` plus one cached
`pg_attribute`+`pg_type` probe per source relation (`tableID`,
`columnID`): `dbTypeName` (catalog name), `category`
(`normalizeColumnCategory('pg', dbTypeName)` - the published mapping
table, docs/contract.md "Result metadata"), `nullable`
(`NOT attnotnull`), precision/scale for numeric and char types. The
cache is keyed by (relation OID, attnum), so recreated tables get new
OIDs and never read stale entries. Expression columns fall back to a
static OID map and report no nullability. The unfiltered vendor field
descriptor rides along as `vendorType`, and its raw `dataTypeID` OID
passes through separately as `vendorValue` (roadmap P7 passthrough).

## Limits and open points

- OUT/INOUT emulation (CALL result rows, roadmap 3.4) is P9 scope;
  offending binds fail honestly with `unsupported-out-param`.
- TLS mapping and the vendorOptions sslmode guard: P8.
- `SET ROLE`, advisory locking and other session escape hatches: not
  adapter scope.

## Live test run

2026-12-26 against `dbconn-pg` on the internal test host (PostgreSQL
18.7, docs/db-test-images.md), env via `DBCONN_PG_*` (docs/testing.md):

- `tests/integration/pg.test.ts` and the T1 lane
  `tests/integration/shop.pg.test.ts` (all ten corpus steps): 19/19
  green in a back-to-back double run; without the env both lanes skip
  with the printed reason.
- `pg_prepared_statements` proof: after three executions of one
  parameterized statement the server session lists exactly
  `expresto_s<hash>` with the translated `$n` text; after `close()` the
  adapter cache is 0 and a fresh session lists none.
- Two-session visibility: uncommitted rows invisible to the second
  session, visible after `commit()`, never visible after `rollback()`;
  `connectionsInUse` 0 on every path including the four live error
  cases (23505, 23514, 23503, 42601).
