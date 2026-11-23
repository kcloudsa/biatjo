# Trip flows

How the actions and events in [socket-events.md](socket-events.md) fit together, step by step, for the rider app and the captain app.

## 1. Trip status machine

```text
                 initialFare > 0
 rider:request_trip ──────────────► negotiating ◄──┐ trip:negotiate / offer:send
        │ initialFare = 0                │         │
        ▼                                │         │
    requested ───────────────────────────┴─────────┘
        │
        │ trip:accept / offer:accept
        ▼
   ┌─ scheduled ── (auto, 10 min before tripTime) ──┐
   │  (scheduled trip > 10 min away)                │
   │                                                ▼
   └──────────────────────────────────────────►  accepted
                                                    │ trip:update
                                                    ▼
                                           driver_on_the_way
                                                    │ trip:update
                                                    ▼
                                             driver_arrived
                                                    │ trip:start
                                                    ▼
                                                 running
                                                    │ trip:completed
                                                    ▼
                                                completed

 Any status except completed ──► cancelled   (rider: trip:cancel / trip:update;
                                              captain: trip:update status "cancelled")
```

| Status | Meaning | Captain busy? |
| --- | --- | --- |
| `requested` | Waiting for captains, no price | no |
| `negotiating` | Waiting for captains, a price exists / is being negotiated | no |
| `scheduled` | Accepted scheduled trip, more than 10 min away | no |
| `accepted` | Captain assigned | yes |
| `driver_on_the_way` | Captain driving to pickup | yes |
| `driver_arrived` | Captain at pickup | yes |
| `running` | Load picked up, driving to dropoff | yes |
| `completed` | Done (final) | no |
| `cancelled` | Cancelled (final) | no |

A captain can have only **one** busy trip at a time (`CAPTAIN_BUSY` otherwise). `trip:start` and `trip:completed` may skip the intermediate statuses (`accepted` → `running` and `driver_on_the_way` → `completed` are allowed).

## 2. Rider flow

```text
Rider app                                   Server                                  Captains
─────────                                   ──────                                  ────────
connect(auth.token) ───────────────────────►
◄─────────────────────────────── trip:sync { trips: [] }   (or the open request after an app restart)

emit rider:request_trip {riderId, pickup,
  dropoff, initialFare: 250, ...} ─────────►  create trip (negotiating, offer v1)
◄──────── ack { success, trip, tripId,                                   trip:new ──────────►
            nearbyDrivers, searchRadiusKm }
◄──────── rider:request_trip (same data)

  (optional) captain counter-offers:
◄──────── trip:negotiation:update {from:"driver", amount: 300, driverId}
  rider changes price:
emit trip:negotiate {from:"rider",
  amount: 270, userId} ────────────────────►  offer v2
◄──────── trip:negotiation:update {from:"rider", offerVersion: 2}  ──────────────────────────►

                                             captain accepts (trip:accept)
◄──────── trip:accepted {driverId, agreedFare, status:"accepted"}

◄──────── trip:update {status:"driver_on_the_way"}
◄──────── trip:location:update {lat, lng} … (repeated)
◄──────── trip:update {status:"driver_arrived"}
◄──────── trip:started {trip}
◄──────── trip:location:update … (repeated)
◄──────── trip:completed {success, tripId, fare, trip}
show receipt → POST review (REST)
```

No captain found (targeted dispatch): `trip:no_drivers` or `trip:search_incomplete`. The trip stays open: let the rider raise the price (`trip:negotiate from:"rider"`), wait, or cancel (`trip:cancel`).

Cancel at any time before completion: `trip:cancel { tripId, riderId }` → `trip:cancelled` to the room.

Accepting a captain's counter-offer: the rider cannot accept a `trip:negotiate` counter-offer directly. Two options:

1. The rider sets their price to the captain's amount (`trip:negotiate from:"rider", amount: <captain amount>`), and the captain then accepts with `trip:accept` and the new `offerVersion`.
2. Use stored offers: the captain sends `offer:send { role: "driver" }`, and the rider accepts it with `offer:accept { offerId }`. The trip is assigned immediately: both apps receive `trip:accepted` (same as a normal accept) and `offer:update` with `status: "accepted"`.

## 3. Captain flow

