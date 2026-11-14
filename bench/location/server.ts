/**
 * Benchmark server process: the real setupSocket (Socket.IO + handlers) of the
 * code tree at ROOT (this repo, or a git worktree of an older commit for a
 * before/after comparison). Started by load.bench.ts; reports its own
 * metrics over IPC so the load generator does not skew them.
 */
import path from 'path';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { monitorEventLoopDelay, PerformanceObserver } from 'perf_hooks';
import { Session } from 'inspector';
import { writeFileSync } from 'fs';

const ROOT = process.env.ROOT || path.resolve(__dirname, '..', '..');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const express = require(path.join(ROOT, 'node_modules', 'express'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mongoose = require(path.join(ROOT, 'node_modules', 'mongoose'));

const loop = monitorEventLoopDelay({ resolution: 10 });

/**
 * Event-loop lag probe independent of timer granularity (Windows timers have a
 * ~15.6 ms floor, which monitorEventLoopDelay reports as delay): every 20 ms,
 * measure how long a setImmediate callback waits to run.
 */
const lag: number[] = [];
const probe = setInterval(() => {
  const t = process.hrtime.bigint();
  setImmediate(() => {
    if (lag.length < 200_000) lag.push(Number(process.hrtime.bigint() - t) / 1e6);
  });
}, 20);
probe.unref();
/** GC pauses (ms) observed during the measured window. */
const gcPauses: number[] = [];
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) gcPauses.push(e.duration);
}).observe({ entryTypes: ['gc'] });

/** Optional CPU profile of the measured window (PROFILE_OUT=<file.cpuprofile>). */
const inspector = process.env.PROFILE_OUT ? new Session() : null;
const post = (method: string, params?: object) =>
  new Promise<any>((resolve, reject) => inspector!.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));

const lagPct = (p: number) => {
  if (!lag.length) return 0;
  const s = [...lag].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] * 100) / 100;
};

const main = async () => {
  await mongoose.connect(process.env.BENCH_DB_URI);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { setupSocket } = require(path.join(ROOT, 'Utils', 'SocketIO'));
  const app = express();
  const http = createServer(app);
  setupSocket(http, app);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  let runtime: any = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    runtime = require(path.join(ROOT, 'src', 'location', 'runtime')).getLocationRuntime();
  } catch {
    runtime = null; // older code tree without the location module
  }
  let cpu0 = process.cpuUsage();
  let t0 = Date.now();
  process.on('message', async (m: any) => {
    if (m.cmd === 'reset') {
      loop.reset();
      lag.length = 0;
      gcPauses.length = 0;
      if (inspector) {
        inspector.connect();
        await post('Profiler.enable');
        await post('Profiler.setSamplingInterval', { interval: 500 });
        await post('Profiler.start');
      }
      cpu0 = process.cpuUsage();
      t0 = Date.now();
      runtime?.metrics.resetLatency();
      process.send?.({ id: m.id, result: true });
    } else if (m.cmd === 'stats') {
      if (inspector) {
        const { profile } = await post('Profiler.stop');
        writeFileSync(process.env.PROFILE_OUT!, JSON.stringify(profile));
        inspector.disconnect();
      }
      const cpu = process.cpuUsage(cpu0);
      const wall = (Date.now() - t0) * 1000;
      const mem = process.memoryUsage();
      process.send?.({
        id: m.id,
        result: {
          cpuPct: Math.round(((cpu.user + cpu.system) / wall) * 1000) / 10,
          rssMb: Math.round(mem.rss / 1048576),
          heapUsedMb: Math.round(mem.heapUsed / 1048576),
          gc: {
            count: gcPauses.length,
            totalMs: Math.round(gcPauses.reduce((a, b) => a + b, 0)),
            maxMs: Math.round(Math.max(0, ...gcPauses) * 10) / 10,
          },
          eventLoopLagMs: { p50: lagPct(50), p99: lagPct(99), max: lagPct(100) },
          eventLoopDelayHistogramMs: {
            p50: Math.round(loop.percentile(50) / 1e4) / 100,
            p99: Math.round(loop.percentile(99) / 1e4) / 100,
            max: Math.round(loop.max / 1e4) / 100,
          },
          location: runtime ? { ...runtime.metrics.snapshot(), internal: runtime.service.internalSizes() } : null,
        },
      });
    } else if (m.cmd === 'exit') {
      if (runtime) await runtime.close().catch(() => undefined);
      process.exit(0);
    }
  });
  loop.enable();
  process.send?.({ id: 0, result: { port: (http.address() as AddressInfo).port, pid: process.pid } });
};

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
