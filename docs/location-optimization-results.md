# Location tracking optimization — results (Step 2)

Scope: captain location ingest, the in-memory location store, the H3 spatial index, presence, persistence and the Socket.IO location events. Dispatch, order distribution and the trip lifecycle are **not changed** in this step; that is Step 3.
Findings referenced: [location-audit.md](location-audit.md) (LOC-\*), [realtime-audit.md](realtime-audit.md) (RT-\*).

All numbers below were measured on one Windows 11 machine (12 cores, 16 GB, Node 22.17), with the load generator, server, MongoDB and Redis (Valkey 9.0.3 in WSL2) on the same host. Treat them as relative before/after evidence, not production capacity. Re-run the benchmarks on the Linux production host before relying on absolute values.

---

## 1. Summary

| | Before (`e8612c5`) | After |
|---|---|---|
| 2,000 captains, GPS every 3 s | **Collapsed:** 0 location acks within 5 s, loop lag p99 3.7 s | 665 updates/s, 0 errors, ack p50 5 ms / p99 242 ms |
| 2,000 captains, GPS every 1 s | **Collapsed:** 93% timeouts, server RSS 1.56 GB | 1,983 updates/s, 0 errors, ack p50 23 ms / p99 284 ms |
| 500 captains, GPS every 3 s | **Collapsed:** 98% timeouts, loop lag p50 510 ms | ack p50 2.4 ms / p99 14.8 ms, server CPU 2.1% |
| MongoDB writes per GPS packet | 2–3 (plus `$push` of every point) | **0** (batched snapshot every 30 s; trip breadcrumb sampled every 10 s) |
| Who receives an idle captain's position | **Every connected socket** | Nobody (the ack carries it); legacy behaviour available behind a flag |
| Captain disconnects | Stays `online` and searchable forever | Removed from the index when its last session ends; offline after 10 min of silence |
| Nearby search | Up to 100 sequential `$near` queries | H3 cells in Redis, exact distance filter, 100% recall vs brute force |

## 2. The pipeline now

```
Mobile GPS ─► Socket.IO 'driver:location' / 'trip:location'
   │  socketHandlers.ts   identity from socket.data (token / user:identify), must be a driver,
   │                      payload ids must match the socket user
   ▼
LocationService.ingest()
   │  1 per-captain token bucket (2/s, burst 5)              → RATE_LIMITED
   │  2 per-captain coalescing: one update in flight, only the newest waiting packet kept → SUPERSEDED
   │  3 global in-flight cap (5,000)                          → OVERLOADED
   │  4 validation: finite, in range, ts age ≤ 2 min, seq integer → INVALID_* / TIMESTAMP_TOO_OLD
   │  5 trip:location only: "is this my active trip?" cached 15 s (1 MongoDB read per trip per 15 s)
   ▼
Store.update()  ── Redis Lua, one round-trip, atomic:
   │  ordering (seq within a session, else device ts) → DUPLICATE / STALE
   │  plausibility (> 150 m and > 70 m/s; accepted on the 3rd consecutive fix) → IMPLAUSIBLE
   │  write hash, move H3 cell membership, heartbeat session + "seen" index
   ▼
after the ack (never awaited by the hot path)
   ├─ snapshot persister: latest fix per captain, bulkWrite every 30 s (conditional: never moves backwards)
   ├─ trip room: 'trip:location:update' ≤ 1 per 900 ms per trip, slim payload
   └─ trip history: lastDriverLocation + sampled breadcrumb every 10 s, capped at 5,000 points ($slice)
```

Background, every 10 s on every instance (safe concurrently: the sweep is one atomic script):
- Captains silent for 30 s are removed from the spatial index but stay on duty.
- Captains silent for 10 min are set offline in Redis and MongoDB.
- Expired rate-limit and cache entries are pruned.

### Files

