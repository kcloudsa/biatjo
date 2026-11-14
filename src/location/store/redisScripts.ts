/**
 * Lua scripts for RedisLocationStore. Each runs atomically, so a GPS fix,
 * its ordering check and its H3 cell move are applied as one unit: a newer
 * fix can never be overwritten by an older one, and a captain is never left
 * in two cells.
 *
 * The rules mirror src/location/ordering.ts (checked by the store contract
 * tests). Cell keys are derived inside the scripts, which is fine for a
 * single Redis primary (the supported topology); Redis Cluster would need
 * hash tags.
 *
 * Driver hash fields: duty, avail, lat, lng, cell, ts, seq, sid, rts, rej, ver, idx
 */

/** Decides and applies one GPS fix. Returns {outcome, previousCell, version}. */
export const UPDATE_LUA = `
local d = redis.call('HMGET', KEYS[1], 'duty','lat','lng','cell','ts','seq','sid','rej','ver')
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
redis.call('ZADD', KEYS[2], ARGV[8], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[8], sid)
redis.call('PEXPIRE', KEYS[3], tonumber(ARGV[13]) * 4)
return {'OK', oldCell, tostring(ver)}
`;

/** Duty on with a position. */
export const SET_ONLINE_LUA = `
local d = redis.call('HMGET', KEYS[1], 'cell','ver','avail')
local oldCell = d[1] or ''
local ver = (tonumber(d[2]) or 0) + 1
local avail = d[3] or 'available'
redis.call('HSET', KEYS[1], 'duty', 'online', 'avail', avail, 'lat', ARGV[3], 'lng', ARGV[4],
  'cell', ARGV[5], 'ts', ARGV[6], 'seq', ARGV[7], 'sid', ARGV[9], 'rts', ARGV[8], 'rej', 0,
  'ver', ver, 'idx', 1)
redis.call('PERSIST', KEYS[1])
if oldCell ~= '' and oldCell ~= ARGV[5] then redis.call('SREM', ARGV[1] .. oldCell, ARGV[2]) end
redis.call('SADD', ARGV[1] .. ARGV[5], ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[8], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[8], ARGV[9])
redis.call('PEXPIRE', KEYS[3], tonumber(ARGV[10]) * 4)
return ver
`;

/** Duty off. */
export const SET_OFFLINE_LUA = `
local cell = redis.call('HGET', KEYS[1], 'cell')
if cell then redis.call('SREM', ARGV[1] .. cell, ARGV[2]) end
redis.call('HSET', KEYS[1], 'duty', 'offline', 'idx', 0)
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('DEL', KEYS[3])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`;

/** Ends a session; unindexes the captain when no live session remains. Returns live count. */
export const END_SESSION_LUA = `
redis.call('ZREM', KEYS[2], ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', '(' .. (tonumber(ARGV[4]) - tonumber(ARGV[5])))
local live = redis.call('ZCARD', KEYS[2])
if live == 0 then
  local d = redis.call('HMGET', KEYS[1], 'cell', 'idx')
  if d[1] and d[2] == '1' then
    redis.call('SREM', ARGV[1] .. d[1], ARGV[2])
    redis.call('HSET', KEYS[1], 'idx', 0)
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
 * Reads cell members. Dangling memberships (record gone, offline, moved,
 * unindexed) are removed on the way, so the index self-heals even if a
 * record expired without cleanup. Returns {scanned, {id, lat, lng, avail, ts, ...}}.
 */
export const READ_CELLS_LUA = `
local out = {}
local scanned = 0
local minRts = tonumber(ARGV[3])
for i = 5, #ARGV do
  local cell = ARGV[i]
  local ck = ARGV[1] .. cell
  local members = redis.call('SMEMBERS', ck)
  for _, id in ipairs(members) do
    scanned = scanned + 1
    local d = redis.call('HMGET', ARGV[2] .. id, 'lat', 'lng', 'rts', 'avail', 'duty', 'cell', 'ts', 'idx')
    if (not d[5]) or d[5] ~= 'online' or d[6] ~= cell or d[8] ~= '1' then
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
return {scanned, out}
`;

/**
 * Presence sweep over the "seen" sorted set (score = last receive time),
 * oldest first. Returns {unindexed ids, offlined ids}.
 * ARGV: cellPrefix, driverPrefix, sessionPrefix, staleBefore, offlineBefore, batch, retentionMs
 */
export const SWEEP_LUA = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[4], 'LIMIT', 0, tonumber(ARGV[6]))
local unindexed = {}
local offlined = {}
local offlineBefore = tonumber(ARGV[5])
local staleBefore = tonumber(ARGV[4])
for _, id in ipairs(ids) do
  local dk = ARGV[2] .. id
  local d = redis.call('HMGET', dk, 'rts', 'cell', 'idx', 'duty')
  if (not d[4]) or d[4] ~= 'online' then
    redis.call('ZREM', KEYS[1], id)
  else
    local rts = tonumber(d[1]) or 0
    if rts <= offlineBefore then
      if d[2] then redis.call('SREM', ARGV[1] .. d[2], id) end
      redis.call('HSET', dk, 'duty', 'offline', 'idx', 0)
      redis.call('ZREM', KEYS[1], id)
      redis.call('DEL', ARGV[3] .. id)
      redis.call('PEXPIRE', dk, ARGV[7])
      offlined[#offlined + 1] = id
    elseif rts <= staleBefore and d[3] == '1' then
      if d[2] then redis.call('SREM', ARGV[1] .. d[2], id) end
      redis.call('HSET', dk, 'idx', 0)
      unindexed[#unindexed + 1] = id
    end
  end
end
return {unindexed, offlined}
`;
