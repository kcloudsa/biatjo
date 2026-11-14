import type { ExtendedError, Socket } from 'socket.io';
import UserModel from '../models/userModel';
import { EMAIL_NOT_VERIFIED } from '../lib/emailVerification';
import { checkUserAccess, verifyTokenDetailed, type AuthFailureReason } from '../lib/authTokens';

/**
 * Socket identity
 * ---------------
 * The identity of a socket (socket.data.userId / accountRole) is ALWAYS taken
 * from a verified access token, never from ids sent by the client:
 *  1. Handshake (recommended):  io(URL, { auth: { token } })  or
 *     `Authorization: Bearer <token>` header.
 *  2. After connecting:  emit('user:identify', { token, role? })  (v2).
 *
 * The legacy `user:identify { userId, role }` without a token is refused,
 * except outside production when SOCKET_ALLOW_LEGACY_IDENTIFY=true (local
 * development only). It can never be enabled in production.
 *
 * Every action then checks that ids in the payload (riderId, driverId,
 * userId) equal the socket identity. Identities are re-validated against the
 * database at least every SOCKET_REVALIDATE_MS on activity, and the token
 * expiry is enforced for the whole life of the connection.
 *
 * Contract: docs/socket-authentication-contract.md
 */

type SocketNext = (err?: ExtendedError) => void;
type Ack = ((res: any) => void) | undefined;

export const SOCKET_ERRORS = {
  NOT_IDENTIFIED: 'NOT_IDENTIFIED',
  NOT_ALLOWED: 'NOT_ALLOWED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  EMAIL_NOT_VERIFIED,
} as const;

const isProduction = () => process.env.NODE_ENV === 'production';

/** Refuse handshakes without a token (final rollout stage). */
export const socketAuthRequired = () =>
  String(process.env.SOCKET_REQUIRE_AUTH || '').toLowerCase() === 'true';

/** Legacy userId-only identify: development only, never in production. */
export const legacyIdentifyAllowed = () =>
  !isProduction() && String(process.env.SOCKET_ALLOW_LEGACY_IDENTIFY || '').toLowerCase() === 'true';

const numEnv = (key: string, def: number) => {
  const n = Number(process.env[key]);
  return Number.isFinite(n) && n >= 0 ? n : def;
};
/** How often (at most) an identified socket is re-checked against the DB. */
export const revalidateIntervalMs = () => numEnv('SOCKET_REVALIDATE_MS', 60_000);
/** Unidentified sockets are disconnected after this long (0 disables). */
export const identifyTimeoutMs = () => numEnv('SOCKET_IDENTIFY_TIMEOUT_MS', 30_000);

/** Maps a failure reason to the (unchanged) public error code. */
const codeFor = (reason: AuthFailureReason): string => {
  if (reason === 'EMAIL_NOT_VERIFIED') return SOCKET_ERRORS.EMAIL_NOT_VERIFIED;
  if (reason === 'ACCOUNT_DISABLED' || reason === 'IDENTITY_MISMATCH') return SOCKET_ERRORS.NOT_ALLOWED;
  return SOCKET_ERRORS.UNAUTHORIZED;
};

const MESSAGES: Record<AuthFailureReason, string> = {
  TOKEN_MISSING: 'Access token is required',
  TOKEN_EXPIRED: 'Access token has expired',
  INVALID_TOKEN: 'Invalid access token',
  TOKEN_REVOKED: 'Access token has been revoked',
  USER_NOT_FOUND: 'User not found',
  ACCOUNT_DISABLED: 'Account is disabled',
  EMAIL_NOT_VERIFIED: 'Email is not verified',
  IDENTITY_MISMATCH: 'Token does not match this account',
};

export const authFailure = (reason: AuthFailureReason) => ({
  success: false,
  error: MESSAGES[reason],
  err: MESSAGES[reason],
  code: codeFor(reason),
  reason,
});

const tokenFromHandshake = (socket: Socket): string | undefined => {
  const fromAuth = socket.handshake.auth?.token;
  if (typeof fromAuth === 'string' && fromAuth) return fromAuth;
  const header = socket.handshake.headers?.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) return header;
  return undefined;
};

/** Loads a user and checks it may use real-time features (legacy helper, kept for callers). */
export const loadActiveVerifiedUser = async (userId: string) => {
  const user: any = await UserModel.findOne({ userID: userId }).lean();
  const reason = checkUserAccess(user);
  if (reason) return { error: MESSAGES[reason], code: codeFor(reason) };
  return { user };
};

/**
 * Verifies a token and binds its user to the socket. Returns null on success
 * or the failure reason. A socket that already has an identity can only
 * re-bind the same user.
 */
