---
title: Execute contract
description: The binding core contract - bind modes and named-bind rules, strictness checks before every roundtrip, unified error family and codes. Read before writing adapter or consumer code.
group: Core Concepts
order: 10
full: true
---
# Execute Contract (P1 core)

`roadmap.md` section 3 is the binding template. This document pins what
the core implements: bind rules (3.1), the strictness mapping (3.2) and
the error family (3.4).

## Bind modes

| Form | Example | Semantics |
|---|---|---|
| short form | `{ id: 90 }` | implicit `dir: 'in'`, type derived from the JS value |
| full form | `{ o: { dir: 'out', type: 'number' } }` | `val`, `dir`, `type`, `maxSize`, `maxArraySize` per 3.1 |
| positional | `[1, 'x']` against `?` or `:n`/`$n` placeholders | values fill slots in index order |
| named | `{ x: 1 }` against `:x` | a repeated name still appears exactly once in the bind object |

Rules:

- **Named and positional binding must not be mixed** (in the statement
  text or between text and bind shape, Oracle NJS-055). Every mixing
  combination raises `mixed-bind-modes`.
- **Plain objects in bind position are always `BindSpec`s.** Unknown
  properties are a `TypeError` (typo guard, node-oracledb parity). Bind
  JSON values explicitly as `{ val: { ... } }`. `Date`,
  `Uint8Array`/`Buffer`, `Array` and class instances are values.
- **`autoCommit` has the unified default `true`** (JDBC autocommit, the
  model this project follows). The core resolves the value and hands the
  boolean to the adapter, which maps it onto the vendor call.
- **Placeholder discovery:** the core scans the statement with a real
  lexer (`src/bind-scan.ts`), never a regex. The pg adapter (P4) builds
  on the same scanner.

## Derived types (short form)

| JS value | `type` |
|---|---|
| `number` | `'number'` |
| `bigint` | `'bigint'` |
| `string` | `'string'` |
| `boolean` | `'boolean'` |
| `Date` | `'date'` |
| `Uint8Array`/`ArrayBuffer`/`DataView` | `'binary'` |
| `Array` | `'array'` |
| other objects | `'object'` |
| `null`/`undefined` | no type (vendor default applies) |
| `function`/`symbol` | `TypeError` (not bindable) |

## Strictness before the roundtrip (roadmap 3.2)

Every check runs in the core, vendor-neutral, **before** an adapter sees
anything. Case-to-code mapping (the roadmap names the five codes; this
table is the pinned mapping):

| Case (roadmap 3.2) | Error code | `extraBinds` policy |
|---|---|---|
| placeholder without value | `unknown-placeholder` | no (hard error) |
| bind key without placeholder | `missing-placeholder` | `ignore` drops with warning event |
| too many positional values | `extra-bind-value` | `ignore` drops with warning event |
| named and positional mixed | `mixed-bind-modes` | no |
| OUT/INOUT without capability | `unsupported-out-param` | no |

`extraBinds: 'ignore'` is the documented escape hatch for query builders
(3.2 row 3): surplus values are dropped, and a `warning` event
(`extra-binds-ignored`) keeps that from being silent. The default
`error` is part of the switchability promise: typos in WHERE binds must
not produce wrong row counts.

## OUT bind warnings (roadmap 3.1)

Oracle's silent OUT default (STRING/200) must surface as a connector
warning, not a surprise truncation. The core fires `warning` events:

- `out-default-type`: OUT/INOUT without `type`.
- `out-default-size`: OUT of type `string`/`binary` without `maxSize`.
- `out-binds-emulated`: driver with `outBindsEmulated` (pg, MariaDB).

## Error family (roadmap 3.4)

Five contract codes, exported as `CONTRACT_ERROR_CODES`, thrown as
`ConnectorContractError extends ConnectorError`. Vendor failures are
wrapped by the core into `ConnectorError` with code `vendor-error`; the
vendor code and SQLSTATE survive in `vendorCode`/`sqlState`, the
original throwable in `cause`. **No path throws raw vendor errors over
the connector boundary.**

Programming errors (argument validation: empty SQL, unknown `BindSpec`
property, invalid `dir`/`maxSize`/`maxArraySize`/`type`, invalid
`extraBinds`, unbindable JS value) are `TypeError` and deliberately not
part of the family: their purpose is to surface a bug fast, not to
prevent a roundtrip.

## executeMany (roadmap P6)

