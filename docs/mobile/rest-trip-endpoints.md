# REST trip and captain endpoints

HTTP equivalents of the socket actions, plus trip history. All routes need `Authorization: Bearer <accessToken>` ([authentication.md §5](authentication.md#5-calling-protected-http-routes)). Ids in the body / URL must be your own (`403 NOT_ALLOWED` otherwise).

Prefer the socket actions while the socket is connected: they put you in the right rooms and return the same data. Use these routes for history screens, as a fallback when the socket is down, or from background tasks.

Error bodies on these routes are `{ "error": "<message>", "code"?: "<CODE>" }` (no `success` field on most errors).

## Actions

| Method & path | Role | Body | Success | Socket equivalent |
| --- | --- | --- | --- | --- |
| `POST /api/drivers/online` | captain | `{ driverId, lat, lng }` | `{ success: true, driver }`; emits `driver:online` to everyone | `driver:online` |
| `POST /api/drivers/location` | captain | `{ driverId, tripId, lat, lng }` | `{ success: true }`; if `tripId` is your active trip, emits `driver:location:update { driverId, lat, lng }` to the trip room | `trip:location` |
| `POST /api/riders/request-trip` | rider | Same as `rider:request_trip` | `{ success: true, trip, ...dispatch summary }` (same as the socket ack) | `rider:request_trip` |
| `POST /api/trips/accept` | captain | `{ tripId, driverId, riderId, amount?, offerVersion?, idempotencyKey? }` (or `Idempotency-Key` header) | `{ success: true, trip, result }`; joins the rider's and captain's sockets to the trip room and emits `trip:accepted`; failure: HTTP status per [errors.md §2](errors.md#2-trip-acceptance-tripaccept-offeraccept-post-apitripsaccept) with `{ error, code, agreedFare?, currentOfferVersion? }` | `trip:accept` |
| `POST /api/trips/update` | rider / captain | `{ tripId, status }` | `{ success: true, trip }`; emits `trip:update` | `trip:update` |
| `POST /api/trips/negotiate` | rider / captain | `{ tripId, from, amount, userId }` | `{ success: true, trip }`; emits `trip:negotiation:update` | `trip:negotiate` |
| `POST /api/trips/complete` | captain | `{ tripId, fare? }` | `{ success: true, trip }`; emits `trip:completed { success, tripId, fare, trip }` (same as the socket) | `trip:completed` |
| `POST /api/drivers/nearby` | any | `{ lat, lng }` | `{ success: true, foundRadiusKm, drivers: [{ ...driver, distanceKm }] }` | – |

Notes:

- `POST /api/drivers/online` has no `offline` counterpart over HTTP; use the socket `driver:offline`.
- `POST /api/drivers/location` does **not** feed the real-time location index used by targeted dispatch. Captain apps should use the socket for location.
- `POST /api/trips/complete`: `fare` is optional. If sent, it must equal the agreed fare (`409 FARE_MISMATCH` with `agreedFare`). Allowed statuses: same as the socket action; otherwise `409 { error, status }`.
- `POST /api/trips/update`: same status rules as the socket ([socket-events.md A.12](socket-events.md#a12-tripupdate)); `403 NOT_ALLOWED`, `409 INVALID_STATE`, `409 CAPTAIN_BUSY`.

## Trip history and lists

| Method & path | Role | Query | Response |
| --- | --- | --- | --- |
| `GET /api/trips/rider/:riderId` | the rider | `page` (default 1), `limit` (default 20), `fromDate`, `toDate` (`YYYY-MM-DD`, filter on `createdAt`) | `{ success, data: [Trip], total, page, limit, totalPages, hasMore }`, newest first |
| `GET /api/trips/driver/:driverId` | the captain | same | same |
| `GET /api/trips/rider/nopage/:riderId` | the rider | – | `{ success, data: [Trip], total }`, sorted by `tripTime` descending |
| `GET /api/trips/driver/nopage/:driverId` | the captain | – | same |
| `GET /api/trips/all` | captain | – | `{ success, count, trips: [Trip] }`: all open trips (`requested` / `negotiating`). Use for a "available trips" list screen after reconnecting. |

`page` / `limit` < 1 → `400 { error: "page and limit must be positive integers" }`.

## Account

| Method & path | Body | Notes |
| --- | --- | --- |
| `GET /auth/me` | – | Current user ([authentication.md §2.6](authentication.md#26-current-user)) |
| `GET /api/users/:id` | – | A user's public profile (for example the captain's name/photo after `trip:accepted`) |
| `DELETE /api/user/:userID` | – | Deletes your own account (and captain profile). `200 { success: true, deletedUser }`. Irreversible: ask for confirmation in the UI. |

Other live resources: `users`, `saved`, `search` ([../api/README.md](../api/README.md)). Brands, products, cart, addresses, orders, category, collection, follow, history, reviews and purchased-items are disabled on this server.
