import Redis from 'ioredis';
import { cellToParent, getResolution, isValidCell } from 'h3-js';
import {
  BACKFILL_LUA,
  H3IndexMigrationStatus,
  INDEX_PROTOCOL_VERSION,
  indexMigrationLockKey,
  indexStateKey,
  indexWriterKey,
  indexMetadataScripts,
  newIndexGeneration,
  parseRedisRunId,
} from './indexMigration';
import { validateRedisUrl } from './redisUrl';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const LOCK_TTL_MS = 15_000;
const LOCK_RENEW_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;
const LOCK_RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;
const INITIALIZE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'phase', 'FINE_ONLY', 'generation', '', 'resolution', '0')
return 1
`;

export interface H3IndexMigrationOptions {
  prefix: string;
  staleAfterMs: number;
  allowRemote?: boolean;
}

export class H3IndexMigration {
  private readonly stateKey: string;
  private readonly lockKey: string;
  private readonly coarsePrefix: string;
  private readonly finePrefix: string;
  private readonly driverPrefix: string;
  private readonly seenKey: string;

  constructor(
    private readonly redis: Redis,
    private readonly options: H3IndexMigrationOptions,
    private readonly ownsRedis = false,
  ) {
    this.stateKey = indexStateKey(options.prefix);
    this.lockKey = indexMigrationLockKey(options.prefix);
    this.coarsePrefix = `${options.prefix}p:`;
    this.finePrefix = `${options.prefix}c:`;
    this.driverPrefix = `${options.prefix}d:`;
    this.seenKey = `${options.prefix}seen`;
  }

  static connect(url: string, options: H3IndexMigrationOptions): H3IndexMigration {
    const validUrl = validateRedisUrl(url);
    const parsed = new URL(validUrl);
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && !options.allowRemote) {
      throw new Error('Remote H3 backfill requires explicit authorization');
    }
    return new H3IndexMigration(new Redis(validUrl, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 2_000,
      connectTimeout: 2_000,
      retryStrategy: (times) => Math.min(times * 200, 2_000),
    }), options, true);
  }

  async initialize(): Promise<H3IndexMigrationStatus> {
    await this.assertSafeDeployment();
    await this.redis.eval(INITIALIZE_LUA, 1, this.stateKey);
    return this.status();
  }

  async start(resolution: number, requiredWriters: string[]): Promise<H3IndexMigrationStatus> {
    if (!Number.isInteger(resolution) || resolution < 1 || resolution > 8) {
      throw new Error('Coarse resolution must be an integer from 1 through 8');
    }
    if (!requiredWriters.length || new Set(requiredWriters).size !== requiredWriters.length ||
      requiredWriters.some((id) => !/^[A-Za-z0-9._-]{1,128}$/.test(id))) {
      throw new Error('An explicit, unique list of compatible writer IDs is required');
    }
    const runId = await this.assertSafeDeployment();
    const generation = newIndexGeneration();
    const result = await this.redis.eval(
      indexMetadataScripts.start,
      1,
      this.stateKey,
      generation,
      String(resolution),
      JSON.stringify([...requiredWriters].sort()),
      runId,
      String(Date.now()),
    );
    if (!Array.isArray(result) || result[0] !== 'OK') throw new Error('An H3 migration is already active');
    return this.status();
  }

  async backfill(batchSize = 100): Promise<H3IndexMigrationStatus> {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1_000) {
      throw new Error('Backfill batch size must be from 1 through 1000');
    }
    const owner = newIndexGeneration();
    if (!(await this.redis.set(this.lockKey, owner, 'PX', LOCK_TTL_MS, 'NX'))) {
      throw new Error('Another migration worker holds the backfill lease');
    }
    let generation: string | undefined;
    try {
      const state = await this.status();
      generation = state.generation;
      if (state.phase !== 'DUAL_WRITE' && state.phase !== 'BACKFILLING') throw new Error('Migration is not ready to backfill');
      if (state.backfillDone) throw new Error('Backfill is already complete; run verification');
      await this.assertGeneration(state);
      await this.assertWriters(state);
      if (state.phase === 'DUAL_WRITE') {
        const moved = await this.redis.eval(indexMetadataScripts.phase, 2, this.stateKey, this.lockKey, owner,
          state.generation!, 'BACKFILLING', '');
        if (Number(moved) !== 1) throw new Error('Backfill lease or generation changed');
      }

      const cursor = state.cursor ?? '0';
      const [nextCursor, keys]: [string, string[]] = await this.redis.scan(cursor, 'MATCH', `${this.driverPrefix}*`, 'COUNT', batchSize);
      let indexed = 0;
      let skipped = 0;
      let retries = 0;
      for (const key of keys) {
        await this.renew(owner);
        const type = await this.redis.type(key);
        if (type !== 'hash') {
          skipped++;
          continue;
        }
        const d = await this.redis.hmget(key, 'ver', 'cell', 'rts');
        if (!d[0] || !d[1] || !isValidCell(d[1]) || getResolution(d[1]) !== 9) {
          skipped++;
          continue;
        }
        const pcell = cellToParent(d[1], state.resolution!);
        const result = await this.redis.eval(
          BACKFILL_LUA,
          5,
          key,
          `${this.finePrefix}${d[1]}`,
          this.seenKey,
          this.stateKey,
          this.lockKey,
          key.slice(this.driverPrefix.length),
          d[0],
          d[1],
          d[2] ?? '',
          pcell,
          state.generation!,
          this.coarsePrefix,
          owner,
          String(Date.now() - this.options.staleAfterMs),
          String(state.resolution),
        );
        if (result === 'OK') indexed++;
        else if (result === 'STALE' || result === 'INELIGIBLE') retries++;
        else if (result === 'MISSING_FINE') throw new Error(`Eligible driver record lacks fine-index membership: ${key.slice(this.driverPrefix.length)}`);
        else throw new Error(`Backfill stopped: ${String(result)}`);
      }
      await this.renew(owner);
      const done = nextCursor === '0';
      const progress = await this.redis.eval(
        indexMetadataScripts.progress,
        2,
        this.stateKey,
        this.lockKey,
        owner,
        state.generation!,
        nextCursor,
        String(keys.length),
        String(indexed),
        String(skipped),
        String(retries),
        done ? '1' : '0',
      );
      if (Number(progress) !== 1) throw new Error('Backfill progress was fenced by another worker');
      return this.status();
    } catch (error) {
      const current = await this.status().catch(() => null);
      if (generation && current?.generation === generation &&
        (current.phase === 'DUAL_WRITE' || current.phase === 'BACKFILLING')) {
        await this.redis.eval(indexMetadataScripts.phase, 2, this.stateKey, this.lockKey, owner,
          generation, 'DEGRADED', error instanceof Error ? error.message.slice(0, 200) : 'backfill_failed');
      }
      throw error;
    } finally {
      await this.redis.eval(LOCK_RELEASE_LUA, 1, this.lockKey, owner);
    }
  }

  async verify(): Promise<H3IndexMigrationStatus> {
    const owner = newIndexGeneration();
    if (!(await this.redis.set(this.lockKey, owner, 'PX', LOCK_TTL_MS, 'NX'))) {
      throw new Error('Another migration worker holds the verification lease');
    }
    try {
      const state = await this.status();
      if (state.phase !== 'BACKFILLING' || !state.backfillDone) throw new Error('Backfill must finish before verification');
      const runId = await this.assertGeneration(state);
      await this.assertWriters(state);
      const moved = await this.redis.eval(indexMetadataScripts.verifyPhase, 2, this.stateKey, this.lockKey, owner, state.generation!);
      if (Number(moved) !== 1) throw new Error('Verification lease or generation changed');

      let cursor = '0';
      do {
        await this.renew(owner);
        const page: [string, string[]] = await this.redis.scan(cursor, 'MATCH', `${this.driverPrefix}*`, 'COUNT', 250);
        cursor = page[0];
        for (const key of page[1]) await this.verifyDriver(key, state);
      } while (cursor !== '0');

      cursor = '0';
      do {
        await this.renew(owner);
        const page: [string, string[]] = await this.redis.scan(cursor, 'MATCH', `${this.finePrefix}*`, 'COUNT', 250);
        cursor = page[0];
        for (const setKey of page[1]) {
          if (await this.redis.type(setKey) !== 'set') continue;
          for (const id of await this.redis.smembers(setKey)) await this.verifyFineMember(setKey, id, state);
        }
      } while (cursor !== '0');

      cursor = '0';
      do {
        await this.renew(owner);
        const page: [string, string[]] = await this.redis.scan(cursor, 'MATCH', `${this.coarsePrefix}${state.generation}:*`, 'COUNT', 250);
        cursor = page[0];
        for (const setKey of page[1]) {
          if (await this.redis.type(setKey) !== 'set') continue;
          for (const id of await this.redis.smembers(setKey)) await this.verifyCoarseMember(setKey, id, state);
        }
      } while (cursor !== '0');

      await this.assertGeneration(state);
      await this.assertWriters(state);
      const committed = await this.redis.eval(
        indexMetadataScripts.commitReady,
        2,
        this.stateKey,
        this.lockKey,
        owner,
        state.generation!,
        runId,
        `${this.options.prefix}index:writer:`,
        String(state.resolution),
        String(Date.now()),
      );
      if (Number(committed) !== 1) throw new Error('Ready cutover was rejected by the shared generation gate');
      return this.status();
    } catch (error) {
      const state = await this.status().catch(() => null);
      if (state?.generation) {
        await this.redis.eval(indexMetadataScripts.phase, 2, this.stateKey, this.lockKey, owner,
          state.generation, 'DEGRADED', error instanceof Error ? error.message.slice(0, 200) : 'verification_failed');
      }
      throw error;
    } finally {
      await this.redis.eval(LOCK_RELEASE_LUA, 1, this.lockKey, owner);
    }
  }

  async rollback(reason = 'operator_rollback'): Promise<H3IndexMigrationStatus> {
    const state = await this.status();
    if (!state.generation) return state;
    await this.redis.hset(this.stateKey, 'phase', 'DEGRADED', 'reason', reason.slice(0, 200));
    await this.redis.hdel(this.stateKey, 'readyGeneration');
    return this.status();
  }

  async status(): Promise<H3IndexMigrationStatus> {
    const h = await this.redis.hgetall(this.stateKey);
    if (!h.phase) return { phase: 'UNINITIALIZED' };
    return {
      phase: h.phase as H3IndexMigrationStatus['phase'],
      generation: h.generation || undefined,
      resolution: Number(h.resolution) || undefined,
      requiredWriters: h.requiredWriters ? JSON.parse(h.requiredWriters) as string[] : undefined,
      cursor: h.cursor,
      scanned: Number(h.scanned) || 0,
      indexed: Number(h.indexed) || 0,
      skipped: Number(h.skipped) || 0,
      retries: Number(h.retries) || 0,
      reason: h.reason || undefined,
      serverRunId: h.serverRunId || undefined,
      backfillDone: h.backfillDone === '1',
    };
  }

  async close(): Promise<void> {
    if (!this.ownsRedis || this.redis.status === 'end') return;
    await this.redis.quit();
  }

  private async assertSafeDeployment(): Promise<string> {
    const [server, cluster, memory] = await Promise.all([
      this.redis.info('server'),
      this.redis.info('cluster'),
      this.redis.info('memory'),
    ]);
    const runId = parseRedisRunId(server);
    if (!runId) throw new Error('Redis server identity is unavailable');
    if (/^cluster_enabled:1$/m.test(cluster)) throw new Error('H3 migration requires a single-primary, non-Cluster Redis deployment');
    if (!/^maxmemory_policy:noeviction$/m.test(memory)) throw new Error('H3 migration requires Redis maxmemory-policy=noeviction');
    return runId;
  }

  private async assertGeneration(state: H3IndexMigrationStatus): Promise<string> {
    const runId = await this.assertSafeDeployment();
    if (!state.generation || state.serverRunId !== runId) {
      await this.rollback('redis_restart_or_generation_mismatch');
      throw new Error('Redis identity or migration generation changed; coarse search has been disabled');
    }
    return runId;
  }

  private async assertWriters(state: H3IndexMigrationStatus): Promise<void> {
    if (!state.generation || !state.requiredWriters?.length) throw new Error('Required writer registry is missing');
    for (const id of state.requiredWriters) {
      const raw = await this.redis.get(indexWriterKey(this.options.prefix, id));
      if (!raw) throw new Error(`Required compatible writer lease is missing: ${id}`);
      let writer: { generation?: string; resolution?: number; protocol?: number };
      try {
        writer = JSON.parse(raw) as typeof writer;
      } catch {
        throw new Error(`Required writer lease is malformed: ${id}`);
      }
      if (writer.generation !== state.generation || writer.resolution !== state.resolution ||
        writer.protocol !== INDEX_PROTOCOL_VERSION) throw new Error(`Required writer is incompatible: ${id}`);
    }
  }

  private async verifyDriver(key: string, state: H3IndexMigrationStatus): Promise<void> {
    const d = await this.redis.hmget(key, 'duty', 'idx', 'rts', 'cell', 'pcell', 'igen');
    const eligible = d[0] === 'online' && d[1] === '1' && Number(d[2]) >= Date.now() - this.options.staleAfterMs;
    if (!eligible) return;
    if (!d[3] || !isValidCell(d[3]) || getResolution(d[3]) !== 9) throw new Error(`Invalid fine H3 cell in ${key.slice(this.driverPrefix.length)}`);
    const expected = cellToParent(d[3], state.resolution!);
    if (d[4] !== expected || d[5] !== state.generation) throw new Error(`Coarse membership metadata mismatch: ${key.slice(this.driverPrefix.length)}`);
    if (Number(await this.redis.sismember(`${this.coarsePrefix}${state.generation}:${expected}`, key.slice(this.driverPrefix.length))) !== 1) {
      throw new Error(`Missing coarse membership: ${key.slice(this.driverPrefix.length)}`);
    }
    if (Number(await this.redis.sismember(`${this.finePrefix}${d[3]}`, key.slice(this.driverPrefix.length))) !== 1) {
      throw new Error(`Missing fine membership: ${key.slice(this.driverPrefix.length)}`);
    }
  }

  private async verifyFineMember(setKey: string, id: string, state: H3IndexMigrationStatus): Promise<void> {
    const d = await this.redis.hmget(`${this.driverPrefix}${id}`, 'duty', 'idx', 'cell');
    if (d[0] !== 'online' || d[1] !== '1' || setKey !== `${this.finePrefix}${d[2]}`) {
      throw new Error(`Fine-index member is stale or points to a different cell: ${id}`);
    }
    if (!d[2] || !isValidCell(d[2])) throw new Error(`Fine-index member has an invalid cell: ${id}`);
    void state;
  }

  private async verifyCoarseMember(setKey: string, id: string, state: H3IndexMigrationStatus): Promise<void> {
    const d = await this.redis.hmget(`${this.driverPrefix}${id}`, 'duty', 'idx', 'pcell', 'igen');
    if (d[0] !== 'online' || d[1] !== '1' ||
      d[3] !== state.generation || setKey !== `${this.coarsePrefix}${state.generation}:${d[2]}`) {
      throw new Error(`Coarse-index member is stale or points to a different generation: ${id}`);
    }
  }

  private async renew(owner: string): Promise<void> {
    const renewed = await this.redis.eval(LOCK_RENEW_LUA, 1, this.lockKey, owner, String(LOCK_TTL_MS));
    if (Number(renewed) !== 1) throw new Error('Migration lease expired or was fenced by another worker');
  }
}
