import Redis, { type RedisOptions } from 'ioredis';
import { cellToParent } from 'h3-js';
import type {
  AvailabilityState,
  CaptainLocation,
  LocationFix,
  SweepResult,
  UpdateOutcome,
  UpdateResult,
} from '../types';
import type { CellCandidate, LocationStore, StoreOptions } from './LocationStore';
import {
  END_SESSION_LUA,
  READ_CELLS_LUA,
  SET_AVAIL_LUA,
  SET_OFFLINE_LUA,
  SET_ONLINE_LUA,
  SWEEP_LUA,
  UPDATE_LUA,
} from './redisScripts';
import { validateRedisUrl } from '../redisUrl';
import {
  getVerifiedGeneration,
  heartbeatWriter,
  indexStateKey,
  indexWriterKey,
  unregisterWriter,
} from '../indexMigration';

type ScriptFn = (...args: (string | number)[]) => Promise<any>;
type LocationRedis = Redis & {
  locUpdate: ScriptFn;
  locSetOnline: ScriptFn;
  locSetOffline: ScriptFn;
  locEndSession: ScriptFn;
  locSetAvail: ScriptFn;
  locReadCells: ScriptFn;
  locSweep: ScriptFn;
};

const isRedisEnded = (redis: Redis) => redis.status === 'end';

/**
 * ioredis options for the location hot path: fail fast instead of queueing.
 * With enableOfflineQueue=false, commands issued while Redis is unreachable
 * reject immediately, so nothing piles up in memory; the service falls back
 * to its degraded mode and ioredis keeps reconnecting in the background.
 */
export const locationRedisOptions = (commandTimeoutMs: number): RedisOptions => ({
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  commandTimeout: commandTimeoutMs,
  connectTimeout: 2_000,
  retryStrategy: (times) => Math.min(times * 200, 2_000),
  enableAutoPipelining: true,
});

export const createLocationRedis = (url: string, commandTimeoutMs: number, env: NodeJS.ProcessEnv = process.env): Redis =>
  new Redis(validateRedisUrl(url, env), locationRedisOptions(commandTimeoutMs));

/** Default max cells passed to one READ_CELLS call (keeps each script short). */
const CELLS_PER_CALL = 500;

export class RedisLocationStore implements LocationStore {
  readonly kind = 'redis' as const;
  private readonly r: LocationRedis;
  private readonly seenKey: string;
  private readonly cellPrefix: string;
  /** Coarse parent-cell index sets. */
  private readonly coarsePrefix: string;
  private readonly coarseRes: number;
  private readonly driverPrefix: string;
  private readonly sessionPrefix: string;
  private readonly writerId: string;
  private verifiedRunId: string | null = null;
  private verifiedGeneration: string | null = null;

  constructor(
    redis: Redis,
    private readonly opts: StoreOptions,
    private readonly keyPrefix = 'loc:',
    private readonly ownsClient = true,
  ) {
    const r = redis as LocationRedis;
    const define = (name: string, keys: number, lua: string) => {
      if (!(r as any)[name]) r.defineCommand(name, { numberOfKeys: keys, lua });
    };
    define('locUpdate', 5, UPDATE_LUA);
    define('locSetOnline', 5, SET_ONLINE_LUA);
    define('locSetOffline', 3, SET_OFFLINE_LUA);
    define('locEndSession', 2, END_SESSION_LUA);
    define('locSetAvail', 1, SET_AVAIL_LUA);
    define('locReadCells', 0, READ_CELLS_LUA);
    define('locSweep', 1, SWEEP_LUA);
    this.r = r;
    this.seenKey = `${keyPrefix}seen`;
    this.cellPrefix = `${keyPrefix}c:`;
    this.coarsePrefix = `${keyPrefix}p:`;
    this.coarseRes = opts.coarseResolution ?? 0;
    this.driverPrefix = `${keyPrefix}d:`;
    this.sessionPrefix = `${keyPrefix}s:`;
    this.writerId = opts.indexWriterId ?? '';
  }

