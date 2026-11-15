/**
 * Socket.IO identity and authorization: handshake tokens, user:identify,
 * impersonation, room subscriptions, captain-only actions, fares, duplicate
 * connections, reconnection and mid-session revocation / expiry.
 * Real setupSocket handlers and MongoDB; no auth mocking.
 */
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';
import {
  call,
  connect,
  connectDb,
  expiredToken,
  makeTrip,
  oldToken,
  SECRET,
  seed,
  sleep,
  startServer,
  token,
  USERS,
  wrongSecretToken,
  type TestServer,
  type TestSocket,
} from './helpers';
import { itInfra } from '../support/infra';
import { dropTestDatabase } from '../support/safety';

let db = false;
let srv: TestServer;
const open: TestSocket[] = [];
const conn = async (opts: { token?: string } = {}) => {
  const s = await connect(srv.url, opts);
  open.push(s);
  return s;
};
const as = (id: string) => conn({ token: token(id) });
const connectError = (opts: { token?: string }) =>
  connect(srv.url, opts).then(
    (s) => {
      s.disconnect();
      throw new Error('expected connect_error');
    },
    (err: any) => err,
  );

beforeAll(async () => {
  db = await connectDb();
  if (!db) return;
  await seed();
  srv = await startServer();
});
afterEach(async () => {
  open.splice(0).forEach((s) => s.disconnect());
  await sleep(50);
});
afterAll(async () => {
  if (srv) await srv.close();
  if (db) await dropTestDatabase(mongoose.connection);
  await mongoose.disconnect();
});

const t = (name: string, fn: () => Promise<void>, timeout?: number) => itInfra(['mongo'], name, fn, timeout);

