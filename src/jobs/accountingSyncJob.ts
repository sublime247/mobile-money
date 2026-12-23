/**
 * AccountingSyncJob
 *
 * Pushes settled mobile-money and Stellar journal entries to Xero / QuickBooks
 * in batches, tracking a watermark per connection so network interruptions
 * resume without duplicating entries.
 *
 * Watermark strategy:
 *   Each connection has a row in `accounting_sync_watermarks`
 *   (connection_id PK, last_synced_at TIMESTAMPTZ).  On each run we fetch all
 *   transactions whose `updated_at > last_synced_at` and push them in one
 *   batch per connection.  On success the watermark is advanced to the
 *   `MAX(updated_at)` of the processed batch.  On failure the watermark is
 *   left unchanged so the next run retries the same window.
 *
 * Deduplication:
 *   Before pushing each transaction the job checks `accounting_sync_queue`
 *   (transaction_id, connection_id, status).  Rows with status = 'synced'
 *   are skipped.  New or 'failed' rows are (re-)pushed.
 *
 * Token refresh:
 *   `AccountingService.ensureConnectionTokenValid` is called once per
 *   connection at the start of each batch so a stale token never causes a
 *   mid-batch failure.
 */

import cron from "node-cron";
import { pool } from "../config/database";
import { AccountingService } from "../services/accounting";
import { withSingletonLock } from "./jobLock";
import logger from "../utils/logger";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SyncBatchResult {
  connectionId: string;
  provider: string;
  attempted: number;
  succeeded: number;
  skipped: number;
  failed: number;
  newWatermark: string | null;
  error: string | null;
}

export interface AccountingSyncJobResult {
  date: string;
  connections: SyncBatchResult[];
  totalSucceeded: number;
  totalFailed: number;
}

// ── Watermark helpers ─────────────────────────────────────────────────────────

/**
 * Read the last-synced watermark for a connection.
 * Returns the epoch when no watermark exists (sync everything from the start).
 */
async function getWatermark(connectionId: string): Promise<Date> {
  const result = await pool.query<{ last_synced_at: Date }>(
    `SELECT last_synced_at
       FROM accounting_sync_watermarks
      WHERE connection_id = $1`,
    [connectionId],
  );
  return result.rows[0]?.last_synced_at ?? new Date(0);
}

/**
 * Advance the watermark to `newTs` only when it is strictly newer than the
 * stored value.  Uses an upsert so the first call also creates the row.
 */
async function advanceWatermark(
  connectionId: string,
  newTs: Date,
): Promise<void> {
  await pool.query(
    `INSERT INTO accounting_sync_watermarks (connection_id, last_synced_at)
     VALUES ($1, $2)
     ON CONFLICT (connection_id)
     DO UPDATE SET last_synced_at = GREATEST(accounting_sync_watermarks.last_synced_at, EXCLUDED.last_synced_at)`,
    [connectionId, newTs],
  );
}

// ── Transaction fetching ──────────────────────────────────────────────────────

interface SyncableTransaction {
  id: string;
  user_id: string;
  type: string;
  amount: number;
  fee: number;
  currency: string;
  reference_number: string;
  provider: string;
  created_at: Date;
  updated_at: Date;
}

async function fetchPendingTransactions(
  connectionId: string,
  since: Date,
  batchSize = 500,
): Promise<SyncableTransaction[]> {
  // Pull settled transactions that are either new or previously failed for
  // this connection.  "new" means no row in accounting_sync_queue yet.
  const result = await pool.query<SyncableTransaction>(
    `SELECT
         t.id,
         t.user_id,
         t.type,
         t.amount::float AS amount,
         COALESCE(t.fee, 0)::float AS fee,
         COALESCE(t.currency, 'USD') AS currency,
         t.reference_number,
         COALESCE(t.provider, '') AS provider,
         t.created_at,
         t.updated_at
       FROM transactions t
       LEFT JOIN accounting_sync_queue q
         ON q.transaction_id = t.id AND q.connection_id = $1
      WHERE t.status = 'completed'
        AND t.updated_at > $2
        AND (q.status IS NULL OR q.status = 'failed')
      ORDER BY t.updated_at ASC
      LIMIT $3`,
    [connectionId, since, batchSize],
  );
  return result.rows;
}

// ─────────────────────────────────────────────────────────────────────────────

export class AccountingSyncJob {
  private accountingService: AccountingService;
  private isRunning = false;

  constructor(accountingService?: AccountingService) {
    this.accountingService = accountingService ?? new AccountingService();
  }

