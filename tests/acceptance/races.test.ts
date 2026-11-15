/**
 * Acceptance race tests (Step 2C) on real MongoDB (replica set) and Redis.
 * Concurrent requests are released together by a barrier (`race`), and every
 * scenario asserts the durable invariants in the database.
 *
 * ACCEPT_RACE_ITERATIONS (default 1000) scales the repeated scenarios.
 */
import { fork, type ChildProcess } from 'child_process';
import path from 'path';
import type Redis from 'ioredis';
import mongoose from 'mongoose';
import { AcceptanceService } from '../../src/acceptance/AcceptanceService';
import { CaptainAvailability } from '../../src/acceptance/availability';
import type { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import OfferModel from '../../src/models/offerModel';
import { ACTIVE_ASSIGNMENT_STATUSES, ONE_ACTIVE_TRIP_INDEX, Trip } from '../../src/models/TripModel';
import { ACTIVE_TRIP_STATUSES } from '../../src/SocketEvent/scheduledTrips';
import { deleteByPrefix, uniquePrefix } from '../location/helpers';
import {
  CAPTAINS,
  checkInvariants,
  connectInfra,
  DB_URI,
  finishAll,
  makeLocation,
  makeService,
  pricedTrip,
  race,
  seed,
  tally,
  unpricedTrip,
} from './helpers';
import { dropTestDatabase } from '../support/safety';

const N = Number(process.env.ACCEPT_RACE_ITERATIONS || 1000);
const LONG = 10 * 60_000;

let infra: { redis: Redis } | null = null;
let store: RedisLocationStore;
let svc: ReturnType<typeof makeService>;
const prefix = uniquePrefix('acc');

beforeAll(async () => {
  infra = await connectInfra();
  if (!infra) return;
  await seed();
  store = await makeLocation(infra.redis, prefix);
  svc = makeService(store, infra.redis, prefix);
}, 60_000);

afterAll(async () => {
  if (infra) {
    await deleteByPrefix(infra.redis, prefix);
    infra.redis.disconnect();
    await dropTestDatabase(mongoose.connection);
  }
  await mongoose.disconnect();
});

afterEach(async () => {
  if (!infra) return;
  expect(await checkInvariants()).toEqual([]);
  await finishAll();
});

const t = (name: string, fn: () => Promise<void>, timeout = LONG) =>
  it(
    name,
    async () => {
      if (!infra) return; // only with ALLOW_SKIP_INFRA=true
      await fn();
    },
    timeout,
  );

const accept = (tripId: unknown, captainId: string, extra: Record<string, unknown> = {}) =>
  svc.service.acceptTrip({ tripId: String(tripId), captainId, channel: 'socket', amount: 20, ...extra });

describe('constraints', () => {
  t('the unique active-assignment index exists and matches ACTIVE_TRIP_STATUSES', async () => {
    expect([...ACTIVE_ASSIGNMENT_STATUSES].sort()).toEqual([...ACTIVE_TRIP_STATUSES].sort());
    expect(await Trip.collection.indexExists(ONE_ACTIVE_TRIP_INDEX)).toBe(true);
  });

  t('without the index, acceptance fails closed (ACCEPTANCE_UNAVAILABLE)', async () => {
    await Trip.collection.dropIndex(ONE_ACTIVE_TRIP_INDEX);
    try {
      const trip = await pricedTrip();
      const o = await new AcceptanceService().acceptTrip({ tripId: String(trip._id), captainId: 'cap0', amount: 20, channel: 'http' });
      expect(o.result).toBe('ACCEPTANCE_UNAVAILABLE');
      expect((await Trip.findById(trip._id).lean())?.driverId).toBeUndefined();
    } finally {
      await Trip.syncIndexes();
    }
    expect(await Trip.collection.indexExists(ONE_ACTIVE_TRIP_INDEX)).toBe(true);
  });
});

describe('INVARIANT 1: one trip, one captain', () => {
  const contest = async (captains: string[], iterations: number) => {
    const totals: Record<string, number> = {};
    for (let i = 0; i < iterations; i++) {
      const trip = await pricedTrip();
      const results = await race(captains.map((c) => () => accept(trip._id, c)), 3);
      const winners = captains.filter((_, k) => results[k].result === 'ACCEPTED');
      expect(winners).toHaveLength(1);
      const losers = results.filter((r) => r.result !== 'ACCEPTED').map((r) => r.result);
      for (const l of losers) expect(['TRIP_ALREADY_ASSIGNED', 'INVALID_STATE']).toContain(l);
      const db = await Trip.findById(trip._id).lean();
      expect(db).toMatchObject({ driverId: winners[0], status: 'accepted', fare: 20, version: 1 });
      expect(db?.acceptance).toMatchObject({ captainId: winners[0], fareSource: 'rider_offer', riderOfferVersion: 1 });
      for (const [k, v] of Object.entries(tally(results))) totals[k] = (totals[k] ?? 0) + v;
      await Trip.updateOne({ _id: trip._id }, { $set: { status: 'completed' } });
    }
    return totals;
  };

  t(`A. two captains accept one trip concurrently (×${N})`, async () => {
    const totals = await contest(['cap0', 'cap1'], N);
    expect(totals.ACCEPTED).toBe(N);
    console.log('A', totals); // eslint-disable-line no-console
  });

  t(`B. ten captains accept one trip concurrently (×${Math.ceil(N / 5)})`, async () => {
    const totals = await contest(CAPTAINS.slice(0, 10), Math.ceil(N / 5));
    console.log('B', totals); // eslint-disable-line no-console
  });

  t(`C. one hundred captains accept one trip concurrently (×${Math.ceil(N / 20)})`, async () => {
    const totals = await contest(CAPTAINS, Math.ceil(N / 20));
    console.log('C', totals); // eslint-disable-line no-console
  });
});

describe('INVARIANT 2: one active trip per captain', () => {
  t(`D. one captain accepts two different trips concurrently (×${N})`, async () => {
    const totals: Record<string, number> = {};
    for (let i = 0; i < N; i++) {
      const [a, b] = await Promise.all([pricedTrip(), pricedTrip()]);
      const results = await race([() => accept(a._id, 'cap5'), () => accept(b._id, 'cap5')], 3);
      expect(results.map((r) => r.result).sort()).toEqual(['ACCEPTED', 'CAPTAIN_BUSY']);
      expect(await Trip.countDocuments({ driverId: 'cap5', status: { $in: ACTIVE_ASSIGNMENT_STATUSES } })).toBe(1);
      // the losing trip stays open for other captains
      const loser = results[0].result === 'ACCEPTED' ? b : a;
      expect(await Trip.findById(loser._id).lean()).toMatchObject({ status: 'negotiating' });
      for (const [k, v] of Object.entries(tally(results))) totals[k] = (totals[k] ?? 0) + v;
      await finishAll();
    }
    console.log('D', totals); // eslint-disable-line no-console
  });

  t('D2. one captain accepts ten trips concurrently: exactly one', async () => {
    for (let i = 0; i < Math.ceil(N / 10); i++) {
      const trips = await Promise.all(Array.from({ length: 10 }, () => pricedTrip()));
      const results = await race(trips.map((tr) => () => accept(tr._id, 'cap6')));
      expect(results.filter((r) => r.result === 'ACCEPTED')).toHaveLength(1);
      expect(results.filter((r) => r.result === 'CAPTAIN_BUSY')).toHaveLength(9);
      await finishAll();
    }
  });

  t('O. a captain with an active trip cannot accept another (a far scheduled trip is still allowed)', async () => {
    const first = await pricedTrip();
    expect((await accept(first._id, 'cap7')).result).toBe('ACCEPTED');
    const second = await pricedTrip();
    expect((await accept(second._id, 'cap7')).result).toBe('CAPTAIN_BUSY');
    const far = await pricedTrip(20, { isScheduled: true, tripTime: Date.now() + 5 * 60 * 60_000 });
    const o = await accept(far._id, 'cap7');
    expect(o.result).toBe('ACCEPTED');
    expect(o.trip.status).toBe('scheduled');
  });
});

describe('INVARIANT 3: cancelled / completed trips stay closed', () => {
  const cancel = (id: unknown) =>
    Trip.findOneAndUpdate({ _id: id, status: { $nin: ['cancelled', 'completed'] } }, { $set: { status: 'cancelled' } }, { new: true });

  t(`G. acceptance and cancellation at the same time (×${Math.ceil(N / 2)})`, async () => {
    const totals: Record<string, number> = {};
    for (let i = 0; i < Math.ceil(N / 2); i++) {
      const trip = await pricedTrip();
      const [o] = await race<any>([() => accept(trip._id, 'cap8'), () => cancel(trip._id)], 40);
      expect(['ACCEPTED', 'TRIP_CANCELLED']).toContain(o.result);
      const db = await Trip.findById(trip._id).lean();
      expect(db?.status).toBe('cancelled'); // never reopened by the acceptance
      if (o.result === 'TRIP_CANCELLED') expect(db?.driverId).toBeUndefined();
      totals[o.result] = (totals[o.result] ?? 0) + 1;
    }
    expect(Object.values(totals).reduce((sum, n) => sum + n, 0)).toBe(Math.ceil(N / 2));
  });

  t('a stale acceptance of a cancelled or completed trip is refused', async () => {
    const c = await pricedTrip(20, { status: 'cancelled' });
    expect((await accept(c._id, 'cap9')).result).toBe('TRIP_CANCELLED');
    const d = await pricedTrip(20, { status: 'completed', driverId: 'cap10', _seeded: true });
    expect((await accept(d._id, 'cap9')).result).toBe('TRIP_ALREADY_ASSIGNED');
    expect(await Trip.findById(c._id).lean()).toMatchObject({ status: 'cancelled' });
  });
});

describe('INVARIANT 4: pricing', () => {
  t('L. the accepting captain cannot change the fare', async () => {
    const trip = await pricedTrip(20);
    const o = await accept(trip._id, 'cap11', { amount: 99 });
    expect(o).toMatchObject({ result: 'PRICE_CONFLICT', agreedFare: 20 });
    expect(await Trip.findById(trip._id).lean()).toMatchObject({ fare: 20, status: 'negotiating' });
    const ok = await accept(trip._id, 'cap11', { amount: undefined });
    expect(ok.result).toBe('ACCEPTED');
    expect(ok.trip.fare).toBe(20); // omitted amount = the rider's offer
  });

  t('M. a stale offer version is refused; the current one is accepted', async () => {
    const trip = await pricedTrip(20);
    await Trip.updateOne({ _id: trip._id }, { $set: { 'riderOffer.amount': 25, fare: 25 }, $inc: { 'riderOffer.version': 1 } });
    expect(await accept(trip._id, 'cap12', { amount: 20, offerVersion: 1 })).toMatchObject({ result: 'OFFER_EXPIRED', currentOfferVersion: 2 });
    expect((await accept(trip._id, 'cap12', { amount: 20 })).result).toBe('PRICE_CONFLICT');
    const ok = await accept(trip._id, 'cap12', { amount: 25, offerVersion: 2 });
    expect(ok.result).toBe('ACCEPTED');
    expect(ok.trip.acceptance).toMatchObject({ riderOfferVersion: 2, fare: 25 });
  });

  t(`M2. rider changes the price while a captain accepts (×${Math.ceil(N / 2)}): the fare is always the version accepted`, async () => {
    const totals: Record<string, number> = {};
    for (let i = 0; i < Math.ceil(N / 2); i++) {
      const trip = await pricedTrip(20);
      const [o] = await race<any>([
        () => accept(trip._id, 'cap13', { amount: 20, offerVersion: 1 }),
        () =>
          Trip.updateOne(
            { _id: trip._id, status: { $in: ['requested', 'negotiating'] }, driverId: null },
            { $set: { 'riderOffer.amount': 30, fare: 30 }, $inc: { 'riderOffer.version': 1 } },
          ),
      ], 40);
      const db = await Trip.findById(trip._id).lean();
      if (o.result === 'ACCEPTED') expect(db).toMatchObject({ fare: 20, riderOffer: { version: 1, amount: 20 } });
      else {
        expect(o.result).toBe('OFFER_EXPIRED');
        expect(db?.driverId).toBeUndefined();
      }
      totals[o.result] = (totals[o.result] ?? 0) + 1;
      await finishAll();
    }
    expect(Object.values(totals).reduce((sum, n) => sum + n, 0)).toBe(Math.ceil(N / 2));
  });

  t(`N. two captains submit different prices at once (×${Math.ceil(N / 5)}): only the rider's price can win`, async () => {
    for (let i = 0; i < Math.ceil(N / 5); i++) {
      const trip = await pricedTrip(20);
      const [a, b] = await race([() => accept(trip._id, 'cap14', { amount: 20 }), () => accept(trip._id, 'cap15', { amount: 25 })]);
      expect(a.result).toBe('ACCEPTED');
      expect(['PRICE_CONFLICT', 'TRIP_ALREADY_ASSIGNED']).toContain(b.result);
      expect(b.success).toBe(false);
      expect(await Trip.findById(trip._id).lean()).toMatchObject({ driverId: 'cap14', fare: 20 });
      await finishAll();
    }
  });

  t('N2. unpriced trip (no rider offer): one captain wins with their amount, recorded as unconfirmed', async () => {
    const trip = await unpricedTrip();
    const [a, b] = await race([() => accept(trip._id, 'cap16', { amount: 18 }), () => accept(trip._id, 'cap17', { amount: 22 })]);
    const winner = a.result === 'ACCEPTED' ? a : b;
    expect([a.result, b.result].filter((r) => r === 'ACCEPTED')).toHaveLength(1);
    expect(winner.trip.acceptance.fareSource).toBe('captain_unconfirmed');
    process.env.ACCEPT_UNPRICED_TRIPS = 'reject';
    try {
      const t2 = await unpricedTrip();
      expect((await new AcceptanceService().acceptTrip({ tripId: String(t2._id), captainId: 'cap18', amount: 18, channel: 'http' })).result).toBe('PRICE_CONFLICT');
    } finally {
      delete process.env.ACCEPT_UNPRICED_TRIPS;
    }
  });

  t('amounts are validated and compared in minor units', async () => {
    const trip = await pricedTrip(12.345);
    expect((await accept(trip._id, 'cap19', { amount: -1 })).result).toBe('INVALID_REQUEST');
    expect((await accept(trip._id, 'cap19', { amount: Number.NaN })).result).toBe('INVALID_REQUEST');
    expect((await accept(trip._id, 'cap19', { amount: 12.3451 })).result).toBe('ACCEPTED'); // same minor unit (0.001)
  });
});

describe('offers (offer:accept) and expiry', () => {
  const offer = (tripId: unknown, over: Record<string, unknown> = {}) =>
    OfferModel.create({ tripId: String(tripId), riderId: 'rider1', driverId: 'cap20', amount: 22, role: 'driver', status: 'negotiating', ...over });

  t('the rider confirms a captain offer: trip + offer change in one transaction', async () => {
    const trip = await pricedTrip(20);
    const of = await offer(trip._id);
    const o = await svc.service.acceptOffer({ offerId: String(of._id), actorId: 'rider1' });
    expect(o.result).toBe('ACCEPTED');
    expect(await Trip.findById(trip._id).lean()).toMatchObject({ driverId: 'cap20', fare: 22, acceptance: { fareSource: 'captain_offer_confirmed_by_rider' } });
    expect((await OfferModel.findById(of._id).lean())?.status).toBe('accepted');
    // the captain cannot confirm their own offer
    const t2 = await pricedTrip(20);
    const of2 = await offer(t2._id, { driverId: 'cap21' });
    expect((await svc.service.acceptOffer({ offerId: String(of2._id), actorId: 'cap21' })).result).toBe('UNAUTHORIZED');
    // retry by the same rider: idempotent
    expect((await svc.service.acceptOffer({ offerId: String(of._id), actorId: 'rider1' })).result).toBe('ALREADY_ACCEPTED_BY_YOU');
  });

  t(`H. acceptance and offer expiry at the same time (×${Math.ceil(N / 4)}): never a trip assigned on an expired offer`, async () => {
    const totals: Record<string, number> = {};
    for (let i = 0; i < Math.ceil(N / 4); i++) {
      const trip = await pricedTrip(20);
      const of = await offer(trip._id, { driverId: 'cap22' });
      const [o] = await race<any>([
        () => svc.service.acceptOffer({ offerId: String(of._id), actorId: 'rider1' }),
        () => OfferModel.updateOne({ _id: of._id, status: 'negotiating' }, { $set: { status: 'cancelled' } }), // expiry job
      ], 40);
      const [dbTrip, dbOffer] = await Promise.all([Trip.findById(trip._id).lean(), OfferModel.findById(of._id).lean()]);
      if (o.result === 'ACCEPTED') {
        expect(dbOffer?.status).toBe('accepted');
        expect(dbTrip?.driverId).toBe('cap22');
      } else {
        expect(o.result).toBe('OFFER_EXPIRED');
        expect(dbTrip?.driverId).toBeUndefined();
        expect(dbOffer?.status).toBe('cancelled');
      }
      totals[o.result] = (totals[o.result] ?? 0) + 1;
      await finishAll();
    }
    expect(Object.values(totals).reduce((sum, n) => sum + n, 0)).toBe(Math.ceil(N / 4));
  });

  t('an offer past expiresAt cannot be accepted', async () => {
    const trip = await pricedTrip(20);
    const of = await offer(trip._id, { expiresAt: new Date(Date.now() - 1000) });
    expect((await svc.service.acceptOffer({ offerId: String(of._id), actorId: 'rider1' })).result).toBe('OFFER_EXPIRED');
    expect((await Trip.findById(trip._id).lean())?.driverId).toBeUndefined();
  });

  t('offer:accept by a captain who is already busy: CAPTAIN_BUSY, offer left open (transaction rolled back)', async () => {
    const busy = await pricedTrip(20);
    expect((await accept(busy._id, 'cap23')).result).toBe('ACCEPTED');
    const trip = await pricedTrip(20);
    const of = await offer(trip._id, { driverId: 'cap23' });
    expect((await svc.service.acceptOffer({ offerId: String(of._id), actorId: 'rider1' })).result).toBe('CAPTAIN_BUSY');
    expect((await OfferModel.findById(of._id).lean())?.status).toBe('negotiating');
    expect((await Trip.findById(trip._id).lean())?.driverId).toBeUndefined();
  });
});

describe('INVARIANT 5: retries and side effects', () => {
  t(`J. identical acceptance requests retried concurrently (×${Math.ceil(N / 5)}): one transition, one side effect`, async () => {
    for (let i = 0; i < Math.ceil(N / 5); i++) {
      const trip = await pricedTrip();
      const before = svc.hookCalls.length;
      const results = await race(Array.from({ length: 5 }, () => () => accept(trip._id, 'cap24', { idempotencyKey: `k${i}` })));
      expect(results.filter((r) => r.result === 'ACCEPTED')).toHaveLength(1);
      expect(results.filter((r) => r.result === 'ALREADY_ACCEPTED_BY_YOU')).toHaveLength(4);
      expect(results.every((r) => r.success)).toBe(true);
      expect(svc.hookCalls.length - before).toBe(1); // dispatch / notifications once
      expect((await Trip.findById(trip._id).lean())?.version).toBe(1);
      await finishAll();
    }
  });

  t('K. a retry after reconnecting returns the existing result; a competitor never gets success', async () => {
    const trip = await pricedTrip();
    expect((await accept(trip._id, 'cap25')).result).toBe('ACCEPTED');
    const again = await accept(trip._id, 'cap25');
    expect(again).toMatchObject({ result: 'ALREADY_ACCEPTED_BY_YOU', success: true, created: false });
    const other = await accept(trip._id, 'cap26');
    expect(other).toMatchObject({ result: 'TRIP_ALREADY_ASSIGNED', success: false });
  });
});

describe('Redis availability consistency', () => {
  t('accepting marks the captain reserved in Redis only after the commit', async () => {
    const trip = await pricedTrip();
    expect((await store.get('cap27'))?.availability).toBe('available');
    expect((await accept(trip._id, 'cap27')).result).toBe('ACCEPTED');
    expect((await store.get('cap27'))?.availability).toBe('reserved');
    await Trip.updateOne({ _id: trip._id }, { $set: { status: 'running' } });
    await svc.availability.refresh('cap27');
    expect((await store.get('cap27'))?.availability).toBe('on_trip');
    await finishAll();
    await svc.availability.reconcile();
    expect((await store.get('cap27'))?.availability).toBe('available');
  });

  t('I. Redis fails right after the MongoDB commit: assignment kept, stale Redis cannot allow a 2nd assignment, reconcile repairs', async () => {
    const failing = new Proxy(store, {
      get: (target, prop) =>
        prop === 'setAvailability'
          ? async () => {
              throw new Error('Connection is closed');
            }
          : (target as any)[prop],
    });
    const broken = new CaptainAvailability(failing as any, null);
    const service = new AcceptanceService({ availability: broken });
    const trip = await pricedTrip();
    const o = await service.acceptTrip({ tripId: String(trip._id), captainId: 'cap28', amount: 20, channel: 'http' });
    expect(o.result).toBe('ACCEPTED');
    expect(broken.failures).toBe(1);
    expect((await Trip.findById(trip._id).lean())?.driverId).toBe('cap28');
    expect((await store.get('cap28'))?.availability).toBe('available'); // stale
    const second = await pricedTrip();
    expect((await service.acceptTrip({ tripId: String(second._id), captainId: 'cap28', amount: 20, channel: 'http' })).result).toBe('CAPTAIN_BUSY');
    await svc.availability.reconcile(); // healthy Redis again
    expect((await store.get('cap28'))?.availability).toBe('reserved');
  });
});

describe('F. two backend processes', () => {
  const spawn = () => {
    const proc: ChildProcess = fork(path.join(__dirname, 'fixtures', 'acceptWorker.ts'), [], {
      execArgv: ['-r', 'ts-node/register'],
      env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true', TEST_DB_URI: DB_URI },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const ready = new Promise<void>((r) => proc.on('message', (m: any) => m.id === 0 && r()));
    const run = (jobs: any[]) =>
      new Promise<string[]>((resolve) => {
        const id = Math.random();
        proc.on('message', (m: any) => m.id === id && resolve(m.results));
        proc.send({ cmd: 'race', id, jobs });
      });
    return { proc, ready, run };
  };

  t(`two processes race for the same trips and for the same captain (×${Math.ceil(N / 5)})`, async () => {
    const [A, B] = [spawn(), spawn()];
    await Promise.all([A.ready, B.ready]);
    try {
      const n = Math.ceil(N / 5);
      const same = await Promise.all(Array.from({ length: n }, () => pricedTrip()));
      // same trip, different captains, one per process
      for (let offset = 0; offset < n; offset += 10) {
        const batch = same.slice(offset, offset + 10);
        const start = Date.now() + 250;
        const [ra, rb] = await Promise.all([
          A.run(batch.map((tr, i) => ({ tripId: String(tr._id), captainId: `cap${30 + i}`, startAt: start + i * 15 }))),
          B.run(batch.map((tr, i) => ({ tripId: String(tr._id), captainId: `cap${40 + i}`, startAt: start + i * 15 }))),
        ]);
        for (let i = 0; i < batch.length; i++) expect([ra[i], rb[i]].filter((r) => r === 'ACCEPTED')).toHaveLength(1);
        await finishAll();
      }

      // same captain, different trips, one per process
      const pairs = await Promise.all(Array.from({ length: n }, async () => [await pricedTrip(), await pricedTrip()]));
      const start2 = Date.now() + 250;
      const [qa, qb] = await Promise.all([
        A.run(pairs.map(([x], i) => ({ tripId: String(x._id), captainId: 'cap50', startAt: start2 + i * 15 }))),
        B.run(pairs.map(([, y], i) => ({ tripId: String(y._id), captainId: 'cap50', startAt: start2 + i * 15 }))),
      ]);
      let accepted = 0;
      for (let i = 0; i < n; i++) {
        const ok = [qa[i], qb[i]].filter((r) => r === 'ACCEPTED').length;
        // the first pair can win once; every later pair finds cap50 busy (never two)
        expect(ok).toBeLessThanOrEqual(1);
        accepted += ok;
      }
      expect(accepted).toBe(1);
      expect(await Trip.countDocuments({ driverId: 'cap50', status: { $in: ACTIVE_ASSIGNMENT_STATUSES } })).toBe(1);
    } finally {
      A.proc.send({ cmd: 'exit' });
      B.proc.send({ cmd: 'exit' });
    }
  });
});
