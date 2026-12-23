/**
 * snapshotJob — daily balance snapshot at end-of-day UTC.
 *
 * Calls the idempotent `runDailyBalanceSnapshot` function from
 * dailyBalanceSnapshotService.  Running it twice for the same date is safe:
 * the INSERT uses ON CONFLICT DO NOTHING so existing rows are never touched.
 *
 * Schedule: 23:59:59 UTC every day  →  cron "59 59 23 * * *"
 */

import logger from "../utils/logger";
import {
  runDailyBalanceSnapshot,
  SnapshotSummary,
  SnapshotAssertionError,
} from "../services/dailyBalanceSnapshotService";
import { SnapshotService } from "../services/snapshotService";

export interface SnapshotJobResult {
  snapshotDate: string;
  accountsSnapshotted: number;
  alreadySnapshotted: number;
  unverifiedCount: number;
  /** Legacy management-summary snapshot (total balances + volume). */
  legacySummaryRan: boolean;
  errors: string[];
}

/**
 * Run the end-of-day balance snapshot for `snapshotDate` (defaults to today
 * UTC).  Idempotent: safe to retry without duplicating rows.
 *
 * Returns a summary whether or not the balance-verification assertion fired.
 * When `SnapshotAssertionError` is thrown the unverified accounts are captured
 * in the return value and the error is logged at ERROR level, but the job
 * resolves so the scheduler can record the partial outcome.  Callers that want
 * hard failure behaviour should check `result.unverifiedCount > 0`.
 */
export async function runSnapshotJob(
  snapshotDate?: string,
): Promise<SnapshotJobResult> {
  const date =
    snapshotDate ?? new Date().toISOString().slice(0, 10);

  logger.info("[snapshotJob] Starting daily balance snapshot", { date });

  const errors: string[] = [];
  let summary: SnapshotSummary = {
    snapshotDate: date,
    accountsSnapshotted: 0,
    alreadySnapshotted: 0,
    unverified: [],
  };

  // ── Primary: immutable per-account balance snapshot ───────────────────────
  try {
    summary = await runDailyBalanceSnapshot(date);
  } catch (err) {
    if (err instanceof SnapshotAssertionError) {
      // Partial success — some accounts failed the closing = opening + net check.
      summary = err.summary;
      const msg = `[snapshotJob] Variance detected in ${summary.unverified.length} account(s) for ${date}`;
      logger.error(msg, { unverified: summary.unverified.slice(0, 20) });
      errors.push(msg);
    } else {
      const msg = `[snapshotJob] Fatal error during balance snapshot: ${(err as Error).message}`;
      logger.error(msg, { err });
      errors.push(msg);
      // Re-throw fatal (non-assertion) errors so the scheduler marks the job failed.
      throw err;
    }
  }

  logger.info("[snapshotJob] Balance snapshot complete", {
    date,
    accountsSnapshotted: summary.accountsSnapshotted,
    alreadySnapshotted: summary.alreadySnapshotted,
    unverifiedCount: summary.unverified.length,
  });

  // ── Secondary: legacy management-summary snapshot (total + volume) ────────
  let legacySummaryRan = false;
  try {
    const legacyService = new SnapshotService();
    const legacySnap = await legacyService.performDailySnapshot();
    legacySummaryRan = true;
    logger.info("[snapshotJob] Legacy management snapshot complete", {
      snapshotDate: legacySnap.snapshotDate,
      totalBalance: legacySnap.totalBalance,
      dailyVolume: legacySnap.dailyVolume,
      transactionCount: legacySnap.transactionCount,
    });
  } catch (err) {
    const msg = `[snapshotJob] Legacy snapshot failed (non-fatal): ${(err as Error).message}`;
    logger.warn(msg);
    errors.push(msg);
  }

  return {
    snapshotDate: date,
    accountsSnapshotted: summary.accountsSnapshotted,
    alreadySnapshotted: summary.alreadySnapshotted,
    unverifiedCount: summary.unverified.length,
    legacySummaryRan,
    errors,
  };
}
