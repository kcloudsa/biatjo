import { cellToParent } from 'h3-js';
import { decideUpdate } from '../ordering';
import type {
  AvailabilityState,
  CaptainLocation,
  LocationFix,
  SweepResult,
  UpdateResult,
} from '../types';
import type { CellCandidate, LocationStore, StoreOptions } from './LocationStore';

interface Rec {
  captainId: string;
  duty: 'online' | 'offline';
  availability: AvailabilityState;
  lat?: number;
  lng?: number;
  cell?: string;
  /** Coarse parent cell (when the coarse index is enabled). */
  pcell?: string;
  ts?: number;
  seq: number | null;
  sessionId?: string;
  rts: number;
  rejects: number;
  version: number;
  indexed: boolean;
  /** Offline records are deleted after this time. */
  expiresAt?: number;
}

/**
 * Process-local store with the same semantics as RedisLocationStore.
 * Used when REDIS_URL is not configured (single instance only) and in tests.
 * Memory is bounded by the number of captains: offline records expire after
 * offlineRetentionMs, sessions are pruned by TTL, empty cell sets are deleted.
 */
export class MemoryLocationStore implements LocationStore {
  readonly kind = 'memory' as const;
  private readonly recs = new Map<string, Rec>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly coarse = new Map<string, Set<string>>();
  private readonly sessions = new Map<string, Map<string, number>>();

  constructor(private readonly opts: StoreOptions) {}

  /** Sizes of the internal structures (used by memory-growth tests). */
  stats() {
    return { records: this.recs.size, cells: this.cells.size, coarseCells: this.coarse.size, sessions: this.sessions.size };
  }

  private addToCell(cell: string, id: string, index = this.cells) {
    let set = index.get(cell);
    if (!set) index.set(cell, (set = new Set()));
    set.add(id);
  }

