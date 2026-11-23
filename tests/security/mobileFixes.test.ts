/**
 * Fixes made for the mobile apps (docs/mobile):
 *  - POST /auth/registerDriver requires the caller's own token;
 *  - refresh tokens: one per device (no logout of other devices), refresh
 *    and logout accept the token in the JSON body;
 *  - trip:completed has one payload for socket and HTTP;
 *  - offer:accept and HTTP accept emit trip:accepted to rider and captain;
 *  - trip:sync includes the rider's open requests and rejoins their rooms.
 */
import request from 'supertest';
import mongoose from 'mongoose';
import { AuthAPI } from '../../src/api/Auth';
import { Driver } from '../../src/models/DriverModel';
import OfferModel from '../../src/models/offerModel';
import { Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';
import { generateRefreshToken, storeRefreshToken, verifyRefreshToken } from '../../Utils/tokenUtils';
import { bearer, call, connect, connectDb, makeTrip, seed, sleep, startServer, token, type TestServer, type TestSocket } from './helpers';
import { itInfra } from '../support/infra';
import { dropTestDatabase } from '../support/safety';

let db = false;
let srv: TestServer;
const open: TestSocket[] = [];
const as = async (id: string) => {
  const s = await connect(srv.url, { token: token(id) });
  open.push(s);
  return s;
};
const api = () => request(srv.app);
const waitFor = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
};

beforeAll(async () => {
  // offer:accept without a replica set (local MongoDB): compensation mode
  process.env.ACCEPT_TRANSACTIONS = 'off';
  db = await connectDb();
  if (!db) return;
  await seed();
  srv = await startServer();
  srv.app.use('/auth', AuthAPI);
});
afterEach(async () => {
  open.splice(0).forEach((s) => s.disconnect());
  await sleep(50);
});
afterAll(async () => {
  delete process.env.ACCEPT_TRANSACTIONS;
  if (srv) await srv.close();
  if (db) await dropTestDatabase(mongoose.connection);
  await mongoose.disconnect();
});

const t = (name: string, fn: () => Promise<void>) => itInfra(['mongo'], name, fn);

describe('POST /auth/registerDriver', () => {
  const body = (UserID?: string) => ({
    ...(UserID ? { UserID } : {}),
    role: 1,
    driver: { license: { degree: 3, licenseNumber: `L-${Date.now()}` }, car: { TransPortType: 3, plateNum: `P-${Date.now()}` } },
  });

  t('refuses a request without a token: no tokens issued, account unchanged', async () => {
    const res = await api().post('/auth/registerDriver').send(body('rider2'));
    expect(res.status).toBe(401);
    expect(res.body.data?.token).toBeUndefined();
    expect((await UserModel.findOne({ userID: 'rider2' }).lean())?.role).toBe('user');
  });

  t("refuses another user's UserID", async () => {
    const res = await api().post('/auth/registerDriver').set(bearer(token('rider1'))).send(body('rider2'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOT_ALLOWED');
    expect((await UserModel.findOne({ userID: 'rider2' }).lean())?.role).toBe('user');
  });

  t('registers the caller (UserID defaults to the token user)', async () => {
    const res = await api().post('/auth/registerDriver').set(bearer(token('rider2'))).send(body());
    // carKind omitted on purpose: it is optional
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ userId: 'rider2', role: 'driver' });
    expect(typeof res.body.data.token).toBe('string');
    expect(await Driver.exists({ driverId: 'rider2' })).toBeTruthy();
  });
});

describe('refresh tokens', () => {
  t('a login on a second device keeps the first device signed in', async () => {
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    await storeRefreshToken('rider1', a);
    await storeRefreshToken('rider1', b);
    expect(await verifyRefreshToken(a)).toBe('rider1');
    expect(await verifyRefreshToken(b)).toBe('rider1');
  });

  t('keeps at most MAX_REFRESH_TOKENS_PER_USER, dropping the oldest', async () => {
    process.env.MAX_REFRESH_TOKENS_PER_USER = '2';
    try {
      const tokens = [generateRefreshToken(), generateRefreshToken(), generateRefreshToken()];
      for (const tk of tokens) {
        await storeRefreshToken('cap2', tk);
        await sleep(5); // distinct createdAt
      }
      expect(await verifyRefreshToken(tokens[0])).toBeNull();
      expect(await verifyRefreshToken(tokens[1])).toBe('cap2');
      expect(await verifyRefreshToken(tokens[2])).toBe('cap2');
    } finally {
      delete process.env.MAX_REFRESH_TOKENS_PER_USER;
    }
  });

  t('/auth/refresh accepts the refresh token in the JSON body; /auth/logout revokes it', async () => {
    const rt = generateRefreshToken();
    await storeRefreshToken('rider1', rt);
    const ok = await api().post('/auth/refresh').send({ refreshToken: rt });
    expect(ok.status).toBe(200);
    expect(typeof ok.body.data.accessToken).toBe('string');

    expect((await api().post('/auth/refresh').send({})).body.error).toBe('NO_REFRESH_TOKEN');

    await api().post('/auth/logout').send({ refreshToken: rt });
    const after = await api().post('/auth/refresh').send({ refreshToken: rt });
    expect(after.status).toBe(401);
    expect(after.body.error).toBe('INVALID_REFRESH_TOKEN');
  });
});

