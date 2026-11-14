# Location Tracking & Location Data Audit

Scope: every code path that receives, stores, queries or rebroadcasts captain (driver) GPS positions.
Status: **audit only.** No production code was changed.

Severity scale: **Critical** (breaks at target load or is exploitable now) · **High** (incorrect behaviour or a serious scaling limit) · **Medium** (inefficiency or a latent bug) · **Low** (hygiene).

---

## 1. How location works today (end-to-end trace)

### 1.1 Ingest paths

| Path | Entry point | DB operations per packet | Fan-out |
|---|---|---|---|
| Socket `driver:online` | [src/SocketEvent/Driver.ts:25-81](../src/SocketEvent/Driver.ts#L25-L81) | `UserModel.findOne` (L37) + `Driver.findOne` (L50) + `Driver.findOneAndUpdate` (L57) = **3** | `io.emit('driver:online')` to **every connected socket** (L74) |
| Socket `driver:offline` | [src/SocketEvent/Driver.ts:82-138](../src/SocketEvent/Driver.ts#L82-L138) | 3 (L94, L107, L114) | `io.emit('driver:offline')` to every socket (L131) |
| Socket `driver:location` (idle, between trips) | [src/SocketEvent/Driver.ts:144-193](../src/SocketEvent/Driver.ts#L144-L193) | `Driver.findOne` (L154) + `Driver.findOneAndUpdate` (L167) = **2** | `io.emit('driver:location:update', { driver })` to **every connected socket** (L184) |
| Socket `trip:location` (on trip) | [src/SocketEvent/Trip.ts:1659-1771](../src/SocketEvent/Trip.ts#L1659-L1771) | `Driver.findOne` (L1686) + `Driver.findOneAndUpdate` (L1710) + `Trip.findOneAndUpdate` with `$push allLocations` (L1730) = **3** | `trip:location:update` with the **full trip document** to the trip room (L1759) |
| HTTP `POST /api/drivers/online` | [Routes/actions.ts:37-99](../Routes/actions.ts#L37-L99) | 2 | `io.emit('driver:online')` to every socket (L86) |
| HTTP `POST /api/drivers/location` | [Routes/actions.ts:106-157](../Routes/actions.ts#L106-L157) | `UserModel.findOne` + `Driver.findOne` + `Driver.findOneAndUpdate({upsert:true})` + a no-op `Trip.findByIdAndUpdate(tripId, {$set:{}})` (L146) = **4** | `driver:location:update` to the trip room (L149) |

### 1.2 Storage

- Collection `drivers` ([src/models/DriverModel.ts](../src/models/DriverModel.ts)): `lastLocation {lat,lng,updatedAt}`, a GeoJSON `location` Point, `online` (indexed, L34), `lastOnlineAt`, `runningTrip`.
- Index: `{ location: '2dsphere' }` (L48). There is no compound index with `online`.
- Every GPS packet rewrites both `lastLocation` and `location`, so every packet also rewrites the 2dsphere index entry.
- On a trip, every packet is also `$push`ed into `Trip.allLocations` ([src/models/TripModel.ts:88](../src/models/TripModel.ts#L88)), an unbounded embedded array, and copied to `Trip.lastDriverLocation`.

### 1.3 Read / query paths

| Consumer | Code | Query |
|---|---|---|
| Socket `rider:request_trip` | [src/SocketEvent/Trip.ts:451-469](../src/SocketEvent/Trip.ts#L451-L469) | Expanding-radius loop: 0.5 km steps up to 50 km, **up to 100 sequential `$near` queries**, no `limit`, no projection |
| HTTP `POST /api/riders/request-trip` | [Routes/actions.ts:275-294](../Routes/actions.ts#L275-L294) | Same loop |
| HTTP `POST /api/drivers/nearby` | [src/services/driversServices/index.ts:228-302](../src/services/driversServices/index.ts#L228-L302) | Same loop with `$geoNear`, plus a unit bug (see LOC-09) |
| HTTP `GET /api/online` | [src/services/driversServices/index.ts:27-60](../src/services/driversServices/index.ts#L27-L60) | `Driver.find({ online: true })`, paginated |
| HTTP `GET /api/onlineoffline` | [src/services/driversServices/index.ts:62-87](../src/services/driversServices/index.ts#L62-L87) | `Driver.find()`, **unpaginated: returns every driver** |

### 1.4 Presence

- `online` changes only when the client sends `driver:online`/`driver:offline` (or HTTP online). `driver:location` and `trip:location` also force `online: true`.
- **No disconnect handler touches presence.** [Utils/SocketIO.ts:95-101](../Utils/SocketIO.ts#L95-L101) only logs.
- No heartbeat timeout and no freshness check on `lastLocation.updatedAt`.

---

## 2. Load model for the target (2,000 captains)

The code does not define a GPS interval. The figures below **assume one update every 4 s per captain**, a typical mobile setting. Substitute the real interval if it differs.

| Metric | Formula | Today |
|---|---|---|
| Inbound `driver:location` | 2,000 / 4 s | **500 msg/s** |
| MongoDB operations from location | 500 × 2 (idle) to 3 (on trip) | **1,000–1,500 ops/s**, of which **500+ writes/s on a 2dsphere-indexed collection** |
| Outbound socket frames from `io.emit('driver:location:update')` | 500 × (≈2,000 captains + riders connected) | **≈1,000,000+ frames/s** |
| Outbound bytes (full Mongoose `driver` doc ≈ 300–500 B serialized) | 1 M × ~400 B | **≈400 MB/s egress** |
| Log lines | 1 `logger.info` per packet (Driver.ts L180, Trip.ts L1755) | 500+ lines/s written to stdout |

**Conclusion:** the location path cannot reach 2,000 captains in its current form. The broadcast (LOC-01) fails first, by orders of magnitude. The MongoDB write load (LOC-02) is the second ceiling.

---

## 3. Findings

### LOC-01 — Every idle GPS packet is broadcast to every connected client
- **Severity:** Critical
- **Evidence:** [src/SocketEvent/Driver.ts:183-188](../src/SocketEvent/Driver.ts#L183-L188): `io.emit('driver:location:update', { success: true, driver, updatedAt })`. A room-scoped version is commented out on L183.
- **Consequences:** O(N²) fan-out. With N captains each sending every few seconds, every client receives every other captain's position. This saturates egress bandwidth, the event loop (one serialization and one `ws.send` per recipient) and mobile data plans. It also **leaks every captain's live location and driver document to every rider and every other captain**, a privacy and security problem.
- **Affected code:** `driver:location` handler. The same pattern appears in `driver:online` (L74), `driver:offline` (L131), HTTP online ([Routes/actions.ts:86](../Routes/actions.ts#L86)) and the dormant [RealTime/DriverWatch.ts:21-38](../RealTime/DriverWatch.ts#L21-L38).
- **Recommended fix:** Stop broadcasting idle positions. Send location only to parties with a reason to see it: the trip room once assigned, or (optionally) a rider viewing a map of nearby cars. Serve the nearby view from a throttled, H3-cell-scoped room or a pull API, never a global emit. Presence events go to admin/dashboard rooms only. Before removing the event, check which client screens listen for `driver:location:update` and `driver:online` (see the event inventory in [realtime-audit.md](realtime-audit.md#5-event-contract-inventory)).

### LOC-02 — Every GPS packet performs 2–3 synchronous MongoDB round-trips, including a geo-index rewrite
- **Severity:** Critical
- **Evidence:** `driver:location` reads the driver (L154), then writes it (L167). `trip:location` reads the driver (L1686), writes it (L1710) and writes the trip (L1730). The write uses `findOneAndUpdate(..., {new:true})`, which returns a document that is then discarded.
- **Consequences:** 1,000–1,500 ops/s from location alone, plus 2dsphere index maintenance on every write. The handler awaits each step, so per-packet latency is the sum of 2–3 round-trips. A slow primary backs up the whole socket server. There is no batching, coalescing or dropping of superseded packets.
- **Recommended fix:** Hold the hot position in Redis (`GEOADD` / H3 cell sets plus a per-driver hash with TTL). Persist to MongoDB only (a) on state changes such as online, offline, trip start and trip end, and (b) as a throttled snapshot, for example at most once every 30 s per driver or after moving more than 50 m, using `bulkWrite` from a flusher. Keep the existing `Driver.location` field so that existing HTTP queries keep working during migration.

### LOC-03 — Trip GPS history is an unbounded embedded array, and the whole trip document is rebroadcast on every packet
- **Severity:** Critical
- **Evidence:** `$push: { allLocations: location }` ([Trip.ts:1736-1738](../src/SocketEvent/Trip.ts#L1736-L1738)). The returned document, including the entire `allLocations` array and `negotiations`, is emitted to the room on every packet (L1759-L1764). The same array is returned in `trip:sync` on every reconnect ([scheduledTrips.ts:150-155](../src/SocketEvent/scheduledTrips.ts#L150-L155)) and in all list endpoints in `Routes/actions.ts`.
- **Consequences:** Payload size grows linearly with trip duration. A 1-hour trip at 4 s produces about 900 points (≈60–80 KB), re-sent every 4 s, so each trip costs more bandwidth the longer it runs. The documents grow, and every `findOneAndUpdate` returns and serializes the full array, which is CPU on the event loop. Trip lists and `trip:sync` become slow and heavy.
- **Recommended fix:** Emit a small fixed payload `{ tripId, driverId, lat, lng, heading?, speed?, seq, ts }`. Move breadcrumbs to a separate `trip_locations` collection (or a time-series collection) written in batches, or downsample, for example one point every 15–30 s. Project `allLocations` out of `trip:sync` and the list endpoints. Keep `allLocations` readable for backward compatibility until clients migrate.

### LOC-04 — Captains never go offline when their connection drops (stale presence)
- **Severity:** Critical
- **Evidence:** The disconnect handler only logs ([Utils/SocketIO.ts:95-101](../Utils/SocketIO.ts#L95-L101)). No TTL or heartbeat exists. Nearby searches filter only `online: true` ([Trip.ts:458-466](../src/SocketEvent/Trip.ts#L458-L466)) and never check `lastLocation.updatedAt`.
- **Consequences:** Any captain whose app crashed, lost signal or was killed stays `online: true` indefinitely, with a frozen position. The counts from `GET /api/online` drift upward. Riders are shown phantom cars, and the "nearby drivers" result returned to riders and drivers includes dead captains. Over time `online:true` stops meaning anything.
- **Recommended fix:** Presence becomes a lease: the Redis key `presence:driver:{id}` with a 30–60 s TTL, refreshed by any location packet or heartbeat. On `disconnect`, start a short grace timer (≈30 s, to tolerate reconnects). If the driver has no other live socket when it fires, mark them offline. A periodic sweeper (or Redis keyspace expiry) clears expired leases and syncs `Driver.online=false` to MongoDB. Searches must also require `lastLocation.updatedAt > now − 60 s` until Redis presence replaces them.

### LOC-05 — No ordering or staleness protection for GPS packets
- **Severity:** High
- **Evidence:** The server stamps `updatedAt: new Date()` at receive time (Driver.ts L171, Trip.ts L1714, L1725). Payloads carry no client timestamp or sequence number.
- **Consequences:** After a reconnect, a client that flushes buffered positions, or concurrent handlers for the same driver (each `await`s independently), can let an older position overwrite a newer one. Riders see the car jump backwards. History in `allLocations` is out of order, and `updatedAt` records receipt time, not when the fix was taken.
- **Recommended fix:** Accept optional `ts` (device epoch ms) and/or `seq` in the payload, while remaining backward-compatible if they are absent. Write conditionally: Redis Lua `if new.ts > stored.ts then set`, and MongoDB `{ driverId, 'lastLocation.ts': { $lt: ts } }`. Drop packets older than the stored one, or older than a maximum age such as 2 min.

### LOC-06 — No input validation of coordinate ranges or finiteness on socket paths
- **Severity:** High
- **Evidence:** Socket handlers check only `typeof lat === 'number'` ([Driver.ts:29](../src/SocketEvent/Driver.ts#L29), [L147](../src/SocketEvent/Driver.ts#L147); [Trip.ts:1666-1667](../src/SocketEvent/Trip.ts#L1666-L1667)). `NaN`, `Infinity` and out-of-range values such as `lat: 500` pass. JSON cannot encode `NaN`, but `1e309` parses to `Infinity`. The HTTP online route validates ranges ([Routes/actions.ts:48-58](../Routes/actions.ts#L48-L58)); HTTP location does not.
- **Consequences:** An invalid GeoJSON point makes the 2dsphere write throw ("Can't extract geo keys"), which returns a 500 for that packet. Worse, values in range but wrong, such as swapped lat/lng, are stored silently and corrupt nearby search.
- **Recommended fix:** One shared validator (zod is already a dependency) for `{lat∈[-90,90], lng∈[-180,180], finite}`, applied to every ingest path. Optionally reject implausible jumps (speed above about 250 km/h between fixes).

### LOC-07 — Driver documents sent to clients are stale (pre-update) and over-shared
- **Severity:** Medium
- **Evidence:** `driver` is read before the update (Driver.ts L154), and that old document is sent in both the callback (L182) and the broadcast (L186). `driver:online` (L76) and `driver:offline` (L133) do the same, so the callback says `online:false` right after going online.
- **Consequences:** Clients receive the previous position and previous online flag, and everyone receives internal fields (`_id`, `runningTrip`, timestamps).
- **Recommended fix:** Return a minimal DTO built from the request values (`{driverId, lat, lng, ts, online}`). Never send raw Mongoose documents over the socket.

### LOC-08 — The expanding-radius search issues up to 100 sequential queries and returns unbounded result sets
- **Severity:** High
- **Evidence:** [Trip.ts:451-469](../src/SocketEvent/Trip.ts#L451-L469), [Routes/actions.ts:275-294](../Routes/actions.ts#L275-L294), [driversServices/index.ts:254-287](../src/services/driversServices/index.ts#L254-L287). `stepKm = 0.5`, `maxRadiusKm = 50`, so an area with no captains costs **100 round-trips per trip request**. When drivers exist, the query has no `limit` and no projection, so a dense city returns hundreds of full documents.
- **Consequences:** Trip-request latency is hundreds of milliseconds to seconds in sparse areas. A burst of requests multiplies DB load. Large payloads are then broadcast (see DSP-02).
- **Recommended fix:** A single `$geoNear` (or Redis `GEOSEARCH … BYRADIUS 50 km ASC COUNT k`) with `limit k` (for example 20–50), filtered by `online`, freshness, vehicle type and not-busy, and projected to `{driverId, location}`. Or use H3 rings: query k-ring 0, 1, 2… on precomputed cell sets, a few O(1) lookups.

### LOC-09 — `/api/drivers/nearby` uses the wrong unit factor (5× radius, 5× smaller distance)
- **Severity:** Medium (correctness)
- **Evidence:** [driversServices/index.ts:261](../src/services/driversServices/index.ts#L261) `radiusMeters = radiusKm * 5000` and [L277](../src/services/driversServices/index.ts#L277) `distanceKm = distanceMeters / 5000`.
- **Consequences:** The search radius is 5× what the variable name says (up to 250 km). The returned `distanceKm` is 5× too small, so a driver 10 km away is reported as 2 km.
- **Recommended fix:** Use `1000` in both places. This changes response values, so tell the app team before shipping.

### LOC-10 — HTTP location route upserts driver documents and performs a no-op write
- **Severity:** Medium
- **Evidence:** [Routes/actions.ts:132-146](../Routes/actions.ts#L132-L146): `{ upsert: true }`, plus `Trip.findByIdAndUpdate(tripId, { $set: {} })`. The route uses `optionalAuthenticateJWT` and has no identity check, so anyone can move any driver.
- **Consequences:** An unauthenticated caller can create or move any driver's position and mark them online. Each call also wastes one Trip round-trip.
- **Recommended fix:** Require JWT and `req.user.userID === driverId`, remove the upsert, remove the no-op. Long term, route this through the same location service as the socket path.

### LOC-11 — Missing compound / partial geo index for the real query shape
- **Severity:** Medium
- **Evidence:** Only `{location:'2dsphere'}` and a separate `{online:1}` ([DriverModel.ts:34,48](../src/models/DriverModel.ts#L34)). Queries are `{online:true, location:{$near}}`.
- **Consequences:** `$near` walks the geo index outward and filters `online` per document, so offline drivers inflate scan cost. Low impact at 2,000 drivers, but wasted work.
- **Recommended fix:** A compound `{ location: '2dsphere', online: 1 }`, or a partial 2dsphere index restricted to `online: true`. This becomes moot once hot search moves to Redis. Create the index in the background during a low-traffic window.

### LOC-12 — Per-packet synchronous logging in the hot path
- **Severity:** Medium
- **Evidence:** `logger.info` on every location packet ([Driver.ts:180](../src/SocketEvent/Driver.ts#L180), [Trip.ts:1755-1757](../src/SocketEvent/Trip.ts#L1755-L1757)). [Utils/Logger.ts](../Utils/Logger.ts) wraps `console.log`. On Linux, `process.stdout` writes to files and pipes are **synchronous** (Node.js docs, "A note on process I/O").
- **Consequences:** 500+ blocking writes/s on the event loop, plus log-ingest cost on the host.
- **Recommended fix:** Drop per-packet info logs. Use a sampled debug log plus a counter metric. If structured logging is adopted, use an asynchronous logger such as pino with a transport.

### LOC-13 — No per-socket rate limit on location (or any) events
- **Severity:** High
- **Evidence:** The rate limiter applies only to HTTP in production ([src/app.ts:261-272](../src/app.ts#L261-L272)). No socket middleware throttles events. `maxHttpBufferSize` is the 1 MB default ([Utils/SocketIO.ts:23-35](../Utils/SocketIO.ts#L23-L35)).
- **Consequences:** One misbehaving or malicious client can send thousands of location events per second. Each costs 2–3 DB ops plus, today, a global broadcast. Combined with LOC-01 this is a single-client amplification attack.
- **Recommended fix:** A per-socket token bucket, for example ≤2 location msgs/s with excess silently dropped, plus a per-event budget for other events. Lower `maxHttpBufferSize` to roughly 16–64 KB.

---

## 4. What is already correct
- A GeoJSON `location` field with a 2dsphere index exists and is written in `[lng, lat]` order consistently.
- `trip:location` conditionally updates only an active trip assigned to this driver ([Trip.ts:1730-1731](../src/SocketEvent/Trip.ts#L1730-L1731)). This guard is good and should be kept.
- Location handlers enforce identity (`requireIdentity`) against the token or `user:identify` binding. Note, however, that the legacy identify path is not authenticated; see [realtime-audit.md](realtime-audit.md) RT-01.
- The socket server is `transports: ['websocket']`, so no long-polling overhead and no sticky-session requirement for HTTP polling.

## 5. Target location design (summary; details in the proposal)
1. **Ingest:** validate, rate-limit, then a sequence/timestamp check, then a Redis write (GEO or H3 set + hash with TTL). The handler does not await MongoDB.
2. **Trip fan-out:** small DTO to `trip:{id}` only, throttled server-side to about 1 Hz.
3. **Persistence:** a background flusher bulk-writes snapshots to `drivers` every ~30 s or on state change. Breadcrumbs are batched into `trip_locations`.
4. **Presence:** TTL lease plus a disconnect grace timer, with a sweeper that syncs `online` to MongoDB.
5. **Search:** one bounded query against Redis (with a MongoDB `$geoNear` fallback while Redis is unavailable).

See [realtime-architecture-proposal.md](realtime-architecture-proposal.md) and [realtime-migration-plan.md](realtime-migration-plan.md).
