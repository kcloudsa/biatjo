import 'dotenv/config';
import { H3IndexMigration } from './h3IndexMigration';
import { resolveRedisUrl, safeRedisError } from './redisUrl';

const command = process.argv[2];
const args = process.argv.slice(3).filter((arg) => arg !== '--authorize-remote');
const remoteAuthorized =
  process.argv.includes('--authorize-remote') &&
  process.env.H3_MIGRATION_REMOTE_AUTHORIZED === 'true' &&
  process.env.H3_MIGRATION_LOCAL_TESTS_PASSED === 'true';
const redisUrl = resolveRedisUrl(process.env);

const run = async () => {
  if (!redisUrl) throw new Error('REDIS_URL or REDIS_HOST is required');
  if (!['initialize', 'start', 'backfill', 'verify', 'status', 'rollback'].includes(command)) {
    throw new Error('Usage: npm run h3-index:migrate -- <initialize|start|backfill|verify|status|rollback> [args]');
  }
  const migration = H3IndexMigration.connect(redisUrl, {
    prefix: process.env.LOCATION_KEY_PREFIX || 'loc:',
    staleAfterMs: Number(process.env.LOCATION_STALE_AFTER_MS || 30_000),
    allowRemote: remoteAuthorized,
  });
  try {
    let result;
    if (command === 'initialize') result = await migration.initialize();
    else if (command === 'start') {
      const resolution = Number(args[0]);
      const requiredWriters = (process.env.LOCATION_INDEX_REQUIRED_WRITERS || '').split(',').map((id) => id.trim()).filter(Boolean);
      result = await migration.start(resolution, requiredWriters);
    } else if (command === 'backfill') result = await migration.backfill(Number(args[0] || 100));
    else if (command === 'verify') result = await migration.verify();
    else if (command === 'rollback') result = await migration.rollback(args.join(' ') || 'operator_rollback');
    else result = await migration.status();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await migration.close();
  }
};

run().catch((error: unknown) => {
  process.stderr.write(`${safeRedisError(error)}\n`);
  process.exitCode = 1;
});
