/**
 * Event-loop blocking of one snapshot flush (2,000 captains), Mongoose
 * bulkWrite vs the native driver.  npx ts-node --transpile-only bench/location/flush.micro.ts
 */
import mongoose from 'mongoose';
import { Driver } from '../../src/models/DriverModel';
import { MongoLocationSink } from '../../src/location/sink';
import { assertDisposableMongo, assertDisposableRedis } from '../../tests/support/safety';

const URI = process.env.BENCH_DB_URI || 'mongodb://127.0.0.1:27017/byatjo_bench_flush';
// Drops / flushes below: refuse anything but a local disposable target.
assertDisposableMongo(URI);

const maxBlock = async (fn: () => Promise<unknown>) => {
  let max = 0;
  let running = true;
  const tick = () => {
    const t = process.hrtime.bigint();
    setImmediate(() => {
      max = Math.max(max, Number(process.hrtime.bigint() - t) / 1e6);
      if (running) setTimeout(tick, 1);
    });
  };
  tick();
  const t0 = Date.now();
  await fn();
  running = false;
  return { totalMs: Date.now() - t0, maxBlockMs: Math.round(max * 10) / 10 };
};

(async () => {
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  await Driver.init();
  await Driver.insertMany(Array.from({ length: 2000 }, (_, i) => ({ driverId: `c${i}` })));
  const sink = new MongoLocationSink();
  for (let round = 0; round < 3; round++) {
    const items = Array.from({ length: 2000 }, (_, i) => ({ captainId: `c${i}`, lat: 31.9 + i * 1e-5, lng: 35.9, receivedAt: Date.now() + round }));
    const chunks = [0, 500, 1000, 1500].map((o) => items.slice(o, o + 500));
    const r = await maxBlock(async () => {
      for (const c of chunks) await sink.writeDriverSnapshots(c);
    });
    console.log(JSON.stringify({ round, impl: process.env.IMPL || 'current', ...r }));
  }
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
})();