`connection.executeMany(sql, rows, options?)` executes one statement for
many bind rows. Every row faces the **same strictness as `execute`**, and
all of it runs BEFORE the first roundtrip: a placeholder violation in row
5 aborts the whole call (`unknown-placeholder`, `extra-binds-*`,
`mixed-bind-modes`, ...) and the vendor never sees a single row. An empty
`rows` array returns `{ rowCount: 0 }` without a roundtrip and without
events (JDBC parity).

The batching mechanism is chosen by `capabilities.batchMechanism`, never
by a driver switch in the core: Oracle and MariaDB map to `native-batch`,
pg to chunked `multi-row-values` (INSERT-shaped statements) with a
prepared-statement loop for statements that shape cannot express - which
includes any placeholder outside the single VALUES tuple (e.g. in a
`RETURNING` body): tuple replication would bind every emitted row to
row 0's value, so such statements take the loop, which binds each row's
own values. `options.chunkSize` (positive integer) splits the rows into vendor
roundtrips; pg additionally shrinks chunks to respect the int16 parameter
limit of the Bind message (65535 per statement, `batch-parameter-limit`
refuses a row shape that exceeds it even for one row). With `chunkSize`
unset the batch is ONE vendor call, so its atomicity is exactly the
mechanism's.

**There is no silent row-by-row fallback.** An adapter without a batch
primitive refuses with `batch-unsupported` instead of quietly looping;
row-by-row execution happens only through the explicit
`options.rowByRow: true` escape hatch, which runs the normal `execute`
path per row (per-row events, abort at the first failing row with that
row's `rowIndex`).

Result shape: `{ rowCount, rows?, metaData?, dmlRowCounts?, batchErrors?, outBinds? }`.
`rowCount` is the total affected rows; `rows` and `metaData` are carried
by result-producing statements (pg `RETURNING` on either mechanism path,
and the `rowByRow` escape hatch) - the vendor result rows of every
statement concatenated in row order; `dmlRowCounts` carries per-row
counts where the vendor reports them; `outBinds` (Oracle array DML) keys
per bind name with one value array per key. Row failures come back as
`ConnectorError`s whose `rowIndex` is the 0-based index into the
request's `rows` (global across chunks). The two error styles are
capability-gated BEFORE the roundtrip: `options.perRowErrors` (collect
row failures into `batchErrors` instead of throwing) requires
`capabilities.perRowBatchErrors` - Oracle only - and is refused otherwise
with `unsupported-per-row-errors`; the abort-on-first-error drivers
(MariaDB bulk, pg loop) throw the mapped error, and because the vendor
names no failing row there, that error carries no `rowIndex` (pg's loop
path is the one exception: it knows the row). `rowByRow` combined with
`perRowErrors` is a `TypeError` (contradiction), and `rowByRow` never
returns `outBinds` - the contract keys `outBinds` to array DML, and the
escape hatch is row-wise `execute`. Options: `autoCommit`
(default `true`), `extraBinds` (same semantics as `execute`),
`vendorOptions` (the only vendor passthrough, roadmap rule 6).

## Transactions (roadmap P5)

`connection.withTransaction(work, options?)` runs `work` inside one
transaction: COMMIT on return, ROLLBACK on any throw. A `ConnectorError`
from `work` propagates unchanged, any other throwable arrives wrapped as
`ConnectorError` (`cause` keeps the original); a secondary rollback
failure never masks that primary error. The session returns to the pool
on every path - success, callback failure, failing COMMIT and failing
ROLLBACK - because the adapters release in their `finally` and the
runner attempts the rollback before it rethrows (core `TypeError`s keep
their identity, unwrapped).

`tx.execute` inside the callback forces `autoCommit: false`; requesting
`autoCommit: true` there is a `TypeError` (the transaction owns the
commit point). Isolation levels are checked against
`capabilities.isolationLevels` BEFORE any roundtrip (`unsupported-isolation`),
savepoints against `capabilities.savepoints` (`unsupported-savepoint`);
savepoint names are validated identifiers. The SQLSTATE `40001` rerun
happens only through the explicit `onSerializationFailure` hook - never
silently. Pinned per-driver dialect and live behavior:
docs/transactions.md; the five P5 error codes join the family table
there.

## Known scanner boundary

MariaDB accepts `#` as a line comment; pg uses `#` as an operator (e.g.
JSON path). The neutral scanner therefore does not treat `#` as a
comment; statements intended to be portable should use `--`. The MariaDB
adapter phase (P3) layers the driver's native validation on top. Also
inherently ambiguous: a standard string ending in a literal backslash
(pg `standard_conforming_strings` off vs. on); the scanner follows the
escape reading (MariaDB default, pg `E''` strings).
