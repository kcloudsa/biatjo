# Socket.IO event reference

- Part A lists every **action the app sends** (`socket.emit(event, payload, ack)`): payload, acknowledgement, and what the server emits as a result.
- Part B lists every **event the app receives** (`socket.on(event, handler)`): payload and who receives it.
- Part C is a per-app checklist of what to listen to.

Before calling any action the socket must have an identity ([socket-connection.md](socket-connection.md)). The identity checks (`NOT_IDENTIFIED`, `NOT_ALLOWED`) are not repeated in every table below, but they apply to all actions.

Notation: `?` = optional field. `Trip` = a full trip document (see [Trip object](#trip-object)).

---

## Index

| Event | Direction | Sent by | Section |
| --- | --- | --- | --- |
| `user:identify` | app → server | both | [A.1](#a1-useridentify) |
| `driver:online` / `driver:offline` | app → server | captain | [A.2](#a2-driveronline--driveroffline) |
| `driver:location` | app → server | captain | [A.3](#a3-driverlocation) |
| `trip:location` | app → server | captain | [A.4](#a4-triplocation) |
| `rider:request_trip` | app → server | rider | [A.5](#a5-riderrequest_trip) |
| `trip:join` / `trip:leave` | app → server | both | [A.6](#a6-tripjoin--tripleave) |
| `trip:accept` | app → server | captain | [A.7](#a7-tripaccept) |
| `trip:decline` | app → server | captain | [A.8](#a8-tripdecline) |
| `trip:negotiate` | app → server | both | [A.9](#a9-tripnegotiate) |
| `offer:send` / `offer:cancel` / `offer:accept` | app → server | both | [A.10](#a10-offers-offersend-offercancel-offeraccept) |
| `trip:start` | app → server | captain | [A.11](#a11-tripstart) |
| `trip:update` | app → server | both | [A.12](#a12-tripupdate) |
| `trip:cancel` | app → server | rider | [A.13](#a13-tripcancel) |
| `trip:completed` | app → server | captain | [A.14](#a14-tripcompleted) |
| `rider:ping` | app → server | any | [A.15](#a15-riderping) |
| `trip:sync` | server → app | both | [B.1](#b1-tripsync) |
| `auth:error` | server → app | both | [B.2](#b2-autherror) |
| `trip:new` | server → app | captain | [B.3](#b3-tripnew) |
| `rider:request_trip` | server → app | rider | [B.4](#b4-riderrequest_trip-server--rider) |
| `trip:no_drivers` / `trip:search_incomplete` | server → app | rider | [B.5](#b5-tripno_drivers--tripsearch_incomplete) |
| `trip:offer:expired` / `trip:taken` | server → app | captain | [B.6](#b6-tripofferexpired--triptaken) |
| `trip:accepted` | server → app | both | [B.7](#b7-tripaccepted) |
| `trip:negotiation:update` | server → app | both | [B.8](#b8-tripnegotiationupdate) |
| `offer:send` / `offer:update` | server → app | both | [B.9](#b9-offersend--offerupdate) |
| `trip:started` | server → app | both | [B.10](#b10-tripstarted) |
| `trip:update` | server → app | both | [B.11](#b11-tripupdate) |
| `trip:scheduled_due` | server → app | both | [B.12](#b12-tripscheduled_due) |
| `trip:cancelled` | server → app | both | [B.13](#b13-tripcancelled) |
| `trip:completed` | server → app | both | [B.14](#b14-tripcompleted) |
| `trip:location:update` | server → app | rider | [B.15](#b15-triplocationupdate) |
| `driver:location:update` | server → app | rider / captain | [B.16](#b16-driverlocationupdate) |
| `driver:online` / `driver:offline` | server → app | captain | [B.17](#b17-driveronline--driveroffline-server--app) |
| `trip:join:status` / `trip:leave:status` / `trip:user-joined` / `trip:user-left` | server → app | both | [B.18](#b18-room-membership-events) |
| `rider:pong` | server → app | sender | [A.15](#a15-riderping) |

---

# Part A: actions the app sends

## A.1 `user:identify`

Full description in [socket-connection.md §1B](socket-connection.md#b-useridentify-after-connecting).

| Payload | Ack |
| --- | --- |
| `{ token, role?: "rider" \| "driver", userId? }` | `{ success: true, userId }` or auth failure `{ success: false, error, err, code, reason }` |

Triggers: `trip:sync` to this socket; for captains, `trip:new` re-delivery of open offers.

---

## A.2 `driver:online` / `driver:offline`

Captain goes on or off duty. Online captains join the `drivers:online` room and are indexed for dispatch.

```json
{ "driverId": "<my userId>", "lat": 30.0444, "lng": 31.2357, "ts": 1732350000000, "seq": 1 }
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `driverId` | string | yes | Your own userId |
| `lat`, `lng` | number | yes | Valid range |
| `ts` | number | no | Epoch ms of the GPS fix. Must not be older than 2 minutes. |
| `seq` | integer ≥ 0 | no | Per-session counter that increases with each fix |

Ack success:

```json
{ "success": true, "driver": { "driverId": "...", "online": true, "lastLocation": { "lat": 30.0444, "lng": 31.2357, "updatedAt": "..." }, "location": { "type": "Point", "coordinates": [31.2357, 30.0444] }, "...": "other Driver fields" } }
```

`degraded: true` may be added when the real-time location store was unavailable (the status was still saved).

Ack failure: `{ success: false, error, code? }` with `code` in `MISSING_FIELDS`, `INVALID_COORDINATES`, `INVALID_TIMESTAMP`, `TIMESTAMP_TOO_OLD`, `INVALID_SEQUENCE`, `NOT_ALLOWED` (not a driver); or `error: "Driver not found"` (no captain profile: call `/auth/registerDriver`).

Emits: `driver:online` / `driver:offline` `{ driverId, lat, lng, updatedAt }` to **your own** sockets (`user:<id>`) only. (In legacy broadcast mode, set on the server, it goes to everyone.)

---

## A.3 `driver:location`

Periodic position while on duty and **not** on a trip. Recommended rate: every 3–5 s, never more than 2 per second (burst 5).

```json
{ "driverId": "<my userId>", "lat": 30.0450, "lng": 31.2360, "ts": 1732350003000, "seq": 2 }
```

Same fields as `driver:online`.

Ack variants:

| Ack | Meaning | App action |
| --- | --- | --- |
| `{ success: true, driver }` | Accepted | – |
| `{ success: true, degraded: true, driver }` | Accepted, saved with a fallback | – |
| `{ success: true, ignored: true, reason: "DUPLICATE" \| "STALE" \| "SUPERSEDED" \| "IMPLAUSIBLE" \| "DISCONNECTED" }` | Dropped on purpose (same point, older than the last one, newer packet already queued, impossible jump, socket closed) | Nothing; keep sending |
| `{ success: false, code: "NOT_ONLINE", error: "Driver not online" }` | Captain is offline on the server (for example after 10 minutes without updates) | Send `driver:online` again |
| `{ success: false, code: "RATE_LIMITED" }` | Sending too fast | Slow down |
| `{ success: false, code: "OVERLOADED" }` | Server busy | Skip this point |
| `{ success: false, code: "MISSING_FIELDS" \| "INVALID_COORDINATES" \| "INVALID_TIMESTAMP" \| "TIMESTAMP_TOO_OLD" \| "INVALID_SEQUENCE" }` | Bad payload | Fix the client |

Emits: nothing to other users by default (`driver:location:update` only in legacy/self-echo server modes, see [B.16](#b16-driverlocationupdate)).

---

## A.4 `trip:location`

Position during an active trip; this is what the rider's map follows. Send it **instead of** `driver:location` while you have an active trip (`accepted`, `driver_on_the_way`, `driver_arrived`, `running`). It also updates your dispatch position.

```json
{ "driverId": "<my userId>", "tripId": "6741a...", "lat": 30.0460, "lng": 31.2370, "ts": 1732350006000, "seq": 3 }
```

Ack: same variants as `driver:location`, plus:

- `{ success: false, error: "driverId, tripId, lat (number), lng (number) are required" }`
- `{ success: false, error: "Invalid tripId format" }`
- `{ success: false, code: "NOT_ALLOWED", error: "Trip not found, not assigned to this driver, or not active" }`: stop sending for this trip.

Emits `trip:location:update` to the trip room ([B.15](#b15-triplocationupdate)), at most about one per 0.9 s per trip.

---

## A.5 `rider:request_trip`

Rider creates a trip. The rider's socket joins the trip room automatically.

```json
{
  "riderId": "<my userId>",
  "pickup":  { "lat": 30.0444, "lng": 31.2357, "address": "Tahrir Sq." },
  "dropoff": { "lat": 30.0131, "lng": 31.2089, "address": "Giza" },
  "initialFare": 250,
  "loadDescription": "Fridge + 3 boxes",
  "loadWeight": 120,
  "carKind": "hafza",
  "transportType": 3,
  "isScheduled": false,
  "tripTime": 1732360000000
}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `riderId` | string | yes | Your own userId |
| `pickup`, `dropoff` | `{ lat: number, lng: number, address?: string }` | yes | |
| `initialFare` | number | no | Rider's price. `> 0` → trip starts as `negotiating` with a versioned rider offer captains can accept directly. Missing / `0` → `requested`. |
| `loadDescription` | string | no | |
| `loadWeight` | number | no | |
| `carKind` | string | no | `truck`, `hafza`, `star`, `talaga`, `betena`, `qlapa`, `grar`, `dnbr`, `noQlapa` |
| `transportType` | number | no | `1` heavy, `2` middle, `3` light, `4` tools |
| `isScheduled` | boolean | no | |
| `tripTime` | number | if `isScheduled` | Epoch ms (seconds accepted) |

Ack success:

```json
{
  "success": true,
  "trip": { "_id": "6741a...", "status": "negotiating", "fare": 250, "riderOffer": { "amount": 250, "version": 1 }, "...": "Trip" },
  "tripId": "6741a...", "riderId": "...", "pickup": {}, "dropoff": {}, "status": "negotiating",
  "initialFare": 250, "offerVersion": 1, "fare": 250, "negotiationCount": 1,
  "searchRadiusKm": 3, "nearbyDrivers": [ { "driverId": "...", "lastLocation": { "lat": 0, "lng": 0, "updatedAt": "..." } } ],
  "dispatch": { "strategy": "h3", "wave": 1, "offered": 5 }
}
```

`searchRadiusKm` is `null` and `nearbyDrivers` empty when no captain was found yet. `dispatch` is present only in targeted (h3) dispatch mode.

Ack failure `error` values: `riderId, pickup, dropoff are required`; `tripTime (epoch ms) is required when isScheduled is true`; `pickup.lat, pickup.lng, dropoff.lat, dropoff.lng must be numbers`; `Invalid carKind. Must be one of: ...`; `Rider not found`.

Emits:

- `rider:request_trip` (same object as the ack) to the rider ([B.4](#b4-riderrequest_trip-server--rider)).
- `trip:new` to captains ([B.3](#b3-tripnew)).
- Later, if nobody is found: `trip:no_drivers` or `trip:search_incomplete` to the rider ([B.5](#b5-tripno_drivers--tripsearch_incomplete)).

---

## A.6 `trip:join` / `trip:leave`

Join a trip room to receive its events. Mainly needed by a captain who wants to negotiate on an open trip (also again after each reconnect). Riders rarely need it: they join automatically on request, on acceptance and on reconnect (`trip:sync`).

### `trip:join`

```json
{ "tripId": "6741a...", "userId": "<my userId>", "role": "rider" }
```

Rules:

- `role: "rider"`: you must be the trip's rider.
- `role: "driver"`: your account must be a driver, your captain profile must be **online**, and the trip must be assigned to you or still open (`requested` / `negotiating`, no driver).

Ack (also emitted to you as `trip:join:status`):

```json
{ "success": true, "message": "Successfully joined trip.", "tripId": "6741a...", "userId": "...", "role": "rider", "room": "trip:6741a..." }
```

Failure `error`: `Missing tripId.`, `Invalid tripId format.`, `User must be identified before joining a trip.`, `role must be "rider" or "driver".`, `Trip not found.`, `Rider not found.`, `Not authorized for this trip.`, `User is not a driver`, `Driver not found.`, `driver must be Online`.

Others in the room receive `trip:user-joined { userId, role, socketId }`.

### `trip:leave`

```json
{ "tripId": "6741a...", "userId": "<my userId>" }
```

`tripId` omitted = leave every trip room you joined with `trip:join` (the server forgets this list 5 minutes after your last join/leave).

Ack (also emitted as `trip:leave:status`): `{ success: true, message, tripId, userId, room }` or `{ success: true, message, userId, rooms: [...] }`. Failure `error`: `Missing userId.`, `Invalid tripId format.`, `Socket is not in this trip room.`, `No rooms found for this user.`

Others in the room receive `trip:user-left { userId, socketId }`.

---

## A.7 `trip:accept`

Captain accepts a trip at the rider's price.

```json
{ "tripId": "6741a...", "driverId": "<my userId>", "riderId": "<trip.riderId>", "amount": 250, "offerVersion": 1, "idempotencyKey": "a1b2c3" }
```

| Field | Required | Notes |
| --- | --- | --- |
| `tripId`, `driverId`, `riderId` | yes | `riderId` must be the trip's rider |
| `amount` | no* | If sent, must equal the rider's current price. *Required when the trip has no rider price (`initialFare` was 0). |
| `offerVersion` | no (recommended) | The `offerVersion` from `trip:new` / `trip:negotiation:update`. If the rider changed the price since, you get `OFFER_EXPIRED` with the new price instead of accepting a price you did not see. |
| `idempotencyKey` | no | Any unique string per accept tap; safe to retry with the same key |

The fare is always the rider's current offer: a captain cannot set it with `amount`. To propose another price, use `trip:negotiate` or `offer:send`.

Ack success:

```json
{ "success": true, "trip": { "...": "Trip", "status": "accepted", "driverId": "...", "fare": 250 }, "result": "ACCEPTED", "idempotent": false }
```

- `result: "ALREADY_ACCEPTED_BY_YOU"`, `idempotent: true`: a retry of your own successful accept. Treat as success.
- `trip.status` is `"scheduled"` (not `"accepted"`) for a scheduled trip more than 10 minutes away. It becomes `accepted` automatically 10 minutes before `tripTime` ([B.12](#b12-tripscheduled_due)).

Ack failure:

```json
{ "success": false, "error": "...", "err": "...", "code": "OFFER_EXPIRED", "trip": {}, "agreedFare": 270, "currentOfferVersion": 2 }
```

| `code` | Meaning | App action |
| --- | --- | --- |
| `TRIP_ALREADY_ASSIGNED` | Another captain won | Remove the offer card |
| `TRIP_CANCELLED` | Rider cancelled | Remove the offer card |
| `CAPTAIN_BUSY` | You already have an active trip | Show message |
| `SCHEDULE_CONFLICT` | You have another scheduled trip within 1 hour of this one | Show message |
| `OFFER_EXPIRED` | Price changed (`agreedFare` / `currentOfferVersion` give the new one) or offer closed | Show the new price; let the captain accept again with the new `offerVersion` |
| `PRICE_CONFLICT` | `amount` ≠ current rider price, or `amount` missing on an unpriced trip | Use `agreedFare` |
| `INVALID_STATE` | Trip not open (for example completed) | Remove the card |
| `NOT_FOUND` | Trip or captain profile not found | – |
| `INVALID_REQUEST` | Bad ids / `amount` / `offerVersion`, or `riderId` mismatch | Fix the client |
| `ACCEPTANCE_UNAVAILABLE` | Temporary server problem | Retry later with the same `idempotencyKey` |

Emits (only for a new acceptance, not for retries):

- `trip:accepted` to the trip room ([B.7](#b7-tripaccepted)). All the rider's and captain's sockets join the trip room first.
- `trip:taken { tripId }` to the other captains who were offered the trip.

---

## A.8 `trip:decline`

Captain passes on a `trip:new` offer (targeted dispatch). The slot goes to the next captain.

```json
{ "tripId": "6741a...", "driverId": "<my userId>" }
```

Ack: `{ success: true }` or `{ success: false, code: "NO_OFFER", error: "No open offer for this trip" }` (already expired or never offered; just remove the card).

---

## A.9 `trip:negotiate`

Counter-offer on an open trip (`requested` / `negotiating`).

```json
{ "tripId": "6741a...", "from": "driver", "amount": 300, "userId": "<my userId>" }
```

| Field | Notes |
| --- | --- |
| `from` | `"driver"` (captain counter-offer) or `"rider"` (rider changes the price) |
| `amount` | number > 0 |
| `userId` | Your own userId |

Rules:

- **Captain** (`from: "driver"`): each captain has up to `maxNegotiations` (default **3**) counter-offers per trip. Sets the trip `fare` to `amount` and status to `negotiating`. A captain must have joined the trip room (`trip:join`) to receive the rider's replies.
- **Rider** (`from: "rider"`): must be the trip's rider; not counted in the limit. While no captain is assigned this creates a **new rider offer version** (`offerVersion` + 1): captains holding the old version get `OFFER_EXPIRED` if they accept it.

Ack success: `{ success: true, trip: Trip }`.

Ack failure `error`: `tripId is required`, `Invalid tripId format`, `tripId, from ("driver" or "rider"), amount (number), userId are required`, `from must be "driver" or "rider"`, `amount must be greater than zero`, `User not found`, `Trip not found`, `Negotiation not allowed for current trip status`, `Driver not found`, `Maximum number of negotiations reached` (with `negotiationCount`, `maxNegotiations`), `Not authorized: rider does not match this trip`.

Emits `trip:negotiation:update` to the trip room, for success **and** for most failures ([B.8](#b8-tripnegotiationupdate)).

---

## A.10 Offers: `offer:send`, `offer:cancel`, `offer:accept`

An alternative negotiation model with stored offers: one side sends an offer with an id, the other side accepts it by id.

### `offer:send`

```json
{ "tripId": "6741a...", "riderId": "<trip.riderId>", "driverId": "<captain userId>", "amount": 280, "role": "driver" }
```

- `role` = who is sending: `"driver"` (you must be `driverId`) or `"rider"` (you must be `riderId`).
- `riderId` must be the trip's rider; trip must be `requested` / `negotiating`.
- No limit on the number of offers is enforced here.

Ack: `{ success: true, offer: { _id, tripId, riderId, driverId, amount, role, status: "negotiating", expiresAt?, createdAt, ... } }`.

Failure `error`: `tripId is required`, `riderId is required`, `driverId is required`, `amount must be a positive number`, `Invalid tripId format`, `role must be "driver" or "rider"`, `Trip not found`, `Negotiation not allowed for current trip status`, `code: NOT_ALLOWED` (`Rider does not match this trip`, `Driver not found`).

Emits `offer:send` **and** `offer:update` to the trip room (same payload, [B.9](#b9-offersend--offerupdate)).

### `offer:cancel`

Only the offer's creator; only while `status` is `negotiating`.

```json
{ "offerId": "6741b...", "userId": "<my userId>" }
```

Ack: `{ success: true, offer }`. Failure: `offerId is required`, `userId is required`, `Invalid offerId format`, `Offer not found`, `code: NOT_ALLOWED` (`Not authorized to cancel this offer`), `Cannot cancel an offer with status "<status>"`.

Emits `offer:update { ..., status: "cancelled" }` to the trip room.

### `offer:accept`

Only the **other side** accepts: a captain's offer (`role: "driver"`) is accepted by the rider; a rider's offer (`role: "rider"`) is accepted by that captain. The trip is assigned to the offer's captain at the offer's amount, and the trip's other open offers are cancelled.

```json
{ "offerId": "6741b...", "userId": "<my userId>" }
```

Ack success:

```json
{ "success": true, "offer": { "...": "Offer", "status": "accepted" }, "trip": { "...": "Trip", "status": "accepted", "driverId": "..." }, "result": "ACCEPTED", "idempotent": false }
```

Ack failure: same shape and `code` values as [`trip:accept`](#a7-tripaccept) (`UNAUTHORIZED` = you are not the counter-party, `NOT_FOUND` = offer/trip/captain not found, `OFFER_EXPIRED` = offer no longer `negotiating` or past `expiresAt`, plus `TRIP_ALREADY_ASSIGNED`, `TRIP_CANCELLED`, `CAPTAIN_BUSY`, `SCHEDULE_CONFLICT`, `ACCEPTANCE_UNAVAILABLE`).

Emits (only for a new acceptance):

- `trip:accepted` to the trip room, after joining the rider's and the offer captain's sockets to it ([B.7](#b7-tripaccepted)), exactly like `trip:accept`;
- `offer:update { ..., status: "accepted", trip }` to the trip room;
- `trip:taken` to other offered captains.

---

## A.11 `trip:start`

The assigned captain starts the trip (load picked up).

```json
{ "tripId": "6741a...", "driverId": "<my userId>", "riderId": "<trip.riderId>", "lat": 30.0444, "lng": 31.2357 }
```

All fields required. Allowed from `accepted`, `driver_on_the_way` or `driver_arrived`.

Ack success: `{ success: true, trip: Trip }` (`status: "running"`).

Ack failure (`error` and `err`): `tripId, driverId, riderId, lat and lng are required`, `Invalid tripId format`, `Trip not found`, `code: NOT_ALLOWED` (not your trip), `Rider does not match this trip`, `Rider not found`, `Driver not found`, `هذا السائق غير متاح حاليا` (you have another active trip), `Trip cannot be started in current status`.

Emits `trip:started { trip }` to the trip room. Some failures (after you are confirmed as the trip's captain) are also sent to the room as `trip:started { success: false, err, ... }` ([B.10](#b10-tripstarted)).

---

## A.12 `trip:update`

Change the trip status (progress steps).

```json
{ "tripId": "6741a...", "status": "driver_on_the_way" }
```

| `status` | Who may set it |
| --- | --- |
| `accepted`, `driver_on_the_way`, `driver_arrived`, `running`, `completed` | Assigned captain only |
| `requested`, `cancelled` | Trip's rider or assigned captain |

`negotiating` and `scheduled` cannot be set. A `cancelled` or `completed` trip cannot be changed.

Prefer the dedicated actions: `trip:start` for `running` (it checks the state and records the location), `trip:completed` for `completed` (it frees the captain and the rider), `trip:cancel` for a rider cancellation. Use `trip:update` for `driver_on_the_way` and `driver_arrived`, and for a captain who must cancel.

Ack: `{ success: true, trip }`, or failure: `tripId and status are required`, `Invalid status`, `Invalid tripId format`, `Trip not found`, `code: NOT_ALLOWED` (`Only the assigned driver can set this status`), `code: INVALID_STATE` (`Trip is already cancelled or completed`), `code: CAPTAIN_BUSY`.

Emits `trip:update { tripId, status }` to the trip room. On `cancelled`, captains still holding an offer for the trip get `trip:offer:expired { reason: "closed" }`.

---

## A.13 `trip:cancel`

The rider cancels their trip (any status except `cancelled` / `completed`).

```json
{ "tripId": "6741a...", "riderId": "<my userId>" }
```

(`driverId` may be sent; it is ignored.)

Ack: `{ success: true, trip }`. Failure `error`: `tripId, riderId  are required`, `Invalid tripId format`, `Rider not found`, `Trip not found`, `Trip does not belong to this rider`, `Trip is already cancelled or completed`.

Emits `trip:cancelled { tripId, driverId, riderId, status: "cancelled" }` to the trip room, and to the captains who were offered the trip (targeted mode) or to all online captains (broadcast mode).

---

## A.14 `trip:completed`

The assigned captain completes the trip. Allowed from `running`, `driver_arrived` or `driver_on_the_way`. The fare is the agreed `trip.fare`.

```json
{ "tripId": "6741a..." }
```

Ack: `{ success: true, trip }` (`status: "completed"`, `completedAt`).

Failure: `tripId is required`, `Invalid tripId format`, `Trip not found`, `code: NOT_ALLOWED` (not your trip), `هذه الرحله لم تبدا بعد` (trip not started yet, with `trip`), `هذه الرحله تم الغائها من قبل العميل` (rider cancelled, with `trip`), `Rider not found` / `Driver not found` (in `err`).

Emits `trip:completed { success: true, tripId, fare, trip }` to the trip room ([B.14](#b14-tripcompleted)).

---

## A.15 `rider:ping`

Connectivity test. Any payload. The server replies to the sender with `rider:pong { ok: true, at: "<ISO time>" }`.

---

# Part B: events the app receives

## B.1 `trip:sync`

**To:** the connecting user, right after identity (connect with token, or `user:identify`).

```json
{ "userId": "...", "trips": [ { "...": "Trip" } ] }
```

Sorted by `tripTime`, it contains:

- the user's trips (as rider or captain) in `scheduled`, `accepted`, `driver_on_the_way`, `driver_arrived`, `running`;
- for a rider, also their open requests in `requested` / `negotiating` (still waiting for a captain).

The socket is already in the room of every listed trip, so negotiation updates, offers and status events keep arriving after a reconnect without `trip:join`. Use it to restore the current screen; treat it as the source of truth after a reconnect. An empty list means no open or active trip.

## B.2 `auth:error`

**To:** a socket whose token expired or whose account check failed, just before the server disconnects it.

```json
{ "success": false, "error": "Access token has expired", "err": "Access token has expired", "code": "UNAUTHORIZED", "reason": "TOKEN_EXPIRED" }
```

Handling: [socket-connection.md §2](socket-connection.md#2-authentication-errors-on-the-socket).

## B.3 `trip:new`

**To:** captains. Who exactly depends on the server's dispatch mode:

- **Broadcast (legacy)**: every captain in `drivers:online`.
- **Targeted (h3)**: the nearest captains in waves (default 5 per wave, 10 s per offer, up to 4 waves with growing radius). Each targeted payload has an `offer` object.

```json
{
  "tripId": "6741a...",
  "riderId": "...",
  "pickup":  { "lat": 30.0444, "lng": 31.2357, "address": "..." },
  "dropoff": { "lat": 30.0131, "lng": 31.2089, "address": "..." },
  "loadDescription": "Fridge + 3 boxes",
  "loadWeight": 120,
  "carKind": "hafza",
  "transportType": 3,
  "isScheduled": false,
  "tripTime": 1732360000000,
  "status": "negotiating",
  "initialFare": 250,
  "offerVersion": 1,
  "offer": { "expiresAt": 1732350010000, "wave": 1 }
}
```

| Field | Notes |
| --- | --- |
| `initialFare` | Rider's current price (`0` = no price; the captain must negotiate or send `amount`) |
| `offerVersion` | Send back with `trip:accept` |
| `offer.expiresAt` | Epoch ms. Hide the card after it (you will also get `trip:offer:expired`). Absent in broadcast mode. |
| `offer.wave` | Dispatch wave number (information only) |
| `offer.redelivered` | `true` when re-sent after a reconnect (replaces `wave`) |

De-duplicate by `tripId`: the same trip can arrive again after a reconnect.

## B.4 `rider:request_trip` (server → rider)

**To:** the requesting rider (all their sockets). In broadcast mode it is also sent to the `drivers:online` room: **captain apps should ignore this event**.

Payload: the same object as the `rider:request_trip` ack without `success`/`trip` ([A.5](#a5-riderrequest_trip)): `tripId`, trip fields, `fare`, `negotiationCount`, `searchRadiusKm`, `nearbyDrivers`, and `dispatch` in targeted mode.

## B.5 `trip:no_drivers` / `trip:search_incomplete`

**To:** the rider, targeted mode only, after all waves ended without an acceptance.

```json
{ "tripId": "6741a...", "searchedRadiusKm": 50, "waves": 4 }
```

```json
{ "tripId": "6741a...", "searchedRadiusKm": 12.5, "waves": 4, "reason": "search_budget" }
```

`trip:no_drivers`: no captain available in range. `trip:search_incomplete`: the search was cut short (server load); do not say "no captain", offer to retry. The trip stays open (`requested` / `negotiating`): the rider can cancel or change the price.

## B.6 `trip:offer:expired` / `trip:taken`

**To:** captains who received a targeted `trip:new` for this trip.

```json
{ "tripId": "6741a...", "reason": "timeout" }
```

- `trip:offer:expired` `reason: "timeout"`: the 10 s offer window ended; `reason: "closed"`: the trip was closed (status update/cancel).
- `trip:taken { tripId }`: another captain accepted it.

App action: remove the offer card.

## B.7 `trip:accepted`

**To:** the trip room. Sent once for every new assignment, whatever the channel: `trip:accept`, `offer:accept` or HTTP `POST /api/trips/accept`. Before it is sent, all sockets of the rider and of the captain are joined to the trip room, so both apps receive it (and the trip's later events) even if they never sent `trip:join`.

```json
{ "tripId": "6741a...", "driverId": "...", "riderId": "...", "status": "accepted", "agreedFare": 250 }
```

`status` may be `"scheduled"` for future scheduled trips. Rider app: show the captain card (load the captain's details through the REST API with `driverId`).

## B.8 `trip:negotiation:update`

**To:** the trip room. Sent after every `trip:negotiate`, success or failure.

Success, captain counter-offer:

```json
{ "success": true, "tripId": "6741a...", "userId": "<captain>", "from": "driver", "amount": 300, "driverId": "<captain>", "riderId": "...", "negotiationCount": 1, "maxNegotiations": 3, "status": "negotiating" }
```

Success, rider price change:

```json
{ "success": true, "tripId": "6741a...", "userId": "<rider>", "from": "rider", "amount": 270, "driverId": null, "riderId": "<rider>", "negotiationCount": 0, "offerVersion": 2, "maxNegotiations": 3, "status": "negotiating" }
```

Failure (also broadcast to the room):

```json
{ "success": false, "error": "Maximum number of negotiations reached", "tripId": "6741a...", "userId": "<captain>", "driverId": "...", "riderId": "...", "negotiationCount": 3, "maxNegotiations": 3 }
```

Show failures only when `userId` is your own id; other members can ignore them. Captains: when `from: "rider"` arrives, store the new `offerVersion` and `amount` and use them for `trip:accept`.

## B.9 `offer:send` / `offer:update`

**To:** the trip room. `offer:send` only for a new offer; `offer:update` for new, cancelled and accepted offers. Listen to `offer:update` only, to avoid handling a new offer twice.

```json
{ "success": true, "offerId": "6741b...", "tripId": "6741a...", "riderId": "...", "driverId": "...", "amount": 280, "role": "driver", "status": "negotiating", "negotiationCount": 0, "maxNegotiations": 3 }
```

`status`: `negotiating` (new) → `cancelled` | `accepted`. With `accepted`, the payload also contains `trip` (now assigned). A validation failure of `offer:send` is broadcast as `offer:update { success: false, error }`.

## B.10 `trip:started`

**To:** the trip room.

```json
{ "trip": { "...": "Trip", "status": "running" } }
```

Failure form (sent to the room for some `trip:start` failures):

```json
{ "tripId": "6741a...", "driverId": "...", "riderId": "...", "status": "accepted", "agreedFare": 250, "success": false, "err": "Trip cannot be started in current status" }
```

Rule: if the payload has `success === false`, it is an error; otherwise read `trip`.

## B.11 `trip:update`

**To:** the trip room (and the rider's/captain's personal rooms for automatic scheduled-trip promotion).

```json
{ "tripId": "6741a...", "status": "driver_arrived" }
```

Update the status in the UI. Fetch the trip over REST if you need more fields.

## B.12 `trip:scheduled_due`

**To:** the trip room and the personal rooms of the rider and captain, 10 minutes before `tripTime` of an accepted scheduled trip (it moves from `scheduled` to `accepted`, and `trip:update` is sent too).

```json
{ "tripId": "6741a...", "driverId": "...", "riderId": "...", "status": "accepted", "tripTime": 1732360000000, "agreedFare": 250 }
```

Show a reminder notification. Captain: start sending `trip:location`.

## B.13 `trip:cancelled`

**To:** the trip room; also to the captains offered the trip (targeted) or to all online captains (broadcast).

```json
{ "tripId": "6741a...", "driverId": "..." , "riderId": "...", "status": "cancelled" }
```

`driverId` is `null` if no captain was assigned. Captain app: if `tripId` is your current trip, end it; if it is an offer card, remove it.

## B.14 `trip:completed`

**To:** the trip room. Same payload whether the captain completed over the socket or over HTTP (`POST /api/trips/complete`):

```json
{ "success": true, "tripId": "6741a...", "fare": 250, "trip": { "...": "Trip", "status": "completed", "completedAt": "..." } }
```

Rider app: show the receipt (`fare`) and the review screen.

## B.15 `trip:location:update`

**To:** the trip room (the rider follows the captain), about once per 0.9 s at most.

```json
{
  "tripId": "6741a...",
  "driverId": "...",
  "lat": 30.0460,
  "lng": 31.2370,
  "seq": 3,
  "updatedAt": "2026-11-23T10:00:06.000Z",
  "trip": { "_id": "6741a...", "driverId": "...", "riderId": "...", "status": "running", "lastDriverLocation": { "lat": 30.0460, "lng": 31.2370, "updatedAt": "..." } }
}
```

Use the top-level `lat`, `lng`, `updatedAt`. `trip` is a small projection kept for older clients (no `allLocations`).

## B.16 `driver:location:update`

Not sent in the default server configuration from socket location updates. It appears in two cases:

| Source | To | Payload |
| --- | --- | --- |
| HTTP `POST /api/drivers/location` for an active trip | Trip room | `{ "driverId": "...", "lat": 30.04, "lng": 31.23 }` |
| Socket `driver:location` when the server runs in legacy broadcast or self-echo mode | Everyone (legacy) / the captain's own sockets (self-echo) | `{ "success": true, "driver": { "driverId", "online", "lastLocation", "location" }, "updatedAt": "..." }` |

Rider app: if you receive the first shape for your trip, treat it like `trip:location:update`.

## B.17 `driver:online` / `driver:offline` (server → app)

**To:** the captain's own sockets (confirmation, useful when the captain is logged in on two devices). Legacy broadcast mode: everyone; HTTP `POST /api/drivers/online`: everyone.

```json
{ "driverId": "...", "lat": 30.0444, "lng": 31.2357, "updatedAt": "2026-11-23T10:00:00.000Z" }
```

When the server marks an inactive captain offline (legacy broadcast mode only): `driver:offline { driverId, updatedAt }`.

## B.18 Room membership events

| Event | To | Payload |
| --- | --- | --- |
| `trip:join:status` | The joining socket | Same as the `trip:join` ack |
| `trip:leave:status` | The leaving socket | Same as the `trip:leave` ack |
| `trip:user-joined` | Others in the trip room | `{ userId, role, socketId }` |
| `trip:user-left` | Others in the trip room | `{ userId, socketId }` |

---

# Part C: what each app listens to

### Rider app

| Event | Use |
| --- | --- |
| `trip:sync` | Restore state after connect |
| `rider:request_trip` | Search result (nearby captains, radius) |
| `trip:no_drivers`, `trip:search_incomplete` | "No captain found" / "try again" |
| `trip:negotiation:update` | Captain counter-offers |
| `offer:update` | Stored offers (if the app uses offers) |
| `trip:accepted` | Captain assigned |
| `trip:update` | `driver_on_the_way`, `driver_arrived`, ... |
| `trip:started` | Trip running |
| `trip:location:update`, `driver:location:update` | Captain on the map |
| `trip:scheduled_due` | Scheduled trip reminder |
| `trip:cancelled` | Trip cancelled (by the captain via `trip:update`, or from another device) |
| `trip:completed` | Receipt + review |
| `auth:error` | Token / account problem |

### Captain app

| Event | Use |
| --- | --- |
| `trip:sync` | Restore state after connect |
| `trip:new` | New trip offer card |
| `trip:offer:expired`, `trip:taken` | Remove the offer card |
| `trip:negotiation:update` | Rider replies / price changes (needs `trip:join`) |
| `offer:update` | Stored offers (if the app uses offers) |
| `trip:accepted` | Confirmation of your accept |
| `trip:update` | Status changes (including a rider cancel through `trip:update`) |
| `trip:started` | Confirmation of start |
| `trip:scheduled_due` | Scheduled trip is 10 minutes away |
| `trip:cancelled` | Rider cancelled |
| `trip:completed` | Confirmation of completion |
| `driver:online`, `driver:offline` | Duty status confirmation (multi-device) |
| `auth:error` | Token / account problem |

Ignore `rider:request_trip` in the captain app.

---

## Trip object

The `trip` in acks and events is the stored trip document:

```json
{
  "_id": "6741a...",
  "riderId": "...",
  "driverId": "..." ,
  "status": "requested | negotiating | scheduled | accepted | driver_on_the_way | driver_arrived | running | completed | cancelled",
  "pickup":  { "lat": 30.0444, "lng": 31.2357, "address": "..." },
  "dropoff": { "lat": 30.0131, "lng": 31.2089, "address": "..." },
  "fare": 250,
  "riderOffer": { "amount": 250, "version": 1, "at": "..." },
  "negotiations": [ { "driverId": "...", "riderId": "...", "count": 1, "lastOfferBy": "driver", "lastAmount": 300, "updatedAt": "..." } ],
  "negotiationCount": 1,
  "maxNegotiations": 3,
  "lastOfferBy": "rider",
  "loadDescription": "...",
  "loadWeight": 120,
  "carKind": "hafza",
  "transportType": 3,
  "isScheduled": false,
  "tripTime": 1732360000000,
  "lastDriverLocation": { "lat": 30.04, "lng": 31.23, "updatedAt": "..." },
  "allLocations": [ { "lat": 30.04, "lng": 31.23, "updatedAt": "..." } ],
  "acceptedAt": "...",
  "acceptance": { "captainId": "...", "at": "...", "fare": 250, "fareSource": "...", "riderOfferVersion": 1, "offerId": "...", "channel": "socket | http | offer" },
  "completedAt": "...",
  "createdAt": "...",
  "updatedAt": "..."
}
```

`driverId` is `null`/absent until a captain is assigned. Do not rely on the size of `allLocations` (it is sampled).
