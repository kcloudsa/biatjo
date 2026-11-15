import { haversineM, planAdaptiveSearch } from './geo';
import type { LocationStore } from './store/LocationStore';
import type { NearbyCaptain, NearbyQuery, NearbyResult } from './types';

export interface SearchOptions {
  h3Resolution: number;
  staleAfterMs: number;
  now: number;
  /** Coarse parent-cell index resolution (0 = fine rings only). */
  coarseResolution?: number;
  fineCellBudget?: number;
  /** Hard cap on cells read; reaching it returns complete=false. */
  maxCells?: number;
  /** Latency budget (ms), checked between steps; exceeding it returns complete=false. */
  timeoutMs?: number;
}

const msSince = (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6;

/**
 * Nearby-captain search over the H3 index.
 *
 * Completeness: each step reads every cell that can intersect the circle of
 * the current radius (fine res-9 rings, or the coarse parent index once the
 * fine cover would exceed fineCellBudget cells), then filters candidates by
 * exact great-circle distance. The nearest H3 cell is never assumed to
 * contain the nearest captain. The search stops early only when `limit`
 * captains lie within the radius already covered, which guarantees they are
 * the nearest `limit` overall; otherwise it widens up to radiusM.
 *
 * Budgets: a search that would exceed maxCells or timeoutMs stops and
 * reports complete=false. Its captains are still exact for searchedRadiusM,
 * but an empty result then does not mean "nobody within radiusM".
 *
 * Distances are straight-line metres, not road distance or ETA.
 */
export const findNearby = async (store: LocationStore, query: NearbyQuery, opts: SearchOptions): Promise<NearbyResult> => {
  const t0 = process.hrtime.bigint();
  const limit = query.limit ?? 20;
  const availableOnly = query.availableOnly ?? true;
  const initial = query.initialRadiusM ?? query.radiusM;
  const minReceivedAt = opts.now - opts.staleAfterMs;
  const exclude = query.exclude;

  const seen = new Map<string, NearbyCaptain>();
  const stats = { fineCells: 0, coarseCells: 0, storeCalls: 0, h3Ms: 0, storeMs: 0 };
  let candidatesScanned = 0;
  let searchedRadiusM = 0;
  let complete = true;
  let truncatedReason: NearbyResult['truncatedReason'];

  const generation =
    opts.coarseResolution && store.getCoarseIndexGeneration
      ? await store.getCoarseIndexGeneration(opts.coarseResolution)
      : null;
  const coarseResolution = generation ? opts.coarseResolution ?? 0 : 0;
  const plan = planAdaptiveSearch(
    query.lat,
    query.lng,
    opts.h3Resolution,
    coarseResolution,
    initial,
    query.radiusM,
    opts.fineCellBudget ?? Infinity,
    opts.maxCells ?? Infinity,
  );
  for (;;) {
    const th = process.hrtime.bigint();
    const next = plan.next();
    stats.h3Ms += msSince(th);
    if (next.done) break;
    const step = next.value;
    if (step.overBudget) {
      complete = false;
      truncatedReason = 'cell_budget';
      break;
    }
    if (opts.timeoutMs !== undefined && searchedRadiusM > 0 && msSince(t0) > opts.timeoutMs) {
      complete = false;
      truncatedReason = 'time_budget';
      break;
    }
    if (step.newCells.length) {
      const ts = process.hrtime.bigint();
      const { scanned, candidates, calls, safe } = await store.readCells(
        step.newCells,
        minReceivedAt,
        availableOnly,
        step.level,
        step.level === 'coarse' ? generation ?? '' : '',
        step.level === 'coarse' ? coarseResolution : 0,
      );
      stats.storeMs += msSince(ts);
      stats.storeCalls += calls ?? 1;
      if (safe === false) {
        complete = false;
        truncatedReason = 'index_unavailable';
        break;
      }
      if (step.level === 'fine') stats.fineCells += step.newCells.length;
      else stats.coarseCells += step.newCells.length;
      candidatesScanned += scanned;
      for (const c of candidates) {
        if (seen.has(c.captainId) || exclude?.has(c.captainId)) continue; // moved mid-search / coarse revisit / excluded
        seen.set(c.captainId, {
          captainId: c.captainId,
          lat: c.lat,
          lng: c.lng,
          distanceM: haversineM(query.lat, query.lng, c.lat, c.lng),
          availability: c.availability,
          lastUpdateAt: c.lastUpdateAt,
        });
      }
    }
    searchedRadiusM = step.radiusM;
    let within = 0;
    for (const c of seen.values()) if (c.distanceM <= step.radiusM) within++;
    if (within >= limit) break;
  }

  if (stats.coarseCells > 0 && generation && store.getCoarseIndexGeneration) {
    const stillReady = store.checkCoarseIndexRunIdentity
      ? await store.checkCoarseIndexRunIdentity(generation, coarseResolution)
      : (await store.getCoarseIndexGeneration(coarseResolution)) === generation;
    if (!stillReady) {
      complete = false;
      truncatedReason = 'index_unavailable';
    }
  }

  const captains = [...seen.values()]
    .filter((c) => c.distanceM <= searchedRadiusM)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, limit);
  stats.h3Ms = Math.round(stats.h3Ms * 100) / 100;
  stats.storeMs = Math.round(stats.storeMs * 100) / 100;
  return {
    captains,
    searchedRadiusM,
    cellsQueried: stats.fineCells + stats.coarseCells,
    candidatesScanned,
    complete,
    ...(truncatedReason ? { truncatedReason } : {}),
    stats,
  };
};
