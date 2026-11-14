import { haversineM, planExpandingSearch } from './geo';
import type { LocationStore } from './store/LocationStore';
import type { NearbyCaptain, NearbyQuery, NearbyResult } from './types';

/**
 * Nearby-captain search over the H3 index.
 *
 * Completeness: each step reads every cell that can intersect the circle of
 * the current radius (see coveringK), then filters candidates by exact
 * great-circle distance. The nearest H3 cell is never assumed to contain the
 * nearest captain. The search stops early only when `limit` captains lie
 * within the radius already covered, which guarantees they are the nearest
 * `limit` overall; otherwise it widens up to radiusM.
 *
 * Distances are straight-line metres, not road distance or ETA.
 */
export const findNearby = async (
  store: LocationStore,
  query: NearbyQuery,
  opts: { h3Resolution: number; staleAfterMs: number; now: number },
): Promise<NearbyResult> => {
  const limit = query.limit ?? 20;
  const availableOnly = query.availableOnly ?? true;
  const initial = query.initialRadiusM ?? query.radiusM;
  const minReceivedAt = opts.now - opts.staleAfterMs;

  const seen = new Map<string, NearbyCaptain>();
  let cellsQueried = 0;
  let candidatesScanned = 0;
  let searchedRadiusM = 0;

  for (const step of planExpandingSearch(query.lat, query.lng, opts.h3Resolution, initial, query.radiusM)) {
    if (step.newCells.length) {
      const { scanned, candidates } = await store.readCells(step.newCells, minReceivedAt, availableOnly);
      cellsQueried += step.newCells.length;
      candidatesScanned += scanned;
      for (const c of candidates) {
        if (seen.has(c.captainId)) continue; // a captain moving between cells mid-search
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

  const captains = [...seen.values()]
    .filter((c) => c.distanceM <= searchedRadiusM)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, limit);
  return { captains, searchedRadiusM, cellsQueried, candidatesScanned };
};
