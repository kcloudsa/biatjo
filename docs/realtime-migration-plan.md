# Real-Time Migration Plan

An incremental, reversible sequence from today's implementation to the architecture in [realtime-architecture-proposal.md](realtime-architecture-proposal.md). Each step is small enough to review, sits behind a flag where behaviour changes, and has an explicit verification and rollback.
Finding ids refer to [realtime-audit.md](realtime-audit.md) (RT), [location-audit.md](location-audit.md) (LOC) and [dispatch-audit.md](dispatch-audit.md) (DSP).
Status: **plan only.** Nothing has been implemented.

## Guiding rules
- No big-bang rewrite. Each PR keeps existing event names, payload fields and REST routes working, unless a step says otherwise and has a flag.
- Correctness and security fixes come before scale work. Scale work comes after measurement.
- Every phase ends with tests that were **actually run**, plus a load-test comparison against the Phase 0 baseline.
- Flags are environment variables, read once at boot. Defaults preserve current behaviour until a step is marked "default on".

---

## Phase 0 — Baseline & safety net (no behaviour change)
| Step | Work | Addresses | Verify |
|---|---|---|---|
| 0.1 | Confirm the production host (Railway vs Vercel), the MongoDB topology (replica set or not) and the version, and the real GPS interval in the apps | RT-18, RT-14 | Written answers recorded in this doc |
| 0.2 | Add `prom-client` metrics and event-loop-lag monitoring. Make `/metrics` admin-only | RT-19 | Dashboard shows connections, events/s, handler p95, loop lag |
| 0.3 | Contract tests: one test per event in the inventory (realtime-audit §5), asserting the current payloads and audiences | RT-20 | `npm test` green |
| 0.4 | Race tests documenting today's behaviour: N concurrent `trip:accept` (expected: one winner), same driver accepting 2 trips (expected today: **both succeed**, marked `test.failing`), start-vs-cancel race | DSP-08, DSP-11 | Tests run; known failures marked |
| 0.5 | Load harness (`socket.io-client` swarm or k6/Artillery): 2,000 captains at the real GPS interval + R riders requesting trips. Record the baseline (expected to fail early because of LOC-01) | — | Baseline numbers saved |
| 0.6 | Update [docs/sockets.md](sockets.md) to match the code (drift list in realtime-audit §5.4). Mark `socket_event_reference.txt` obsolete | §5.4 | Doc review |

## Phase 1 — Stop the bleeding (small, high-impact, low-risk)
| Step | Work | Addresses | Flag / compatibility | Rollback |
|---|---|---|---|---|
| 1.1 | Replace the global `io.emit('driver:location:update')` with no broadcast (ack only), or an `admin` room | LOC-01, RT-02 | `LEGACY_LOCATION_BROADCAST=true` restores it. **Check with the app team before defaulting off** | Flip flag |
| 1.2 | Same for `driver:online` / `driver:offline` (socket + HTTP) → `admin` room | RT-02 | `LEGACY_PRESENCE_BROADCAST` | Flip flag |
| 1.3 | `trip:location:update`: emit a slim payload. Keep the `trip` key as a minimal projection (no `allLocations`, no `negotiations`) | LOC-03 | `LEGACY_FULL_TRIP_LOCATION` | Flip flag |
| 1.4 | Project `allLocations` out of `trip:sync` and the list endpoints (`trips/all`, `alltrips`, rider/driver lists) | LOC-03, RT-09 | Ask the app team whether any screen reads `allLocations` from lists. If one does, add `GET /trips/:id/route` first | Revert projection |
| 1.5 | Remove per-packet `logger.info` on location; fix `console.error('trip:accepted')` | LOC-12, RT-19 | None | Revert |
| 1.6 | Replace the 100-step radius loop with one bounded `$geoNear` (`limit 50`, projection, `lastLocation.updatedAt > now-60s`). Keep the response fields (`searchRadiusKm` = distance of the farthest result, rounded up to 0.5 km) | LOC-08, DSP-03 | Response shape unchanged | Revert |
| 1.7 | Fix the `/drivers/nearby` 5000 → 1000 unit bug | LOC-09 | **Changes values**; tell the app team | Revert |
| 1.8 | Socket middleware: per-socket rate limit (location ≤2/s, others ≤10/s), `maxHttpBufferSize: 64KB`, coordinate validation (zod) | LOC-06, LOC-13, RT-05 | Excess location packets are dropped silently; other events get an ack error `RATE_LIMITED` | Raise limits via env |
| 1.9 | Add the missing indexes (§4.1 of the proposal), built in the background | RT-15, LOC-11 | None | Drop index |
| 1.10 | Escape the regex in `/alltrips?search` | RT-15 | None | Revert |

