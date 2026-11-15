/**
 * Jest globalSetup: probes the test infrastructure once and exports the
 * result to the workers through environment variables:
 *   INFRA_MONGO=1|0  (TEST_MONGO_PROBE_URI, default mongodb://127.0.0.1:27017)
 *   INFRA_REDIS=1|0  (TEST_REDIS_URL,       default redis://127.0.0.1:6379/15)
 * Tests use tests/support/infra.ts to require them: a missing dependency
 * fails the test with a clear message unless ALLOW_SKIP_INFRA_TESTS=true.
 */
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');

module.exports = async () => {
  const mongoUri = process.env.TEST_MONGO_PROBE_URI || 'mongodb://127.0.0.1:27017';
  const redisUrl = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
  let mongo = '0';
  let redis = '0';
  try {
    const c = await MongoClient.connect(mongoUri, { serverSelectionTimeoutMS: 2000 });
    await c.db('admin').command({ ping: 1 });
    await c.close();
    mongo = '1';
  } catch {
    // reported by the tests that need it
  }
  const r = new Redis(redisUrl, { lazyConnect: true, connectTimeout: 1500, maxRetriesPerRequest: 1, retryStrategy: () => null });
  try {
    await r.connect();
    await r.ping();
    redis = '1';
  } catch {
    // reported by the tests that need it
  } finally {
    r.disconnect();
  }
  process.env.INFRA_MONGO = mongo;
  process.env.INFRA_REDIS = redis;
  if (mongo === '0' || redis === '0') {
    // eslint-disable-next-line no-console
    console.warn(
      `[infra] MongoDB ${mongo === '1' ? 'up' : 'DOWN'}, Redis ${redis === '1' ? 'up' : 'DOWN'}. ` +
        (process.env.ALLOW_SKIP_INFRA_TESTS === 'true'
          ? 'Tests needing them are SKIPPED (ALLOW_SKIP_INFRA_TESTS=true).'
          : 'Tests needing them will FAIL. Set ALLOW_SKIP_INFRA_TESTS=true to skip them instead.'),
    );
  }
};
