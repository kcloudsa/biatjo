# Real-Time Platform Audit

Scope: repository discovery, Socket.IO and real-time communication, Redis/caching/database/concurrency, background workers, infrastructure, tests, observability and deployment. Includes the full **Socket.IO event-contract inventory**.
Companion documents: [location-audit.md](location-audit.md) (LOC-*), [dispatch-audit.md](dispatch-audit.md) (DSP-*), [realtime-architecture-proposal.md](realtime-architecture-proposal.md), [realtime-migration-plan.md](realtime-migration-plan.md).
Status: **audit only.** No production code, dependencies or schemas were changed.

---

## 1. Repository discovery

| Item | Finding | Evidence |
|---|---|---|
| Runtime | Node.js **v22.17.0** on the audit machine. README says "Node.js 18+". No `engines` field. | `node -v`; [package.json](../package.json) |
| Language | TypeScript `^5.8.3`, `strict: true`, target ES2022, CommonJS | [tsconfig.json](../tsconfig.json) |
| HTTP framework | Express `^5.1.0` | [src/app.ts](../src/app.ts) |
| Real-time | Socket.IO `^4.8.1`, **websocket transport only**, `allowEIO3: true`, `cors.origin: '*'`. No adapter. | [Utils/SocketIO.ts:23-35](../Utils/SocketIO.ts#L23-L35) |
| Database | MongoDB through Mongoose `^8.16.2` (plus a raw `MongoClient` for Auth.js). The URI scheme is `mongodb://`, so replica-set status is **not determinable from config** (it matters for transactions and change streams). | [Utils/DBConnection.ts](../Utils/DBConnection.ts), [src/lib/db.ts](../src/lib/db.ts) |
| Redis / cache | **None.** No Redis client, no adapter, no queue library. Real-time state lives in MongoDB and in-process `Map`s. | grep for `redis`, `bull`, `adapter`, `h3` |
| Geo | MongoDB 2dsphere on `drivers.location`. No H3. | [src/models/DriverModel.ts:48](../src/models/DriverModel.ts#L48) |
| Entry point | `api/index.ts` creates the HTTP server, attaches Socket.IO and listens on `PORT` (8000 by default) | [api/index.ts](../api/index.ts) |
| Socket auth | `socketAuthMiddleware` (optional JWT in the handshake) plus legacy `user:identify` | [src/SocketEvent/socketAuth.ts](../src/SocketEvent/socketAuth.ts), [UserIdentify.ts](../src/SocketEvent/UserIdentify.ts) |
| HTTP auth on trip routes | `optionalAuthenticateJWT`, which **never rejects** | [src/services/historyServices/index.ts:81-87](../src/services/historyServices/index.ts#L81-L87) |
| Models (real-time) | `User` (`userID`, `role`, `runningTrip`), `Driver` (presence + location), `Trip` (status, negotiations, `allLocations`), `Offer`, `Car` | [src/models/](../src/models/) |
| Background jobs | One `setInterval` (scheduled-trip promoter, 60 s) and one `setInterval` (room-registry cleanup, 60 s). `node-cron` is a dependency but unused in the real-time code. Change-stream watchers exist but are **disabled**. | [scheduledTrips.ts:130-141](../src/SocketEvent/scheduledTrips.ts#L130-L141), [Rooms.ts:61](../src/SocketEvent/Rooms.ts#L61), [api/index.ts:4-19](../api/index.ts#L4-L19) |
| Tests | Jest + ts-jest. One real-time suite: `tests/trips/scheduledTrips.test.ts` (Socket.IO client against real handlers and MongoDB). **Ran during the audit: 12/12 passed.** The other suites (HTTP/REST) were not run. | [tests/](../tests/) |
| Metrics / tracing | None. Logging is `console.*` through [Utils/Logger.ts](../Utils/Logger.ts), plus morgan for HTTP. `/health`-style endpoints in app.ts check MongoDB and the session store. | [src/app.ts:394-468](../src/app.ts#L394-L468) |
| Deployment | `vercel.json` targets `@vercel/node` serverless (`maxDuration: 10`). `.env.railway` exists (with `NODE_ENV=production`). **Which platform serves production sockets cannot be confirmed from the repo.** Vercel serverless functions cannot hold WebSocket connections. | [vercel.json](../vercel.json), `.env.railway` |
| Build artefacts | `dist/` is committed (a pre-commit hook builds and `git add dist`) | [package.json](../package.json) `pre-commit` |

### 1.1 Socket handler registration
`io.on('connection')` registers, per socket, in this order ([Utils/SocketIO.ts:44-102](../Utils/SocketIO.ts#L44-L102)): `syncUserTrips` (if token-authenticated), `userIdentifyEvents`, `listen:test` (non-production), `joinEvents`, `driverEvents`, `riderEvents`, `tripEvents`, `disconnect`.
Every handler is registered **once per connection**, with no nested `socket.on` inside handlers. **No duplicate-listener bug was found.** The only repeatable side effect is that `user:identify` may be sent many times, and each call re-runs `syncUserTrips` (a DB query plus a full trip dump).

### 1.2 Rooms in use

| Room | Members | Joined at | Left at |
|---|---|---|---|
| `drivers:online` | Captains | `user:identify` with role=driver ([UserIdentify.ts:67-69](../src/SocketEvent/UserIdentify.ts#L67-L69)), `driver:online` ([Driver.ts:71](../src/SocketEvent/Driver.ts#L71)) | `driver:offline` (L128), disconnect (implicit) |
| `trip:{tripId}` | Rider, assigned driver, **and any captain who joins an unassigned trip** | Trip creation, `trip:accept`, `trip:start`, `trip:join`, `syncUserTrips` | `trip:leave`, disconnect |
| `user:{userId}` | All sockets of a user | `syncUserTrips` ([scheduledTrips.ts:149](../src/SocketEvent/scheduledTrips.ts#L149)) | disconnect |

Note: [socket_event_reference.txt](../socket_event_reference.txt) documents `drivers_online` and `driver:<driverId>` rooms. **Neither exists in code.** The code uses `drivers:online` and `user:<id>`.

---

## 2. Findings: Socket.IO & real-time communication

### RT-01 — Legacy `user:identify` allows impersonation of any user (authentication bypass)
- **Severity:** Critical (security)
- **Evidence:** [UserIdentify.ts:9-81](../src/SocketEvent/UserIdentify.ts#L9-L81) binds `socket.data.userId = userId` from the payload after checking only that the user exists, is active and is verified. It is enabled unless `SOCKET_REQUIRE_AUTH=true` ([socketAuth.ts:32-33](../src/SocketEvent/socketAuth.ts#L32-L33)). **`SOCKET_REQUIRE_AUTH` is not present in `.env` or `.env.railway`.** [docs/sockets.md](sockets.md) acknowledges the gap.
- **Consequences:** Anyone who knows or guesses a `userID` can act as that rider or captain: accept trips, cancel trips, send locations, read trip state via `trip:sync`. Every per-event `requireIdentity` check rests on this binding.
- **Recommended fix:** Ship the token in all mobile builds, then set `SOCKET_REQUIRE_AUTH=true`. In the meantime, log and count legacy identifies to track adoption. Optionally require a short-lived signed socket ticket for legacy clients.

### RT-02 — Global broadcasts (`io.emit`) on high-frequency and presence events
- **Severity:** Critical
- **Evidence:** `driver:location:update` ([Driver.ts:184](../src/SocketEvent/Driver.ts#L184)), `driver:online` (L74), `driver:offline` (L131), HTTP `trip:new`/`rider:request_trip`/`driver:online` ([Routes/actions.ts:86](../Routes/actions.ts#L86), [L255](../Routes/actions.ts#L255), [L320](../Routes/actions.ts#L320)). The dormant [RealTime/DriverWatch.ts](../RealTime/DriverWatch.ts) would emit three global events per driver write if re-enabled.
- **Consequences:** See [location-audit.md](location-audit.md) LOC-01: roughly 10⁶ frames/s at target, plus data exposure.
- **Recommended fix:** No `io.emit` for domain events. Target `user:{id}`, `trip:{id}` or an `admin` room. Add a lint rule or code-review check. Keep DriverWatch disabled, or delete it.

### RT-03 — Disconnect does no cleanup (presence, registries, offers)
- **Severity:** Critical (see LOC-04, DSP C4)
- **Evidence:** [Utils/SocketIO.ts:95-101](../Utils/SocketIO.ts#L95-L101). The `trackLeave` cleanup is commented out.
- **Recommended fix:** A disconnect hook with a grace period. Presence is lease-based (see the proposal §3.2).

### RT-04 — Unbounded in-process room registry (memory leak) that is also unsafe for multiple instances
- **Severity:** High
- **Evidence:** [Rooms.ts:14-17](../src/SocketEvent/Rooms.ts#L14-L17): `tripMembers` (room → socketId → info) is written on every `trip:join` ([Join.ts:208](../src/SocketEvent/Join.ts#L208)) and removed only by an explicit `trip:leave`. The cleanup job (L50-L58) clears `userRooms` and `userLastSeen` but **never `tripMembers`**, and disconnects never call `trackLeave`.
- **Consequences:** `tripMembers` grows by one entry per (join × socket id). Socket ids change on every reconnect, so with 2,000 mobile clients reconnecting it grows without bound until the process restarts. Separately, `userRooms` expires 5 minutes after the last join, even for active users, so `trip:leave` without `tripId` ([Join.ts:315-325](../src/SocketEvent/Join.ts#L315-L325)) fails for long trips. None of this state is shared between instances.
- **Recommended fix:** Delete the registry. Socket.IO already tracks membership (`socket.rooms`, `io.in(room).fetchSockets()`, which is adapter-aware). For "leave all", iterate `socket.rooms`.

### RT-05 — No socket-level rate limiting, payload limits or validation framework
- **Severity:** High
- **Evidence:** No `socket.use` middleware. `maxHttpBufferSize` is the 1 MB default. Validation is ad hoc per handler ([location-audit.md](location-audit.md) LOC-06, LOC-13).
- **Recommended fix:** A `socket.use((packet, next) => …)` middleware that applies a per-event token bucket, a schema (zod) per event, and a payload size cap. Lower `maxHttpBufferSize` to about 64 KB.

### RT-06 — Error responses are broadcast to rooms
- **Severity:** Medium
- **Evidence:** `trip:negotiate` and `offer:send` emit `{success:false, error}` to the trip room on validation failures ([Trip.ts:1302](../src/SocketEvent/Trip.ts#L1302), [L1323](../src/SocketEvent/Trip.ts#L1323), [L1792](../src/SocketEvent/Trip.ts#L1792), …). `trip:location` emits errors to the room (L1672, L1691, L1703, L1747). `trip:start` emits failures to the room (L665).
- **Consequences:** Other participants receive another user's errors. Clients must filter them, and a hostile client can spam a room by sending invalid packets.
- **Recommended fix:** Send errors only through the ack callback. This is a contract change for clients that listen for failure events in the room, so phase it in (see the migration plan, step 2.6).

### RT-07 — Event names are reused in both directions with different payloads
- **Severity:** Low (contract hygiene)
- **Evidence:** `driver:online`, `driver:offline`, `rider:request_trip`, `trip:update`, `trip:completed`, `offer:send` are both client→server commands and server→client notifications, with different shapes (see §5).
- **Consequences:** Confusing for client developers. A client listening for `trip:update` also "receives" names it emits, by convention only. Not a runtime bug.
- **Recommended fix:** Keep the existing names for compatibility. For new events, use the convention commands `domain:verb` and notifications `domain:verbed`/`domain:update`.

### RT-08 — No Socket.IO adapter: cannot run more than one instance
- **Severity:** High (availability and scale-out)
- **Evidence:** `new Server(httpServer, {...})` with no adapter ([SocketIO.ts:23](../Utils/SocketIO.ts#L23)).
- **Consequences:** With two or more instances, room emits reach only local sockets (see DSP C6). A single instance is a single point of failure, and every deploy disconnects every client at once.
- **Recommended fix:** `@socket.io/redis-adapter` (Pub/Sub) or `@socket.io/redis-streams-adapter`. Comparison in the proposal §5.

### RT-09 — Connection-time cost: a DB lookup per handshake plus a full trip dump
- **Severity:** Medium
- **Evidence:** `socketAuthMiddleware` → `UserModel.findOne` ([socketAuth.ts:84](../src/SocketEvent/socketAuth.ts#L84)). `syncUserTrips` → `Trip.find` returning full documents, including `allLocations` ([scheduledTrips.ts:150-155](../src/SocketEvent/scheduledTrips.ts#L150-L155)).
- **Consequences:** A reconnect storm (deploy, network blip) of 2,000 captains causes 4,000 queries within seconds and large payloads. This is tolerable on MongoDB, but it also amplifies LOC-03.
- **Recommended fix:** Project `allLocations` and `negotiations` out of `trip:sync`. Cache user auth facts briefly (for example, Redis with 60 s TTL). Add server-side jitter, and use Socket.IO's `connectionStateRecovery` where it fits.

### RT-10 — Token-authenticated captains do not rejoin the dispatch audience on reconnect
- **Severity:** High (lost trips)
- **Evidence:** On connection, only `syncUserTrips` runs ([SocketIO.ts:48-52](../Utils/SocketIO.ts#L48-L52)). `drivers:online` is joined only by `driver:online` or `user:identify`.
- **Consequences:** After a network blip, a captain still marked `online:true` in the DB receives no new trips until the app re-sends `driver:online`. Whether the app does this cannot be verified from the backend repo.
- **Recommended fix:** On connect, if the user is a driver with a valid presence lease (or `Driver.online`), rejoin the dispatch audience automatically.

### RT-11 — CORS `*` and `allowEIO3` on the socket server
- **Severity:** Low
- **Evidence:** [SocketIO.ts:24-29](../Utils/SocketIO.ts#L24-L29). The HTTP CORS allowlist also contains `'*'` ([app.ts:276-281](../src/app.ts#L276-L281)).
- **Recommended fix:** Restrict origins to the dashboard domains (mobile clients do not send `Origin`). Drop `allowEIO3` once no v2 clients remain; confirm with the app team.

---

## 3. Findings: Redis, caching, database & concurrency

### RT-12 — MongoDB is the real-time state store (hot path write amplification)
- **Severity:** Critical. See LOC-02, LOC-03.
- Summary: presence, live location and per-packet breadcrumbs are all synchronous MongoDB writes. There is no cache layer.

### RT-13 — Check-then-act races across lifecycle handlers
- **Severity:** Critical/High. See DSP-08, DSP-09, DSP-10, DSP-11.
- Pattern: `findById`, then a JavaScript check, then an unconditional write or `doc.save()`. Correct examples to copy already exist in the codebase: `trip:cancel`, socket `trip:completed`, the promoter.

### RT-14 — Multi-document operations without transactions or idempotent ordering
- **Severity:** Medium
- **Evidence:** `trip:start` (3 saves, [Trip.ts:723-727](../src/SocketEvent/Trip.ts#L723-L727)). `trip:completed` (trip, then rider, then driver, L936-L989). `offer:accept` (trip, then offer, with rollback). `DELETE /user` (driver, then user).
- **Consequences:** A crash mid-sequence leaves `runningTrip` inconsistent. Nothing reads `runningTrip` for decisions today (the busy check uses Trip status), so impact is limited, but it is misleading data.
- **Recommended fix:** Order the writes so that the authoritative write comes first and the derived writes are idempotent `updateOne`s. Use transactions where atomicity matters, **after confirming the MongoDB deployment is a replica set**, which the URI does not reveal.

### RT-15 — Indexes vs. query shapes

| Query | Index present | Gap |
|---|---|---|
| `Driver {online, location $near}` | `location 2dsphere`, `online` | Compound or partial (LOC-11) |
| `Driver {driverId}` | unique | — |
| Busy check `Trip {driverId, status ∈ active}` | `driverId`, `status` separately | `{ driverId: 1, status: 1 }` |
| `syncUserTrips {$or:[driverId,riderId], status}` | singles | `{driverId:1,status:1}`, `{riderId:1,status:1}` |
| Promoter `Trip {status:'scheduled', tripTime}` | `{status:1, tripTime:1}` | — (good) |
| Schedule conflict `Trip {driverId, isScheduled, status, tripTime}` | singles | `{driverId:1, status:1, tripTime:1}` |
| `Offer {tripId, driverId, riderId, role, status}` | `tripId` | Acceptable |
| `GET /api/alltrips?search=` | none | **Unescaped user input in `new RegExp`** ([actions.ts:488](../Routes/actions.ts#L488)): ReDoS and full collection scan |

### RT-16 — Unbounded queries on HTTP endpoints next to the real-time system
- **Severity:** Medium
- **Evidence:** `GET /api/onlineoffline` returns all drivers ([driversServices/index.ts:74](../src/services/driversServices/index.ts#L74)). `GET /api/trips/all` returns every open trip with no limit ([actions.ts:451-470](../Routes/actions.ts#L451-L470)). `/trips/rider/nopage/:riderId` has no limit. Several of these endpoints have authentication commented out ([src/api/Drivers/index.ts:21-30](../src/api/Drivers/index.ts#L21-L30)).
- **Recommended fix:** Pagination caps, projections that exclude `allLocations`, and authentication.

---

## 4. Findings: background workers, infrastructure, tests, observability, deployment

### RT-17 — Scheduled promoter runs on every instance and processes serially
- **Severity:** Low (correct but wasteful)
- **Evidence:** [scheduledTrips.ts:98-141](../src/SocketEvent/scheduledTrips.ts#L98-L141). It starts in `setupSocket` on every process. The loop performs one `findOneAndUpdate` per due trip, sequentially.
- **Consequences:** The conditional update makes it safe. With N instances, each scans every minute. Emits from an instance only reach its own local sockets (RT-08) until an adapter exists.
- **Recommended fix:** A Redis leader lock (`SET promoter:lock NX PX 55000`), or move it to the worker process. This is acceptable as-is for a single instance.

### RT-18 — Deployment target is ambiguous; Vercel config cannot host sockets
- **Severity:** High
- **Evidence:** [vercel.json](../vercel.json) routes all traffic to the serverless `api/index.ts` with `maxDuration: 10`. On Vercel, `httpServer.listen` never runs as a long-lived server, so WebSockets would not work. `.env.railway` suggests Railway is the real host.
- **Recommended fix:** Document the production host. Run the socket server as a long-lived process (Railway, a container, or a VM). If Vercel stays for the REST API, separate the two deliberately. Add graceful shutdown: on SIGTERM stop accepting connections, `io.close()`, drain, then exit. None exists today.

### RT-19 — No observability for the real-time path
- **Severity:** High (you cannot verify 2,000 captains without it)
- **Evidence:** No metrics, no event-loop-lag monitoring, no per-event latency, no connection gauges. Logging is unstructured `console.*`, and `trip:accepted` is logged with `console.error` ([Trip.ts:644](../src/SocketEvent/Trip.ts#L644)).
- **Recommended fix:** `prom-client` (or OpenTelemetry) with these minimum metrics: connected sockets by role, events/s by name, handler latency histogram, ack error rate, event-loop lag (`perf_hooks.monitorEventLoopDelay`), MongoDB op latency, Redis latency, dispatch funnel (offered → accepted → timeout), and accept conflicts. Use structured JSON logs (pino) with `tripId`/`driverId` correlation.

### RT-20 — Test coverage of the real-time path is narrow
- **Severity:** Medium
- **Evidence:** Only the scheduled-trip suite exercises sockets (12 tests, passing). There are no tests for concurrent accept, cancel/accept races, duplicate requests, disconnect/presence, location throttling, or multi-instance delivery. No load test exists.
- **Recommended fix:** Add race tests (fire N `trip:accept` concurrently and assert exactly one winner), presence-expiry tests, contract tests for each event in §5, and a load-test harness (for example k6 with the socket.io extension, Artillery's Socket.IO engine, or a custom `socket.io-client` swarm) simulating 2,000 captains at the real GPS interval.

### RT-21 — Event-loop blocking analysis
- **Severity:** Medium
- **Findings:** **No synchronous filesystem I/O** in any real-time path (grep found no `fs.*Sync` or `fs` usage in `src/`, `Utils/`, `Routes/`, `RealTime/` or `api/`). **No CPU-heavy computation** (the haversine util [Utils/EarthRadiusInKm.ts](../Utils/EarthRadiusInKm.ts) is unused in hot paths). The actual event-loop costs are: (1) **JSON serialization of large payloads × fan-out** (RT-02, LOC-03), (2) **synchronous stdout logging** per packet (LOC-12), (3) Mongoose document hydration of full trip docs on every location update (LOC-03).
- **Recommended fix:** Covered by LOC-01, LOC-03 and LOC-12. Use `.lean()` and projections on hot reads.

---

## 5. Event-contract inventory

All events are registered in [Utils/SocketIO.ts](../Utils/SocketIO.ts) and [src/SocketEvent/](../src/SocketEvent/). "Ack" means the optional callback. Every ack follows `{ success: boolean, error?: string, err?: string, code?: string, ... }`. `code ∈ {NOT_IDENTIFIED, NOT_ALLOWED, EMAIL_NOT_VERIFIED}` comes from `requireIdentity`.

### 5.1 Connection

| Item | Contract |
|---|---|
| Path / transport | `/socket.io/`, `transports: ['websocket']`, EIO3 allowed |
| Handshake auth | `auth: { token }` or `Authorization: Bearer <token>`. Optional unless `SOCKET_REQUIRE_AUTH=true` |
| `connect_error.data` | `{ code: 'UNAUTHORIZED' \| 'EMAIL_NOT_VERIFIED' \| 'NOT_ALLOWED' \| 'NOT_IDENTIFIED' \| 'AUTH_ERROR', message }` |
| On connect (token) | Server joins `user:{id}` and the active/scheduled trip rooms, then emits `trip:sync` |

### 5.2 Client → server

| Event | Handler (file:line) | Payload (as read by code) | Ack (success) | Server emits | Notes / drift vs [docs/sockets.md](sockets.md) |
|---|---|---|---|---|---|
| `user:identify` | [UserIdentify.ts:9](../src/SocketEvent/UserIdentify.ts#L9) | `{ userId, role: 'driver'\|'rider' }` | `{ success:true }` | `trip:sync` (self) | Legacy, impersonable (RT-01). role=driver joins `drivers:online` |
| `listen:test` | [SocketIO.ts:81](../Utils/SocketIO.ts#L81) | any | none | `listen:res` to all others | Non-production only |
| `rider:ping` | [Rider.ts:4](../src/SocketEvent/Rider.ts#L4) | any | none | `rider:pong` (self) `{ok, at}` | |
| `driver:online` | [Driver.ts:25](../src/SocketEvent/Driver.ts#L25) | `{ driverId, lat, lng }` | `{ success, driver }` (pre-update doc) | `driver:online` **to all** `{driverId, lat, lng, updatedAt}` | Joins `drivers:online` |
| `driver:offline` | [Driver.ts:82](../src/SocketEvent/Driver.ts#L82) | `{ driverId, lat, lng }` (lat/lng **required**) | `{ success, driver }` (pre-update) | `driver:offline` **to all** | Leaves `drivers:online` |
| `driver:location` | [Driver.ts:144](../src/SocketEvent/Driver.ts#L144) | `{ driverId, lat, lng }` | `{ success, driver }` (pre-update) | `driver:location:update` **to all** `{success, driver, updatedAt}` | `socket_event_reference.txt` claims trip-room only, which is wrong |
| `trip:join` | [Join.ts:68](../src/SocketEvent/Join.ts#L68) | `{ tripId, userId, role }` | `{ success, message, tripId, userId, role, room }` | `trip:join:status` (self, also on failure); `trip:user-joined` to room `{userId, role, socketId}` | Driver must be `online` |
| `trip:leave` | [Join.ts:243](../src/SocketEvent/Join.ts#L243) | `{ tripId?, userId }` | `{ success, ..., room \| rooms }` | `trip:leave:status` (self); `trip:user-left` to room | No-tripId variant depends on the leaky registry (RT-04) |
| `rider:request_trip` | [Trip.ts:348](../src/SocketEvent/Trip.ts#L348) | `{ riderId, pickup:{lat,lng,address?}, dropoff:{…}, initialFare?, loadDescription?, loadWeight?, carKind?, transportType?, isScheduled?, tripTime? (ms or s) }` | `{ success, trip, ...payload }` | `trip:new` → `drivers:online`; `rider:request_trip` → self + `drivers:online` | Not idempotent (DSP-16) |
| `trip:accept` | [Trip.ts:509](../src/SocketEvent/Trip.ts#L509) | `{ tripId, driverId, riderId, amount }` (amount **required**, > 0) | `{ success, trip }` | `trip:accepted` → room `{tripId, driverId, riderId, status, agreedFare}` | Errors use `err` and/or `error`. Docs list `amount` |
| `trip:start` | [Trip.ts:657](../src/SocketEvent/Trip.ts#L657) | `{ tripId, driverId, riderId, lat, lng }` (all **required**) | `{ success, trip }` | `trip:started` → room `{ trip }`; on failure (after identity) `trip:started` `{success:false, err, ...}` | **Drift:** docs say `{ tripId, driverId? }` |
| `trip:cancel` | [Trip.ts:743](../src/SocketEvent/Trip.ts#L743) | `{ tripId, riderId, driverId? }` | `{ success, trip }` | `trip:cancelled` → `drivers:online` **and** room `{tripId, driverId, riderId, status}` | **Drift:** docs say `{ tripId, userId?, reason? }`; code requires `riderId` and ignores `reason` |
| `trip:update` | [Trip.ts:830](../src/SocketEvent/Trip.ts#L830) | `{ tripId, status }` | `{ success, trip }` | `trip:update` → room `{tripId, status}` | No transition rules (DSP-10) |
| `trip:completed` | [Trip.ts:902](../src/SocketEvent/Trip.ts#L902) | `{ tripId }` | `{ success, trip }` | `trip:completed` → room `{ success, trip }` | `socket_event_reference.txt` lists `fare`, which is ignored |
| `trip:negotiate` | [Trip.ts:1280](../src/SocketEvent/Trip.ts#L1280) | `{ tripId, from:'driver'\|'rider', amount, userId }` | `{ success, trip }` | `trip:negotiation:update` → room (success **and** errors) `{success, tripId, userId, from, amount, driverId, riderId, negotiationCount, maxNegotiations, status}` | Driver count limited per pair |
| `trip:location` | [Trip.ts:1659](../src/SocketEvent/Trip.ts#L1659) | `{ driverId, tripId, lat, lng }` | `{ success, driver }` | `trip:location:update` → room `{ trip (full doc), lat, lng, updatedAt }`; errors to room `{success:false, err, updatedAt}` | Heavy payload (LOC-03) |
| `offer:send` | [Trip.ts:1772](../src/SocketEvent/Trip.ts#L1772) | `{ tripId, riderId, driverId, amount, role }` | `{ success, offer }` | `offer:send` **and** `offer:update` → room `{success, offerId, tripId, riderId, driverId, amount, role, status, negotiationCount:0, maxNegotiations}` | No limit enforced (DSP-05) |
| `offer:cancel` | [Trip.ts:1913](../src/SocketEvent/Trip.ts#L1913) | `{ offerId, userId }` | `{ success, offer }` | `offer:update` → room | **Drift:** docs say "offer identifier and tripId" |
| `offer:accept` | [Trip.ts:1987](../src/SocketEvent/Trip.ts#L1987) | `{ offerId, userId }` | `{ success, offer, trip }` | `offer:update` → room `{…, status:'accepted', trip}` | Counter-party only |
| `disconnect` | [SocketIO.ts:95](../Utils/SocketIO.ts#L95) | — | — | — | Log only (RT-03) |

### 5.3 Server → client

| Event | Audience | Payload | Emitted from |
|---|---|---|---|
| `trip:sync` | self | `{ userId, trips: Trip[] }` (full docs) | [scheduledTrips.ts:155](../src/SocketEvent/scheduledTrips.ts#L155) |
| `listen:res` | all except sender (non-production) | `{ ok, from, data, at }` | SocketIO.ts:83 |
| `rider:pong` | self | `{ ok, at }` | Rider.ts:6 |
| `driver:online` / `driver:offline` | **all sockets** | `{ driverId, lat, lng, updatedAt }` | Driver.ts:74/131; actions.ts:86 |
| `driver:location:update` | **all sockets** (socket path); trip room (HTTP path) | socket: `{ success, driver, updatedAt }` · HTTP: `{ driverId, lat, lng }` (**two shapes**) | Driver.ts:184; actions.ts:149 |
| `trip:new` | `drivers:online` (socket) / **all** (HTTP) | `{ tripId, riderId, pickup, dropoff, loadDescription, loadWeight, carKind, transportType, isScheduled, tripTime, status, initialFare? }` | Trip.ts:431; actions.ts:255 |
| `rider:request_trip` | self + `drivers:online` (socket) / **all** (HTTP) | trip summary + `searchRadiusKm`, `nearbyDrivers[{driverId,lastLocation}]` | Trip.ts:496-497; actions.ts:320 |
| `trip:accepted` | trip room | `{ tripId, driverId, riderId, status, agreedFare }` | Trip.ts:637; actions.ts:380 |
| `trip:started` | trip room | `{ trip }` or failure shape | Trip.ts:665, 730 |
| `trip:cancelled` | `drivers:online` + trip room | `{ tripId, driverId, riderId, status }` | Trip.ts:806, 812 |
| `trip:update` | trip room (+ personal rooms from the promoter) | `{ tripId, status }` | Trip.ts:888; actions.ts:442; scheduledTrips.ts:124 |
| `trip:scheduled_due` | trip room + `user:{rider}` + `user:{driver}` | `{ tripId, driverId, riderId, status, tripTime, agreedFare }` | scheduledTrips.ts:125 |
| `trip:completed` | trip room | socket: `{ success, trip }` · HTTP: `{ tripId, fare }` (**two shapes**) | Trip.ts:991; actions.ts:647 |
| `trip:negotiation:update` | trip room | see `trip:negotiate` | Trip.ts:1302-1649; actions.ts:711-938 |
| `trip:location:update` | trip room | `{ trip, lat, lng, updatedAt }` or `{ success:false, err, updatedAt }` | Trip.ts:1672-1759 |
| `trip:join:status` / `trip:leave:status` | self | operation result | Join.ts |
| `trip:user-joined` / `trip:user-left` | room except sender | `{ userId, role?, socketId }` | Join.ts:227, 308, 331 |
| `offer:send` / `offer:update` | trip room | offer state | Trip.ts:1792-2150 |
| `db:driver:updated`, `db:driver:deleted`, `driver:presence` | all (dormant: watcher disabled) | — | RealTime/DriverWatch.ts |

### 5.4 Contract drift summary
1. [socket_event_reference.txt](../socket_event_reference.txt) is outdated (room names, audiences, payloads). [docs/sockets.md](sockets.md) is closer but drifts on `trip:start`, `trip:cancel`, `offer:cancel` and `offer:accept`.
2. Two payload shapes each for `driver:location:update` and `trip:completed`, depending on whether the HTTP or the socket path triggered them.
3. Mixed error keys: `err` vs `error`.

**Recommendation:** freeze this inventory as the compatibility contract for the migration. Any change to an audience or payload must be listed in the migration plan with a client-compatibility note.

---

## 6. Performance audit checklist (task B) — cross-reference

| # | Item | Result | Finding |
|---|---|---|---|
| 1 | Synchronous / blocking disk I/O | No `fs` usage. Stdout logging is synchronous on Linux pipes and files | LOC-12 |
| 2 | Filesystem ops in hot paths | None found | — |
| 3 | Excessive MongoDB writes on GPS | 2–3 ops per packet, plus a 2dsphere rewrite and an unbounded `$push` | LOC-02, LOC-03 |
| 4 | Unbounded Maps/Sets/arrays/caches | `tripMembers` Map; `Trip.allLocations` array | RT-04, LOC-03 |
| 5 | Memory leaks / stale driver records | Registry leak; drivers never go offline | RT-04, LOC-04 |
| 6 | O(N) scans / inefficient nearby search | Up to 100 sequential geo queries; unlimited results; `GET /onlineoffline` full scan | LOC-08, RT-16 |
| 7 | Missing geospatial indexing | 2dsphere exists; compound or partial missing | LOC-11 |
| 8 | Duplicate event listeners | None found | §1.1 |
| 9 | Broadcasts to unnecessary clients | Location, presence, trip:new, nearby list, cancel | LOC-01, DSP-01, DSP-02, DSP-18, RT-02 |
| 10 | Blocking CPU on event loop | Serialization × fan-out, full-document hydration | RT-21 |
| 11 | Redis hot keys / excessive commands | N/A (no Redis). Design guidance in the proposal §4.4 | — |
| 12 | Unbounded queues/timers/retries/buffers | No queues. Two intervals (bounded). Socket.IO per-socket send buffers are unbounded under global fan-out | RT-02 |
| 13 | Missing backpressure / rate limits | No socket rate limits; 1 MB buffer | RT-05, LOC-13 |
| 14 | Database race conditions | Accept (HTTP), driver double-accept, start/cancel, arbitrary status | DSP-08…11 |
| 15 | Lost updates / stale GPS / reconnect bugs | `trip.fare` lost updates; no GPS ordering; dispatch room not rejoined | DSP-06, LOC-05, RT-10 |