describe('handshake authentication', () => {
  t('valid captain token: identity bound, captain actions allowed', async () => {
    const s = await as('cap1');
    expect(await call(s, 'user:identify', { role: 'driver' })).toMatchObject({ success: true, userId: 'cap1' });
    const trip = await makeTrip();
    const res = await call(s, 'trip:accept', { tripId: String(trip._id), driverId: 'cap1', riderId: 'rider1', amount: 30 });
    expect(res).toMatchObject({ success: true, trip: { driverId: 'cap1' } });
    await Trip.updateOne({ _id: trip._id }, { $set: { status: 'completed' } });
  });

  t('valid customer token: can request a trip for themselves', async () => {
    const s = await as('rider1');
    const res = await call(s, 'rider:request_trip', { riderId: 'rider1', pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1.1, lng: 1.1 } });
    expect(res.success).toBe(true);
    expect(res.trip.riderId).toBe('rider1');
  });

  t('invalid, malformed, expired, revoked and disabled tokens are refused at connect', async () => {
    const reasonOf = async (tok: string) => (await connectError({ token: tok })).data;
    expect(await reasonOf(wrongSecretToken('cap1'))).toMatchObject({ code: 'UNAUTHORIZED', reason: 'INVALID_TOKEN' });
    expect(await reasonOf('garbage')).toMatchObject({ code: 'UNAUTHORIZED', reason: 'INVALID_TOKEN' });
    expect(await reasonOf(expiredToken('cap1'))).toMatchObject({ code: 'UNAUTHORIZED', reason: 'TOKEN_EXPIRED' });
    expect(await reasonOf(token('disabled1'))).toMatchObject({ code: 'NOT_ALLOWED', reason: 'ACCOUNT_DISABLED' });
    expect(await reasonOf(jwt.sign({ id: 'ghost', email: 'ghost@x', name: 'g', role: 'user' }, SECRET))).toMatchObject({ reason: 'USER_NOT_FOUND' });
    await UserModel.updateOne({ userID: 'rider2' }, { $set: { tokensRevokedAt: new Date(Date.now() - 30_000) } });
    try {
      expect(await reasonOf(oldToken('rider2', 120))).toMatchObject({ code: 'UNAUTHORIZED', reason: 'TOKEN_REVOKED' });
      const fresh = await as('rider2'); // a token issued after the revocation works
      expect(fresh.connected).toBe(true);
    } finally {
      await UserModel.updateOne({ userID: 'rider2' }, { $set: { tokensRevokedAt: null } });
    }
  });

  t('missing credentials: no identity, every mutation refused, legacy identify refused', async () => {
    const s = await conn();
    const trip = await makeTrip();
    expect(await call(s, 'trip:accept', { tripId: String(trip._id), driverId: 'cap1', riderId: 'rider1', amount: 30 })).toMatchObject({
      success: false,
      code: 'NOT_IDENTIFIED',
    });
    expect(await call(s, 'driver:location', { driverId: 'cap1', lat: 1, lng: 1 })).toMatchObject({ success: false, code: 'NOT_IDENTIFIED' });
    expect(await call(s, 'trip:join', { tripId: String(trip._id), userId: 'rider1', role: 'rider' })).toMatchObject({ success: false, code: 'NOT_IDENTIFIED' });
    // legacy identify by userId only (no token) is refused
    expect(await call(s, 'user:identify', { userId: 'cap1', role: 'driver' })).toMatchObject({
      success: false,
      code: 'UNAUTHORIZED',
      reason: 'TOKEN_MISSING',
    });
    expect((await Trip.findById(trip._id).lean())?.driverId).toBeUndefined();
  });

  t('legacy identify stays refused in production even with SOCKET_ALLOW_LEGACY_IDENTIFY=true', async () => {
    const env = process.env.NODE_ENV;
    process.env.SOCKET_ALLOW_LEGACY_IDENTIFY = 'true';
    process.env.NODE_ENV = 'production';
    try {
      const s = await conn();
      expect(await call(s, 'user:identify', { userId: 'cap1', role: 'driver' })).toMatchObject({ success: false, reason: 'TOKEN_MISSING' });
    } finally {
      process.env.NODE_ENV = env;
      delete process.env.SOCKET_ALLOW_LEGACY_IDENTIFY;
    }
  });

  t('SOCKET_REQUIRE_AUTH=true refuses a handshake without a token', async () => {
    process.env.SOCKET_REQUIRE_AUTH = 'true';
    try {
      expect((await connectError({})).data).toMatchObject({ code: 'UNAUTHORIZED', reason: 'TOKEN_MISSING' });
    } finally {
      delete process.env.SOCKET_REQUIRE_AUTH;
    }
  });

  t('an unidentified socket is disconnected after SOCKET_IDENTIFY_TIMEOUT_MS', async () => {
    process.env.SOCKET_IDENTIFY_TIMEOUT_MS = '200';
    try {
      const s = await conn();
      await sleep(500);
      expect(s.connected).toBe(false);
      expect(s.events.some((e) => e.ev === 'auth:error')).toBe(true);
    } finally {
      delete process.env.SOCKET_IDENTIFY_TIMEOUT_MS;
    }
  });
});

