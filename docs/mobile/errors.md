# Error codes

Branch on the machine code (`code` on the socket, `error` on auth routes, `code` on trip routes), never on the message: several messages are Arabic text and can change.

## 1. Socket identity and authorization

Present on any socket action and in `connect_error.data` / `auth:error`.

| `code` | `reason` | Meaning | App action |
| --- | --- | --- | --- |
| `NOT_IDENTIFIED` | – | Action sent before the socket had an identity | Connect with `auth.token` or send `user:identify { token }` first |
| `NOT_ALLOWED` | – | An id in the payload is not yours, the account is not a driver, or you are not a party to this trip/offer | Bug in the client or stale screen; refresh the state |
| `UNAUTHORIZED` | `TOKEN_MISSING` | No token | Send the token |
| `UNAUTHORIZED` | `TOKEN_EXPIRED` | Access token expired | `POST /auth/refresh`, reconnect |
| `UNAUTHORIZED` | `INVALID_TOKEN` | Malformed / wrong signature | Refresh once, else log out |
| `UNAUTHORIZED` | `TOKEN_REVOKED` | Tokens revoked for this user | Log out |
| `UNAUTHORIZED` | `USER_NOT_FOUND` | Account deleted | Log out |
| `NOT_ALLOWED` | `ACCOUNT_DISABLED` | Account disabled by admin | Log out, show message |
| `NOT_ALLOWED` | `IDENTITY_MISMATCH` | Token of another user on this socket | Reconnect with the right token |
| `EMAIL_NOT_VERIFIED` | `EMAIL_NOT_VERIFIED` | Email not verified | OTP screen |
| `AUTH_ERROR` | – | Server error during handshake (`connect_error` only) | Retry with backoff |

## 2. Trip acceptance (`trip:accept`, `offer:accept`, `POST /api/trips/accept`)

