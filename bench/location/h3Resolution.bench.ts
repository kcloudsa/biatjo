/**
 * H3 resolution benchmark: 8 vs 9 vs 10 on the real Redis store.
 *
 *   npx ts-node --transpile-only bench/location/h3Resolution.bench.ts
 *   (env: BENCH_REDIS_URL, default redis://127.0.0.1:6379/14 — the db is FLUSHED)
 *
 * For each resolution and each distribution (urban: 2,000 captains, dense
 * centre; suburban: 2,000 captains spread over 25 km) it measures:
 *  - update cost (Lua update incl. cell moves) at 1 fix/s, 10 m/s driving
 *  - nearest-20 search with expansion and a full-radius search: latency,
 *    cells read, candidates scanned, recall vs brute force
 *  - Redis memory used by the index (cell sets + driver hashes)
 */
import Redis from 'ioredis';
import { haversineM } from '../../src/location/geo';
import { findNearby } from '../../src/location/nearbySearch';
import { storeOptionsFrom } from '../../src/location/runtime';
import { loadLocationConfig } from '../../src/location/config';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { cellFor } from '../../src/location/geo';
import type { LocationFix } from '../../src/location/types';
import { assertDisposableMongo, assertDisposableRedis } from '../../tests/support/safety';

const URL = process.env.BENCH_REDIS_URL || 'redis://127.0.0.1:6379/14';
// Drops / flushes below: refuse anything but a local disposable target.
assertDisposableRedis(URL);
const CENTER: [number, number] = [31.95, 35.91];
const N = 2000;
const QUERIES = 500;

const rng = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const offset = (lat: number, lng: number, n: number, e: number): [number, number] => [
  lat + n / 111_320,
  lng + e / (111_320 * Math.cos((lat * Math.PI) / 180)),
];
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());

