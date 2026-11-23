import 'dotenv/config';
import { randomUUID } from 'crypto';
import net from 'net';
import Redis from 'ioredis';
import { cellToParent } from 'h3-js';
import { RedisDispatchStore } from '../../src/dispatch/store';
import { storeOptionsFrom } from '../../src/location/runtime';
import { createLocationRedis, locationRedisOptions, RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { makeFix, testConfig } from '../location/helpers';
import { resolveRedisUrl, safeRedisError, validateRedisUrl } from '../../src/location/redisUrl';

const compatibilityTest = process.env.REDIS_COMPAT_TEST === '1' ? it : it.skip;

const infoField = (info: string, field: string) =>
  info.match(new RegExp(`^${field}:(.*)$`, 'm'))?.[1]?.trim();

const infoOrUnavailable = async (client: Redis, section: string): Promise<string> => {
  try {
    return await client.info(section);
  } catch {
    return '';
  }
};

const disconnectRedis = async (client: Redis) => {
  if (client.status === 'end') return;
  const ended = new Promise<void>((resolve) => client.once('end', resolve));
  client.disconnect();
  await ended;
};

const deletePrefix = async (client: Redis, prefix: string) => {
  let cursor = '0';
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length) await client.del(...keys);
  } while (cursor !== '0');
};

const expirePrefix = async (client: Redis, prefix: string) => {
  let cursor = '0';
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length) {
      const pipeline = client.pipeline();
      keys.forEach((key) => pipeline.pexpire(key, 120_000));
      await pipeline.exec();
    }
  } while (cursor !== '0');
};

