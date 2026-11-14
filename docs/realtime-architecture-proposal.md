# Real-Time Architecture Proposal

Goal: support **at least 2,000 concurrently connected captains** plus riders, with frequent GPS updates and concurrent ride requests, **without a rewrite**. Existing event names, payloads, REST routes, auth, MongoDB schemas and business rules stay unchanged unless a change is listed explicitly.
Inputs: [realtime-audit.md](realtime-audit.md), [location-audit.md](location-audit.md), [dispatch-audit.md](dispatch-audit.md).
Status: **proposal only.** Nothing has been implemented.

---

## 1. Design principles
1. **Fix fan-out before adding hardware.** The current ceiling is O(N²) broadcasts, not the runtime or the WebSocket library.
2. **Hot state in Redis, durable state in MongoDB.** Live location, presence, offers and locks are ephemeral and TTL-driven. Trips, offers of record and snapshots stay in MongoDB.
3. **Every state change is a conditional write.** No `findById → if → save`.
4. **One service layer, two transports.** Socket handlers and HTTP routes call the same `tripService` / `locationService` / `dispatchService`.
5. **Additive contract changes only**, behind flags, with the legacy behaviour kept until the apps migrate.
6. **No new infrastructure without a measured need.** Add exactly one component: Redis.

## 2. Target topology

```
                 ┌───────────────────────── Load balancer (WebSocket upgrade; no stickiness needed: websocket-only) ─┐
 Mobile apps ───►│                                                                                                     │
 Dashboard   ───►│   Node API+Socket instance A          Node API+Socket instance B   (start with 1; add B for HA)    │
                 └──────────┬───────────────────────────────────┬─────────────────────────────────────────────────────┘
                            │  @socket.io/redis-adapter          │
                            ▼                                    ▼
                     ┌─────────────────────────────── Redis (single primary, AOF optional) ─────────────────┐
                     │  geo:drivers:{vehicleClass}   (GEO set: available captains)                          │
                     │  drv:{id}            (HASH: lat,lng,ts,seq,tripId,status)  TTL 120s                   │
                     │  presence:{id}       (STRING lease)                         TTL 45s                   │
                     │  lock:driver:{id}    (SET NX PX: accept reservation)                                  │
                     │  offer:{tripId}:{driverId}  (offer state)                   TTL = offer window        │
                     │  trip:{id}:offered   (SET of driverIds offered)             TTL 1h                    │
                     │  ratelimit:{socketId}:{event}                                TTL 1s                   │
                     │  adapter pub/sub channels                                                              │
                     └───────────────────────────────────────────────────────────────────────────────────────┘
                            │ snapshots (bulkWrite, ~30 s) / breadcrumbs (batched)
                            ▼
                     MongoDB (system of record: users, drivers, trips, offers, trip_locations)

 Background worker (same codebase; separate process, or in-process with a leader lock):
   presence sweeper · location flusher · offer-expiry / re-dispatch · scheduled-trip promoter
```

**Capacity reasoning.** A single Node.js process running Socket.IO with WebSocket-only transport commonly holds well over 10k idle connections. The limiting factor is message rate × fan-out. With targeted delivery (§3), the expected outbound rate is roughly:
- trip-room location: (active trips) × 1 msg/s × 2 recipients, for example 600 trips → about 1,200 msgs/s
- dispatch offers: (requests/s) × k captains, for example 5 req/s × 20 → about 100 msgs/s
- inbound GPS: 2,000 / 4 s → 500 msgs/s, each one Redis round-trip (pipelined)

That is 3–4 orders of magnitude below today's projected about 10⁶ frames/s, and within the reach of **one instance**. A second instance is for **availability and zero-downtime deploys**, not raw throughput. All of these numbers are estimates. They must be validated by the load test in migration Phase 0.

## 3. Component designs

