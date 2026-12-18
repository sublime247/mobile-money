/**
 * ReconciliationDisputeService
 *
 * Owns the strict state-machine transitions for the dispute SLA workflow and
 * connects them to the double-entry ledger.
 *
 * Supported statuses (this service's scope):
 *
 *   OPEN → INVESTIGATING → ESCALATED → RESOLVED_REFUND
 *                                    → RESOLVED_REJECTED
 *
 * Rules:
 *   - Every forward transition is recorded in `dispute_timeline`.
 *   - ESCALATED disputes send an operator alert via the notification router.
 *   - RESOLVED_REFUND triggers an automated ledger refund journal entry
 *     (debit Customer Balances liability, credit Mobile Money Float asset)
 *     using the double-entry LedgerService. The reference number is stored
 *     on the dispute as `resolution` for auditability.
 */

import { pool, queryRead, queryWrite } from "../config/database";
import { LedgerService } from "./ledgerService";
import logger from "../utils/logger";
import type { DisputePriority } from "../models/dispute";

// ── Status types ──────────────────────────────────────────────────────────────

export type WatchdogDisputeStatus =
  | "open"
  | "investigating"
  | "escalated"
  | "resolved_refund"
  | "resolved_rejected";

/** Full set of valid watchdog transitions (source of truth). */
const VALID_TRANSITIONS: Record<WatchdogDisputeStatus, WatchdogDisputeStatus[]> = {
  open: ["investigating", "escalated"],
  investigating: ["escalated"],
  escalated: ["resolved_refund", "resolved_rejected"],
  resolved_refund: [],
  resolved_rejected: [],
};

const TERMINAL_STATUSES: WatchdogDisputeStatus[] = ["resolved_refund", "resolved_rejected"];

// ── Errors ────────────────────────────────────────────────────────────────────

export class IllegalDisputeTransitionError extends Error {
  constructor(
    readonly disputeId: string,
    readonly from: WatchdogDisputeStatus,
    readonly to: WatchdogDisputeStatus,
  ) {
    const allowed = VALID_TRANSITIONS[from];
    super(
      `Illegal dispute transition for ${disputeId}: "${from}" → "${to}". ` +
        (allowed.length
          ? `Allowed: [${allowed.join(", ")}]`
          : `"${from}" is a terminal state.`),
    );
    this.name = "IllegalDisputeTransitionError";
  }
}

export class DisputeNotFoundError extends Error {
  constructor(readonly disputeId: string) {
    super(`Dispute ${disputeId} not found`);
    this.name = "DisputeNotFoundError";
  }
}

export class RefundPostingError extends Error {
  constructor(
    readonly disputeId: string,
    readonly cause: Error,
  ) {
    super(`Ledger refund posting failed for dispute ${disputeId}: ${cause.message}`);
    this.name = "RefundPostingError";
  }
}

// ── Row shapes ────────────────────────────────────────────────────────────────

interface DisputeRow {
  id: string;
  transaction_id: string;
  status: string;
  priority: string;
  resolution: string | null;
  assigned_to: string | null;
  amount: string | null;
  currency: string | null;
  user_id: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────

export class ReconciliationDisputeService {
  private ledger: LedgerService;

  constructor(ledgerService?: LedgerService) {
    this.ledger = ledgerService ?? new LedgerService();
  }

  // ── Transition enforcement ────────────────────────────────────────────────