describe('Redis connection safety', () => {
  it('accepts local redis:// and rediss:// URLs, and rejects remote plaintext without echoing credentials', () => {
    expect(validateRedisUrl('redis://localhost:6379/0')).toBe('redis://localhost:6379/0');
    expect(validateRedisUrl("'redis://127.0.0.1:6379/15';")).toBe('redis://127.0.0.1:6379/15');
    expect(validateRedisUrl('rediss://user:secret@redis.example.invalid:6379/0', {})).toContain('rediss://');
    expect(() => validateRedisUrl('redis://user:secret@redis.example.invalid:6379/0', {})).toThrow(
      'Remote Redis connections must use rediss://',
    );
    expect(() => createLocationRedis('redis://user:secret@redis.example.invalid:6379/0', 1_000, {})).toThrow(
      'Remote Redis connections must use rediss://',
    );
    expect(safeRedisError(new Error('connect failed to redis://user:secret@redis.example.invalid:6379/0'))).not.toContain(
      'secret',
    );
  });

  it('allows remote plaintext only with the explicit REDIS_TLS=false opt-in', () => {
    const insecure = { REDIS_TLS: 'false' };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(validateRedisUrl('redis://user:pw@redis.example.invalid:6379/0', insecure)).toContain('redis://');
      expect(() => validateRedisUrl('rediss://user:pw@redis.example.invalid:6379/0', insecure)).toThrow('conflicts');
      expect(() => validateRedisUrl('redis://user:pw@redis.example.invalid:6379/0', { REDIS_TLS: 'true' })).toThrow(
        'Remote Redis connections must use rediss://',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('builds the URL from REDIS_HOST / PORT / USERNAME / PASSWORD / TLS; REDIS_URL wins', () => {
    expect(resolveRedisUrl({})).toBeUndefined();
    expect(
      resolveRedisUrl({ REDIS_HOST: 'h.example.invalid', REDIS_PORT: '17168', REDIS_PASSWORD: 'p@ss:/w', REDIS_TLS: 'false' }),
    ).toBe('redis://default:p%40ss%3A%2Fw@h.example.invalid:17168/0');
    expect(resolveRedisUrl({ REDIS_HOST: 'h.example.invalid', REDIS_USERNAME: 'app', REDIS_PASSWORD: 'x' })).toBe(
      'rediss://app:x@h.example.invalid:6379/0',
    );
    expect(resolveRedisUrl({ REDIS_URL: 'redis://127.0.0.1:6379/1', REDIS_HOST: 'ignored' })).toBe('redis://127.0.0.1:6379/1');
    expect(() => resolveRedisUrl({ REDIS_HOST: 'h', REDIS_PORT: 'abc' })).toThrow('REDIS_PORT');
  });

  it('sets bounded Redis connection and command timeouts with reconnect enabled', () => {
    const options = locationRedisOptions(275);
    expect(options).toMatchObject({
      connectTimeout: 2_000,
      commandTimeout: 275,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      enableAutoPipelining: true,
    });
    expect(options.retryStrategy).toEqual(expect.any(Function));
  });

  it('times out a command when a connected Redis endpoint stops responding', async () => {
    const server = net.createServer((socket) => socket.on('data', () => undefined));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test TCP endpoint did not bind');
    const client = new Redis(`redis://127.0.0.1:${address.port}/0`, {
      ...locationRedisOptions(75),
      lazyConnect: true,
      enableReadyCheck: false,
      retryStrategy: () => null,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      await expect(client.ping()).rejects.toThrow(/timed out/i);
    } finally {
      await disconnectRedis(client);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

compatibilityTest(
  'checks Redis connectivity, TTL, Lua scripts, reconnect, topology, and graceful shutdown using isolated keys',
  async () => {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('Set REDIS_URL for the explicitly enabled Redis compatibility test');
    validateRedisUrl(url);

    const namespace = `redis-compat:${process.pid}:${randomUUID()}:`;
    const client = new Redis(url, {
      ...locationRedisOptions(5_000),
      lazyConnect: true,
      retryStrategy: (times) => (times <= 3 ? Math.min(times * 200, 2_000) : null),
    });
    client.on('error', () => undefined);
    let phase = 'connect';

    try {
      await client.connect();
      expect(await client.ping()).toBe('PONG');

      const clusterInfo = await infoOrUnavailable(client, 'cluster');
      const clusterEnabled = infoField(clusterInfo, 'cluster_enabled');
      if (clusterEnabled === '1') throw new Error('Redis Cluster topology is not supported by the location and dispatch Lua scripts');

      phase = 'temporary key round-trip';
      const valueKey = `${namespace}value`;
      await client.set(valueKey, 'ok', 'PX', 5_000);
      expect(await client.get(valueKey)).toBe('ok');

      phase = 'key expiration';
      const expiryKey = `${namespace}expiry`;
      await client.set(expiryKey, 'expires', 'PX', 100);
      await new Promise((resolve) => setTimeout(resolve, 175));
      expect(await client.exists(expiryKey)).toBe(0);

      phase = 'atomic Lua';
      expect(await client.eval('return redis.call("INCR", KEYS[1])', 1, `${namespace}atomic`)).toBe(1);

      phase = 'location Lua scripts';
      const now = Date.now();
      const writerId = 'compatibility-probe';
      const indexGeneration = 'compatibility-generation';
      const locationPrefix = `${namespace}loc:`;
      const config = testConfig({
        sessionTtlMs: 1_000,
        staleAfterMs: 100,
        offlineAfterMs: 200,
        offlineRetentionMs: 10_000,
        indexWriteCoarseResolution: 6,
        indexWriterId: writerId,
      });
      await client.hset(
        `${locationPrefix}index:state`,
        'phase', 'READY',
        'generation', indexGeneration,
        'readyGeneration', indexGeneration,
        'resolution', '6',
        'requiredWriters', JSON.stringify([writerId]),
      );
      await client.set(
        `${locationPrefix}index:writer:${writerId}`,
        JSON.stringify({ generation: indexGeneration, resolution: 6, protocol: 1 }),
        'PX',
        10_000,
      );
      const location = new RedisLocationStore(client, storeOptionsFrom(config, writerId), locationPrefix, false);
      const current = makeFix('captain', 31.95, 35.91, now);
      await location.setOnline(current);
      expect((await location.update({ ...current, ts: now + 1, serverReceivedAt: now + 1, seq: 1 })).outcome).toBe('OK');
      expect(await location.setAvailability('captain', 'on_trip')).toBe(true);
      expect((await location.readCells([current.cell], 0, false)).candidates.map((entry) => entry.captainId)).toContain('captain');
      expect(
        (await location.readCells([cellToParent(current.cell, 6)], 0, false, 'coarse', indexGeneration)).candidates.map((entry) => entry.captainId),
      ).toContain('captain');
      expect(await location.endSession('captain', current.sessionId, now + 2)).toBe(0);
      await location.setOnline({ ...current, ts: now + 3, serverReceivedAt: now + 3 });
      await location.setOffline('captain');

      const sweepNow = Date.now();
      await location.setOnline(makeFix('stale', 31.95, 35.91, sweepNow - 150));
      await location.setOnline(makeFix('gone', 31.95, 35.91, sweepNow - 500));
      expect(await location.sweep(sweepNow)).toEqual({ unindexed: ['stale'], offlined: ['gone'] });

      phase = 'dispatch Lua scripts';
      const dispatch = new RedisDispatchStore(client, `${namespace}dsp:`);
      expect(await dispatch.claim('trip-lease', 'owner', 5_000)).toBe(true);
      expect(await dispatch.renew('trip-lease', 'owner', 5_000)).toBe(true);
      expect(await dispatch.addOffers('trip-offer', ['captain'], Date.now() + 5_000, 1)).toEqual(['captain']);
      expect((await dispatch.openOffersOf('captain', Date.now())).map((offer) => offer.tripId)).toContain('trip-offer');
      await dispatch.endOffers('trip-offer', ['captain']);
      expect(await dispatch.hasOpenOffer('trip-offer', 'captain', Date.now())).toBe(false);
      expect(await dispatch.addOffers('trip-clear', ['captain'], Date.now() + 5_000, 1)).toEqual(['captain']);
      expect(await dispatch.clearTrip('trip-clear')).toEqual(['captain']);
      await dispatch.release('trip-lease', 'owner');

      phase = 'graceful shutdown and reconnect';
      const shutdownClient = new Redis(url, {
        ...locationRedisOptions(5_000),
        lazyConnect: true,
        retryStrategy: (times) => (times <= 3 ? Math.min(times * 200, 2_000) : null),
      });
      shutdownClient.on('error', () => undefined);
      try {
        await shutdownClient.connect();
        await shutdownClient.ping();
        const ownedStore = new RedisLocationStore(shutdownClient, storeOptionsFrom(config), `${namespace}close:`, true);
        await ownedStore.close();
        expect(shutdownClient.status).toBe('end');
      } finally {
        shutdownClient.disconnect();
      }

      phase = 'automatic reconnect';
      const reconnected = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('reconnect timed out')), 10_000);
        client.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      client.disconnect(true);
      await reconnected;
      expect(await client.ping()).toBe('PONG');

      phase = 'provider capability inspection';
      const serverInfo = await infoOrUnavailable(client, 'server');
      const memoryInfo = await infoOrUnavailable(client, 'memory');
      let maxMemoryPolicy = 'unavailable';
      let databaseLimit = 'unavailable';
      try {
        const policy = await client.call('CONFIG', 'GET', 'maxmemory-policy');
        if (Array.isArray(policy) && policy.length > 1) maxMemoryPolicy = String(policy[1]);
      } catch {
        // Redis Cloud may restrict CONFIG; confirm this value in the provider console.
      }
      try {
        const databases = await client.call('CONFIG', 'GET', 'databases');
        if (Array.isArray(databases) && databases.length > 1) databaseLimit = String(databases[1]);
      } catch {
        // Redis Cloud may restrict CONFIG; confirm this value in the provider console.
      }
      console.info(
        '[redis-compat] provider checks:',
        JSON.stringify({
          redisVersion: infoField(serverInfo, 'redis_version') ?? 'unavailable',
          clusterEnabled: clusterEnabled ?? 'unknown',
          usedMemoryBytes: infoField(memoryInfo, 'used_memory') ?? 'unavailable',
          maxMemoryBytes: infoField(memoryInfo, 'maxmemory') ?? 'unavailable',
          maxMemoryPolicy,
          logicalDatabases: databaseLimit,
          luaScripts: 'passed',
          keyExpiry: 'passed',
        }),
      );
    } catch (error) {
      throw new Error(`Redis compatibility probe failed during ${phase}: ${safeRedisError(error)}`);
    } finally {
      try {
        if (client.status === 'ready') {
          await expirePrefix(client, namespace);
          await deletePrefix(client, namespace);
        }
      } catch (error) {
        console.error('[redis-compat] scoped cleanup failed', safeRedisError(error));
        throw error;
      } finally {
        await disconnectRedis(client);
      }
    }
  },
  30_000,
);
