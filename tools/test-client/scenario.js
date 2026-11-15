#!/usr/bin/env node
/**
 * Scripted end-to-end check of the backend over Socket.IO and HTTP, using
 * real accounts (one rider, one captain). Nothing is mocked.
 *
 *   node tools/test-client/scenario.js
 *
 * env:
 *   API_URL                 backend (default http://localhost:3001)
 *   RIDER_EMAIL / RIDER_PASSWORD      or RIDER_TOKEN
 *   CAPTAIN_EMAIL / CAPTAIN_PASSWORD  or CAPTAIN_TOKEN   (account role "driver")
 *   LAT / LNG               pickup (default 32.88, 13.19)
 *
 * Flow: login → connect both → captain online → rider requests a trip →
 * captain receives trip:new → accept → on the way → arrived → start →
 * 3 trip locations → complete, checking the rider sees each step. Then HTTP
 * checks: own trip list (200), anonymous accept (401), admin list as
 * captain (403). Exit code 0 = all checks passed.
 *
 * Creates one real trip. Run against a development/staging backend.
 */
const { io } = require('socket.io-client');

const API = (process.env.API_URL || 'http://localhost:3001').replace(/\/$/, '');
const LAT = Number(process.env.LAT || 32.88);
const LNG = Number(process.env.LNG || 13.19);
const WAIT_MS = 8000;

const results = [];
const ok = (name, detail = '') => {
  results.push({ name, pass: true });
  console.log(`  ✔ ${name}${detail ? `  ${detail}` : ''}`);
};
const fail = (name, detail = '') => {
  results.push({ name, pass: false });
  console.log(`  ✖ ${name}${detail ? `  ${detail}` : ''}`);
};
const check = (name, cond, detail) => (cond ? ok(name) : fail(name, detail));
const short = (v) => {
  const s = JSON.stringify(v);
  return s && s.length > 300 ? `${s.slice(0, 300)}…` : s;
};

const findToken = (o) => {
  if (!o || typeof o !== 'object') return null;
  if (typeof o.accessToken === 'string') return o.accessToken;
  if (typeof o.token === 'string') return o.token;
  for (const v of Object.values(o)) {
    const t = findToken(v);
    if (t) return t;
  }
  return null;
};
const jwtId = (t) => {
  try {
    return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).id;
  } catch {
    return null;
  }
};

const login = async (who) => {
  const token = process.env[`${who}_TOKEN`];
  if (token) return token.replace(/^Bearer\s+/i, '');
  const email = process.env[`${who}_EMAIL`];
  const password = process.env[`${who}_PASSWORD`];
  if (!email || !password) throw new Error(`set ${who}_EMAIL and ${who}_PASSWORD (or ${who}_TOKEN)`);
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  const t = findToken(body);
  if (!res.ok || !t) throw new Error(`${who} login failed (${res.status}): ${short(body)}`);
  return t;
};

const connect = (token, label) =>
  new Promise((resolve, reject) => {
    const s = io(API, { path: '/socket.io/', transports: ['websocket'], forceNew: true, reconnection: false, auth: { token } });
    s.events = [];
    s.onAny((ev, p) => s.events.push({ ev, p }));
    s.once('connect', () => resolve(s));
    s.once('connect_error', (e) => reject(new Error(`${label} connect_error: ${e.message} ${short(e.data)}`)));
  });

const call = (s, ev, data) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve({ timeout: true }), WAIT_MS);
    s.emit(ev, data, (ack) => {
      clearTimeout(t);
      resolve(ack);
    });
  });

const waitFor = async (s, ev, pred = () => true, ms = WAIT_MS) => {
  const end = Date.now() + ms;
  for (;;) {
    const hit = s.events.find((e) => e.ev === ev && pred(e.p));
    if (hit) return hit.p;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 50));
  }
};

const http = async (method, path, token, body) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};

