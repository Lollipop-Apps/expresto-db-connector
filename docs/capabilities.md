---
title: Capability model
description: Per-driver capability matrix (bind modes, batching, metadata, TLS) and the getCapabilities API. Read before branching on vendor support in application code.
group: Core Concepts
order: 20
full: true
---
# Capability Model (P1)

Per roadmap.md section 1 the capability discovery must be finalized
**before the first adapter**, so applications branch on real support
instead of guessing and a fourth vendor stays cheap. The values come
from the driver analysis in roadmap.md section 2; the matrix is pinned
by a unit test (`tests/unit/capabilities.test.ts`) and published from
code in P12.

## Flags

| Flag | Meaning |
|---|---|
| `outBinds` | OUT/INOUT deliverable through the unified API (all three v1 drivers: normalized into `result.outBinds`) |
| `outBindsEmulated` | OUT semantics are emulated (declared-type, no REF CURSOR), not vendor-native (roadmap 2.1) |
| `packages` | PL/SQL packages as a concept (Oracle only; pg/MariaDB know schemas only, roadmap 2.2) |
| `packageIntrospection` | package introspection through the connector API (Oracle vendor concept; the connector surface is v2, roadmap P9) |
| `perRowBatchErrors` | per-row error matrix like Oracle `batchErrors` (Oracle only, roadmap 2.3); gates the unified `executeMany` option `perRowErrors` - requesting it elsewhere is refused as `unsupported-per-row-errors` before the roundtrip (P6) |
| `batchAbortOnFirstError` | batch aborts at the first failing row (MariaDB `batch()`, pg loop); the thrown error carries no `rowIndex` where the vendor names no failing row (pg's prepared-loop path knows the row and stamps it) |
| `batchMechanism` | the mechanism the unified `Connection.executeMany` uses on this vendor (P6): `native-batch` = vendor array DML, `multi-row-values` = chunked multi-row INSERT (chunked under the int16 Bind limit of 65535 parameters, prepared-statement loop for statements the shape cannot express); the core routes exclusively through this value, never a driver name |
| `connectionTagging` | connection tagging (Oracle thick mode only; all v1 defaults are thin, hence false) |
| `namedBinds` | driver understands `:name` itself (pg: false, the core translator applies, roadmap 3.3) |
| `savepoints` | named savepoints inside an open transaction (P5; all three v1 drivers: true, Oracle's `RELEASE` is the documented no-op - docs/transactions.md) |
| `isolationLevels` | the unified isolation levels `withTransaction` may set on this driver (P5); anything else fails as `unsupported-isolation` before the roundtrip - docs/transactions.md |

## Matrix

| Flag | oracle | mariadb | pg |
|---|---|---|---|
| `outBinds` | true | true | true |
| `outBindsEmulated` | false | true | true |
| `packages` | true | false | false |
| `packageIntrospection` | false | false | false |
| `perRowBatchErrors` | true | false | false |
| `batchAbortOnFirstError` | false | true | true |
| `batchMechanism` | `native-batch` | `native-batch` | `multi-row-values` |
| `connectionTagging` | false | false | false |
| `namedBinds` | true | true | false |
| `savepoints` | true | true | true |
| `isolationLevels` | `read-committed`, `serializable` | all four unified levels | all four unified levels (READ UNCOMMITTED executes as READ COMMITTED) |

The oracle `packageIntrospection` cell is false because the matrix
tracks the connector API: Oracle can introspect packages vendor-natively
(e.g. via its data dictionary), while the connector's own introspection
surface is explicitly v2 (roadmap P9).

Since P6 the batch cells are load-bearing routing data, not comments:
`executeMany` asks `batchMechanism` for the mechanism, `perRowBatchErrors`
for whether `perRowErrors` may be offered at all, and the adapter's batch
primitive for the execution itself - a missing primitive refuses as
`batch-unsupported` instead of degrading to row-by-row (docs/contract.md
"executeMany").

The `isolationLevels` cells are live-read on the test instances (P5):
pg speaks all four levels (`SHOW transaction_isolation` read-back; it
accepts READ UNCOMMITTED and reports it, but has no dirty reads),
MariaDB does all four as one-shot `SET TRANSACTION` with a
REPEATABLE-READ session default, and Oracle only knows its READ
COMMITTED default plus SERIALIZABLE - READ UNCOMMITTED and REPEATABLE
READ are refused as `unsupported-isolation` before the roundtrip (the
server's own answer would be ORA-02179). Details: docs/transactions.md.

Result metadata (P7) needs no capability flag: the v1 subset
(`category`, nullable, precision/scale, `vendorType`/`vendorValue`) is
delivered uniformly by all three adapters, and there is no refusal path
to gate - what differs per vendor is the MAPPING, not the availability.
The per-driver type-category table and the BigInt policy are pinned in
docs/contract.md ("Result metadata", "BigInt policy"); per-column
vendor deviations always stay readable through the unfiltered
`vendorType`/`vendorValue` passthrough instead of branching on a flag.

## Lookup and non-capabilities

- `getCapabilities('oracle' | 'pg' | 'mariadb')` returns the matrix;
  unknown driver ids raise a `TypeError` pointing out that a fourth
  vendor must extend the matrix first.
- `connection.capabilities` returns the flags of the connected adapter.
- **Non-capabilities are refused and explained, never silently
  ignored:** OUT/INOUT binds against an adapter without `outBinds`
  raise `unsupported-out-param` naming the driver and the affected bind
  names, before any roundtrip. Emulated OUT (`outBindsEmulated`) works
  but fires the `out-binds-emulated` warning event.
