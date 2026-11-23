# Socket.IO connection, identity and rooms

Server: Socket.IO v4 (`allowEIO3: true`, so v2/v3 clients still connect). Same origin as the HTTP API.

| Option | Value |
| --- | --- |
| URL | API origin, for example `https://api.example.com` (no `/api` suffix) |
| `path` | `/socket.io/` |
| `transports` | `['websocket']`: **required**, long-polling is not enabled |
| `auth` | `{ token: <accessToken> }`; use the function form so every reconnect reads the current token |

## 1. Getting an identity

Every action runs as the user the server took from a verified access token. There are two ways to give the token.

### A. Handshake token (recommended)

```js
const socket = io(BASE_URL, {
  path: '/socket.io/',
  transports: ['websocket'],
  auth: (cb) => cb({ token: storage.accessToken }),
});
```

An `Authorization: Bearer <token>` header on the handshake also works (`extraHeaders` on native clients).

On success the server immediately:

1. joins the socket to the personal room `user:<userId>`;
2. joins it to the room of every trip of this user that is `scheduled`, `accepted`, `driver_on_the_way`, `driver_arrived` or `running`, plus, for the rider, their open requests (`requested`, `negotiating`);
3. emits **`trip:sync`** `{ userId, trips: [Trip, ...] }` with those trips, so the app can restore its state after a restart or a dropped connection;
4. for captains: re-sends every trip offer still open for them as **`trip:new`** with `offer.redelivered: true`.

### B. `user:identify` after connecting

Use this if the app connects before it has a token, or to set the role explicitly.