| `code` | HTTP | Meaning | App action |
| --- | --- | --- | --- |
| `ACCEPTED` | 200 | Success (`result` field) | – |
| `ALREADY_ACCEPTED_BY_YOU` | 200 | Retry of your own success (`result` field, `idempotent: true`) | Treat as success |
| `TRIP_ALREADY_ASSIGNED` | 409 | Another captain got it | Remove card |
| `TRIP_CANCELLED` | 409 | Rider cancelled | Remove card |
| `CAPTAIN_BUSY` | 409 | You have an active trip | Show message |
| `SCHEDULE_CONFLICT` | 409 | Another scheduled trip of yours within 1 h | Show message |
| `OFFER_EXPIRED` | 409 | Rider price changed (`agreedFare`, `currentOfferVersion` returned), offer closed or expired | Show the new price, allow a new accept |
| `PRICE_CONFLICT` | 409 | `amount` ≠ rider price, or missing on an unpriced trip | Use `agreedFare` |
| `INVALID_STATE` | 400 | Trip not open / already finished | Remove card |
| `UNAUTHORIZED` | 403 | Not allowed to accept (for example you are not the offer's counter-party) | – |
| `NOT_FOUND` | 404 | Trip / offer / captain profile not found | – |
| `INVALID_REQUEST` | 400 | Bad `tripId`/`offerId`/`amount`/`offerVersion`, or `riderId` mismatch | Fix client |
| `ACCEPTANCE_UNAVAILABLE` | 503 | Temporary server issue | Retry later with the same `idempotencyKey` |

## 3. Other trip codes

| `code` | Where | Meaning |
| --- | --- | --- |
| `INVALID_STATE` | `trip:update`, `POST /api/trips/update` | Trip already cancelled or completed |
| `CAPTAIN_BUSY` | `trip:update`, `POST /api/trips/update` | Setting this status would give the captain two active trips |
| `NO_OFFER` | `trip:decline` | No open offer for you on this trip |
| `FARE_MISMATCH` | `POST /api/trips/complete` | `fare` sent differs from the agreed fare (`agreedFare` returned) |
| `FORBIDDEN` | REST trip/driver routes | Wrong role |

Trip actions without a `code` return only `error` text (for example `Trip not found`, `Invalid tripId format`, `Negotiation not allowed for current trip status`, `Maximum number of negotiations reached`). The full list per action is in [socket-events.md](socket-events.md).

Arabic messages you may see in `error`:

| Message | Meaning |
| --- | --- |
| `هذا السائق غير متاح حاليا` | The captain is not available (already has an active trip) |
| `هذه الرحله لم تبدا بعد` | The trip has not started yet |
| `هذه الرحله تم الغائها من قبل العميل` | The trip was cancelled by the customer |
| `لديك رحلة مجدولة أخرى في نفس الوقت تقريبا` | You have another scheduled trip at about the same time |

## 4. Location codes (`driver:online`, `driver:offline`, `driver:location`, `trip:location`)

| Ack | Meaning | App action |
| --- | --- | --- |
| `success: false, code: MISSING_FIELDS` | `driverId`, `lat`, `lng` missing / not numbers | Fix client |
| `success: false, code: INVALID_COORDINATES` | Out of range / not finite | Skip this fix |
| `success: false, code: INVALID_TIMESTAMP` | `ts` not a positive number | Fix client |
| `success: false, code: TIMESTAMP_TOO_OLD` | Fix older than 2 minutes | Drop old queued fixes |
| `success: false, code: INVALID_SEQUENCE` | `seq` not a non-negative integer | Fix client |
| `success: false, code: NOT_ONLINE` | Captain is offline on the server | Send `driver:online` |
| `success: false, code: RATE_LIMITED` | More than ~2 updates per second | Slow down |
| `success: false, code: OVERLOADED` | Server busy | Skip this fix |
| `success: false, code: NOT_ALLOWED` | Not a driver, or the trip is not your active trip (`trip:location`) | Stop sending `trip:location` for that trip |
| `success: true, ignored: true, reason: DUPLICATE / STALE / SUPERSEDED / IMPLAUSIBLE / DISCONNECTED` | Fix dropped on purpose | Nothing |
| `success: true, degraded: true` | Accepted with a fallback store | Nothing |

## 5. Auth routes (`/auth/...`), `error` field

| `error` | HTTP | Route(s) | Meaning |
| --- | --- | --- | --- |
| `VALIDATION_ERROR` | 400 | register, registerDriver | Missing / invalid field |
| `EMAIL_EXISTS` / `PHONE_EXISTS` | 409 | register | Already registered |
| `EMAIL_DELIVERY_FAILED` | 503 | register, otp/resend | Email not sent; resend |
| `EMAIL_REQUIRED` / `MISSING_FIELDS` | 400 | otp, password reset | Missing field |
| `INVALID_OTP` / `OTP_EXPIRED` | 400 | otp/verify, password reset | Wrong / old code |
| `LOCKED` | 429 | password reset | Too many attempts; wait |
| `USER_NOT_FOUND` | 404 | several | No such user |
| `INVALID_CREDENTIALS` | 401 | login | Wrong email / password |
| `EMAIL_NOT_VERIFIED` | 403 | login, refresh | Go to OTP screen (`data.verifyEndpoint`, `data.resendEndpoint`) |
| `NO_REFRESH_TOKEN` / `INVALID_REFRESH_TOKEN` | 401 | refresh | Log in again |
| `UNAUTHORIZED` | 401 | any protected route, including registerDriver | Missing / invalid / expired access token, disabled or unverified account |
| `NOT_ALLOWED` (in `code`) | 403 | registerDriver | `UserID` is not the caller's own id |
| `INVALID_ROLE`, `UserID_REQUIRED`, `LICENSE_EXISTS`, `CAR_EXISTS`, `CAR_CREATION_FAILED`, `LICENSE_CREATION_FAILED` | 400/409/500 | registerDriver | See [authentication.md §2.4](authentication.md#24-become-a-captain-driver-registration) |
| `INTERNAL_ERROR`, `LOGIN_ERROR`, `TOKEN_ERROR`, `REGISTER_ERROR`, `VERIFY_ERROR`, `REFRESH_ERROR`, ... | 500 | various | Server error; retry later |

## 6. Rate limiting

In production, HTTP routes are rate-limited per IP (default 1000 requests per 15 minutes). Over the limit the server answers `429` with `{ success: false, code: "GLOBAL_RATE_LIMIT_EXCEEDED" }` and standard `RateLimit-*` headers: back off until `RateLimit-Reset`. Many phones behind one carrier IP share this budget, so avoid polling REST; use the socket events.
