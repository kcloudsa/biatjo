/**
 * Socket.IO load benchmark for captain location updates.
 *
 *   npx ts-node --transpile-only bench/location/load.bench.ts
 *
 * env:
 *   CAPTAINS=2000        connected captain sockets
 *   ON_TRIP=200          captains sending trip:location (each with a connected rider)
 *   INTERVAL_MS=1000     GPS interval per captain
 *   DURATION_S=60        measured window (after WARMUP_S)
 *   WARMUP_S=10
 *   ROOT=<repo path>     code tree to benchmark (a worktree of HEAD gives the "before")
 *   BENCH_DB_URI         MongoDB (database is DROPPED), default mongodb://127.0.0.1:27017/byatjo_bench_location
 *   BENCH_REDIS_URL      Redis for the location store (db is FLUSHED), default redis://127.0.0.1:6379/13
 *   BENCH_OUT=<file>     write the JSON result
 *
 * Measures client-side ack latency (p50/p95/p99), acks by outcome, frames
 * received by clients, server CPU / RSS / heap / event-loop delay (reported by
 * the server process itself), Redis commands/s and MongoDB operations/s.
 */
import { fork } from 'child_process';
import path from 'path';
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { io as ioClient, type Socket } from 'socket.io-client';
import jwt from 'jsonwebtoken';
import { assertDisposableMongo, assertDisposableRedis } from '../../tests/support/safety';

const env = process.env;
const CAPTAINS = Number(env.CAPTAINS || 2000);
const ON_TRIP = Math.min(Number(env.ON_TRIP || 200), CAPTAINS);
const INTERVAL_MS = Number(env.INTERVAL_MS || 1000);
const DURATION_S = Number(env.DURATION_S || 60);
const WARMUP_S = Number(env.WARMUP_S || 10);
const ROOT = path.resolve(env.ROOT || path.join(__dirname, '..', '..'));
const DB_URI = env.BENCH_DB_URI || 'mongodb://127.0.0.1:27017/byatjo_bench_location';
const REDIS_URL = env.BENCH_REDIS_URL || 'redis://127.0.0.1:6379/13';
// Drops / flushes below: refuse anything but a local disposable target.
assertDisposableMongo(DB_URI);
assertDisposableRedis(REDIS_URL);
const SECRET = env.ACCESS_TOKEN_SECRET || 'access-secret';
const CENTER: [number, number] = [31.95, 35.91];
const ACK_TIMEOUT_MS = 5000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const offset = (lat: number, lng: number, n: number, e: number): [number, number] => [
  lat + n / 111_320,
  lng + e / (111_320 * Math.cos((lat * Math.PI) / 180)),
];
const pct = (xs: Float64Array, n: number, p: number) => {
  const s = Array.from(xs.subarray(0, n)).sort((a, b) => a - b);
  return n ? Math.round(s[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))] * 100) / 100 : 0;
};