  get client(): Redis {
    return this.r;
  }

  private dk = (id: string) => this.driverPrefix + id;
  /** Coarse parent of a fine cell ('' when the coarse index is disabled). */
  private pcell = (cell: string) => (this.coarseRes > 0 ? cellToParent(cell, this.coarseRes) : '');
  private sk = (id: string) => this.sessionPrefix + id;

  private fixArgs(fix: LocationFix): (string | number)[] {
    return [
      this.cellPrefix,
      fix.captainId,
      String(fix.lat),
      String(fix.lng),
      fix.cell,
      String(fix.ts),
      fix.seq === null ? '' : String(fix.seq),
      String(fix.serverReceivedAt),
      fix.sessionId,
    ];
  }

  async setOnline(fix: LocationFix): Promise<void> {
    await this.r.locSetOnline(
      this.dk(fix.captainId),
      this.seenKey,
      this.sk(fix.captainId),
      indexStateKey(this.keyPrefix),
      indexWriterKey(this.keyPrefix, this.writerId),
      ...this.fixArgs(fix),
      this.opts.sessionTtlMs,
      this.coarsePrefix,
      this.pcell(fix.cell),
      this.coarseRes,
    );
  }

  async setOffline(captainId: string): Promise<void> {
    await this.r.locSetOffline(
      this.dk(captainId),
      this.seenKey,
      this.sk(captainId),
      this.cellPrefix,
      captainId,
      this.opts.offlineRetentionMs,
      this.coarsePrefix,
    );
  }

  async update(fix: LocationFix): Promise<UpdateResult> {
    const res: string[] = await this.r.locUpdate(
      this.dk(fix.captainId),
      this.seenKey,
      this.sk(fix.captainId),
      indexStateKey(this.keyPrefix),
      indexWriterKey(this.keyPrefix, this.writerId),
      ...this.fixArgs(fix),
      this.opts.maxSpeedMps,
      this.opts.gpsJitterM,
      this.opts.maxConsecutiveRejects,
      this.opts.sessionTtlMs,
      this.coarsePrefix,
      this.pcell(fix.cell),
      this.coarseRes,
    );
    const outcome = res[0] as UpdateOutcome;
    if (outcome !== 'OK') return { outcome };
    return { outcome, previousCell: res[1] || null, version: Number(res[2]) };
  }

  async endSession(captainId: string, sessionId: string, now: number): Promise<number> {
    const live = await this.r.locEndSession(
      this.dk(captainId),
      this.sk(captainId),
      this.cellPrefix,
      captainId,
      sessionId,
      now,
      this.opts.sessionTtlMs,
      this.coarsePrefix,
    );
    return Number(live);
  }

  async setAvailability(captainId: string, state: AvailabilityState): Promise<boolean> {
    return Number(await this.r.locSetAvail(this.dk(captainId), state)) === 1;
  }

  async get(captainId: string): Promise<CaptainLocation | null> {
    const h = await this.r.hgetall(this.dk(captainId));
    if (!h || !h.lat || !h.cell) return null;
    const rts = Number(h.rts);
    return {
      captainId,
      lat: Number(h.lat),
      lng: Number(h.lng),
      cell: h.cell,
      lastUpdateAt: h.ts ? Number(h.ts) : rts,
      serverReceivedAt: rts,
      seq: h.seq ? Number(h.seq) : null,
      sessionId: h.sid || '',
      version: Number(h.ver || 0),
      duty: h.duty === 'online' ? 'online' : 'offline',
      availability: (h.avail as AvailabilityState) || 'available',
      indexed: h.idx === '1',
    };
  }

