---
title: Oracle adapter (P2)
description: Reference adapter on node-oracledb 26 - thin/thick modes, vendor pool, transactions, error and metadata mapping. Read when working on or against the Oracle adapter.
group: Adapters
order: 10
full: true
---
# Oracle adapter (P2)

The Oracle adapter is the reference implementation of the connector
contract (roadmap P2). It runs on
[node-oracledb](https://node-oracledb.readthedocs.io/) 26.x; the driver
API docs and roadmap sections 3-4 are its specification.

```ts
import { createOracleAdapter, createConnection } from '@expresto/db-connector';

const adapter = createOracleAdapter({
  host: 'db.internal',
  port: 1521,
  service: 'FREEPDB1',
  user: 'app',
  password: process.env.APP_PASSWORD as string,
});
const conn = createConnection(adapter);
const result = await conn.execute('SELECT name FROM t WHERE id = :id', { id: 1 });
await adapter.close(); // also closes the vendor pool
```

## Modes: thin (default) and thick

- **thin** is the default and the tested mode: pure JavaScript, no
  Oracle Client libraries, works on any platform Node runs on.
- **thick** is a validated option, not a tested runtime in this repo
  (the test hosts carry no Oracle Client libraries; a live thick run is
  deliberately not part of the P2 acceptance). Set `mode: 'thick'` and
  the adapter calls `oracledb.initOracleClient()` **at adapter creation
  time** - before any connection exists - with your `thick` options
  (`libDir`, `driverName`, `errorUrl`, unknown keys pass through).
- Without client libraries the init fails immediately as `vendor-error`
  with the vendor code preserved (verified live: `DPI-1047`) and a
  message that names both ways out: install an Oracle Instant Client
  (19 or later) or drop back to `thin`. `NJS-118` (thick requested
  after thin connections already exist) is preserved the same way.
- The `thick` options object is rejected when `mode` is not `'thick'`
  (TypeError at creation, no silent no-op).

## Connecting and pooling

Options: `host`, `port` (default 1521), `service`, `user`, `password`,
`pool` (`min`/`max`/`increment`/`queueTimeoutMs`), `vendorOptions`.
The adapter composes the Easy Connect string `host:port/service` and
owns exactly one `oracledb.createPool()`, created lazily on first use
(roadmap 4: the connector never runs its own pool). `vendorOptions` is
spread into `createPool` **last**, so escape-hatch keys win over the
mapped ones.

`connectionsInUse()` reports checked-out vendor sessions (undefined
before the pool exists).

## Transactions

- `autoCommit: true` (the contract default) executes on a session
  acquired and released around the statement.
- `autoCommit: false` acquires one session and **holds** it across
  executions until `adapter.commit()` or `adapter.rollback()` ends the
  transaction and releases the session. A second `autoCommit: false`
  execution reuses the held session.
- `commit()`/`rollback()` without a held transaction are no-ops (JDBC
  autocommit parity).
- `adapter.close()` rolls back and releases an unfinished transaction,
  then closes the pool (10 s drain).
- Live-proven in the integration suite: a committed insert is visible
  to a second pooled session, a rolled-back one is not.

## Bind mapping

Oracle is the reference API (roadmap 3.3): the core normalizes, the
adapter spells it in vendor notation without rewriting anything.

| Normalized bind | Vendor call |
|---|---|
| IN, type derived from the JS value | short form: the raw value (vendor derives) |
| IN, explicit `type` | `{ dir: BIND_IN, val, type }` with the `oracledb` constant |
| `type: 'string'` | `oracledb.STRING`; `number`/`bigint` → `NUMBER`; `boolean` → `BOOLEAN`; `binary` → `BUFFER` |
| `type: 'date'` (explicit) | `oracledb.DATE` (the Oracle DATE contract name) |
| derived `date` (JS `Date`) | short form; the vendor default is TIMESTAMP, so fractional seconds never truncate |
| explicit unknown type name | passed through as vendor type name string (object/collection types) |
| OUT / INOUT | `{ dir: BIND_OUT/BIND_INOUT, val, type?, maxSize? }`; declare `type` (and `maxSize` for strings) to avoid the vendor default STRING/200 - the core emits the `out-default-type` warning when you do not |
| named binds | vendor bind object keyed by name |
| positional binds (`:1`, `:2`, ...) | vendor array in index order |

## outBinds

- Named: the vendor result object passes through unchanged
  (`{ io: 'ChrisJones', o: 101 }`).
- Positional: the vendor returns OUT values as an **array in OUT-bind
  order**; the contract keys results by bind name, so positional
  entries are keyed by their **1-based placeholder slot** - `:2` and
  `:3` produce `{ '2': ..., '3': ... }`.

## Error mapping

Vendor failures never cross the boundary raw. Codes were verified live
against an Oracle Free 23.x instance (thin mode).

Contract codes (mapped, `vendorCode` and `cause` preserved):

| Vendor code | Contract code | Meaning |
|---|---|---|
| `NJS-098`, `ORA-01008` | `unknown-placeholder` | placeholder without bind value (thin/thick spelling) |
| `NJS-097`, `ORA-01036` | `missing-placeholder` | bind key without placeholder |
| `NJS-055` | `mixed-bind-modes` | named and positional mixed |

Everything else becomes `vendor-error` with `vendorCode`, `cause` and,
for the codes below, a connector-synthesized `sqlState` (Oracle itself
sends no SQLSTATE; the class eases cross-vendor handling while
`vendorCode` stays exact):

| Vendor code | sqlState | Meaning (live-verified: †) |
|---|---|---|
| `ORA-00001` | `23000` | unique constraint violated † |
| `ORA-01400` | `23502` | cannot insert NULL † |
| `ORA-02291`, `ORA-02292` | `23503` | referential integrity violated |
| `ORA-01438` | `22003` | value larger than specified precision |
| `ORA-01722` | `22018` | string-to-number conversion failed † |
| `ORA-00942` | `42S02` | table or view does not exist † |
| `ORA-00904` | `42S22` | invalid identifier |
| `ORA-01017` | `28000` | logon denied |

Client-side codes (`NJS-*`, `DPI-*`) carry no SQLSTATE. The exact code
is read from the error's `.code` property (oracledb uses `.code`, not
`.errorCode`), falling back to an `ORA-/NJS-/DPI-` regex over the
message - that is how `executeMany` batch entries (plain `Error`
objects without `.code`) still yield their exact `vendorCode`.
`batchErrors` entries keep the driver's zero-based `offset` (failing
iteration) on `cause`.

