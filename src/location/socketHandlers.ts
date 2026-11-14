import mongoose from 'mongoose';
import type { Server, Socket } from 'socket.io';
import { requireIdentity } from '../SocketEvent/socketAuth';
import type { CaptainSession, LocationAck } from './LocationService';
import type { LocationRuntime } from './runtime';
import type { RawLocationPayload } from './validation';

/** Drivers in this room receive trip:new (shared with UserIdentify.ts). */
const DRIVERS_ONLINE_ROOM = 'drivers:online';

type Ack = ((res: any) => void) | undefined;

/**
 * Socket.IO bindings for captain location events. Event names and payload
 * fields are unchanged; see docs/location-optimization-results.md for the
 * documented audience/payload changes.
 *
 *   driver:online   { driverId, lat, lng }                  → ack { success, driver }
 *   driver:offline  { driverId, lat, lng }                  → ack { success, driver }
 *   driver:location { driverId, lat, lng, ts?, seq? }       → ack { success, driver } | { success, ignored, reason }
 *   trip:location   { driverId, tripId, lat, lng, ts?, seq? } → ack as above; emits trip:location:update to trip:<id>
 */
export const registerLocationEvents = (io: Server, socket: Socket, runtime: LocationRuntime) => {
  const { service, config, instanceId } = runtime;

  const session = (captainId: string): CaptainSession => {
    if (!socket.data.locationSession) {
      socket.data.locationSession = true;
      runtime.metrics.inc('connectedSessions');
    }
    return {
      captainId,
      sessionId: `${instanceId}:${socket.id}`,
      isConnected: () => socket.connected,
    };
  };

  /** Trusted identity: the socket's bound user, who must be a driver. */
  const identify = (cb: Ack, driverId: unknown): string | null => {
    const me = requireIdentity(socket, cb, driverId as string);
    if (!me) {
      runtime.metrics.inc('unauthorized');
      return null;
    }
    if (config.requireTokenAuth && !socket.data.authenticated) {
      runtime.metrics.inc('unauthorized');
      cb?.({ success: false, error: 'Connect with an access token to send locations', code: 'NOT_ALLOWED' });
      return null;
    }
    if (socket.data.accountRole && socket.data.accountRole !== 'driver') {
      runtime.metrics.inc('unauthorized');
      cb?.({ success: false, error: 'User is not a driver', code: 'NOT_ALLOWED' });
      return null;
    }
    return me;
  };

  const hasFields = (d: RawLocationPayload | undefined, cb: Ack): d is RawLocationPayload => {
    if (!d || !d.driverId || typeof d.lat !== 'number' || typeof d.lng !== 'number') {
      runtime.metrics.inc('invalid');
      cb?.({ success: false, error: 'driverId, lat (number), lng (number) are required' });
      return false;
    }
    return true;
  };

  const reply = (cb: Ack) => (ack: LocationAck) => cb?.(ack);
  const fail = (cb: Ack) => () => cb?.({ success: false, error: 'Internal server error' });

  socket.on('driver:online', (data: RawLocationPayload, cb?: Ack) => {
    if (!hasFields(data, cb)) return;
    const me = identify(cb, data.driverId);
    if (!me) return;
    service
      .setDuty(session(me), true, data, socket.data.accountRole)
      .then((ack) => {
        if (ack.success) socket.join(DRIVERS_ONLINE_ROOM);
        cb?.(ack);
      })
      .catch(fail(cb));
  });

  socket.on('driver:offline', (data: RawLocationPayload, cb?: Ack) => {
    if (!hasFields(data, cb)) return;
    const me = identify(cb, data.driverId);
    if (!me) return;
    service
      .setDuty(session(me), false, data, socket.data.accountRole)
      .then((ack) => {
        if (ack.success) socket.leave(DRIVERS_ONLINE_ROOM);
        cb?.(ack);
      })
      .catch(fail(cb));
  });

  socket.on('driver:location', (data: RawLocationPayload, cb?: Ack) => {
    if (!hasFields(data, cb)) return;
    const me = identify(cb, data.driverId);
    if (!me) return;
    service.ingest(session(me), data, null).then(reply(cb)).catch(fail(cb));
  });

  socket.on('trip:location', (data: RawLocationPayload, cb?: Ack) => {
    if (!hasFields(data, cb)) return;
    if (!data.tripId) {
      runtime.metrics.inc('invalid');
      cb?.({ success: false, error: 'driverId, tripId, lat (number), lng (number) are required' });
      return;
    }
    if (typeof data.tripId !== 'string' || !mongoose.Types.ObjectId.isValid(data.tripId)) {
      runtime.metrics.inc('invalid');
      cb?.({ success: false, error: 'Invalid tripId format' });
      return;
    }
    const me = identify(cb, data.driverId);
    if (!me) return;
    service.ingest(session(me), data, data.tripId).then(reply(cb)).catch(fail(cb));
  });

  socket.on('disconnect', () => {
    if (!socket.data.locationSession || !socket.data.userId) return;
    runtime.metrics.inc('connectedSessions', -1);
    void service.endSession({
      captainId: socket.data.userId,
      sessionId: `${instanceId}:${socket.id}`,
      isConnected: () => false,
    });
  });
};
