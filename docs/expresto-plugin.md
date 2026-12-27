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
| `dependsOn` (fail-closed) | Blocked on framework card t_2d87478e (EXPLG): `ctx.registerService` in framework 1.4.0 does not forward `ServiceRegisterOptions` yet. Rather than fake ordering, the plugin **refuses** a `dependsOn` option fail-closed (setup throws, pointing at this page) instead of silently dropping an ordering guarantee. The demo states ordering via docs only until the passthrough lands. |
| `health()` on services | `health()` does a bounded vendor ping (`SELECT 1` / Oracle ping), returns `{ ok, detail }`, never hangs: framework `ops.healthContributorTimeoutMs` is the outer cap, but the adapter must also have an internal query timeout. |
| `LifecycleHook.STARTUP` | Pool is created lazily/eagerly per options; STARTUP hook logs activation with `ctx.name` only (no secrets, no DSN). |
| EventBus | Emit namespaced events (`expresto-db-connector.connected|disconnected|error`) with secret-free payloads; subscribe only to documented `expresto-server.*` events. |
| `registerController` (simple contract) | Optional diagnostics route `/db/health` (opt-in via options), `secure: true`, returns only service statuses - never DSNs, users, passwords or database names. |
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
  The peer is additionally marked **optional** (`peerDependenciesMeta`):
  library-only consumers (the connector without a framework) must not drag in
  the whole server, while framework consumers always have it via their app.
  `npm pack` proves it: the tarball contains no expresto-server file, only the
  peer declaration (`tar -tzf <tgz> | grep -c expresto-server` -> 0).
- Driver packages (`oracledb`, `pg`, `mariadb`) are regular dependencies:
  every adapter is statically linked, "lazy" applies to connection setup
  (pool open), never to install time. Verified against the shipped
  package.json, corrected 2026-12-27 (this line previously claimed optional
  peer deps, which no adapter implementation ever was).
- Dual ESM/CJS exports keep working for the plugin subpath; `types`
  resolve per condition (P0 acceptance pattern).
- No secrets in logs, events, error messages or the diagnostics route:
  password, user, host, connect string and the bare database name are
  scrubbed from every emitted message (the sentinel contract tests in
  `tests/unit/plugin.test.ts` pin this rule).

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

## Status (RP delivered, 2026-12-27)

All five proofs are wired and green:

| Proof | Lives in |
|---|---|
| 1 demo boots a real server | `examples/plugin-demo/` (`npm run demo:setup && npm run demo`); subpath entry proven via CJS `module.exports = setup` and ESM named+default `import` of `expresto-db-connector/plugin` |
| 2 health/services + flip | live suite `tests/integration/plugin.test.ts` (spawns the demo, asserts `/__health`, `/__services`, JWT route 401/200, TCP-path kill flips ok:false bounded with 503 readiness, recovery flips back) |
| 3 SIGTERM + rollback | same suite: SIGTERM exits 0 well inside the F1 budget with the `pool closed` log; wrong password aborts `createServer()` fail-closed, framework rolls the plugin back, cleanup closes the pool, exit non-zero, no secret in any output |
| 4 contract tests | `tests/unit/plugin.test.ts` (28 DB-free tests: fake ctx + fake adapters cover config fail-closed incl. unknown-key typo protection, rollback idempotency in reverse close order, health flip incl. bounded timeout on a hanging probe, redaction of events/logs/health/diagnostics with sentinel secrets incl. the bare database name) |
| 5 docs | this page + README plugin snippet |

Verified framework-1.4.0 findings while implementing (from the shipped
`dist/index.mjs`, not from prose):

- The plugin context hands plugins a **read-only** service view
  (`get/has/list`); there is no `setStatus` passthrough, so plugin
  services keep `status: "starting"` in `/__services` until shutdown.
  The authoritative health signal is `ok`/`checked` (which drives
  `readiness` and the 503), not `status`. Framework follow-up card to
  forward `setStatus` exists; nothing in the connector depends on it.
- The file-based controller loader only picks up `.js`/`.ts` names
  (`.mjs` is ignored); the demo's controllers directory therefore uses
  `ping.controller.js` plus a local `{"type":"module"}` package.json.
- On startup failure the framework runs plugin cleanup **and** the
  service `shutdown()` for services the plugin registered - our
  shutdown is idempotent, so the double safety net is harmless by
  design (proven by the bad-password test).
