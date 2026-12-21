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
 * ARGV = [sessionGeneration, seq, intervalStart, intervalEnd, positionSecs, nowMs, durationSeconds, orgId, userId, courseVersionId, videoId, playbackRate or seed, database snapshot, sessionId]
 *
 * Returns:
 *  {-1, 0, 0, 0} -> stale sessionGeneration
 *  {0, uniqueSecs, isCompleted, revision} -> duplicate/out-of-order seq (ignored)
 *  {1, uniqueSecs, isCompleted, revision} -> applied
 */
export const HEARTBEAT_LUA = `
local hashKey = KEYS[1]
local dirtyKey = KEYS[2]

local seed = ARGV[12] == "seed"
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
local curCompleted = tonumber(redis.call("HGET", hashKey, "isCompleted") or "0")

-- Merge the durable intervals on cache misses and after direct PostgreSQL writes.
local db=cjson.decode(ARGV[13])
local dbAhead=db.revision>curRev
local intervals=cjson.decode(redis.call("HGET",hashKey,"intervals") or "[]")
for _,pair in ipairs(db.intervals) do table.insert(intervals,pair) end
curCompleted=math.max(curCompleted,db.completed)
curRev=math.max(curRev,db.revision)
local previous=tonumber(redis.call("HGET",hashKey,"lastMs") or "0")
if curGen ~= reqGen then lastSeq=0 previous=0 end
lastSeq=math.max(lastSeq,db.seq)
previous=math.max(previous,db.lastMs)
local duplicate=reqSeq<=lastSeq
if not seed and not duplicate and (endPos-startPos)*1000 > math.max(0,nowMs-previous)*tonumber(ARGV[12]) then
 return {-2,0,0,0}
end
if seed or duplicate then
 startPos=0 endPos=0
 posSecs=dbAhead and db.position or tonumber(redis.call("HGET",hashKey,"lastPositionSecs") or db.position)
 reqSeq=lastSeq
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

local threshold = math.ceil(duration * 0.9)
local isCompleted = curCompleted
if duration > 0 and uniqueSecs >= threshold then
  isCompleted = 1
end

local dirty=redis.call("HGET",hashKey,"dirty")=="1" or uniqueSecs>db.unique
if not seed and duplicate and not dirty then return {0, uniqueSecs, isCompleted, curRev} end
if not seed and not duplicate then dirty=true previous=nowMs end
local nextRev=curRev
if dirty then nextRev=curRev+1 end
redis.call("HSET", hashKey,
  "organizationId", ARGV[8],
  "userId", ARGV[9],
  "courseVersionId", ARGV[10],
  "videoId", ARGV[11],
  "sessionGeneration", tostring(reqGen),
  "lastSeq", tostring(reqSeq),"lastMs",tostring(previous),"sessionId",ARGV[14],
  "lastPositionSecs", tostring(posSecs),
  "intervals", #merged == 0 and "[]" or cjson.encode(merged),
  "uniqueWatchedSecs", tostring(uniqueSecs),
  "isCompleted", tostring(isCompleted),
  "revision", tostring(nextRev),
  "dirty", dirty and "1" or "0"
)
if dirty then redis.call("ZADD", dirtyKey, "NX", nowMs, hashKey) end
redis.call("EXPIRE", hashKey, 14400)

return {duplicate and not seed and 0 or 1, uniqueSecs, isCompleted, nextRev,posSecs}
`;

/**
 * Atomic Lua script to acknowledge a flushed revision after PostgreSQL commit:
 * KEYS[1] = progressHashKey
 * KEYS[2] = dirtyZSetKey
 * ARGV = [flushedRevision, sessionGeneration]
 */
export const ACK_LUA = `
local hashKey = KEYS[1]
local dirtyKey = KEYS[2]
local flushedRev = tonumber(ARGV[1])

local curRev = tonumber(redis.call("HGET", hashKey, "revision") or "0")
if curRev == flushedRev and redis.call("HGET",hashKey,"sessionGeneration")==ARGV[2] then
  redis.call("HSET", hashKey, "dirty", "0")
  redis.call("ZREM", dirtyKey, hashKey)
  return 1
end
return 0
`;
