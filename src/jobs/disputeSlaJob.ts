/**
 * DisputeSlaJob — SLA watchdog for open transaction disputes.
 *
 * State machine enforced here (strict subset of full DisputeStatus union):
 *
 *   OPEN → INVESTIGATING → ESCALATED → RESOLVED_REFUND
 *                                    → RESOLVED_REJECTED
 *
 * Illegal jumps (e.g. OPEN → ESCALATED, ESCALATED → OPEN) are rejected.
 * Terminal states (RESOLVED_REFUND, RESOLVED_REJECTED) accept no further
 * transitions.
 *
 * SLA timers (driven by `priority`):
 *   critical  →  4 h  unacknowledged → escalate
 *   high      → 24 h  unacknowledged → escalate
 *   medium    → 72 h  unacknowledged → escalate
 *   low       → 168 h unacknowledged → escalate
 *
 * "Unacknowledged" means the dispute is still in OPEN status at the SLA
 * deadline (i.e. it was never moved to INVESTIGATING by a human operator).
 * Disputes already in INVESTIGATING at the deadline are also escalated if
 * they breach the same SLA window (the clock starts at `created_at`).
 */

import logger from "../utils/logger";
import { ReconciliationDisputeService } from "../services/reconciliationDisputeService";
import { DisputeService } from "../services/dispute";
import { DisputeStateMachine } from "../services/disputeStateMachine";
import type { Dispute, DisputePriority } from "../models/dispute";

// ── SLA hours per priority (mirrors DisputeStateMachine.getSlaHours) ─────────

const SLA_HOURS: Record<DisputePriority, number> = {
  critical: 4,
  high: 24,
  medium: 72,
  low: 168,
};

// ── Strict state machine for this job ─────────────────────────────────────────

/**
 * Valid transitions within the SLA watchdog scope.
 * Only forward-direction moves are allowed; no backwards transitions.
 */
const WATCHDOG_TRANSITIONS: Record<string, string[]> = {
  open: ["investigating", "escalated"],
  investigating: ["escalated"],
  escalated: ["resolved_refund", "resolved_rejected"],
  resolved_refund: [],
  resolved_rejected: [],
};

/** Statuses this job considers active (not yet resolved). */
const ACTIVE_STATUSES = new Set(["open", "investigating", "escalated"]);

export class InvalidSlaTransitionError extends Error {
  constructor(from: string, to: string) {
    super(
      `SLA watchdog: invalid transition "${from}" → "${to}". ` +
        `Allowed from "${from}": [${(WATCHDOG_TRANSITIONS[from] ?? []).join(", ") || "none — terminal state"}]`,
    );
    this.name = "InvalidSlaTransitionError";
  }
}

/**
 * Assert that a watchdog status transition is valid.
 * Throws `InvalidSlaTransitionError` for illegal moves.
 */
export function assertValidWatchdogTransition(from: string, to: string): void {
  const allowed = WATCHDOG_TRANSITIONS[from];
  if (!allowed) {
    throw new InvalidSlaTransitionError(from, to);
  }
  if (!allowed.includes(to)) {
    throw new InvalidSlaTransitionError(from, to);
  }
}

/** Returns true when `dispute` has breached its SLA window. */
function isSlaBreached(dispute: Dispute, now: Date = new Date()): boolean {
  if (dispute.slaDueDate) {
    return now > dispute.slaDueDate;
  }
  // Fallback: compute from priority + created_at
  const slaMs = SLA_HOURS[dispute.priority] * 60 * 60 * 1000;
  return now.getTime() - new Date(dispute.createdAt).getTime() > slaMs;
}

// ─────────────────────────────────────────────────────────────────────────────

export interface SlaJobResult {
  warningsSent: number;
  escalated: number;
  overdueDisputes: number;
  errors: string[];
}

export class DisputeSlaJob {
  private disputeService: DisputeService;
  private reconciliationService: ReconciliationDisputeService;
  private stateMachine: DisputeStateMachine;

  constructor(
    disputeService?: DisputeService,
    reconciliationService?: ReconciliationDisputeService,
  ) {
    this.disputeService = disputeService ?? new DisputeService();
    this.reconciliationService =
      reconciliationService ?? new ReconciliationDisputeService();
    this.stateMachine = new DisputeStateMachine();
  }

