import { monitorEventLoopDelay, type IntervalHistogram } from 'perf_hooks';
import { LatencyReservoir } from './bounded';

/**
 * In-process metrics for the location pipeline (no external dependency).
 * Exposed by GET /api/location/metrics when METRICS_TOKEN is set, and read
 * directly by tests and benchmarks.
 */
export class LocationMetrics {
  readonly counters = {
    received: 0,
    accepted: 0,
    duplicate: 0,
    stale: 0,
    implausible: 0,
    invalid: 0,
    unauthorized: 0,
    notOnline: 0,
    rateLimited: 0,
    superseded: 0,
    overloaded: 0,
    droppedDisconnected: 0,
    degraded: 0,
    storeErrors: 0,
    /** 'error' events of the Redis client (connection resets, reconnect attempts). */
    redisClientErrors: 0,
    indexWriterHeartbeatErrors: 0,
    sweepErrors: 0,
    sessionEndErrors: 0,
    hydrations: 0,
    tripEmits: 0,
    tripEmitsThrottled: 0,
    globalEmits: 0,
    mongoSnapshotWrites: 0,
    mongoTripWrites: 0,
    mongoReads: 0,
    persistErrors: 0,
    sweepUnindexed: 0,
    sweepOfflined: 0,
    connectedSessions: 0,
    searches: 0,
  };

  /** Processing latency per accepted-or-rejected packet (ms, from receipt to ack). */
  readonly ingestLatencyMs = new LatencyReservoir(50_000);
  readonly searchLatencyMs = new LatencyReservoir(10_000);
  private readonly startedAt = Date.now();
  private loop: IntervalHistogram | null = null;

  startEventLoopMonitor(resolutionMs = 10): void {
    if (this.loop) return;
    this.loop = monitorEventLoopDelay({ resolution: resolutionMs });
    this.loop.enable();
  }

  stopEventLoopMonitor(): void {
    this.loop?.disable();
    this.loop = null;
  }

  inc(key: keyof LocationMetrics['counters'], by = 1): void {
    this.counters[key] += by;
  }

  snapshot() {
    const mem = process.memoryUsage();
    const loop = this.loop;
    const ns = (v: number) => Math.round((v / 1e6) * 100) / 100;
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      counters: { ...this.counters },
      ingestLatencyMs: this.ingestLatencyMs.percentiles([50, 95, 99]),
      searchLatencyMs: this.searchLatencyMs.percentiles([50, 95, 99]),
      eventLoopDelayMs: loop
        ? { p50: ns(loop.percentile(50)), p99: ns(loop.percentile(99)), max: ns(loop.max) }
        : null,
      memory: {
        rssMb: Math.round(mem.rss / 1048576),
        heapUsedMb: Math.round(mem.heapUsed / 1048576),
      },
      cpu: process.cpuUsage(),
    };
  }

  resetLatency(): void {
    this.ingestLatencyMs.reset();
    this.searchLatencyMs.reset();
    this.loop?.reset();
  }
}