(async () => {
  console.log(`Backend: ${API}`);
  const riderToken = await login('RIDER');
  const capToken = await login('CAPTAIN');
  const riderId = jwtId(riderToken);
  const capId = jwtId(capToken);
  console.log(`Rider ${riderId}, captain ${capId}\n\nSocket.IO`);

  const rider = await connect(riderToken, 'rider');
  const cap = await connect(capToken, 'captain');
  ok('both sockets connected with handshake tokens');

  check('rider identify', (await call(rider, 'user:identify', { role: 'rider' })).success, 'see ack');
  const ident = await call(cap, 'user:identify', { role: 'driver' });
  check('captain identify as driver', ident.success, short(ident));
  const online = await call(cap, 'driver:online', { driverId: capId, lat: LAT, lng: LNG });
  check('captain online', online.success, short(online));
  await call(cap, 'driver:location', { driverId: capId, lat: LAT + 0.0001, lng: LNG, ts: Date.now() });

  const req = await call(rider, 'rider:request_trip', {
    riderId,
    pickup: { lat: LAT, lng: LNG, address: 'scenario pickup' },
    dropoff: { lat: LAT + 0.02, lng: LNG + 0.01, address: 'scenario dropoff' },
    initialFare: 20,
    loadDescription: 'test-client scenario',
  });
  const tripId = req && (req.tripId || (req.trip && req.trip._id));
  if (!req || !req.success || !tripId) {
    fail('rider requests a trip', short(req));
    return finish(rider, cap);
  }
  ok('rider requests a trip', `trip ${tripId}${req.dispatch ? `, dispatch ${short(req.dispatch)}` : ''}`);

  const offer = await waitFor(cap, 'trip:new', (p) => p && p.tripId === tripId);
  check('captain receives trip:new', !!offer, 'not offered: captain too far, busy, or holds another offer');

  const accept = await call(cap, 'trip:accept', {
    tripId,
    driverId: capId,
    riderId,
    amount: (offer && offer.initialFare) || 20,
    offerVersion: offer ? offer.offerVersion : undefined,
    idempotencyKey: `scenario-${Date.now()}`,
  });
  check('captain accepts', accept.success, short(accept));
  if (!accept.success) return finish(rider, cap);
  check('rider sees trip:accepted', !!(await waitFor(rider, 'trip:accepted', (p) => p.tripId === tripId)));

  const retry = await call(cap, 'trip:accept', { tripId, driverId: capId, riderId, amount: (offer && offer.initialFare) || 20, offerVersion: offer ? offer.offerVersion : undefined });
  check('repeated accept by the winner is not an error', retry.success, short(retry));

  for (const status of ['driver_on_the_way', 'driver_arrived']) {
    const u = await call(cap, 'trip:update', { tripId, status });
    check(`status ${status}`, u.success, short(u));
  }
  check('rider sees trip:update', !!(await waitFor(rider, 'trip:update', (p) => p.tripId === tripId)));

  const start = await call(cap, 'trip:start', { tripId, driverId: capId, riderId, lat: LAT, lng: LNG });
  check('captain starts the trip', start.success, short(start));

  for (let i = 1; i <= 3; i++) {
    const l = await call(cap, 'trip:location', { tripId, driverId: capId, lat: LAT + i * 0.0003, lng: LNG, ts: Date.now() });
    if (!l.success) fail(`trip location ${i}`, short(l));
    await new Promise((r) => setTimeout(r, 1000));
  }
  check('rider receives trip:location:update', !!(await waitFor(rider, 'trip:location:update', (p) => p.tripId === tripId || (p.trip && p.trip._id === tripId))));

  const riderComplete = await call(rider, 'trip:completed', { tripId });
  check('rider cannot complete the trip', !riderComplete.success, short(riderComplete));
  const done = await call(cap, 'trip:completed', { tripId });
  check('captain completes the trip', done.success, short(done));
  check('rider sees trip:completed', !!(await waitFor(rider, 'trip:completed', (p) => (p.trip && p.trip._id === tripId) || p.tripId === tripId)));

  console.log('\nHTTP');
  const own = await http('GET', `/api/trips/rider/${riderId}?page=1&limit=5`, riderToken);
  check('rider reads own trips (200)', own.status === 200, `got ${own.status}`);
  const other = await http('GET', `/api/trips/rider/${riderId}?page=1&limit=5`, capToken);
  check("captain cannot read the rider's trips (403)", other.status === 403, `got ${other.status}`);
  const anon = await http('POST', '/api/trips/accept', null, { tripId, driverId: capId, riderId, amount: 20 });
  check('anonymous accept refused (401)', anon.status === 401, `got ${anon.status}`);
  const admin = await http('GET', '/api/alltrips?page=1&limit=5', capToken);
  check('admin list refused for a captain (403)', admin.status === 403, `got ${admin.status}`);

  await call(cap, 'driver:offline', { driverId: capId, lat: LAT, lng: LNG });
  finish(rider, cap);
})().catch((e) => {
  console.error(`\nScenario aborted: ${e.message}`);
  process.exit(2);
});

function finish(...sockets) {
  sockets.forEach((s) => s && s.disconnect());
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
