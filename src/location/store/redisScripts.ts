import { LIVE_INDEX_GATE_LUA } from '../indexMigration';

/**
 * Lua scripts for RedisLocationStore. Each runs atomically, so a GPS fix,
 * its ordering check and its H3 cell moves are applied as one unit: a newer
 * fix can never be overwritten by an older one, and a captain is never left
 * in two cells of the same index.
 *
 * Two memberships per indexed captain:
 *   <p>c:<res-9 cell>        fine index (proximity search)
 *   <p>p:<coarse cell>       coarse parent index (wide / sparse searches),
 *                            only when a coarse resolution is configured
 *                            (pcell argument non-empty)
 *
 * The rules mirror src/location/ordering.ts (checked by the store contract
 * tests). Cell keys are derived inside the scripts, which is fine for a
 * single Redis primary (the supported topology); Redis Cluster would need
 * hash tags (see docs/dispatch-performance-remediation.md).
 *
 * Driver hash fields: duty, avail, lat, lng, cell, pcell, ts, seq, sid, rts, rej, ver, idx
 */

/**
 * Moves the coarse membership: remove from the old parent cell, add to the
 * new one (pcell '' = coarse index disabled: only removal of a leftover).
 */
const MOVE_PCELL = `${LIVE_INDEX_GATE_LUA}
local function movePcell(pp, id, dk, oldP, oldGen, newP, newGen)
  local oldKey = pp .. ((oldGen and oldGen ~= '') and (oldGen .. ':') or '') .. (oldP or '')
  if oldP and oldP ~= '' and (oldP ~= newP or oldGen ~= newGen) then redis.call('SREM', oldKey, id) end
  if newP ~= '' then
    redis.call('SADD', pp .. newGen .. ':' .. newP, id)
    redis.call('HSET', dk, 'pcell', newP, 'igen', newGen)
  else
    redis.call('HDEL', dk, 'pcell', 'igen')
  end
end
`;

/**
 * Decides and applies one GPS fix. Returns {outcome, previousCell, version}.
 * ARGV: 1 cellPrefix, 2 id, 3 lat, 4 lng, 5 cell, 6 ts, 7 seq, 8 rts, 9 sid,
 *       10 maxSpeed, 11 jitter, 12 maxRejects, 13 sessionTtl, 14 coarsePrefix, 15 pcell, 16 writeResolution
 */
export const UPDATE_LUA = `${MOVE_PCELL}
local d = redis.call('HMGET', KEYS[1], 'duty','lat','lng','cell','ts','seq','sid','rej','ver','pcell','igen')
if not d[1] then return {'NO_STATE'} end
if d[1] ~= 'online' then return {'NOT_ONLINE'} end
local lat = tonumber(ARGV[3])
local lng = tonumber(ARGV[4])
local ts = tonumber(ARGV[6])
local seq = tonumber(ARGV[7])
local sid = ARGV[9]
local oldTs = tonumber(d[5])
if oldTs then
  local oldSeq = tonumber(d[6])
  if seq and oldSeq and sid == d[7] then
    if seq == oldSeq then return {'DUPLICATE'} end
    if seq < oldSeq then return {'STALE'} end
  else
    if ts < oldTs then return {'STALE'} end
    if ts == oldTs then return {'DUPLICATE'} end
  end
  local oLat = tonumber(d[2])
  local oLng = tonumber(d[3])
  if oLat and oLng then
    local r = math.pi / 180
    local dLat = (lat - oLat) * r
    local dLng = (lng - oLng) * r
    local a = math.sin(dLat / 2) ^ 2 + math.cos(oLat * r) * math.cos(lat * r) * math.sin(dLng / 2) ^ 2
    local dist = 2 * 6371008.8 * math.asin(math.min(1, math.sqrt(a)))
    local dt = (ts - oldTs) / 1000
    if dt < 1 then dt = 1 end
    if dist > tonumber(ARGV[11]) and dist / dt > tonumber(ARGV[10]) then
      local rej = (tonumber(d[8]) or 0) + 1
      if rej < tonumber(ARGV[12]) then
        redis.call('HSET', KEYS[1], 'rej', rej)
        return {'IMPLAUSIBLE'}
      end
    end
  end
end
local ver = (tonumber(d[9]) or 0) + 1
local oldCell = d[4] or ''
redis.call('HSET', KEYS[1], 'lat', ARGV[3], 'lng', ARGV[4], 'cell', ARGV[5], 'ts', ARGV[6],
  'seq', ARGV[7], 'sid', sid, 'rts', ARGV[8], 'rej', 0, 'ver', ver, 'idx', 1)
if oldCell ~= '' and oldCell ~= ARGV[5] then redis.call('SREM', ARGV[1] .. oldCell, ARGV[2]) end
redis.call('SADD', ARGV[1] .. ARGV[5], ARGV[2])
local generation, indexAllowed = indexGeneration(KEYS[4], KEYS[5], ARGV[16])
movePcell(ARGV[14], ARGV[2], KEYS[1], d[10], d[11], indexAllowed and ARGV[15] or '', generation)
redis.call('ZADD', KEYS[2], ARGV[8], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[8], sid)
redis.call('PEXPIRE', KEYS[3], tonumber(ARGV[13]) * 4)
return {'OK', oldCell, tostring(ver)}
`;