describe('user:identify v2 (token in the event)', () => {
  t('binds the identity from the token, not from the payload', async () => {
    const s = await conn();
    expect(await call(s, 'user:identify', { token: token('cap1'), role: 'driver' })).toMatchObject({ success: true, userId: 'cap1' });
    expect(await call(s, 'driver:online', { driverId: 'cap1', lat: 32.88, lng: 13.19 })).toMatchObject({ success: true });
  });

  t('refuses expired tokens and a userId that is not the token owner', async () => {
    const s = await conn();
    expect(await call(s, 'user:identify', { token: expiredToken('cap1') })).toMatchObject({ success: false, reason: 'TOKEN_EXPIRED' });
    expect(await call(s, 'user:identify', { token: token('cap2'), userId: 'cap1', role: 'driver' })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
  });

  t('a customer cannot identify as a driver to join the dispatch room', async () => {
    const s = await conn();
    expect(await call(s, 'user:identify', { token: token('rider1'), role: 'driver' })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
  });
});

describe('impersonation', () => {
  t('a token-authenticated socket cannot switch to or act as another user', async () => {
    const s = await as('cap2');
    expect(await call(s, 'user:identify', { userId: 'cap1', role: 'driver' })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(s, 'user:identify', { token: token('cap1') })).toMatchObject({ success: false, reason: 'IDENTITY_MISMATCH' });
    const trip = await makeTrip();
    expect(await call(s, 'trip:accept', { tripId: String(trip._id), driverId: 'cap1', riderId: 'rider1', amount: 30 })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
    expect(await call(s, 'driver:location', { driverId: 'cap1', lat: 1, lng: 1 })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(s, 'trip:negotiate', { tripId: String(trip._id), from: 'driver', amount: 20, userId: 'cap1' })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
    expect(await call(s, 'trip:cancel', { tripId: String(trip._id), riderId: 'rider1' })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect((await Trip.findById(trip._id).lean())).toMatchObject({ status: 'requested' });
  });
});

describe('room subscriptions', () => {
  t("a customer cannot join another customer's trip room", async () => {
    const trip = await makeTrip();
    const s = await as('rider2');
    expect(await call(s, 'trip:join', { tripId: String(trip._id), userId: 'rider2', role: 'rider' })).toMatchObject({ success: false });
  });

  t('a customer cannot join a trip room as a driver', async () => {
    const trip = await makeTrip({ riderId: 'rider2' });
    const s = await as('rider1');
    expect(await call(s, 'trip:join', { tripId: String(trip._id), userId: 'rider1', role: 'driver' })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
  });

  t("a captain cannot join another captain's trip or a closed unassigned trip", async () => {
    const assigned = await makeTrip({ driverId: 'cap1', status: 'accepted', fare: 10 });
    const cancelled = await makeTrip({ status: 'cancelled' });
    const open = await makeTrip();
    const s = await as('cap2');
    expect(await call(s, 'trip:join', { tripId: String(assigned._id), userId: 'cap2', role: 'driver' })).toMatchObject({ success: false });
    expect(await call(s, 'trip:join', { tripId: String(cancelled._id), userId: 'cap2', role: 'driver' })).toMatchObject({ success: false });
    // open trips can still be joined to negotiate (unchanged behaviour)
    expect(await call(s, 'trip:join', { tripId: String(open._id), userId: 'cap2', role: 'driver' })).toMatchObject({ success: true });
    await Trip.updateMany({ _id: { $in: [assigned._id] } }, { $set: { status: 'completed' } });
  });

  t('room events of a trip do not reach unauthorized sockets', async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'accepted', fare: 10 });
    const rider = await as('rider1');
    const outsider = await as('rider2');
    await call(rider, 'trip:join', { tripId: String(trip._id), userId: 'rider1', role: 'rider' });
    const cap = await as('cap1');
    await call(cap, 'trip:update', { tripId: String(trip._id), status: 'driver_on_the_way' });
    await sleep(100);
    expect(rider.events.some((e) => e.ev === 'trip:update')).toBe(true);
    expect(outsider.events.some((e) => e.ev === 'trip:update')).toBe(false);
    await Trip.updateOne({ _id: trip._id }, { $set: { status: 'completed' } });
  });
});

describe('captain-only actions and other captains', () => {
  t('a customer cannot accept, progress, start or complete a trip', async () => {
    const open = await makeTrip();
    const accepted = await makeTrip({ driverId: 'cap1', status: 'accepted', fare: 12 });
    const s = await as('rider1');
    expect(await call(s, 'trip:accept', { tripId: String(open._id), driverId: 'rider1', riderId: 'rider1', amount: 5 })).toMatchObject({
      success: false,
      code: 'NOT_ALLOWED',
    });
    for (const status of ['accepted', 'driver_on_the_way', 'driver_arrived', 'running', 'completed'])
      expect(await call(s, 'trip:update', { tripId: String(accepted._id), status })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(s, 'trip:start', { tripId: String(accepted._id), driverId: 'rider1', riderId: 'rider1', lat: 1, lng: 1 })).toMatchObject({
      success: false,
    });
    expect(await call(s, 'trip:completed', { tripId: String(accepted._id) })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect((await Trip.findById(accepted._id).lean())?.status).toBe('accepted');
    await Trip.updateOne({ _id: accepted._id }, { $set: { status: 'completed' } });
  });

  t("a captain cannot modify another captain's trip", async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 12 });
    const s = await as('cap2');
    expect(await call(s, 'trip:update', { tripId: String(trip._id), status: 'driver_arrived' })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(s, 'trip:completed', { tripId: String(trip._id) })).toMatchObject({ success: false, code: 'NOT_ALLOWED' });
    expect(await call(s, 'trip:location', { tripId: String(trip._id), driverId: 'cap2', lat: 1, lng: 1 })).toMatchObject({ success: false });
    expect((await Trip.findById(trip._id).lean())?.status).toBe('running');
    await Trip.updateOne({ _id: trip._id }, { $set: { status: 'completed' } });
  });

  t('trip:completed ignores a client-supplied fare (agreed fare is kept)', async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 33 });
    const s = await as('cap1');
    const res = await call(s, 'trip:completed', { tripId: String(trip._id), fare: 9999 });
    expect(res).toMatchObject({ success: true, trip: { status: 'completed', fare: 33 } });
  });
});

