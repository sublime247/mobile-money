import { pool } from "../config/database";
import { TransactionModel, TransactionStatus } from "../models/transaction";
import { MobileMoneyService } from "../services/mobilemoney/mobileMoneyService";
import { MTNProvider } from "../services/mobilemoney/providers/mtn";
import {
  recordTransactionMetrics,
  staleTransactionsResolvedTotal,
} from "../utils/metrics";
import logger from "../utils/logger";

const transactionModel = new TransactionModel();

export const STALE_NON_TERMINAL_STATUSES = [
  "pending",
  "processing",
  "awaiting_provider",
] as const;

export interface StaleTransactionRow {
  id: string;
  reference_number: string;
  provider: string;
  status?: string;
  type?: string;
  currency?: string;
  created_at: Date;
  updated_at?: Date;
}

export interface StaleTransactionAuditEvent {
  event: "stale_transaction_resolved";
  transactionId: string;
  referenceNumber: string;
  provider: string;
  previousStatus: string;
  newStatus: TransactionStatus;
  providerStatus: string;
  refundTriggered: boolean;
  reason: string;
  timestamp: string;
}

export interface StaleWatchdogOptions {
  /** Corridor SLA timeout in minutes (overrides STALE_TX_TIMEOUT_MINUTES). */
  timeoutMinutes?: number;
  /** Optional MobileMoneyService override for testing. */
  service?: Pick<MobileMoneyService, "getTransactionStatus">;
  /** Optional TransactionModel override for testing. */
  transactionModel?: Pick<TransactionModel, "updateStatus">;
  /** Optional refund trigger callback invoked when a hung order transitions to FAILED. */
  onTriggerRefund?: (
    tx: StaleTransactionRow,
    reason: string,
  ) => Promise<void>;
  /** Optional audit event emitter (defaults to structured audit logger). */
  emitAuditEvent?: (event: StaleTransactionAuditEvent) => Promise<void> | void;
  /** Skip running the proactive MTN short-interval watchdog first. */
  skipMtnProactiveWatchdog?: boolean;
  /** Action on timeout for pending orders: "expired" (default) or "failed". */
  timeoutAction?: "expired" | "failed";
}

export interface StaleWatchdogResult {
  scanned: number;
  resolved: number;
  failed: number;
  expired: number;
  refunded: number;
  errors: number;
}

export interface MtnWatchdogOptions {
  thresholdMinutes?: number;
  maxAttempts?: number;
  mtnProvider?: Pick<MTNProvider, "getTransactionStatus">;
  transactionModel?: TransactionModel;
}

export interface MtnWatchdogResult {
  resolvedSuccess: number;
  resolvedFailed: number;
  stillPending: number;
  skippedMaxAttempts: number;
  errors: number;
}

/**
 * MTN MoMo Pending Disbursement Status Polling Watchdog (#2271)
 *
 * Checks for MTN MoMo transactions that have been stuck in 'pending' for
 * longer than `thresholdMinutes` (default: 3 minutes) due to dropped/delayed
 * callbacks.
 *
 * For each stuck transaction:
 *   - Queries MTN GET /collection/v1_0/requesttopay/{referenceId}
 *   - Reconciles status to SUCCESS (Completed) or FAILED
 *   - Stops polling on terminal status or after `maxAttempts` (default: 10)
 *   - Records poll attempts, timestamps, and operator codes in audit metadata
 *   - Emits transaction event metrics on state transition
 */