type Dist = { name: string; place: (r: () => number) => [number, number]; radiusM: number };
const DISTS: Dist[] = [
  // urban: σ≈1.5 km around the centre (most captains within ~3 km)
  { name: 'urban', place: (r) => offset(...CENTER, gauss(r) * 1500, gauss(r) * 1500), radiusM: 3000 },
  // suburban: uniform over a 25 km disc
  {
    name: 'suburban',
    place: (r) => {
      const d = 25_000 * Math.sqrt(r());
      const a = r() * 2 * Math.PI;
      return offset(...CENTER, d * Math.cos(a), d * Math.sin(a));
    },
    radiusM: 10_000,
  },
];

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};
const ms = (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6;
const r2 = (x: number) => Math.round(x * 100) / 100;

const run = async () => {
  const redis = new Redis(URL, { enableAutoPipelining: true });
  const results: any[] = [];
  for (const res of [8, 9, 10]) {
    for (const dist of DISTS) {
      await redis.flushdb();
      const cfg = loadLocationConfig({}, { h3Resolution: res });
      const store = new RedisLocationStore(redis, storeOptionsFrom(cfg), 'bench:', false);
      const r = rng(1234);
      const now = Date.now();
      const pos = Array.from({ length: N }, () => dist.place(r));
      const heading = pos.map(() => r() * 2 * Math.PI);
      const fix = (i: number, t: number): LocationFix => ({
        captainId: `c${i}`,
        lat: pos[i][0],
        lng: pos[i][1],
        cell: cellFor(pos[i][0], pos[i][1], res),
        ts: t,
        seq: null,
        serverReceivedAt: t,
        sessionId: 'b:1',
      });
      await Promise.all(pos.map((_, i) => store.setOnline(fix(i, now - 20_000))));

      // 10 rounds of 1 Hz movement at 10 m/s (concurrent, like real traffic)
      let moves = 0;
      const upd: number[] = [];
      const tUpd = process.hrtime.bigint();
      for (let round = 1; round <= 10; round++) {
        const t = now - 20_000 + round * 1000;
        await Promise.all(
          pos.map(async (_, i) => {
            pos[i] = offset(...pos[i], 10 * Math.cos(heading[i]), 10 * Math.sin(heading[i]));
            const t0 = process.hrtime.bigint();
            const out = await store.update(fix(i, t));
            upd.push(ms(t0));
            if (out.previousCell && out.previousCell !== fix(i, t).cell) moves++;
          }),
        );
      }
      const updWallMs = ms(tUpd);

      // memory of the index
      const cellKeys: string[] = [];
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', 'bench:c:*', 'COUNT', 1000);
        cursor = next;
        cellKeys.push(...keys);
      } while (cursor !== '0');
      let cellBytes = 0;
      for (const k of cellKeys) cellBytes += Number((await redis.memory('USAGE', k)) || 0);
      const driverBytes = Number((await redis.memory('USAGE', 'bench:d:c0')) || 0) * N;

      // searches
      const qr = rng(99);
      const nearestLat: number[] = [];
      const fullLat: number[] = [];
      const cellsN: number[] = [];
      const cellsF: number[] = [];
      const scannedN: number[] = [];
      const scannedF: number[] = [];
      let recallHit = 0;
      let recallTotal = 0;
      let fullExact = 0;
      const searchNow = now - 20_000 + 10 * 1000;
      for (let q = 0; q < QUERIES; q++) {
        const [qLat, qLng] = dist.place(qr);
        const opts = { h3Resolution: res, staleAfterMs: cfg.staleAfterMs, now: searchNow };
        let t0 = process.hrtime.bigint();
        const near = await findNearby(store, { lat: qLat, lng: qLng, radiusM: dist.radiusM, initialRadiusM: 500, limit: 20, availableOnly: false }, opts);
        nearestLat.push(ms(t0));
        cellsN.push(near.cellsQueried);
        scannedN.push(near.candidatesScanned);
        t0 = process.hrtime.bigint();
        const full = await findNearby(store, { lat: qLat, lng: qLng, radiusM: dist.radiusM, limit: N, availableOnly: false }, opts);
        fullLat.push(ms(t0));
        cellsF.push(full.cellsQueried);
        scannedF.push(full.candidatesScanned);

        const brute = pos
          .map((p, i) => ({ id: `c${i}`, d: haversineM(qLat, qLng, p[0], p[1]) }))
          .filter((x) => x.d <= dist.radiusM)
          .sort((a, b) => a.d - b.d);
        const top = new Set(brute.slice(0, 20).map((x) => x.id));
        recallTotal += top.size;
        for (const c of near.captains) if (top.has(c.captainId)) recallHit++;
        const got = full.captains.map((c) => c.captainId).sort().join();
        if (got === brute.map((x) => x.id).sort().join()) fullExact++;
      }

      results.push({
        resolution: res,
        distribution: dist.name,
        radiusM: dist.radiusM,
        cellKeys: cellKeys.length,
        indexMemoryKB: r2(cellBytes / 1024),
        driverHashesKB: r2(driverBytes / 1024),
        updates: {
          count: upd.length,
          perSec: Math.round(upd.length / (updWallMs / 1000)),
          p50: r2(pct(upd, 50)),
          p99: r2(pct(upd, 99)),
          cellMovesPct: r2((moves / upd.length) * 100),
        },
        nearest20: {
          p50: r2(pct(nearestLat, 50)),
          p95: r2(pct(nearestLat, 95)),
          p99: r2(pct(nearestLat, 99)),
          cellsP50: pct(cellsN, 50),
          scannedP50: pct(scannedN, 50),
          recallPct: r2((recallHit / recallTotal) * 100),
        },
        fullRadius: {
          p50: r2(pct(fullLat, 50)),
          p95: r2(pct(fullLat, 95)),
          p99: r2(pct(fullLat, 99)),
          cellsP50: pct(cellsF, 50),
          scannedP50: pct(scannedF, 50),
          exactMatchPct: r2((fullExact / QUERIES) * 100),
        },
      });
      // eslint-disable-next-line no-console
      console.log(JSON.stringify(results[results.length - 1]));
    }
  }
  await redis.flushdb();
  redis.disconnect();
  if (process.env.BENCH_OUT) require('fs').writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2));
};

run().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
