/**
 * HTTP trip / driver routes: authentication, role and ownership checks, and
 * the server-side fare. Real passport JWT strategy and route middleware.
 */
import request from 'supertest';
import mongoose from 'mongoose';
import { Trip } from '../../src/models/TripModel';
import UserModel from '../../src/models/userModel';
import {
  bearer,
  connectDb,
  expiredToken,
  makeTrip,
  oldToken,
  seed,
  startServer,
  token,
  wrongSecretToken,
  type TestServer,
} from './helpers';
import { itInfra } from '../support/infra';
import { dropTestDatabase } from '../support/safety';

let db = false;
let srv: TestServer;

beforeAll(async () => {
  db = await connectDb();
  if (!db) return;
  await seed();
  srv = await startServer();
});
afterAll(async () => {
  if (srv) await srv.close();
  if (db) await dropTestDatabase(mongoose.connection);
  await mongoose.disconnect();
});

const t = (name: string, fn: () => Promise<void>) => itInfra(['mongo'], name, fn);

const api = () => request(srv.app);
const accept = (tripId: string, as?: string, driverId = as, amount = 50) => {
  const r = api().post('/api/trips/accept').send({ tripId, driverId, riderId: 'rider1', amount });
  return as ? r.set(bearer(token(as))) : r;
};

describe('authentication on trip mutations', () => {
  t('unauthenticated trip acceptance is refused and the trip is unchanged', async () => {
    const trip = await makeTrip();
    const res = await accept(String(trip._id));
    expect(res.status).toBe(401);
    const after = await Trip.findById(trip._id).lean();
    expect(after?.driverId).toBeUndefined();
    expect(after?.status).toBe('requested');
  });

  t('invalid, malformed, expired, revoked and disabled credentials are refused', async () => {
    const trip = await makeTrip();
    const body = { tripId: String(trip._id), driverId: 'cap1', riderId: 'rider1', amount: 50 };
    const send = (auth: string) => api().post('/api/trips/accept').set({ Authorization: auth }).send(body);
    expect((await send(`Bearer ${wrongSecretToken('cap1')}`)).status).toBe(401);
    expect((await send('Bearer not.a.jwt')).status).toBe(401);
    expect((await send(token('cap1'))).status).toBe(401); // missing "Bearer "
    expect((await send(`Bearer ${expiredToken('cap1')}`)).status).toBe(401);

    await UserModel.updateOne({ userID: 'cap1' }, { $set: { tokensRevokedAt: new Date(Date.now() - 30_000) } });
    expect((await send(`Bearer ${oldToken('cap1', 120)}`)).status).toBe(401); // issued before revocation
    await UserModel.updateOne({ userID: 'cap1' }, { $set: { tokensRevokedAt: null } });

    const disabled = await api()
      .post('/api/trips/update')
      .set(bearer(token('disabled1')))
      .send({ tripId: String(trip._id), status: 'cancelled' });
    expect(disabled.status).toBe(401);
    expect((await Trip.findById(trip._id).lean())?.status).toBe('requested');
  });

  t('a token whose id does not match the account is refused', async () => {
    const trip = await makeTrip();
    // email of cap1 but id of cap2
    const forged = token('cap1', 'driver', { id: 'cap2' });
    const res = await api()
      .post('/api/trips/accept')
      .set(bearer(forged))
      .send({ tripId: String(trip._id), driverId: 'cap2', riderId: 'rider1', amount: 50 });
    expect(res.status).toBe(401);
  });
});

