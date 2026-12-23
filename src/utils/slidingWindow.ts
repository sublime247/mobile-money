/**
 * Atomic Redis-backed sliding window counter.
 *
 * The naive MULTI/EXEC approach (ZREMRANGEBYSCORE, ZADD, ZCARD, EXPIRE as
 * separate queued commands) is still subject to a race: two requests can
 * both read a pre-trim ZCARD before either's ZADD lands, under-counting
 * concurrent bursts. A Lua script runs all four steps as a single atomic
 * operation on the Redis server, closing that window.
 */
export interface SlidingWindowResult {
  allowed: boolean;
  count: number;
  remaining: number;
  /** Unix epoch seconds when the current window fully drains. */
  resetSeconds: number;
  /** Only meaningful when `allowed` is false. */
  retryAfterMs: number;
}

type EvalClient = {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
};

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

local windowStart = now - windowMs

redis.call("ZREMRANGEBYSCORE", key, 0, windowStart)
redis.call("ZADD", key, now, member)
local count = redis.call("ZCARD", key)
redis.call("PEXPIRE", key, windowMs)

local allowed = 1
if count > limit then
  allowed = 0
end

-- Oldest surviving entry's score tells us when the window next frees a slot.
local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
local oldestScore = now
if oldest[2] ~= nil then
  oldestScore = tonumber(oldest[2])
end

return { allowed, count, oldestScore }
`;

/**
 * Runs the sliding-window check atomically against Redis.
 *
 * @param member a unique id for this request (e.g. a UUID); must differ
 *   across concurrent calls for the same key or ZADD will dedupe them.
 */
export async function checkSlidingWindow(
  client: EvalClient,
  key: string,
  windowMs: number,
  limit: number,
  member: string,
  now: number = Date.now(),
): Promise<SlidingWindowResult> {
  const reply = (await client.eval(SLIDING_WINDOW_LUA, {
    keys: [key],
    arguments: [String(now), String(windowMs), String(limit), member],
  })) as [number, number, number];

  const allowed = Number(reply[0]) === 1;
  const count = Number(reply[1]);
  const oldestScore = Number(reply[2]);
  const resetMs = oldestScore + windowMs;

  return {
    allowed,
    count,
    remaining: Math.max(0, limit - count),
    resetSeconds: Math.ceil(resetMs / 1000),
    retryAfterMs: allowed ? 0 : Math.max(0, resetMs - now),
  };
}
