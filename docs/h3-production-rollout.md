# H3 coarse-index production rollout procedure

This procedure is staged, operator-controlled, and separate from the Redis Cloud connectivity check. No deployment, Cloud backfill, or cutover was performed for this change.

## Required environment

| Variable | Safe/current value | Purpose |
|---|---:|---|
| `REDIS_URL` | TLS `rediss://` for Redis Cloud; loopback `redis://` only for local development | Redis endpoint; inject through a secret manager and URL-encode special characters. |
| `LOCATION_KEY_PREFIX` | Existing production namespace | Namespaces location state. Do not change during migration. |
| `LOCATION_INDEX_WRITE_COARSE_RESOLUTION` | `0` until the dual-write rollout | Enables writes only after the compatible application is deployed. |
| `LOCATION_INDEX_WRITER_ID` | Unique stable ID per app instance | Writer lease identity; do not reuse across concurrently running replicas. |
| `LOCATION_INDEX_REQUIRED_WRITERS` | Explicit complete instance-ID inventory | Required by migration `start`; source this from the authoritative deployment controller. |
| `LOCATION_SEARCH_COARSE_RESOLUTION` | `0` | Keep coarse search disabled until separately approved. |
| `DISPATCH_STRATEGY` | `legacy` | Preserve the dispatch rollback path. |
| `H3_MIGRATION_REMOTE_AUTHORIZED` | Unset/`false` | Must remain false absent explicit production change approval. |
| `H3_MIGRATION_LOCAL_TESTS_PASSED` | Unset/`false` | One-run operator attestation required by the CLI before any remote migration operation. |

Never put credentials into `.env.example`, source files, command-line arguments visible to other users, or logs. Avoid printing `REDIS_URL`; diagnostics redact credential-bearing Redis URLs. Use a least-privilege TLS-enabled Redis account.

## Stages

1. **Preflight locally.** Run TypeScript checks, location/dispatch/security/acceptance tests, migration tests on disposable local Redis/Valkey, and the isolated real Redis/Mongo integration suites. Run the 2,000-captain urban/sparse benchmarks only with the benchmark's local disposable-target guards enabled. Confirm the results and record the exact commit/build under review.
2. **Verify Redis Cloud capabilities read-only.** On an approved isolated Cloud database, run only the opt-in connectivity compatibility probe. Confirm TLS, `PING`, `SET/GET`, expiry, Lua, reconnect/timeout behavior, `INFO`/`SCAN`, script commands, memory policy/headroom, database limit, and the single-primary topology in the provider console. The probe does not run H3 migration commands.
3. **Inventory writers.** Confirm every active application instance is known; assign each a unique stable `LOCATION_INDEX_WRITER_ID`. Old code cannot register itself, so no rollout can safely infer an omitted legacy writer.
4. **Dual-write deployment.** With `DISPATCH_STRATEGY=legacy` and `LOCATION_SEARCH_COARSE_RESOLUTION=0`, roll out code configured with `LOCATION_INDEX_WRITE_COARSE_RESOLUTION=6`. Wait for every inventory ID to renew its lease in the newly started generation. Do not proceed if any writer is missing or incompatible.
5. **Explicit migration approval.** Obtain a separate approval naming the exact Redis Cloud endpoint, database, key prefix, H3 resolution, and complete writer inventory. Remote migration additionally requires `--authorize-remote`, `H3_MIGRATION_REMOTE_AUTHORIZED=true`, and `H3_MIGRATION_LOCAL_TESTS_PASSED=true`; do not store the authorization switches permanently.
6. **Initialize, start and backfill.** Run the migration commands from [h3-index-migration.md](./h3-index-migration.md) from a controlled operator host. Backfill is bounded and resumable; record `status` output after each batch. Do not use database-wide cleanup commands.
7. **Verify only.** Run full verification. Any mismatch, restart, lease loss, topology error, or resource concern must leave the generation non-READY/DEGRADED. Do not enable coarse reads as a response to a partial verification.
8. **Separate search rollout.** A later change request must authorize setting `LOCATION_SEARCH_COARSE_RESOLUTION=6`. This work leaves it at `0`. Keep `DISPATCH_STRATEGY=legacy` until independent operational approval.

## Stop and rollback

Stop the migration worker if it loses its lease, if Redis `run_id` changes, if the writer inventory changes, or if memory/latency/command budgets are exceeded. The migration utility fences stale workers and preserves the cursor; inspect `status` before resuming.

For rollback, set `LOCATION_SEARCH_COARSE_RESOLUTION=0` and `DISPATCH_STRATEGY=legacy` on every instance, then invoke the migration `rollback` command with a short reason if shared readiness must be revoked immediately. Roll back via a rolling restart as appropriate. Do not run `FLUSHDB`, `FLUSHALL`, or delete location keys. Keep the TLS endpoint and existing fine index intact.

## Current approval state

The current state remains **not authorized for Redis Cloud migration or search cutover**. Only local disposable Redis/Valkey tests and local benchmarks are in scope. Provider capabilities, exact Cloud topology, capacity, and production writer inventory must be independently confirmed before proceeding.
