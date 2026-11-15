import type { Server, Socket } from 'socket.io';
import type { LocationRuntime } from '../location/runtime';
import { RedisLocationStore } from '../location/store/RedisLocationStore';
import { requireDriver } from '../SocketEvent/socketAuth';
import { safeRedisError } from '../location/redisUrl';
import { loadDispatchConfig, type DispatchConfig } from './config';
import { DispatchMetrics, Dispatcher, type DispatchEmitter } from './Dispatcher';
import { MongoDispatchEligibility, type DispatchEligibility } from './eligibility';
import { FallbackDispatchStore, MemoryDispatchStore, RedisDispatchStore, type DispatchStore } from './store';

export const ioDispatchEmitter = (io: Server): DispatchEmitter => ({
  emit: (rooms, event, payload) => {
    io.to(rooms).emit(event, payload);
  },
  localRoomSize: (room) => io.of('/').adapter.rooms.get(room)?.size ?? 0,
});

export interface DispatchRuntimeOptions {
  io: Server;
  location: LocationRuntime | null;
  env?: NodeJS.ProcessEnv;
  config?: Partial<DispatchConfig>;
  store?: DispatchStore;
  eligibility?: DispatchEligibility;
}

/**
 * Builds the dispatcher. The dispatch state shares the location service's
 * Redis connection (REDIS_URL); without Redis it lives in process memory
 * (single instance only). Redis errors fall back to memory per call.
 */
export const createDispatcher = (opts: DispatchRuntimeOptions): Dispatcher => {
  const config = loadDispatchConfig(opts.env ?? process.env, opts.config);
  const metrics = new DispatchMetrics();
  let store = opts.store;
  if (!store) {
    const loc = opts.location?.store;
    if (loc instanceof RedisLocationStore) {
      store = new FallbackDispatchStore(new RedisDispatchStore(loc.client, config.keyPrefix), () => metrics.counters.degradedStore++);
    } else {
      const mem = new MemoryDispatchStore();
      const sweep = setInterval(() => mem.sweep(), 60_000);
      sweep.unref();
      store = mem;
    }
  }
  return new Dispatcher({
    config,
    metrics,
    emitter: ioDispatchEmitter(opts.io),
    store,
    eligibility: opts.eligibility ?? new MongoDispatchEligibility(),
    location: opts.location,
  });
};

/**
 * Socket events of the dispatcher:
 *   trip:decline { tripId } → ack { success } (captain passes on an offer)
 * and redelivery of open offers when a captain (re)connects.
 */
export const registerDispatchEvents = (socket: Socket, dispatcher: Dispatcher) => {
  socket.on('trip:decline', async (data: { tripId?: string; driverId?: string } = {}, cb?: (r: any) => void) => {
    try {
      const me = requireDriver(socket, cb, data?.driverId);
      if (!me) return;
      if (!data?.tripId || typeof data.tripId !== 'string') {
        cb?.({ success: false, error: 'tripId is required' });
        return;
      }
      const ok = await dispatcher.decline(data.tripId, me);
      cb?.(ok ? { success: true } : { success: false, error: 'No open offer for this trip', code: 'NO_OFFER' });
    } catch (err) {
      console.error('Error in trip:decline', safeRedisError(err));
      cb?.({ success: false, error: 'Internal server error' });
    }
  });
};

/** Re-sends a captain's open offers to this socket (after connect / identify). */
export const redeliverOffers = (socket: Socket, dispatcher: Dispatcher) => {
  if (socket.data.accountRole !== 'driver' || !socket.data.userId) return;
  dispatcher
    .onCaptainConnected(socket.data.userId, (event, payload) => socket.emit(event, payload))
    .catch((err) => console.error('Error redelivering offers', safeRedisError(err)));
};