/**
 * Duty on with a position.
 * ARGV: 1..9 as UPDATE, 10 sessionTtl, 11 coarsePrefix, 12 pcell, 13 writeResolution
 */
export const SET_ONLINE_LUA = `${MOVE_PCELL}
local d = redis.call('HMGET', KEYS[1], 'cell','ver','avail','pcell','igen')
local oldCell = d[1] or ''
local ver = (tonumber(d[2]) or 0) + 1
local avail = d[3] or 'available'
redis.call('HSET', KEYS[1], 'duty', 'online', 'avail', avail, 'lat', ARGV[3], 'lng', ARGV[4],
  'cell', ARGV[5], 'ts', ARGV[6], 'seq', ARGV[7], 'sid', ARGV[9], 'rts', ARGV[8], 'rej', 0,
  'ver', ver, 'idx', 1)
redis.call('PERSIST', KEYS[1])
if oldCell ~= '' and oldCell ~= ARGV[5] then redis.call('SREM', ARGV[1] .. oldCell, ARGV[2]) end
redis.call('SADD', ARGV[1] .. ARGV[5], ARGV[2])
local generation, indexAllowed = indexGeneration(KEYS[4], KEYS[5], ARGV[13])
movePcell(ARGV[11], ARGV[2], KEYS[1], d[4], d[5], indexAllowed and ARGV[12] or '', generation)
redis.call('ZADD', KEYS[2], ARGV[8], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[8], ARGV[9])
redis.call('PEXPIRE', KEYS[3], tonumber(ARGV[10]) * 4)
return ver
`;

/** Duty off. ARGV: cellPrefix, id, retentionMs, coarsePrefix */
export const SET_OFFLINE_LUA = `
local d = redis.call('HMGET', KEYS[1], 'cell', 'pcell', 'igen')
if d[1] then redis.call('SREM', ARGV[1] .. d[1], ARGV[2]) end
if d[2] then redis.call('SREM', ARGV[4] .. ((d[3] and d[3] ~= '') and (d[3] .. ':') or '') .. d[2], ARGV[2]) end
redis.call('HSET', KEYS[1], 'duty', 'offline', 'idx', 0)
redis.call('HDEL', KEYS[1], 'pcell', 'igen')
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('DEL', KEYS[3])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`;

/**
 * Ends a session; unindexes the captain when no live session remains. Returns live count.
 * ARGV: cellPrefix, id, sessionId, now, sessionTtl, coarsePrefix
 */
export const END_SESSION_LUA = `
redis.call('ZREM', KEYS[2], ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', '(' .. (tonumber(ARGV[4]) - tonumber(ARGV[5])))
local live = redis.call('ZCARD', KEYS[2])
if live == 0 then
  local d = redis.call('HMGET', KEYS[1], 'cell', 'idx', 'pcell', 'igen')
  if d[1] and d[2] == '1' then
    redis.call('SREM', ARGV[1] .. d[1], ARGV[2])
    if d[3] then redis.call('SREM', ARGV[6] .. ((d[4] and d[4] ~= '') and (d[4] .. ':') or '') .. d[3], ARGV[2]) end
    redis.call('HSET', KEYS[1], 'idx', 0)
    redis.call('HDEL', KEYS[1], 'pcell', 'igen')
  end
end
return live
`;

