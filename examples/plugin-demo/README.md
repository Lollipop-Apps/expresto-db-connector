# plugin-demo

Boots a real `expresto-server` via `createServer()` with an **inline
config** and this repository loaded as the plugin through the public
subpath `expresto-db-connector/plugin` (roadmap phase RP, proof 1).

## Prerequisites (from the repository root)

```sh
npm ci
npm run build
npm run demo:setup   # self-link: node_modules/expresto-db-connector -> repo root
```

Export one or more complete database targets (same variables as the
integration harness, see `docs/testing.md`; keep secrets in your secret
store, never in files):

```sh
export DBCONN_PG_HOST=... DBCONN_PG_PORT=5432 DBCONN_PG_USER=dbconn \
       DBCONN_PG_PASSWORD=*** DBCONN_PG_DBNAME=dbconn_test
```

## Run

```sh
npm run demo
```

Every configured driver becomes a lifecycle service (`db`, `db:mariadb`,
`db:oracle`, ...). `eager: true` in the demo config means an unreachable
database aborts startup instead of serving traffic (fail closed).

## Look at

```sh
curl -s localhost:3141/api/__health | jq '.dependencies'   # db: ok + vendor detail
curl -s localhost:3141/api/__services | jq                  # inventory + health per service
curl -s localhost:3141/api/demo/ping                        # file-based controller
# secured plugin diagnostics route (secret printed at startup):
TOKEN=*** -s examples/plugin-demo/sign-demo-token.mjs '<printed-secret>')
curl -s -H "Authorization: Bearer $TOKEN" localhost:3141/api/db/health | jq
```

## Proofs you can drive from here

- **Health flip**: stop the database (or the network path you reach it
  by) and poll `curl -s localhost:3141/api/__health` - the db dependency
  flips to `ok:false` with bounded latency (internal ping budget +
  `ops.healthContributorTimeoutMs`), and back to `ok:true` on recovery.
  `readiness.ready` goes false and the endpoint answers **503** while a
  dependency is down.
- **Clean shutdown**: `kill -TERM <pid>` - pools close, the process
  exits within the framework's 2s F1 budget.
- **Fail-closed rollback**: start once with a wrong `DBCONN_*_PASSWORD`
  - `createServer()` aborts in the STARTUP hook, cleanup closes the
  pools, the process exits non-zero.
