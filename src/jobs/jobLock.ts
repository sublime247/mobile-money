/**
 * Singleton guard for scheduled jobs (#2664).
 *
 * Every backend replica runs the same node-cron schedule, so without a guard
 * each replica fires each job. `withSingletonLock` takes a Redis lock keyed by
 * job name (SET NX PX with a random owner token) before running the handler:
 * the replica that gets it runs the job; the others skip that tick with a debug
 * log. The lock is released in a `finally`, by compare-and-delete so a replica
 * can never free a lock that expired and was taken by another. The TTL only
 * matters if the holder dies mid-run.
 *
 * Environment:
 *   JOB_LOCK_DEFAULT_TTL_MS   TTL when a job does not set its own (default 300000)
 *   JOB_LOCK_FAIL_OPEN        "false" skips jobs while Redis is unreachable;
 *                             by default they run (single-replica behaviour)
 */
import crypto from "crypto";
import os from "os";
import logger from "../utils/logger";

export const JOB_LOCK_PREFIX = "cron-lock:";

export interface JobLockBackend {
  /** Resolves true when the lock was taken, false when someone else holds it. */
  acquire(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** Deletes the lock only if `token` still owns it. */
  release(key: string, token: string): Promise<void>;
}

const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0`;

interface RedisLike {
  sendCommand(args: string[]): Promise<unknown>;
}

/**
 * Uses raw commands on purpose: the exported redisClient proxy answers `set`
 * from a local cache with "OK" while Redis is down, which would hand the lock
 * to every replica. Raw commands surface the outage as an error instead.
 */
export function createRedisJobLockBackend(
  client: RedisLike,
  commandTimeoutMs = 5_000,
): JobLockBackend {
  // Commands queue while the client reconnects; never let a cron tick hang on that.
  const send = (args: string[]) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`job lock: redis ${args[0]} timed out`)), commandTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([client.sendCommand(args), timeout]).finally(() => clearTimeout(timer));
  };
  return {
    async acquire(key, token, ttlMs) {
      return (await send(["SET", key, token, "NX", "PX", String(ttlMs)])) === "OK";
    },
    async release(key, token) {
      await send(["EVAL", RELEASE_SCRIPT, "1", key, token]);
    },
  };
}

let defaultBackend: JobLockBackend | null = null;

function getDefaultBackend(): JobLockBackend {
  if (!defaultBackend) {
    // Required lazily so importing this module does not open a Redis client.
    const { redisClient } = require("../config/redis");
    defaultBackend = createRedisJobLockBackend(redisClient);
  }
  return defaultBackend;
}

export function defaultJobLockTtlMs(): number {
  const n = Number.parseInt(process.env.JOB_LOCK_DEFAULT_TTL_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 5 * 60_000;
}

export interface SingletonLockOptions {
  ttlMs?: number;
  backend?: JobLockBackend;
  /** Identifies this replica in the lock value; defaults to host:pid:random. */
  owner?: string;
  failOpen?: boolean;
  log?: Pick<typeof logger, "debug" | "warn" | "error">;
}

export type SingletonRun<T> = { ran: true; result: T } | { ran: false; reason: "locked" | "lock_unavailable" };

/**
 * Runs `fn` only if this replica takes the `cron-lock:<jobName>` lock.
 * Errors from `fn` propagate after the lock is released.
 */
export async function withSingletonLock<T>(
  jobName: string,
  fn: () => Promise<T>,
  options: SingletonLockOptions = {},
): Promise<SingletonRun<T>> {
  const backend = options.backend ?? getDefaultBackend();
  const ttlMs = options.ttlMs ?? defaultJobLockTtlMs();
  const log = options.log ?? logger;
  const failOpen = options.failOpen ?? process.env.JOB_LOCK_FAIL_OPEN !== "false";
  const key = `${JOB_LOCK_PREFIX}${jobName}`;
  const token = `${options.owner ?? `${os.hostname()}:${process.pid}`}:${crypto.randomUUID()}`;

  let acquired: boolean;
  try {
    acquired = await backend.acquire(key, token, ttlMs);
  } catch (err) {
    if (!failOpen) {
      log.warn({ job: jobName, err }, "[job-lock] lock backend unavailable; skipping run");
      return { ran: false, reason: "lock_unavailable" };
    }
    log.warn({ job: jobName, err }, "[job-lock] lock backend unavailable; running without lock");
    return { ran: true, result: await fn() };
  }

  if (!acquired) {
    log.debug({ job: jobName }, "[job-lock] another replica holds the lock; skipping run");
    return { ran: false, reason: "locked" };
  }

  try {
    return { ran: true, result: await fn() };
  } finally {
    try {
      await backend.release(key, token);
    } catch (err) {
      // The TTL frees the lock eventually; a failed release must not mask fn's outcome.
      log.error({ job: jobName, err }, "[job-lock] failed to release lock");
    }
  }
}