export const bindTokenIdentity = async (socket: Socket, token: string | undefined): Promise<AuthFailureReason | null> => {
  const v = verifyTokenDetailed(token);
  if (!v.ok) return v.reason;
  const user: any = await UserModel.findOne(
    { userID: v.payload.id },
    { userID: 1, role: 1, active: 1, contactInfo: 1, tokensRevokedAt: 1 },
  ).lean();
  const reason = checkUserAccess(user, v.payload);
  if (reason) return reason;
  if (socket.data.userId && socket.data.userId !== user.userID) return 'IDENTITY_MISMATCH';
  socket.data.userId = user.userID;
  socket.data.accountRole = user.role;
  socket.data.authenticated = true;
  socket.data.tokenIat = v.payload.iat;
  socket.data.authExp = v.payload.exp ? v.payload.exp * 1000 : undefined;
  socket.data.authCheckedAt = Date.now();
  return null;
};

/** Socket.IO middleware: binds the identity from the handshake token, if any. */
export const socketAuthMiddleware = async (socket: Socket, next: SocketNext) => {
  try {
    const token = tokenFromHandshake(socket);
    if (!token) {
      if (socketAuthRequired()) return next(Object.assign(new Error(MESSAGES.TOKEN_MISSING), { data: authFailure('TOKEN_MISSING') }));
      // Connection allowed without identity: it can only identify with a
      // token (user:identify v2) and is disconnected if it does not.
      return next();
    }
    const reason = await bindTokenIdentity(socket, token);
    if (reason) return next(Object.assign(new Error(MESSAGES[reason]), { data: authFailure(reason) }));
    return next();
  } catch (err) {
    console.error('Socket auth error:', err);
    const e = new Error('Authentication error') as ExtendedError;
    e.data = { code: 'AUTH_ERROR', message: 'Authentication error' };
    return next(e);
  }
};

/**
 * Per-connection hardening, called once on 'connection':
 *  - disconnects sockets that do not identify within identifyTimeoutMs;
 *  - before each incoming event: enforces token expiry and re-validates the
 *    account (disabled / deleted / unverified / tokens revoked) at most every
 *    revalidateIntervalMs. A failed check answers the ack and disconnects.
 */
export const hardenSocket = (socket: Socket) => {
  const timeout = identifyTimeoutMs();
  if (timeout > 0 && !socket.data.userId) {
    const t = setTimeout(() => {
      if (!socket.data.userId) {
        socket.emit('auth:error', authFailure('TOKEN_MISSING'));
        socket.disconnect(true);
      }
    }, timeout);
    t.unref?.();
    socket.once('disconnect', () => clearTimeout(t));
  }

  socket.use((packet, next) => {
    const ack = typeof packet[packet.length - 1] === 'function' ? (packet[packet.length - 1] as Ack) : undefined;
    const refuse = (reason: AuthFailureReason) => {
      ack?.(authFailure(reason));
      socket.emit('auth:error', authFailure(reason));
      socket.disconnect(true);
    };
    if (!socket.data.userId) return next(); // handlers refuse unidentified callers themselves
    if (socket.data.authExp && Date.now() >= socket.data.authExp) return refuse('TOKEN_EXPIRED');
    const interval = revalidateIntervalMs();
    if (Date.now() - (socket.data.authCheckedAt || 0) < interval) return next();
    UserModel.findOne(
      { userID: socket.data.userId },
      { userID: 1, role: 1, active: 1, contactInfo: 1, tokensRevokedAt: 1 },
    )
      .lean()
      .then((user: any) => {
        const reason = checkUserAccess(user, socket.data.authenticated ? { id: socket.data.userId, iat: socket.data.tokenIat } : undefined);
        if (reason) return refuse(reason);
        socket.data.accountRole = user.role; // role changes take effect
        socket.data.authCheckedAt = Date.now();
        next();
      })
      .catch(() => next()); // DB hiccup: handlers still run their own checks
  });
};

const fail = (cb: Ack, error: string, code: string) => {
  cb?.({ success: false, error, err: error, code });
  return null;
};

/**
 * Returns the socket's user id, or answers the callback with an error and
 * returns null. `ids` are payload ids that must equal the socket's user.
 */
export const requireIdentity = (
  socket: Socket,
  cb: Ack,
  ...ids: (string | undefined | null)[]
): string | null => {
  const me = socket.data?.userId as string | undefined;
  if (!me)
    return fail(
      cb,
      'Not identified. Connect with an access token or send user:identify with a token first.',
      SOCKET_ERRORS.NOT_IDENTIFIED,
    );
  for (const id of ids) {
    if (id !== undefined && id !== null && id !== '' && String(id) !== me)
      return fail(cb, 'Not allowed to act for another user', SOCKET_ERRORS.NOT_ALLOWED);
  }
  return me;
};

/** requireIdentity + the account must be a driver (captain). */
export const requireDriver = (socket: Socket, cb: Ack, ...ids: (string | undefined | null)[]): string | null => {
  const me = requireIdentity(socket, cb, ...ids);
  if (!me) return null;
  if (socket.data.accountRole !== 'driver') return fail(cb, 'User is not a driver', SOCKET_ERRORS.NOT_ALLOWED);
  return me;
};

/** Answers the callback with a NOT_ALLOWED error. */
export const notAllowed = (cb: Ack, message = 'Not allowed for this trip') =>
  fail(cb, message, SOCKET_ERRORS.NOT_ALLOWED);
