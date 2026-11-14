/**
 * End-to-end over Socket.IO with the real handlers (setupSocket), MongoDB and
 * Redis (when reachable; otherwise the in-memory store is used).
 * Skipped when MongoDB is not reachable.
 */
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import mongoose from 'mongoose';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import type { Server } from 'socket.io';
import { setupSocket } from '../../Utils/SocketIO';
import { Driver } from '../../src/models/DriverModel';
import { Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';
import { generateAccessToken } from '../../Utils/tokenUtils';
import type { LocationRuntime } from '../../src/location/runtime';
import { deleteByPrefix, offset, sleep, TEST_REDIS_URL, tryRedis, uniquePrefix } from './helpers';

// Per-process database: parallel runs (e.g. an IDE jest --watch) must not drop each other's data.
const DB_URI = process.env.TEST_DB_URI || `mongodb://127.0.0.1:27017/byatjo_jest_location_${process.pid}`;
const BASE: [number, number] = [32.88, 13.19];

let dbAvailable = false;
let redisPrefix: string | null = null;

beforeAll(async () => {
  try {
    await mongoose.connect(DB_URI, { serverSelectionTimeoutMS: 2000 });
    dbAvailable = true;
  } catch {
    // eslint-disable-next-line no-console
    console.warn(`MongoDB not reachable at ${DB_URI}; skipping location socket tests`);
  }
  const r = await tryRedis();
  if (r) {
    redisPrefix = uniquePrefix('sock');
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.LOCATION_KEY_PREFIX = redisPrefix;
    r.disconnect();
  }
});

afterAll(async () => {
  if (dbAvailable) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (redisPrefix) {
    const r = await tryRedis();
    if (r) {
      await deleteByPrefix(r, redisPrefix);
      r.disconnect();
    }
    delete process.env.REDIS_URL;
    delete process.env.LOCATION_KEY_PREFIX;
  }
});

const itDb = (name: string, fn: () => Promise<void>, timeout?: number) =>
  it(
    name,
    async () => {
      if (!dbAvailable) return;
      await fn();
    },
    timeout,
  );

type TestSocket = ClientSocket & { events: { ev: string; p: any }[] };

describe('location over sockets', () => {
  let httpServer: HttpServer;
  let io: Server;
  let url: string;
  let runtime: LocationRuntime;
  const sockets: ClientSocket[] = [];
  let tripId: string;

  const token = (userId: string, role: string) =>
    generateAccessToken({ id: userId, email: `${userId}@test.local`, name: userId, role });

  const connect = (userId: string, role: string) =>
    new Promise<TestSocket>((resolve, reject) => {
      const s = ioClient(url, {
        transports: ['websocket'],
        forceNew: true,
        auth: { token: token(userId, role) },
      }) as TestSocket;
      sockets.push(s);
      s.events = [];
      s.onAny((ev, p) => s.events.push({ ev, p }));
      s.on('connect_error', reject);
      s.on('connect', () => resolve(s));
    });

  const call = (s: ClientSocket, ev: string, data: any) => new Promise<any>((resolve) => s.emit(ev, data, resolve));
  const waitFor = async (pred: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred() && Date.now() < end) await sleep(20);
    return pred();
  };
  const indexed = async (id: string) =>
    (await runtime.service.findNearby({ lat: BASE[0], lng: BASE[1], radiusM: 3000, availableOnly: false, limit: 50 })).captains.some(
      (c) => c.captainId === id,
    );

  beforeAll(async () => {
    if (!dbAvailable) return;
    await mongoose.connection.dropDatabase();
    await Promise.all([Trip.init(), Driver.init(), UserModel.init()]);
    const user = (userID: string, role: string) => ({
      userID,
      role,
      active: true,
      isVerified: true,
      contactInfo: { email: { value: `${userID}@test.local`, verified: true } },
    });
    await UserModel.collection.insertMany([user('rider1', 'user'), user('cap1', 'driver'), user('cap2', 'driver')]);
    await Driver.create([{ driverId: 'cap1' }, { driverId: 'cap2' }]);
    const trip = await Trip.create({
      riderId: 'rider1',
      driverId: 'cap1',
      pickup: { lat: BASE[0], lng: BASE[1] },
      dropoff: { lat: BASE[0] + 0.02, lng: BASE[1] },
      status: 'running',
    });
    tripId = String(trip._id);

    const app = express();
    httpServer = createServer(app);
    io = setupSocket(httpServer, app);
    runtime = app.get('location');
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    sockets.splice(0).forEach((s) => s.disconnect());
    await sleep(100);
  });

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    if (io) await new Promise((r) => io.close(r));
  });

  itDb('uses the Redis store when Redis is reachable, else memory', async () => {
    // eslint-disable-next-line no-console
    console.log(`location store under test: ${runtime.store.kind}`);
    expect(runtime.store.kind).toBe(redisPrefix ? 'redis' : 'memory');
  });

  itDb('driver goes online, sends locations; no other client receives driver:location:update', async () => {
    const cap = await connect('cap1', 'driver');
    const rider = await connect('rider1', 'user');
    const on = await call(cap, 'driver:online', { driverId: 'cap1', lat: BASE[0], lng: BASE[1] });
    expect(on).toMatchObject({ success: true, driver: { driverId: 'cap1', online: true } });
    expect((await Driver.findOne({ driverId: 'cap1' }).lean())?.online).toBe(true);

    const [lat, lng] = offset(...BASE, 30, 0);
    const ack = await call(cap, 'driver:location', { driverId: 'cap1', lat, lng, ts: Date.now(), seq: 1 });
    expect(ack).toMatchObject({ success: true, driver: { driverId: 'cap1', lastLocation: { lat, lng } } });
    await sleep(100);
    expect(rider.events.filter((e) => e.ev === 'driver:location:update' || e.ev === 'driver:online')).toHaveLength(0);
    expect(await indexed('cap1')).toBe(true);
  });

  itDb('rejects spoofed, non-driver and invalid location updates', async () => {
    const cap2 = await connect('cap2', 'driver');
    const rider = await connect('rider1', 'user');
    expect(await call(cap2, 'driver:location', { driverId: 'cap1', lat: 1, lng: 1 })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
    expect(await call(rider, 'driver:location', { driverId: 'rider1', lat: 1, lng: 1 })).toMatchObject({
      success: false,
      error: 'User is not a driver',
    });
    await call(cap2, 'driver:online', { driverId: 'cap2', lat: BASE[0], lng: BASE[1] });
    expect(await call(cap2, 'driver:location', { driverId: 'cap2', lat: 123, lng: 1 })).toMatchObject({
      success: false,
      code: 'INVALID_COORDINATES',
    });
    expect(await call(cap2, 'driver:location', { driverId: 'cap2', lat: 'x', lng: 1 })).toMatchObject({ success: false });
    // cap2 is not the trip's driver
    expect(await call(cap2, 'trip:location', { driverId: 'cap2', tripId, lat: BASE[0], lng: BASE[1] })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
  });

  itDb('trip:location reaches the trip room with a slim payload; history is sampled', async () => {
    const cap = await connect('cap1', 'driver');
    const rider = await connect('rider1', 'user'); // token auth: auto-joins its active trip rooms (trip:sync)
    await waitFor(() => rider.events.some((e) => e.ev === 'trip:sync'));
    await call(cap, 'driver:online', { driverId: 'cap1', lat: BASE[0], lng: BASE[1] });
    for (let i = 1; i <= 4; i++) {
      const [lat, lng] = offset(...BASE, 10 * i, 0);
      const ack = await call(cap, 'trip:location', { driverId: 'cap1', tripId, lat, lng, ts: Date.now(), seq: i });
      expect(ack.success).toBe(true);
      await sleep(1000);
    }
    const updates = rider.events.filter((e) => e.ev === 'trip:location:update');
    expect(updates.length).toBeGreaterThanOrEqual(3);
    const p = updates[0].p;
    expect(p).toMatchObject({ tripId, driverId: 'cap1', trip: { _id: tripId, riderId: 'rider1', status: 'running' } });
    expect(p.trip.allLocations).toBeUndefined();
    await sleep(100);
    const trip = await Trip.findById(tripId).lean();
    expect(trip?.allLocations.length).toBe(1); // sampled every 10 s, not every packet
    expect(trip?.lastDriverLocation?.lat).toBeDefined();
  }, 20_000);

  itDb('disconnect keeps the captain indexed while another session lives; reconnect re-indexes', async () => {
    const a = await connect('cap2', 'driver');
    const b = await connect('cap2', 'driver');
    expect((await call(a, 'driver:online', { driverId: 'cap2', lat: BASE[0], lng: BASE[1] })).success).toBe(true);
    expect((await call(b, 'driver:location', { driverId: 'cap2', lat: BASE[0], lng: BASE[1] + 1e-5, ts: Date.now() })).success).toBe(true);
    expect(await indexed('cap2')).toBe(true);
    a.disconnect();
    await sleep(150);
    expect(await indexed('cap2')).toBe(true);
    b.disconnect();
    await sleep(150);
    expect(await indexed('cap2')).toBe(false);
    expect((await Driver.findOne({ driverId: 'cap2' }).lean())?.online).toBe(true); // still on duty
    const c = await connect('cap2', 'driver');
    expect((await call(c, 'driver:location', { driverId: 'cap2', lat: BASE[0], lng: BASE[1] + 2e-5, ts: Date.now() })).success).toBe(true);
    expect(await indexed('cap2')).toBe(true);
  });

  itDb('duplicate and out-of-order packets are acknowledged but ignored', async () => {
    const cap = await connect('cap1', 'driver');
    await call(cap, 'driver:online', { driverId: 'cap1', lat: BASE[0], lng: BASE[1] });
    const t = Date.now();
    expect((await call(cap, 'driver:location', { driverId: 'cap1', lat: BASE[0], lng: BASE[1], ts: t + 10, seq: 7 })).success).toBe(true);
    expect(await call(cap, 'driver:location', { driverId: 'cap1', lat: BASE[0], lng: BASE[1], ts: t + 10, seq: 7 })).toMatchObject({
      success: true,
      ignored: true,
      reason: 'DUPLICATE',
    });
    expect(await call(cap, 'driver:location', { driverId: 'cap1', lat: BASE[0], lng: BASE[1], ts: t + 5, seq: 6 })).toMatchObject({
      ignored: true,
      reason: 'STALE',
    });
  });

  itDb('snapshots reach MongoDB in a batched flush, and driver:offline removes from the index', async () => {
    const cap = await connect('cap1', 'driver');
    await call(cap, 'driver:online', { driverId: 'cap1', lat: BASE[0], lng: BASE[1] });
    const [lat, lng] = offset(...BASE, 20, 0); // 20 m in ~1 s: plausible
    await sleep(1100);
    await call(cap, 'driver:location', { driverId: 'cap1', lat, lng, ts: Date.now() });
    await runtime.service.persister.flush();
    const d = await Driver.findOne({ driverId: 'cap1' }).lean();
    expect(d?.lastLocation?.lat).toBeCloseTo(lat, 8);
    expect((await call(cap, 'driver:offline', { driverId: 'cap1', lat, lng })).success).toBe(true);
    expect(await indexed('cap1')).toBe(false);
    expect((await Driver.findOne({ driverId: 'cap1' }).lean())?.online).toBe(false);
    expect(await call(cap, 'driver:location', { driverId: 'cap1', lat, lng })).toMatchObject({ error: 'Driver not online' });
  }, 15_000);
});