describe('duplicate connections, reconnection and mid-session changes', () => {
  t('two sockets of the same captain are both authenticated and independent', async () => {
    const a = await as('cap1');
    const b = await as('cap1');
    expect(await call(a, 'user:identify', { role: 'driver' })).toMatchObject({ success: true, userId: 'cap1' });
    expect(await call(b, 'user:identify', { role: 'driver' })).toMatchObject({ success: true, userId: 'cap1' });
    a.disconnect();
    await sleep(50);
    expect(await call(b, 'driver:online', { driverId: 'cap1', lat: 32.88, lng: 13.19 })).toMatchObject({ success: true });
    // reconnect with the same token: authenticated again, no identify needed
    const c = await as('cap1');
    expect(await call(c, 'driver:location', { driverId: 'cap1', lat: 32.8801, lng: 13.19 })).toMatchObject({ success: true });
  });

  t('revoking tokens disconnects an open socket on its next event and blocks reconnecting', async () => {
    process.env.SOCKET_REVALIDATE_MS = '0';
    const tok = oldToken('rider2', 5);
    const s = await conn({ token: tok });
    try {
      expect((await call(s, 'user:identify', {})).success).toBe(true);
      await UserModel.updateOne({ userID: 'rider2' }, { $set: { tokensRevokedAt: new Date() } });
      expect(await call(s, 'rider:request_trip', { riderId: 'rider2', pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1.1, lng: 1.1 } })).toMatchObject({
        success: false,
        reason: 'TOKEN_REVOKED',
      });
      await sleep(100);
      expect(s.connected).toBe(false);
      expect((await connectError({ token: tok })).data).toMatchObject({ reason: 'TOKEN_REVOKED' });
    } finally {
      delete process.env.SOCKET_REVALIDATE_MS;
      await UserModel.updateOne({ userID: 'rider2' }, { $set: { tokensRevokedAt: null } });
    }
  });

  t('disabling an account cuts off its open socket', async () => {
    process.env.SOCKET_REVALIDATE_MS = '0';
    const s = await as('rider2');
    try {
      await UserModel.updateOne({ userID: 'rider2' }, { $set: { active: false } });
      expect(await call(s, 'trip:leave', { userId: 'rider2' })).toMatchObject({ success: false, reason: 'ACCOUNT_DISABLED' });
      await sleep(100);
      expect(s.connected).toBe(false);
    } finally {
      delete process.env.SOCKET_REVALIDATE_MS;
      await UserModel.updateOne({ userID: 'rider2' }, { $set: { active: true } });
    }
  });

  t('a token that expires during the connection is refused on the next event', async () => {
    const short = jwt.sign({ id: 'rider1', email: 'rider1@test.local', name: 'r', role: USERS.rider1, exp: Math.floor(Date.now() / 1000) + 2 }, SECRET);
    const s = await conn({ token: short });
    expect((await call(s, 'user:identify', {})).success).toBe(true);
    await sleep(2300);
    expect(await call(s, 'trip:leave', { userId: 'rider1' })).toMatchObject({ success: false, reason: 'TOKEN_EXPIRED' });
    await sleep(100);
    expect(s.connected).toBe(false);
  }, 10_000);
});
