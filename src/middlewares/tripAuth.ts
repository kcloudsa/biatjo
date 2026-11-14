import type { NextFunction, Request, Response } from 'express';
import passport from 'passport';
import { authenticateJWT } from '../api/Auth/middlewares/authenticateJWT';
import { optionalAuthenticateJWT } from '../services/historyServices';

/**
 * Authorization for trip / driver HTTP routes (Routes/actions.ts,
 * src/api/Drivers). Identity always comes from the verified JWT (req.user,
 * set by the passport 'jwt' strategy); ids in the body or URL are only
 * compared against it, never trusted.
 *
 * Mutations always require authentication (no switch). Read endpoints follow
 * TRIP_READ_AUTH:
 *   enforce (default) → token + scope required
 *   log               → unauthenticated reads still served and logged
 *                       (staged rollout only; ignored for mutations)
 */

export type AuthUser = { id: string; role?: string; email?: string };

export const ADMIN_ROLES = ['admin', 'superadmin'];

export const currentUser = (req: Request): AuthUser | undefined => (req as any).user;
export const isAdmin = (u?: AuthUser) => !!u && ADMIN_ROLES.includes(String(u.role));

const deny = (res: Response, status: 401 | 403, error: string, code: string) =>
  res.status(status).json({ success: false, error, code });

/** 401 unless a valid access token is present (existing middleware). */
export const requireAuth = authenticateJWT(passport);

/** 403 unless the user has one of the roles (admins always pass). */
export const requireRole =
  (...roles: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const u = currentUser(req);
    if (!u) return deny(res, 401, 'Unauthorized - Invalid or missing token', 'UNAUTHORIZED');
    if (isAdmin(u) || roles.includes(String(u.role))) return next();
    return deny(res, 403, `Requires role: ${roles.join(' or ')}`, 'FORBIDDEN');
  };

export const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  const u = currentUser(req);
  if (!u) return deny(res, 401, 'Unauthorized - Invalid or missing token', 'UNAUTHORIZED');
  if (isAdmin(u)) return next();
  return deny(res, 403, 'Admin only', 'FORBIDDEN');
};

/**
 * The id at body[field] / params[field] must be the caller's own id.
 * Admins may act for others only when `allowAdmin` is true.
 */
export const requireSelf =
  (field: string, from: 'body' | 'params', allowAdmin = false) =>
  (req: Request, res: Response, next: NextFunction) => {
    const u = currentUser(req);
    if (!u) return deny(res, 401, 'Unauthorized - Invalid or missing token', 'UNAUTHORIZED');
    const value = (from === 'body' ? (req.body || {}) : req.params)[field];
    if (value === undefined || value === null || value === '') return next(); // handler validates presence
    if (String(value) === String(u.id)) return next();
    if (allowAdmin && isAdmin(u)) return next();
    return deny(res, 403, 'Not allowed to act for another user', 'NOT_ALLOWED');
  };

const readMode = () => (String(process.env.TRIP_READ_AUTH || 'enforce').toLowerCase() === 'log' ? 'log' : 'enforce');

/**
 * Wraps the guards of a READ endpoint. In `log` mode a request without a
 * valid token is served as before and logged; a request WITH a token is
 * always checked (so logged-in users cannot read others' data).
 */
export const readGuard =
  (...guards: ((req: Request, res: Response, next: NextFunction) => unknown)[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const run = (i: number): unknown => (i >= guards.length ? next() : guards[i](req, res, () => run(i + 1)));
    if (readMode() === 'enforce') return requireAuth(req, res, () => run(0));
    return optionalAuthenticateJWT(passport)(req, res, () => {
      if (!currentUser(req)) {
        console.warn(`[TRIP_READ_AUTH=log] unauthenticated read ${req.method} ${req.originalUrl}`);
        return next();
      }
      return run(0);
    });
  };