**Exit criteria:** load test at 2,000 captains shows no global fan-out, loop lag p99 < 100 ms, and MongoDB ops/s roughly halved.

## Phase 2 — Correctness & security of the lifecycle
| Step | Work | Addresses | Flag / compatibility |
|---|---|---|---|
| 2.1 | Extract `tripService.accept()`. Socket `trip:accept`, `offer:accept` and HTTP `/trips/accept` all call it. The HTTP route gains the conditional claim and the busy check | DSP-09, C1b | HTTP response shape unchanged |
| 2.2 | Atomic driver reservation: add `Driver.currentTripId` (additive) with a conditional set, and release it on complete/cancel/claim failure. Owner retry returns success (idempotent) | DSP-08, C2, C5, C8 | No contract change. Scheduled trips keep "not busy" semantics |
| 2.3 | Lifecycle transition table in `tripService.transition()`. `trip:update` and `/trips/update` use it. **Log-only first** (`TRIP_TRANSITIONS=log`) for 1–2 weeks, then `enforce` | DSP-10 | `INVALID_TRANSITION` ack code once enforced |
| 2.4 | `trip:start` → conditional `findOneAndUpdate`; `runningTrip` written with idempotent `updateOne` after the trip write | DSP-11, RT-14 | None |
| 2.5 | `offer:accept`: flip the offer first, then claim the trip; close sibling offers | DSP-15 | Sibling offers become `cancelled` (visible in `offer:update`) |
| 2.6 | Errors only through ack (stop room error emits); negotiation events to personal rooms. Dual-emit during the transition | RT-06, DSP-07 | `LEGACY_ROOM_ERRORS`, `NEGOTIATION_AUDIENCE=room\|personal\|both` |
| 2.7 | Trip room: drivers may join only once assigned (or keep open joining behind a flag if the app needs it for negotiation) | DSP-07 | `OPEN_TRIP_ROOM_JOIN` |
| 2.8 | Idempotent trip creation: optional `clientRequestId` + unique partial index; optional "one open request per rider" | DSP-16, C5 | Additive field; old clients unaffected |
| 2.9 | Add `acceptedAt`, `startedAt`, `cancelledAt` to the schema | DSP-14 | Additive |
| 2.10 | HTTP auth: require JWT and identity binding on `/trips/accept`, `/trips/update`, `/trips/complete`, `/trips/negotiate`, `/drivers/online`, `/drivers/location`, and owner/admin on the deletes and `userstatus`. Remove the upsert and no-op write in `/drivers/location` | DSP-09, DSP-12, DSP-13, LOC-10 | **Inventory the dashboard's calls first.** Enforce route by route |
| 2.11 | Track `user:identify` usage; set `SOCKET_REQUIRE_AUTH=true` once usage ≈ 0 | RT-01 | Coordinated with app releases |
| 2.12 | Auto-rejoin the dispatch audience on token reconnect when the driver is online | RT-10 | None |
| 2.13 | Remove the in-memory `Rooms.ts` registry; `trip:leave` without `tripId` iterates `socket.rooms` | RT-04 | Same ack shape |

**Exit criteria:** the Phase 0 race tests flip from `failing` to passing (one winner; one trip per driver; no resurrection after cancel). All suites run green.