  async readCells(
    cells: string[],
    minReceivedAt: number,
    availableOnly: boolean,
    level: 'fine' | 'coarse' = 'fine',
    generation = '',
    resolution = this.coarseRes,
  ) {
    if (level === 'coarse' && !generation) return { scanned: 0, candidates: [], calls: 0 };
    const per = this.opts.cellsPerCall ?? CELLS_PER_CALL;
    const chunks: string[][] = [];
    for (let i = 0; i < cells.length; i += per) chunks.push(cells.slice(i, i + per));
    // All chunks of a step are sent at once (auto-pipelined): one network
    // round trip for the step instead of one per chunk.
    const results: [number, string[], number][] = await Promise.all(
      chunks.map((chunk) =>
        this.r.locReadCells(
          level === 'coarse' ? `${this.coarsePrefix}${generation}:` : this.cellPrefix,
          this.driverPrefix,
          minReceivedAt,
          availableOnly ? '1' : '0',
          level === 'coarse' ? 'pcell' : 'cell',
          generation,
          indexStateKey(this.keyPrefix),
          `${this.keyPrefix}index:writer:`,
          1,
          level === 'coarse' ? resolution : 0,
          ...chunk,
        ),
      ),
    );
    let scanned = 0;
    const safe = level !== 'coarse' || results.every(([, , ready]) => Number(ready) === 1);
    if (!safe) return { scanned: 0, candidates: [], calls: chunks.length, safe: false };
    const candidates: CellCandidate[] = [];
    for (const [n, flat] of results) {
      scanned += Number(n);
      for (let j = 0; j < flat.length; j += 5) {
        candidates.push({
          captainId: flat[j],
          lat: Number(flat[j + 1]),
          lng: Number(flat[j + 2]),
          availability: flat[j + 3] as AvailabilityState,
          lastUpdateAt: Number(flat[j + 4]),
        });
      }
    }
    return { scanned, candidates, calls: chunks.length, safe: true };
  }

  async sweep(now: number, batch = 5_000): Promise<SweepResult> {
    const [unindexed, offlined]: [string[], string[]] = await this.r.locSweep(
      this.seenKey,
      this.cellPrefix,
      this.driverPrefix,
      this.sessionPrefix,
      now - this.opts.staleAfterMs,
      now - this.opts.offlineAfterMs,
      batch,
      this.opts.offlineRetentionMs,
      this.coarsePrefix,
    );
    return { unindexed, offlined };
  }

  async ping(): Promise<void> {
    await this.r.ping();
  }

  async getCoarseIndexGeneration(resolution: number): Promise<string | null> {
    const runId = (await this.r.info('server')).match(/^run_id:([^\r\n]+)/m)?.[1] ?? null;
    if (!runId) return null;
    const generation = await getVerifiedGeneration(this.r, this.keyPrefix, resolution, runId);
    this.verifiedRunId = generation ? runId : null;
    this.verifiedGeneration = generation;
    return generation;
  }

  async checkCoarseIndexRunIdentity(generation: string, resolution: number): Promise<boolean> {
    if (this.verifiedRunId === null || this.verifiedGeneration !== generation) return false;
    const runId = (await this.r.info('server')).match(/^run_id:([^\r\n]+)/m)?.[1] ?? null;
    if (runId === this.verifiedRunId) return true;
    await getVerifiedGeneration(this.r, this.keyPrefix, resolution, runId ?? '');
    this.verifiedRunId = null;
    this.verifiedGeneration = null;
    return false;
  }

  async heartbeatIndexWriter(leaseMs: number): Promise<void> {
    if (!this.writerId) return;
    await heartbeatWriter(this.r, this.keyPrefix, this.writerId, this.coarseRes, leaseMs);
  }

  async unregisterIndexWriter(): Promise<void> {
    if (!this.writerId || isRedisEnded(this.r)) return;
    await unregisterWriter(this.r, this.keyPrefix, this.writerId);
  }

  async close(): Promise<void> {
    if (!this.ownsClient || isRedisEnded(this.r)) return;
    try {
      await this.r.quit();
    } finally {
      if (!isRedisEnded(this.r)) {
        const ended = new Promise<void>((resolve) => this.r.once('end', resolve));
        this.r.disconnect();
        await ended;
      }
    }
  }
}
