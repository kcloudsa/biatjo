/**
 * Two Node.js processes (two backend instances) share one Redis spatial index.
 * Skipped when Redis is not reachable.
 */
import { fork, type ChildProcess } from 'child_process';
import path from 'path';
import type Redis from 'ioredis';
import { haversineM } from '../../src/location/geo';
import { deleteByPrefix, offset, rng, TEST_REDIS_URL, tryRedis, uniquePrefix } from './helpers';
import { itInfra } from '../support/infra';

const BASE: [number, number] = [31.95, 35.91];

class Instance {
  private seq = 1;
  private pending = new Map<number, (v: any) => void>();
  readonly ready: Promise<void>;
  constructor(readonly proc: ChildProcess) {
    this.ready = new Promise((resolve, reject) => {
      proc.on('message', (m: any) => {
        if (m.id === 0) return resolve();
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) throw new Error(m.error);
        p?.(m.result);
      });
      proc.on('error', reject);
    });
  }
  call<T = any>(cmd: string, args: any = {}): Promise<T> {
    const id = this.seq++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.send({ id, cmd, args });
    });
  }
}

const spawn = (prefix: string, instance: string) =>
  new Instance(
    fork(path.join(__dirname, 'fixtures', 'instanceWorker.ts'), [], {
      execArgv: ['-r', 'ts-node/register'],
      env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true', REDIS_URL: TEST_REDIS_URL, PREFIX: prefix, INSTANCE: instance },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    }),
  );

describe('multiple Node.js instances sharing the spatial index', () => {
  let redis: Redis | null = null;
  let A: Instance;
  let B: Instance;
  const prefix = uniquePrefix('mi');

  beforeAll(async () => {
    redis = await tryRedis();
    if (!redis) return;
    A = spawn(prefix, 'A');
    B = spawn(prefix, 'B');
    await Promise.all([A.ready, B.ready]);
  }, 60_000);

  afterAll(async () => {
    if (!redis) return;
    await Promise.all([A.call('exit'), B.call('exit')]);
    await deleteByPrefix(redis, prefix);
    redis.disconnect();
  });

  itInfra(['redis'], 'captains registered on either instance are found from both, matching brute force', async () => {
    const r = rng(5);
    const drivers = Array.from({ length: 1000 }, (_, i) => {
      const dist = 5000 * Math.sqrt(r());
      const ang = r() * 2 * Math.PI;
      const [lat, lng] = offset(...BASE, dist * Math.cos(ang), dist * Math.sin(ang));
      return { id: `d${i}`, lat, lng };
    });
    await Promise.all([A.call('online', { drivers: drivers.slice(0, 500) }), B.call('online', { drivers: drivers.slice(500) })]);
    const q = { lat: BASE[0] + 0.005, lng: BASE[1] - 0.004, radiusM: 2500, limit: 2000, availableOnly: false };
    const expected = drivers
      .filter((d) => haversineM(q.lat, q.lng, d.lat, d.lng) <= q.radiusM)
      .map((d) => d.id)
      .sort();
    const [fromA, fromB] = await Promise.all([A.call('search', q), B.call('search', q)]);
    expect(fromA.captains.map((c: any) => c.captainId).sort()).toEqual(expected);
    expect(fromB.captains.map((c: any) => c.captainId).sort()).toEqual(expected);
    expect(expected.length).toBeGreaterThan(100);
  }, 60_000);

  itInfra(['redis'], 'the same captain connected to both instances: newest fix wins, one cell, sessions counted across instances', async () => {
    const t0 = Date.now();
    await A.call('online', { drivers: [{ id: 'twin', lat: BASE[0], lng: BASE[1] }] });
    const fixes = Array.from({ length: 200 }, (_, i) => {
      const [lat, lng] = offset(...BASE, i * 5, 0);
      return { id: 'twin', lat, lng, ts: t0 + (i + 1) * 100, sid: 'sock' };
    });
    const r = rng(9);
    const shuffled = [...fixes].sort(() => r() - 0.5);
    await Promise.all([A.call('ingest', { fixes: shuffled.filter((_, i) => i % 2 === 0) }), B.call('ingest', { fixes: shuffled.filter((_, i) => i % 2 === 1) })]);
    const last = fixes[fixes.length - 1];
    const hit = await A.call('search', { lat: last.lat, lng: last.lng, radiusM: 50, availableOnly: false });
    expect(hit.captains.map((c: any) => c.captainId)).toEqual(['twin']);
    expect(hit.captains[0].lastUpdateAt).toBe(last.ts);
    // twin has live sessions on A and B: ending B's keeps it indexed, ending A's removes it
    expect(await B.call('endSession', { id: 'twin', sid: 'sock' })).toBeGreaterThanOrEqual(1);
    expect((await A.call('search', { lat: last.lat, lng: last.lng, radiusM: 50, availableOnly: false })).captains).toHaveLength(1);
    await A.call('endSession', { id: 'twin', sid: 's1' });
    expect(await A.call('endSession', { id: 'twin', sid: 'sock' })).toBe(0);
    expect((await B.call('search', { lat: last.lat, lng: last.lng, radiusM: 50, availableOnly: false })).captains).toHaveLength(0);
  }, 60_000);

  itInfra(['redis'], 'concurrent sweeps on both instances report each expired captain exactly once', async () => {
    const future = Date.now() + 11 * 60_000; // past offlineAfterMs for everyone
    const [a, b] = await Promise.all([A.call('sweep', { now: future }), B.call('sweep', { now: future })]);
    const all = [...a.offlined, ...b.offlined];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThanOrEqual(1000);
  }, 60_000);
});