### 3.1 Location ingest (`locationService`)
```
driver:location / trip:location
  → socket.use: rate-limit (≤2/s/socket, drop excess silently) + zod schema (finite, in-range)
  → requireIdentity (unchanged)
  → Redis Lua (one round-trip):
        if incoming.ts <= HGET drv:{id} ts  → return STALE   (ordering; ts optional → server time)
        HSET drv:{id} lat lng ts seq; EXPIRE drv:{id} 120
        SET presence:{id} 1 EX 45
        if status == available → GEOADD geo:drivers:{class} lng lat id
        else ZREM geo:drivers:{class} id
  → if tripId and driver owns active trip (cached in drv:{id}.tripId):
        throttle to ≤1 Hz per trip → emit 'trip:location:update' to trip:{id} with SMALL DTO
  → ack { success: true }   (same shape; `driver` field becomes a minimal DTO behind a flag)
```
- **No MongoDB on the hot path.** The worker's *location flusher* writes `Driver.lastLocation/location` with `bulkWrite` every about 30 s for changed drivers (keeps the existing REST endpoints working), and appends breadcrumbs to `trip_locations` in batches (downsampled to about 1 per 10–15 s).
- The `Trip.allLocations` writes are kept behind a flag during transition, downsampled. Clients are migrated to a `GET /trips/:id/route` endpoint, after which the flag is removed.
- **Idle `driver:location:update` global broadcast is removed** (flagged). If a "cars near me" rider map is needed, serve it via a throttled pull endpoint (`GEOSEARCH` limited to 20, coarsened positions).

### 3.2 Presence
- Lease: `presence:{id}` TTL 45 s, refreshed by any location or heartbeat.
- `disconnect`: if the user has no other socket (adapter-aware `io.in('user:'+id).fetchSockets()`), schedule an offline check after 30 s of grace. If the lease has expired by then, mark the driver offline: `ZREM geo:*`, `Driver.updateOne({online:false})`, then emit to `admin` only.
- Sweeper (worker, every 15 s): scans for drivers flagged online in a small Redis set `online:drivers` whose lease is missing, and marks them offline. This handles crashes where `disconnect` never ran on any instance.
- On (re)connect with a valid lease → auto-join the dispatch audience (fixes RT-10).

### 3.3 Dispatch (`dispatchService`)
```
request (idempotent: clientRequestId optional)
  → Trip.create (unchanged schema + optional fields)
  → candidates = GEOSEARCH geo:drivers:{class} FROMLONLAT … BYRADIUS R km ASC COUNT k
       filtered: presence lease alive, not locked, (optional) not declined this trip
  → for each: SET offer:{tripId}:{driverId} {amount,expiresAt} PX window ; SADD trip:{id}:offered
  → emit 'trip:new' (same payload) to user:{driverId}            ← audience change only
  → schedule wave timeout (worker: Redis ZSET of deadlines, polled every 1 s)
on timeout: widen R / k (waves 2,3) → else emit 'trip:no_drivers' to user:{riderId} (new, additive)
```
- **Compatibility switch:** the flag `DISPATCH_MODE = broadcast | targeted`. `broadcast` reproduces today's behaviour exactly, with the fixed search query.
- Negotiation stays as it is functionally, but its events go to `user:{riderId}` + `user:{driverId}` instead of the shared trip room (DSP-07), behind a flag.

### 3.4 Acceptance (atomic, transport-agnostic `tripService.accept`)
```
1. Validate input + identity (unchanged rules).
2. Reserve driver:  SET lock:driver:{id} {tripId} NX PX 10000      → fail ⇒ "driver busy"
      (durable mirror, works even if Redis is down:  Driver.findOneAndUpdate(
            { driverId, $or:[{currentTripId:null},{currentTripId:{$exists:false}}] },
            { $set:{ currentTripId: tripId } }) )
3. Claim trip:  Trip.findOneAndUpdate(
        { _id, status:{$in:['requested','negotiating']}, driverId:null },
        { $set:{ driverId, status: statusOnAccept(trip), fare, acceptedAt } })
   (+ if an offer is involved: offer condition { status:'negotiating', expiresAt:{$gt:now} } first)
4. Claim failed ⇒ release driver reservation; if trip.driverId === me ⇒ return success (idempotent retry).
5. Success ⇒ emit 'trip:accepted' (unchanged), 'trip:taken' to other offered captains (new, additive),
   close sibling offers (updateMany → 'cancelled').
```
- `currentTripId` is a **new optional field** on `Driver`. This is additive. It is cleared on complete or cancel. `scheduled` trips do not set it, which preserves the existing rule that "scheduled does not make the driver busy". The promoter sets it conditionally at promotion time, and if the driver is busy then, it emits a conflict to ops.
- If the deployment is confirmed to be a replica set, steps 2 (MongoDB mirror) and 3 can be wrapped in a transaction instead of compensating. Compensation is the default because it works on any topology.

### 3.5 Lifecycle state machine
One table, used by socket and HTTP:

