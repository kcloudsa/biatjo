import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import type { Server } from 'socket.io';
import { loadLocationConfig, type LocationConfig } from './config';
import { LocationService, type LocationEmitter } from './LocationService';
import { LocationMetrics } from './metrics';
import { MongoLocationSink, type LocationSink } from './sink';
import type { LocationStore, StoreOptions } from './store/LocationStore';
import { MemoryLocationStore } from './store/MemoryLocationStore';
import { createLocationRedis, RedisLocationStore } from './store/RedisLocationStore';
import { resolveRedisUrl, safeRedisError } from './redisUrl';

export interface LocationRuntime {
  service: LocationService;
  store: LocationStore;
  metrics: LocationMetrics;
  config: LocationConfig;
  instanceId: string;
  close(): Promise<void>;
}

export interface LocationRuntimeOptions {
  io?: Server;
  emitter?: LocationEmitter;
  env?: NodeJS.ProcessEnv;
  config?: Partial<LocationConfig>;
  /** Inject a store (tests). Otherwise: Redis when REDIS_URL is set, else memory. */
  store?: LocationStore;
  /** Inject a Redis client (the store then does not own it). */
  redis?: Redis;
  sink?: LocationSink;
  instanceId?: string;
  /** Start the sweeper / flusher timers (default true). */
  autoStart?: boolean;
}

export const storeOptionsFrom = (c: LocationConfig, writerId = c.indexWriterId): StoreOptions => ({
  h3Resolution: c.h3Resolution,
  maxSpeedMps: c.maxSpeedMps,
  gpsJitterM: c.gpsJitterM,
  maxConsecutiveRejects: c.maxConsecutiveRejects,
  sessionTtlMs: c.sessionTtlMs,
  staleAfterMs: c.staleAfterMs,
  offlineAfterMs: c.offlineAfterMs,
  offlineRetentionMs: c.offlineRetentionMs,
  coarseResolution: c.indexWriteCoarseResolution,
  indexWriterId: writerId,
  cellsPerCall: c.searchCellsPerCall,
});

export const ioEmitter = (io: Server): LocationEmitter => ({
  toRoom: (room, event, payload) => {
    io.to(room).emit(event, payload);
  },
  toAll: (event, payload) => {
    io.emit(event, payload);
  },
});

let current: LocationRuntime | null = null;

/** The runtime created by setupSocket (used by the metrics route). */
export const getLocationRuntime = () => current;

export const createLocationRuntime = (opts: LocationRuntimeOptions = {}): LocationRuntime => {
  const env = opts.env ?? process.env;
  const config = loadLocationConfig(env, opts.config);
  const metrics = new LocationMetrics();
  const instanceId = opts.instanceId ?? randomUUID().slice(0, 8);
  const writerId = env.LOCATION_INDEX_WRITER_ID || instanceId;

  let store = opts.store;
  if (!store) {
    // REDIS_URL, or REDIS_HOST/PORT/USERNAME/PASSWORD/TLS (see redisUrl.ts)
    const redisUrl = resolveRedisUrl(env);
    if (opts.redis) store = new RedisLocationStore(opts.redis, storeOptionsFrom(config, writerId), config.keyPrefix, false);
    else if (redisUrl) {
      const client = createLocationRedis(redisUrl, config.redisCommandTimeoutMs, env);
      // ioredis reconnects by itself (retryStrategy); log state changes,
      // at most one error line per 30 s, never the URL or password.
      let lastErrorLog = 0;
      client.on('error', (err) => {
        metrics.inc('redisClientErrors');
        if (Date.now() - lastErrorLog > 30_000) {
          lastErrorLog = Date.now();
          console.error('[redis] connection error:', safeRedisError(err));
        }
      });
      client.on('reconnecting', (ms: number) => console.warn(`[redis] reconnecting in ${ms} ms`));
      client.on('ready', () => console.log('[redis] connected'));
      store = new RedisLocationStore(client, storeOptionsFrom(config, writerId), config.keyPrefix, true);
    } else store = new MemoryLocationStore(storeOptionsFrom(config));
  }
  const writerStore = store instanceof RedisLocationStore ? store : null;
  const heartbeat = () => {
    if (writerStore) void writerStore.heartbeatIndexWriter(10_000).catch(() => metrics.inc('indexWriterHeartbeatErrors'));
  };
  heartbeat();
  const writerTimer = writerStore ? setInterval(heartbeat, 3_000) : undefined;
  writerTimer?.unref();

  const emitter =
    opts.emitter ?? (opts.io ? ioEmitter(opts.io) : { toRoom: () => undefined, toAll: () => undefined });
  const service = new LocationService({
    store,
    sink: opts.sink ?? new MongoLocationSink(),
    config,
    metrics,
    emitter,
  });
  if (opts.autoStart !== false) service.start();

  const runtime: LocationRuntime = {
    service,
    store,
    metrics,
    config,
    instanceId,
    close: async () => {
      await service.stop();
      if (writerTimer) clearInterval(writerTimer);
      await writerStore?.unregisterIndexWriter();
      await store!.close();
      if (current === runtime) current = null;
    },
  };
  current = runtime;
  return runtime;
};