/** Sets availability only when the record exists. */
export const SET_AVAIL_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('HSET', KEYS[1], 'avail', ARGV[1])
return 1
`;

/**
 * Reads cell members of one index. Dangling memberships (record gone,
 * offline, moved, unindexed) are removed on the way, so the index self-heals
 * even if a record expired without cleanup.
 * ARGV: 1 setPrefix, 2 driverPrefix, 3 minRts, 4 availableOnly,
 *       5 field, 6 generation, 7 state key, 8 writer-key prefix, 9 protocol,
 *       10 resolution, 11.. cells
 * Returns {scanned, {id, lat, lng, avail, ts, ...}}.
 */
export const READ_CELLS_LUA = `
local out = {}
local scanned = 0
local minRts = tonumber(ARGV[3])
local coarse = ARGV[5] == 'pcell'
if coarse then
  if redis.call('HGET', ARGV[7], 'phase') ~= 'READY'
    or redis.call('HGET', ARGV[7], 'generation') ~= ARGV[6]
    or redis.call('HGET', ARGV[7], 'readyGeneration') ~= ARGV[6]
    or redis.call('HGET', ARGV[7], 'resolution') ~= ARGV[10] then return {0, out, 0} end
  local raw = redis.call('HGET', ARGV[7], 'requiredWriters')
  local ok, required = pcall(cjson.decode, raw or 'null')
  if not ok or type(required) ~= 'table' or #required == 0 then return {0, out, 0} end
  for _, id in ipairs(required) do
    local lease = redis.call('GET', ARGV[8] .. id)
    if not lease then return {0, out, 0} end
    local valid, writer = pcall(cjson.decode, lease)
    if not valid or writer.generation ~= ARGV[6] or tonumber(writer.resolution) ~= tonumber(ARGV[10])
      or tonumber(writer.protocol) ~= tonumber(ARGV[9]) then return {0, out, 0} end
  end
end
for i = 11, #ARGV do
  local cell = ARGV[i]
  local ck = ARGV[1] .. cell
  local members = redis.call('SMEMBERS', ck)
  for _, id in ipairs(members) do
    scanned = scanned + 1
    local d = redis.call('HMGET', ARGV[2] .. id, 'lat', 'lng', 'rts', 'avail', 'duty', 'cell', 'ts', 'idx', 'pcell', 'igen')
    local member = d[6]
    if coarse then member = d[9] end
    local generationMatches = (not coarse) or d[10] == ARGV[6]
    if (not d[5]) or d[5] ~= 'online' or member ~= cell or d[8] ~= '1' or not generationMatches then
      redis.call('SREM', ck, id)
    elseif (tonumber(d[3]) or 0) >= minRts then
      local avail = d[4] or 'available'
      if ARGV[4] ~= '1' or avail == 'available' then
        out[#out + 1] = id
        out[#out + 1] = d[1]
        out[#out + 1] = d[2]
        out[#out + 1] = avail
        out[#out + 1] = d[7] or d[3]
      end
    end
  end
end
return {scanned, out, 1}
`;

/**
 * Presence sweep over the "seen" sorted set (score = last receive time),
 * oldest first. Returns {unindexed ids, offlined ids}.
 * ARGV: cellPrefix, driverPrefix, sessionPrefix, staleBefore, offlineBefore, batch, retentionMs, coarsePrefix
 */
export const SWEEP_LUA = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[4], 'LIMIT', 0, tonumber(ARGV[6]))
local unindexed = {}
local offlined = {}
local offlineBefore = tonumber(ARGV[5])
local staleBefore = tonumber(ARGV[4])
for _, id in ipairs(ids) do
  local dk = ARGV[2] .. id
  local d = redis.call('HMGET', dk, 'rts', 'cell', 'idx', 'duty', 'pcell', 'igen')
  if (not d[4]) or d[4] ~= 'online' then
    redis.call('ZREM', KEYS[1], id)
  else
    local rts = tonumber(d[1]) or 0
    if rts <= offlineBefore then
      if d[2] then redis.call('SREM', ARGV[1] .. d[2], id) end
      if d[5] then redis.call('SREM', ARGV[8] .. ((d[6] and d[6] ~= '') and (d[6] .. ':') or '') .. d[5], id) end
      redis.call('HDEL', dk, 'pcell', 'igen')
      redis.call('HSET', dk, 'duty', 'offline', 'idx', 0)
      redis.call('ZREM', KEYS[1], id)
      redis.call('DEL', ARGV[3] .. id)
      redis.call('PEXPIRE', dk, ARGV[7])
      offlined[#offlined + 1] = id
    elseif rts <= staleBefore and d[3] == '1' then
      if d[2] then redis.call('SREM', ARGV[1] .. d[2], id) end
      if d[5] then redis.call('SREM', ARGV[8] .. ((d[6] and d[6] ~= '') and (d[6] .. ':') or '') .. d[5], id) end
      redis.call('HDEL', dk, 'pcell', 'igen')
      redis.call('HSET', dk, 'idx', 0)
      unindexed[#unindexed + 1] = id
    end
  end
end
return {unindexed, offlined}
`;