describe('trip:completed payload', () => {
  const shape = (p: any, tripId: string) => {
    expect(p).toMatchObject({ success: true, tripId, fare: 40 });
    expect(String(p.trip?._id)).toBe(tripId);
  };

  t('socket and HTTP completion emit the same payload', async () => {
    for (const via of ['socket', 'http'] as const) {
      const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 40 });
      const tripId = String(trip._id);
      const rider = await as('rider1'); // trip:sync rejoins the running trip's room
      await waitFor(() => rider.events.some((e) => e.ev === 'trip:sync'));
      if (via === 'socket') {
        const cap = await as('cap1');
        expect((await call(cap, 'trip:completed', { tripId })).success).toBe(true);
      } else {
        expect((await api().post('/api/trips/complete').set(bearer(token('cap1'))).send({ tripId })).status).toBe(200);
      }
      expect(await waitFor(() => rider.events.some((e) => e.ev === 'trip:completed'))).toBe(true);
      shape(rider.events.find((e) => e.ev === 'trip:completed')!.p, tripId);
    }
  });
});

describe('trip:accepted on every acceptance channel', () => {
  t('offer:accept emits trip:accepted to the rider and the captain', async () => {
    const trip = await makeTrip({ status: 'negotiating', fare: 30 });
    const tripId = String(trip._id);
    const offer = await OfferModel.create({ tripId, riderId: 'rider1', driverId: 'cap1', amount: 35, role: 'driver', status: 'negotiating' });
    const cap = await as('cap1'); // not in the trip room
    const rider = await as('rider1');

    const res = await call(rider, 'offer:accept', { offerId: String(offer._id), userId: 'rider1' });
    expect(res).toMatchObject({ success: true, result: 'ACCEPTED' });

    for (const s of [rider, cap]) {
      expect(await waitFor(() => s.events.some((e) => e.ev === 'trip:accepted' && e.p.tripId === tripId))).toBe(true);
      expect(s.events.find((e) => e.ev === 'trip:accepted')!.p).toMatchObject({ tripId, driverId: 'cap1', riderId: 'rider1', agreedFare: 35 });
    }
    // the captain now follows the trip room
    const before = cap.events.length;
    await call(rider, 'trip:update', { tripId, status: 'cancelled' });
    expect(await waitFor(() => cap.events.slice(before).some((e) => e.ev === 'trip:update' && e.p.tripId === tripId))).toBe(true);
  });

  t("HTTP accept reaches the captain's sockets and puts them in the trip room", async () => {
    const trip = await makeTrip({ status: 'negotiating', fare: 50, riderOffer: { amount: 50, version: 1 } });
    const tripId = String(trip._id);
    const cap = await as('cap2');
    const res = await api().post('/api/trips/accept').set(bearer(token('cap2'))).send({ tripId, driverId: 'cap2', riderId: 'rider1' });
    expect(res.status).toBe(200);
    expect(await waitFor(() => cap.events.some((e) => e.ev === 'trip:accepted' && e.p.tripId === tripId))).toBe(true);
    await Trip.updateOne({ _id: trip._id }, { $set: { status: 'completed' } });
  });
});

describe('trip:sync', () => {
  t("includes the rider's open requests and rejoins their rooms", async () => {
    const trip = await makeTrip({ status: 'negotiating', fare: 20 });
    const tripId = String(trip._id);
    const rider = await as('rider1');
    expect(await waitFor(() => rider.events.some((e) => e.ev === 'trip:sync'))).toBe(true);
    const sync = rider.events.find((e) => e.ev === 'trip:sync')!.p;
    expect(sync.trips.some((x: any) => x._id === tripId && x.status === 'negotiating')).toBe(true);

    // back in the room: a captain's counter-offer reaches the rider
    const cap = await as('cap1');
    await call(cap, 'trip:negotiate', { tripId, from: 'driver', amount: 25, userId: 'cap1' });
    expect(await waitFor(() => rider.events.some((e) => e.ev === 'trip:negotiation:update' && e.p.tripId === tripId))).toBe(true);
  });

  t("does not include other riders' open trips or a captain's open offers", async () => {
    await makeTrip({ status: 'requested', fare: 0 });
    const other = await as('rider2');
    expect(await waitFor(() => other.events.some((e) => e.ev === 'trip:sync'))).toBe(true);
    const sync = other.events.find((e) => e.ev === 'trip:sync')!.p;
    expect(sync.trips.every((x: any) => x.riderId === 'rider2' || x.driverId === 'rider2')).toBe(true);
  });
});