  private removeFromCell(cell: string | undefined, id: string, index = this.cells) {
    if (!cell) return;
    const set = index.get(cell);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) index.delete(cell);
  }

  /** Removes a captain from both indexes. */
  private unindex(rec: Rec) {
    this.removeFromCell(rec.cell, rec.captainId);
    this.removeFromCell(rec.pcell, rec.captainId, this.coarse);
  }

  private touchSession(id: string, sid: string, at: number) {
    let s = this.sessions.get(id);
    if (!s) this.sessions.set(id, (s = new Map()));
    s.set(sid, at);
  }

  private apply(rec: Rec, fix: LocationFix) {
    if (rec.cell && rec.cell !== fix.cell) this.removeFromCell(rec.cell, rec.captainId);
    const coarseRes = this.opts.coarseResolution ?? 0;
    const pcell = coarseRes > 0 ? cellToParent(fix.cell, coarseRes) : undefined;
    if (rec.pcell && rec.pcell !== pcell) this.removeFromCell(rec.pcell, rec.captainId, this.coarse);
    rec.pcell = pcell;
    if (pcell) this.addToCell(pcell, rec.captainId, this.coarse);
    rec.lat = fix.lat;
    rec.lng = fix.lng;
    rec.cell = fix.cell;
    rec.ts = fix.ts;
    rec.seq = fix.seq;
    rec.sessionId = fix.sessionId;
    rec.rts = fix.serverReceivedAt;
    rec.rejects = 0;
    rec.version += 1;
    rec.indexed = true;
    this.addToCell(fix.cell, rec.captainId);
    this.touchSession(rec.captainId, fix.sessionId, fix.serverReceivedAt);
  }

  async setOnline(fix: LocationFix): Promise<void> {
    let rec = this.recs.get(fix.captainId);
    if (!rec) {
      rec = {
        captainId: fix.captainId,
        duty: 'online',
        availability: 'available',
        seq: null,
        rts: fix.serverReceivedAt,
        rejects: 0,
        version: 0,
        indexed: false,
      };
      this.recs.set(fix.captainId, rec);
    }
    rec.duty = 'online';
    rec.expiresAt = undefined;
    this.apply(rec, fix);
  }

  async setOffline(captainId: string): Promise<void> {
    const rec = this.recs.get(captainId);
    this.sessions.delete(captainId);
    if (!rec) {
      this.recs.set(captainId, {
        captainId,
        duty: 'offline',
        availability: 'available',
        seq: null,
        rts: 0,
        rejects: 0,
        version: 0,
        indexed: false,
        expiresAt: Date.now() + this.opts.offlineRetentionMs,
      });
      return;
    }
    this.unindex(rec);
    rec.duty = 'offline';
    rec.indexed = false;
    rec.expiresAt = Date.now() + this.opts.offlineRetentionMs;
  }

  async update(fix: LocationFix): Promise<UpdateResult> {
    const rec = this.recs.get(fix.captainId);
    const decision = decideUpdate(
      rec && {
        duty: rec.duty,
        lat: rec.lat,
        lng: rec.lng,
        ts: rec.ts,
        seq: rec.seq,
        sessionId: rec.sessionId,
        rejects: rec.rejects,
      },
      fix,
      this.opts,
    );
    if (decision.outcome !== 'OK') {
      if (rec && decision.outcome === 'IMPLAUSIBLE') rec.rejects = decision.rejects;
      return { outcome: decision.outcome };
    }
    const previousCell = rec!.cell ?? null;
    this.apply(rec!, fix);
    return { outcome: 'OK', previousCell, version: rec!.version };
  }

  async endSession(captainId: string, sessionId: string, now: number): Promise<number> {
    const s = this.sessions.get(captainId);
    if (s) {
      s.delete(sessionId);
      for (const [sid, at] of s) if (at < now - this.opts.sessionTtlMs) s.delete(sid);
      if (s.size === 0) this.sessions.delete(captainId);
    }
    const live = this.sessions.get(captainId)?.size ?? 0;
    if (live === 0) {
      const rec = this.recs.get(captainId);
      if (rec && rec.indexed) {
        this.unindex(rec);
        rec.indexed = false;
      }
    }
    return live;
  }

  async setAvailability(captainId: string, state: AvailabilityState): Promise<boolean> {
    const rec = this.recs.get(captainId);
    if (!rec) return false;
    rec.availability = state;
    return true;
  }

  async get(captainId: string): Promise<CaptainLocation | null> {
    const r = this.recs.get(captainId);
    if (!r || r.lat === undefined || r.lng === undefined || !r.cell) return null;
    return {
      captainId: r.captainId,
      lat: r.lat,
      lng: r.lng,
      cell: r.cell,
      lastUpdateAt: r.ts ?? r.rts,
      serverReceivedAt: r.rts,
      seq: r.seq,
      sessionId: r.sessionId ?? '',
      version: r.version,
      duty: r.duty,
      availability: r.availability,
      indexed: r.indexed,
    };
  }

  async readCells(
    cells: string[],
    minReceivedAt: number,
    availableOnly: boolean,
    level: 'fine' | 'coarse' = 'fine',
    _generation = '',
    _resolution = this.opts.coarseResolution ?? 0,
  ) {
    let scanned = 0;
    const candidates: CellCandidate[] = [];
    const index = level === 'coarse' ? this.coarse : this.cells;
    for (const cell of cells) {
      const set = index.get(cell);
      if (!set) continue;
      for (const id of set) {
        scanned++;
        const r = this.recs.get(id);
        if (!r || r.duty !== 'online' || (level === 'coarse' ? r.pcell : r.cell) !== cell || !r.indexed) {
          set.delete(id); // dangling membership: self-heal
          continue;
        }

        if (r.rts < minReceivedAt) continue;
        if (availableOnly && r.availability !== 'available') continue;
        candidates.push({
          captainId: id,
          lat: r.lat!,
          lng: r.lng!,
          availability: r.availability,
          lastUpdateAt: r.ts ?? r.rts,
        });
      }
      if (set.size === 0) index.delete(cell);
    }
    return { scanned, candidates, calls: 1, safe: true };
  }

  async getCoarseIndexGeneration(resolution: number): Promise<string | null> {
    return this.opts.coarseResolution === resolution ? 'memory' : null;
  }

  async sweep(now: number): Promise<SweepResult> {
    const staleBefore = now - this.opts.staleAfterMs;
    const offlineBefore = now - this.opts.offlineAfterMs;
    const result: SweepResult = { unindexed: [], offlined: [] };
    for (const [id, r] of this.recs) {
      if (r.duty === 'offline') {
        if (r.expiresAt !== undefined && r.expiresAt <= now) this.recs.delete(id);
        continue;
      }
      if (r.rts <= offlineBefore) {
        this.unindex(r);
        r.duty = 'offline';
        r.indexed = false;
        r.expiresAt = now + this.opts.offlineRetentionMs;
        this.sessions.delete(id);
        result.offlined.push(id);
      } else if (r.rts <= staleBefore && r.indexed) {
        this.unindex(r);
        r.indexed = false;
        result.unindexed.push(id);
      }
    }
    for (const [id, s] of this.sessions) {
      for (const [sid, at] of s) if (at < now - this.opts.sessionTtlMs) s.delete(sid);
      if (s.size === 0) this.sessions.delete(id);
    }
    return result;
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {
    this.recs.clear();
    this.cells.clear();
    this.coarse.clear();
    this.sessions.clear();
  }
}
