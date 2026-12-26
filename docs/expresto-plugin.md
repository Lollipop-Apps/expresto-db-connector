---
title: expresto reference plugin
description: Contract mapping that makes this package the showcase expresto plugin - subpath export, peerDependency rule, service/health/cleanup obligations, acceptance proofs. Read before touching plugin packaging or roadmap phase RP.
group: expresto Integration
order: 10
full: true
---
# expresto reference plugin contract

Goal (roadmap phase RP): `expresto-db-connector` must be the
showcase plugin for the expresto framework - the code people read when
they ask "how does a real expresto plugin look?". Everything below is
verified against `expresto/docs/plugin-system.md` and
`docs/service-registry.md` at framework 1.4.0, not guessed.

## Contract mapping (framework feature -> our obligation)

| Framework contract point | Connector obligation |
|---|---|
| `config.plugins[] {name, module, enabled, options}` | Ship a stable module specifier: `expresto-db-connector/plugin` (subpath export), plus a path usable as `module` value. |
| Default-exported `ExprestoPlugin(ctx)` | Default export `dbConnectorPlugin(ctx)`; CJS consumers get the `export =` shape documented per `controllers.md` "Module Export Shape". |
| `ctx.options` opaque JSON | Typed `DbPluginOptions` (driver, targets/pool, TLS mode, env fallback `DBCONN_<DRIVER>_*`). Missing/invalid config -> throw in setup (fail-closed aborts startup, per load-order rules). |
| `ctx.registerService(name, instance)` | Register one lifecycle service per configured target (`db`, `db:reporting`, ...). Instance exposes `shutdown()` that closes the pool idempotently with a hard cap (framework F1 shutdown hygiene). |
| `dependsOn` (fail-closed) | Optional `dependsOn` passthrough from options so ordering vs other services is demonstrable; unknown dep -> registration fails, startup aborts. Blocked on framework card t_2d87478e (EXPLG): `ctx.registerService` in framework 1.4.0 does not forward `ServiceRegisterOptions` yet - until that lands, the demo plugin states ordering via docs only. |
| `health()` on services | `health()` does a bounded vendor ping (`SELECT 1` / Oracle ping), returns `{ ok, detail }`, never hangs: framework `ops.healthContributorTimeoutMs` is the outer cap, but the adapter must also have an internal query timeout. |
| `LifecycleHook.STARTUP` | Pool is created lazily/eagerly per options; STARTUP hook logs activation with `ctx.name` only (no secrets, no DSN). |
| EventBus | Emit namespaced events (`expresto-db-connector.connected|disconnected|error`) with secret-free payloads; subscribe only to documented `expresto-server.*` events. |
| `registerController` (simple contract) | Optional diagnostics route `/db/health` (opt-in via options), `secure: true`, returns only service statuses - never DSNs, users or passwords. |
| Cleanup return (rollback) | Setup returns an idempotent cleanup that releases partially-built pools; verified by a startup-failure test (bad password -> abort, no open handles). |
| SemVer expectations | The plugin entry, options type and event names are public API; follow the framework's documented contract surface, nothing internal. |

## Packaging rules

- `expresto-server` is a **peerDependency** (`>=1.4.0`), never bundled;
  types imported from `expresto-server` only. Decision 2026-12-25: no separate
  contracts package - the edge is one-way (the framework loads plugins only via
  runtime `import()` from config, never imports them at compile time), the
  contract types are SemVer-protected public API of the framework itself, and a
  split package would buy a second publish cycle plus version-alignment matrix
  for nothing. Compatibility mechanism is the peerDependency range alone (Thomas'
  call 2026-12-25); no extra CI compatibility matrix. The peer floor rises to
  the first release containing the dependsOn passthrough once PR #20 merges.
- Driver packages (`oracledb`, `pg`, `mariadb`) stay optional peer deps
  per adapter, resolved lazily (roadmap capabilities model).
- Dual ESM/CJS exports keep working for the plugin subpath; `types`
  resolve per condition (P0 acceptance pattern).
- No secrets in logs, events, error messages or the diagnostics route
  (roadmap P11 redaction rules apply to plugin output too).

## Proof it "taugt" (acceptance for phase RP)

1. `examples/plugin-demo/` in this repo boots a real expresto server
   via `createServer()` with inline config and this plugin enabled.
2. `/__health` and `/__services` show the db service `ok` with vendor
   detail; killing the container flips it to `ok:false` with bounded
   latency (no hang), recovery flips it back.
3. SIGTERM shutdown: pool closed, no open handles, exit within the F1
   budget; startup with a wrong password aborts and leaves no handles
   (rollback cleanup proven).
4. Contract tests cover: happy path, fail-closed config, rollback,
   health flip, secret redaction in all emitted events and logs.
5. Docs: this file + a copy-paste `plugins[]` JSON snippet in README.
