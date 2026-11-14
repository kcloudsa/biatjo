# Security remediation — Step 2A (authentication & authorization)

Status: implemented in the working tree. **Not committed, not deployed.**
Do not deploy to production before the client releases described in [client-auth-migration.md](client-auth-migration.md). Every trip mutation now **fails closed** without a valid token.

Related: [socket-authentication-contract.md](socket-authentication-contract.md), [client-auth-migration.md](client-auth-migration.md), audit findings in [realtime-audit.md](realtime-audit.md) (RT-\*), [dispatch-audit.md](dispatch-audit.md) (DSP-\*), [location-audit.md](location-audit.md) (LOC-\*).

> **Scope note.** The working tree also contains the uncommitted Step 2 location work (`src/location/`, Redis/H3). The Step 2A brief asks not to introduce Redis or H3 yet. That work already existed, so this phase leaves it untouched rather than reverting it. Decide whether to ship the two steps together or separately (see §8).

---

## 1. Vulnerabilities fixed

| # | Vulnerability | Severity | Fix |
|---|---|---|---|
| V1 | `user:identify { userId }` let anyone act as any user over Socket.IO (RT-01) | Critical | Identity only from a verified access token: the handshake `auth.token` / `Authorization` header, or `user:identify { token }`. The userId-only identify works only outside production with `SOCKET_ALLOW_LEGACY_IDENTIFY=true`, and is ignored in production. |
| V2 | Socket identity checked only at connect: expired, disabled or revoked users kept acting | High | `hardenSocket()`: token expiry enforced on every event; account re-validated (active, verified, not revoked, role) at most every 60 s on activity; failure answers the ack and disconnects. Unidentified sockets are dropped after 30 s. |
| V3 | HTTP JWT strategy accepted tokens of disabled accounts, had no revocation, and looked users up by email without checking the token id | High | The strategy uses `checkUserAccess()`: active, email verified, token `id` = account `userID`, token issued after `tokensRevokedAt`. |
| V4 | `POST /api/trips/accept` unauthenticated; read-modify-save let anyone assign any driver or **steal an already accepted trip** (DSP-09) | Critical | JWT + driver role + `driverId` = caller. The rider must match the trip. Busy check. Atomic conditional claim (`status ∈ {requested, negotiating}`, `driverId: null`) like the socket path. |
| V5 | `POST /api/trips/update` unauthenticated; anyone could set any status on any trip (DSP-10) | Critical | JWT; caller must be the trip's rider, assigned driver, or an admin. `accepted`, `driver_on_the_way`, `driver_arrived`, `running` and `completed` are captain-only (socket `trip:update` also gained `accepted`). |
| V6 | `POST /api/trips/complete` unauthenticated, any status, **client-supplied fare** (DSP-12) | Critical | JWT; assigned driver (or admin); conditional status (`running`, `driver_arrived`, `driver_on_the_way`). Fare is server-side (§3). |
| V7 | `DELETE /api/trips/delete/:id`, `DELETE /api/user/:userID` and `POST /api/userstatus/:id` unauthenticated (DSP-13) | Critical | Trip delete and account status: admin only. User delete: the user themself or an admin. |
| V8 | `POST /api/trips/negotiate` as any user | High | JWT; `userId` = caller; driver-side offers require a driver account. |
| V9 | `POST /api/riders/request-trip` for any rider; the trip (pickup/dropoff) was broadcast to **every** connected socket | High | JWT; `riderId` = caller. `trip:new` goes to `drivers:online` and `rider:request_trip` to `drivers:online` + the rider, matching the socket handler. |
| V10 | `POST /api/drivers/online` / `/drivers/location` for any driver; `location` upserted Driver documents and published into **any** trip room (LOC-10) | High | JWT + driver role + `driverId` = caller. No upsert; the no-op trip write is removed. The room emit happens only if the caller is the trip's active driver. |
| V11 | Trip and user lists readable without authentication (rider/driver trip history, all trips, all users, driver positions) (RT-16) | High | Owner or admin for `/trips/rider/*` and `/trips/driver/*`. Admin for `/alltrips`, `/alltripstoday`, `/trips/scheduled`, `/drivers`, `/allusers` and `/onlineoffline`. Driver or admin for `/trips/all`. Any authenticated user for `/online`. Rollout switch for reads only: `TRIP_READ_AUTH=log`. |
| V12 | Any captain could join any unassigned trip room, including cancelled or completed ones; customers could join as "driver" (DSP-07, partial) | Medium | `trip:join` as driver requires a driver account. Unassigned trips can be joined only while `requested` / `negotiating`. |
| V13 | A customer could accept trips over sockets if a Driver document existed for them | Medium | `trip:accept` requires a driver account (`requireDriver`). |

