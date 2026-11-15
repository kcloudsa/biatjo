/** Dispatch store contract: memory and Redis (skipped when Redis is unreachable). */
import type Redis from 'ioredis';
import { MemoryDispatchStore, RedisDispatchStore, type DispatchStore } from '../../src/dispatch/store';
import { deleteByPrefix, tryRedis, uniquePrefix } from '../location/helpers';
import { itInfra } from '../support/infra';

let redis: Redis | null = null;
const prefixes: string[] = [];
beforeAll(async () => {
  redis = await tryRedis();
});
afterAll(async () => {
  if (redis) {
    for (const p of prefixes) await deleteByPrefix(redis, p);
    redis.disconnect();
  }
});

const factories: [string, () => DispatchStore | null][] = [
  ['memory', () => new MemoryDispatchStore()],
  [
    'redis',
    () => {
      if (!redis) return null;
      const p = uniquePrefix('dsp');
      prefixes.push(p);
      return new RedisDispatchStore(redis, p);
    },
  ],
];

describe.each(factories)('%s dispatch store', (name, factory) => {
  const run = (title: string, fn: (s: DispatchStore) => Promise<void>) =>
    itInfra(name === 'redis' ? ['redis'] : [], title, async () => {
      await fn(factory()!);
    });
  const later = () => Date.now() + 60_000;

  run('the distribution lock admits one owner', async (s) => {
    expect(await s.claim('t1', 'a', 10_000)).toBe(true);
    expect(await s.claim('t1', 'b', 10_000)).toBe(false);
    await s.release('t1', 'b'); // not the owner: no effect
    expect(await s.claim('t1', 'b', 10_000)).toBe(false);
    await s.release('t1', 'a');
    expect(await s.claim('t1', 'b', 10_000)).toBe(true);
  });

  run('offers are deduplicated per trip and capped per captain', async (s) => {
    expect(await s.addOffers('t1', ['c1', 'c2'], later(), 1)).toEqual(['c1', 'c2']);
    expect(await s.addOffers('t1', ['c1', 'c3'], later(), 1)).toEqual(['c3']); // c1 already offered t1
    expect(await s.addOffers('t2', ['c1', 'c4'], later(), 1)).toEqual(['c4']); // c1 holds an open offer
    expect(await s.addOffers('t2', ['c1'], later(), 2)).toEqual(['c1']); // allowed with a higher cap
    expect((await s.openOfferCounts(['c1', 'c2', 'c9'], Date.now())).get('c1')).toBe(2);
    expect(await s.hasOpenOffer('t1', 'c2', Date.now())).toBe(true);
    await s.endOffers('t1', ['c2']);
    expect(await s.hasOpenOffer('t1', 'c2', Date.now())).toBe(false);
    expect((await s.offered('t1')).sort()).toEqual(['c1', 'c2', 'c3']);
  });

  run('expired offers no longer count or get redelivered', async (s) => {
    await s.addOffers('t1', ['c1'], Date.now() + 30, 1);
    expect((await s.openOffersOf('c1', Date.now())).map((o) => o.tripId)).toEqual(['t1']);
    await new Promise((r) => setTimeout(r, 60));
    expect(await s.openOffersOf('c1', Date.now())).toEqual([]);
    expect((await s.openOfferCounts(['c1'], Date.now())).get('c1')).toBe(0);
    expect(await s.addOffers('t2', ['c1'], later(), 1)).toEqual(['c1']);
  });

  run('clearTrip returns the offered captains and frees them', async (s) => {
    await s.addOffers('t1', ['c1', 'c2'], later(), 1);
    expect((await s.clearTrip('t1')).sort()).toEqual(['c1', 'c2']);
    expect((await s.openOfferCounts(['c1'], Date.now())).get('c1')).toBe(0);
    expect(await s.offered('t1')).toEqual([]);
  });

  run('concurrent inserts for many trips never exceed the per-captain cap', async (s) => {
    const captains = Array.from({ length: 10 }, (_, i) => `k${i}`);
    const results = await Promise.all(Array.from({ length: 30 }, (_, t) => s.addOffers(`trip${t}`, captains, later(), 1)));
    const all = results.flat();
    expect(all).toHaveLength(10);
    expect(new Set(all).size).toBe(10);
  });
});
