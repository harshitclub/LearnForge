export const DIRTY_PROGRESS_ZSET_KEY = "v1:prog:dirty";

export function buildProgressHashKey(params: {
  organizationId: string;
  userId: string;
  courseVersionId: string;
  videoId: string;
}): string {
  return `v1:prog:${params.organizationId}:${params.userId}:${params.courseVersionId}:${params.videoId}`;
}

/**
 * Atomic Lua script for 20s heartbeat processing:
 * KEYS[1] = progressHashKey
 * KEYS[2] = dirtyZSetKey
 * ARGV = [sessionGeneration, seq, intervalStart, intervalEnd, positionSecs, nowMs, durationSeconds, orgId, userId, courseVersionId, videoId]
 *
 * Returns:
 *  {-1, 0, 0, 0} -> stale sessionGeneration
 *  {0, uniqueSecs, isCompleted, revision} -> duplicate/out-of-order seq (ignored)
 *  {1, uniqueSecs, isCompleted, revision} -> applied
 */
export const HEARTBEAT_LUA = `
local hashKey = KEYS[1]
local dirtyKey = KEYS[2]

local reqGen = tonumber(ARGV[1])
local reqSeq = tonumber(ARGV[2])
local startPos = tonumber(ARGV[3])
local endPos = tonumber(ARGV[4])
local posSecs = tonumber(ARGV[5])
local nowMs = tonumber(ARGV[6])
local duration = tonumber(ARGV[7])

local curGen = tonumber(redis.call("HGET", hashKey, "sessionGeneration") or "0")
if curGen > reqGen then
  return {-1, 0, 0, 0}
end

local lastSeq = tonumber(redis.call("HGET", hashKey, "lastSeq") or "0")
local curRev = tonumber(redis.call("HGET", hashKey, "revision") or "0")
local curUnique = tonumber(redis.call("HGET", hashKey, "uniqueWatchedSecs") or "0")
local curCompleted = tonumber(redis.call("HGET", hashKey, "isCompleted") or "0")

if curGen == reqGen and reqSeq <= lastSeq then
  return {0, curUnique, curCompleted, curRev}
end

local intervalsRaw = redis.call("HGET", hashKey, "intervals")
local intervals = {}
if intervalsRaw and intervalsRaw ~= "" then
  intervals = cjson.decode(intervalsRaw)
end

if endPos > startPos then
  table.insert(intervals, {startPos, endPos})
end

local merged = {}
if #intervals > 0 then
  table.sort(intervals, function(a, b)
    if a[1] == b[1] then return a[2] < b[2] end
    return a[1] < b[1]
  end)
  merged[1] = {intervals[1][1], intervals[1][2]}
  for i = 2, #intervals do
    local prev = merged[#merged]
    local curr = intervals[i]
    if curr[1] <= prev[2] then
      if curr[2] > prev[2] then prev[2] = curr[2] end
    else
      table.insert(merged, {curr[1], curr[2]})
    end
  end
end

local uniqueSecs = 0
for i = 1, #merged do
  uniqueSecs = uniqueSecs + (merged[i][2] - merged[i][1])
end

local threshold = math.floor(duration * 0.9)
local isCompleted = curCompleted
if duration > 0 and uniqueSecs >= threshold then
  isCompleted = 1
end

local nextRev = curRev + 1
redis.call("HSET", hashKey,
  "organizationId", ARGV[8],
  "userId", ARGV[9],
  "courseVersionId", ARGV[10],
  "videoId", ARGV[11],
  "sessionGeneration", tostring(reqGen),
  "lastSeq", tostring(reqSeq),
  "lastPositionSecs", tostring(posSecs),
  "intervals", cjson.encode(merged),
  "uniqueWatchedSecs", tostring(uniqueSecs),
  "isCompleted", tostring(isCompleted),
  "revision", tostring(nextRev),
  "dirty", "1"
)
redis.call("ZADD", dirtyKey, "NX", nowMs, hashKey)
redis.call("EXPIRE", hashKey, 14400)

return {1, uniqueSecs, isCompleted, nextRev}
`;

/**
 * Atomic Lua script to acknowledge a flushed revision after PostgreSQL commit:
 * KEYS[1] = progressHashKey
 * KEYS[2] = dirtyZSetKey
 * ARGV[1] = flushedRevision
 */
export const ACK_LUA = `
local hashKey = KEYS[1]
local dirtyKey = KEYS[2]
local flushedRev = tonumber(ARGV[1])

local curRev = tonumber(redis.call("HGET", hashKey, "revision") or "0")
if curRev <= flushedRev then
  redis.call("HSET", hashKey, "dirty", "0")
  redis.call("ZREM", dirtyKey, hashKey)
  return 1
end
return 0
`;
