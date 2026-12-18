import { Pool } from "pg";
import { Counter } from "prom-client";
import logger from "../utils/logger";
import { register } from "../utils/metrics";
import { unwrapDatabaseError } from "./databaseErrors";

const DEADLOCK_DETECTOR_INTERVAL_MS = parseInt(
  process.env.DEADLOCK_DETECTOR_INTERVAL_MS || "2000",
  10,
);

const BLOCKED_QUERY_TIMEOUT_SECONDS = parseInt(
  process.env.BLOCKED_QUERY_TIMEOUT_SECONDS || "3",
  10,
);

let detectorInterval: ReturnType<typeof setInterval> | null = null;

function sanitizeQuery(query: string): string {
  if (!query || typeof query !== "string") return "";
  return query
    .replace(/'[^']*'/g, "'***'")
    .replace(/\b\d{10,}\b/g, "***")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g, "***@***.***")
    .replace(/\b[A-Za-z0-9]{20,}\b/g, "***");
}

async function detectBlockedQueries(pool: Pool): Promise<void> {
  try {
    const result = await pool.query(
      `SELECT
        blocked.pid AS blocked_pid,
        LEFT(blocked.query, 500) AS blocked_query,
        blocking.pid AS blocking_pid,
        LEFT(blocking.query, 500) AS blocking_query,
        EXTRACT(EPOCH FROM (NOW() - blocked.query_start))::int AS blocked_duration_seconds
      FROM pg_stat_activity blocked
      JOIN LATERAL pg_blocking_pids(blocked.pid) blocking_pids ON true
      JOIN pg_stat_activity blocking ON blocking.pid = blocking_pids
      WHERE blocked.wait_event_type = 'Lock'
        AND blocked.state = 'active'
        AND blocked.pid <> pg_backend_pid()
        AND EXTRACT(EPOCH FROM (NOW() - blocked.query_start)) > $1
      ORDER BY blocked_duration_seconds DESC`,
      [BLOCKED_QUERY_TIMEOUT_SECONDS],
    );

    for (const row of result.rows) {
      logger.warn({
        type: "deadlock_detected",
        blockedPid: row.blocked_pid,
        blockedQuery: sanitizeQuery(row.blocked_query),
        blockedDurationSeconds: row.blocked_duration_seconds,
        blockingPid: row.blocking_pid,
        blockingQuery: sanitizeQuery(row.blocking_query),
        thresholdSeconds: BLOCKED_QUERY_TIMEOUT_SECONDS,
        message: `Query blocked for ${row.blocked_duration_seconds}s by PID ${row.blocking_pid}`,
      });

      try {
        await pool.query("SELECT pg_cancel_backend($1)", [row.blocking_pid]);
        logger.info(
          `[DeadlockDetector] Cancelled blocking query PID ${row.blocking_pid}`,
        );
      } catch (cancelError) {
        logger.error(
          `[DeadlockDetector] Failed to cancel blocking query PID ${row.blocking_pid}`,
          cancelError,
        );
      }
    }
  } catch (error) {
    logger.error("[DeadlockDetector] Failed to check for blocked queries", error);
  }
}

export function startDeadlockDetector(pool: Pool): void {
  if (detectorInterval) return;
  void detectBlockedQueries(pool);
  detectorInterval = setInterval(() => {
    void detectBlockedQueries(pool);
  }, DEADLOCK_DETECTOR_INTERVAL_MS);
  detectorInterval.unref();
}

export function stopDeadlockDetector(): void {
  if (detectorInterval) {
    clearInterval(detectorInterval);
    detectorInterval = null;
  }
}

// ============================================================================
// Deadlock / serialization-failure retry wrapper (issue #2667)
// ============================================================================

/** SQLSTATEs that are safe to retry by re-running the whole transaction. */
export const DEADLOCK_RETRY_SQLSTATES: ReadonlySet<string> = new Set([
  "40P01", // deadlock_detected
  "40001", // serialization_failure
]);

export const DEADLOCK_RETRY_DEFAULTS = {
  maxRetries: 3,
  minDelayMs: 10,
  maxDelayMs: 100,
} as const;

const DEADLOCK_RETRIES_METRIC = "db_deadlock_retries_total";

export const dbDeadlockRetriesTotal: Counter<"operation" | "sqlstate"> =
  (register.getSingleMetric(DEADLOCK_RETRIES_METRIC) as
    | Counter<"operation" | "sqlstate">
    | undefined) ??
  new Counter({
    name: DEADLOCK_RETRIES_METRIC,
    help: "PostgreSQL transactions retried after deadlock_detected (40P01) or serialization_failure (40001)",
    labelNames: ["operation", "sqlstate"] as const,
    registers: [register],
  });

/** SQLSTATE of a deadlock / serialization failure, or null for anything else. */
export function getDeadlockRetrySqlState(error: unknown): string | null {
  const unwrapped = unwrapDatabaseError(error);
  if (!unwrapped || typeof unwrapped !== "object") return null;
  const code = String((unwrapped as { code?: unknown }).code ?? "").toUpperCase();
  return DEADLOCK_RETRY_SQLSTATES.has(code) ? code : null;
}

export function isDeadlockOrSerializationError(error: unknown): boolean {
  return getDeadlockRetrySqlState(error) !== null;
}

export interface DeadlockRetryOptions {
  /** Retries after the first attempt (default 3). */
  maxRetries?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Injectable for tests. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Jittered exponential backoff bounded to [minDelayMs, maxDelayMs]: retry n
 * waits a random delay between minDelayMs and min(maxDelayMs, minDelayMs * 2^n).
 */
export function computeDeadlockRetryDelay(
  retry: number,
  options: Pick<DeadlockRetryOptions, "minDelayMs" | "maxDelayMs" | "random"> = {},
): number {
  const min = options.minDelayMs ?? DEADLOCK_RETRY_DEFAULTS.minDelayMs;
  const max = options.maxDelayMs ?? DEADLOCK_RETRY_DEFAULTS.maxDelayMs;
  const random = options.random ?? Math.random;
  const upper = Math.min(max, min * Math.pow(2, retry));
  return Math.round(min + random() * (upper - min));
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs an idempotent database transaction, re-running it when PostgreSQL
 * aborts it with 40P01 (deadlock) or 40001 (serialization failure). Both
 * errors roll the whole transaction back, so `fn` must open its own
 * transaction and be safe to repeat. Other errors are rethrown immediately.
 *
 * Each retry increments `db_deadlock_retries_total{operation}`.
 */
export async function withDeadlockRetry<T>(
  operation: string,
  fn: () => Promise<T>,
  options: DeadlockRetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEADLOCK_RETRY_DEFAULTS.maxRetries;
  const sleep = options.sleep ?? defaultSleep;

  for (let retry = 0; ; retry++) {
    try {
      return await fn();
    } catch (error) {
      const sqlstate = getDeadlockRetrySqlState(error);
      if (!sqlstate || retry >= maxRetries) throw error;

      const delayMs = computeDeadlockRetryDelay(retry + 1, options);
      dbDeadlockRetriesTotal.inc({ operation, sqlstate });
      logger.warn(
        {
          type: "db_transaction_retry",
          operation,
          sqlstate,
          retry: retry + 1,
          maxRetries,
          delayMs,
        },
        `[DeadlockRetry] ${operation} aborted with ${sqlstate}; retrying in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }
}
