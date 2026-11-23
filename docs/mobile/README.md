# Byatjo backend: mobile integration guide

This folder is the reference for the rider app and the captain (driver) app. It covers everything a mobile client needs: authentication and tokens, the Socket.IO connection, every socket action with its payload and acknowledgement, every event the server emits, the trip flows, and the error codes.

Everything here was written from the backend source code (`src/`, `Routes/`, `Utils/`). If the code and this guide disagree, the code is right; please report the difference.

## Documents

| # | Document | Read it for |
| --- | --- | --- |
| 1 | [authentication.md](authentication.md) | Register, OTP, login, refresh, logout, token storage, HTTP `Authorization` header |
| 2 | [socket-connection.md](socket-connection.md) | Connecting with the token, `user:identify`, rooms, reconnects, auth errors on the socket |
| 3 | [socket-events.md](socket-events.md) | **Main reference.** Every action the app sends (payload + ack + what it triggers) and every event the app receives (payload + who gets it) |
| 4 | [trip-flows.md](trip-flows.md) | Step-by-step rider and captain flows, the trip status machine, negotiation, scheduled trips |
| 5 | [errors.md](errors.md) | All error codes (HTTP and socket) and what the app should do for each |
| 6 | [rest-trip-endpoints.md](rest-trip-endpoints.md) | HTTP equivalents of the socket actions and the trip-history lists |

Other live REST resources are `users`, `saved` and `search` (under `/api/...`), documented in [../api/README.md](../api/README.md). The other resources listed there (brands, products, cart, addresses, orders, category, collection, follow, history, reviews, purchased-items) are **disabled** on this server: do not build against them.

## Quick start

```text
1. POST /auth/login            { email, password }        → data.accessToken
2. Connect Socket.IO           auth: { token: accessToken } (websocket transport, path /socket.io/)
3. Captain:  emit driver:online  { driverId, lat, lng }   → start receiving trip:new
   Rider:    emit rider:request_trip { riderId, pickup, dropoff, ... }
4. Listen to trip:* events and react (see socket-events.md)
```

Minimal client (JavaScript `socket.io-client` v4; other platforms use the same options):

```js
import { io } from 'socket.io-client';

const socket = io(BASE_URL, {
  path: '/socket.io/',
  transports: ['websocket'],              // the server only accepts websocket
  auth: (cb) => cb({ token: getAccessToken() }), // function form: reconnects use the latest token
});

socket.on('connect_error', (err) => handleAuthError(err.data)); // see socket-connection.md
socket.on('auth:error', (e) => handleAuthError(e));

// Every action takes an acknowledgement callback: always pass one.
socket.emit('driver:online', { driverId: myUserId, lat, lng }, (ack) => {
  if (!ack.success) showError(ack.error, ack.code);
});
```

Flutter (`socket_io_client`):

```dart
final socket = IO.io(baseUrl, IO.OptionBuilder()
    .setPath('/socket.io/')
    .setTransports(['websocket'])
    .setAuth({'token': accessToken})
    .disableAutoConnect()
    .build());
socket.connect();

socket.emitWithAck('driver:online', {'driverId': myUserId, 'lat': lat, 'lng': lng},
    ack: (res) { if (res['success'] != true) showError(res['error']); });
```

## Conventions used everywhere

| Topic | Rule |
| --- | --- |
| Base URL | One origin for HTTP and Socket.IO. HTTP routes live under `/api/...` and `/auth/...` (`/api/auth/...` is an alias of `/auth/...`). |
| User id | Every user has a string `userID`, a 26-character ULID (for example `"01JD3K7Q8XN2M4P5R6S7T8V9W0"`). The token's `id` claim is this value. A captain's `driverId` is the same value as their `userID`. |
| Trip id / offer id | MongoDB ObjectId strings (24 hex characters). An invalid format is rejected with `Invalid tripId format`. |
| Coordinates | `lat` in -90..90, `lng` in -180..180, JSON numbers (not strings). |
| Times | Socket payload `ts` and trip `tripTime` are epoch **milliseconds**. Seconds are accepted and converted. Dates in documents (`createdAt`, `updatedAt`) are ISO-8601 strings. |
| Money | `amount`, `fare`, `initialFare`, `agreedFare` are numbers in the local currency. |
| Socket ack | Every action returns an object with `success: boolean`. On failure: `error` (message), usually `code` (machine-readable). Some actions also send `err` (same text as `error`) for older clients. **Branch on `code`, never on the message text**: several messages are in Arabic and may change. |
| Identity | The server takes the user from the access token. Ids you put in a payload (`riderId`, `driverId`, `userId`) must equal your own id, otherwise the action fails with `NOT_ALLOWED`. |

## Recent server changes

| Change | What the app must do |
| --- | --- |
| `POST /auth/registerDriver` now requires `Authorization: Bearer <accessToken>`, and `UserID` must be the caller (it is optional and defaults to the caller) | Send the access token from OTP verification / login. Requests without it get `401`. |
| Login returns `data.refreshToken`; `/auth/refresh` and `/auth/logout` accept `{ refreshToken }` in the JSON body | Store `data.refreshToken`; send it in the body instead of a cookie |
| A login no longer signs the user out on their other devices (up to 10 devices) | – |
| `trip:completed` has one payload: `{ success, tripId, fare, trip }` (socket and HTTP completion) | Read `tripId` / `fare` directly |
| `offer:accept` and HTTP accept now emit `trip:accepted`, after joining the rider's and captain's sockets to the trip room | Handle assignment in one place: `trip:accepted` |
| `trip:sync` includes the rider's open requests (`requested` / `negotiating`) and rejoins their rooms | No need to remember and `trip:join` the open request after a reconnect |
| `registerDriver` without `car.carKind` no longer fails with `500` | – |

## Things that commonly go wrong

1. **Store the refresh token from the response body.** Login, OTP verification and captain registration return `data.refreshToken`. Send it back in the JSON body of `POST /auth/refresh` and `POST /auth/logout` (no cookie handling needed). Details in [authentication.md](authentication.md#3-refresh-the-access-token).
2. **Captain registration needs the access token.** `POST /auth/registerDriver` requires `Authorization: Bearer <accessToken>` of the user being registered (log in or verify the OTP first).
3. **Websocket transport only.** Polling is not enabled on the server. Set `transports: ['websocket']`.
4. **A captain only receives `trip:new` after going online.** Send `driver:online` (or `user:identify` with `role: "driver"`) after every connect and reconnect.
5. **Use the function form of `auth`** (or update the auth map before reconnecting) so a reconnect sends the newest token and not the expired one.
6. **Always pass an ack callback.** Most errors are returned only through the ack, not as a separate event.
7. **After a reconnect, rebuild the screen from `trip:sync`.** It lists the user's open requests (rider), scheduled trips and active trips, and the socket is already back in those trip rooms.

Each user can be signed in on up to 10 devices at once; signing in on an 11th signs out the oldest one.
