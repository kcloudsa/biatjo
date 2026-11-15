/**
 * Redis persistence cost for the location store at the target write rate.
 *
 * Runs paced location updates (CAPTAINS updates per INTERVAL_MS) against one
 * Redis/Valkey and reports achieved rate, update latency, and the AOF/RDB
 * activity reported by INFO persistence (bytes appended to the AOF per second,
 * fsync delays, fork time).
 *
 *   BENCH_REDIS_URL=redis://127.0.0.1:6380/12 npx ts-node --transpile-only bench/location/redisPersistence.bench.ts
 *
 * Start the server under test with the persistence mode to compare, e.g.
 *   valkey-server --port 6380 --appendonly yes --appendfsync everysec --save ""
 *   valkey-server --port 6381 --appendonly no --save ""
 */
import Redis from 'ioredis';
import { cellFor } from '../../src/location/geo';
import { loadLocationConfig } from '../../src/location/config';
import { storeOptionsFrom } from '../../src/location/runtime';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { assertDisposableMongo, assertDisposableRedis } from '../../tests/support/safety';

const URL = process.env.BENCH_REDIS_URL || 'redis://127.0.0.1:6380/12';
// Drops / flushes below: refuse anything but a local disposable target.
assertDisposableRedis(URL);
const CAPTAINS = Number(process.env.CAPTAINS || 2000);
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 1000);
const DURATION_S = Number(process.env.DURATION_S || 30);

const info = async (r: Redis) => {
  const txt = await r.info('persistence');
  const out: Record<string, string> = {};
  for (const line of txt.split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
};

(async () => {
  const redis = new Redis(URL, { enableAutoPipelining: true });
  await redis.flushdb();
  const cfg = loadLocationConfig({});
  const store = new RedisLocationStore(redis, storeOptionsFrom(cfg), 'pbench:', false);
  const pos = Array.from({ length: CAPTAINS }, (_, i) => [31.9 + (i % 50) * 0.003, 35.8 + Math.floor(i / 50) * 0.003]);
  const now0 = Date.now();
  await Promise.all(
    pos.map((p, i) =>
      store.setOnline({ captainId: `c${i}`, lat: p[0], lng: p[1], cell: cellFor(p[0], p[1], cfg.h3Resolution), ts: now0, seq: null, serverReceivedAt: now0, sessionId: 'p:1' }),
    ),
  );
  const i0 = await info(redis);
  const lat: number[] = [];
  let done = 0;
  const t0 = Date.now();
  const end = t0 + DURATION_S * 1000;
  const timers = pos.map((_, i) =>
    setTimeout(function tick() {
      if (Date.now() >= end) return;
      pos[i][0] += 0.00008;
      const t = Date.now();
      const s = process.hrtime.bigint();
      store
        .update({ captainId: `c${i}`, lat: pos[i][0], lng: pos[i][1], cell: cellFor(pos[i][0], pos[i][1], cfg.h3Resolution), ts: t, seq: null, serverReceivedAt: t, sessionId: 'p:1' })
        .then(() => {
          lat.push(Number(process.hrtime.bigint() - s) / 1e6);
          done++;
        });
      setTimeout(tick, INTERVAL_MS);
    }, Math.floor((i / CAPTAINS) * INTERVAL_MS)),
  );
  await new Promise((r) => setTimeout(r, DURATION_S * 1000 + 1500));
  timers.forEach(clearTimeout);
  const i1 = await info(redis);
  const wall = (Date.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const p = (q: number) => Math.round(lat[Math.min(lat.length - 1, Math.ceil(q * lat.length) - 1)] * 100) / 100;
  const aof = i1.aof_enabled === '1';
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      url: URL,
      aofEnabled: aof,
      appendfsyncNote: aof ? 'see server config' : 'n/a',
      updatesPerSec: Math.round(done / wall),
      updateLatencyMs: { p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) },
      aofBytesPerSec: aof ? Math.round((Number(i1.aof_current_size) - Number(i0.aof_current_size)) / wall) : 0,
      aofDelayedFsync: aof ? Number(i1.aof_delayed_fsync) - Number(i0.aof_delayed_fsync) : 0,
      aofRewrites: aof ? Number(i1.aof_rewrites || 0) - Number(i0.aof_rewrites || 0) : 0,
      rdbChangesSinceLastSave: Number(i1.rdb_changes_since_last_save),
      usedMemoryNote: 'see INFO memory',
    }),
  );
  await redis.flushdb();
  redis.disconnect();
})();