## 2. Files modified

| File | Change |
|---|---|
| `src/lib/authTokens.ts` (new) | `verifyTokenDetailed()` (expired vs invalid), `checkUserAccess()` (disabled, unverified, id mismatch, revoked) |
| `src/api/Auth/strategies.ts` | JWT strategy uses `checkUserAccess()` |
| `src/SocketEvent/socketAuth.ts` | Token-only identity, failure reasons, `bindTokenIdentity`, `hardenSocket` (expiry, re-validation, identify timeout), `requireDriver` |
| `src/SocketEvent/UserIdentify.ts` | v2 `{ token }`; legacy path development-only |
| `src/SocketEvent/Join.ts` | Driver room-join rules |
| `src/SocketEvent/Trip.ts` | `accepted` captain-only in `trip:update`; `trip:accept` requires a driver account |
| `Utils/SocketIO.ts` | Calls `hardenSocket(socket)` on connection |
| `src/middlewares/tripAuth.ts` (new) | `requireAuth`, `requireRole`, `requireAdmin`, `requireSelf`, `readGuard` |
| `Routes/actions.ts` | Guards on every route; conditional accept; participant checks on update; complete rewritten; emit audiences; no upsert |
| `src/api/Drivers/index.ts` | Guards on `/online`, `/onlineoffline`, `/drivers`, `/allusers`, `/userstatus/:id` |
| `src/models/userModel.ts`, `src/interfaces/Iuser.ts` | `tokensRevokedAt: Date \| null` (additive) |
| `src/models/TripModel.ts`, `src/interfaces/ITrip.ts` | `fareOverride { amount, previousFare, by, reason, at }` (additive) |
| `tests/security/*` (new) | 41 security integration tests |
| `tests/trips/scheduledTrips.test.ts` | Connects with an access token (legacy identify is off by default) |

Not changed:
- The location architecture (`src/location/*`).
- Dispatch / matching.
- The trip state machine, beyond the captain-only statuses above.
- `refresh` / `login` / `logout`.

## 3. Fare

Review result: there is **no pricing engine** in the codebase. The payable amount is the fare agreed during acceptance (`trip.fare`, written from the accepted `amount` by `trip:accept`, `offer:accept` or `POST /trips/accept`). No discounts, adjustments or commission rules exist in code.

New rules for `POST /api/trips/complete`:

| Caller | `fare` in body | Result |
|---|---|---|
| Assigned captain | omitted | Completed with the agreed `trip.fare` |
| Assigned captain | equal to the agreed fare (±0.005) | Completed (legacy clients keep working) |
| Assigned captain | different | **409 `FARE_MISMATCH`** `{ agreedFare }`; trip unchanged |
| Assigned captain | trip has no agreed fare | 409 `FARE_UNAVAILABLE`: an admin must complete it |
| Admin | different from the agreed fare | Requires `fareOverrideReason` (400 `FARE_OVERRIDE_REASON_REQUIRED` otherwise); recorded in `trip.fareOverride` |
| Customer / other captain | any | 403 |

The socket `trip:completed` already ignored client fares. This is now covered by a test.

**Remaining gap (see §8.1):** the captain still chooses `amount` when **accepting**. That value is not validated against the rider's offer or the negotiation, so a captain could accept at an inflated price. Fixing it needs a product decision about which offer is binding.

## 4. Security tests executed

Run on 2026-11-14 against a local MongoDB and Valkey: `node --expose-gc node_modules/jest/bin/jest.js --ci`. Nothing is mocked: real passport JWT strategy, real route middleware, real `setupSocket` handlers.

