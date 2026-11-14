/**
 * Small bounded data structures used by the location service, so that no
 * per-captain or per-trip bookkeeping can grow without limit.
 */

/**
 * Map with a hard size cap and optional per-entry expiry. When full, the
 * oldest inserted entry is evicted (Map preserves insertion order; `set`
 * re-inserts so recently written keys survive longest).
 */
export class BoundedMap<K, V> {
  private readonly m = new Map<K, { v: V; exp: number }>();
  evictions = 0;

  constructor(private readonly maxSize: number) {}

  get size() {
    return this.m.size;
  }

  get(key: K, now = Date.now()): V | undefined {
    const e = this.m.get(key);
    if (!e) return undefined;
    if (e.exp && e.exp <= now) {
      this.m.delete(key);
      return undefined;
    }
    return e.v;
  }

  set(key: K, value: V, ttlMs = 0, now = Date.now()): void {
    this.m.delete(key);
    this.m.set(key, { v: value, exp: ttlMs > 0 ? now + ttlMs : 0 });
    while (this.m.size > this.maxSize) {
      const oldest = this.m.keys().next().value as K;
      this.m.delete(oldest);
      this.evictions++;
    }
  }

  delete(key: K): boolean {
    return this.m.delete(key);
  }

  /** Removes expired entries; returns how many were removed. */
  prune(now = Date.now()): number {
    let n = 0;
    for (const [k, e] of this.m) {
      if (e.exp && e.exp <= now) {
        this.m.delete(k);
        n++;
      }
    }
    return n;
  }

  clear(): void {
    this.m.clear();
  }

  *entries(): IterableIterator<[K, V]> {
    for (const [k, e] of this.m) yield [k, e.v];
  }
}

/**
 * Per-key token bucket (per captain). Idle buckets are refilled to full, so
 * entries untouched for longer than a full refill can be dropped at no cost;
 * prune() does that, and the map is size-capped.
 */
export class TokenBucketLimiter {
  private readonly buckets: BoundedMap<string, { tokens: number; at: number }>;
  private readonly fullRefillMs: number;

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    maxKeys: number,
  ) {
    this.buckets = new BoundedMap(maxKeys);
    this.fullRefillMs = ratePerSec > 0 ? (burst / ratePerSec) * 1000 : Infinity;
  }

  get size() {
    return this.buckets.size;
  }

  /** Takes one token; returns false when the key is over its rate. */
  take(key: string, now = Date.now()): boolean {
    if (this.ratePerSec <= 0) return true;
    const b = this.buckets.get(key);
    let tokens = this.burst;
    if (b) tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.ratePerSec);
    if (tokens < 1) {
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }

  forget(key: string): void {
    this.buckets.delete(key);
  }

  /** Drops buckets that would be full again (idle for a full refill period). */
  prune(now = Date.now()): number {
    let n = 0;
    for (const [k, b] of this.buckets.entries()) {
      if (now - b.at >= this.fullRefillMs) {
        this.buckets.delete(k);
        n++;
      }
    }
    return n;
  }
}

/** Fixed-size ring buffer of numbers with percentile queries. */
export class LatencyReservoir {
  private readonly buf: Float64Array;
  private n = 0;
  private i = 0;

  constructor(size = 20_000) {
    this.buf = new Float64Array(size);
  }

  record(v: number): void {
    this.buf[this.i] = v;
    this.i = (this.i + 1) % this.buf.length;
    if (this.n < this.buf.length) this.n++;
  }

  get count() {
    return this.n;
  }

  percentiles(ps: number[]): Record<string, number> {
    const out: Record<string, number> = {};
    if (this.n === 0) {
      for (const p of ps) out[`p${p}`] = 0;
      return out;
    }
    const sorted = Array.from(this.buf.subarray(0, this.n)).sort((a, b) => a - b);
    for (const p of ps) {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
      out[`p${p}`] = sorted[idx];
    }
    return out;
  }

  reset(): void {
    this.n = 0;
    this.i = 0;
  }
}
