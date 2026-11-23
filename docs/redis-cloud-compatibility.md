# Redis Cloud compatibility and safe rollout

The application keeps `ioredis`. Location and dispatch share the location runtime's client, created from `REDIS_URL`. `rediss://` enables TLS through ioredis. Remote `redis://` endpoints are rejected before connecting; plain `redis://` remains available for loopback development.

## Unencrypted fallback (databases without TLS)

Some plans (for example the Redis Cloud free trial) offer no TLS. For those, set `REDIS_TLS=false`: remote `redis://` is then accepted and a warning is logged at startup. The password and all data then cross the network in clear text, so use this only for development or trials. Production must use a TLS-enabled database (`rediss://`, no `REDIS_TLS=false`). `REDIS_TLS=false` together with a `rediss://` URL is refused as a conflict. Certificate verification is never disabled.

Instead of `REDIS_URL` you can set `REDIS_HOST`, `REDIS_PORT` (default 6379), `REDIS_USERNAME` (default `default`), `REDIS_PASSWORD`, `REDIS_DB` (default 0) and `REDIS_TLS`. `REDIS_URL` takes precedence when both are set.

## Required configuration

| Variable | Purpose |
|---|---|
| `REDIS_URL` | `rediss://<user>:<password>@<host>:<port>/0` for Redis Cloud; URL-encode special characters and use a secret manager in production. Local Redis/Valkey can use `redis://127.0.0.1:<port>/<db>`. |
| `LOCATION_REDIS_COMMAND_TIMEOUT_MS` | Location Redis command timeout in milliseconds; default `1000`. TCP connect timeout is `2000` ms. |
| `LOCATION_KEY_PREFIX` | Location key namespace; default `loc:`. Use distinct prefixes when multiple applications share a database. |
| `DISPATCH_KEY_PREFIX` | Dispatch key namespace; default `dsp:`. |
| `DISPATCH_STRATEGY` | Keep `legacy` during rollout and until coarse-index correctness is established. |
| `LOCATION_SEARCH_COARSE_RESOLUTION` | Keep `0` until the existing location index has been verified/backfilled safely. Do not run a Cloud backfill without local correctness tests and explicit authorization. |

The repository ignores `.env` and `.env.*` (except `.env.example`); do not add real credentials to an example file, CI logs, command output, or Git. Rotate any credential that has been exposed. Never print `REDIS_URL` or an error object that could contain it.

## Compatibility probe

The integration probe is opt-in and uses only `REDIS_URL`, never a database-wide flush. It creates a unique `redis-compat:<pid>:<uuid>:` namespace, verifies PING, temporary SET/GET, expiry, an atomic Lua operation, every location and dispatch Lua script, graceful close/reconnect, and a forced client reconnect. It inspects provider metadata with read-only `INFO` and `CONFIG GET` commands when permitted. Its cleanup scans and deletes only its unique prefix; the test also applies a short expiry as a cleanup fallback.

Run it only against a dedicated test database or an approved isolated Redis Cloud database:

```powershell
$env:REDIS_COMPAT_TEST = '1'
npm run test:redis-compat
```

The test loads `.env` for convenience, but refuses remote plaintext URLs. A Cloud run therefore requires a `rediss://` URL. Do not substitute `TEST_REDIS_URL` or a production application's live database. For local Redis/Valkey, set `REDIS_URL` to a disposable local database before running the probe.

The probe does not run H3 backfill and does not change `DISPATCH_STRATEGY` or the coarse-index resolution. A `cluster_enabled:1` result is a hard failure: current Lua scripts derive keys dynamically and require a single Redis primary, not Redis Cluster. If provider metadata is restricted, the topology/memory-policy fields are reported as unknown/unavailable and must be confirmed in Redis Cloud before production use.

## Provider and deployment checks

Before deploying, confirm in the Redis Cloud console:

1. The endpoint is a single-primary, non-Cluster database. The app does not use `ioredis.Cluster`; dynamic keys in its Lua scripts are not hash-slot safe.
2. The database plan has enough memory, client connections, and logical-database support for the selected `/0` URL. Confirm whether `INFO`, `CONFIG GET`, `EVAL`, and `EVALSHA` are permitted by the plan and ACL.
3. Review the configured max-memory policy. Avoid silent eviction of location/index keys; size capacity and alerts so the database does not reach its memory limit. A full database may reject writes.
4. Confirm expiry behavior and script support with the opt-in probe. The app uses `PEXPIRE`, `PERSIST`, Lua, and `EVALSHA` with ioredis fallback to `EVAL` after a script cache miss.
5. Keep TLS certificate verification enabled. Provision a least-privilege Redis user and inject credentials through the deployment secret manager; do not put secrets in container images, source control, or build logs.

Roll out the connection change separately from the H3 index migration. Start with `DISPATCH_STRATEGY=legacy` and `LOCATION_SEARCH_COARSE_RESOLUTION=0`; monitor connection errors, reconnects, command timeouts, memory, and Redis write failures. Only consider enabling coarse search after existing fine-only records have a locally tested migration/backfill plan and the production index has been verified. This compatibility probe is not a backfill.

## Rollback

Set `DISPATCH_STRATEGY=legacy` and `LOCATION_SEARCH_COARSE_RESOLUTION=0` on every application instance, then perform a rolling restart. Do not flush Redis or delete existing location keys as part of rollback. Keep the Redis connection on `rediss://`; rollback changes dispatch/search behavior, not transport security.
