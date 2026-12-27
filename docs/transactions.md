---
title: Unified transactions
description: withTransaction semantics across all three drivers - commit/rollback rules, guaranteed session return, savepoints, isolation levels behind capabilities and the SQLSTATE 40001 retry hook.
group: Core Concepts
order: 40
full: true
---
# Unified Transactions (P5)

`connection.withTransaction(work, options?)` is the single transaction API
for every driver (roadmap P5). The adapters own the dialect; the core
runner (`src/transaction.ts`) owns the semantics pinned here. Live proofs:
`tests/integration/tx.{oracle,pg,mariadb}.test.ts` (shared corpus in
`tx-corpus.ts`, dialect data in `tx-dialects.json`), offline contract
tests: `tests/unit/transactions.test.ts`.

## The pinned semantics

| Path | Behavior |
|---|---|
| `work` returns | COMMIT, then the callback's return value passes through |
| `work` throws a `ConnectorError` | ROLLBACK, the error propagates unchanged |
| `work` throws anything else | ROLLBACK, wrapped as `ConnectorError` (`code: 'vendor-error'`, original as `cause`) |
| COMMIT fails | the runner rolls back; the COMMIT error is the primary and surfaces |
| ROLLBACK fails | its failure is swallowed; it never masks the primary error (JDBC parity) |
| core `TypeError` (bad arguments, `autoCommit: true` inside `tx.execute`) | ROLLBACK guard runs first, the `TypeError` keeps its identity (fast, unwrapped) |

Guaranteed release on every path: the rollback attempt runs before the
runner rethrows, and each adapter releases its pooled session in a
`finally` even when the vendor COMMIT/ROLLBACK itself fails. The live
suites measure `connectionsInUse() === 0` after success, callback
failure, commit failure and rollback failure on all three instances.

`tx.execute` forces `autoCommit: false` on every statement (the
transaction owns the commit point); asking for `autoCommit: true` inside
the callback is a `TypeError`. Strictness, events and the error family
keep running on the normal `execute` path - the runner only moves the
commit point.

## Savepoints

`tx.savepoint(name)`, `tx.rollbackTo(name)`, `tx.releaseSavepoint(name)`
execute on the open transaction; the inner rollback keeps everything
before the savepoint (live-proven on all three instances). Names are
validated identifiers (`^[A-Za-z][A-Za-z0-9_]{0,62}$`, the pg 63-byte cap
is the binding limit) - anything else is a `TypeError` before the vendor
sees SQL. `capabilities.savepoints` gates the operations
(`unsupported-savepoint`, pre-roundtrip).

| Dialect | declare | undo to | discard |
|---|---|---|---|
| Oracle | `SAVEPOINT name` | `ROLLBACK TO SAVEPOINT name` | no statement exists (ORA-00900); the connector maps `releaseSavepoint` to the documented no-op - Oracle ends the savepoint namespace at COMMIT/ROLLBACK anyway |
| pg | `SAVEPOINT name` | `ROLLBACK TO SAVEPOINT name` | `RELEASE SAVEPOINT name` |
| MariaDB | `SAVEPOINT name` | `ROLLBACK TO SAVEPOINT name` | `RELEASE SAVEPOINT name` (on the mandatory prepared route) |

A savepoint may be the transaction's first statement; the primitives then
start the transaction (the adapters' lazy-start rule, live-verified).
`rollbackTo`/`releaseSavepoint` without an open transaction fail as
`no-active-transaction`.

## Isolation levels behind capabilities

`options.isolation` takes the unified levels `read-uncommitted`,
`read-committed`, `repeatable-read`, `serializable`. The core checks
`capabilities.isolationLevels` BEFORE any roundtrip: an unsupported level
fails as `unsupported-isolation` and the vendor never sees the refused
statement. What each driver actually does, live-read on the test
instances (docs/capabilities.md carries the matrix):

| Level | pg 18.7 | MariaDB 12.3 | Oracle 23ai |
|---|---|---|---|
| `read-uncommitted` | accepted (`BEGIN ISOLATION LEVEL READ UNCOMMITTED`), executed as READ COMMITTED - pg has no dirty reads; `SHOW transaction_isolation` echoes the requested `read uncommitted` (live 18.7) while the engine keeps READ COMMITTED semantics | one-shot, real dirty reads (live: a second session's uncommitted UPDATE becomes visible) | refused pre-roundtrip (the server's own answer is ORA-02179) |
| `read-committed` | default | one-shot `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` | Oracle's default; no statement needed |
| `repeatable-read` | supported | the session default | refused pre-roundtrip (ORA-02179) |
| `serializable` | supported (SSI) | supported | `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE` - must be the transaction's first statement (ORA-01453 proves it) |

MariaDB scoping is a ONE-SHOT `SET TRANSACTION ...` sent before
`START TRANSACTION`: it applies to exactly the next transaction. The
variable cannot prove this - `SELECT @@transaction_isolation` shows ONLY
the session default (REPEATABLE-READ) and never a pending one-shot
(live-pinned 12.3 fact) - so the suite proves the scope behaviorally:
real dirty reads under READ UNCOMMITTED, snapshot discrimination
READ COMMITTED vs REPEATABLE READ, and lock blocking under SERIALIZABLE
(SET TRANSACTION inside an open transaction fails as 1568, which is why
the primitive sends it before begin).

## The aborted state (pg) and serialization failures

pg poisons a transaction after any statement error; the connector does
not hide that: the NEXT statement fails as a `ConnectorError` carrying
the pinned SQLSTATE `25P02` (`currentFailedSqlTransaction`,
`PG_SQLSTATE_FAMILIES`), live-asserted. No silent nonsense.

`options.onSerializationFailure` is the retry hook for rerunnable
failures. It fires only for a `ConnectorError` with
`sqlState === '40001'` (the serialization-failure class) after the failed
attempt is fully rolled back; return `true` to rerun the WHOLE callback,
`false` (or no hook) to let the failure surface. The hook receives
`{ attempt, error }` and must cap its own reruns - the connector reruns
as often as the hook approves, never silently.

Per-driver facts (live):

- pg: SERIALIZABLE write-write conflicts raise `40001` at the UPDATE;
  the live suite forces one and retries it to success through the hook.
- MariaDB: forced InnoDB lock-wait cycles (deadlock, vendor code 1213)
  carry SQLSTATE `40001` from the driver; the live suite drives the hook
  through one.
- Oracle: serialization failures surface as vendor code `ORA-08177`
  WITHOUT any SQLSTATE, so by contract the hook never fires there - the
  application catches `vendorCode === 'ORA-08177'` itself. This is
  deliberate honesty, not a gap: synthesizing a SQLSTATE Oracle never
  sent would break the error-model rule that `sqlState` mirrors the
  vendor.

## Transaction error codes (family additions, P5)

Raised as `ConnectorError` (like `vendor-error`, they are contract
codes of the runner/adapter surface, not the five strictness codes of
`CONTRACT_ERROR_CODES`):

| Code | Meaning |
|---|---|
| `unsupported-isolation` | level not in `capabilities.isolationLevels`; refused before the roundtrip |
| `unsupported-savepoint` | `capabilities.savepoints` false; refused before the roundtrip |
| `transactions-unsupported` | the adapter provides no `transactions` primitives |
| `transaction-already-active` | `begin` while this adapter already holds a transaction |
| `no-active-transaction` | savepoint undo/discard without a held transaction |
