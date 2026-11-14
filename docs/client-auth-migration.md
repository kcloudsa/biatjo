# Client authentication migration (mobile apps and dashboard)

For: the captain app, rider app and dashboard teams, and whoever schedules the backend release.

**Key point:** the new backend refuses every trip mutation and Socket.IO action that has no valid access token. It must not reach production until the client releases below are live and adopted. Every client change described here also works against the **current** production backend. Clients can therefore ship first, and the backend follows.

## 1. What each client must change

### Captain (driver) app

| Request | Change needed | Works on old backend? |
|---|---|---|
| Socket connect | Pass the access token: `auth: (cb) => cb({ token })` (function form, so reconnects use the latest token) | Yes: the old backend already accepts `auth.token` |
| `user:identify` | Send `{ token, userId, role: 'driver' }`. If you connect with `auth.token`, `{ role: 'driver' }` is enough. | Yes: the old backend reads `userId` and `role` |
| `connect_error` / `auth:error` | Handle `data.reason` ([socket-authentication-contract.md §4](socket-authentication-contract.md#4-errors)). On `TOKEN_EXPIRED`, refresh (`POST /auth/refresh`) and reconnect. | Harmless |
| `POST /api/drivers/online`, `/api/drivers/location` | Add `Authorization: Bearer <accessToken>`; `driverId` must be your own | Yes |
| `POST /api/trips/accept`, `/api/trips/update`, `/api/trips/negotiate` | Add `Authorization: Bearer` | Yes |
| `POST /api/trips/accept` | Handle 400/409 "already taken". Previously a second accept silently overwrote the first captain. | Yes |
| `POST /api/trips/complete` | Add `Authorization: Bearer`. **Omit `fare`**, or send exactly the agreed fare. Handle 409 `FARE_MISMATCH` (`agreedFare` is in the body) and 409 `FARE_UNAVAILABLE`. | Yes (the old backend requires `fare`; send the agreed one) |
| `GET /api/trips/driver/:driverId…`, `GET /api/trips/all` | Add `Authorization: Bearer`; only your own `driverId` | Yes |
| `trip:update` | Unchanged for the assigned driver | — |

### Rider (customer) app

| Request | Change needed | Works on old backend? |
|---|---|---|
| Socket connect / `user:identify` | Same as the captain app, with `role: 'rider'` | Yes |
| `POST /api/riders/request-trip` | Add `Authorization: Bearer`; `riderId` must be your own | Yes |
| `POST /api/trips/update` | Add `Authorization: Bearer`. Riders can no longer set `accepted`, `driver_on_the_way`, `driver_arrived`, `running` or `completed` (403). Cancelling still works. | Yes |
| `GET /api/trips/rider/:riderId…` | Add `Authorization: Bearer`; only your own `riderId` | Yes |
| `GET /api/online` (driver map, if used) | Add `Authorization: Bearer` | Yes |

### Dashboard

| Request | Change needed |
|---|---|
| `GET /api/alltrips`, `/api/alltripstoday`, `/api/trips/scheduled`, `/api/drivers`, `/api/allusers`, `/api/onlineoffline` | `Authorization: Bearer <admin token>` (the `/auth/login/dash` login). Admin role required. |
| `DELETE /api/trips/delete/:id`, `POST /api/userstatus/:id` | Admin token required |
| `DELETE /api/user/:userID` | Admin token (or the user themself) |
| `POST /api/trips/complete` with a corrected fare | Admin token + `fare` + `fareOverrideReason` (text); recorded on the trip |

## 2. New error responses

| HTTP | Body `code` | Meaning |
|---|---|---|
| 401 | `UNAUTHORIZED` | Missing, invalid, expired or revoked token, or disabled account |
| 403 | `FORBIDDEN` | Wrong role (e.g. not admin) |
| 403 | `NOT_ALLOWED` | Acting for another user, or not your trip |
| 409 | `FARE_MISMATCH` | Completion fare is not the agreed fare (`agreedFare` included) |
| 409 | `FARE_UNAVAILABLE` | No agreed fare; an admin must complete it |
| 400 | `FARE_OVERRIDE_REASON_REQUIRED` | Admin changed the fare without a reason |

Socket errors: see [socket-authentication-contract.md §4](socket-authentication-contract.md#4-errors).

## 3. Staged rollout

| Stage | Who | What | Exit criterion |
|---|---|---|---|
| 0 | Backend | Deploy the new backend to **staging only**. Run the apps against it. | Apps work end to end on staging |
| 1 | Mobile | Release app versions with the changes in §1, which are compatible with the current production backend | Released in both stores |
| 2 | Mobile / product | Raise the **minimum supported app version** (force update) to the stage-1 versions. Track adoption by version. | Old versions ≈ 0% of active users |
| 3 | Dashboard | Release the dashboard with admin tokens on every call listed in §1 | Dashboard released |
| 4 | Backend | Deploy to production with `TRIP_READ_AUTH=log` if stage 3 is not fully confirmed. **Mutations are enforced from the first minute; there is no switch for them.** Watch 401/403 rates and `[TRIP_READ_AUTH=log]` warnings. | Error rates normal; no anonymous reads logged for 1 week |
| 5 | Backend | Set `TRIP_READ_AUTH=enforce` (the default); then `SOCKET_REQUIRE_AUTH=true` | — |

Do not skip stage 2. The backend cannot tell an old app version from an attacker, so old apps will be refused, not served.

## 4. Rollback

- **Dashboard reads failing:** set `TRIP_READ_AUTH=log` and restart. Mutations remain protected.
- **Apps broken by stage 4:** redeploy the previous backend build. This reopens the vulnerabilities, so fix forward quickly. There is no partial "allow unauthenticated mutations" switch by design.
- **Data:** the new fields (`User.tokensRevokedAt`, `Trip.fareOverride`) are ignored by the previous build, so rollback needs no data changes.

## 5. Questions for the client teams

1. Do the apps already send `auth.token` on the socket handshake? If so, the socket side needs no change.
2. Which apps call the HTTP trip routes, and do they send the `Authorization` header today?
3. Does the captain app send a `fare` that can differ from the agreed fare (e.g. adds waiting time)? If so, that pricing rule must move to the server first.
4. Is `GET /api/online` used by the rider app (for example, to show cars on a map)?