  /**
   * Move a dispute to `newStatus`, enforcing the strict transition graph.
   * Writes a `dispute_timeline` entry for every successful move.
   *
   * @throws IllegalDisputeTransitionError for forbidden moves
   * @throws DisputeNotFoundError when the dispute doesn't exist
   */
  async transition(
    disputeId: string,
    newStatus: WatchdogDisputeStatus,
    actor: string,
    resolution?: string,
  ): Promise<void> {
    const dispute = await this.fetchDispute(disputeId);
    const currentStatus = dispute.status as WatchdogDisputeStatus;

    this.assertValidTransition(disputeId, currentStatus, newStatus);

    if (TERMINAL_STATUSES.includes(newStatus) && !resolution) {
      throw new Error(
        `A resolution text is required when transitioning to "${newStatus}"`,
      );
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Update dispute row
      await client.query(
        `UPDATE disputes
            SET status      = $1,
                resolution  = COALESCE($2, resolution),
                updated_at  = NOW()
          WHERE id = $3`,
        [newStatus, resolution ?? null, disputeId],
      );

      // Append timeline event
      await client.query(
        `INSERT INTO dispute_timeline
           (dispute_id, event_type, old_status, new_status, actor, description)
         VALUES ($1, 'status_change', $2, $3, $4, $5)`,
        [
          disputeId,
          currentStatus,
          newStatus,
          actor,
          resolution ?? `Transitioned by ${actor}`,
        ],
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    logger.info("[ReconciliationDisputeService] Status transition", {
      disputeId,
      from: currentStatus,
      to: newStatus,
      actor,
    });

    // Post-transition side-effects (outside the DB transaction so they don't
    // block the state change itself — failures are logged, not re-thrown)
    if (newStatus === "escalated") {
      this.notifyOperator(disputeId, dispute.priority as DisputePriority, currentStatus).catch(
        (err) =>
          logger.error("[ReconciliationDisputeService] Operator alert failed", {
            disputeId,
            err,
          }),
      );
    }

    if (newStatus === "resolved_refund") {
      await this.postRefundJournalEntry(dispute);
    }
  }

  /**
   * Escalate an overdue dispute directly to "escalated" status.
   * Called by the SLA watchdog job.
   */
  async escalateDispute(
    disputeId: string,
    priority: DisputePriority,
    currentStatus: string,
  ): Promise<void> {
    // Re-read the dispute to ensure fresh status before transition
    const dispute = await this.fetchDispute(disputeId);
    const freshStatus = dispute.status as WatchdogDisputeStatus;

    if (TERMINAL_STATUSES.includes(freshStatus)) {
      logger.debug("[ReconciliationDisputeService] Skipping terminal dispute", {
        disputeId,
        status: freshStatus,
      });
      return;
    }

    if (freshStatus === "escalated") {
      logger.debug("[ReconciliationDisputeService] Already escalated", { disputeId });
      return;
    }

    await this.transition(
      disputeId,
      "escalated",
      "system:sla-watchdog",
      `Auto-escalated by SLA watchdog: 24h response SLA breached (priority: ${priority})`,
    );
  }

  /**
   * Resolve a dispute as a refund — posts the ledger entry and sets terminal status.
   */
  async resolveAsRefund(
    disputeId: string,
    resolution: string,
    actor: string,
  ): Promise<void> {
    await this.transition(disputeId, "resolved_refund", actor, resolution);
  }

  /**
   * Resolve a dispute as rejected — no ledger posting.
   */
  async resolveAsRejected(
    disputeId: string,
    resolution: string,
    actor: string,
  ): Promise<void> {
    await this.transition(disputeId, "resolved_rejected", actor, resolution);
  }

  // ── Transition validation ─────────────────────────────────────────────────

  assertValidTransition(
    disputeId: string,
    from: WatchdogDisputeStatus,
    to: WatchdogDisputeStatus,
  ): void {
    const allowed = VALID_TRANSITIONS[from];
    if (!allowed) {
      throw new IllegalDisputeTransitionError(disputeId, from, to);
    }
    if (!allowed.includes(to)) {
      throw new IllegalDisputeTransitionError(disputeId, from, to);
    }
  }

  /**
   * Check whether a status is terminal (no further transitions accepted).
   */
  isTerminal(status: WatchdogDisputeStatus): boolean {
    return TERMINAL_STATUSES.includes(status);
  }

  // ── Ledger posting ────────────────────────────────────────────────────────

  /**
   * Post a double-entry refund journal entry when a dispute resolves as refund.
   *
   * Entries:
   *   DR  Customer Balances (2000)   — restore the customer's liability balance
   *   CR  Mobile Money Float (1100)  — reduce the float asset
   *
   * The reference number is stored on the dispute resolution field.
   */
  private async postRefundJournalEntry(dispute: DisputeRow): Promise<void> {
    // Fetch transaction amount and currency
    const txResult = await queryRead<{
      amount: string;
      currency: string;
      user_id: string;
      reference_number: string;
    }>(
      `SELECT amount::text, currency, user_id, reference_number
         FROM transactions
        WHERE id = $1`,
      [dispute.transaction_id],
    );

    if (!txResult.rows[0]) {
      logger.error("[ReconciliationDisputeService] Transaction not found for refund", {
        disputeId: dispute.id,
        transactionId: dispute.transaction_id,
      });
      return;
    }

    const tx = txResult.rows[0];
    const amount = parseFloat(tx.amount);
    const refundRef = `DISPUTE-REFUND-${dispute.id.slice(0, 8).toUpperCase()}`;

    try {
      await this.ledger.postWithdrawalRefund(
        amount,
        refundRef,
        dispute.transaction_id,
        tx.user_id,
        `Dispute ${dispute.id} resolved as refund`,
      );

      // Store the refund reference on the dispute for auditability
      await queryWrite(
        `UPDATE disputes
            SET resolution = CONCAT(resolution, E'\\nLedger ref: ', $1),
                updated_at = NOW()
          WHERE id = $2`,
        [refundRef, dispute.id],
      );

      logger.info("[ReconciliationDisputeService] Refund journal entry posted", {
        disputeId: dispute.id,
        transactionId: dispute.transaction_id,
        amount,
        refundRef,
      });
    } catch (err) {
      throw new RefundPostingError(dispute.id, err as Error);
    }
  }

  // ── Operator alert ────────────────────────────────────────────────────────

  private async notifyOperator(
    disputeId: string,
    priority: DisputePriority,
    previousStatus: string,
  ): Promise<void> {
    // Dynamic import to avoid circular deps at module load time.
    const { notificationRouter } = await import("./notificationRouter.js");
    await notificationRouter.sendDisputeNotification({
      disputeId,
      transactionId: "", // resolved inside the router from disputeId
      event: "dispute.escalated_to_senior_operator",
      status: "escalated" as any,
      message: `ESCALATION: Dispute ${disputeId} (priority: ${priority}) breached 24h SLA response window. Previous status: ${previousStatus}.`,
      metadata: { priority, previousStatus },
    });
  }

  // ── DB helpers ────────────────────────────────────────────────────────────

  private async fetchDispute(disputeId: string): Promise<DisputeRow> {
    const result = await queryRead<DisputeRow>(
      `SELECT
           d.id,
           d.transaction_id,
           d.status,
           d.priority,
           d.resolution,
           d.assigned_to,
           t.amount::text AS amount,
           t.currency,
           t.user_id
         FROM disputes d
         LEFT JOIN transactions t ON t.id = d.transaction_id
        WHERE d.id = $1`,
      [disputeId],
    );

    if (!result.rows[0]) {
      throw new DisputeNotFoundError(disputeId);
    }

    return result.rows[0];
  }
}
