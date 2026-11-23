# Authentication and tokens

All auth routes are mounted at `/auth` (and the same routes again at `/api/auth`). Bodies are JSON (`Content-Type: application/json`).

Every auth response has the shape:

```json
{ "success": true | false, "message": "human text", "error": "MACHINE_CODE", "data": { ... } }
```

`error` is present only on failure. Branch on `error`, not on `message`.

## 1. Tokens at a glance

| Token | Where you get it | Lifetime | How you send it |
| --- | --- | --- | --- |
| **Access token** (JWT) | `data.accessToken` (also `data.token`, same value) from login, OTP verify, registerDriver, refresh | 1 year (`exp` claim) | HTTP: `Authorization: Bearer <accessToken>`. Socket: `auth: { token: <accessToken> }` |
| **Refresh token** (random 128-hex string) | `data.refreshToken` from login, OTP verify and registerDriver. (Also set as an `httpOnly` cookie for web clients; mobile apps can ignore the cookie.) | 365 days | JSON body `{ "refreshToken": "..." }` on `POST /auth/refresh` and `POST /auth/logout` |

Access-token claims (decode only for display; the server never trusts them without verifying):

```json
{ "id": "<userID>", "email": "a@b.com", "name": "Display Name", "role": "user" | "driver" | "admin", "iat": 1732350000, "exp": 1763886000 }
```

Even a token with a valid signature is refused when the account is disabled, the email is not verified, or the user's tokens were revoked after the token was issued (reason `TOKEN_REVOKED`). The server checks the role from the database, not from the token, so a user who becomes a driver does not need a new token.

### Storage on the device

- Store the access token and the refresh token in secure storage (Keychain / Android Keystore via `flutter_secure_storage` or equivalent).
- **One refresh token per device.** Each login gives the device its own refresh token; other devices stay signed in. A user can have up to 10 at once (server setting `MAX_REFRESH_TOKENS_PER_USER`). An 11th login removes the oldest, whose next refresh fails with `INVALID_REFRESH_TOKEN`: that device must log in again.
- On logout, send this device's refresh token to `POST /auth/logout` so it is revoked.

## 2. Endpoints

### 2.1 Register (rider account)

`POST /auth/register`

```json
{
  "userName": { "firstName": "Ahmed", "lastName": "Ali" },
  "contactInfo": {
    "email": { "value": "ahmed@example.com" },
    "phone": { "value": "+201000000000" }
  },
  "password": "plain-text-password",
  "userInfo": {
    "gender": "male",
    "nationality": "EG",
    "profilePicture": "https://..."
  }
}
```

`contactInfo.email.email` and `contactInfo.phone.phoneNumber` are accepted as alternatives to `.value`. `userInfo` is optional.

| Status | Body |
| --- | --- |
| `201` | `data: { userId, email, displayName, verified: false, expiresAt, verifyEndpoint: "/auth/otp/verify" }`. **No tokens yet**: a 6-digit code is emailed. |
| `400` | `VALIDATION_ERROR` (missing first/last name, email, phone or password) |
| `409` | `EMAIL_EXISTS` or `PHONE_EXISTS` |
| `503` | `EMAIL_DELIVERY_FAILED`: the account was created but the email failed. `data: { userId, retryEndpoint }`. Call `/auth/otp/resend`. |

### 2.2 Verify email (completes sign-up and signs in)

`POST /auth/otp/verify`

```json
{ "email": "ahmed@example.com", "otp": "123456" }
```

| Status | Body |
| --- | --- |
| `200` | `data: { verified: true, userId, email, displayName, role, token, accessToken, refreshToken }` |
| `200` | `data: { verified: true }` only (no tokens) when the email was already verified: call login |
| `400` | `MISSING_FIELDS`, `INVALID_OTP`, `OTP_EXPIRED` |
| `404` | `USER_NOT_FOUND` |

### 2.3 Resend the verification code

`POST /auth/otp/resend` (same handler as `POST /auth/otp/register`)

```json
{ "email": "ahmed@example.com" }
```

`200` on success, `400 EMAIL_REQUIRED`, `404 USER_NOT_FOUND`, `503 EMAIL_DELIVERY_FAILED`.

### 2.4 Become a captain (driver registration)

`POST /auth/registerDriver` with `Authorization: Bearer <accessToken>`. Call it after the user account exists **and the email is verified**: the access token from OTP verification or login is required. A user can only register their own account (an admin can register any user).

```json
{
  "role": 1,
  "driver": {
    "license": { "degree": 3, "licenseNumber": "123456" },
    "licensePhotoURL": ["https://..."],
    "driverImgs": ["https://..."],
    "car": {
      "TransPortType": 3,
      "plateNum": "ABC 123",
      "carKind": "hafza",
      "carModel": "", "carColor": "", "carYear": "",
      "carLoadCapacity": 0, "Manufacture": "",
      "carPhotoURL": ["https://..."]
    }
  }
}
```

- `UserID`: optional; defaults to the token's user. If sent, it must be your own userID (`403 NOT_ALLOWED` otherwise).
- `role`: `1` = captain (requires `driver`), `0` = no driver data.
- Required for a captain: `driver.license.degree`, `driver.car.TransPortType`, `driver.car.plateNum`.
- `license.degree`: license level, number `1`, `2` or `3`.
- `TransPortType`: `1` heavy, `2` middle, `3` light, `4` tools.
- `carKind` (optional): one of `truck`, `hafza`, `star`, `talaga`, `betena`, `qlapa`, `grar`, `dnbr`, `noQlapa`.