| Required case | Test (file › name) |
|---|---|
| 1. Valid authenticated captain | socket › "valid captain token: identity bound, captain actions allowed"; http › "valid captain accepts…" |
| 2. Valid authenticated customer | socket › "valid customer token: can request a trip for themselves"; http › rider cancel / own trip list |
| 3. Missing credentials | socket › "missing credentials…", "SOCKET_REQUIRE_AUTH=true…", "an unidentified socket is disconnected…"; http › "unauthenticated trip acceptance…" |
| 4. Invalid token | socket › "invalid, malformed, expired, revoked and disabled tokens…"; http › "invalid, malformed, expired, revoked and disabled credentials…" |
| 5. Expired token | same, plus socket › "a token that expires during the connection…" |
| 6. Impersonation | socket › "impersonation" block; http › "a captain cannot accept on behalf of another captain", "a token whose id does not match…", "requesting a trip for another rider…" |
| 7. Unauthorized room subscription | socket › "room subscriptions" block (4 tests, incl. events not reaching outsiders) |
| 8. Customer attempting captain-only actions | socket › "a customer cannot accept, progress, start or complete a trip"; http › "a customer cannot accept trips or set captain-only statuses", "a customer cannot complete…" |
| 9. Captain modifying another captain's trip | socket and http › "a captain cannot modify another captain's trip" |
| 10. Arbitrary fare manipulation | http › "a captain cannot complete with an arbitrary fare…", "an admin override needs a reason…"; socket › "trip:completed ignores a client-supplied fare" |
| 11. Unauthenticated HTTP trip acceptance | http › "unauthenticated trip acceptance is refused…"; plus "two captains accepting the same trip at once: exactly one wins" |
| 12. Unauthenticated trip deletion | http › "trip deletion requires an admin" |
| 13. Duplicate connection / reconnection | socket › "two sockets of the same captain…", "revoking tokens disconnects an open socket…", "disabling an account cuts off its open socket" |

Results:

| Check | Result |
|---|---|
| `tsc --noEmit` | Pass |
| Build into a temporary directory | Pass. The committed `dist/` was not rebuilt; the pre-commit hook does that. |
| Tests and benchmarks under `tsc --strict` | Pass |
| Lint | **No linter is configured** in this repository, so none was run. |
| `tests/security/http.security.test.ts` | 19/19 pass |
| `tests/security/socket.security.test.ts` | 22/22 pass |
| `tests/trips/scheduledTrips.test.ts` (migrated to tokens) | 12/12 pass |
| Full suite | **147/147 tests pass** in 15 suites. **10 suites fail to compile, all pre-existing.** |

Pre-existing failures:
- The test files are unchanged from `HEAD` and import modules or exports that do not exist: `src/api/{addresses,brands,cart,category,collection,product}`, `src/Utils/tokenUtils`, `src/services/{purchasedItemServices,reviewServices}`, and a missing `default` export in `src/api/orders`.
- No regressions.

## 5. Compatibility impact

Summary below. The per-request detail is in [client-auth-migration.md](client-auth-migration.md).

| Client behaviour today | After this change |
|---|---|
| Socket connects with `auth.token` | Unchanged |
| Socket connects without a token and sends `user:identify { userId, role }` | **Breaks** (`TOKEN_MISSING`). Send `{ token, userId, role }`, which works on the old and new backend. |
| HTTP trip mutations without `Authorization: Bearer` | **Break** (401) |
| HTTP calls with a token, acting for yourself | Unchanged |
| `POST /trips/complete` with `fare` | Works if it equals the agreed fare; otherwise 409 `FARE_MISMATCH` |
| `POST /trips/accept` on an already taken trip | Was 200 (silent steal); now 400 or 409 |
| Dashboard admin lists without a token | 401 (or served and logged with `TRIP_READ_AUTH=log`) |
| Any client relying on `trip:new` / `rider:request_trip` from the **HTTP** request path reaching non-drivers | Now only online drivers (+ the requesting rider) |
| `driver:location:update` from HTTP `/drivers/location` into a trip room the driver does not own | No longer emitted |