| File | Role |
|---|---|
| [src/location/LocationService.ts](../src/location/LocationService.ts) | Ingest pipeline, duty changes, sweeper, emits |
| [src/location/store/RedisLocationStore.ts](../src/location/store/RedisLocationStore.ts), [redisScripts.ts](../src/location/store/redisScripts.ts) | Shared store (Lua scripts) |
| [src/location/store/MemoryLocationStore.ts](../src/location/store/MemoryLocationStore.ts) | Same contract in process memory (no `REDIS_URL`; single instance only) |
| [src/location/geo.ts](../src/location/geo.ts), [nearbySearch.ts](../src/location/nearbySearch.ts) | H3 covering, expanding search, exact distance |
| [src/location/ordering.ts](../src/location/ordering.ts), [validation.ts](../src/location/validation.ts) | Ordering/plausibility rules, payload validation |
| [src/location/persister.ts](../src/location/persister.ts), [sink.ts](../src/location/sink.ts) | Coalesced MongoDB writes (the only MongoDB access) |
| [src/location/bounded.ts](../src/location/bounded.ts), [metrics.ts](../src/location/metrics.ts), [metricsRoute.ts](../src/location/metricsRoute.ts) | Bounded maps, token bucket, metrics, `GET /api/location/metrics` |
| [src/location/config.ts](../src/location/config.ts), [runtime.ts](../src/location/runtime.ts), [socketHandlers.ts](../src/location/socketHandlers.ts) | Configuration, wiring, Socket.IO bindings |

Existing files changed:
- [Utils/SocketIO.ts](../Utils/SocketIO.ts): creates the runtime and closes it with the HTTP server. It also cleans the `Rooms.ts` registry on `disconnecting`, fixing the RT-04 leak.
- [src/SocketEvent/Driver.ts](../src/SocketEvent/Driver.ts): now delegates to the location module.
- [src/SocketEvent/Trip.ts](../src/SocketEvent/Trip.ts): the old `trip:location` handler is removed.
- [src/app.ts](../src/app.ts): mounts the metrics route.
- [package.json](../package.json): adds `h3-js@4.5.0` and `ioredis@5.9.3`.

## 3. Location record and states

Redis hash `loc:d:<captainId>`:

| Field | Meaning |
|---|---|
| `lat`, `lng`, `cell` | Position and H3 cell (res 9) |
| `ts` | `lastUpdateAt`: device time of the fix (clamped to server time + 30 s), or server time when the app sends no `ts` |
| `rts` | `serverReceivedAt` |
| `seq`, `sid` | Client sequence and the session (`instanceId:socketId`) that sent it |
| `ver` | Version, incremented per accepted write |
| `duty` | `online` / `offline` (the captain's switch) |
| `avail` | `available` / `reserved` / `on_trip` |
| `idx` | Currently a member of its cell set |
| `rej` | Consecutive implausible fixes |

Other keys:
- `loc:c:<cell>`: set of captain ids in that cell.
- `loc:s:<captainId>`: sorted set of live sessions, scored by last fix.
- `loc:seen`: sorted set of on-duty captains, scored by last fix.

Presence is derived, never a flag that can go stale:
- **connected:** on duty with a fix in the last 30 s. Searchable.
- **stale:** on duty, but no live session or no recent fix. Not searchable.
- **offline:** duty off.

Disconnecting a socket only ends that session. The captain leaves the index when **no** live session remains on **any** instance, and duty is never changed by a disconnect. Tests cover two sockets on one instance and sessions spread across two instances.

> **Not yet wired:** nothing calls `setAvailability()` yet, so every on-duty captain is `available`. Step 3 (dispatch and lifecycle) must set `reserved` / `on_trip` on accept, start and complete.

## 4. H3 resolution choice

`bench/location/h3Resolution.bench.ts`, real Redis store, 2,000 captains, 500 random pickups per case. Each case also ran 10 rounds of movement at 1 fix/s and 10 m/s. Urban is a normal distribution around the centre (σ = 1.5 km, 3 km search radius). Suburban is uniform over a 25 km disc (10 km search radius).

| Res | Distribution | Nearest-20 p50 / p95 / p99 (ms) | Cells read (p50) | Captains scanned (p50) | Full-radius p50 / p99 (ms) | Recall (nearest-20) | Full-radius exact match | Fixes that changed cell | Index memory |
|---|---|---|---|---|---|---|---|---|---|
| 8 | urban | 10.9 / 18.9 / 25.7 | 19 | 978 | 21.1 / 55.1 | 100% | 100% | 1.4% | 19 KB |
| 8 | suburban | 5.2 / 10.4 / 15.9 | 169 | 134 | 7.4 / 16.8 | 100% | 100% | 1.3% | 92 KB |
| **9** | urban | **5.6 / 9.6 / 13.0** | 61 | 464 | 18.0 / 43.2 | 100% | 100% | 3.6% | 37 KB |
| **9** | suburban | **7.1 / 13.5 / 17.5** | 919 | 104 | 21.9 / 48.4 | 100% | 100% | 3.5% | 119 KB |
| 10 | urban | 3.5 / 8.3 / 12.1 | 169 | 216 | 23.6 / 54.1 | 100% | 100% | 9.2% | 86 KB |
| 10 | suburban | 19.0 / 36.4 / 52.7 | 5,419 | 88 | 103.3 / 234.1 | 100% | 100% | 8.9% | 124 KB |

Driver hashes take about 438 KB for 2,000 captains at every resolution. Search latency includes one Redis round-trip per expansion step through WSL2's localhost relay.

**Decision: resolution 9** (`LOCATION_H3_RESOLUTION`, default 9).
- Res 8 puts about 1,000 urban captains into the handful of cells around a pickup, so every search scans them all.
- Res 10 needs thousands of cells for suburban radii.
- Res 9 has the lowest worst-case p99 across both distributions, for nearest-k (17.5 ms) and full radius (48 ms).

At every resolution, memory is negligible and cell moves cost nothing extra: they happen inside the same Lua call.

**Completeness.** `coveringK()` chooses the grid-disk radius from the local cell size, with a 1.25 safety factor for size variation. The value was verified empirically: 1.1 misses points near pentagons and at high latitude, while 1.25 passed 1,600 samples per case. Every candidate is then filtered by exact great-circle distance. `tests/location/geo.test.ts` checks that every point inside the radius falls in a covered cell, for resolutions 8–10 and radii from 300 m to 10 km. The test cases cover:
- query points on a cell vertex
- the equator
- latitude 60°N
- the antimeridian
- next to a pentagon (where `gridDisk` returns 6 cells, not 7)

The nearest H3 cell is never assumed to contain the nearest captain. Expansion stops only once `limit` captains lie inside an area already fully covered. Distances are straight-line metres, not road distance or ETA.

## 5. Load benchmark (Socket.IO end to end)

`bench/location/load.bench.ts` starts the real `setupSocket` in a separate process. Clients connect with access tokens, and every captain sends `driver:online` and then GPS with `ts` and `seq`. 10% of captains are on running trips and send `trip:location` to a connected rider. The "before" runs use a git worktree of `e8612c5` (unmodified `HEAD`) and the same harness. Measured window: 60 s after 10 s of warm-up (30 s for before @ 1 s).

| Metric | Before, 2,000 @ 3 s | **After, 2,000 @ 3 s** | Before, 2,000 @ 1 s | **After, 2,000 @ 1 s** | Before, 500 @ 3 s | **After, 500 @ 3 s** |
|---|---|---|---|---|---|---|
| Location packets sent/s | 666 | 665 | 1,963 | 1,983 | 167 | 166 |
| Acked OK/s | **0** | 665 | **0** | 1,983 | **0** | 166 |
| Ack timeouts (> 5 s) | 39,974 | 0 | 54,896 | 0 | 6,549 | 0 |
| `driver:online` failures | 1,946 / 2,000 | 0 | 1,949 / 2,000 | 0 | 263 / 500 | 0 |
| Ack latency p50 / p95 / p99 (ms) | — | 5.2 / 41 / 242 | — | 22.8 / 140 / 284 | — | 2.4 / 5.8 / 14.8 |
| Server-side processing p50 / p95 / p99 (ms) | — | 3 / 17 / 120 | — | 10 / 64 / 134 | — | 1 / 4 / 8 |
| Frames received by all clients/s | 30,500 | 133 | 22,486 | 392 | 29,227 | 32 |
| Server CPU (1 core = 100%) | 17% | 12% | 12% | 28% | 10.5% | 2.1% |
| Server RSS / heap (MB) | 958 / 180 | 287 / 173 | 1,562 / 1,408 | 459 / 336 | 461 / 159 | 151 / 67 |
| Event-loop lag p50 / p99 / max (ms) | 229 / 3,727 / 4,319 | 0.06 / 27 / 193 | 30 / 651 / 1,092 | 0.5 / 71 / 162 | 510 / 4,585 / 4,585 | 0.06 / 1.7 / 15 |
| GC pauses: count / total / max (ms) | 612 / 2,843 / 18.7 | 115 / 487 / 14.4 | 516 / 2,085 / 10.9 | 264 / 1,250 / 19.1 | 282 / 847 / 9.2 | 47 / 133 / 27.4 |
| MongoDB ops/s (query, update, command) | 162, 0, 94.5 | 13.4, 83.3, 1.0 | 764, 0, 29.4 | 13.7, 91.1, 1.3 | 77, 0, 62 | 3.7, 17.5, 0.7 |
| Redis commands/s | — | 4,725 | — | 13,973 | — | 1,182 |
| Dropped or degraded updates | — | 0 | — | 0 | — | 0 |
| Load-generator CPU | 9.7% | 5.8% | 6.7% | 14.2% | 8.5% | 1.1% |

How to read this:
- **"Before" fails at every load tested here.** The cause is the O(N²) broadcast (LOC-01): each idle fix is serialized and written to every socket, so the loop stays busy and acks queue for seconds. Low CPU on the old server is a symptom of that collapse, not of efficiency. Its MongoDB numbers are also throttled by the collapse. `findOneAndUpdate` is counted under `command`, and the code needs 2–3 operations per packet.
- **After:** MongoDB traffic is fixed by design and independent of the GPS rate:
  - 2,000 snapshot updates per 30 s (≈ 67/s)
  - sampled breadcrumbs (≈ 20/s for 200 trips)
  - trip authorization reads (≈ 13/s)
- **Redis:** `total_commands_processed` counts the commands *inside* each Lua script, about 7 per update. The network cost is **one round-trip (`EVALSHA`) per fix**, auto-pipelined.
- **Ack latency** is measured at the client, so it includes the load generator's own event loop.

### Remaining tail and how it was diagnosed

A CPU profile at 1 s (`PROFILE_OUT=… load.bench.ts`) showed no periodic job behind the long stalls:
- The snapshot flush blocks the loop for at most 14–21 ms after warm-up (`bench/location/flush.micro.ts`).
- GC max pause is 19 ms.
- The 100–190 ms stalls are microtask bursts. Auto-pipelining returns hundreds of Redis replies in one read, and each continuation then performs a synchronous `writev` for its ack. Socket writes made up 37% of stall time, and Socket.IO encoding most of the rest.

Two changes came out of this profiling:
1. **The self-echo was removed** (`LOCATION_SELF_ECHO`, default off). Before, every idle fix was also emitted as `driver:location:update` to the captain's own `user:<id>` room, which doubled the writes. Effect at 1 s: ack p50 57 → 23 ms, p99 500 → 284 ms, CPU 42% → 28%.
2. **The Redis command timeout went from 300 ms to 1,000 ms.** A stall longer than 300 ms made ioredis time out commands whose replies had already arrived but weren't read yet: 27 false "degraded" updates per minute. Effect: degraded went 27 → 0. A dead connection still fails immediately, because the offline queue is disabled.

Per-socket `writev` is expensive on Windows. If the p99 tail matters on the Linux production host, the next steps are two instances behind the Redis adapter (proposal Phase 3) and only after that uWebSockets.js. Measure first.

## 6. Disk I/O and durability

| Source | Before | After |
|---|---|---|
| MongoDB writes per GPS packet | 2–3 + unbounded `$push` (2dsphere rewrite on each) | 0 |
| MongoDB location writes in total | ≈ 2× the GPS rate | ≈ 67/s snapshots (2,000 captains / 30 s) + ≈ 20/s sampled trip points, **independent of the GPS interval** |
| Filesystem calls in location code | none | none (grep: no `fs` in `src/location`) |
| Synchronous stdout logging | one `logger.info` per packet (LOC-12) | none on the hot path |
| `Trip.allLocations` | Unbounded, re-sent in full on every packet | Sampled every 10 s, capped at 5,000 points, never emitted |

**Redis persistence:** `bench/location/redisPersistence.bench.ts`, 2,000 captains at 1 Hz, 30 s.

| Valkey 9 config | Updates/s | Update p50 / p95 / p99 / max (ms) | AOF growth | Delayed fsyncs |
|---|---|---|---|---|
| `appendonly yes`, `appendfsync everysec` | 1,884 | 3.0 / 6.5 / 9.2 / 20.2 | 0.9 MB/s (rewritten down to the ≈ 1.2 MB dataset) | 0 |
| no persistence | 1,884 | 2.7 / 5.3 / 6.9 / 11.9 | — | — |

AOF `everysec` costs about 2 ms at p99 on this host. Recommendation:
- **Location-only Redis:** persistence is optional. After a Redis restart, every captain's record is rebuilt from `Driver.online` on its next fix (`hydrate()`, at most one MongoDB read per captain), so data loss is bounded by one GPS interval.
- **Redis that also holds dispatch locks or offers later (Step 3):** use AOF `everysec`. The measured overhead is small. Re-run the benchmark on the production host's disk.

**Durability contract (please confirm with product):**
- **Current position:** may be lost on a Redis or process crash; recovered within one GPS interval.
- **`Driver.lastLocation` in MongoDB:** at most 30 s old (`LOCATION_PERSIST_INTERVAL_MS`). On a process crash, at most one interval of snapshots is lost.
- **Trip route history:** one point per 10 s (`LOCATION_TRIP_HISTORY=off|sampled|all`, `LOCATION_TRIP_HISTORY_SAMPLE_MS`, `LOCATION_TRIP_HISTORY_MAX_POINTS`).
- **Retention:** offline captains' Redis records expire after 24 h (`LOCATION_OFFLINE_RETENTION_MS`). MongoDB keeps history as before.

## 7. Memory and cleanup audit

| Structure | Bound / cleanup |
|---|---|
| Per-captain rate buckets | `BoundedMap` capped at `LOCATION_MAX_TRACKED_CAPTAINS` (50,000); idle buckets pruned by the sweeper |
| Per-captain in-flight slot | Exists only while an update runs; deleted in `finally`; at most one waiting packet per captain |
| Waiting promises | Superseded packets are resolved immediately (`SUPERSEDED`); total in flight capped (`OVERLOADED`) |
| Trip auth / emit / history caches | `BoundedMap` with TTL, pruned every sweep |
| Snapshot buffer | One entry per captain (newer replaces older); kept on MongoDB failure without growing |
| Redis cell sets | `SREM` on cell move, stale sweep, offline and last-session end; **self-healing**: searches remove members whose record is gone, offline, moved or unindexed |
| Redis driver hashes | Persist while on duty; `PEXPIRE` 24 h when offline (by switch or sweeper) |
| Redis session sets | Pruned by TTL on every session end; key `PEXPIRE` = 4 × session TTL |
| Expiry dependence | None: cleanup is done by the sweeper and self-healing reads, never by keyspace notifications |
| Timers | Two `unref`'d intervals; cleared by `runtime.close()` when the HTTP server closes |
| Socket listeners | Registered once per connection, no nested `on`; disconnect handler ends the session |
| `Rooms.ts` `tripMembers` (RT-04) | Now cleaned on `disconnecting` |

Measured: 2,000 captains × 120 updates (240,000 fixes) in process grew the heap by **1.9 MB** after GC. Every internal map stayed ≤ 2,000 entries and the in-flight count returned to 0 (`tests/location/service.test.ts`).

## 8. Tests

`node --expose-gc node_modules/jest/bin/jest.js --ci` (Valkey and MongoDB local): **106/106 tests passed**. 13 suites passed, including all 7 location suites, which ran against real Redis.

10 other suites (brands, products, orders, cart, categories, addresses, reviews, purchased-items, collections, tokenUtils) **fail to compile**. They import modules that no longer exist, such as `src/api/brands` and `src/Utils/tokenUtils`. They fail the same way on unmodified `HEAD`, so this step didn't cause them.

| Required test | Where | Notes |
|---|---|---|
| 1. 2,000 concurrent sessions | `load.bench.ts` (2,000 real sockets); `service.test.ts` "memory stays bounded…" (2,000 captains in process) | The socket run is a benchmark, too heavy for CI |
| 2. / 3. GPS every 1 s and 3 s | `load.bench.ts` with `INTERVAL_MS=1000/3000` (§5) | |
| 4. Movement between cells | `store.contract.test.ts` "moves a captain between cells atomically" | Memory and Redis |
| 5. Many captains in one cell | `store.contract.test.ts` | |
| 6. Disconnect and reconnect | `socket.integration.test.ts`, `store.contract.test.ts`, `multiInstance.test.ts` | |
| 7. Delayed / out-of-order | `store.contract.test.ts`, `service.test.ts` (incl. out-of-order coalescing), `socket.integration.test.ts` | |
| 8. Duplicates | same files | |
| 9. Invalid lat/lng, NaN, ∞, old ts | `validation.test.ts`, `service.test.ts`, `socket.integration.test.ts` | |
| 10. Redis timeout and reconnection | `service.test.ts` "times out fast…" | TCP proxy black-holes, kills, then restores Redis |
| 11. Memory growth | `service.test.ts` | 1.9 MB over 240k updates |
| 12. Search across cell boundaries | `geo.test.ts` (brute-force coverage), `store.contract.test.ts` (search = brute force) | |
| 13. Two sockets, same captain | `store.contract.test.ts` (300 shuffled concurrent fixes), `multiInstance.test.ts` | |
| 14. Multiple Node.js instances | `multiInstance.test.ts` | Two forked processes share Redis: search parity, cross-instance sessions, concurrent sweeps report each captain once |

Also run: `tsc --noEmit` clean, and a build into a temporary directory clean. The committed `dist/` was **not** rebuilt; the pre-commit hook does that. Tests and benchmarks also type-check under `--strict`. **No linter is configured** in this repository (no ESLint config or dependency), so no lint step was run.

## 9. Client-facing changes

Event names, required fields and ack `success` semantics are unchanged.

| Change | Impact | Fallback |
|---|---|---|
| `driver:location:update`, `driver:online` and `driver:offline` are no longer sent to every socket | Apps or dashboards that drew all captains from these events lose that view | `LOCATION_BROADCAST_MODE=legacy` restores the global emits; `LOCATION_SELF_ECHO=true` echoes to the captain's own sockets |
| The ack `driver` field is a small DTO (`driverId`, `online`, `lastLocation`, `location`), not a Mongoose document | Clients reading `_id`, `runningTrip` or timestamps from it lose them | — |
| `trip:location:update` payload is `{ trip: {_id, driverId, riderId, status, lastDriverLocation}, tripId, driverId, lat, lng, seq, updatedAt }`, sent at most about once per second | `trip.allLocations` is no longer in the payload | `GET` the trip for history |
| Errors are no longer emitted to the trip room, only to the ack | Room listeners for failure events stop seeing them | — |
| New optional payload fields `ts` (epoch ms or s) and `seq` | Recommended: enables ordering and duplicate detection | Without them, server receive time is used |
| New ack outcomes: `{ success: true, ignored: true, reason: DUPLICATE \| STALE \| IMPLAUSIBLE \| SUPERSEDED \| DISCONNECTED }` and `{ success: false, code: RATE_LIMITED \| OVERLOADED \| INVALID_COORDINATES \| TIMESTAMP_TOO_OLD \| NOT_ONLINE \| NOT_ALLOWED }` | Treat `ignored` as success | — |
| `LOCATION_REQUIRE_TOKEN_AUTH=true` refuses locations from legacy `user:identify` sockets | Default off until apps ship tokens (RT-01) | — |

Unchanged in this step:
- The HTTP routes `POST /api/drivers/online` and `/api/drivers/location` still write MongoDB directly. A captain who went online over HTTP is added to Redis on its first socket fix, via `hydrate()`.
- `POST /api/drivers/nearby` and the trip-request driver search still query MongoDB. Its snapshots are now at most 30 s old.
- Moving those routes to `findNearby()` is part of Step 3.

## 10. Configuration

| Env | Default | |
|---|---|---|
| `REDIS_URL` | unset → in-memory store (single instance only) | Set in production |
| `LOCATION_H3_RESOLUTION` | 9 | |
| `LOCATION_RATE_PER_SEC` / `LOCATION_RATE_BURST` | 2 / 5 | Per captain |
| `LOCATION_MAX_IN_FLIGHT` | 5,000 | Global shed point |
| `LOCATION_STALE_AFTER_MS` / `LOCATION_OFFLINE_AFTER_MS` | 30 s / 10 min | |
| `LOCATION_SESSION_TTL_MS` / `LOCATION_SWEEP_INTERVAL_MS` | 30 s / 10 s | |
| `LOCATION_PERSIST_INTERVAL_MS` | 30 s | 0 disables snapshots |
| `LOCATION_TRIP_HISTORY` / `_SAMPLE_MS` / `_MAX_POINTS` | sampled / 10 s / 5,000 | |
| `LOCATION_TRIP_EMIT_MIN_INTERVAL_MS` | 900 | |
| `LOCATION_MAX_PACKET_AGE_MS`, `LOCATION_MAX_SPEED_MPS`, `LOCATION_GPS_JITTER_M` | 2 min, 70 m/s, 150 m | |
| `LOCATION_BROADCAST_MODE` / `LOCATION_SELF_ECHO` | targeted / false | Migration fallbacks |
| `LOCATION_REDIS_COMMAND_TIMEOUT_MS` | 1,000 | |
| `METRICS_TOKEN` | unset → `/api/location/metrics` returns 404 | Header `x-metrics-token` |

## 11. Reproduce

```bash
# Redis/Valkey on 127.0.0.1:6379 and MongoDB on 127.0.0.1:27017
TEST_REDIS_URL=redis://127.0.0.1:6379/15 node --expose-gc node_modules/jest/bin/jest.js tests/location

npx ts-node --transpile-only bench/location/h3Resolution.bench.ts                      # flushes Redis db 14
INTERVAL_MS=1000 npx ts-node --transpile-only bench/location/load.bench.ts            # drops byatjo_bench_location, flushes db 13
INTERVAL_MS=3000 npx ts-node --transpile-only bench/location/load.bench.ts

# "before": benchmark an unmodified checkout with the same harness
git worktree add --detach ../byatjo-before e8612c5   # and link/copy node_modules into it
ROOT=../byatjo-before INTERVAL_MS=3000 npx ts-node --transpile-only bench/location/load.bench.ts

npx ts-node --transpile-only bench/location/flush.micro.ts
BENCH_REDIS_URL=redis://127.0.0.1:6380/0 npx ts-node --transpile-only bench/location/redisPersistence.bench.ts  # server with AOF on
```

Useful variables: `CAPTAINS`, `ON_TRIP`, `DURATION_S`, `WARMUP_S`, `BENCH_OUT=<file.json>`, `PROFILE_OUT=<file.cpuprofile>`.

## 12. Open items

1. Re-run §5 on the Linux production host. Windows `writev` cost and the shared host inflate the tail.
2. Step 3 must drive `availability` (`reserved` / `on_trip`) from the trip lifecycle, and switch nearby search and dispatch to `findNearby()`.
3. Confirm with the app team that no screen depends on the global `driver:location:update` / `driver:online` broadcasts before production.
4. Product: confirm the durability contract in §6 and the route-history sampling rate.
5. One earlier run recorded 6–9 unclassified `storeErrors` with no client-visible effect. The counter was split into `redisClientErrors` / `sweepErrors` / `sessionEndErrors`, and the repeat run showed 0. Watch these counters in production.
