import { pool } from "../config/database";
import { TransactionModel } from "../models/transaction";
import logger from "../utils/logger";
import { runKycRetentionPurge } from "../services/kycRetentionService";

const transactionModel = new TransactionModel();

/** Idempotency records are kept for 7 days by default (issue #2666). */
export const DEFAULT_IDEMPOTENCY_RETENTION_DAYS = 7;
export const DEFAULT_IDEMPOTENCY_PURGE_BATCH_SIZE = 1000;
export const DEFAULT_IDEMPOTENCY_PURGE_MAX_BATCHES = 100;

export interface IdempotencyPurgeOptions {
  retentionDays?: number;
  batchSize?: number;
  /** Upper bound on batches per run so one run cannot monopolise the table. */
  maxBatches?: number;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Deletes `idempotency_keys` rows older than the retention window in bounded
 * batches, so each DELETE holds row locks briefly and WAL stays smooth.
 * Returns the number of rows removed.
 */
export async function purgeExpiredIdempotencyRecords(
  options: IdempotencyPurgeOptions = {},
): Promise<number> {
  const retentionDays =
    options.retentionDays ??
    positiveInt(
      process.env.IDEMPOTENCY_RETENTION_DAYS,
      DEFAULT_IDEMPOTENCY_RETENTION_DAYS,
    );
  const batchSize =
    options.batchSize ??
    positiveInt(
      process.env.IDEMPOTENCY_PURGE_BATCH_SIZE,
      DEFAULT_IDEMPOTENCY_PURGE_BATCH_SIZE,
    );
  const maxBatches = options.maxBatches ?? DEFAULT_IDEMPOTENCY_PURGE_MAX_BATCHES;

  let purged = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await pool.query(
      `DELETE FROM idempotency_keys
       WHERE key IN (
         SELECT key FROM idempotency_keys
         WHERE created_at < NOW() - make_interval(days => $1::int)
         ORDER BY created_at
         LIMIT $2
       )`,
      [retentionDays, batchSize],
    );
    const deleted = result?.rowCount ?? 0;
    purged += deleted;
    if (deleted < batchSize) break;
  }

  return purged;
}

/**
 * Cleanup Job
 * Schedule: Daily at 2:00 AM (0 2 * * *)
 * Deletes transactions older than LOG_RETENTION_DAYS (default: 90 days)
 * that are in a terminal state (completed, failed, or cancelled).
 *
 * Purges idempotency_keys records older than IDEMPOTENCY_RETENTION_DAYS
 * (default: 7 days) in bounded batches.
 *
 * Also runs KYC data retention purge for closed accounts whose identity
 * documents exceed the legal retention window (default: 5 years).
 */
export async function runCleanupJob(): Promise<void> {
  const retentionDays = parseInt(process.env.LOG_RETENTION_DAYS || "90", 10);
  const expiredKeyCount =
    await transactionModel.releaseAllExpiredIdempotencyKeys();

  const result = await pool.query(
    `DELETE FROM transactions
     WHERE status IN ('completed', 'failed', 'cancelled')
       AND created_at < NOW() - INTERVAL '${retentionDays} days'`,
  );
  const deletedCount = result?.rowCount ?? 0;

  logger.info(
    `[cleanup] Deleted ${deletedCount} old transaction(s) older than ${retentionDays} days`,
  );
  logger.info(`[cleanup] Released ${expiredKeyCount} expired idempotency key(s)`);

  try {
    const purgedIdempotencyRecords = await purgeExpiredIdempotencyRecords();
    logger.info(
      `[cleanup] Purged ${purgedIdempotencyRecords} expired idempotency record(s)`,
    );
  } catch (error) {
    logger.error({ error }, "[cleanup] Idempotency record purge failed");
  }

  try {
    const kycResult = await runKycRetentionPurge();
    logger.info(
      {
        purgedCount: kycResult.purgedCount,
        skippedCount: kycResult.skippedCount,
        errors: kycResult.errors.length,
      },
      "[cleanup] KYC retention purge completed",
    );
  } catch (error) {
    logger.error({ error }, "[cleanup] KYC retention purge failed");
  }
}
