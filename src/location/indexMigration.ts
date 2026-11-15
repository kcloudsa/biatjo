import { randomUUID } from 'crypto';
import Redis from 'ioredis';

export type H3IndexPhase = 'FINE_ONLY' | 'DUAL_WRITE' | 'BACKFILLING' | 'VERIFYING' | 'READY' | 'DEGRADED';

export const INDEX_PROTOCOL_VERSION = 1;
export const INDEX_WRITER_LEASE_MS = 10_000;
export const indexStateKey = (prefix: string) => `${prefix}index:state`;
export const indexWriterKey = (prefix: string, id: string) => `${prefix}index:writer:${id}`;
export const indexMigrationLockKey = (prefix: string) => `${prefix}index:migration:lock`;

const HEARTBEAT_LUA = `
local generation = redis.call('HGET', KEYS[1], 'generation') or ''
local resolution = tonumber(ARGV[2]) or 0
local payload = cjson.encode({generation = generation, resolution = resolution, protocol = tonumber(ARGV[3])})
redis.call('SET', KEYS[2], payload, 'PX', ARGV[1])
return {generation, tostring(tonumber(redis.call('HGET', KEYS[1], 'resolution') or '0'))}
`;

const READY_LUA = `
local phase = redis.call('HGET', KEYS[1], 'phase')
local generation = redis.call('HGET', KEYS[1], 'generation')
local resolution = redis.call('HGET', KEYS[1], 'resolution')
local readyGeneration = redis.call('HGET', KEYS[1], 'readyGeneration')
local runId = redis.call('HGET', KEYS[1], 'serverRunId')
if phase ~= 'READY' or not generation or generation ~= readyGeneration or resolution ~= ARGV[1] then return {} end
if not runId or runId ~= ARGV[2] then
  redis.call('HSET', KEYS[1], 'phase', 'DEGRADED', 'reason', 'redis_restart')
  redis.call('HDEL', KEYS[1], 'readyGeneration')
  return {}
end
local raw = redis.call('HGET', KEYS[1], 'requiredWriters')
if not raw then return {} end
local ok, required = pcall(cjson.decode, raw)
if not ok or type(required) ~= 'table' or #required == 0 then return {} end
for _, id in ipairs(required) do
  local lease = redis.call('GET', ARGV[3] .. id)
  if not lease then return {} end
  local valid, writer = pcall(cjson.decode, lease)
  if not valid or writer.generation ~= generation or tonumber(writer.resolution) ~= tonumber(resolution)
    or tonumber(writer.protocol) ~= tonumber(ARGV[4]) then return {} end
end
return {generation, resolution}
`;

const START_LUA = `
local phase = redis.call('HGET', KEYS[1], 'phase')
if phase == 'BACKFILLING' or phase == 'VERIFYING' then return {'BUSY'} end
redis.call('HSET', KEYS[1], 'phase', 'DUAL_WRITE', 'generation', ARGV[1], 'resolution', ARGV[2],
  'requiredWriters', ARGV[3], 'serverRunId', ARGV[4], 'cursor', '0', 'backfillDone', '0',
  'scanned', '0', 'indexed', '0', 'skipped', '0', 'retries', '0', 'startedAt', ARGV[5])
redis.call('HDEL', KEYS[1], 'readyGeneration', 'reason')
return {'OK'}
`;

const PHASE_LUA = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], 'phase', ARGV[3], 'reason', ARGV[4])
redis.call('HDEL', KEYS[1], 'readyGeneration')
return 1
`;

export const LIVE_INDEX_GATE_LUA = `
local function indexGeneration(meta, writerKey, writeResolution)
  local generation = redis.call('HGET', meta, 'generation') or ''
  local phase = redis.call('HGET', meta, 'phase') or 'FINE_ONLY'
  if generation == '' or phase == 'FINE_ONLY' or tonumber(writeResolution) == 0 then return '', false end
  local targetResolution = tonumber(redis.call('HGET', meta, 'resolution') or '0')
  local raw = redis.call('GET', writerKey)
  local ok, writer = false, nil
  if raw then ok, writer = pcall(cjson.decode, raw) end
  local compatible = ok and writer and writer.generation == generation
    and tonumber(writer.resolution) == targetResolution and targetResolution == tonumber(writeResolution)
    and tonumber(writer.protocol) == ${INDEX_PROTOCOL_VERSION}
  if not compatible then
    redis.call('HSET', meta, 'phase', 'DEGRADED', 'reason', 'writer_not_compatible')
    redis.call('HDEL', meta, 'readyGeneration')
    return '', false
  end
  return generation, phase == 'DUAL_WRITE' or phase == 'BACKFILLING' or phase == 'VERIFYING' or phase == 'READY'
end
`;

export const BACKFILL_LUA = `
local owner = redis.call('GET', KEYS[5])
if owner ~= ARGV[8] then return 'LOST' end
if redis.call('HGET', KEYS[4], 'phase') ~= 'BACKFILLING'
  or redis.call('HGET', KEYS[4], 'generation') ~= ARGV[6]
  or redis.call('HGET', KEYS[4], 'resolution') ~= ARGV[10] then return 'CHANGED' end
