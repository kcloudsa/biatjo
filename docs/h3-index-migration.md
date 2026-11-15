# Versioned H3 coarse-index migration

The fine H3 index remains the source of truth for location search. Coarse cells are an optional acceleration index, stored separately per migration generation. The defaults remain safe: `LOCATION_INDEX_WRITE_COARSE_RESOLUTION=0` and `LOCATION_SEARCH_COARSE_RESOLUTION=0`.

## Redis data model

For prefix `loc:`:

- `loc:d:<captainId>` retains its existing fields and adds `pcell` and `igen` for the coarse membership actually written.
- `loc:c:<fineCell>` is the existing fine index.
- `loc:p:<generation>:<coarseCell>` is a generation-specific coarse set. Older `loc:p:<cell>` memberships are not searched by the new reader.
- `loc:index:state` stores the migration phase, generation, coarse resolution, Redis `run_id`, required writer IDs, cursor, progress, and readiness marker.
- `loc:index:writer:<writerId>` is a short-lived compatible-writer lease.
- `loc:index:migration:lock` is the fenced lease for the backfill/verification worker.

The migration phases are:

1. `FINE_ONLY`: coarse writes and reads are disabled.
2. `DUAL_WRITE`: compatible live writers begin writing the active generation; search remains fine-only.
3. `BACKFILLING`: a resumable SCAN worker fills generation-specific memberships.
4. `VERIFYING`: full driver-record and fine/coarse set consistency checks run while live dual writes continue.
5. `READY`: coarse reads require matching generation, Redis identity, protocol version, and every required writer lease. The read Lua script repeats the phase and lease check atomically.
6. `DEGRADED`: readiness is revoked; reads fail closed to fine-only and incomplete searches cannot claim `trip:no_drivers`.

Starting a new generation does not delete old Redis data. Rollback marks the generation `DEGRADED`; it does not flush Redis or remove location keys.

## Migration commands

The utility does not run as part of application startup. It uses `REDIS_URL`, `LOCATION_KEY_PREFIX`, and `LOCATION_STALE_AFTER_MS`, and never invokes `FLUSHDB`, `FLUSHALL`, or an unscoped delete.

```powershell
npm run h3-index:migrate -- status
npm run h3-index:migrate -- initialize
npm run h3-index:migrate -- start 6
npm run h3-index:migrate -- backfill 250
npm run h3-index:migrate -- verify
npm run h3-index:migrate -- rollback operator_rollback
```

`start` requires `LOCATION_INDEX_REQUIRED_WRITERS` to contain the authoritative comma-separated writer-ID inventory. `backfill` processes a bounded SCAN page and persists its cursor; rerun it until `backfillDone` is true. `verify` publishes `READY` only if all checks pass. Use `status` to inspect progress. Re-running `backfill` after completion is rejected. An expired worker lease can be reacquired; every write and cursor update is fenced by its owner token and generation.

The command refuses remote Redis by default. A remote operation requires `--authorize-remote`, `H3_MIGRATION_REMOTE_AUTHORIZED=true`, and the explicit operator attestation `H3_MIGRATION_LOCAL_TESTS_PASSED=true`. Those controls do not replace the required change approval. **Do not set them or run `start`, `backfill`, or `verify` against Redis Cloud until local correctness tests have passed and the operator has explicitly authorized the specific Cloud migration.** The current task did not authorize or run a Cloud migration.

## Preconditions and limits

- Keep `DISPATCH_STRATEGY=legacy` and `LOCATION_SEARCH_COARSE_RESOLUTION=0` throughout the migration and until a separate rollout approval.
- Deploy all compatible writer binaries with a unique, stable `LOCATION_INDEX_WRITER_ID` per instance and `LOCATION_INDEX_WRITE_COARSE_RESOLUTION=6`; wait for every required writer lease to advertise the new generation before backfill.
- The required-writer list must come from an authoritative deployment inventory. Old binaries do not register protocol leases; an omitted old writer cannot be detected by application code.
- The migration verifies single-primary topology (`cluster_enabled:0`), Redis server identity, and `maxmemory-policy=noeviction`. Redis Cluster is unsupported because the Lua scripts derive multiple keys and are not hash-slot tagged.
- Confirm Redis Cloud memory capacity/headroom, ACL permissions for `INFO`, `SCAN`, `EVAL`/`EVALSHA`, sets, hashes, sorted sets, `PEXPIRE`, and TTL persistence in the provider console. A deployment that hides or restricts required capabilities fails closed or must remain unapproved.
- Use a dedicated test database or unique namespace for tests. Never use a shared database-wide cleanup operation.

`LOCATION_SEARCH_COARSE_RESOLUTION` is independent of the write setting. Enabling writes alone does not enable coarse reads. `READY` does not change application config automatically.
