---
title: Event hooks and vendorOptions
description: before/after execute and error/warning event hooks plus the vendorOptions passthrough seam. Read for tracing, statistics or vendor escape hatches.
group: Core Concepts
order: 30
full: true
---
# Event Hooks and vendorOptions Passthrough (P1)

Both are core seams from roadmap.md section 4. They keep consumers
(tracing, OpenTelemetry, statistics) and vendor escape hatches outside
the adapter interface, which keeps adapters thin.

## Event hooks

`connection.on(event, listener)` registers a listener and returns an
unsubscribe function. The core emits per execution:

| Event | When | Payload |
|---|---|---|
| `before-execute` | after all strictness checks, immediately before the adapter roundtrip | `maskedSql`, `bindMode`, `bindCount`, `hasOutBinds`, optional `rowCount` (batches only) |
| `after-execute` | after a successful roundtrip | `maskedSql`, `durationMs`, `rowCount` |
| `error` | on contract failures (pre-roundtrip) and on adapter failures (wrapped) | `maskedSql`, `durationMs`, `error` (always a `ConnectorError`) |
| `warning` | contract notices: `out-default-type`, `out-default-size`, `out-binds-emulated`, `extra-binds-ignored` | `code`, `message`, optional `bindName` |

Semantics:

- **Masked SQL:** string literals are replaced by `'…'`; placeholders,
  comments and structure stay readable. Bind **values** never appear in
  any payload (roadmap 4 data protection: values are exported only via
  explicit opt-in). Bind **names** are considered part of the SQL text,
  not of the data.
- **Ordering:** a strictness failure fires `error` without
  `before-execute` (nothing reached the adapter). An adapter failure
  fires `before-execute` then `error`, never `after-execute`.
- **Batches (P6):** `executeMany` fires the same trio per batch
  roundtrip (the `rowByRow` escape hatch fires it per row); its
  `before-execute` carries the batch row count in the optional
  `rowCount`, its `after-execute` the total affected rows.
- **Programming errors** (`TypeError` from argument validation) do not
  fire `error`; they surface the bug directly.
- **Listener exceptions are caught and ignored.** Listeners are
  observers; a broken observer must never break an execution.
- `close()` drops all listeners.

## vendorOptions passthrough

`execute(sql, binds, { vendorOptions })` hands the object to the
adapter **by reference, unfiltered** (roadmap 4, point 7):

- The connector never reads, copies, merges, renames or defaults
  anything inside `vendorOptions`. It never rewrites vendor knobs into
  lowest-common-denominator options; that is what the escape hatch
  exists to avoid.
- The caller's object is not mutated. Mutating it during an in-flight
  execution is the caller's race; the adapter receives whatever it
  holds when it reads.
- Absent `vendorOptions` stay `undefined` (not `{}`), so adapters can
  distinguish "not given" from "given empty".
- Core-owned execution options (`autoCommit`, `extraBinds`) are resolved
  by the core and never travel inside `vendorOptions`.
- `vendorOptions` on **connect** (pool creation, TLS extras,
  `initOracleClient` style calls) arrive with the adapter phases P2-P4
  and follow the same passthrough semantics.

Consumers that need vendor features outside the contract use
`vendorOptions`; if a knob turns out to be needed by all three vendors,
it gets a real contract option instead (roadmap 4 keeps points 1-6
honest this way).