local d = redis.call('HMGET', KEYS[1], 'ver', 'cell', 'rts', 'duty', 'idx', 'lat', 'lng', 'pcell', 'igen')
if tostring(tonumber(d[1]) or 0) ~= ARGV[2] or d[2] ~= ARGV[3] or d[3] ~= ARGV[4] then return 'STALE' end
if d[4] ~= 'online' or d[5] ~= '1' or not d[6] or not d[7] then return 'INELIGIBLE' end
local seen = redis.call('ZSCORE', KEYS[3], ARGV[1])
if not seen or tonumber(seen) ~= tonumber(d[3]) or tonumber(d[3]) < tonumber(ARGV[9]) then return 'INELIGIBLE' end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 'MISSING_FINE' end
if d[8] and d[8] ~= '' and d[9] and d[9] ~= '' then
  redis.call('SREM', ARGV[7] .. d[9] .. ':' .. d[8], ARGV[1])
end
redis.call('SADD', ARGV[7] .. ARGV[6] .. ':' .. ARGV[5], ARGV[1])
redis.call('HSET', KEYS[1], 'pcell', ARGV[5], 'igen', ARGV[6])
return 'OK'
`;

const PROGRESS_LUA = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], 'cursor', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'scanned', ARGV[4])
redis.call('HINCRBY', KEYS[1], 'indexed', ARGV[5])
redis.call('HINCRBY', KEYS[1], 'skipped', ARGV[6])
redis.call('HINCRBY', KEYS[1], 'retries', ARGV[7])
if ARGV[8] == '1' then redis.call('HSET', KEYS[1], 'backfillDone', '1') end
return 1
`;

const VERIFY_PHASE_LUA = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], 'phase', 'VERIFYING')
return 1
`;

const READY_COMMIT_LUA = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'phase') ~= 'VERIFYING'
  or redis.call('HGET', KEYS[1], 'generation') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'serverRunId') ~= ARGV[3] then return 0 end
local raw = redis.call('HGET', KEYS[1], 'requiredWriters')
local ok, required = pcall(cjson.decode, raw or 'null')
if not ok or type(required) ~= 'table' or #required == 0 then return 0 end
for _, id in ipairs(required) do
  local lease = redis.call('GET', ARGV[4] .. id)
  if not lease then return 0 end
  local valid, writer = pcall(cjson.decode, lease)
  if not valid or writer.generation ~= ARGV[2] or tonumber(writer.resolution) ~= tonumber(ARGV[5])
    or tonumber(writer.protocol) ~= ${INDEX_PROTOCOL_VERSION} then return 0 end
end
redis.call('HSET', KEYS[1], 'phase', 'READY', 'readyGeneration', ARGV[2], 'verifiedAt', ARGV[6])
redis.call('HDEL', KEYS[1], 'reason')
return 1
`;

export const indexMetadataScripts = {
  heartbeat: HEARTBEAT_LUA,
  ready: READY_LUA,
  start: START_LUA,
  phase: PHASE_LUA,
  progress: PROGRESS_LUA,
  verifyPhase: VERIFY_PHASE_LUA,
  commitReady: READY_COMMIT_LUA,
};

export const parseRedisRunId = (info: string) => info.match(/^run_id:([^\r\n]+)/m)?.[1] ?? null;

export const getVerifiedGeneration = async (
  redis: Redis,
  prefix: string,
  resolution: number,
  knownRunId?: string,
): Promise<string | null> => {
  const info = knownRunId ? null : await redis.info('server');
  const runId = knownRunId ?? (info ? parseRedisRunId(info) : null);
  if (!runId) return null;
  const result = await redis.eval(
    READY_LUA,
    1,
    indexStateKey(prefix),
    String(resolution),
    runId,
    `${prefix}index:writer:`,
    String(INDEX_PROTOCOL_VERSION),
  );
  return Array.isArray(result) && result.length > 0 ? String(result[0]) : null;
};

export const heartbeatWriter = async (redis: Redis, prefix: string, writerId: string, resolution: number, leaseMs: number) => {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(writerId)) throw new Error('LOCATION_INDEX_WRITER_ID must use safe identifier characters');
  await redis.eval(
    HEARTBEAT_LUA,
    2,
    indexStateKey(prefix),
    indexWriterKey(prefix, writerId),
    String(leaseMs),
    String(resolution),
    String(INDEX_PROTOCOL_VERSION),
  );
};

export const unregisterWriter = async (redis: Redis, prefix: string, writerId: string) => {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(writerId)) throw new Error('LOCATION_INDEX_WRITER_ID must use safe identifier characters');
  await redis.del(indexWriterKey(prefix, writerId));
};

export interface H3IndexMigrationStatus {
  phase: H3IndexPhase | 'UNINITIALIZED';
  generation?: string;
  resolution?: number;
  requiredWriters?: string[];
  cursor?: string;
  scanned?: number;
  indexed?: number;
  skipped?: number;
  retries?: number;
  reason?: string;
  serverRunId?: string;
  backfillDone?: boolean;
}

export const newIndexGeneration = () => randomUUID();
