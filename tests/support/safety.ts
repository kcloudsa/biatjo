/**
 * Guards for destructive operations in tests and benchmarks.
 *
 * Every dropDatabase(), FLUSHDB or prefix delete goes through these checks:
 *  - benchmarks require BENCH_ALLOW_DESTRUCTIVE=true (tests are allowed by
 *    default, because they only touch byatjo_jest_* databases and test:* keys);
 *  - the target must be on this machine (127.0.0.1 / localhost / ::1) unless
 *    ALLOW_REMOTE_DISPOSABLE=true;
 *  - MongoDB database names must start with byatjo_jest_ or byatjo_bench_;
 *  - Redis must be a non-zero logical database listed in DISPOSABLE_REDIS_DBS
 *    (default 11–15), and deletes are limited to test:/bench: key prefixes.
 * A refused target throws before anything is deleted.
 */
import type Redis from 'ioredis';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const MONGO_DB_PATTERN = /^byatjo_(jest|bench)_[A-Za-z0-9_]+$/;
const KEY_PREFIX_PATTERN = /^(test|bench):[A-Za-z0-9:_-]+:$/;

export class UnsafeTargetError extends Error {}

const refuse = (msg: string): never => {
  throw new UnsafeTargetError(`Refusing destructive operation: ${msg}`);
};

const remoteAllowed = () => process.env.ALLOW_REMOTE_DISPOSABLE === 'true';

const requireBenchFlag = (kind: 'bench' | 'test') => {
  if (kind === 'bench' && process.env.BENCH_ALLOW_DESTRUCTIVE !== 'true')
    refuse('set BENCH_ALLOW_DESTRUCTIVE=true to let a benchmark drop/delete data on the configured targets');
};

const disposableRedisDbs = () =>
  new Set(
    (process.env.DISPOSABLE_REDIS_DBS || '11,12,13,14,15')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  );

/** Validates a Redis URL as a disposable target. Returns the db index. */
export const assertDisposableRedis = (url: string, kind: 'bench' | 'test' = 'bench'): number => {
  requireBenchFlag(kind);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refuse(`invalid Redis URL`);
  }
  if (!LOCAL_HOSTS.has(u.hostname) && !remoteAllowed()) refuse(`Redis host ${u.hostname} is not local (ALLOW_REMOTE_DISPOSABLE=true to override)`);
  const db = Number((u.pathname || '/0').slice(1) || '0');
  if (!disposableRedisDbs().has(db)) refuse(`Redis db ${db} is not listed in DISPOSABLE_REDIS_DBS (db 0 is never allowed)`);
  return db;
};

/** Validates a MongoDB URI as a disposable target. Returns the database name. */
export const assertDisposableMongo = (uri: string, kind: 'bench' | 'test' = 'bench'): string => {
  requireBenchFlag(kind);
  const m = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)\/([^?]*)/.exec(uri);
  if (!m) return refuse('invalid MongoDB URI or no database name');
  const hosts = m[1].split(',').map((h) => h.replace(/:\d+$/, ''));
  if (!hosts.every((h) => LOCAL_HOSTS.has(h)) && !remoteAllowed())
    refuse(`MongoDB host ${m[1]} is not local (ALLOW_REMOTE_DISPOSABLE=true to override)`);
  if (!MONGO_DB_PATTERN.test(m[2])) refuse(`database "${m[2]}" does not match byatjo_jest_* / byatjo_bench_*`);
  return m[2];
};

/** Drops the connected database after validating its URI and its actual name. */
export const safeDropDatabase = async (
  conn: { dropDatabase: () => Promise<unknown>; name?: string; db?: { databaseName?: string } },
  uri: string,
  kind: 'bench' | 'test' = 'test',
) => {
  const name = assertDisposableMongo(uri, kind);
  const actual = conn.name ?? conn.db?.databaseName;
  if (actual && actual !== name) refuse(`connected database "${actual}" differs from the validated URI ("${name}")`);
  await conn.dropDatabase();
};

let seq = 0;
/** A unique key namespace for one benchmark run (deleted afterwards with deleteRedisPrefix). */
export const uniqueBenchPrefix = (name: string) => `bench:${name}:${process.pid}${Date.now().toString(36)}${seq++}:`;

/**
 * Deletes the keys of one test/benchmark namespace. SCAN is used here (cleanup
 * only, never in a request path); FLUSHDB is never used.
 */
export const deleteRedisPrefix = async (r: Redis, prefix: string) => {
  if (!KEY_PREFIX_PATTERN.test(prefix)) refuse(`key prefix "${prefix}" is not a test:/bench: namespace`);
  let cursor = '0';
  do {
    const [next, keys] = await r.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1000);
    cursor = next;
    if (keys.length) await r.del(...keys);
  } while (cursor !== '0');
};

/**
 * Drops the database a test is connected to, after checking the live
 * connection itself (host local, name byatjo_jest_* / byatjo_bench_*).
 * Protects against a TEST_DB_URI that points at a real database.
 */
export const dropTestDatabase = async (conn: {
  dropDatabase: () => Promise<unknown>;
  name?: string;
  host?: string;
}) => {
  const name = conn.name ?? '';
  if (!MONGO_DB_PATTERN.test(name)) refuse(`connected database "${name}" does not match byatjo_jest_* / byatjo_bench_*`);
  if (conn.host && !LOCAL_HOSTS.has(conn.host) && !remoteAllowed()) refuse(`MongoDB host ${conn.host} is not local (ALLOW_REMOTE_DISPOSABLE=true to override)`);
  await conn.dropDatabase();
};
