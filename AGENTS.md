# AGENTS.md — working on expresto-db-connector

Rules for coding agents changing this repository. For *using* the library,
read [llms.txt](llms.txt) (index) or [llms-full.txt](llms-full.txt)
(everything in one load) instead — this file is about the repo itself.

## What this is

A JDBC-style standardized relational DB connector for Node.js: one stable
execute contract (`docs/contract.md`) on top of each vendor driver
(node-oracledb, mariadb; pg in P4). The core owns bind rules, strictness
checks, the error family, capabilities and events; adapters only map the
normalized request onto the vendor surface and nothing else.
The package is also the designated **reference plugin** for the expresto
framework (phase RP, `docs/expresto-plugin.md`).

## Commands

| Task | Command |
|---|---|
| Build (ESM+CJS dual output) | `npm run build` |
| Typecheck | `npm run typecheck` |
| Lint | `npm run lint` |
| All tests | `npm test` (green **without any database**) |
| Regenerate agent docs | `npm run docs:llms` |
| Check agent docs fresh | `npm run docs:llms:check` |

CI (GitHub Actions, Node 20/24/26) runs lint, build and unit tests.
Full local gate before pushing: `npm run build && npm run lint && npm test && npm run docs:llms:check`.

## Subsystem → doc map

| Touch this | Read this |
|---|---|
| `src/types.ts`, `connection.ts`, `bind-*.ts`, `errors.ts` (core) | `docs/contract.md`, `docs/capabilities.md` |
| `src/events.ts` | `docs/events-and-vendor-options.md` |
| `src/adapters/oracle*.ts` | `docs/adapters-oracle.md` |
| `src/adapters/mariadb*.ts` | `docs/adapters-mariadb.md` |
| pg adapter (P4, in progress) | `docs/contract.md` first — the contract binds |
| Plugin entry / packaging | `docs/expresto-plugin.md` |
| Anything in `tests/` | `docs/testing.md`, `docs/test-data-model.md` |
| Planning / scope questions | `roadmap.md` |

## Hard rules

1. **The contract is binding.** `docs/contract.md` + `roadmap.md` sections 3/4
   define behavior; changing contract-visible behavior requires updating doc,
   roadmap and tests in the same change — never code-only.
2. **Tests stay green without a database.** Integration suites skip cleanly when
   their `DBCONN_*` target is not configured; never make `npm test` require a
   live DB. A run against stubs or skipped suites is reported as
   "stub-only/no live coverage", never as live coverage.
3. **No secrets anywhere in the repo.** DB passwords come from `DBCONN_*`
   env vars injected by the runner. Never commit credentials, DSNs with
   passwords, or host-specific infrastructure details (hostnames, SSH routes,
   internal paths) into docs, test names or fixtures.
4. **Docs duty.** Every `docs/*.md` page carries frontmatter
   (`title`, `description`, `group`, `order`, `full`) and `llms.txt` /
   `llms-full.txt` are regenerated after the last doc/README edit
   (`npm run docs:llms`). The freshness + link gate lives in
   `tests/unit/agent-docs.test.ts`.
5. **Git hygiene.** One branch per task, cut from a fresh `origin/main`
   (`git fetch origin main:main`; prove the base with `git merge-base`
   against `refs/remotes/origin/main`, never a local ref). Never amend or
   force-push already-pushed commits — add follow-up commits. Agents commit
   under their own identity, never the user's.
6. **Vendor leakage is a bug.** Consumers must not need vendor types to use
   the connector; vendor specifics travel only through `vendorOptions`
   passthrough and the capability model.

## Open cross-repo dependencies

- The expresto plugin subpath (`expresto-db-connector/plugin`) is gated on the
  framework's `dependsOn` passthrough (expresto PR #20 / card t_2d87478e);
  until it lands, ordering is docs-only — see `docs/expresto-plugin.md`.
- The pg adapter (P4) is open on its own branch; the frontmatter gate will
  require frontmatter on any doc page it adds.
