import mongoose from 'mongoose';
import Redis from 'ioredis';
import { AcceptanceService } from '../../src/acceptance/AcceptanceService';
import { CaptainAvailability } from '../../src/acceptance/availability';
import { loadLocationConfig } from '../../src/location/config';
import { cellFor } from '../../src/location/geo';
import { storeOptionsFrom } from '../../src/location/runtime';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { Driver } from '../../src/models/DriverModel';
import OfferModel from '../../src/models/offerModel';
import { ACTIVE_ASSIGNMENT_STATUSES, Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';

/**
 * Infrastructure for the acceptance race tests. MongoDB (replica set) and
 * Redis are REQUIRED: the suite fails loudly when they are missing, unless
 * ALLOW_SKIP_INFRA=true is set explicitly.
 */
export const DB_URI = process.env.TEST_DB_URI || `mongodb://127.0.0.1:27017/byatjo_jest_accept_${process.pid}`;
export const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
export const allowSkip = () => String(process.env.ALLOW_SKIP_INFRA || '').toLowerCase() === 'true';

export const connectInfra = async (): Promise<{ redis: Redis } | null> => {
  try {
    await mongoose.connect(DB_URI, { serverSelectionTimeoutMS: 3000 });
  } catch (e) {
    if (allowSkip()) return null;
    throw new Error(`MongoDB is required for acceptance tests (${DB_URI}): ${(e as Error).message}. Set ALLOW_SKIP_INFRA=true to skip.`);
  }
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2000, retryStrategy: () => null });
  try {
    await redis.connect();
    await redis.ping();
  } catch (e) {
    redis.disconnect();
    if (allowSkip()) return null;
    throw new Error(`Redis is required for acceptance tests (${REDIS_URL}): ${(e as Error).message}. Set ALLOW_SKIP_INFRA=true to skip.`);
  }
  return { redis };
};

export const CAPTAINS = Array.from({ length: 100 }, (_, i) => `cap${i}`);
export const P = { lat: 32.88, lng: 13.19 };

export const seed = async () => {
  await mongoose.connection.dropDatabase(); // per-process test database only (DB_URI)
  await Promise.all([Trip.init(), Driver.init(), UserModel.init(), OfferModel.init()]);
  await Driver.insertMany(CAPTAINS.map((driverId) => ({ driverId, online: true })));
};

export const makeLocation = async (redis: Redis, prefix: string) => {
  const cfg = loadLocationConfig({}, { keyPrefix: prefix });
  const store = new RedisLocationStore(redis, storeOptionsFrom(cfg), prefix, false);
  const now = Date.now();
  await Promise.all(
    CAPTAINS.map((id) => store.setOnline({ captainId: id, lat: P.lat, lng: P.lng, cell: cellFor(P.lat, P.lng, cfg.h3Resolution), ts: now, seq: null, serverReceivedAt: now, sessionId: 't:1' })),
  );
  return store;
};

export const makeService = (store: RedisLocationStore | null, redis: Redis | null, prefix: string) => {
  const availability = new CaptainAvailability(store, redis, `${prefix}avail:`);
  const hookCalls: string[] = [];
  const service = new AcceptanceService({ availability, onAccepted: [(trip) => void hookCalls.push(String(trip._id))] });
  return { service, availability, hookCalls };
};

/** A rider-priced open trip (riderOffer v1 = 20). */
export const pricedTrip = (amount = 20, over: Record<string, unknown> = {}) =>
  Trip.create({ riderId: 'rider1', pickup: P, dropoff: P, status: 'negotiating', fare: amount, riderOffer: { amount, version: 1, at: new Date() }, ...over });

export const unpricedTrip = (over: Record<string, unknown> = {}) => Trip.create({ riderId: 'rider1', pickup: P, dropoff: P, status: 'requested', fare: 0, ...over });

/**
 * Starts all tasks at the same moment (after they are all set up). With
 * `jitter` > 0 each task first yields a random number (0..jitter) of
 * event-loop turns, so both interleavings of a race actually occur.
 */
export const race = async <T>(tasks: (() => Promise<T>)[], jitter = 0): Promise<T[]> => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const running = tasks.map(async (t) => {
    await gate;
    for (let k = Math.floor(Math.random() * (jitter + 1)); k > 0; k--) await new Promise((r) => setImmediate(r));
    return t();
  });
  open();
  return Promise.all(running);
};

/** Durable invariants, checked in the database. Returns violations (empty = OK). */
export const checkInvariants = async () => {
  const violations: string[] = [];
  const multi = await Trip.aggregate([
    { $match: { status: { $in: ACTIVE_ASSIGNMENT_STATUSES }, driverId: { $ne: null } } },
    { $group: { _id: '$driverId', n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  for (const m of multi) violations.push(`INV2: driver ${m._id} holds ${m.n} active trips`);
  const assignedWithoutAcceptance = await Trip.countDocuments({
    status: { $in: ACTIVE_ASSIGNMENT_STATUSES },
    driverId: { $ne: null },
    acceptance: { $exists: false },
    _seeded: { $exists: false },
  });
  if (assignedWithoutAcceptance) violations.push(`INV1/5: ${assignedWithoutAcceptance} active trips without an acceptance record`);
  const badFare = await Trip.countDocuments({
    'acceptance.fareSource': 'rider_offer',
    $expr: { $ne: ['$fare', '$riderOffer.amount'] },
  });
  if (badFare) violations.push(`INV4: ${badFare} trips whose fare differs from the accepted rider offer`);
  const mismatched = await Trip.countDocuments({ acceptance: { $exists: true }, $expr: { $ne: ['$driverId', '$acceptance.captainId'] } });
  if (mismatched) violations.push(`INV1: ${mismatched} trips whose driver is not the recorded acceptor`);
  return violations;
};

/** Frees every captain (completes active trips) between iterations. */
export const finishAll = () => Trip.updateMany({ status: { $in: [...ACTIVE_ASSIGNMENT_STATUSES, 'scheduled'] } }, { $set: { status: 'completed' } });

export const tally = (results: { result: string }[]) =>
  results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.result]: (acc[r.result] ?? 0) + 1 }), {});