| From → To | Who |
|---|---|
| requested → negotiating | rider, driver (negotiate/offer) |
| requested/negotiating → accepted/scheduled | via `accept` only |
| scheduled → accepted | promoter only |
| accepted → driver_on_the_way → driver_arrived | assigned driver |
| accepted/driver_on_the_way/driver_arrived → running | assigned driver (`trip:start`) |
| driver_on_the_way/driver_arrived/running → completed | assigned driver (`trip:completed`) |
| any non-terminal → cancelled | rider (`trip:cancel`); policy decision for driver |

Every transition: `findOneAndUpdate({ _id, status: { $in: from[] }, <ownership> }, …)`. `trip:update` keeps its name and payload but rejects transitions that are not in the table (ack `{ success:false, code:'INVALID_TRANSITION' }`). **This is a behaviour change.** Existing apps that send backward transitions would start receiving errors, so roll it out in log-only mode first (migration step 2.3).

### 3.6 Socket middleware stack
`socket.use` (per packet): event allow-list → payload size → per-event token bucket (Redis or in-memory per socket) → zod schema → handler. Errors go to the ack only. `maxHttpBufferSize: 64 KB`. `pingInterval`/`pingTimeout` stay at the defaults unless measurements say otherwise.

### 3.7 Observability
`prom-client` `/metrics` (protected): `socket_connections{role}`, `socket_events_total{event,result}`, `socket_handler_seconds{event}`, `eventloop_lag_seconds`, `mongo_op_seconds{op}`, `redis_op_seconds{cmd}`, `dispatch_offers_total`, `dispatch_accept_conflicts_total`, `dispatch_timeouts_total`, `presence_expired_total`. Structured logs (pino), sampled for hot events.

## 4. Data & Redis key design

### 4.1 MongoDB (additive only)
- `Driver.currentTripId?: ObjectId` (reservation mirror), `Driver.vehicleClass?` (denormalized from Car for matching).
- `Trip.acceptedAt?`, `Trip.startedAt?`, `Trip.cancelledAt?`, `Trip.clientRequestId?`, plus a unique partial index `{riderId, clientRequestId}`.
- `Offer.expiresAt?`.
- New collection `trip_locations { tripId, driverId, ts, lat, lng }`: a time-series collection if the MongoDB version is ≥ 5.0, otherwise a regular collection with `{tripId:1, ts:1}`.
- Indexes: `trips {driverId:1,status:1}`, `{riderId:1,status:1}`, `{driverId:1,status:1,tripTime:1}`; `drivers {location:'2dsphere', online:1}`.

### 4.2 Hot-key analysis
- `geo:drivers:{class}` receives about 500 writes/s total. A single GEO ZSET handles this easily (Redis does about 100k ops/s per core). Sharding by city or H3 res-4 cell is available if a single key ever shows up hot in `redis-cli --hotkeys`.
- Per-driver keys are naturally spread.
- Adapter Pub/Sub: one channel per namespace by default, with volume equal to cross-instance emits. Low once fan-out is targeted.

### 4.3 Command budget per GPS packet
1 `EVALSHA` (Lua: compare-and-set the hash, set the lease, GEOADD/ZREM), so about 500 EVALSHA/s. Breadcrumbs and snapshots are batched by the worker (about 70 `bulkWrite` ops/s or fewer).

### 4.4 Redis failure mode (scenario C7)
| Function | Degraded behaviour |
|---|---|
| Location ingest | Fall back to a **throttled** MongoDB write (≤1 per 10 s per driver) and log a metric |
| Search | Fall back to one bounded MongoDB `$geoNear` (`limit k`, `online:true`, `lastLocation.updatedAt > now-60s`) |
| Driver reservation | Fall back to the MongoDB `currentTripId` conditional update, which is always performed anyway, so correctness never depends on Redis |
| Offers TTL | Expiry is also stored in MongoDB `Offer.expiresAt` and checked in the accept condition, so correctness is preserved. Only re-dispatch timing degrades |
| Adapter | Cross-instance emits pause. Clients recover via `trip:sync` on reconnect. With a single instance, there is no impact |
| Rate limits | Fall back to in-memory per-socket buckets |

Principle: **Redis is an accelerator, never the only guard of correctness.**

## 5. Technology evaluation

