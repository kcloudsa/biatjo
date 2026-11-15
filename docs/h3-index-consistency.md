# H3 index consistency and dispatch safety

The migration treats the fine index as authoritative. Coarse membership is usable only when the shared `loc:index:state` record is `READY`, `readyGeneration` matches the active generation, the Redis `run_id` is unchanged, and each required writer has a live protocol-compatible lease.

## Atomic write and cleanup behavior

Location Lua writes compare the current generation and this instance's writer lease before adding coarse membership. Fine-cell, driver-hash, seen-set, session, and generation-specific coarse updates remain atomic. Online updates, duty-off, last-session removal, stale/offline sweeps, and cell moves remove membership using the hash's stored `igen`; they cannot remove another generation's membership accidentally.

The backfill reads each record's version, fine cell, receive time, duty/index state, and fine-set membership, then applies the coarse membership only if those values still match inside Lua. Concurrent location updates either win before the comparison (causing the stale backfill item to be skipped) or after it (and atomically update the coarse generation). Replaying a page is safe. Progress writes and every record write require the current migration lease owner and generation.

Verification scans driver records, every fine set, and every active-generation coarse set. It checks eligible records have the correct parent cell and both memberships, and that set members still point back to the matching driver record. Any mismatch prevents `READY`; verification failure fences the generation into `DEGRADED`. Stale online records are excluded by the configured freshness horizon and by query-side receive-time filtering.

## Search completeness

H3 cover generation remains conservative and exact-distance filtering still uses great-circle distance. A coarse read is checked both before planning and atomically by the Redis read script against generation state and all required writer leases; readiness is checked again after a coarse search. If readiness changes, the read returns unsafe and `findNearby` reports `complete=false` with `index_unavailable`.

The dispatcher's MongoDB snapshot fallback is useful for partial candidates but is not proof of complete live coverage. Therefore a failed or incomplete index search may still produce offers from candidates found, but it must not emit `trip:no_drivers`. It ends as `trip:search_incomplete` unless a later complete search covers the required radius.

The single-primary Redis requirement is intentional. The Lua scripts use dynamically derived location set keys; the current code does not claim Redis Cluster compatibility. Redis Cloud topology and ACL support must be verified against the actual provisioned plan before any production rollout.

## Rollback

1. Set `LOCATION_SEARCH_COARSE_RESOLUTION=0` on all application instances and retain `DISPATCH_STRATEGY=legacy`.
2. Invoke the migration utility's `rollback` command (or set the shared phase to `DEGRADED` through the approved operator path) to revoke shared readiness.
3. Confirm H3 searches remain fine-only/incomplete when their fine budget is exceeded; do not treat an incomplete result as no drivers.
4. Keep Redis keys intact. Do not flush the database or delete an old generation during rollback.
5. Investigate the recorded generation, writer inventory, and verification reason before creating a new generation.
