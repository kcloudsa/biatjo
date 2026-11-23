import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import RefreshTokenModel from '../src/models/refreshTokenModel';

const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'access-secret';
const REFRESH_TOKEN_SECRET =
  process.env.REFRESH_TOKEN_SECRET || 'refresh-secret';

export interface TokenPayload {
  id: string;
  email: string;
  name: string;
  role?: string;
  profilePicture?: string | null;
}

export const generateAccessToken = (payload: TokenPayload): string => {
  return jwt.sign(payload, ACCESS_TOKEN_SECRET, { expiresIn: '1y' });
};

export const generateRefreshToken = (): string => {
  return crypto.randomBytes(64).toString('hex');
};

export const verifyAccessToken = (token: string): TokenPayload => {
  return jwt.verify(token, ACCESS_TOKEN_SECRET) as TokenPayload;
};

export const storeRefreshToken = async (
  userId: string,
  refreshToken: string,
): Promise<void> => {
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 365 days

  // One refresh token per device/session: a login on a new device must not
  // sign the user out elsewhere. Keep at most MAX_REFRESH_TOKENS_PER_USER,
  // dropping the oldest ones.
  const keep = maxRefreshTokensPerUser() - 1;
  const older = await RefreshTokenModel.find({ userId }, { _id: 1 })
    .sort({ createdAt: -1 })
    .skip(keep)
    .lean();
  if (older.length) {
    await RefreshTokenModel.deleteMany({ _id: { $in: older.map((t) => t._id) } });
  }

  // Store new refresh token
  await RefreshTokenModel.create({
    userId,
    token: refreshToken,
    expiresAt,
  });
};

/** Max concurrent refresh tokens (devices) per user; default 10. */
export const maxRefreshTokensPerUser = (): number => {
  const n = Number(process.env.MAX_REFRESH_TOKENS_PER_USER);
  return Number.isInteger(n) && n >= 1 ? n : 10;
};

export const verifyRefreshToken = async (
  token: string,
): Promise<string | null> => {
  const tokenDoc = await RefreshTokenModel.findOne({
    token,
    expiresAt: { $gt: new Date() },
  });

  return tokenDoc ? tokenDoc.userId : null;
};

export const deleteRefreshToken = async (token: string): Promise<void> => {
  await RefreshTokenModel.deleteOne({ token });
};

export const deleteAllUserRefreshTokens = async (
  userId: string,
): Promise<void> => {
  await RefreshTokenModel.deleteMany({ userId });
};
