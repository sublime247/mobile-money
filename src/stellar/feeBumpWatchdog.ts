import * as StellarSdk from "@stellar/stellar-sdk";
import {
  getFeeBumpConfig,
  getNetworkPassphrase,
  getStellarServer,
} from "../config/stellar";
import { pool } from "../config/database";
import { TransactionModel } from "../models/transaction";
import logger from "../utils/logger";
import {
  createFeeBumpForPendingTransaction,
  PendingFeeBumpOptions,
  PendingFeeBumpResult,
  SubmitTransactionResult,
  submitTransaction,
} from "./transactions";
import {
  ESCALATION_THRESHOLD_MS,
  isPastEscalationThreshold,
  LEDGER_CLOSE_TIME_MS,
  planFeeBumpEscalation,
} from "./feeBumpEscalator";

export const DEFAULT_PENDING_TRANSACTION_AGE_MS = ESCALATION_THRESHOLD_MS;
export const DEFAULT_MAX_FEE_BUMPS = 3;
export const DEFAULT_LEDGER_CLOSE_TIME_MS = LEDGER_CLOSE_TIME_MS;

export interface PendingStellarTransaction {
  id: string;
  hash: string;
  envelope: string;
  submittedAt: string | number;
  feeBumps?: unknown[];
  metadata?: Record<string, unknown>;
}

export interface FeeBumpWatchdogOptions {
  ageThresholdMs?: number;
  ledgerCloseTimeMs?: number;
  maxFeeBumps?: number;
  /** Fee ceiling in stroops; defaults to the configured maximum fee. */
  maxFee?: number;
  now?: () => number;
  loadPending?: () => Promise<PendingStellarTransaction[]>;
  getLedgerClosedAt?: () => Promise<number>;
  isConfirmed?: (hash: string) => Promise<boolean>;
  bumpFee?: (
    envelope: string,
    options: PendingFeeBumpOptions,
  ) => PendingFeeBumpResult;
  submit?: (envelope: string) => Promise<SubmitTransactionResult>;
  onBumped?: (
    record: PendingStellarTransaction,
    bump: PendingFeeBumpResult,
    result: SubmitTransactionResult,
  ) => Promise<void>;
}

export interface FeeBumpWatchdogResult {
  inspected: number;
  bumped: number;
  confirmed: number;
  skipped: number;
  failed: number;
}

/** Parse the un-bumped inner transaction from a stored envelope. */
export function readInnerTransaction(envelope: string): StellarSdk.Transaction {
  const parsed = StellarSdk.TransactionBuilder.fromXDR(
    envelope,
    getNetworkPassphrase(),
  );
  return parsed instanceof StellarSdk.FeeBumpTransaction
    ? (parsed.innerTransaction as StellarSdk.Transaction)
    : (parsed as StellarSdk.Transaction);
}

export async function loadPendingStellarTransactions(): Promise<
  PendingStellarTransaction[]
> {
  const result = await pool.query(
    `SELECT id, metadata
     FROM transactions
     WHERE status = 'pending'
       AND provider = 'stellar'
       AND metadata->'stellar'->>'transactionHash' IS NOT NULL
       AND metadata->'stellar'->>'envelope' IS NOT NULL
     LIMIT 50`,
  );

  return result.rows
    .map((row: { id: string; metadata?: Record<string, any> }) => {
      const stellar = row.metadata?.stellar ?? {};
      if (
        typeof stellar.transactionHash !== "string" ||
        typeof stellar.envelope !== "string" ||
        !stellar.submittedAt
      ) {
        return null;
      }

      return {
        id: row.id,
        hash: stellar.transactionHash,
        // Always bump the original inner envelope: a stored fee bump cannot be
        // wrapped again, so re-bumps must start from the un-bumped transaction.
        envelope: stellar.originalEnvelope ?? stellar.envelope,
        submittedAt: stellar.submittedAt,
        feeBumps: Array.isArray(stellar.feeBumps) ? stellar.feeBumps : [],
        metadata: row.metadata ?? {},
      };
    })
    .filter(
      (
        record: PendingStellarTransaction | null,
      ): record is PendingStellarTransaction => record !== null,
    );
}

export async function getLatestLedgerClosedAt(): Promise<number> {
  const response = await getStellarServer()
    .ledgers()
    .order("desc")
    .limit(1)
    .call();
  const closedAt = Date.parse(response.records[0]?.closed_at ?? "");
  return Number.isFinite(closedAt) ? closedAt : Date.now();
}

export async function isTransactionConfirmed(hash: string): Promise<boolean> {
  try {
    await getStellarServer().transactions().transaction(hash).call();
    return true;
  } catch (error: any) {
    if (error?.response?.status === 404) return false;
    // Unknown is not "unconfirmed": bumping here could double pay the fee.
    throw error;
  }
}