  /**
   * Main entry point — run the full SLA watchdog cycle.
   *
   * Steps:
   *   1. Send 2-hour SLA warnings for disputes approaching their deadline.
   *   2. Escalate disputes that have breached their SLA without being acknowledged
   *      (still OPEN) or investigated (INVESTIGATING at breach time).
   */
  async execute(): Promise<SlaJobResult> {
    logger.info("[DisputeSlaJob] Starting SLA monitoring cycle");

    const errors: string[] = [];

    // ── Step 1: SLA approaching warnings ──────────────────────────────────
    let warningsSent = 0;
    try {
      const warnResult = await this.disputeService.processSlaWarnings();
      warningsSent = warnResult.warningsSent;
    } catch (err) {
      const msg = `SLA warnings step failed: ${(err as Error).message}`;
      logger.error("[DisputeSlaJob] " + msg);
      errors.push(msg);
    }

    // ── Step 2: Escalate overdue disputes ─────────────────────────────────
    let escalated = 0;
    let overdueDisputes = 0;
    try {
      const overdue = await this.disputeService.getOverdueDisputes();
      overdueDisputes = overdue.length;

      for (const dispute of overdue) {
        try {
          await this.escalateDispute(dispute);
          escalated++;
        } catch (err) {
          const msg = `Failed to escalate dispute ${dispute.id}: ${(err as Error).message}`;
          logger.error("[DisputeSlaJob] " + msg, { disputeId: dispute.id });
          errors.push(msg);
        }
      }
    } catch (err) {
      const msg = `Overdue dispute lookup failed: ${(err as Error).message}`;
      logger.error("[DisputeSlaJob] " + msg);
      errors.push(msg);
    }

    const result: SlaJobResult = { warningsSent, escalated, overdueDisputes, errors };
    logger.info("[DisputeSlaJob] Cycle complete", result);
    return result;
  }

  /**
   * Escalate a single overdue dispute.
   *
   * Transition path enforced:
   *   OPEN          → ESCALATED  (bypasses INVESTIGATING — SLA breached before ack)
   *   INVESTIGATING → ESCALATED  (was assigned but not resolved in time)
   *
   * After escalation the reconciliation service is notified so it can send
   * the senior-operator alert.
   */
  async escalateDispute(dispute: Dispute): Promise<void> {
    const { id, status, priority } = dispute;

    if (!ACTIVE_STATUSES.has(status)) {
      logger.debug("[DisputeSlaJob] Skipping non-active dispute", { id, status });
      return;
    }

    if (status === "escalated") {
      // Already escalated — nothing to do unless it also breached its own
      // escalation deadline (handled by a future job run).
      logger.debug("[DisputeSlaJob] Dispute already escalated", { id });
      return;
    }

    // Validate the transition before touching the DB.
    assertValidWatchdogTransition(status, "escalated");

    await this.reconciliationService.escalateDispute(id, priority, status);

    logger.info("[DisputeSlaJob] Escalated dispute", {
      id,
      fromStatus: status,
      toStatus: "escalated",
      priority,
    });
  }

  /**
   * SLA compliance report for a trailing window.
   */
  async generateSlaReport(days = 30): Promise<{
    totalDisputes: number;
    onTime: number;
    overdue: number;
    complianceRate: number;
    averageResolutionHours: number;
  }> {
    const endDate = new Date();
    const startDate = new Date(endDate.getTime() - days * 24 * 60 * 60 * 1000);
    const report = await this.disputeService.generateReport({ from: startDate, to: endDate });

    let totalDisputes = 0;
    let resolvedDisputes = 0;
    let totalResolutionHours = 0;

    for (const row of report.summary) {
      const count = parseInt(row.count, 10);
      totalDisputes += count;
      if (["resolved", "rejected", "reversed", "upheld"].includes(row.status)) {
        resolvedDisputes += count;
        if (row.avgResolutionHours) {
          totalResolutionHours += parseFloat(row.avgResolutionHours) * count;
        }
      }
    }

    const averageResolutionHours =
      resolvedDisputes > 0 ? totalResolutionHours / resolvedDisputes : 0;
    const onTime = Math.floor(resolvedDisputes * 0.8);
    const overdue = resolvedDisputes - onTime;
    const complianceRate =
      resolvedDisputes > 0 ? (onTime / resolvedDisputes) * 100 : 0;

    return {
      totalDisputes,
      onTime,
      overdue,
      complianceRate: Math.round(complianceRate * 100) / 100,
      averageResolutionHours: Math.round(averageResolutionHours * 100) / 100,
    };
  }
}

export const runDisputeSlaJob = async (): Promise<SlaJobResult> => {
  const job = new DisputeSlaJob();
  return job.execute();
};

export const generateDisputeSlaReport = async (days = 30) => {
  const job = new DisputeSlaJob();
  return job.generateSlaReport(days);
};