const seed = async () => {
  const conn = await mongoose.createConnection(DB_URI).asPromise();
  await conn.dropDatabase();
  const users: any[] = [];
  const drivers: any[] = [];
  const trips: any[] = [];
  const user = (userID: string, role: string) => ({
    userID,
    role,
    active: true,
    isVerified: true,
    contactInfo: { email: { value: `${userID}@bench.local`, verified: true } },
  });
  for (let i = 0; i < CAPTAINS; i++) {
    users.push(user(`cap${i}`, 'driver'));
    drivers.push({ driverId: `cap${i}`, online: false, createdAt: new Date(), updatedAt: new Date() });
  }
  for (let i = 0; i < ON_TRIP; i++) {
    users.push(user(`rider${i}`, 'user'));
    trips.push({
      _id: new mongoose.Types.ObjectId(),
      riderId: `rider${i}`,
      driverId: `cap${i}`,
      pickup: { lat: CENTER[0], lng: CENTER[1] },
      dropoff: { lat: CENTER[0] + 0.05, lng: CENTER[1] },
      status: 'running',
      negotiations: [],
      allLocations: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  await conn.collection('users').insertMany(users);
  await conn.collection('users').createIndex({ userID: 1 }, { unique: true });
  await conn.collection('drivers').insertMany(drivers);
  await conn.collection('drivers').createIndex({ driverId: 1 }, { unique: true });
  await conn.collection('drivers').createIndex({ location: '2dsphere' });
  await conn.collection('trips').insertMany(trips);
  await conn.collection('trips').createIndex({ driverId: 1 });
  await conn.collection('trips').createIndex({ riderId: 1 });
  await conn.collection('trips').createIndex({ status: 1 });
  return { conn, tripIds: trips.map((t) => String(t._id)) };
};

const mongoOps = async (conn: mongoose.Connection) => {
  const s: any = await conn.db!.admin().command({ serverStatus: 1 });
  return s.opcounters as Record<string, number>;
};

const redisStats = async (r: Redis) => {
  const info = await r.info('stats');
  const m = /total_commands_processed:(\d+)/.exec(info);
  return Number(m?.[1] || 0);
};

const main = async () => {
  const { conn, tripIds } = await seed();
  const redis = new Redis(REDIS_URL);
  await redis.flushdb();

  const server = fork(path.join(__dirname, 'server.ts'), [], {
    execArgv: ['-r', 'ts-node/register', '--max-old-space-size=4096', ...(env.SERVER_NODE_ARGS ? env.SERVER_NODE_ARGS.split(' ') : [])],
    cwd: ROOT,
    env: {
      ...env,
      ROOT,
      TS_NODE_TRANSPILE_ONLY: 'true',
      TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'),
      BENCH_DB_URI: DB_URI,
      REDIS_URL,
      NODE_ENV: 'production',
      ACCESS_TOKEN_SECRET: SECRET,
    },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  let msgId = 1;
  const pending = new Map<number, (v: any) => void>();
  const started = new Promise<{ port: number; pid: number }>((resolve, reject) => {
    server.on('message', (m: any) => {
      if (m.id === 0) return resolve(m.result);
      pending.get(m.id)?.(m.result);
      pending.delete(m.id);
    });
    server.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  const ask = (cmd: string) =>
    new Promise<any>((resolve) => {
      const id = msgId++;
      pending.set(id, resolve);
      server.send({ id, cmd });
    });
  let serverDied = false;
  server.on('exit', () => (serverDied = true));
  const { port } = await started;
  const url = `http://127.0.0.1:${port}`;

  // ---- connect clients ----
  let received = 0;
  const connect = (userId: string, role: string) =>
    new Promise<Socket>((resolve, reject) => {
      const token = jwt.sign({ id: userId, email: `${userId}@bench.local`, name: userId, role }, SECRET);
      const s = ioClient(url, { transports: ['websocket'], forceNew: true, auth: { token }, reconnection: false });
      s.onAny(() => received++);
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
  const t0c = Date.now();
  const caps: Socket[] = [];
  for (let i = 0; i < CAPTAINS; i += 100) {
    caps.push(...(await Promise.all(Array.from({ length: Math.min(100, CAPTAINS - i) }, (_, j) => connect(`cap${i + j}`, 'driver')))));
  }
  const riders: Socket[] = [];
  for (let i = 0; i < ON_TRIP; i += 100) {
    riders.push(...(await Promise.all(Array.from({ length: Math.min(100, ON_TRIP - i) }, (_, j) => connect(`rider${i + j}`, 'user')))));
  }
  const connectMs = Date.now() - t0c;

  // positions: 2,000 captains spread over ~15 km, driving at ~10 m/s
  const pos = caps.map((_, i) => offset(...CENTER, ((i % 45) - 22) * 330, (Math.floor(i / 45) - 22) * 330));
  const heading = caps.map((_, i) => (i * 2.399) % (2 * Math.PI));
  const call = (s: Socket, ev: string, data: any) =>
    new Promise<any>((resolve) => {
      const timer = setTimeout(() => resolve({ timeout: true }), ACK_TIMEOUT_MS);
      s.emit(ev, data, (ack: any) => {
        clearTimeout(timer);
        resolve(ack);
      });
    });
  const onl = await Promise.all(caps.map((s, i) => call(s, 'driver:online', { driverId: `cap${i}`, lat: pos[i][0], lng: pos[i][1] })));
  const onlineFailures = onl.filter((a) => !a?.success).length;

  // ---- load ----
  const lat = new Float64Array(5_000_000);
  let n = 0;
  const stats = { sent: 0, ok: 0, ignored: {} as Record<string, number>, errors: {} as Record<string, number>, timeouts: 0 };
  let measuring = false;
  const seqs = new Array(CAPTAINS).fill(0);
  const timers: NodeJS.Timeout[] = [];
  const send = (i: number) => {
    const dt = INTERVAL_MS / 1000;
    pos[i] = offset(...pos[i], 10 * dt * Math.cos(heading[i]), 10 * dt * Math.sin(heading[i]));
    const payload: any = { driverId: `cap${i}`, lat: pos[i][0], lng: pos[i][1], ts: Date.now(), seq: ++seqs[i] };
    const ev = i < ON_TRIP ? 'trip:location' : 'driver:location';
    if (i < ON_TRIP) payload.tripId = tripIds[i];
    const t = process.hrtime.bigint();
    const m = measuring;
    if (m) stats.sent++;
    call(caps[i], ev, payload).then((ack) => {
      if (!m) return;
      if (ack?.timeout) {
        stats.timeouts++;
        return;
      }
      if (n < lat.length) lat[n++] = Number(process.hrtime.bigint() - t) / 1e6;
      if (ack?.success && !ack.ignored) stats.ok++;
      else if (ack?.success) stats.ignored[ack.reason] = (stats.ignored[ack.reason] || 0) + 1;
      else {
        const k = ack?.code || ack?.error || 'unknown';
        stats.errors[k] = (stats.errors[k] || 0) + 1;
      }
    });
  };
  caps.forEach((_, i) => {
    const start = setTimeout(() => {
      send(i);
      timers.push(setInterval(() => send(i), INTERVAL_MS));
    }, Math.floor((i / CAPTAINS) * INTERVAL_MS));
    timers.push(start);
  });

  await sleep(WARMUP_S * 1000);
  await ask('reset');
  const m0 = await mongoOps(conn);
  const r0 = await redisStats(redis);
  received = 0;
  measuring = true;
  const tm = Date.now();
  const cpuC0 = process.cpuUsage();
  await sleep(DURATION_S * 1000);
  measuring = false;
  const wallS = (Date.now() - tm) / 1000;
  const cpuC = process.cpuUsage(cpuC0);
  const recv = received;
  const m1 = await mongoOps(conn);
  const r1 = await redisStats(redis);
  await sleep(Math.min(ACK_TIMEOUT_MS, 2000)); // let in-flight acks land
  const server1 = serverDied ? null : await Promise.race([ask('stats'), sleep(10_000).then(() => null)]);
  timers.forEach((t) => clearInterval(t));

  const result = {
    config: { root: ROOT, captains: CAPTAINS, onTrip: ON_TRIP, riders: ON_TRIP, intervalMs: INTERVAL_MS, durationS: DURATION_S },
    connectMs,
    onlineFailures,
    serverDied,
    client: {
      sentPerSec: Math.round(stats.sent / wallS),
      ackedOkPerSec: Math.round(stats.ok / wallS),
      ignored: stats.ignored,
      errors: stats.errors,
      timeouts: stats.timeouts,
      errorRatePct: Math.round(((Object.values(stats.errors).reduce((a, b) => a + b, 0) + stats.timeouts) / Math.max(1, stats.sent)) * 10000) / 100,
      ackLatencyMs: { p50: pct(lat, n, 50), p95: pct(lat, n, 95), p99: pct(lat, n, 99), max: pct(lat, n, 100) },
      framesReceivedPerSec: Math.round(recv / wallS),
      loadGeneratorCpuPct: Math.round(((cpuC.user + cpuC.system) / (wallS * 1e6)) * 1000) / 10,
    },
    redisCommandsPerSec: Math.round((r1 - r0) / wallS),
    mongoOpsPerSec: Object.fromEntries(Object.keys(m1).map((k) => [k, Math.round(((m1[k] - (m0[k] || 0)) / wallS) * 10) / 10])),
    server: server1,
  };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(result, null, 2));
  if (env.BENCH_OUT) require('fs').writeFileSync(env.BENCH_OUT, JSON.stringify(result, null, 2));

  [...caps, ...riders].forEach((s) => s.disconnect());
  if (!serverDied) {
    server.send({ id: -1, cmd: 'exit' });
    await sleep(500);
    server.kill();
  }
  await redis.flushdb();
  redis.disconnect();
  await conn.dropDatabase();
  await conn.close();
  process.exit(0);
};

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
