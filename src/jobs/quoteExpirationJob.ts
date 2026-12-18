import { pool } from "../config/database";
import logger from "../utils/logger";
import { expireStaleQuotes } from "../services/sep38/quoteService";

export const DEFAULT_QUOTE_PURGE_BATCH_SIZE = 1000;
export const DEFAULT_QUOTE_PURGE_RETENTION_DAYS = 30;

export interface QuotePurgeOptions {
  /** Number of rows to delete per batch (default: 1000). */
  batchSize?: number;
  /** Minimum age past `expires_at` in days before purging (default: 30). */
  retentionDays?: number;
  /** Optional safety cap on batches per invocation (unlimited when omitted). */
  maxBatches?: number;
  /** Optional DB query runner override for testing. */
  query?: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rowCount?: number | null; rows?: unknown[] }>;
  /** Optional monotonic/wall clock override in ms for deterministic tests. */
  nowMs?: () => number;
}

export interface QuotePurgeResult {
  totalPurged: number;
  batchesProcessed: number;
  retentionDays: number;
  batchSize: number;
  durationMs: number;
}

const PURGE_BATCH_SQL_WITH_SEP31 = `
WITH candidate_quotes AS (
  SELECT q.id
  FROM sep38_quotes q
  WHERE q.status <> 'executed'
    AND q.expires_at < NOW() - ($1::int * INTERVAL '1 day')
    AND NOT EXISTS (
      SELECT 1
      FROM transactions t
      WHERE t.metadata->>'quoteId' = q.id::text
         OR t.metadata->>'quote_id' = q.id::text
    )
    AND NOT EXISTS (
      SELECT 1
      FROM sep31_transactions s
      WHERE s.quote_id::text = q.id::text
    )
  ORDER BY q.expires_at ASC
  LIMIT $2
)
DELETE FROM sep38_quotes
WHERE id IN (SELECT id FROM candidate_quotes)
RETURNING id
`;

const PURGE_BATCH_SQL_WITHOUT_SEP31 = `
WITH candidate_quotes AS (
  SELECT q.id
  FROM sep38_quotes q
  WHERE q.status <> 'executed'
    AND q.expires_at < NOW() - ($1::int * INTERVAL '1 day')
    AND NOT EXISTS (
      SELECT 1
      FROM transactions t
      WHERE t.metadata->>'quoteId' = q.id::text
         OR t.metadata->>'quote_id' = q.id::text
    )
  ORDER BY q.expires_at ASC
  LIMIT $2
)
DELETE FROM sep38_quotes
WHERE id IN (SELECT id FROM candidate_quotes)
RETURNING id
`;

function parsePositiveInt(value: number | undefined, envVar: string | undefined, fallback: number): number {
  if (value !== undefined) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError(`Expected a positive integer, received ${value}`);
    }
    return value;
  }
  if (envVar) {
    const parsed = Number.parseInt(envVar, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallback;
}

function isMissingSep31TableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; message?: string };
  return (
    err.code === "42P01" &&
    typeof err.message === "string" &&
    err.message.includes("sep31_transactions")
  );
}

/**
 * Purges expired, unexecuted SEP-38 quotes older than `retentionDays` (default 30)
 * in bounded batches (default 1,000 rows per batch) while preserving:
 *   - any executed quote (`status = 'executed'`)
 *   - any quote referenced by `transactions` or `sep31_transactions`
 *
 * Logs total purged count and execution duration on completion (#2656).
 */
export async function purgeExpiredUnexecutedQuotes(
  options: QuotePurgeOptions = {},
): Promise<QuotePurgeResult> {
  const batchSize = parsePositiveInt(
    options.batchSize,
    process.env.SEP38_QUOTE_PURGE_BATCH_SIZE,
    DEFAULT_QUOTE_PURGE_BATCH_SIZE,
  );
  const retentionDays = parsePositiveInt(
    options.retentionDays,
    process.env.SEP38_QUOTE_PURGE_RETENTION_DAYS,
    DEFAULT_QUOTE_PURGE_RETENTION_DAYS,
  );
  const maxBatches = options.maxBatches;
  if (maxBatches !== undefined && (!Number.isInteger(maxBatches) || maxBatches <= 0)) {
    throw new RangeError(`maxBatches must be a positive integer, received ${maxBatches}`);
  }

  const runQuery = options.query ?? ((text: string, params?: unknown[]) => pool.query(text, params));
  const nowMs = options.nowMs ?? (() => Date.now());
  const startedAt = nowMs();

  let totalPurged = 0;
  let batchesProcessed = 0;
  let useSep31Guard = true;

  while (maxBatches === undefined || batchesProcessed < maxBatches) {
    let result: { rowCount?: number | null; rows?: unknown[] };
    try {
      const sql = useSep31Guard
        ? PURGE_BATCH_SQL_WITH_SEP31
        : PURGE_BATCH_SQL_WITHOUT_SEP31;
      result = (await runQuery(sql, [retentionDays, batchSize])) as {
        rowCount?: number | null;
        rows?: unknown[];
      };
    } catch (error) {
      if (useSep31Guard && isMissingSep31TableError(error)) {
        logger.warn(
          "[QuoteExpirationJob] sep31_transactions table not present; retrying purge with transactions guard only",
        );
        useSep31Guard = false;
        continue;
      }
      throw error;
    }

    const deletedCount =
      typeof result?.rowCount === "number"
        ? result.rowCount
        : Array.isArray(result?.rows)
          ? result.rows.length
          : 0;

    batchesProcessed += 1;
    totalPurged += deletedCount;

    if (deletedCount < batchSize) {
      break;
    }
  }

  const durationMs = Math.max(0, nowMs() - startedAt);

  logger.info(
    {
      totalPurged,
      batchesProcessed,
      retentionDays,
      batchSize,
      durationMs,
    },
    "[QuoteExpirationJob] Completed stale unexecuted SEP-38 quote purge",
  );

  return {
    totalPurged,
    batchesProcessed,
    retentionDays,
    batchSize,
    durationMs,
  };
}

/**
 * Scheduled entrypoint for purging expired unexecuted SEP-38 quotes (#2656).
 */
export async function runQuotePurgeJob(
  options: QuotePurgeOptions = {},
): Promise<QuotePurgeResult> {
  logger.info(
    "[QuoteExpirationJob] Starting purge of stale unexecuted SEP-38 quotes",
  );
  try {
    return await purgeExpiredUnexecutedQuotes(options);
  } catch (error) {
    logger.error(
      { error },
      "[QuoteExpirationJob] Error occurred while purging stale unexecuted SEP-38 quotes",
    );
    throw error;
  }
}

/**
 * SEP-38 Quote Expiration Job
 *
 * Sweeps firm quotes that have passed their `expires_at` timestamp and are
 * still in `active` or `pending_execution` status, transitions them to `expired`,
 * releases any reserved liquidity back to the pool, and evicts them from the cache.
 */
export async function runQuoteExpirationJob(): Promise<void> {
  logger.info("[QuoteExpirationJob] Starting sweep for expired SEP-38 firm quotes");
  try {
    const expiredCount = await expireStaleQuotes();
    if (expiredCount > 0) {
      logger.info(
        { expiredCount },
        "[QuoteExpirationJob] Successfully swept expired SEP-38 quotes",
      );
    } else {
      logger.debug("[QuoteExpirationJob] No expired SEP-38 quotes found");
    }
  } catch (error) {
    logger.error(
      { error },
      "[QuoteExpirationJob] Error occurred while sweeping expired SEP-38 quotes",
    );
  }
}