describe('authorization on trip mutations', () => {
  t('valid captain accepts; a second captain cannot take or overwrite the trip', async () => {
    const trip = await makeTrip();
    const ok = await accept(String(trip._id), 'cap1');
    expect(ok.status).toBe(200);
    expect(ok.body.trip).toMatchObject({ driverId: 'cap1', status: 'accepted', fare: 50 });
    const steal = await accept(String(trip._id), 'cap2');
    expect([400, 409]).toContain(steal.status); // 400 = existing "cannot be accepted in current status"
    expect((await Trip.findById(trip._id).lean())?.driverId).toBe('cap1');
  });

  t('two captains accepting the same trip at once: exactly one wins (was last-write-wins)', async () => {
    for (let i = 0; i < 10; i++) {
      const trip = await makeTrip();
      const [a, b] = await Promise.all([accept(String(trip._id), 'cap1'), accept(String(trip._id), 'cap2')]);
      expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
      const winner = a.status === 200 ? 'cap1' : 'cap2';
      expect((await Trip.findById(trip._id).lean())?.driverId).toBe(winner);
      await Trip.updateMany({ driverId: { $in: ['cap1', 'cap2'] }, status: 'accepted' }, { $set: { status: 'completed' } });
    }
  });

  t('a captain cannot accept on behalf of another captain (impersonation)', async () => {
    const trip = await makeTrip();
    const res = await accept(String(trip._id), 'cap2', 'cap1');
    expect(res.status).toBe(403);
    expect((await Trip.findById(trip._id).lean())?.driverId).toBeUndefined();
  });

  t('a customer cannot accept trips or set captain-only statuses', async () => {
    const trip = await makeTrip();
    expect((await accept(String(trip._id), 'rider1')).status).toBe(403);
    const accepted = await makeTrip({ driverId: 'cap1', status: 'accepted', fare: 40 });
    for (const status of ['accepted', 'driver_on_the_way', 'driver_arrived', 'running', 'completed']) {
      const res = await api().post('/api/trips/update').set(bearer(token('rider1'))).send({ tripId: String(accepted._id), status });
      expect(res.status).toBe(403);
    }
    expect((await Trip.findById(accepted._id).lean())?.status).toBe('accepted');
    // the rider may still cancel their own trip (unchanged behaviour)
    const cancel = await api().post('/api/trips/update').set(bearer(token('rider1'))).send({ tripId: String(accepted._id), status: 'cancelled' });
    expect(cancel.status).toBe(200);
  });

  t("a captain cannot modify another captain's trip", async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 40 });
    const upd = await api().post('/api/trips/update').set(bearer(token('cap2'))).send({ tripId: String(trip._id), status: 'driver_arrived' });
    expect(upd.status).toBe(403);
    const done = await api().post('/api/trips/complete').set(bearer(token('cap2'))).send({ tripId: String(trip._id) });
    expect(done.status).toBe(403);
    expect((await Trip.findById(trip._id).lean())?.status).toBe('running');
    const own = await api().post('/api/trips/update').set(bearer(token('cap1'))).send({ tripId: String(trip._id), status: 'driver_arrived' });
    expect(own.status).toBe(200);
  });

  t('negotiating as another user or as a driver without a driver account is refused', async () => {
    const trip = await makeTrip();
    const imp = await api().post('/api/trips/negotiate').set(bearer(token('cap2'))).send({ tripId: String(trip._id), from: 'driver', amount: 30, userId: 'cap1' });
    expect(imp.status).toBe(403);
    const rider = await api().post('/api/trips/negotiate').set(bearer(token('rider2'))).send({ tripId: String(trip._id), from: 'driver', amount: 30, userId: 'rider2' });
    expect(rider.status).toBe(403);
  });

  t('requesting a trip for another rider is refused', async () => {
    const res = await api()
      .post('/api/riders/request-trip')
      .set(bearer(token('rider2')))
      .send({ riderId: 'rider1', pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1.1, lng: 1.1 } });
    expect(res.status).toBe(403);
  });

  t('driver online/location only for yourself and only for driver accounts', async () => {
    expect((await api().post('/api/drivers/online').send({ driverId: 'cap1', lat: 1, lng: 1 })).status).toBe(401);
    expect((await api().post('/api/drivers/online').set(bearer(token('cap2'))).send({ driverId: 'cap1', lat: 1, lng: 1 })).status).toBe(403);
    expect((await api().post('/api/drivers/online').set(bearer(token('rider1'))).send({ driverId: 'rider1', lat: 1, lng: 1 })).status).toBe(403);
    expect((await api().post('/api/drivers/online').set(bearer(token('cap1'))).send({ driverId: 'cap1', lat: 1, lng: 1 })).status).toBe(200);
  });
});