## executeMany (array DML)

The unified `Connection.executeMany` (P6, docs/contract.md) routes here
through `capabilities.batchMechanism: 'native-batch'` and
`perRowBatchErrors: true`; the adapter primitive behind it is
`executeBatch`. Per-row mode is the contract option `perRowErrors`:

```ts
const result = await conn.executeMany(
  'INSERT INTO t (id, name) VALUES (:id, :name)',
  [{ id: 1, name: 'one' }, { id: 2, name: 'two' }],
  { perRowErrors: true },
);
// result.rowCount = rowsAffected; result.batchErrors = ConnectorError[]
//   each carrying the 0-based rowIndex into `rows` (global across chunks)
```

- Rows must be homogeneous; the first row defines the bind slots.
- Empty row array: no roundtrip, `rowCount: 0`.
- `chunkSize` splits the rows into several vendor `executeMany` calls on
  ONE session; OUT batch values are transposed per chunk into the same
  keyed arrays, row indexes stay global.
- Plain derived IN rows send no `bindDefs` (the vendor infers from the
  data - live-verified). Declared types, OUT/INOUT binds or size hints
  build full vendor `bindDefs`; for STRING IN binds the connector
  derives `maxSize` as the longest bound value in bytes (the vendor
  requires `maxSize` for STRING in bindDefs - omitting it raises
  `NJS-057`, live-verified). An OUT/INOUT slot whose values are all
  `null` cannot infer a type and fails fast with a TypeError instead of
  a cryptic vendor error.
- **`dmlRowCounts` on request (live-verified):** oracledb thin fills
  per-row counts only when the call asks with `dmlRowCounts: true`
  (off by default for performance). The contract keeps `dmlRowCounts`
  optional, so its absence is not a defect; a caller opts in through
  `vendorOptions: { dmlRowCounts: true }` (the live suite does exactly
  that, which also proves the batch-path passthrough).
- **batchErrors quirk (live-verified, driver JSDoc confirms):** a
  `batchErrors: true` run starts a transaction but the **vendor never
  commits it, even with `autoCommit: true`** - the application must
  decide. The connector honors the contract instead: with
  `autoCommit: true` it commits the valid rows itself before releasing
  the session (JDBC autocommit parity: valid rows persist, failures are
  reported per row); with `autoCommit: false` the session stays held
  for `commit()`/`rollback()`.
- Batch-row normalization warnings arrive on the event seam since P6,
  deduplicated per call (identical notices across homogeneous rows are
  emitted once).

## Metadata normalization

`result.metaData` normalizes to the `ColumnMetaData` contract (live
field-wise proof across NUMBER, NUMBER(10,2), VARCHAR2, DATE, TIMESTAMP
and CLOB in the integration suite):

| Contract field | Source |
|---|---|
| `name` | `metaData[].name` |
| `dbTypeName` | `metaData[].dbTypeName` (fallback `UNKNOWN`) |
| `category` | `normalizeColumnCategory('oracle', dbTypeName, scale)` - the published mapping table incl. the NUMBER scale rule (docs/contract.md "Result metadata") |
| `nullable` | `metaData[].nullable` |
| `precision`, `scale` | as reported (bare NUMBER reports `0`/`-127` - Oracle's "unconstrained" spelling, passed through) |
| `vendorType` | the **unfiltered vendor descriptor** (`dbType`, `fetchType`, `byteSize`, ...) |
| `vendorValue` | `metaData[].dbType` - the raw vendor type code, unfiltered (omitted when the driver reports none) |

Rows arrive in the driver's own shape: thin default `outFormat` is
`OUT_FORMAT_ARRAY`, so `result.rows` are positional arrays aligned to
`metaData` order (docs/contract.md "Result metadata"); per-call objects
opt in via `vendorOptions: { outFormat: oracledb.OUT_FORMAT_OBJECT }`.

## Limits and open points

- **TLS**: any `tls` mode other than `disable` is refused up front
  (`tls-not-yet-supported`); the TCPS/wallet mapping arrives with the
  P8 security gate. No silent plaintext fallback.
- **packageIntrospection** stays `false` in the capability matrix until
  P9; the adapter offers nothing beyond the pinned matrix.
- **REF CURSOR** results (`OUT` bind of type cursor) are not part of
  P2; they arrive with the v2 result model (roadmap 3.4, P7).
- **Object/collection types** work only via the explicit vendor type
  name passthrough; no connector-side mapping yet.
- **thick mode** is validated but not live-tested here (no client
  libraries on the test hosts, by acceptance).
- Positional `outBinds` keys are placeholder slots (`'2'`), not vendor
  names - Oracle positional binds have no names to report.

## Live test run

The integration suite (`tests/integration/oracle.test.ts`) runs the
full contract in thin mode and is repeatable (drops and recreates its
`dbconn_p2_*` schema objects around the run). Configuration and skip
semantics: [testing.md](testing.md). It needs a user with
`CREATE TABLE`/`CREATE PROCEDURE` privileges in its own schema.