## 6. Configuration

| Variable | Default | Production | Meaning |
|---|---|---|---|
| `SOCKET_REQUIRE_AUTH` | unset (false) | `true` once all clients send handshake tokens | Refuse handshakes without a token |
| `SOCKET_ALLOW_LEGACY_IDENTIFY` | unset (false) | **Ignored** | Development only: userId-only `user:identify` |
| `SOCKET_REVALIDATE_MS` | 60000 | 60000 | Max interval between account re-checks per socket (on activity) |
| `SOCKET_IDENTIFY_TIMEOUT_MS` | 30000 | 30000 | Disconnect sockets that never identify (0 disables) |
| `TRIP_READ_AUTH` | `enforce` | `enforce` (temporarily `log` during rollout) | Read endpoints only. `log` serves anonymous reads and logs them; tokens are still checked; never affects mutations. |

Schema (additive, no migration needed):
- `User.tokensRevokedAt` (default `null`). Setting it revokes every access token issued before that time.
- `Trip.fareOverride` (absent unless an admin overrides).

## 7. Rollback plan

1. **Before deploy:** this is uncommitted work, so nothing to roll back. Review, commit on a branch, deploy to staging.
2. **Reads break the dashboard:** set `TRIP_READ_AUTH=log` and restart. No code change; mutations stay protected.
3. **A client is broken by the mutation checks:** there is deliberately **no switch** that reopens unauthenticated mutations. Roll back by redeploying the previous build (`e8612c5`). That reintroduces V1–V13, so treat it as an emergency measure and fix the client.
4. **Data:** both new fields are additive and ignored by the previous build, so rolling back needs no data migration. Trips completed with `fareOverride` keep their (admin-set) fare.
5. **Sockets:** if handshake or revalidation load is a problem, raise `SOCKET_REVALIDATE_MS`. Do not disable it.

## 8. Unresolved issues

1. **Accept-time fare (High).** Captains choose `amount` at `trip:accept` / `POST /trips/accept` / via offers, unvalidated. Proposal: accept only `amount` equal to the rider's current offer or this captain's last offer that the rider accepted (`offer:accept` already models this). Needs product confirmation; it changes dispatch behaviour, so it was left out of this phase.
2. **Access-token lifetime is 1 year** (`Utils/tokenUtils.ts`). Revocation now exists (`tokensRevokedAt`), but nothing sets it automatically: no admin endpoint, and logout does not revoke access tokens. Recommend 15–60 min access tokens with the existing `/auth/refresh`, and setting `tokensRevokedAt` on password change and admin disable. This affects clients.
3. **Trip state machine:** participants can still make backward or terminal transitions through `trip:update` / `POST /trips/update`, e.g. a rider setting `requested` again, or a captain overwriting `cancelled` with `driver_on_the_way` (rest of DSP-10, DSP-11). Planned with the lifecycle phase.
4. **One captain accepting two trips at once** (DSP-08): the busy check is still check-then-act on both paths.
5. **Socket re-validation fails open on a database error** (the event proceeds with the last known identity) to avoid disconnecting every client during a DB blip. Identity and ownership checks in the handlers still run.
6. **No rate limiting on authentication failures** (HTTP 401 / socket `connect_error`); the global HTTP limiter still applies in production.
7. **Socket CORS `*` and `allowEIO3`** unchanged (RT-11); restrict once client origins are known.
8. **`trip:join` for open trips** still lets any online captain read the negotiation room traffic of an open trip (DSP-07). Restricting it needs the negotiation events moved to personal rooms.
9. `LOCATION_REQUIRE_TOKEN_AUTH` (Step 2) is now redundant in production, because identities are always token-backed there.
10. Step 2 (location/Redis) and Step 2A are in the same uncommitted tree. To ship 2A alone, these Step 2A edits overlap Step 2 files:
    - `src/SocketEvent/Driver.ts` is unchanged by 2A.
    - `Utils/SocketIO.ts` has two 2A lines (the `hardenSocket` import and call).
    - `src/SocketEvent/Trip.ts` has 3 small 2A edits.