| Option | Fit for this workload | Verdict |
|---|---|---|
| **Socket.IO (WebSocket transport)** — current | Already WebSocket-only. Gives rooms, acks, reconnection, adapters and the existing client SDKs. Per-message overhead is small relative to the payload sizes here. Capacity is ample for 2k–10k sockets per instance once fan-out is fixed. | **Keep.** Replacing it would break every mobile client for no measured gain. |
| Native `ws` | Lower overhead, but you would rebuild rooms, acks, reconnection, the multi-instance adapter and the client protocol. | Reject: only worthwhile beyond about 50k connections per node, with a client rewrite. |
| uWebSockets.js | Highest throughput, and Socket.IO can run on it (`io.attachApp`). It is a native addon with its own HTTP stack and a smaller ecosystem. | **Defer.** Revisit only if profiling after Phase 2 shows WebSocket framing as the CPU bottleneck. Not expected at 2k. |
| Redis GEO (`GEOADD`/`GEOSEARCH`) | Built in, O(log N + M), radius plus COUNT plus ASC in one call. 2k members is trivial. | **Adopt** for the live spatial index. |
| H3 (`h3-js`) + Redis sets | Hexagonal cells give uniform rings, good aggregation for surge or demand heatmaps, and easy sharding by cell. It adds a dependency and custom k-ring logic, and exact distance still needs a post-filter. | **Optional, Phase 4.** Add if you need zone-based supply/demand, surge pricing or per-city sharding. Not needed for matching 2k captains. |
| Redis Pub/Sub adapter | Simple and the standard choice. Messages sent during a short Redis or instance disconnect are lost, so clients rely on reconnect plus `trip:sync`. | **Adopt first.** `trip:sync` already exists to cover the gap. |
| Redis Streams adapter | Survives a temporary Redis disconnect without losing packets, and supports connection-state recovery across nodes. Slightly more Redis memory and CPU. | Choose this instead **if** Socket.IO `connectionStateRecovery` is enabled, or brief message loss during failover is unacceptable. |
| MongoDB conditional updates | Atomic per document. Already used correctly in several places. | **Adopt everywhere** for state transitions. |
| MongoDB multi-document transactions | Correct for multi-document invariants. Need a replica set (unverified here) and add latency. | Use only for accept/complete **after** confirming a replica set. Compensation is the default. |
| Lightweight job runner (Redis ZSET deadlines in-process, or BullMQ) | Needed for offer expiry, re-dispatch waves, presence sweep and flushing. A ZSET poller (1 s) is about 50 lines. BullMQ adds retries, visibility and a UI. | **Start with a ZSET poller plus a leader lock.** Move to BullMQ if jobs gain retries, fan-out or need dashboards. |
| Kafka | Durable log for high-volume event sourcing and analytics across many services. | **Reject.** One service, no event-sourcing requirement, and a few hundred msg/s. It adds operational burden with no requirement behind it. |
| Kubernetes | Orchestration for many services and autoscaling. | **Reject for now.** One or two long-lived instances on the existing host (Railway or a container) are enough. |

### Recommended stack (simplest reliable)
**Socket.IO 4 (WebSocket) + `@socket.io/redis-adapter` + one Redis (GEO, leases, locks, ZSET timers) + MongoDB as the system of record + one worker role (in-process with a leader lock at first).** Exactly one new infrastructure component.

## 6. Compatibility matrix

| Change | Client impact | Mitigation |
|---|---|---|
| Stop the global `driver:location:update` / `driver:online` / `driver:offline` broadcast | Apps or dashboards that render all cars from these events lose that view | Flag. Audit app usage first. Provide a pull endpoint or `admin` room |
| `trip:new` to the k nearest instead of all | Captains far away stop seeing the trip (intended) | Flag `DISPATCH_MODE` |
| `trip:location:update` small DTO | Clients reading `payload.trip.*` break | Keep `trip` populated with a **minimal** subset (`_id,status,driverId,riderId,lastDriverLocation`) behind a flag, then remove |
| Negotiation/offer events to personal rooms | Clients that rely on the room only are unaffected if they are in `user:{id}` (joined on connect/identify) | Flag; dual-emit during transition (Socket.IO de-duplicates per socket for `io.to([a,b])`) |
| Errors only through ack | Clients that listen for room failure events stop seeing them | Phase in after app confirmation |
| `trip:update` transition validation | Invalid transitions now return an error | Log-only mode first, then enforce |
| HTTP routes require auth | The dashboard or apps calling without a token break | Inventory callers. Enforce per route |
| `SOCKET_REQUIRE_AUTH=true` | Legacy `user:identify` clients cannot connect | Track the legacy-identify metric down to ≈0 first |
