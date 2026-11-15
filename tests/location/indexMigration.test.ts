import type Redis from 'ioredis';
import { cellToParent } from 'h3-js';
import { findNearby } from '../../src/location/nearbySearch';
import { H3IndexMigration } from '../../src/location/h3IndexMigration';
import { loadLocationConfig } from '../../src/location/config';
import { BACKFILL_LUA, indexMigrationLockKey, indexStateKey, indexWriterKey } from '../../src/location/indexMigration';
import { storeOptionsFrom } from '../../src/location/runtime';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { deleteByPrefix, makeFix, offset, testConfig, tryRedis, uniquePrefix, sleep } from './helpers';
import { itInfra } from '../support/infra';

describe('versioned coarse H3 index migration', () => {
  let redis: Redis | null = null;
  const prefixes: string[] = [];

  it('keeps coarse writes and reads disabled by default and rejects invalid resolutions', () => {
    expect(loadLocationConfig({}).searchCoarseResolution).toBe(0);
    expect(loadLocationConfig({}).indexWriteCoarseResolution).toBe(0);
    expect(loadLocationConfig({ LOCATION_INDEX_WRITE_COARSE_RESOLUTION: '99' }).indexWriteCoarseResolution).toBe(0);
  });

  beforeAll(async () => {
    redis = await tryRedis();
  });

  afterAll(async () => {
    if (redis) {
      for (const prefix of prefixes) await deleteByPrefix(redis, prefix);
      redis.disconnect();
    }
  });

  itInfra(['redis'], 'backfills fine-only legacy records, resumes by cursor, verifies, then enables exact coarse search', async () => {
    if (!redis) throw new Error('Redis fixture is unavailable');
    const prefix = uniquePrefix('h3-migration');
    prefixes.push(prefix);
    const writerId = 'migration-writer';
    const config = testConfig({ indexWriteCoarseResolution: 6, indexWriterId: writerId });
    const store = new RedisLocationStore(redis, storeOptionsFrom(config, writerId), prefix, false);
    const migration = new H3IndexMigration(redis, { prefix, staleAfterMs: config.staleAfterMs });
    const now = Date.now();
    const [farLat, farLng] = offset(31.95, 35.91, 45_000, 0);

    try {
      await store.setOnline(makeFix('legacy-fine-only', farLat, farLng, now));
      expect(await migration.initialize()).toMatchObject({ phase: 'FINE_ONLY' });
      await migration.start(6, [writerId]);
      await store.heartbeatIndexWriter(10_000);
      await store.setOnline(makeFix('dual-write', 31.95, 35.91, now));

      let state = await migration.backfill(1);
      while (!state.backfillDone) state = await migration.backfill(1);
      expect(state.phase).toBe('BACKFILLING');
      expect(state.scanned).toBeGreaterThanOrEqual(2);
      expect(await migration.verify()).toMatchObject({ phase: 'READY' });

      const parent = cellToParent(makeFix('x', farLat, farLng, now).cell, 6);
      const generation = (await migration.status()).generation!;
      await redis.del(indexWriterKey(prefix, writerId));
      const unsafe = await store.readCells([parent], 0, false, 'coarse', generation);
      expect(unsafe.safe).toBe(false);
      await store.heartbeatIndexWriter(10_000);
      const result = await findNearby(store, {
        lat: 31.95,
        lng: 35.91,
        radiusM: 50_000,
        limit: 10,
        availableOnly: false,
      }, {
        h3Resolution: config.h3Resolution,
        staleAfterMs: config.staleAfterMs,
        now,
        coarseResolution: 6,
        fineCellBudget: 1,
        maxCells: 20_000,
      });

      expect(result.complete).toBe(true);
      expect(result.captains.map((entry) => entry.captainId)).toEqual(['dual-write', 'legacy-fine-only']);
      expect(result.stats.coarseCells).toBeGreaterThan(0);
      expect(await redis.sismember(`${prefix}p:${generation}:${parent}`, 'legacy-fine-only')).toBe(1);

      await migration.rollback('test_rollback');
      expect(await store.getCoarseIndexGeneration(6)).toBeNull();
    } finally {
      await migration.close().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  });

  itInfra(['redis'], 'fences concurrent migration workers and recovers after an expired lease', async () => {
    if (!redis) throw new Error('Redis fixture is unavailable');
    const prefix = uniquePrefix('h3-lease');
    prefixes.push(prefix);
    const writerId = 'lease-writer';
    const config = testConfig({ indexWriteCoarseResolution: 6, indexWriterId: writerId });
    const store = new RedisLocationStore(redis, storeOptionsFrom(config, writerId), prefix, false);
    const migration = new H3IndexMigration(redis, { prefix, staleAfterMs: config.staleAfterMs });

    try {
      await store.setOnline(makeFix('legacy', 31.95, 35.91, Date.now()));
      await migration.initialize();
      await migration.start(6, [writerId]);
      await store.heartbeatIndexWriter(10_000);

      const leaseKey = indexMigrationLockKey(prefix);
      await redis.set(leaseKey, 'expired-owner', 'PX', 50);
      await expect(migration.backfill(10)).rejects.toThrow('Another migration worker holds the backfill lease');
      await sleep(75);

      const state = await migration.status();
      const hashKey = `${prefix}d:legacy`;
      const [version, cell, rts] = await redis.hmget(hashKey, 'ver', 'cell', 'rts');
      const parent = cellToParent(cell!, 6);
      await redis.set(leaseKey, 'recovery-owner', 'PX', 10_000, 'NX');
      const staleResult = await redis.eval(
        BACKFILL_LUA,
        5,
        hashKey,
        `${prefix}c:${cell}`,
        `${prefix}seen`,
        indexStateKey(prefix),
        leaseKey,
        'legacy',
        version!,
        cell!,
        rts!,
        parent,
        state.generation!,
        `${prefix}p:`,
        'expired-owner',
        String(Date.now() - config.staleAfterMs),
        '6',
      );
      expect(staleResult).toBe('LOST');
      expect(await redis.hget(hashKey, 'pcell')).toBeNull();
      await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", 1, leaseKey, 'recovery-owner');

      const [first, second] = await Promise.allSettled([migration.backfill(10), migration.backfill(10)]);
      expect([first, second].filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect([first, second].filter((result) => result.status === 'rejected')).toHaveLength(1);
      expect((await migration.status()).phase).toBe('BACKFILLING');
    } finally {
      await migration.close().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  });

  itInfra(['redis'], 'degrades a generation when verification detects missing coarse membership', async () => {
    if (!redis) throw new Error('Redis fixture is unavailable');
    const prefix = uniquePrefix('h3-verify-failure');
    prefixes.push(prefix);
    const writerId = 'verify-writer';
    const config = testConfig({ indexWriteCoarseResolution: 6, indexWriterId: writerId });
    const store = new RedisLocationStore(redis, storeOptionsFrom(config, writerId), prefix, false);
    const migration = new H3IndexMigration(redis, { prefix, staleAfterMs: config.staleAfterMs });
    try {
      const fix = makeFix('captain', 31.95, 35.91, Date.now());
      await store.setOnline(fix);
      await migration.initialize();
      await migration.start(6, [writerId]);
      await store.heartbeatIndexWriter(10_000);
      let state = await migration.backfill(10);
      while (!state.backfillDone) state = await migration.backfill(10);
      const generation = state.generation!;
      const parent = cellToParent(fix.cell, 6);
      await redis.srem(`${prefix}p:${generation}:${parent}`, 'captain');

      await expect(migration.verify()).rejects.toThrow('Missing coarse membership');
      expect(await migration.status()).toMatchObject({ phase: 'DEGRADED' });
      expect(await store.getCoarseIndexGeneration(6)).toBeNull();
    } finally {
      await migration.close().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  });

  it('refuses remote migration targets without explicit authorization', () => {
    expect(() => H3IndexMigration.connect('rediss://user:secret@redis.example.invalid:6379/0', {
      prefix: 'test:',
      staleAfterMs: 30_000,
    })).toThrow('Remote H3 backfill requires explicit authorization');
  });
});
