import { verifyAccessToken, type TokenPayload } from '../../Utils/tokenUtils';
import { isEmailVerified } from './emailVerification';

/**
 * Why a credential was refused. Returned in Socket.IO `connect_error.data.reason`
 * and ack `reason`, and logged for HTTP 401s.
 */
export type AuthFailureReason =
  | 'TOKEN_MISSING'
  | 'TOKEN_EXPIRED'
  | 'INVALID_TOKEN'
  | 'TOKEN_REVOKED'
  | 'USER_NOT_FOUND'
  | 'ACCOUNT_DISABLED'
  | 'EMAIL_NOT_VERIFIED'
  | 'IDENTITY_MISMATCH';

export type VerifiedToken = TokenPayload & { iat?: number; exp?: number };

/** Verifies signature and expiry; distinguishes expired from malformed tokens. */
export const verifyTokenDetailed = (
  raw: string | undefined | null,
): { ok: true; payload: VerifiedToken } | { ok: false; reason: AuthFailureReason } => {
  const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '').trim() : '';
  if (!token) return { ok: false, reason: 'TOKEN_MISSING' };
  try {
    const payload = verifyAccessToken(token) as VerifiedToken;
    if (!payload || typeof payload !== 'object' || !payload.id) return { ok: false, reason: 'INVALID_TOKEN' };
    return { ok: true, payload };
  } catch (err: any) {
    return { ok: false, reason: err?.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN' };
  }
};

/**
 * Checks that the account behind a verified token may still be used:
 * it exists, is active, has a verified email, matches the token's id, and the
 * token was issued after the account's `tokensRevokedAt` (if set).
 *
 * `iat` has one-second resolution, so a token issued within the same second
 * as a revocation is also treated as revoked.
 */
export const checkUserAccess = (user: any, payload?: Pick<VerifiedToken, 'id' | 'iat'>): AuthFailureReason | null => {
  if (!user) return 'USER_NOT_FOUND';
  if (user.active === false) return 'ACCOUNT_DISABLED';
  if (!isEmailVerified(user)) return 'EMAIL_NOT_VERIFIED';
  if (payload?.id && user.userID && String(payload.id) !== String(user.userID)) return 'IDENTITY_MISMATCH';
  const revokedAt = user.tokensRevokedAt ? new Date(user.tokensRevokedAt).getTime() : 0;
  if (revokedAt && payload?.iat !== undefined && payload.iat * 1000 < revokedAt) return 'TOKEN_REVOKED';
  return null;
};
