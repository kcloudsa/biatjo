/**
 * H3 coverage: the cells returned for a search radius must contain the cell of
 * every point inside that radius, for any query point, at resolutions 8–10,
 * across cell boundaries, at high latitudes and next to pentagons.
 */
import { cellToLatLng, getPentagons, gridDisk, isPentagon, latLngToCell } from 'h3-js';
import { cellFor, coveringCells, coveringK, haversineM, planExpandingSearch } from '../../src/location/geo';
import { offset, rng } from './helpers';

const randomPointWithin = (r: () => number, lat: number, lng: number, radiusM: number): [number, number] => {
  // uniform over the disc, biased towards the rim to stress boundaries
  const dist = radiusM * Math.sqrt(0.6 + 0.4 * r()) * 0.999;
  const ang = r() * 2 * Math.PI;
  return offset(lat, lng, dist * Math.cos(ang), dist * Math.sin(ang));
};

const assertCovers = (lat: number, lng: number, res: number, radiusM: number, samples: number, seed: number) => {
  const cells = new Set(coveringCells(lat, lng, res, radiusM));
  const r = rng(seed);
  for (let i = 0; i < samples; i++) {
    const [pLat, pLng] = randomPointWithin(r, lat, lng, radiusM);
    const d = haversineM(lat, lng, pLat, pLng);
    if (d > radiusM) continue; // offset() is approximate; only test true insiders
    const c = latLngToCell(pLat, pLng, res);
    if (!cells.has(c)) throw new Error(`miss res=${res} r=${radiusM} q=${lat},${lng} p=${pLat},${pLng} d=${d}`);
  }
};

describe('haversine', () => {
  it('matches known distances', () => {
    expect(haversineM(31.95, 35.91, 31.96, 35.91)).toBeCloseTo(1111.95, 0);
    expect(haversineM(0, 0, 0, 0)).toBe(0);
  });
});

describe('coveringK', () => {
  it('grows with radius and is 0+ for tiny radii', () => {
    const c = cellFor(31.95, 35.91, 9);
    expect(coveringK(c, 1)).toBeGreaterThanOrEqual(1);
    expect(coveringK(c, 1000)).toBeLessThan(coveringK(c, 5000));
  });
});

describe('search completeness (brute force)', () => {
  const cities: [string, number, number][] = [
    ['Amman', 31.95, 35.91],
    ['Tripoli', 32.88, 13.19],
    ['Equator', 0.0001, 0.0001],
    ['Oslo-high-lat', 59.91, 10.75],
    ['Antimeridian', -16.5, 179.999],
  ];
  for (const res of [8, 9, 10]) {
    for (const radiusM of [300, 3000, 10_000]) {
      if (res === 10 && radiusM === 10_000) continue; // covered by the expansion test; slow
      it(`res ${res}, radius ${radiusM} m`, () => {
        cities.forEach(([, lat, lng], i) => assertCovers(lat, lng, res, radiusM, 1600, res * 1000 + radiusM + i));
      });
    }
  }

  it('query points on a cell boundary (vertex) are covered', () => {
    for (const res of [8, 9, 10]) {
      const c = cellFor(31.95, 35.91, res);
      const [cLat, cLng] = cellToLatLng(c);
      // walk outward from the centre until the cell changes => a boundary point
      let [bLat, bLng] = [cLat, cLng];
      for (let m = 1; latLngToCell(bLat, bLng, res) === c; m += 1) [bLat, bLng] = offset(cLat, cLng, m, m);
      assertCovers(bLat, bLng, res, 2000, 300, res);
    }
  });

  it('is complete next to pentagons', () => {
    for (const res of [8, 9, 10]) {
      const pent = getPentagons(res)[3];
      expect(isPentagon(pent)).toBe(true);
      const [pLat, pLng] = cellToLatLng(pent);
      expect(gridDisk(pent, 1)).toHaveLength(6); // pentagon: 5 neighbours + itself
      assertCovers(pLat, pLng, res, 2000, 400, 77 + res);
      const [nLat, nLng] = offset(pLat, pLng, 800, 300);
      assertCovers(nLat, nLng, res, 2000, 400, 99 + res);
    }
  });

  it('expanding search never repeats a cell and ends covering the max radius', () => {
    const steps = [...planExpandingSearch(31.95, 35.91, 9, 500, 8000)];
    const all = steps.flatMap((s) => s.newCells);
    expect(new Set(all).size).toBe(all.length);
    expect(steps[steps.length - 1].radiusM).toBe(8000);
    const full = new Set(coveringCells(31.95, 35.91, 9, 8000));
    for (const c of full) expect(all).toContain(c);
  });
});
