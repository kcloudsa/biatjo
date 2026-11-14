import { Server } from 'socket.io';
import { Server as HttpServer } from 'http';
import type { Express } from 'express';
import passport from 'passport';
import driverEvents from '../src/SocketEvent/Driver';
import riderEvents from '../src/SocketEvent/Rider';
import joinEvents from '../src/SocketEvent/Join';
import tripEvents from '../src/SocketEvent/Trip';
import {
  startScheduledTripPromoter,
  syncUserTrips,
} from '../src/SocketEvent/scheduledTrips';
import userIdentifyEvents from '../src/SocketEvent/UserIdentify';
import { createLocationRuntime } from '../src/location/runtime';
import { createDispatcher, redeliverOffers, registerDispatchEvents } from '../src/dispatch/runtime';
import { AcceptanceService } from '../src/acceptance/AcceptanceService';
import { CaptainAvailability, setCaptainAvailability } from '../src/acceptance/availability';
import { RedisLocationStore } from '../src/location/store/RedisLocationStore';
import { hardenSocket, socketAuthMiddleware } from '../src/SocketEvent/socketAuth';
import {
  trackJoin,
  trackLeave,
  userLastSeen,
  userRooms,
} from '../src/SocketEvent/Rooms';

export const setupSocket = (httpServer: HttpServer, app: Express) => {
  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
    path: '/socket.io/',
    allowEIO3: true,
    transports: ['websocket'],
    // For authentication via JWT
    //   auth: {
    //   token: 'JWT_HERE',
    // },
  });
  // Make io available everywhere via req.app.get('io')
  app.set('io', io);

  // Captain location service: Redis when REDIS_URL is set, else process memory.
  const location = createLocationRuntime({ io });
  app.set('location', location);

  // Order distribution (DISPATCH_STRATEGY=legacy|h3), see docs/dispatch-event-contracts.md
  const dispatcher = createDispatcher({ io, location });
  app.set('dispatch', dispatcher);

  // One acceptance service for socket and HTTP (docs/atomic-trip-acceptance.md).
  // Redis availability is derived from MongoDB after commits and reconciled.
  const availability = new CaptainAvailability(
    location.store,
    location.store instanceof RedisLocationStore ? location.store.client : null,
    `${location.config.keyPrefix}avail:`,
  );
  setCaptainAvailability(availability);
  const acceptance = new AcceptanceService({
    availability,
    onAccepted: [(trip, captainId) => dispatcher.onTripAssigned(String(trip._id), captainId)],
  });
  app.set('acceptance', acceptance);
  const reconcileMs = Number(process.env.AVAILABILITY_RECONCILE_MS || 30_000);
  const reconcileTimer =
    reconcileMs > 0
      ? setInterval(() => {
          availability.reconcile().catch(() => undefined);
        }, reconcileMs)
      : null;
  reconcileTimer?.unref();
  httpServer.on('close', () => {
    dispatcher.stop();
    if (reconcileTimer) clearInterval(reconcileTimer);
    setCaptainAvailability(null);
    location.close().catch((err) => console.error('Error closing location runtime', err));
  });

  // Moves 'scheduled' trips to 'accepted' 10 minutes before tripTime
  startScheduledTripPromoter(io);

  // Binds the user from handshake auth.token (see src/SocketEvent/socketAuth.ts)
  io.use(socketAuthMiddleware);
  io.on('connection', (socket) => {
    console.log('⚡ User connected:', socket.id);
    // Token expiry, periodic re-validation, identify timeout
    hardenSocket(socket);
    // Token-authenticated: rejoin trip rooms and send current trip state
    // (anything missed while offline). Legacy clients sync on user:identify.
    if (socket.data.userId) {
      syncUserTrips(socket, socket.data.userId).catch((err) =>
        console.error('Error syncing user trips', err),
      );
      // Captains get their still-open trip offers again after a reconnect
      redeliverOffers(socket, dispatcher);
    }
    //    const userId = socket.handshake.auth?.userId as string | undefined;
    // if (userId) {
    //   userLastSeen.set(userId, Date.now());

    //   const rooms = userRooms.get(userId);
    //   if (rooms && rooms.size > 0) {
    //     for (const roomName of rooms) {
    //       socket.join(roomName);
    //       // Track this new socket in the membership registry:
    //       trackJoin(roomName, {
    //         userId,
    //         role: 'rider', // unknown here; see note below
    //         socketId: socket.id,
    //         joinedAt: Date.now(),
    //       });
    //     }

    //     socket.emit('trip:rejoin:status', {
    //       success: true,
    //       message: 'Rejoined previous trip rooms.',
    //       userId,
    //       rooms: Array.from(rooms),
    //     });
    //   }
    // }
    userIdentifyEvents(socket, (s) => redeliverOffers(s, dispatcher));
    // Debug broadcast to every client: disabled in production
    if (process.env.NODE_ENV !== 'production') {
      socket.on('listen:test', (data) => {
        console.log('listen:test', data);
        socket.broadcast.emit('listen:res', {
          ok: true,
          from: socket.id,
          data,
          at: new Date().toISOString(),
        });
      });
    }
    joinEvents(io, socket);
    driverEvents(io, socket, location);
    riderEvents(io, socket);
    tripEvents(io, socket, dispatcher, acceptance);
    registerDispatchEvents(socket, dispatcher);
    // Socket.IO has already removed the socket from its rooms when
    // 'disconnect' fires, so the tracked trip rooms are captured just before.
    socket.on('disconnecting', () => {
      for (const roomName of socket.rooms) {
        if (roomName.startsWith('trip:')) trackLeave(roomName, socket.id);
      }
    });
    socket.on('disconnect', () => {
      console.log('❌ User disconnected:', socket.id);
    });
  });
  return io;
};
