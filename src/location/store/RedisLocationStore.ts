import Redis, { type RedisOptions } from 'ioredis';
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

export const createLocationRedis = (url: string, commandTimeoutMs: number): Redis =>
  new Redis(url, locationRedisOptions(commandTimeoutMs));

/** Max cells passed to one READ_CELLS call (keeps each script short). */
const CELLS_PER_CALL = 500;

export class RedisLocationStore implements LocationStore {
  readonly kind = 'redis' as const;
  private readonly r: LocationRedis;
  private readonly seenKey: string;
  private readonly cellPrefix: string;
  private readonly driverPrefix: string;
  private readonly sessionPrefix: string;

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
    define('locUpdate', 3, UPDATE_LUA);
    define('locSetOnline', 3, SET_ONLINE_LUA);
    define('locSetOffline', 3, SET_OFFLINE_LUA);
    define('locEndSession', 2, END_SESSION_LUA);
    define('locSetAvail', 1, SET_AVAIL_LUA);
    define('locReadCells', 0, READ_CELLS_LUA);
    define('locSweep', 1, SWEEP_LUA);
    this.r = r;
    this.seenKey = `${keyPrefix}seen`;
    this.cellPrefix = `${keyPrefix}c:`;
    this.driverPrefix = `${keyPrefix}d:`;
    this.sessionPrefix = `${keyPrefix}s:`;
  }

  get client(): Redis {
    return this.r;
  }

  private dk = (id: string) => this.driverPrefix + id;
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
      ...this.fixArgs(fix),
      this.opts.sessionTtlMs,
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
    );
  }

  async update(fix: LocationFix): Promise<UpdateResult> {
    const res: string[] = await this.r.locUpdate(
      this.dk(fix.captainId),
      this.seenKey,
      this.sk(fix.captainId),
      ...this.fixArgs(fix),
      this.opts.maxSpeedMps,
      this.opts.gpsJitterM,
      this.opts.maxConsecutiveRejects,
      this.opts.sessionTtlMs,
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

  async readCells(cells: string[], minReceivedAt: number, availableOnly: boolean) {
    let scanned = 0;
    const candidates: CellCandidate[] = [];
    for (let i = 0; i < cells.length; i += CELLS_PER_CALL) {
      const chunk = cells.slice(i, i + CELLS_PER_CALL);
      const [n, flat]: [number, string[]] = await this.r.locReadCells(
        this.cellPrefix,
        this.driverPrefix,
        minReceivedAt,
        availableOnly ? '1' : '0',
        ...chunk,
      );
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
    return { scanned, candidates };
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
    );
    return { unindexed, offlined };
  }

  async ping(): Promise<void> {
    await this.r.ping();
  }

  async close(): Promise<void> {
    if (this.ownsClient) this.r.disconnect();
  }
}
