# Order Distribution, Driver Matching & Trip Lifecycle Audit

Scope: trip creation, how captains are found and notified, negotiation and offers, acceptance, and the full status lifecycle across the socket handlers **and** the parallel HTTP routes. Includes the concurrency and correctness scenarios.
Status: **audit only.** No production code was changed.

Severity scale: **Critical** · **High** · **Medium** · **Low** (as defined in [location-audit.md](location-audit.md)).

---

## 1. How dispatch works today

### 1.1 Model
This system is **broadcast and negotiate**, not push-to-one-driver dispatch:

1. A rider creates a trip with `rider:request_trip` ([src/SocketEvent/Trip.ts:348-503](../src/SocketEvent/Trip.ts#L348-L503)) or `POST /api/riders/request-trip` ([Routes/actions.ts:175-328](../Routes/actions.ts#L175-L328)). The status is `requested`, or `negotiating` if `initialFare > 0`.
2. `trip:new` goes to **every socket in `drivers:online`**, regardless of distance or vehicle type ([Trip.ts:431-444](../src/SocketEvent/Trip.ts#L431-L444)). The HTTP route sends it to **every connected socket** ([actions.ts:255](../Routes/actions.ts#L255)).
3. A nearby search runs (see [location-audit.md](location-audit.md) LOC-08). **Its result is not used to target anyone.** It is attached to a second broadcast, `rider:request_trip`, sent to all online drivers ([Trip.ts:496-497](../src/SocketEvent/Trip.ts#L496-L497)), or to everyone over HTTP ([actions.ts:320](../Routes/actions.ts#L320)).
4. Captains may haggle through two parallel mechanisms:
   - `trip:negotiate` (pair-scoped counters embedded in `Trip.negotiations`, [Trip.ts:1280-1658](../src/SocketEvent/Trip.ts#L1280-L1658)), mirrored by `POST /api/trips/negotiate` ([actions.ts:662](../Routes/actions.ts#L662)).
   - `offer:send` / `offer:cancel` / `offer:accept` (separate `offers` collection, [Trip.ts:1772-2157](../src/SocketEvent/Trip.ts#L1772-L2157)).
5. Acceptance is any of: driver `trip:accept` ([Trip.ts:509-656](../src/SocketEvent/Trip.ts#L509-L656)), `offer:accept` by the counter-party, or HTTP `POST /api/trips/accept` ([actions.ts:335-394](../Routes/actions.ts#L335-L394)).
6. Progress: `trip:update` (generic status setter), `trip:start` sets `running`, `trip:completed` sets `completed`, `trip:cancel` (rider only) sets `cancelled`. HTTP mirrors exist for update and complete.
7. Scheduled trips: accepted far in advance they are parked as `scheduled`. A once-a-minute promoter moves them to `accepted` 10 min before `tripTime` ([scheduledTrips.ts:98-141](../src/SocketEvent/scheduledTrips.ts#L98-L141)).

There is **no offer TTL, no dispatch timeout, no sequential or batched offering, no driver-side reservation, and no re-dispatch** when no one responds. A trip stays `requested`/`negotiating` until someone acts.

### 1.2 Status set
`requested | negotiating | scheduled | accepted | driver_on_the_way | driver_arrived | running | completed | cancelled` ([src/models/TripModel.ts:46-57](../src/models/TripModel.ts#L46-L57), [src/interfaces/ITrip.ts](../src/interfaces/ITrip.ts)).
"Busy" means `accepted | driver_on_the_way | driver_arrived | running` (`ACTIVE_TRIP_STATUSES`, [scheduledTrips.ts:8-13](../src/SocketEvent/scheduledTrips.ts#L8-L13)).

### 1.3 Intended transitions vs. what is enforced

```
requested ─┬─► negotiating ─┬─► accepted ─► driver_on_the_way ─► driver_arrived ─► running ─► completed
           │                └─► scheduled ──(promoter, T-10m)──► accepted
           └──────────────────► accepted / scheduled
any non-terminal ─► cancelled (rider)
```

| Writer | Guarded by current status? |
|---|---|
| socket `trip:accept`, `offer:accept` | **Yes:** `status ∈ {requested,negotiating} AND driverId=null` (atomic) |
| socket `trip:completed` | **Yes:** `status ∈ {running, driver_arrived, driver_on_the_way}` |
| socket `trip:cancel` | **Yes:** `status ∉ {cancelled, completed}` |
| promoter | **Yes:** `status = scheduled` |
| socket `trip:start` | **No.** Checks in memory, then `doc.save()` |
| socket `trip:update` | **No.** `findByIdAndUpdate(tripId, {$set:{status}})` |
| socket `trip:negotiate`, `offer:send` | Partially (negotiate yes; `offer:send` trip write no) |
| HTTP `/trips/accept` | **No.** Read, then `doc.save()` |
| HTTP `/trips/update`, `/trips/complete` | **No**, and **no authentication** |

---

## 2. Findings: distribution & matching

### DSP-01 — Every new trip is broadcast to every online captain (no geographic targeting)
- **Severity:** Critical (scalability, privacy, product)
- **Evidence:** [Trip.ts:431](../src/SocketEvent/Trip.ts#L431) `io.to(DRIVERS_ONLINE_ROOM).emit('trip:new', …)`. The `nearbyDrivers` result is computed afterwards and not used for targeting.
- **Consequences:** At 2,000 captains, each request produces 2 × 2,000 = 4,000 frames (with DSP-02). A captain 300 km away receives a trip they can never serve. Every captain receives every rider's pickup and dropoff, a privacy exposure. Under load, many far-away captains race to accept or negotiate, which increases contention.
- **Recommended fix:** Target the k nearest eligible captains (online, fresh lease, not busy, matching `carKind`/`transportType`) and emit to their **personal rooms** `user:{driverId}`, which already exist ([Rooms.ts:3](../src/SocketEvent/Rooms.ts#L3), joined by `syncUserTrips`). Widen in waves if nobody responds within T seconds. Keep `trip:new` as the event name and payload so the app does not change. Only the audience changes.

### DSP-02 — The nearby-driver list (with live positions) is broadcast to all captains
- **Severity:** High (privacy, bandwidth)
- **Evidence:** [Trip.ts:473-497](../src/SocketEvent/Trip.ts#L473-L497): `nearbyDrivers: [{driverId, lastLocation}]` emitted to `drivers:online`. Over HTTP it goes to everyone ([actions.ts:320](../Routes/actions.ts#L320)).
- **Consequences:** Captains learn competitors' ids and positions. The payload grows with density.
- **Recommended fix:** Send the `rider:request_trip` echo only to the requesting rider, as a count or approximate positions. Captains need `trip:new` only.

### DSP-03 — The matching query ignores vehicle type, busy state and freshness
- **Severity:** High
- **Evidence:** The filter is only `{ online: true, location: {$near} }` ([Trip.ts:458-466](../src/SocketEvent/Trip.ts#L458-L466)). `Trip.carKind` and `transportType` exist ([TripModel.ts:65-87](../src/models/TripModel.ts#L65-L87)) but are not matched against the captain's car ([src/models/carModel.ts](../src/models/carModel.ts)).
- **Consequences:** Busy captains and stale captains (LOC-04) are "found". The rider is told cars are nearby when none can serve them.
- **Recommended fix:** Maintain an "available" set in Redis (online, fresh, not busy), keyed per vehicle class, and search only that set.

### DSP-04 — No offer lifecycle: no expiry, no timeout, no re-dispatch
- **Severity:** High
- **Evidence:** The `offers` collection has `status ∈ {negotiating, accepted, cancelled}` and no `expiresAt` ([src/models/offerModel.ts](../src/models/offerModel.ts)). Trips have no dispatch deadline. Nothing ever times out except scheduled promotion.
- **Consequences:** Trips can sit in `requested` forever (they appear in `GET /api/trips/all`). Offers made to a captain who went offline stay acceptable indefinitely. When a rider accepts an offer hours later, it binds a captain who may be anywhere. There is no "no captain found" outcome.
- **Recommended fix:** Add `expiresAt` (for example now + 30–60 s) to offers and a dispatch deadline to trips. Accept only `WHERE expiresAt > now` (an atomic condition, not a separate check). Expiry is driven by Redis key TTL or a lightweight delayed job. On expiry, either widen the search or emit `trip:no_drivers` to the rider. All of this is additive to the schema.

### DSP-05 — Two parallel negotiation systems with inconsistent semantics
- **Severity:** Medium
- **Evidence:** `trip:negotiate` maintains `Trip.negotiations[]` counters with a max of 3 per pair. `offer:send` writes `offers` and **does not enforce the limit**: the check is commented out ([Trip.ts:1849-1867](../src/SocketEvent/Trip.ts#L1849-L1867)), yet `countDocuments` still runs and its result is discarded (L1840-L1847), which is a wasted query. It always reports `negotiationCount: 0` (L1893).
- **Consequences:** The fare limit can be bypassed through `offer:send`. Two sources of truth exist for "current offer". Extra DB cost.
- **Recommended fix:** Decide with the product owner which one is canonical. Remove the dead `countDocuments`, or re-enable the limit.

### DSP-06 — `trip.fare` is a single shared "current offer" overwritten by every bidder
- **Severity:** High (correctness)
- **Evidence:** Each driver negotiation sets `fare: amount` on the trip ([Trip.ts:1476](../src/SocketEvent/Trip.ts#L1476)). Rider negotiation does the same (L1586, L1619), and so does `offer:send` (L1880-L1882).
- **Consequences:** With several captains bidding at once, `trip.fare` reflects whoever wrote last (a lost update), not the rider's price or any particular pair's price. Clients that display `trip.fare` show an arbitrary competitor's bid. Accept paths overwrite `fare` with the accepted amount, so the final value is right, but the in-flight value is meaningless.
- **Recommended fix:** Keep per-pair amounts in `negotiations[]` or `offers` (already present). Treat `trip.fare` as the rider's asking price until acceptance, and only set it at acceptance.

### DSP-07 — Any online captain can join any unassigned trip room and see all negotiation traffic
- **Severity:** High (privacy, fairness)
- **Evidence:** [Join.ts:173-203](../src/SocketEvent/Join.ts#L173-L203): a driver may join `trip:{id}` when `trip.driverId` is empty. All `trip:negotiation:update` / `offer:*` events, including other captains' bids and validation errors, go to the whole room (for example [Trip.ts:1537](../src/SocketEvent/Trip.ts#L1537), [L1899-L1900](../src/SocketEvent/Trip.ts#L1899-L1900)).
- **Consequences:** Captains see each other's bids, which undermines negotiation. Error messages for one user are sent to the room (for example [Trip.ts:1302](../src/SocketEvent/Trip.ts#L1302), [L1323](../src/SocketEvent/Trip.ts#L1323)), which is noise and leaks other users' ids.
- **Recommended fix:** Send pair-scoped negotiation events to `user:{riderId}` plus `user:{driverId}` only. Send errors only to the caller's ack. Restrict the trip room to the rider plus the assigned driver.

---

## 3. Findings: lifecycle & state management

### DSP-08 — One captain can accept two trips simultaneously (busy check is check-then-act)
- **Severity:** Critical
- **Evidence:** `trip:accept` reads "is the driver busy?" ([Trip.ts:568-582](../src/SocketEvent/Trip.ts#L568-L582)) and then performs a conditional update **on the trip only** (L598-L613). `offer:accept` follows the same pattern (L2041-L2056 then L2087-L2102). The schedule-conflict check (L584, L2058) is also a separate read.
- **Consequences:** Two `trip:accept` events for different trips from the same captain (double tap, two devices, or a retry) both pass the busy check before either writes. Both trips become `accepted` for the same driver. Two scheduled trips can also land in the same window.
- **Recommended fix:** Reserve the driver atomically. For example: `Driver.findOneAndUpdate({ driverId, currentTripId: null }, { $set: { currentTripId: tripId } })` or Redis `SET driver:{id}:lock tripId NX PX …`. Only then claim the trip conditionally. If the trip claim fails, release the driver reservation. Alternatively, run both writes in a MongoDB transaction (this needs a replica set; see RT-14). `runningTrip` exists, but it is set only at `trip:start` and therefore cannot serve this purpose.

### DSP-09 — HTTP `/trips/accept` is non-atomic and unauthenticated, and can steal an already-accepted trip
- **Severity:** Critical
- **Evidence:** [actions.ts:358-375](../Routes/actions.ts#L358-L375): `findById`, then an in-memory status check, then `trip.driverId = driverId; await trip.save()`. `save()` filters by `_id` only. The route uses `optionalAuthenticateJWT` ([historyServices/index.ts:81-87](../src/services/historyServices/index.ts#L81-L87)), which **never rejects**, and the handler never compares `req.user` with `driverId`. It also skips the busy check.
- **Consequences:** (a) Two HTTP accepts race and **last write wins**: both captains get `success:true`, only one owns the trip. (b) An HTTP accept can overwrite a trip a socket accept already claimed between the read and the save. (c) Anyone with a trip id can assign any driver.
- **Recommended fix:** Reuse the socket's conditional update (or better, one shared `acceptTrip()` service used by both transports), require authentication, and bind `driverId` to `req.user`.

### DSP-10 — `trip:update` / `POST /trips/update` allow arbitrary status jumps
- **Severity:** Critical (state integrity)
- **Evidence:** Socket: [Trip.ts:876-880](../src/SocketEvent/Trip.ts#L876-L880), an unconditional `$set: {status}`. The rider may set `requested`, `accepted` or `cancelled` at any time. HTTP: [actions.ts:431-435](../Routes/actions.ts#L431-L435), the same, **with no identity check at all**.
- **Consequences:** Examples: the rider sets `completed → requested` and resurrects a finished trip. The rider sets `accepted` with no driver. Setting `cancelled` this way bypasses the cleanup `trip:cancel` does (`runningTrip` reset, driver notification). A late `driver_on_the_way` can overwrite `completed`. Over HTTP, anyone can do all of this to any trip.
- **Recommended fix:** A single transition table (`from → allowed to[]`, plus who may perform each), enforced with a conditional `findOneAndUpdate({ _id, status: { $in: allowedFrom } })`. Route `cancelled` and `completed` through their dedicated handlers.

### DSP-11 — `trip:start` uses read-modify-save, so it can resurrect a cancelled trip
- **Severity:** High
- **Evidence:** [Trip.ts:691-727](../src/SocketEvent/Trip.ts#L691-L727): status validated in memory, then `driver.save()`, `rider.save()`, `trip.save()` sequentially, with no status precondition on the write.
- **Consequences:** If the rider cancels while `trip:start` is between its read and `trip.save()`, the save writes `status: 'running'` over `cancelled`. A crash between the three saves leaves `runningTrip` set on driver and rider while the trip is not running.
- **Recommended fix:** `Trip.findOneAndUpdate({ _id, driverId, status: { $in: ['accepted','driver_on_the_way','driver_arrived'] } }, { $set: { status: 'running', lastDriverLocation }, $push: … })`. Then update `runningTrip` with `updateOne`, idempotently, or derive it.

### DSP-12 — HTTP `/trips/complete` is unauthenticated, ignores status, and accepts a client-supplied fare
- **Severity:** Critical (security and money)
- **Evidence:** [actions.ts:617-660](../Routes/actions.ts#L617-L660): `findByIdAndUpdate(tripId, {$set:{status:'completed', fare, completedAt}})`.
- **Consequences:** Anyone can complete any trip, including cancelled or not-yet-started ones, and set any fare. `runningTrip` is not cleared.
- **Recommended fix:** Same as the socket `trip:completed` (driver identity plus conditional status). Ignore client `fare`, or allow it only within the agreed fare's policy.

### DSP-13 — Other unauthenticated destructive HTTP routes next to dispatch
- **Severity:** Critical (security; outside the strict real-time scope but on the same routes)
- **Evidence:** `DELETE /api/trips/delete/:id` ([actions.ts:577-615](../Routes/actions.ts#L577-L615)) and `DELETE /api/user/:userID` ([actions.ts:1229-1268](../Routes/actions.ts#L1229-L1268)). The authorization block is commented out. `POST /api/userstatus/:id` has auth commented out ([src/api/Drivers/index.ts:52-57](../src/api/Drivers/index.ts#L52-L57)). All use optional or no authentication.
- **Consequences:** Anonymous deletion of trips and users, and toggling of accounts.
- **Recommended fix:** Require JWT and enforce owner-or-admin. Confirm with the dashboard team which of these it calls.

### DSP-14 — `acceptedAt` (and `lastOfferBy`) are silently dropped by Mongoose strict mode
- **Severity:** Medium
- **Evidence:** `$set: { acceptedAt: new Date() }` ([Trip.ts:609](../src/SocketEvent/Trip.ts#L609), [L2098](../src/SocketEvent/Trip.ts#L2098)) and `$unset: { acceptedAt: 1 }` (L2126). `lastOfferBy` is passed to `Trip.create` (L423, [actions.ts:249](../Routes/actions.ts#L249)). Neither field exists in `TripSchema` ([TripModel.ts](../src/models/TripModel.ts)). Mongoose's default `strict` mode strips unknown paths.
- **Consequences:** Code that relies on `acceptedAt` (offer-expiry checks, metrics, SLAs) would read `undefined`. The data has never been stored.
- **Recommended fix:** Add `acceptedAt: Date` (and other lifecycle timestamps) to the schema. This is additive and backward-compatible.

### DSP-15 — `offer:accept` uses a compensating rollback rather than an atomic unit
- **Severity:** Medium
- **Evidence:** [Trip.ts:2087-2135](../src/SocketEvent/Trip.ts#L2087-L2135): the trip is claimed first, then the offer is flipped. If the offer was already cancelled, the trip is reverted with another conditional update.
- **Consequences:** A crash between the two writes leaves the trip accepted while its offer stays `negotiating`. During the window, other observers see an accepted trip that is then rolled back (and `trip:sync` can leak it). Sibling offers are never closed, so they stay `negotiating` forever (they cannot be accepted, because `driverId:null` fails, but they clutter queries).
- **Recommended fix:** Flip the offer first (conditional on `negotiating` and `expiresAt > now`), then claim the trip, or use a transaction. On success, `updateMany` the sibling offers to `cancelled`/`superseded`.

### DSP-16 — Trip creation is not idempotent
- **Severity:** High
- **Evidence:** `rider:request_trip` always calls `Trip.create` ([Trip.ts:410](../src/SocketEvent/Trip.ts#L410)). The same is true over HTTP. There is no client request id and no "one open request per rider" rule.
- **Consequences:** A retry after a lost ack, a reconnect replay, or a double tap creates duplicate trips. Each is broadcast to every captain, and two captains may accept "the same" ride.
- **Recommended fix:** Accept an optional `clientRequestId` and store it with a unique partial index `{riderId, clientRequestId}`. On a duplicate key error, return the existing trip. Optionally reject a new request while the rider has an open `requested`/`negotiating` trip.

### DSP-17 — Drivers cannot cancel, and cancel of a running trip is allowed without policy
- **Severity:** Low (product gap; noted for the lifecycle design)
- **Evidence:** `trip:cancel` requires `riderId === socket user` ([Trip.ts:760](../src/SocketEvent/Trip.ts#L760)). The condition is `status ∉ {cancelled, completed}` (L783), which allows cancelling `running`.
- **Recommended fix:** Product decision: decide whether driver cancellation should exist (it would release the trip back to dispatch) and whether running trips may be cancelled.

### DSP-18 — `trip:cancelled` is broadcast to all online captains
- **Severity:** Medium
- **Evidence:** [Trip.ts:806-811](../src/SocketEvent/Trip.ts#L806-L811).
- **Consequences:** 2,000 frames per cancellation, which is acceptable now but grows with load. The intent (removing the trip from lists) is valid.
- **Recommended fix:** Once DSP-01 targets offers, send `trip:cancelled` only to the captains who received that trip's `trip:new`. That set is tracked in Redis (`trip:{id}:offered`).

---

## 4. Concurrency & correctness scenarios (required analysis)

| # | Scenario | Current behaviour | Verdict | Fix |
|---|---|---|---|---|
| C1 | **Two+ captains accept the same trip simultaneously** (socket) | The conditional `findOneAndUpdate({_id, status∈{requested,negotiating}, driverId:null})` ([Trip.ts:598-613](../src/SocketEvent/Trip.ts#L598-L613)) is atomic on one document. Exactly one wins; the others get "Trip already taken". | **Safe (socket)** | Keep. |
| C1b | Same, but one or both via **HTTP** `/trips/accept` | Read then `save()` with no precondition. Last writer wins and both receive `success:true`. HTTP can also overwrite a socket winner. | **Broken** | DSP-09 |
| C2 | **One captain accepts two different trips simultaneously** | The busy check is a separate read. Both pass, and the captain holds two `accepted` trips. | **Broken** | DSP-08 (atomic driver reservation) |
| C3 | **Accept and cancel simultaneously** | Both are conditional single-document updates. If cancel wins, the accept condition fails and the captain is told the trip is taken. If accept wins, cancel then succeeds (cancel allows any non-terminal status). The captain joined the room on accept and receives `trip:cancelled`. | **Mostly safe** | Edge: `trip:start` racing with cancel resurrects the trip (DSP-11). `trip:update` can overwrite `cancelled` (DSP-10). |
| C4 | **Driver disconnects during dispatch** | Nothing happens server-side. The driver stays `online:true`, stays in search results and stays eligible. Their `drivers:online` membership disappears with the socket, so they stop receiving `trip:new`. Offers addressed to them remain open forever. On reconnect with a token, `syncUserTrips` rejoins trip rooms but **not** `drivers:online` until the app re-sends `driver:online` or `user:identify` ([SocketIO.ts:48-52](../Utils/SocketIO.ts#L48-L52)). | **Broken** | LOC-04 presence lease. Rejoin the dispatch audience on reconnect when the lease is still valid. Offer TTL (DSP-04). |
| C5 | **Duplicate Socket.IO messages** (client retry or replay) | `rider:request_trip` creates duplicates (DSP-16). `trip:accept` is effectively idempotent (the second attempt fails with "taken", and the client may interpret that as failure even though it won). `trip:negotiate` (driver) increments the counter twice. `offer:send` creates two offers. `trip:location` pushes duplicate breadcrumbs. | **Partially broken** | A `clientMsgId` / idempotency key on mutating events. When the same driver re-accepts a trip they already own, return success. |
| C6 | **Two backend instances process the same order** | No Socket.IO adapter: rooms are per-process. `io.to('drivers:online')` reaches only captains on the same instance, and riders on instance A never receive emits produced on instance B. DB writes stay correct where they are conditional. The scheduled promoter runs on every instance; the conditional update prevents double promotion, but every instance scans each minute. The in-memory `Rooms.ts` maps are per-instance. | **Broken for >1 instance** | Redis adapter (RT-08). A leader lock for the promoter. Remove the in-memory registries. |
| C7 | **Redis temporarily unavailable** | N/A: Redis is not used. | **N/A today** | The proposal defines the degraded mode (MongoDB `$geoNear` fallback, adapter reconnect, fail-closed on locks). See the proposal §6. |
| C8 | **Process restarts during trip acceptance** | The trip claim is a single atomic write: it either happened or not. If the process dies after the write and before the emit/ack, the captain sees a timeout but owns the trip. On reconnect, token-authenticated clients receive `trip:sync` with the trip ([scheduledTrips.ts:148-156](../src/SocketEvent/scheduledTrips.ts#L148-L156)), which is good recovery. `offer:accept` can leave the trip accepted with the offer still `negotiating` (DSP-15). `trip:start` can leave `runningTrip` half-set (DSP-11). All in-memory room tracking (`Rooms.ts`) and any timers are lost. | **Mostly recoverable** | Make accept idempotent for the owner (C5). Use transactions or ordering for multi-document steps. Have clients always reconcile from `trip:sync`. |
| C9 | **Offer expires while captain is accepting** | Offers never expire (DSP-04), so this race cannot occur today. A stale offer is accepted successfully, possibly hours later. | **Missing feature** | Put the expiry in the accept condition atomically: `{ _id, status:'negotiating', expiresAt: {$gt: now} }`. Whichever write lands first wins; the loser gets a deterministic "expired" error. |

---

## 5. What is already correct
- The atomic first-acceptor-wins claim on socket `trip:accept` and `offer:accept` (`driverId: null` precondition).
- `trip:completed` (socket), `trip:cancel` and the scheduled promoter use conditional transitions.
- Identity binding: payload ids must match the socket user (`requireIdentity`, [socketAuth.ts:107-128](../src/SocketEvent/socketAuth.ts#L107-L128)).
- Personal rooms `user:{id}` already exist and are joined on connect/identify, which is the right primitive for targeted dispatch.
- `trip:sync` on reconnect is the right recovery primitive.
- The scheduled-trip test suite (`tests/trips/scheduledTrips.test.ts`) passes: **12/12, run during this audit** against a local MongoDB.

## 6. Recommended dispatch design (summary)
1. **Request:** an idempotent create, then the matcher selects the top k eligible captains from Redis.
2. **Offer:** one `offer` record per captain with `expiresAt`, sent to `user:{driverId}` (still as event `trip:new`). Tracked in `trip:{id}:offered`.
3. **Accept:** reserve the driver atomically (Redis `SET NX` or the `Driver.currentTripId` precondition), then claim the trip conditionally (`status`, `driverId:null`, offer not expired). Compensate on failure. Notify the winner, then send `trip:taken` to the other offered captains.
4. **Timeout:** on deadline, widen the search (wave 2, 3), then send `trip:no_drivers` to the rider.
5. **Lifecycle:** one transition table enforced by conditional updates, shared by socket and HTTP through a single `tripService`.

Details: [realtime-architecture-proposal.md](realtime-architecture-proposal.md). Sequencing: [realtime-migration-plan.md](realtime-migration-plan.md).