export async function runMtnPendingDisbursementWatchdog(
  options: MtnWatchdogOptions = {},
): Promise<MtnWatchdogResult> {
  const thresholdMinutes =
    options.thresholdMinutes ??
    parseInt(process.env.MTN_WATCHDOG_THRESHOLD_MINUTES || "3", 10);
  const maxAttempts =
    options.maxAttempts ??
    parseInt(process.env.MTN_WATCHDOG_MAX_ATTEMPTS || "10", 10);
  const mtnProvider = options.mtnProvider ?? new MTNProvider();
  const model = options.transactionModel ?? transactionModel;

  const result = await pool.query<{
    id: string;
    reference_number: string;
    provider: string;
    currency?: string;
    metadata: Record<string, any> | null;
    created_at: Date;
  }>(
    `SELECT id, reference_number, provider, currency, metadata, created_at
     FROM transactions
     WHERE status = 'pending'
       AND LOWER(provider) IN ('mtn', 'mtn_momo', 'mtn-momo')
       AND created_at < NOW() - INTERVAL '${thresholdMinutes} minutes'
     ORDER BY created_at ASC`,
  );

  let resolvedSuccess = 0;
  let resolvedFailed = 0;
  let stillPending = 0;
  let skippedMaxAttempts = 0;
  let errors = 0;

  if (result.rows.length === 0) {
    logger.info("MTN Watchdog: No pending MTN transactions found exceeding threshold");
    return {
      resolvedSuccess,
      resolvedFailed,
      stillPending,
      skippedMaxAttempts,
      errors,
    };
  }

  logger.info(
    { count: result.rows.length, thresholdMinutes, maxAttempts },
    "MTN Watchdog: Found pending transactions requiring status query",
  );

  for (const row of result.rows) {
    try {
      const currentAttempts = Number(row.metadata?.watchdog_poll_attempts || 0);

      // Stop polling once max attempt count is reached
      if (currentAttempts >= maxAttempts) {
        skippedMaxAttempts++;
        logger.warn(
          {
            transactionId: row.id,
            reference: row.reference_number,
            currentAttempts,
            maxAttempts,
          },
          "MTN Watchdog: Reached max poll attempts for stuck pending transaction",
        );
        continue;
      }

      // Query MTN GET /collection/v1_0/requesttopay/{referenceId}
      const statusResponse = await mtnProvider.getTransactionStatus(
        row.reference_number,
      );
      const attemptNumber = currentAttempts + 1;
      const pollTimestamp = new Date().toISOString();
      const operatorStatus = statusResponse.status;
      const operatorCode =
        statusResponse.operatorCode || operatorStatus.toUpperCase();

      const historyEntry = {
        attempt: attemptNumber,
        polled_at: pollTimestamp,
        operator_status: operatorStatus,
        operator_response_code: operatorCode,
      };

      const existingHistory = Array.isArray(row.metadata?.watchdog_history)
        ? row.metadata.watchdog_history
        : [];

      const metadataPatch: Record<string, any> = {
        watchdog_poll_attempts: attemptNumber,
        watchdog_last_poll_at: pollTimestamp,
        watchdog_last_operator_status: operatorStatus,
        watchdog_last_operator_response_code: operatorCode,
        watchdog_history: [...existingHistory, historyEntry].slice(-15),
      };

      if (operatorStatus === "completed") {
        metadataPatch.watchdog_terminal_status = "SUCCESS";
        await model.patchMetadata(row.id, metadataPatch);
        await model.updateStatus(row.id, TransactionStatus.Completed);

        // Emit existing transaction metrics
        recordTransactionMetrics({
          provider: row.provider || "mtn",
          status: "completed",
          currency: row.currency || "XAF",
        });

        logger.info(
          {
            transactionId: row.id,
            reference: row.reference_number,
            operatorCode,
          },
          "MTN Watchdog: Resolved stuck pending transaction as SUCCESS",
        );
        resolvedSuccess++;
      } else if (operatorStatus === "failed") {
        metadataPatch.watchdog_terminal_status = "FAILED";
        await model.patchMetadata(row.id, metadataPatch);
        await model.updateStatus(row.id, TransactionStatus.Failed);

        recordTransactionMetrics({
          provider: row.provider || "mtn",
          status: "failed",
          currency: row.currency || "XAF",
        });

        logger.info(
          {
            transactionId: row.id,
            reference: row.reference_number,
            operatorCode,
          },
          "MTN Watchdog: Resolved stuck pending transaction as FAILED",
        );
        resolvedFailed++;
      } else {
        // Still non-terminal at operator (e.g. pending or unknown)
        await model.patchMetadata(row.id, metadataPatch);
        stillPending++;
        logger.info(
          {
            transactionId: row.id,
            reference: row.reference_number,
            attemptNumber,
            operatorStatus,
          },
          "MTN Watchdog: Polled stuck transaction, still non-terminal",
        );
      }
    } catch (err) {
      errors++;
      logger.error(
        { error: err, transactionId: row.id, reference: row.reference_number },
        "MTN Watchdog: Error polling stuck transaction status",
      );
    }
  }

  logger.info(
    {
      resolvedSuccess,
      resolvedFailed,
      stillPending,
      skippedMaxAttempts,
      errors,
    },
    "MTN Watchdog: Completed polling run",
  );

  return {
    resolvedSuccess,
    resolvedFailed,
    stillPending,
    skippedMaxAttempts,
    errors,
  };
}

