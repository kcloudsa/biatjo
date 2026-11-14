import { Socket } from 'socket.io';
import { logger } from '../../Utils/Logger';
import {
  authFailure,
  bindTokenIdentity,
  legacyIdentifyAllowed,
  loadActiveVerifiedUser,
  SOCKET_ERRORS,
} from './socketAuth';
import { syncUserTrips } from './scheduledTrips';

export const DRIVERS_ONLINE_ROOM = 'drivers:online';

type IdentifyAck = (res: { success: boolean; error?: string; code?: string; reason?: string; userId?: string }) => void;

/**
 * user:identify
 *   v2 (required in production): { token, role? }  → identity from the token
 *   on a token-authenticated socket: { userId?, role } → userId must be the token's user
 *   legacy { userId, role } without any token: development only
 *     (SOCKET_ALLOW_LEGACY_IDENTIFY=true and NODE_ENV !== 'production')
 * `role: 'driver'` joins the dispatch room and requires a driver account.
 */
export default (socket: Socket, onIdentified?: (socket: Socket) => void) => {
  socket.on('user:identify', async (data: { userId?: string; role?: 'driver' | 'rider'; token?: string } = {}, cb?: IdentifyAck) => {
    try {
      const { userId, token } = data || {};
      const role = data?.role ?? (socket.data.accountRole === 'driver' ? 'driver' : 'rider');
      if (role !== 'driver' && role !== 'rider') {
        cb?.({ success: false, error: 'role must be "driver" or "rider"' });
        return;
      }

      if (token) {
        const reason = await bindTokenIdentity(socket, token);
        if (reason) {
          logger.warn(`user:identify refused (${reason}) socket=${socket.id}`);
          cb?.(authFailure(reason));
          return;
        }
        if (userId && userId !== socket.data.userId) {
          cb?.({ success: false, error: 'userId does not match the token', code: SOCKET_ERRORS.NOT_ALLOWED });
          return;
        }
      } else if (socket.data.authenticated) {
        // Identity already bound by the handshake token
        if (userId && userId !== socket.data.userId) {
          cb?.({
            success: false,
            error: 'This connection belongs to another user. Reconnect to switch user.',
            code: SOCKET_ERRORS.NOT_ALLOWED,
          });
          return;
        }
      } else if (legacyIdentifyAllowed()) {
        // Development only: unauthenticated identity claim
        if (!userId) {
          cb?.({ success: false, error: 'userId and role are required' });
          return;
        }
        if (socket.data.userId && socket.data.userId !== userId) {
          cb?.({ success: false, error: 'This connection belongs to another user. Reconnect to switch user.', code: SOCKET_ERRORS.NOT_ALLOWED });
          return;
        }
        const result = await loadActiveVerifiedUser(userId);
        if (!result.user) {
          cb?.({ success: false, error: result.error, code: result.code });
          return;
        }
        logger.warn(`LEGACY user:identify (no token) for ${userId}: development only`);
        socket.data.userId = userId;
        socket.data.accountRole = result.user.role;
        socket.data.authCheckedAt = Date.now();
      } else {
        cb?.(authFailure('TOKEN_MISSING'));
        return;
      }

      if (role === 'driver' && socket.data.accountRole !== 'driver') {
        cb?.({ success: false, error: 'User is not a driver', code: SOCKET_ERRORS.NOT_ALLOWED });
        return;
      }
      socket.data.role = role;
      // Drivers receive trip:new in this room
      if (role === 'driver') socket.join(DRIVERS_ONLINE_ROOM);

      cb?.({ success: true, userId: socket.data.userId });

      // Rejoin trip rooms and send the current state of scheduled/active
      // trips, so a status change made while offline is not missed.
      await syncUserTrips(socket, socket.data.userId);
      onIdentified?.(socket);
    } catch (e) {
      logger.error('Error in user:identify', e as any);
      cb?.({ success: false, error: 'Internal server error' });
    }
  });
};
