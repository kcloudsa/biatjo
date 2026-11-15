/**
 * Targeted dispatch end to end: real setupSocket (auth, location, dispatcher),
 * MongoDB and Redis (in-memory stores when Redis is unreachable).
 */
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import mongoose from 'mongoose';
import passport from 'passport';
import request from 'supertest';
import type { Server } from 'socket.io';
import actionsRouter from '../../Routes/actions';
import { registerJwtStrategy } from '../../src/api/Auth/strategies';
import type { Dispatcher } from '../../src/dispatch/Dispatcher';
import { getCaptainAvailability } from '../../src/acceptance/availability';
import { Driver } from '../../src/models/DriverModel';
import { Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';
import { setupSocket } from '../../Utils/SocketIO';
import { deleteByPrefix, offset, TEST_REDIS_URL, tryRedis, uniquePrefix } from '../location/helpers';
import { call, connect, sleep, token, type TestSocket } from '../security/helpers';
import { itInfra, requireOrSkip } from '../support/infra';
import { dropTestDatabase } from '../support/safety';

const DB_URI = process.env.TEST_DB_URI || `mongodb://127.0.0.1:27017/byatjo_jest_dispatch_${process.pid}`;
const P: [number, number] = [32.88, 13.19];
const NEAR = [100, 250, 400, 550, 700, 850]; // metres north of the pickup: cap0..cap5
const FAR = [60_000, 80_000]; // cap6, cap7: outside DISPATCH_MAX_RADIUS_M
const CAPTAINS = [...NEAR, ...FAR].map((_, i) => `cap${i}`);

let db = false;
let redisPrefix: string | null = null;
const ENV_KEYS = ['DISPATCH_STRATEGY', 'DISPATCH_BATCH_SIZE', 'DISPATCH_OFFER_TIMEOUT_MS', 'DISPATCH_MAX_WAVES', 'DISPATCH_INITIAL_RADIUS_M', 'DISPATCH_MAX_RADIUS_M', 'REDIS_URL', 'LOCATION_KEY_PREFIX', 'DISPATCH_KEY_PREFIX'];
const savedEnv: Record<string, string | undefined> = {};

interface Srv {
  app: express.Express;
  http: HttpServer;
  io: Server;
  url: string;
  dispatcher: Dispatcher;
}
const startServer = async (): Promise<Srv> => {
  const app = express();
  app.use(express.json());
  registerJwtStrategy(passport);
  app.use(passport.initialize());
  app.use('/api', actionsRouter);
  const http = createServer(app);
  const io = setupSocket(http, app);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  return { app, http, io, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, dispatcher: app.get('dispatch') };
};
const stopServer = (s: Srv) => new Promise((r) => s.io.close(() => r(undefined)));

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  try {
    await mongoose.connect(DB_URI, { serverSelectionTimeoutMS: 2000 });
    db = true;
  } catch (e) {
    requireOrSkip('mongo', `${DB_URI}: ${(e as Error).message}`);
    return;
  }
  const r = await tryRedis();
  if (r) {
    redisPrefix = uniquePrefix('dspi');
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.LOCATION_KEY_PREFIX = `${redisPrefix}loc:`;
    process.env.DISPATCH_KEY_PREFIX = `${redisPrefix}dsp:`;
    r.disconnect();
  }
  Object.assign(process.env, {
    DISPATCH_STRATEGY: 'h3',
    DISPATCH_BATCH_SIZE: '3',
    DISPATCH_OFFER_TIMEOUT_MS: '8000',
    DISPATCH_MAX_WAVES: '2',
    DISPATCH_INITIAL_RADIUS_M: '2000',
    DISPATCH_MAX_RADIUS_M: '20000',
  });
  await dropTestDatabase(mongoose.connection);
  await Promise.all([Trip.init(), Driver.init(), UserModel.init()]);
  const user = (userID: string, role: string) => ({
    userID,
    role,
    active: true,
    isVerified: true,
    contactInfo: { email: { value: `${userID}@test.local`, verified: true } },
  });
  await UserModel.collection.insertMany([...CAPTAINS.map((c) => user(c, 'driver')), user('rider1', 'user'), user('rider2', 'user')]);
  await Driver.create(CAPTAINS.map((driverId) => ({ driverId })));
});

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (db) await dropTestDatabase(mongoose.connection);
  await mongoose.disconnect();
  if (redisPrefix) {
    const r = await tryRedis();
    if (r) {
      await deleteByPrefix(r, redisPrefix);
      r.disconnect();
    }
  }
});

const itDb = (name: string, fn: () => Promise<void>, timeout = 20_000) => itInfra(['mongo', 'redis'], name, fn, timeout);