```text
Captain app                                 Server
───────────                                 ──────
connect(auth.token) ───────────────────────►
◄──────── trip:sync { trips: [...] }   (restore an active trip if any)
◄──────── trip:new {..., offer:{redelivered:true}}  (open offers, if any)

emit driver:online {driverId, lat, lng} ───►  online, joins drivers:online
every 3–5 s: emit driver:location {driverId, lat, lng, ts, seq}

◄──────── trip:new {tripId, pickup, dropoff, initialFare, offerVersion, offer:{expiresAt}}
    ├─ not interested: emit trip:decline {tripId}
    ├─ no answer before expiresAt: ◄── trip:offer:expired {reason:"timeout"}
    ├─ someone else took it:       ◄── trip:taken {tripId}
    ├─ counter-offer: emit trip:join {tripId, userId, role:"driver"}
    │                 emit trip:negotiate {tripId, from:"driver", amount, userId}
    │                 ◄── trip:negotiation:update (rider replies with a new offerVersion)
    └─ accept: emit trip:accept {tripId, driverId, riderId, offerVersion, idempotencyKey}
               ◄── ack {success, trip, result:"ACCEPTED"}
               ◄── trip:accepted

emit trip:update {tripId, status:"driver_on_the_way"}
every 2–5 s: emit trip:location {driverId, tripId, lat, lng, ts, seq}
emit trip:update {tripId, status:"driver_arrived"}
emit trip:start  {tripId, driverId, riderId, lat, lng}   ◄── trip:started
emit trip:completed {tripId}                              ◄── trip:completed
back to driver:location

end of shift: emit driver:offline {driverId, lat, lng}
```

During the whole trip, send `trip:location` (not `driver:location`): it feeds the rider's map and also keeps your dispatch position fresh. Go back to `driver:location` after `completed` or `cancelled`.

Rider cancelled during the trip: `trip:cancelled { tripId }` → close the trip screen, return to available.

### Accept retries and errors

- Network error on accept: retry `trip:accept` with the **same `idempotencyKey`**. A previous success comes back as `result: "ALREADY_ACCEPTED_BY_YOU"`.
- `OFFER_EXPIRED` with `currentOfferVersion` / `agreedFare`: the rider changed the price. Show the new price and let the captain accept again with the new version.
- `TRIP_ALREADY_ASSIGNED` / `TRIP_CANCELLED`: remove the card.

## 4. Scheduled trips

1. Rider: `rider:request_trip { isScheduled: true, tripTime: <epoch ms> }`. In the default configuration, scheduled trips are broadcast to all online captains.
2. Captain accepts as usual. If `tripTime` is more than 10 minutes away, the trip becomes **`scheduled`**: the captain stays available for other trips meanwhile.
3. A captain cannot accept two scheduled trips whose `tripTime`s are less than **1 hour** apart (`SCHEDULE_CONFLICT`).
4. 10 minutes before `tripTime` the server moves the trip to `accepted` and sends `trip:update` + `trip:scheduled_due` to both users (even if they are not in the trip room). If the captain is busy with another trip at that moment, the promotion is retried every minute.
5. From there the normal flow continues (`driver_on_the_way` → ...).

The captain app should list its scheduled trips from `trip:sync` (status `scheduled`) or from `GET /api/trips/driver/:driverId`.

## 5. Reconnect and app restart

After any (re)connect:

1. Wait for `trip:sync`: it lists the rider's open requests (`requested` / `negotiating`) and every scheduled and active trip, and the socket is already back in their rooms. Rebuild the UI from it.
2. Captain: send `driver:online` again if on duty; open offers arrive again as `trip:new` with `offer.redelivered: true` (de-duplicate by `tripId`).
3. Captain negotiating on an open trip not assigned to them: re-send `trip:join` for it (open trips of other riders are not in the captain's `trip:sync`).
4. If a socket action failed during the disconnection, re-check the state (via `trip:sync` or REST) before retrying it.

## 6. Location sending guidelines (captain)

| Situation | Event | Interval |
| --- | --- | --- |
| On duty, no trip | `driver:location` | 3–5 s (max 2/s) |
| Active trip | `trip:location` | 2–5 s (the rider map updates at most about once per second) |
| Off duty | nothing (send `driver:offline` once) | – |

- Always include `ts` (fix time, epoch ms) and an increasing `seq`, so late packets are ignored instead of moving the captain backwards.
- Do not send fixes older than 2 minutes (`TIMESTAMP_TOO_OLD`). Drop queued fixes after a long offline period and send only the newest one.
- After 30 s without updates the captain is no longer picked by targeted dispatch (broadcast mode still sends to everyone in `drivers:online`); after 10 minutes the server marks them offline (`NOT_ONLINE` on the next update → send `driver:online`).