  start(): void {
    // Daily full-sync at 02:00 UTC
    cron.schedule("0 2 * * *", async () => {
      await withSingletonLock("accounting-sync", () => this.runSync(), {
        ttlMs: 2 * 60 * 60_000,
      });
    });

    // Hourly watermark-based incremental sync
    cron.schedule("0 * * * *", async () => {
      await withSingletonLock("accounting-sync", () => this.runSync(), {
        ttlMs: 2 * 60 * 60_000,
      });
    });

    logger.info("[AccountingSyncJob] Scheduled (daily 02:00 + hourly)");
  }

  /**
   * Run one sync cycle across all active connections.
   * Idempotent: safe to call multiple times; watermarks prevent double-posting.
   */
  async runSync(date?: string): Promise<AccountingSyncJobResult> {
    if (this.isRunning) {
      logger.warn("[AccountingSyncJob] Already running — skipping");
      return {
        date: date ?? new Date().toISOString().slice(0, 10),
        connections: [],
        totalSucceeded: 0,
        totalFailed: 0,
      };
    }

    this.isRunning = true;
    const runDate = date ?? new Date().toISOString().slice(0, 10);
    logger.info("[AccountingSyncJob] Starting sync cycle", { date: runDate });

    const batchResults: SyncBatchResult[] = [];
    let totalSucceeded = 0;
    let totalFailed = 0;

    try {
      const connections = await this.getAllActiveConnections();

      for (const conn of connections) {
        const batchResult = await this.syncConnection(conn.id, conn.provider);
        batchResults.push(batchResult);
        totalSucceeded += batchResult.succeeded;
        totalFailed += batchResult.failed;
      }
    } finally {
      this.isRunning = false;
    }

    logger.info("[AccountingSyncJob] Sync cycle complete", {
      date: runDate,
      totalSucceeded,
      totalFailed,
    });

    return { date: runDate, connections: batchResults, totalSucceeded, totalFailed };
  }

  /**
   * Sync a single connection:
   *   1. Refresh OAuth token if expired.
   *   2. Fetch transactions since the watermark.
   *   3. Push each in turn, skipping already-synced ones.
   *   4. Advance watermark on success.
   */
  async syncConnection(
    connectionId: string,
    provider: string,
  ): Promise<SyncBatchResult> {
    const result: SyncBatchResult = {
      connectionId,
      provider,
      attempted: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      newWatermark: null,
      error: null,
    };

    try {
      // ── 1. Ensure token is valid before the batch ──────────────────────
      await this.accountingService.ensureConnectionTokenValid(connectionId);

      // ── 2. Fetch pending transactions since watermark ──────────────────
      const watermark = await getWatermark(connectionId);
      const transactions = await fetchPendingTransactions(connectionId, watermark);

      if (transactions.length === 0) {
        logger.debug("[AccountingSyncJob] No new transactions", { connectionId });
        return result;
      }

      result.attempted = transactions.length;
      let maxUpdatedAt = watermark;

      // ── 3. Push each transaction ───────────────────────────────────────
      for (const tx of transactions) {
        try {
          await this.accountingService.syncTransaction({
            id: tx.id,
            userId: tx.user_id,
            type: tx.type,
            amount: tx.amount,
            fee: tx.fee,
            currency: tx.currency,
            referenceNumber: tx.reference_number,
            provider: tx.provider,
            createdAt: tx.created_at,
          });

          result.succeeded++;

          if (tx.updated_at > maxUpdatedAt) {
            maxUpdatedAt = tx.updated_at;
          }
        } catch (err) {
          result.failed++;
          logger.error("[AccountingSyncJob] Transaction sync failed", {
            connectionId,
            transactionId: tx.id,
            error: (err as Error).message,
          });
        }
      }

      // ── 4. Advance watermark only when at least one succeeded ──────────
      if (result.succeeded > 0 && maxUpdatedAt > watermark) {
        await advanceWatermark(connectionId, maxUpdatedAt);
        result.newWatermark = maxUpdatedAt.toISOString();
      }
    } catch (err) {
      result.error = (err as Error).message;
      logger.error("[AccountingSyncJob] Connection sync failed", {
        connectionId,
        error: result.error,
      });
    }

    return result;
  }

  // ── Manual triggers (admin / testing) ────────────────────────────────────

  async triggerSync(date?: string): Promise<AccountingSyncJobResult> {
    return this.runSync(date);
  }

  /** Reset watermark for a connection (useful for full re-sync). */
  async resetWatermark(connectionId: string): Promise<void> {
    await pool.query(
      `DELETE FROM accounting_sync_watermarks WHERE connection_id = $1`,
      [connectionId],
    );
    logger.info("[AccountingSyncJob] Watermark reset", { connectionId });
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private async getAllActiveConnections(): Promise<
    Array<{ id: string; provider: string }>
  > {
    const result = await pool.query<{ id: string; provider: string }>(
      "SELECT id, provider FROM accounting_connections WHERE is_active = true ORDER BY created_at ASC",
    );
    return result.rows;
  }
}

export const accountingSyncJob = new AccountingSyncJob();