describe('DISPATCH_STRATEGY=h3 over Socket.IO', () => {
  let srv: Srv;
  const caps = new Map<string, TestSocket>();
  let rider: TestSocket;
  let rider2: TestSocket;
  const created: string[] = [];

  const offeredFor = (tripId: string) =>
    CAPTAINS.filter((c) => caps.get(c)!.events.some((e) => e.ev === 'trip:new' && e.p?.tripId === tripId));
  const eventsOf = (s: TestSocket, ev: string, tripId: string) => s.events.filter((e) => e.ev === ev && e.p?.tripId === tripId);
  const requestTrip = async (extra: Record<string, unknown> = {}) => {
    const res = await call(rider, 'rider:request_trip', { riderId: 'rider1', pickup: { lat: P[0], lng: P[1] }, dropoff: { lat: P[0] + 0.05, lng: P[1] }, initialFare: 20, ...extra });
    expect(res.success).toBe(true);
    created.push(res.tripId);
    await sleep(150);
    return res;
  };

  beforeAll(async () => {
    if (!db) return;
    srv = await startServer();
    for (const [i, c] of CAPTAINS.entries()) {
      const s = await connect(srv.url, { token: token(c, 'driver') });
      caps.set(c, s);
      const dist = i < NEAR.length ? NEAR[i] : FAR[i - NEAR.length];
      const [lat, lng] = offset(...P, dist, 0);
      expect((await call(s, 'driver:online', { driverId: c, lat, lng })).success).toBe(true);
    }
    rider = await connect(srv.url, { token: token('rider1', 'user') });
    rider2 = await connect(srv.url, { token: token('rider2', 'user') });
  });

  afterEach(async () => {
    if (!db) return;
    for (const id of created.splice(0)) await srv.dispatcher.onTripClosed(id);
    await Trip.updateMany({ status: { $in: ['accepted', 'scheduled'] } }, { $set: { status: 'completed' } });
    // Direct DB writes bypass the service: repair Redis availability like the reconciler does
    await getCaptainAvailability()?.reconcile();
  });

  afterAll(async () => {
    if (!db) return;
    [...caps.values(), rider, rider2].forEach((s) => s?.disconnect());
    await stopServer(srv);
  });

  itDb('uses the expected stores', async () => {
    // eslint-disable-next-line no-console
    console.log(`dispatch integration: location store ${(srv.app.get('location') as any).store.kind}`);
    expect(srv.dispatcher.config.strategy).toBe('h3');
  });

  itDb('a new trip reaches only the 3 nearest captains; nobody else sees it', async () => {
    const res = await requestTrip();
    expect(offeredFor(res.tripId)).toEqual(['cap0', 'cap1', 'cap2']);
    expect(res).toMatchObject({ dispatch: { strategy: 'h3', wave: 1, offered: 3 } });
    expect(res.nearbyDrivers.map((d: any) => d.driverId).slice(0, 3)).toEqual(['cap0', 'cap1', 'cap2']);
    for (const c of ['cap3', 'cap6', 'cap7']) expect(eventsOf(caps.get(c)!, 'rider:request_trip', res.tripId)).toHaveLength(0);
    expect(eventsOf(rider2, 'trip:new', res.tripId)).toHaveLength(0);
    expect(eventsOf(rider, 'rider:request_trip', res.tripId)).toHaveLength(1);
    const offer = eventsOf(caps.get('cap0')!, 'trip:new', res.tripId)[0].p;
    expect(offer).toMatchObject({ tripId: res.tripId, riderId: 'rider1', pickup: { lat: P[0], lng: P[1] }, offer: { wave: 1 } });
  });

  itDb('offered captains accepting at once: exactly one wins, the others get trip:taken', async () => {
    const res = await requestTrip();
    const offered = offeredFor(res.tripId);
    const acks = await Promise.all(
      offered.map((c) => call(caps.get(c)!, 'trip:accept', { tripId: res.tripId, driverId: c, riderId: 'rider1', amount: 20 })),
    );
    const winners = offered.filter((_, i) => acks[i].success);
    expect(winners).toHaveLength(1);
    expect((await Trip.findById(res.tripId).lean())?.driverId).toBe(winners[0]);
    await sleep(150);
    for (const c of offered.filter((x) => x !== winners[0])) expect(eventsOf(caps.get(c)!, 'trip:taken', res.tripId)).toHaveLength(1);
    expect(eventsOf(caps.get(winners[0])!, 'trip:taken', res.tripId)).toHaveLength(0);

    // the winner is now busy (active trip in MongoDB): not offered the next trip
    const next = await requestTrip();
    expect(offeredFor(next.tripId)).not.toContain(winners[0]);
    expect(offeredFor(next.tripId)).toHaveLength(3);
  });

  itDb('a decline passes the offer to the next captain; declines are authorized', async () => {
    const res = await requestTrip();
    const [first] = offeredFor(res.tripId);
    expect(await call(rider, 'trip:decline', { tripId: res.tripId })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(caps.get('cap5')!, 'trip:decline', { tripId: res.tripId })).toMatchObject({ success: false, code: 'NO_OFFER' });
    expect(await call(caps.get('cap5')!, 'trip:decline', { tripId: res.tripId, driverId: first })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(caps.get(first)!, 'trip:decline', { tripId: res.tripId })).toMatchObject({ success: true });
    await sleep(150);
    expect(offeredFor(res.tripId)).toEqual(['cap0', 'cap1', 'cap2', 'cap3']);
  });

  itDb('cancellation reaches only the offered captains', async () => {
    const res = await requestTrip();
    const offered = offeredFor(res.tripId);
    expect((await call(rider, 'trip:cancel', { tripId: res.tripId, riderId: 'rider1' })).success).toBe(true);
    await sleep(150);
    for (const c of CAPTAINS) {
      expect(eventsOf(caps.get(c)!, 'trip:cancelled', res.tripId)).toHaveLength(offered.includes(c) ? 1 : 0);
    }
  });

  itDb('an offered captain who reconnects gets the open offer again', async () => {
    const res = await requestTrip();
    const [c] = offeredFor(res.tripId);
    caps.get(c)!.disconnect();
    await sleep(100);
    const again = await connect(srv.url, { token: token(c, 'driver') });
    caps.set(c, again);
    await sleep(300);
    const redelivered = eventsOf(again, 'trip:new', res.tripId);
    expect(redelivered).toHaveLength(1);
    expect(redelivered[0].p.offer).toMatchObject({ redelivered: true });
    // back online for the next tests (the app re-identifies as driver after a
    // reconnect: token reconnects do not rejoin drivers:online by themselves, RT-10)
    await call(again, 'user:identify', { role: 'driver' });
    const i = CAPTAINS.indexOf(c);
    expect((await call(again, 'driver:location', { driverId: c, lat: offset(...P, NEAR[i], 0)[0], lng: P[1] })).success).toBe(true);
  });

  itDb('a captain who disconnected before the trip was created is not offered it', async () => {
    caps.get('cap0')!.disconnect();
    await sleep(150);
    const res = await requestTrip();
    expect(offeredFor(res.tripId)).not.toContain('cap0');
    expect(offeredFor(res.tripId)).toHaveLength(3);
    const s = await connect(srv.url, { token: token('cap0', 'driver') });
    caps.set('cap0', s);
    await call(s, 'user:identify', { role: 'driver' });
    await call(s, 'driver:location', { driverId: 'cap0', lat: offset(...P, NEAR[0], 0)[0], lng: P[1] });
  });

  itDb('HTTP request-trip uses the same targeted distribution', async () => {
    const res = await request(srv.app)
      .post('/api/riders/request-trip')
      .set({ Authorization: `Bearer ${token('rider1', 'user')}` })
      .send({ riderId: 'rider1', pickup: { lat: P[0], lng: P[1] }, dropoff: { lat: P[0] + 0.05, lng: P[1] }, initialFare: 15 });
    expect(res.status).toBe(200);
    created.push(res.body.tripId);
    await sleep(150);
    expect(offeredFor(res.body.tripId)).toHaveLength(3);
    expect(res.body.dispatch).toMatchObject({ strategy: 'h3' });
  });

  itDb('scheduled trips keep reaching every online captain (DISPATCH_SCHEDULED_MODE=broadcast)', async () => {
    const res = await requestTrip({ isScheduled: true, tripTime: Date.now() + 3 * 60 * 60_000 });
    expect(offeredFor(res.tripId)).toEqual(CAPTAINS);
    expect(eventsOf(rider2, 'trip:new', res.tripId)).toHaveLength(0);
  });
});