/**
 * Stale Transaction Watchdog (#1793, #2654)
 * Schedule: Every hour (0 * * * *)
 *
 * Identifies transactions stuck in non-terminal states ('pending', 'processing',
 * 'awaiting_provider') beyond the corridor SLA (`STALE_TX_TIMEOUT_MINUTES`,
 * falling back to `STALE_TRANSACTION_HOURS`, default 12 hours) via an indexed
 * scan on `(status, updated_at)`.
 *
 * For each stale transaction it queries the provider status API once before
 * transitioning:
 *   - 'completed'/'successful' → finalises as completed (provider-confirmed recovery)
 *   - 'failed'/'rejected'      → finalises as failed (and triggers refund if configured)
 *   - 'pending', 'unknown', or unreachable provider:
 *       - intermediate hung states ('processing', 'awaiting_provider') or
 *         timeoutAction === 'failed' → transitions to failed and triggers refund
 *       - 'pending' (default) → transitions to expired
 *
 * Emits a structured audit event and increments `stale_transactions_resolved_total`
 * for every resolved transaction.
 */
function isMobileMoneyServiceLike(
  arg: unknown,
): arg is Pick<MobileMoneyService, "getTransactionStatus"> {
  return (
    typeof arg === "object" &&
    arg !== null &&
    typeof (arg as Pick<MobileMoneyService, "getTransactionStatus">)
      .getTransactionStatus === "function"
  );
}

