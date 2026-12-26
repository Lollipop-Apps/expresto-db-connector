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
| `perRowBatchErrors` | per-row error matrix like Oracle `batchErrors` (Oracle only, roadmap 2.3) |
| `batchAbortOnFirstError` | batch aborts at the first failing row (MariaDB `batch()`, pg loop) |
| `batchMechanism` | the mechanism this vendor maps to (P6) |
| `connectionTagging` | connection tagging (Oracle thick mode only; all v1 defaults are thin, hence false) |
| `namedBinds` | driver understands `:name` itself (pg: false, the core translator applies, roadmap 3.3) |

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

The oracle `packageIntrospection` cell is false because the matrix
tracks the connector API: Oracle can introspect packages vendor-natively
(e.g. via its data dictionary), while the connector's own introspection
surface is explicitly v2 (roadmap P9).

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