describe('DISPATCH_STRATEGY=legacy keeps today’s behaviour', () => {
  itDb('every online captain receives trip:new and rider:request_trip', async () => {
    process.env.DISPATCH_STRATEGY = 'legacy';
    const srv = await startServer();
    const sockets: TestSocket[] = [];
    try {
      for (const c of ['cap3', 'cap6']) {
        const s = await connect(srv.url, { token: token(c, 'driver') });
        sockets.push(s);
        await call(s, 'user:identify', { role: 'driver' });
      }
      const rider = await connect(srv.url, { token: token('rider2', 'user') });
      sockets.push(rider);
      const res = await call(rider, 'rider:request_trip', { riderId: 'rider2', pickup: { lat: P[0], lng: P[1] }, dropoff: { lat: P[0] + 0.05, lng: P[1] } });
      expect(res.success).toBe(true);
      await sleep(150);
      for (const s of sockets.slice(0, 2)) {
        expect(s.events.filter((e) => e.ev === 'trip:new' && e.p.tripId === res.tripId)).toHaveLength(1);
        expect(s.events.filter((e) => e.ev === 'rider:request_trip' && e.p.tripId === res.tripId)).toHaveLength(1);
      }
      expect(res.dispatch).toBeUndefined();
      expect(res).toHaveProperty('searchRadiusKm');
    } finally {
      sockets.forEach((s) => s.disconnect());
      await stopServer(srv);
      process.env.DISPATCH_STRATEGY = 'h3';
    }
  });
});