| Status | Body |
| --- | --- |
| `201` | `data: { userId, email, role: "driver", displayName, refreshToken, token }`. Replace the stored tokens with these. |
| `401` | `UNAUTHORIZED`: no / invalid access token (or email not verified) |
| `403` | `NOT_ALLOWED`: `UserID` is not your own |
| `400` | `INVALID_ROLE`, `VALIDATION_ERROR`, `UserID_REQUIRED` |
| `404` | `USER_NOT_FOUND` |
| `409` | `LICENSE_EXISTS`, `CAR_EXISTS` |
| `500` | `CAR_CREATION_FAILED`, `LICENSE_CREATION_FAILED`, `USER_CREATION_FAILED` |

### 2.5 Login

`POST /auth/login`

```json
{ "email": "ahmed@example.com", "password": "plain-text-password" }
```

| Status | Body |
| --- | --- |
| `200` | `data: { user: { id, email, name, role }, token, accessToken, refreshToken }` |
| `401` | `INVALID_CREDENTIALS` |
| `403` | `EMAIL_NOT_VERIFIED`, `data: { email, verifyEndpoint, resendEndpoint }`: show the OTP screen |

`POST /auth/login/dash` is the admin dashboard login. Mobile apps do not use it.

### 2.6 Current user

`GET /auth/me` with `Authorization: Bearer <accessToken>`

`200 data: { user: { id, email, firstName, ..., role } }`, or `401 UNAUTHORIZED`.

### 2.7 Forgot / reset password (OTP by email)

| Step | Request | Success |
| --- | --- | --- |
| 1. Send code | `POST /auth/forgot-password { email }` | `200` (also returned for unknown emails, so accounts cannot be discovered) |
| 2. Check code (optional, for a separate screen) | `POST /auth/password-reset/check-otp { email, otp }` | `200` |
| 3. Set the new password | `POST /auth/reset-password { email, otp, newPassword }` | `200`, then log in |

Errors: `EMAIL_REQUIRED`, `MISSING_FIELDS`, `INVALID_OTP`, `OTP_EXPIRED`, `429 LOCKED` (too many wrong attempts; wait and retry).

The link-based variant (`/auth/password-reset/request`, `/validate`, `/complete` with `{ email, token, newPassword }`) is for the web; mobile uses the OTP flow above.

## 3. Refresh the access token

`POST /auth/refresh` with the device's refresh token in the JSON body:

```http
POST /auth/refresh
Content-Type: application/json

{ "refreshToken": "<refreshToken>" }
```

(Web clients may send the `refreshToken` cookie instead; the cookie is used first when both are present.)

| Status | Body | App action |
| --- | --- | --- |
| `200` | `data: { accessToken }` | Store it, retry the failed request, reconnect the socket |
| `401` | `NO_REFRESH_TOKEN` / `INVALID_REFRESH_TOKEN` | Log out locally, go to login |
| `403` | `EMAIL_NOT_VERIFIED` | Go to OTP screen |
| `404` | `USER_NOT_FOUND` | Log out locally |

The refresh token itself is not rotated; keep using the same one.

When to refresh:

- HTTP `401` with `error: "UNAUTHORIZED"` on a protected route.
- Socket `connect_error` or `auth:error` with `reason: "TOKEN_EXPIRED"`.
- Do not refresh for `TOKEN_REVOKED`, `ACCOUNT_DISABLED`, `USER_NOT_FOUND` or `IDENTITY_MISMATCH`: log out instead (see [errors.md](errors.md)).

## 4. Logout

`POST /auth/logout`

```json
{ "refreshToken": "<refreshToken>" }
```

Revokes this device's refresh token only; the user's other devices stay signed in. Always `200 { success: true, message: "Logout successful" }`. Then: disconnect the socket, delete both tokens from secure storage. Send `driver:offline` first if a captain is online.

## 5. Calling protected HTTP routes

```http
GET /api/trips/rider/<userID>?page=1&limit=20
Authorization: Bearer <accessToken>
```

| Status | `error` / `code` | Meaning |
| --- | --- | --- |
| `401` | `UNAUTHORIZED` | Missing / invalid / expired token, disabled account, or unverified email. Refresh once, then log out if it fails again. |
| `403` | `FORBIDDEN` | Wrong role (for example a rider calling a captain-only route) |
| `403` | `NOT_ALLOWED` | An id in the body/URL is not your own id |

## 6. Recommended client logic

```text
on app start:
  if no access token → login screen
  else connect socket with token; GET /auth/me to load the profile

on HTTP 401 UNAUTHORIZED or socket reason TOKEN_EXPIRED:
  single-flight POST /auth/refresh { refreshToken } (one refresh at a time, queue other requests)
  success → save token, retry request / reconnect socket
  failure → logout locally

on socket reason TOKEN_REVOKED | ACCOUNT_DISABLED | USER_NOT_FOUND | IDENTITY_MISMATCH:
  logout locally (do not retry)

on EMAIL_NOT_VERIFIED anywhere:
  open the OTP screen (POST /auth/otp/resend, then /auth/otp/verify)
```