export async function persistFeeBump(
  record: PendingStellarTransaction,
  bump: PendingFeeBumpResult,
  result: SubmitTransactionResult,
): Promise<void> {
  const metadata = record.metadata ?? {};
  const stellar = (metadata.stellar ?? {}) as Record<string, unknown>;
  const previousBumps = Array.isArray(stellar.feeBumps) ? stellar.feeBumps : [];

  await new TransactionModel().updateMetadata(record.id, {
    ...metadata,
    stellar: {
      ...stellar,
      transactionHash: result.transactionHash ?? bump.feeBumpTransactionHash,
      originalEnvelope: stellar.originalEnvelope ?? record.envelope,
      envelope: bump.envelope,
      submittedAt: new Date().toISOString(),
      originalFee: bump.originalFee,
      fee: bump.fee,
      feeBumps: [
        ...previousBumps,
        {
          previousHash: record.hash,
          newHash: result.transactionHash ?? bump.feeBumpTransactionHash,
          fee: bump.fee,
          bumpedAt: new Date().toISOString(),
        },
      ],
    },
  });
}

export async function runFeeBumpWatchdogOnce(
  options: FeeBumpWatchdogOptions = {},
): Promise<FeeBumpWatchdogResult> {
  const now = options.now ?? Date.now;
  const ageThresholdMs =
    options.ageThresholdMs ?? DEFAULT_PENDING_TRANSACTION_AGE_MS;
  const maxFeeBumps = options.maxFeeBumps ?? DEFAULT_MAX_FEE_BUMPS;
  const loadPending = options.loadPending ?? loadPendingStellarTransactions;
  const getLedgerClosedAt =
    options.getLedgerClosedAt ?? getLatestLedgerClosedAt;
  const isConfirmed = options.isConfirmed ?? isTransactionConfirmed;
  const bumpFee = options.bumpFee ?? createFeeBumpForPendingTransaction;
  const maxFee =
    options.maxFee ??
    (Number(process.env.MAX_FEE_BUMP_STROOPS) ||
      getFeeBumpConfig().maxFeePerTransaction);
  const submit = options.submit ?? submitTransaction;
  const onBumped = options.onBumped ?? persistFeeBump;

  const result: FeeBumpWatchdogResult = {
    inspected: 0,
    bumped: 0,
    confirmed: 0,
    skipped: 0,
    failed: 0,
  };

  let pending: PendingStellarTransaction[];
  let ledgerClosedAt: number;
  try {
    [pending, ledgerClosedAt] = await Promise.all([
      loadPending(),
      getLedgerClosedAt(),
    ]);
  } catch (error) {
    logger.error(
      { err: error instanceof Error ? error.message : String(error) },
      "Fee bump watchdog could not load pending transactions",
    );
    return result;
  }

  const referenceTime = Math.min(now(), ledgerClosedAt);
  for (const record of pending) {
    result.inspected += 1;

    const submittedAt = new Date(record.submittedAt).getTime();
    if (
      !isPastEscalationThreshold(submittedAt, referenceTime, ageThresholdMs)
    ) {
      result.skipped += 1;
      continue;
    }

    if ((record.feeBumps?.length ?? 0) >= maxFeeBumps) {
      logger.warn(
        { transaction_id: record.id, transaction_hash: record.hash },
        "Pending transaction reached the maximum number of fee bumps",
      );
      result.skipped += 1;
      continue;
    }

    try {
      if (await isConfirmed(record.hash)) {
        result.confirmed += 1;
        continue;
      }

      const bumps = (record.feeBumps ?? []) as Array<{ fee?: unknown }>;
      const lastFee = Number(bumps[bumps.length - 1]?.fee);
      const inner = readInnerTransaction(record.envelope);
      const decision = planFeeBumpEscalation({
        originalFee: Number(inner.fee),
        operationCount: inner.operations.length,
        bumpCount: bumps.length,
        currentFee: Number.isFinite(lastFee) ? lastFee : undefined,
        maxFee,
      });
      if (!decision.shouldBump || decision.multiplier === undefined) {
        logger.warn(
          { transaction_id: record.id, transaction_hash: record.hash, reason: decision.reason },
          "Fee bump escalation skipped for pending transaction",
        );
        result.skipped += 1;
        continue;
      }

      const bump = bumpFee(record.envelope, {
        multiplier: decision.multiplier,
        maxFee,
      });
      // The original may have landed while the bump was being built.
      if (await isConfirmed(record.hash)) {
        result.confirmed += 1;
        continue;
      }
      const submission = await submit(bump.envelope);
      if (!submission.success) {
        throw new Error(submission.error ?? "Fee bump submission failed");
      }

      await onBumped(record, bump, submission);
      result.bumped += 1;
      logger.info(
        {
          transaction_id: record.id,
          transaction_hash: record.hash,
          fee_bump_hash: submission.transactionHash,
          original_fee: bump.originalFee,
          fee: bump.fee,
        },
        "Fee bumped Stellar transaction stuck in mempool",
      );
    } catch (error) {
      result.failed += 1;
      logger.error(
        {
          transaction_id: record.id,
          transaction_hash: record.hash,
          err: error instanceof Error ? error.message : String(error),
        },
        "Fee bump watchdog failed for pending transaction",
      );
    }
  }

  return result;
}

export default runFeeBumpWatchdogOnce;
