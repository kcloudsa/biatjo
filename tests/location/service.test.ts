import net from 'net';
import type Redis from 'ioredis';
import type { LocationConfig } from '../../src/location/config';
import { LocationService, type CaptainSession, type LocationEmitter } from '../../src/location/LocationService';
import { LocationMetrics } from '../../src/location/metrics';
import { storeOptionsFrom } from '../../src/location/runtime';
import type { LocationStore } from '../../src/location/store/LocationStore';
import { MemoryLocationStore } from '../../src/location/store/MemoryLocationStore';
import { createLocationRedis, RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { deleteByPrefix, FakeSink, offset, sleep, testConfig, tryRedis, uniquePrefix } from './helpers';
import { itInfra } from '../support/infra';

const BASE: [number, number] = [31.95, 35.91];
const TRIP = '64b000000000000000000001';

class RecordingEmitter implements LocationEmitter {
  room: { room: string; event: string; payload: any }[] = [];
  all: { event: string; payload: any }[] = [];
  /** When false only counts emits (memory tests must not retain payloads). */
  record = true;
  count = 0;
  toRoom(room: string, event: string, payload: unknown) {
    this.count++;
    if (this.record) this.room.push({ room, event, payload });
  }
  toAll(event: string, payload: unknown) {
    this.count++;
    if (this.record) this.all.push({ event, payload });
  }
}

const setup = (over: Partial<LocationConfig> = {}, store?: LocationStore) => {
  const clock = { t: 1_800_000_000_000 };
  const config = testConfig(over);
  const sink = new FakeSink();
  const emitter = new RecordingEmitter();
  const metrics = new LocationMetrics();
  const st = store ?? new MemoryLocationStore(storeOptionsFrom(config));
  const service = new LocationService({ store: st, sink, config, metrics, emitter, now: () => clock.t });
  const session = (id: string, sid = 's1', connected = { v: true }): CaptainSession => ({
    captainId: id,
    sessionId: `i1:${sid}`,
    isConnected: () => connected.v,
  });
  return { clock, config, sink, emitter, metrics, store: st, service, session };
};

const online = async (ctx: ReturnType<typeof setup>, id: string, lat = BASE[0], lng = BASE[1]) => {
  ctx.sink.drivers.set(id, { online: false });
  ctx.sink.roles.set(id, 'driver');
  const ack = await ctx.service.setDuty(ctx.session(id), true, { lat, lng }, 'driver');
  expect(ack.success).toBe(true);
};

describe('LocationService', () => {
  it('accepts a fix without touching MongoDB and emits only to the captain (no global broadcast)', async () => {
    const ctx = setup({ selfEcho: true });
    await online(ctx, 'c1');
    const calls = { ...ctx.sink.calls };
    ctx.clock.t += 1000;
    const ack = await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] + 0.0001 });
    expect(ack).toMatchObject({ success: true, driver: { driverId: 'c1', online: true } });
    expect(ctx.sink.calls).toEqual(calls); // zero DB calls on the hot path
    expect(ctx.emitter.all).toHaveLength(0);
    expect(ctx.emitter.room.at(-1)).toMatchObject({ room: 'user:c1', event: 'driver:location:update' });
  });

  it('by default emits nothing for an idle fix (the ack carries the driver)', async () => {
    const ctx = setup();
    await online(ctx, 'c1');
    const before = ctx.emitter.room.length;
    ctx.clock.t += 1000;
    expect((await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] })).driver).toBeDefined();
    expect(ctx.emitter.room.length).toBe(before);
    expect(ctx.emitter.all).toHaveLength(0);
  });

  it('legacy broadcast mode restores io.emit to everyone', async () => {
    const ctx = setup({ broadcastMode: 'legacy' });
    await online(ctx, 'c1');
    ctx.clock.t += 1000;
    await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] });
    expect(ctx.emitter.all.map((e) => e.event)).toEqual(['driver:online', 'driver:location:update']);
  });

  it('coalesces snapshot writes: many fixes → one bulk write per captain per flush', async () => {
    const ctx = setup({ persistIntervalMs: 30_000 });
    for (const id of ['a', 'b', 'c']) await online(ctx, id);
    for (let i = 1; i <= 30; i++) {
      ctx.clock.t += 1000;
      for (const id of ['a', 'b', 'c']) await ctx.service.ingest(ctx.session(id), { lat: BASE[0] + i * 1e-5, lng: BASE[1] });
    }
    await ctx.service.persister.flush();
    expect(ctx.sink.calls.snapshots).toBe(1);
    expect(ctx.sink.calls.snapshotItems).toBe(3);
    expect(ctx.sink.snapshots.get('a')?.lat).toBeCloseTo(BASE[0] + 30e-5, 8);
  });

  it('keeps unflushed snapshots bounded and retries after a MongoDB failure', async () => {
    const ctx = setup({ persistIntervalMs: 30_000 });
    await online(ctx, 'a');
    ctx.sink.failSnapshots = true;
    for (let i = 1; i <= 5; i++) {
      ctx.clock.t += 1000;
      await ctx.service.ingest(ctx.session('a'), { lat: BASE[0] + i * 1e-5, lng: BASE[1] });
      await ctx.service.persister.flush().catch(() => undefined);
    }
    expect(ctx.service.persister.pendingCount).toBe(1);
    ctx.sink.failSnapshots = false;
    await ctx.service.persister.flush();
    expect(ctx.service.persister.pendingCount).toBe(0);
    expect(ctx.sink.snapshots.get('a')?.lat).toBeCloseTo(BASE[0] + 5e-5, 8);
  });

  it('rate-limits per captain', async () => {
    const ctx = setup({ ratePerSec: 2, rateBurst: 3 });
    await online(ctx, 'c1');
    const acks = [];
    for (let i = 0; i < 6; i++) {
      ctx.clock.t += 1; // same second
      acks.push(await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1], seq: i }));
    }
    expect(acks.filter((a) => a.code === 'RATE_LIMITED')).toHaveLength(3);
    ctx.clock.t += 1000;
    expect((await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1], seq: 10 })).success).toBe(true);
  });

  it('coalesces a burst for one captain: only the newest waiting packet is processed', async () => {
    const ctx = setup({ ratePerSec: 0 });
    await online(ctx, 'c1');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const origUpdate = ctx.store.update.bind(ctx.store);
    let first = true;
    ctx.store.update = async (fix) => {
      if (first) {
        first = false;
        await gate;
      }
      return origUpdate(fix);
    };
    const p = [1, 2, 3, 4].map((i) => {
      ctx.clock.t += 1000;
      return ctx.service.ingest(ctx.session('c1'), { lat: BASE[0] + i * 1e-5, lng: BASE[1] });
    });
    await sleep(5);
    release();
    const acks = await Promise.all(p);
    expect(acks[0].success).toBe(true);
    expect(acks[1]).toMatchObject({ ignored: true, reason: 'SUPERSEDED' });
    expect(acks[2]).toMatchObject({ ignored: true, reason: 'SUPERSEDED' });
    expect(acks[3]).toMatchObject({ success: true });
    expect((await ctx.store.get('c1'))?.lat).toBeCloseTo(BASE[0] + 4e-5, 8);
    await sleep(1);
    expect(ctx.service.internalSizes()).toMatchObject({ slots: 0, inFlight: 0 });
  });

  it('coalescing keeps the newest fix even when packets arrive out of order', async () => {
    const ctx = setup({ ratePerSec: 0 });
    await online(ctx, 'c1');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const origUpdate = ctx.store.update.bind(ctx.store);
    let first = true;
    ctx.store.update = async (fix) => {
      if (first) {
        first = false;
        await gate;
      }
      return origUpdate(fix);
    };
    const t = ctx.clock.t;
    ctx.clock.t += 10_000;
    // arrival order: ts +1s, +4s (newest), +2s, +3s
    const p = [1, 4, 2, 3].map((i) =>
      ctx.service.ingest(ctx.session('c1'), { lat: BASE[0] + i * 1e-5, lng: BASE[1], ts: t + i * 1000 }),
    );
    await sleep(5);
    release();
    const acks = await Promise.all(p);
    expect(acks.map((a) => a.reason ?? 'ok')).toEqual(['ok', 'ok', 'SUPERSEDED', 'SUPERSEDED']);
    expect((await ctx.store.get('c1'))?.lastUpdateAt).toBe(t + 4000);
  });

  it('sheds load when too many updates are in flight', async () => {
    const ctx = setup({ maxInFlight: 2, ratePerSec: 0 });
    for (const id of ['a', 'b', 'c']) await online(ctx, id);
    const orig = ctx.store.update.bind(ctx.store);
    ctx.store.update = async (f) => {
      await sleep(20);
      return orig(f);
    };
    ctx.clock.t += 1000;
    const acks = await Promise.all(['a', 'b', 'c'].map((id) => ctx.service.ingest(ctx.session(id), { lat: BASE[0], lng: BASE[1] })));
    expect(acks.map((a) => a.code ?? 'ok')).toEqual(['ok', 'ok', 'OVERLOADED']);
  });

  it('ignores duplicate, out-of-order and implausible packets; rejects invalid ones', async () => {
    const ctx = setup({ ratePerSec: 0 });
    await online(ctx, 'c1');
    const t = ctx.clock.t;
    ctx.clock.t += 5000;
    const s = ctx.session('c1');
    expect((await ctx.service.ingest(s, { lat: BASE[0], lng: BASE[1], ts: t + 3000, seq: 5 })).success).toBe(true);
    expect(await ctx.service.ingest(s, { lat: BASE[0], lng: BASE[1], ts: t + 3000, seq: 5 })).toMatchObject({ ignored: true, reason: 'DUPLICATE' });
    expect(await ctx.service.ingest(s, { lat: BASE[0], lng: BASE[1], ts: t + 2000, seq: 4 })).toMatchObject({ ignored: true, reason: 'STALE' });
    const far = offset(...BASE, 50_000, 0);
    expect(await ctx.service.ingest(s, { lat: far[0], lng: far[1], ts: t + 4000, seq: 6 })).toMatchObject({ ignored: true, reason: 'IMPLAUSIBLE' });
    expect(await ctx.service.ingest(s, { lat: NaN, lng: 1 })).toMatchObject({ success: false, code: 'INVALID_COORDINATES' });
    expect(await ctx.service.ingest(s, { lat: 95, lng: 1 })).toMatchObject({ success: false, code: 'INVALID_COORDINATES' });
    expect(await ctx.service.ingest(s, { lat: 1, lng: 1, ts: t - 10 * 60_000 })).toMatchObject({ success: false, code: 'TIMESTAMP_TOO_OLD' });
    const m = ctx.metrics.counters;
    expect([m.duplicate, m.stale, m.implausible, m.invalid]).toEqual([1, 1, 1, 3]);
  });

  it('drops packets that arrive after the socket disconnected', async () => {
    const ctx = setup();
    await online(ctx, 'c1');
    const conn = { v: false };
    expect(await ctx.service.ingest(ctx.session('c1', 's9', conn), { lat: BASE[0], lng: BASE[1] })).toMatchObject({
      ignored: true,
      reason: 'DISCONNECTED',
    });
  });

  it('rejects location from an offline captain', async () => {
    const ctx = setup();
    await online(ctx, 'c1');
    await ctx.service.setDuty(ctx.session('c1'), false, { lat: BASE[0], lng: BASE[1] }, 'driver');
    ctx.clock.t += 1000;
    expect(await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] })).toMatchObject({
      success: false,
      error: 'Driver not online',
    });
  });

  it('rebuilds missing store state from MongoDB once (Redis restart)', async () => {
    const ctx = setup();
    ctx.sink.drivers.set('c1', { online: true }); // online in Mongo, unknown to the store
    ctx.sink.drivers.set('c2', { online: false });
    expect((await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] })).success).toBe(true);
    expect((await ctx.store.get('c1'))?.indexed).toBe(true);
    for (let i = 0; i < 5; i++) {
      ctx.clock.t += 1000;
      await ctx.service.ingest(ctx.session('c2'), { lat: BASE[0], lng: BASE[1] });
    }
    expect(ctx.sink.calls.loadDuty).toBe(2); // c1 once, c2 once (negative cache)
  });

  it('authorizes trip:location from a short-lived cache and throttles trip-room emits', async () => {
    const ctx = setup({ tripEmitMinIntervalMs: 900, tripAuthTtlMs: 15_000, tripHistoryMode: 'sampled', tripHistorySampleMs: 10_000 });
    await online(ctx, 'c1');
    ctx.sink.activeTrips.set(TRIP, { tripId: TRIP, riderId: 'r1', status: 'running', driverId: 'c1' });
    for (let i = 1; i <= 20; i++) {
      ctx.clock.t += 500; // 2 Hz
      const ack = await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0] + i * 1e-5, lng: BASE[1] }, TRIP);
      expect(ack.success).toBe(true);
    }
    expect(ctx.sink.calls.findActiveTrip).toBe(1); // 10 s of updates, one DB read
    const emits = ctx.emitter.room.filter((e) => e.event === 'trip:location:update');
    expect(emits.length).toBe(10); // 2 Hz in, ~1 Hz out
    expect(emits[0].room).toBe(`trip:${TRIP}`);
    expect(emits[0].payload.trip).toEqual({
      _id: TRIP,
      driverId: 'c1',
      riderId: 'r1',
      status: 'running',
      lastDriverLocation: expect.any(Object),
    });
    expect(emits[0].payload.trip.allLocations).toBeUndefined();
    await sleep(1);
    expect(ctx.sink.calls.tripPoints).toBe(1); // sampled breadcrumbs, not per packet
  });

  it('rejects trip:location for a trip the captain does not own (cached negatively)', async () => {
    const ctx = setup();
    await online(ctx, 'c1');
    ctx.sink.activeTrips.set(TRIP, { tripId: TRIP, riderId: 'r1', status: 'running', driverId: 'someone-else' });
    for (let i = 0; i < 3; i++) {
      ctx.clock.t += 1000;
      const ack = await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] }, TRIP);
      expect(ack).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    }
    expect(ctx.sink.calls.findActiveTrip).toBe(1);
    expect(ctx.emitter.room.filter((e) => e.event === 'trip:location:update')).toHaveLength(0);
  });

  it('stops emitting to the trip room once the trip is no longer active', async () => {
    const ctx = setup({ tripHistoryMode: 'all', tripAuthTtlMs: 60_000 });
    await online(ctx, 'c1');
    ctx.sink.activeTrips.set(TRIP, { tripId: TRIP, riderId: 'r1', status: 'running', driverId: 'c1' });
    ctx.clock.t += 1000;
    await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] }, TRIP);
    ctx.sink.activeTrips.delete(TRIP); // completed elsewhere
    ctx.clock.t += 1000;
    await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] + 1e-5 }, TRIP); // write reports "not active"
    await sleep(1);
    ctx.clock.t += 1000;
    const ack = await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] + 2e-5 }, TRIP);
    expect(ack.code).toBe('NOT_ALLOWED');
  });

  it('degrades gracefully when the store throws', async () => {
    const ctx = setup({ persistIntervalMs: 30_000 });
    await online(ctx, 'c1');
    ctx.store.update = async () => {
      throw new Error('Command timed out');
    };
    ctx.clock.t += 1000;
    const ack = await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0], lng: BASE[1] });
    expect(ack).toMatchObject({ success: true, degraded: true });
    expect(ctx.service.persister.pendingCount).toBe(1);
  });

  it('presence sweep marks long-silent captains offline in MongoDB', async () => {
    const ctx = setup();
    await online(ctx, 'c1');
    ctx.clock.t += ctx.config.offlineAfterMs + 1;
    await ctx.service.sweepOnce();
    expect(ctx.sink.calls.markOffline).toBe(1);
    expect(ctx.sink.drivers.get('c1')?.online).toBe(false);
  });

  it('memory stays bounded during sustained updates from 2,000 captains', async () => {
    const ctx = setup({ persistIntervalMs: 30_000, ratePerSec: 2, rateBurst: 5 });
    const N = 2000;
    for (let i = 0; i < N; i++) await online(ctx, `c${i}`, BASE[0] + (i % 50) * 0.002, BASE[1] + Math.floor(i / 50) * 0.002);
    ctx.emitter.record = false;
    ctx.emitter.room = [];
    const gc = (global as any).gc as (() => void) | undefined;
    gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    for (let round = 1; round <= 120; round++) {
      ctx.clock.t += 1000;
      await Promise.all(
        Array.from({ length: N }, (_, i) =>
          ctx.service.ingest(ctx.session(`c${i}`, round % 10 === 0 ? `s${round}` : 's1'), {
            lat: BASE[0] + (i % 50) * 0.002 + round * 2e-5,
            lng: BASE[1] + Math.floor(i / 50) * 0.002,
          }),
        ),
      );
      if (round % 30 === 0) {
        await ctx.service.persister.flush();
        await ctx.service.sweepOnce();
      }
    }
    gc?.();
    const heapGrowthMb = (process.memoryUsage().heapUsed - heap0) / 1048576;
    const sizes = ctx.service.internalSizes();
    expect(sizes.slots).toBe(0);
    expect(sizes.inFlight).toBe(0);
    expect(sizes.limiter).toBeLessThanOrEqual(N);
    expect(sizes.persisterPending).toBeLessThanOrEqual(N);
    const st = (ctx.store as MemoryLocationStore).stats();
    expect(st.records).toBe(N);
    expect(st.cells).toBeLessThanOrEqual(N);
    expect(ctx.metrics.counters.accepted).toBe(N * 120);
    // eslint-disable-next-line no-console
    console.log(`2000 captains x 120 updates: heap growth ${heapGrowthMb.toFixed(1)} MB (gc ${gc ? 'on' : 'off'})`, sizes, st);
    if (gc) expect(heapGrowthMb).toBeLessThan(25);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Redis timeout / outage / reconnection through a controllable TCP proxy
// ---------------------------------------------------------------------------

class FlakyProxy {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  blackhole = false;
  port = 0;

  constructor(private readonly targetPort: number) {}

  async start(port = 0) {
    this.server = net.createServer((client) => {
      const upstream = net.connect(this.targetPort, '127.0.0.1');
      this.sockets.add(client);
      this.sockets.add(upstream);
      client.on('data', (d) => {
        if (!this.blackhole) upstream.write(d);
      });
      upstream.on('data', (d) => {
        if (!this.blackhole) client.write(d);
      });
      const close = () => {
        client.destroy();
        upstream.destroy();
        this.sockets.delete(client);
        this.sockets.delete(upstream);
      };
      client.on('error', close).on('close', close);
      upstream.on('error', close).on('close', close);
    });
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async kill() {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((r) => this.server?.close(() => r()));
    this.server = null;
  }
}

describe('Redis timeout and reconnection', () => {
  let admin: Redis | null = null;
  const prefix = uniquePrefix('flaky');

  beforeAll(async () => {
    admin = await tryRedis();
  });
  afterAll(async () => {
    if (admin) {
      await deleteByPrefix(admin, prefix);
      admin.disconnect();
    }
  });

  itInfra(['redis'], 'times out fast, never queues, serves degraded, and recovers after reconnect', async () => {
    if (!admin) throw new Error('Redis admin client not connected');
    const targetPort = Number(new URL(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15').port || 6379);
    const proxy = new FlakyProxy(targetPort);
    await proxy.start();
    const client = createLocationRedis(`redis://127.0.0.1:${proxy.port}/15`, 200);
    client.on('error', () => undefined);
    await new Promise((r) => client.once('ready', r));
    const config = testConfig({ redisCommandTimeoutMs: 200, persistIntervalMs: 30_000, ratePerSec: 0 });
    const store = new RedisLocationStore(client, storeOptionsFrom(config), prefix, true);
    const ctx = setup(config, store);
    ctx.clock.t = Date.now();
    await online(ctx, 'c1');

    const ingestAt = async (dLat: number) => {
      ctx.clock.t += 1000;
      const t0 = Date.now();
      const ack = await ctx.service.ingest(ctx.session('c1'), { lat: BASE[0] + dLat, lng: BASE[1] });
      return { ack, ms: Date.now() - t0 };
    };

    expect((await ingestAt(1e-5)).ack).toMatchObject({ success: true });
    expect((await ingestAt(1e-5)).ack.degraded).toBeUndefined();

    // 1) Redis stops answering: commands time out after ~200 ms
    proxy.blackhole = true;
    const slow = await ingestAt(2e-5);
    expect(slow.ack).toMatchObject({ success: true, degraded: true });
    expect(slow.ms).toBeLessThan(1500);

    // 2) Connection lost: fail fast (offline queue disabled), nothing buffered
    await proxy.kill();
    await sleep(100);
    const down = await ingestAt(3e-5);
    expect(down.ack).toMatchObject({ success: true, degraded: true });
    expect(down.ms).toBeLessThan(300);
    expect(ctx.service.persister.pendingCount).toBe(1); // still persisted durably

    // 3) Redis is back: ioredis reconnects, updates go to the index again
    proxy.blackhole = false;
    await proxy.start(proxy.port);
    const deadline = Date.now() + 10_000;
    while (client.status !== 'ready' && Date.now() < deadline) await sleep(50);
    expect(client.status).toBe('ready');
    const back = await ingestAt(4e-5);
    expect(back.ack).toMatchObject({ success: true });
    expect(back.ack.degraded).toBeUndefined();
    const rec = await store.get('c1');
    expect(rec?.lat).toBeCloseTo(BASE[0] + 4e-5, 8);
    expect(ctx.metrics.counters.degraded).toBe(2);

    await store.close();
    await proxy.kill();
  }, 30_000);
});
