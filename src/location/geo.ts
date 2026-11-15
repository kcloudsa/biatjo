import {
  cellToBoundary,
  cellToLatLng,
  greatCircleDistance,
  gridDiskDistances,
  latLngToCell,
} from 'h3-js';

/**
 * Geometry helpers for the H3 spatial index.
 *
 * H3 grid distance is NOT a distance metric for dispatch: it is only used to
 * enumerate candidate cells that are guaranteed to cover a search circle.
 * Every candidate is then filtered by exact great-circle distance. Neither is
 * road distance or ETA.
 */

export const EARTH_RADIUS_M = 6_371_008.8;

/** Great-circle distance in metres (haversine). */
export const haversineM = (lat1: number, lng1: number, lat2: number, lng2: number): number => {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
};

export const cellFor = (lat: number, lng: number, resolution: number): string =>
  latLngToCell(lat, lng, resolution);

/**
 * Safety factor applied to the local cell circumradius. Cell size varies across
 * the globe (and next to the 12 pentagons per resolution); the factor absorbs
 * the variation between the origin cell and the cells around it. Completeness
 * is verified against brute force in tests/location/geo.test.ts.
 */
const SIZE_SAFETY = 1.25;

/** Max distance (m) from a cell's centre to its vertices. */
export const cellCircumradiusM = (cell: string): number => {
  const [cLat, cLng] = cellToLatLng(cell);
  let max = 0;
  for (const [vLat, vLng] of cellToBoundary(cell)) {
    const d = greatCircleDistance([cLat, cLng], [vLat, vLng], 'm');
    if (d > max) max = d;
  }
  return max;
};

/**
 * Smallest grid-disk radius k such that gridDisk(originCell, k) contains every
 * cell that intersects the circle of `radiusM` around any point inside the
 * origin cell.
 *
 * Derivation (hexagon circumradius e, centre spacing √3·e): a point within
 * radiusM of the query lies in a cell whose centre is within radiusM + 2e of
 * the origin centre (query → origin centre ≤ e, point → its centre ≤ e).
 * The nearest centre at grid distance k+1 is (k+1)·1.5e away, so we need
 * (k+1)·1.5e > radiusM + 2e.
 *
 * Because cell size varies, the ring spacing uses the smallest plausible
 * circumradius (more rings) and the boundary term the largest one.
 */
export const coveringK = (originCell: string, radiusM: number): number => {
  const e = cellCircumradiusM(originCell);
  const eMin = e / SIZE_SAFETY;
  const eMax = e * SIZE_SAFETY;
  return Math.max(0, Math.floor((radiusM + 2 * eMax) / (1.5 * eMin)));
};

/** One step of an expanding search: the cells not yet queried. */
export interface SearchStep {
  radiusM: number;
  k: number;
  newCells: string[];
}

/**
 * Plans an expanding search from initialRadiusM up to maxRadiusM (radius
 * doubles each step). Each step only lists cells (rings) that were not
 * returned by previous steps. Pentagon-safe: uses gridDiskDistances, which
 * falls back to the safe algorithm around pentagons.
 */
export function* planExpandingSearch(
  lat: number,
  lng: number,
  resolution: number,
  initialRadiusM: number,
  maxRadiusM: number,
): Generator<SearchStep> {
  const origin = latLngToCell(lat, lng, resolution);
  let radius = Math.min(Math.max(initialRadiusM, 1), maxRadiusM);
  let prevK = -1;
  for (;;) {
    const k = coveringK(origin, radius);
    if (k > prevK) {
      const rings = gridDiskDistances(origin, k);
      const newCells: string[] = [];
      for (let d = prevK + 1; d < rings.length; d++) {
        for (const c of rings[d]) newCells.push(c);
      }
      prevK = k;
      yield { radiusM: radius, k, newCells };
    } else {
      yield { radiusM: radius, k, newCells: [] };
    }
    if (radius >= maxRadiusM) return;
    radius = Math.min(radius * 2, maxRadiusM);
  }
}