export async function runStaleTransactionWatchdog(
  serviceOrOptions?:
    | Pick<MobileMoneyService, "getTransactionStatus">
    | StaleWatchdogOptions,
  optionsArg?: StaleWatchdogOptions,
): Promise<StaleWatchdogResult> {
  const passedService = isMobileMoneyServiceLike(serviceOrOptions)
    ? serviceOrOptions
    : undefined;
  const options: StaleWatchdogOptions = isMobileMoneyServiceLike(
    serviceOrOptions,
  )
    ? (optionsArg ?? {})
    : (serviceOrOptions ?? {});

  // Run proactive short-interval watchdog for MTN pending disbursements when
  // invoked by the scheduler (no explicit service override and not skipped).
  if (!passedService && !options.skipMtnProactiveWatchdog) {
    try {
      await runMtnPendingDisbursementWatchdog();
    } catch (err) {
      logger.error(
        { error: err },
        "Error running MTN pending disbursement watchdog",
      );
    }
  }

  const rawTimeoutMinutes =
    options.timeoutMinutes ??
    (process.env.STALE_TX_TIMEOUT_MINUTES !== undefined
      ? parseInt(process.env.STALE_TX_TIMEOUT_MINUTES, 10)
      : undefined);
  const useMinutes =
    typeof rawTimeoutMinutes === "number" &&
    Number.isFinite(rawTimeoutMinutes) &&
    rawTimeoutMinutes > 0;

  const staleHours = parseInt(process.env.STALE_TRANSACTION_HOURS || "12", 10);
  const intervalClause = useMinutes
    ? `INTERVAL '${rawTimeoutMinutes} minutes'`
    : `INTERVAL '${staleHours} hours'`;

  const result = await pool.query<StaleTransactionRow>(
    `SELECT id, reference_number, provider, status, currency, created_at, updated_at
     FROM transactions
     WHERE status IN ('pending', 'processing', 'awaiting_provider')
       AND updated_at < NOW() - ${intervalClause}
     ORDER BY updated_at ASC`,
  );

  if (result.rows.length === 0) {
    logger.info("No stale transactions found");
    return {
      scanned: 0,
      resolved: 0,
      failed: 0,
      expired: 0,
      refunded: 0,
      errors: 0,
    };
  }

  logger.info(
    useMinutes
      ? { count: result.rows.length, timeoutMinutes: rawTimeoutMinutes }
      : { count: result.rows.length, thresholdHours: staleHours },
    "Found stale transactions",
  );

  const mobileMoneyService =
    passedService ?? options.service ?? new MobileMoneyService();
  const model = options.transactionModel ?? transactionModel;
  const emitAudit =
    options.emitAuditEvent ??
    ((event: StaleTransactionAuditEvent) => {
      logger.info({ audit: event }, "Stale transaction audit event");
    });

  let resolved = 0;
  let failed = 0;
  let expired = 0;
  let refunded = 0;
  let errors = 0;

  for (const row of result.rows) {
    try {
      const previousStatus = row.status || "pending";
      const providerLabel = row.provider || "unknown";

      // Query provider status API once before transitioning state.
      const statusResponse = await mobileMoneyService.getTransactionStatus(
        row.provider as any,
        row.reference_number,
      );

      let newStatus: TransactionStatus;
      let providerStatus = "unreachable";
      let refundTriggered = false;
      let reason: string;

      if (statusResponse.success && statusResponse.data) {
        providerStatus = statusResponse.data.status;

        if (providerStatus === "completed" || providerStatus === "successful") {
          newStatus = TransactionStatus.Completed;
          reason = "provider_confirmed_completed";
          await model.updateStatus(row.id, TransactionStatus.Completed);
          logger.info(
            { transactionId: row.id, reference: row.reference_number },
            "Resolved stale transaction as completed",
          );
          resolved++;
        } else if (
          providerStatus === "failed" ||
          providerStatus === "rejected"
        ) {
          newStatus = TransactionStatus.Failed;
          reason = "provider_confirmed_failed";
          await model.updateStatus(row.id, TransactionStatus.Failed);
          if (options.onTriggerRefund) {
            await options.onTriggerRefund(row, reason);
            refundTriggered = true;
            refunded++;
          }
          logger.info(
            { transactionId: row.id, reference: row.reference_number },
            "Resolved stale transaction as failed",
          );
          resolved++;
          failed++;
        } else {
          const shouldFail =
            options.timeoutAction === "failed" ||
            (options.timeoutAction !== "expired" &&
              (previousStatus === "processing" ||
                previousStatus === "awaiting_provider"));

          if (shouldFail) {
            newStatus = TransactionStatus.Failed;
            reason = `corridor_sla_timeout_${providerStatus}`;
            await model.updateStatus(row.id, TransactionStatus.Failed);
            if (options.onTriggerRefund) {
              await options.onTriggerRefund(row, reason);
              refundTriggered = true;
              refunded++;
            }
            logger.warn(
              {
                transactionId: row.id,
                reference: row.reference_number,
                previousStatus,
                providerStatus,
                refundTriggered,
              },
              "Failed stale transaction after corridor SLA timeout",
            );
            failed++;
          } else {
            newStatus = TransactionStatus.Expired;
            reason = `provider_non_terminal_${providerStatus}`;
            await model.updateStatus(row.id, TransactionStatus.Expired);
            logger.warn(
              {
                transactionId: row.id,
                reference: row.reference_number,
                providerStatus,
              },
              "Expired stale transaction (still pending/unknown at provider)",
            );
            expired++;
          }
        }
      } else {
        const shouldFail =
          options.timeoutAction === "failed" ||
          (options.timeoutAction !== "expired" &&
            (previousStatus === "processing" ||
              previousStatus === "awaiting_provider"));

        if (shouldFail) {
          newStatus = TransactionStatus.Failed;
          reason = "provider_status_unreachable";
          await model.updateStatus(row.id, TransactionStatus.Failed);
          if (options.onTriggerRefund) {
            await options.onTriggerRefund(row, reason);
            refundTriggered = true;
            refunded++;
          }
          logger.warn(
            {
              transactionId: row.id,
              reference: row.reference_number,
              previousStatus,
              error: statusResponse.error,
              refundTriggered,
            },
            "Failed stale transaction (provider status check failed)",
          );
          failed++;
        } else {
          newStatus = TransactionStatus.Expired;
          reason = "provider_status_unreachable";
          await model.updateStatus(row.id, TransactionStatus.Expired);
          logger.warn(
            {
              transactionId: row.id,
              reference: row.reference_number,
              error: statusResponse.error,
            },
            "Expired stale transaction (provider status check failed)",
          );
          expired++;
        }
      }

      staleTransactionsResolvedTotal.inc({
        provider: providerLabel,
        outcome: newStatus,
      });

      await emitAudit({
        event: "stale_transaction_resolved",
        transactionId: row.id,
        referenceNumber: row.reference_number,
        provider: providerLabel,
        previousStatus,
        newStatus,
        providerStatus,
        refundTriggered,
        reason,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      logger.error(
        { error: err, transactionId: row.id },
        "Error processing stale transaction",
      );
      errors++;
    }
  }

  logger.info(
    { resolved, expired, errors },
    "Stale transaction watchdog completed",
  );

  return {
    scanned: result.rows.length,
    resolved,
    failed,
    expired,
    refunded,
    errors,
  };
}