## Phase 3 — Redis: hot state, presence, multi-instance
| Step | Work | Addresses |
|---|---|---|
| 3.1 | Provision Redis (same host provider). Add `ioredis` and a connection module with health check and metrics | — |
| 3.2 | `@socket.io/redis-adapter` (Pub/Sub). Still one instance; verify no regression | RT-08 |
| 3.3 | Presence leases + disconnect grace + sweeper (worker role with a leader lock). `Driver.online` synced by the sweeper | LOC-04, RT-03, C4 |
| 3.4 | Location ingest to Redis (Lua CAS with `ts`/`seq` when present). MongoDB snapshots through a 30 s `bulkWrite` flusher. Breadcrumbs batched into `trip_locations`; `allLocations` writes downsampled behind `LEGACY_ALL_LOCATIONS` | LOC-02, LOC-05, RT-12 |
| 3.5 | Search reads `GEOSEARCH` on the available set, with the MongoDB `$geoNear` fallback when Redis is unhealthy | LOC-08, DSP-03, C7 |
| 3.6 | Promoter under a leader lock | RT-17, C6 |
| 3.7 | Graceful shutdown (SIGTERM: stop accepting, `io.close()`, drain, flush location buffer, exit) | RT-18 |
| 3.8 | Run **two instances** behind the load balancer. Rolling deploys. Load test with one instance killed mid-test | RT-08, C6, C8 |

**Exit criteria:** load test at 2,000 captains (target: 2.5× headroom, about 5,000 simulated) passes with two instances; one instance failing loses no trips; with Redis restarted mid-test, correctness holds (degraded mode).

## Phase 4 — Targeted dispatch & offer lifecycle
| Step | Work | Addresses |
|---|---|---|
| 4.1 | `Offer.expiresAt` + Redis offer keys; the accept condition includes `expiresAt > now` | DSP-04, C9 |
| 4.2 | `DISPATCH_MODE=targeted`: k-nearest eligible captains, sent to `user:{driverId}`, waves with a ZSET deadline poller; `trip:no_drivers` (new event) to the rider | DSP-01, DSP-02, DSP-18 |
| 4.3 | `trip:taken` (new event) to the other offered captains; `trip:cancelled` only to offered captains | DSP-18 |
| 4.4 | Single source of truth for negotiation (`negotiations[]` vs `offers`), per product decision; stop overwriting `trip.fare` with in-flight bids | DSP-05, DSP-06 |
| 4.5 | (Optional) H3 cells for demand/supply heatmaps or sharding, only if a product need is confirmed | Proposal §5 |
| 4.6 | (Optional) Switch to the Redis Streams adapter + `connectionStateRecovery` if message loss during failover is measured as a problem | Proposal §5 |

## Phase 5 — Cleanup
- Remove legacy flags once the apps have migrated (track by app version).
- Delete the dead code: the commented-out handlers in `Trip.ts` (≈900 lines), `RealTime/TripWatch.ts` and `DriverWatch.ts` if they stay unused, and `socket_event_reference.txt`.
- Retire `Trip.allLocations` reads after `GET /trips/:id/route` adoption.

---

## Prioritized implementation sequence (summary)
1. **Phase 0.1–0.5**: facts, metrics, contract and race tests, load baseline.
2. **1.1–1.3**: kill global location/presence broadcasts and the full-trip location payloads (the largest single win).
3. **2.10 + 2.11**: close the authentication holes (HTTP trip routes, `user:identify`). Security-critical and largely independent of the scale work.
4. **2.1 + 2.2 + 2.4**: atomic accept and driver reservation, conditional start (double-assignment and resurrection bugs).
5. **1.5–1.10**: logging, search query, rate limits, indexes.
6. **2.3, 2.5–2.9, 2.12–2.13**: lifecycle state machine and remaining correctness fixes.
7. **Phase 3**: Redis (adapter, presence, location ingest, search), then two instances.
8. **Phase 4**: targeted dispatch with offer expiry and waves.

## Open questions for the product/app team
1. Which app screens consume `driver:location:update`, `driver:online`/`offline` and `rider:request_trip` broadcasts today?
2. What GPS interval do the apps use while idle and while on a trip?
3. Should drivers be able to cancel? Can riders cancel a `running` trip?
4. Is `trip:negotiate` or `offer:*` the canonical negotiation flow?
5. Does any client read `allLocations` from list endpoints or `trip:sync`?
6. Which HTTP trip routes does the dashboard call, and with what auth?
7. Is the production MongoDB a replica set (Atlas or self-hosted)?
