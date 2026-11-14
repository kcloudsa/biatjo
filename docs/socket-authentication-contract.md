# Socket.IO authentication contract

Applies to the Socket.IO server at `/socket.io/` (WebSocket transport only). Implemented in `src/SocketEvent/socketAuth.ts` and `src/SocketEvent/UserIdentify.ts`.

## 1. Principle

A socket's identity (user id and account role) comes **only** from a verified access token, the same JWT that `/auth/login`, `/auth/otp/verify` and `/auth/refresh` return. Ids sent in event payloads (`userId`, `riderId`, `driverId`) are never trusted. They are only compared against the socket identity, and a mismatch is refused with `NOT_ALLOWED`.

## 2. Getting an identity

### v2-handshake (recommended)

```ts
const socket = io(API_URL, {
  path: '/socket.io/',
  transports: ['websocket'],
  auth: (cb) => cb({ token: getAccessToken() }), // function form: fresh token on every reconnect
});
```

`Authorization: Bearer <token>` as a handshake header is also accepted.

On success the server automatically:
- joins `user:<userId>` and the rooms of the user's scheduled and active trips;
- emits `trip:sync { userId, trips }`.

Captains then send `user:identify { role: 'driver' }` (or `driver:online`) to receive `trip:new`.

### v2-identify (for apps that connect first)

```ts
socket.emit('user:identify', { token, userId, role: 'driver' | 'rider' }, (ack) => { ... });
```

- `token` is verified exactly like a handshake token.
- If `userId` is present it must be the token's user.
- Sending `userId` and `role` alongside `token` keeps the same payload working against the previous backend version, which ignores `token`.

Ack:
- success: `{ success: true, userId }`
- failure: see §4

### v1 legacy (refused)

`user:identify { userId, role }` **without** a token returns `{ success: false, code: 'UNAUTHORIZED', reason: 'TOKEN_MISSING' }`.

It works only when `NODE_ENV !== 'production'` **and** `SOCKET_ALLOW_LEGACY_IDENTIFY=true`, for local development. There is no way to enable it in production.

### No identity

A socket that connects without a token stays connected for `SOCKET_IDENTIFY_TIMEOUT_MS` (default 30 s) so it can identify with v2-identify. During that time every action is refused with `NOT_IDENTIFIED`. After it, the server emits `auth:error { reason: 'TOKEN_MISSING' }` and disconnects.

With `SOCKET_REQUIRE_AUTH=true`, a handshake without a token is refused immediately (`connect_error`).

## 3. During the connection

- **Expiry:** the token's `exp` is enforced on every incoming event. An expired token gets the ack `{ success: false, reason: 'TOKEN_EXPIRED' }`, then `auth:error` and a server-side disconnect.
- **Re-validation:** at most every `SOCKET_REVALIDATE_MS` (default 60 s), and only when the socket sends an event, the account is reloaded. These are refused with the same ack, `auth:error` and disconnect:

  | Condition | Reason |
  |---|---|
  | Account disabled | `ACCOUNT_DISABLED` |
  | Account deleted | `USER_NOT_FOUND` |
  | Email no longer verified | `EMAIL_NOT_VERIFIED` |
  | Token issued before `tokensRevokedAt` | `TOKEN_REVOKED` |

  Role changes take effect at the next re-validation.
- **One identity per socket:** a socket cannot switch user. `user:identify` with another user's token or `userId` returns `NOT_ALLOWED` / `IDENTITY_MISMATCH`. Disconnect and reconnect to change user.
- **Several sockets per user** (two devices, reconnect overlap) are allowed and independent. Each is authenticated on its own.

## 4. Errors

`connect_error.data`, and acks that fail authentication, have the shape:

```json
{ "success": false, "code": "UNAUTHORIZED", "reason": "TOKEN_EXPIRED", "error": "Access token has expired", "err": "Access token has expired" }
```

| `reason` | `code` | Client action |
|---|---|---|
| `TOKEN_MISSING` | `UNAUTHORIZED` | Send a token (handshake or v2-identify) |
| `TOKEN_EXPIRED` | `UNAUTHORIZED` | `POST /auth/refresh`, then reconnect with the new token |
| `INVALID_TOKEN` | `UNAUTHORIZED` | Log in again |
| `TOKEN_REVOKED` | `UNAUTHORIZED` | Log in again |
| `USER_NOT_FOUND` | `UNAUTHORIZED` | Log in again |
| `ACCOUNT_DISABLED` | `NOT_ALLOWED` | Show "account disabled"; do not retry |
| `IDENTITY_MISMATCH` | `NOT_ALLOWED` | Reconnect with the right token |
| `EMAIL_NOT_VERIFIED` | `EMAIL_NOT_VERIFIED` | Complete email verification |

`code` values are unchanged from before. `reason` is new.

Action-level errors are unchanged:
- `NOT_IDENTIFIED`: no identity yet.
- `NOT_ALLOWED`: payload id is not you, wrong account role, or not your trip.

Server → client event `auth:error`: same payload as above. Sent just before the server disconnects a socket for authentication reasons.

## 5. Authorization per event

All events require an identity. "Self" means the payload id must equal the socket user.

| Event | Who may call |
|---|---|
| `user:identify` | Anyone with a valid token; `role: 'driver'` requires a driver account |
| `driver:online`, `driver:offline`, `driver:location` | Driver account, self (`driverId`) |
| `trip:location` | Driver account, self, the trip's assigned driver while the trip is active |
| `rider:request_trip` | Self (`riderId`) |
| `trip:accept` | **Driver account**, self (`driverId`); `riderId` must be the trip's rider |
| `trip:start`, `trip:completed` | The trip's assigned driver (`trip:completed` ignores any `fare` in the payload) |
| `trip:update` | The trip's rider or assigned driver. `accepted`, `driver_on_the_way`, `driver_arrived`, `running` and `completed` are assigned-driver only. |
| `trip:cancel` | The trip's rider |
| `trip:negotiate` | Self (`userId`); `from: 'driver'` needs a Driver record; `from: 'rider'` must be the trip's rider |
| `offer:send` | The side named by `role` (self); `riderId` must be the trip's rider |
| `offer:cancel` | The offer's creator |
| `offer:accept` | The counter-party of the offer |
| `trip:join` (rider) | Self; own trips only |
| `trip:join` (driver) | Driver account, self, and the trip is assigned to you, **or** it is unassigned and still `requested` / `negotiating` |
| `trip:leave` | Self |
| `listen:test` | Disabled in production |

## 6. Rooms

| Room | Who is in it |
|---|---|
| `user:<userId>` | All sockets of that user (joined by the server after authentication) |
| `trip:<tripId>` | The rider, the assigned driver, and captains who joined an open trip to negotiate (§5) |
| `drivers:online` | Sockets of driver accounts that sent `user:identify { role: 'driver' }` or `driver:online` |

Clients cannot join rooms other than through these events.

## 7. Versions

| Version | Identity source | Status |
|---|---|---|
| v1 | `user:identify { userId, role }` | Development only (§2) |
| v2-identify | `user:identify { token, userId?, role? }` | Supported |
| v2-handshake | `auth: { token }` / `Authorization` header | Supported, recommended |

Final stage: `SOCKET_REQUIRE_AUTH=true`, after which only v2-handshake connects.