/** All cells covering a circle (single step). */
export const coveringCells = (lat: number, lng: number, resolution: number, radiusM: number): string[] => {
  const step = planExpandingSearch(lat, lng, resolution, radiusM, radiusM).next().value as SearchStep;
  return step.newCells;
};

/** Number of cells in gridDisk(origin, k) away from pentagons. */
export const diskCellCount = (k: number) => 3 * k * k + 3 * k + 1;

export type SearchLevel = 'fine' | 'coarse';

/** One step of an adaptive search: cells (at `level`) not read by earlier steps. */
export interface AdaptiveStep {
  radiusM: number;
  level: SearchLevel;
  newCells: string[];
  /** The next step would exceed maxCells: no cells, and the plan ends here. */
  overBudget?: boolean;
}

/**
 * Expanding search plan over two indexes (radius doubles each step, the last
 * step is maxRadiusM):
 *  - fine (res 9) rings while the fine cover of the radius stays within
 *    fineCellBudget cells: same cells, same results as before;
 *  - beyond that, the coarse parent-cell index: the coarse cover of the
 *    radius (same coveringK bound, at the coarse resolution) contains every
 *    captain within the radius, so completeness is kept while the number of
 *    cells read grows ~7x slower per resolution level.
 * Coarse steps revisit area already covered by fine steps; callers
 * de-duplicate captains. With coarseResolution = 0 only fine steps are
 * produced (previous behaviour).
 *
 * Cell counts are computed from k before any ring list is built, so a step
 * that would push the total over maxCells yields `overBudget` instead of
 * materialising (e.g.) a 100k-cell gridDisk.
 */
export function* planAdaptiveSearch(
  lat: number,
  lng: number,
  fineResolution: number,
  coarseResolution: number,
  initialRadiusM: number,
  maxRadiusM: number,
  fineCellBudget: number,
  maxCells = Infinity,
): Generator<AdaptiveStep> {
  const fineOrigin = latLngToCell(lat, lng, fineResolution);
  const coarseOrigin = coarseResolution > 0 ? latLngToCell(lat, lng, coarseResolution) : null;
  let radius = Math.min(Math.max(initialRadiusM, 1), maxRadiusM);
  let prevFineK = -1;
  let prevCoarseK = -1;
  let coarse = false;
  let total = 0;
  const rings = (origin: string, from: number, k: number) => {
    const out: string[] = [];
    const disk = gridDiskDistances(origin, k);
    for (let d = from + 1; d < disk.length; d++) for (const c of disk[d]) out.push(c);
    return out;
  };
  for (;;) {
    let level: SearchLevel = 'fine';
    let newCells: string[] = [];
    if (!coarse) {
      const k = coveringK(fineOrigin, radius);
      if (coarseOrigin && diskCellCount(k) > fineCellBudget) coarse = true;
      else if (k > prevFineK) {
        const estimate = diskCellCount(k) - (prevFineK >= 0 ? diskCellCount(prevFineK) : 0);
        if (total + estimate > maxCells) {
          yield { radiusM: radius, level, newCells: [], overBudget: true };
          return;
        }
        newCells = rings(fineOrigin, prevFineK, k);
        prevFineK = k;
      }
    }
    if (coarse && coarseOrigin) {
      level = 'coarse';
      const k = coveringK(coarseOrigin, radius);
      if (k > prevCoarseK) {
        const estimate = diskCellCount(k) - (prevCoarseK >= 0 ? diskCellCount(prevCoarseK) : 0);
        if (total + estimate > maxCells) {
          yield { radiusM: radius, level, newCells: [], overBudget: true };
          return;
        }
        newCells = rings(coarseOrigin, prevCoarseK, k);
        prevCoarseK = k;
      }
    }
    total += newCells.length;
    yield { radiusM: radius, level, newCells };
    if (radius >= maxRadiusM) return;
    radius = Math.min(radius * 2, maxRadiusM);
  }
}