```js
socket.emit('user:identify', { token: accessToken, role: 'driver' }, (ack) => { ... });
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `token` | string | yes (unless the handshake already had one) | Access token. `"Bearer ..."` prefix is accepted. |
| `role` | `"rider"` \| `"driver"` | no | Defaults to `"driver"` for driver accounts, otherwise `"rider"`. `"driver"` requires a driver account and joins the `drivers:online` room. |
| `userId` | string | no | If sent, must equal the token's user. |

Ack:

```json
{ "success": true, "userId": "<userId>" }
```

```json
{ "success": false, "error": "Access token has expired", "err": "Access token has expired", "code": "UNAUTHORIZED", "reason": "TOKEN_EXPIRED" }
```

After a successful identify, the server performs the same steps 1–4 as for a handshake token (`trip:sync`, offer re-delivery).

Rules:

- A socket with no identity is **disconnected after 30 seconds** (it first receives `auth:error` with `reason: "TOKEN_MISSING"`).
- A socket keeps one identity. To switch user, disconnect and connect again with the new token.
- Captains: `user:identify { role: "driver" }` is enough to receive broadcast trips, but `driver:online` is what marks the captain available and puts them in the location index used by targeted dispatch. Send `driver:online` after every (re)connect while the captain is on duty.
- The old form `user:identify { userId, role }` without a token is refused in production.

## 2. Authentication errors on the socket

### At connect: `connect_error`

The handshake is refused when the token is invalid (and also when no token is sent, once the server sets `SOCKET_REQUIRE_AUTH=true`). The error carries `data`:

```json
{ "success": false, "error": "Access token has expired", "err": "Access token has expired", "code": "UNAUTHORIZED", "reason": "TOKEN_EXPIRED" }
```

An unexpected server error gives `data: { code: "AUTH_ERROR", message: "Authentication error" }`: retry with backoff.

### During the connection: `auth:error`

The server re-checks the account on activity (at most every 60 s) and enforces the token expiry. If a check fails, the server answers the pending action's ack with the same failure object, emits `auth:error` with it, and **disconnects** the socket.

```json
{ "success": false, "error": "Account is disabled", "err": "Account is disabled", "code": "NOT_ALLOWED", "reason": "ACCOUNT_DISABLED" }
```

### What to do per `reason`

| `reason` | `code` | App action |
| --- | --- | --- |
| `TOKEN_MISSING` | `UNAUTHORIZED` | Connect with a token / send `user:identify` with a token |
| `TOKEN_EXPIRED` | `UNAUTHORIZED` | `POST /auth/refresh`, then reconnect |
| `INVALID_TOKEN` | `UNAUTHORIZED` | Refresh once; if still invalid, log out |
| `TOKEN_REVOKED` | `UNAUTHORIZED` | Log out (an admin/server action revoked all of the user's tokens) |
| `USER_NOT_FOUND` | `UNAUTHORIZED` | Log out |
| `ACCOUNT_DISABLED` | `NOT_ALLOWED` | Log out, show "account disabled" |
| `EMAIL_NOT_VERIFIED` | `EMAIL_NOT_VERIFIED` | Open the OTP screen |
| `IDENTITY_MISMATCH` | `NOT_ALLOWED` | The token belongs to another user than this socket: disconnect and reconnect with the right token |

After the server disconnects a socket for auth reasons (`reason` = `io server disconnect`), Socket.IO clients **do not reconnect automatically**. Call `socket.connect()` yourself after fixing the token.

## 3. Per-action authorization

Applied to every action after identity:

- No identity yet → ack `{ success: false, code: "NOT_IDENTIFIED" }`.
- An id in the payload (`userId`, `riderId`, `driverId`) different from your own → `{ success: false, code: "NOT_ALLOWED", error: "Not allowed to act for another user" }`.
- Captain-only actions (`driver:*`, `trip:location`, `trip:accept`, `trip:decline`) from a non-driver account → `{ success: false, code: "NOT_ALLOWED", error: "User is not a driver" }`.

The per-event rules (who can start, cancel, complete a trip, and so on) are in [socket-events.md](socket-events.md).

## 4. Rooms

The app never names rooms directly; this explains who receives which event.

| Room | Members | Joined when |
| --- | --- | --- |
| `user:<userId>` | All sockets of this user | Automatically after identity (handshake token or `user:identify`) |
| `trip:<tripId>` | Rider and assigned captain of the trip (and captains who joined to negotiate) | Rider: on `rider:request_trip`. Rider and captain: automatically when the trip is accepted (any channel: `trip:accept`, `offer:accept`, HTTP accept), on `trip:start`, with `trip:join`, and on (re)connect for the trips listed in `trip:sync` |
| `drivers:online` | Captains on duty | `driver:online` or `user:identify { role: "driver" }`. Left on `driver:offline` |

Because rooms belong to the socket, a new connection must rejoin them. The server rejoins automatically every trip listed in `trip:sync` (the rider's open requests, and scheduled / active trips). The only case left to the app: a **captain** negotiating on an open trip that is not assigned to them must re-send `trip:join` after reconnecting.

## 5. Connection lifecycle checklist

```text
connect (auth.token)
 ├─ connect_error → handle reason (section 2), retry with backoff
 └─ connect
     ├─ receive trip:sync → restore open request / scheduled / active trip screens
     ├─ captain: emit driver:online {driverId, lat, lng} (if on duty)
     ├─ captain: receive trip:new (redelivered offers)
     ├─ captain: re-send trip:join for open trips you are negotiating on
     └─ start location timer (captain): driver:location / trip:location

disconnect
 ├─ reason "io server disconnect" → auth problem: fix token, socket.connect()
 └─ other reasons → client reconnects automatically (keep auth as a function)

app goes to background (captain on duty)
 └─ keep sending location if the OS allows; otherwise the server marks the
    captain stale after 30 s and offline after 10 min without updates
```

## 6. Debug helpers

| Event | Payload | Response |
| --- | --- | --- |
| `rider:ping` | anything | `rider:pong { ok: true, at: "<ISO time>" }` to the sender |
| `listen:test` | anything | Broadcast `listen:res { ok, from, data, at }` to every other socket. **Disabled in production.** |
