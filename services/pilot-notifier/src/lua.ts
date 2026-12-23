/**
 * services/pilot-notifier/src/lua.ts
 * Atomic Geofence Evaluation Lua Script.
 *
 * KEYS[1]: geofence state key, e.g. geofence:{tripId}
 * KEYS[2]: alert stream key, e.g. stream:alerts
 *
 * ARGV[1]: seq
 * ARGV[2]: timestamp (server/GPS epoch ms)
 * ARGV[3]: distance_meters to current cursor stop
 * ARGV[4]: stopId of current cursor stop
 * ARGV[5]: stopIndex of current cursor stop
 * ARGV[6]: JSON array of parents at this stop: [{ studentId, parentId, channel, phone }]
 * ARGV[7]: runId
 * ARGV[8]: tripId
 * ARGV[9]: busId
 *
 * Return: [status, cursor, armed, distance]
 */

export const GEOFENCE_LUA_SCRIPT = `
local state_key = KEYS[1]
local stream_key = KEYS[2]

local seq = tonumber(ARGV[1])
local ts = tonumber(ARGV[2])
local dist = tonumber(ARGV[3])
local stop_id = ARGV[4]
local stop_idx = tonumber(ARGV[5])
local parents_json = ARGV[6]
local run_id = ARGV[7]
local trip_id = ARGV[8]
local bus_id = ARGV[9]

-- 1. Seq check: ignore pings whose seq is not higher than last one for this trip
local last_seq = tonumber(redis.call('HGET', state_key, 'last_seq') or '0')
if seq <= last_seq then
  return { 'IGNORED_SEQ', tostring(last_seq) }
end
redis.call('HSET', state_key, 'last_seq', seq)
redis.call('HSET', state_key, 'last_ts', ts)

-- 2. Route cursor: only the next stop on the route is eligible
local cursor = tonumber(redis.call('HGET', state_key, 'cursor') or '0')
if stop_idx ~= cursor then
  return { 'IGNORED_CURSOR', tostring(cursor) }
end

-- 3. Load stop armed state & closest approach
local armed = tonumber(redis.call('HGET', state_key, 'armed') or '1')
local closest_raw = redis.call('HGET', state_key, 'closest_approach')
local closest = closest_raw and tonumber(closest_raw) or 99999999

if dist < closest then
  closest = dist
  redis.call('HSET', state_key, 'closest_approach', tostring(closest))
end

-- 4. Re-arm only beyond 1,000 m
if dist > 1000 then
  armed = 1
  redis.call('HSET', state_key, 'armed', '1')
end

-- 5. Entering 500 m while armed triggers once
local triggered = false
if dist <= 500 and armed == 1 then
  armed = 0
  redis.call('HSET', state_key, 'armed', '0')
  triggered = true

  -- In same script, add one job per parent at that stop to a Redis Stream
  local parents = cjson.decode(parents_json)
  for _, p in ipairs(parents) do
    redis.call(
      'XADD', stream_key, '*',
      'runId', run_id,
      'tripId', trip_id,
      'busId', bus_id,
      'stopId', stop_id,
      'stopIndex', tostring(stop_idx),
      'studentId', p.studentId,
      'parentId', p.parentId,
      'channel', p.channel,
      'phone', p.phone or '',
      'gpsTime', tostring(ts)
    )
  end
end

-- 6. Advance cursor:
--    - When bus comes within 50 m
--    - Or, after triggering, moves 200 m farther than closest approach (skipped stop)
local advance = false
if dist <= 50 then
  advance = true
elseif armed == 0 and dist >= (closest + 200) then
  advance = true
end

if advance then
  cursor = cursor + 1
  redis.call('HSET', state_key, 'cursor', tostring(cursor))
  redis.call('HSET', state_key, 'armed', '1')
  redis.call('HDEL', state_key, 'closest_approach')
end

return { triggered and 'TRIGGERED' or 'OK', tostring(cursor), tostring(armed), tostring(dist) }
`;