describe('server-side fare on completion', () => {
  t('a captain cannot complete with an arbitrary fare; the agreed fare is applied', async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 40 });
    const cheat = await api().post('/api/trips/complete').set(bearer(token('cap1'))).send({ tripId: String(trip._id), fare: 9999 });
    expect(cheat.status).toBe(409);
    expect(cheat.body).toMatchObject({ code: 'FARE_MISMATCH', agreedFare: 40 });
    expect((await Trip.findById(trip._id).lean())).toMatchObject({ status: 'running', fare: 40 });

    const legacy = await api().post('/api/trips/complete').set(bearer(token('cap1'))).send({ tripId: String(trip._id), fare: 40 });
    expect(legacy.status).toBe(200);
    expect(legacy.body.trip).toMatchObject({ status: 'completed', fare: 40 });
  });

  t('completing without a fare uses the agreed fare; completing twice is refused', async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'driver_arrived', fare: 25 });
    const res = await api().post('/api/trips/complete').set(bearer(token('cap1'))).send({ tripId: String(trip._id) });
    expect(res.status).toBe(200);
    expect(res.body.trip.fare).toBe(25);
    const again = await api().post('/api/trips/complete').set(bearer(token('cap1'))).send({ tripId: String(trip._id) });
    expect(again.status).toBe(409);
  });

  t('a customer cannot complete a trip or set its fare', async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 40 });
    const res = await api().post('/api/trips/complete').set(bearer(token('rider1'))).send({ tripId: String(trip._id), fare: 1 });
    expect(res.status).toBe(403);
    expect((await Trip.findById(trip._id).lean())?.fare).toBe(40);
  });

  t('an admin override needs a reason and is recorded', async () => {
    const trip = await makeTrip({ driverId: 'cap1', status: 'running', fare: 40 });
    const noReason = await api().post('/api/trips/complete').set(bearer(token('admin1'))).send({ tripId: String(trip._id), fare: 35 });
    expect(noReason.status).toBe(400);
    const ok = await api()
      .post('/api/trips/complete')
      .set(bearer(token('admin1')))
      .send({ tripId: String(trip._id), fare: 35, fareOverrideReason: 'discount: customer complaint #12' });
    expect(ok.status).toBe(200);
    const after = await Trip.findById(trip._id).lean();
    expect(after).toMatchObject({ status: 'completed', fare: 35 });
    expect(after?.fareOverride).toMatchObject({ amount: 35, previousFare: 40, by: 'admin1', reason: 'discount: customer complaint #12' });
  });
});

describe('administrative and sensitive endpoints', () => {
  t('trip deletion requires an admin', async () => {
    const trip = await makeTrip();
    const path = `/api/trips/delete/${trip._id}`;
    expect((await api().delete(path)).status).toBe(401);
    expect((await api().delete(path).set(bearer(token('rider1')))).status).toBe(403);
    expect((await api().delete(path).set(bearer(token('cap1')))).status).toBe(403);
    expect(await Trip.exists({ _id: trip._id })).toBeTruthy();
    expect((await api().delete(path).set(bearer(token('admin1')))).status).toBe(200);
    expect(await Trip.exists({ _id: trip._id })).toBeNull();
  });

  t('account status and user deletion are protected', async () => {
    expect((await api().post('/api/userstatus/rider2').send({ active: false })).status).toBe(401);
    expect((await api().post('/api/userstatus/rider2').set(bearer(token('rider1'))).send({ active: false })).status).toBe(403);
    expect((await UserModel.findOne({ userID: 'rider2' }).lean())?.active).toBe(true);
    expect((await api().delete('/api/user/rider2')).status).toBe(401);
    expect((await api().delete('/api/user/rider2').set(bearer(token('rider1')))).status).toBe(403);
    expect(await UserModel.exists({ userID: 'rider2' })).toBeTruthy();
  });

  t('trip lists are scoped to the owner or an admin', async () => {
    expect((await api().get('/api/trips/rider/rider1')).status).toBe(401);
    expect((await api().get('/api/trips/rider/rider1').set(bearer(token('rider2')))).status).toBe(403);
    expect((await api().get('/api/trips/rider/rider1').set(bearer(token('rider1')))).status).toBe(200);
    expect((await api().get('/api/trips/rider/rider1').set(bearer(token('admin1')))).status).toBe(200);
    expect((await api().get('/api/trips/driver/cap1').set(bearer(token('cap2')))).status).toBe(403);
    expect((await api().get('/api/alltrips').set(bearer(token('cap1')))).status).toBe(403);
    expect((await api().get('/api/alltrips').set(bearer(token('admin1')))).status).toBe(200);
    expect((await api().get('/api/trips/all').set(bearer(token('rider1')))).status).toBe(403);
    expect((await api().get('/api/trips/all').set(bearer(token('cap1')))).status).toBe(200);
  });

  t('TRIP_READ_AUTH=log serves anonymous reads but never anonymous mutations', async () => {
    process.env.TRIP_READ_AUTH = 'log';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect((await api().get('/api/alltrips')).status).toBe(200);
      // a token is still checked in log mode
      expect((await api().get('/api/alltrips').set(bearer(token('cap1')))).status).toBe(403);
      const trip = await makeTrip();
      expect((await api().delete(`/api/trips/delete/${trip._id}`)).status).toBe(401);
      expect((await accept(String(trip._id))).status).toBe(401);
    } finally {
      delete process.env.TRIP_READ_AUTH;
      warn.mockRestore();
    }
  });
});
