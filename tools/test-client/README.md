# Backend test client

Two ways to test the backend's Socket.IO events and HTTP actions by hand or by script. No extra dependencies.

## 1. Browser console

```bash
npm run dev                    # the backend (default port 3001 from .env)
npm run test-client            # http://localhost:5173
# other backend: API_URL=http://localhost:8000 npm run test-client
```

The page has three sessions: **Rider**, **Captain 1** and **Captain 2**. Use two captains to try races, for example both accepting the same trip.

For each session:
1. **Log in** with email and password (`POST /auth/login`), or paste an access token. The decoded id, role and expiry are shown.
2. **Connect.** The token is sent in the handshake. Untick *token in handshake* to test the `user:identify { token }` path instead.
3. Pick an event, edit the JSON and click **Emit**. The log shows what was sent (▶), the ack (✔, with latency) and every event the socket receives (◀).

Payload placeholders are filled in at send time:

| Placeholder | Value |
|---|---|
| `{{me}}` | this session's user id (from the token) |
| `{{tripId}}` | the tripId field, filled automatically from the last trip seen |
| `{{riderId}}`, `{{fare}}`, `{{offerVersion}}`, `{{offerId}}` | taken from the last trip / offer events |
| `{{now}}` | current time in ms (number) |
| `{{key}}` | a fresh idempotency key |
| `{{token}}` | this session's access token |

A typical run: Rider `rider:request_trip` → Captain `trip:accept` → `trip:update` (`driver_on_the_way`, `driver_arrived`) → `trip:start` → `trip:location` → `trip:completed`.

**HTTP actions** at the bottom: pick a route, choose which session's token to send (or anonymous), edit the body and send. Status, latency and the response body are shown. Use *anonymous* or another user's session to check that the authorization rules hold (401 / 403).

## 2. Scripted scenario

```bash
RIDER_EMAIL=... RIDER_PASSWORD=... CAPTAIN_EMAIL=... CAPTAIN_PASSWORD=... npm run test-client:scenario
# or RIDER_TOKEN=... CAPTAIN_TOKEN=...; API_URL, LAT, LNG optional
```

It runs a full trip (request → offer → accept → progress → start → locations → complete) and checks each event reaches the other side. It also checks a few authorization rules over HTTP. It prints ✔/✖ per check and exits with code 1 if any check fails.

The captain account must have role `driver` and must not already be on an active trip. The scenario **creates a real trip**, so run it against a development or staging backend, not production.
