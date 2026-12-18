import logger from "../utils/logger";
import { NextFunction, Request, Response } from "express";
import { z } from "zod";
import {
  invalidCursorBody,
  isInvalidCursorError,
  readKeysetQuery,
  wantsKeysetPagination,
} from "../utils/cursor.js";
import {
  TransactionService,
  TransactionPageParams,
} from "../services/transactionService.js";
import { StellarService } from "../services/stellar/stellarService";
import { MobileMoneyService } from "../services/mobilemoney/mobileMoneyService";
import { maskPhoneNumber } from "../utils/masking";
import { validatePhoneProviderMatch } from "../utils/phoneUtils";
import { VALID_STATUSES } from "../utils/transactionFilters";
import {
  Transaction,
  TransactionModel,
  TransactionStatus,
  TransactionListFilters,
} from "../models/transaction";
import { lockManager, LockKeys } from "../utils/lock";
import {
  MobileMoneyProvider,
  validateProviderLimits,
} from "../config/providers";
import type { TransactionJobData } from "../queue/transactionQueue";
import { amlService } from "../services/aml";
import {
  amlVelocityService,
  recipientVelocityMonitor,
} from "../services/amlVelocityService";
import {
  generateFlaggedTransactionComplianceReport,
  generateHighValueTransactionComplianceReport,
} from "../services/complianceReportService";
import { twoFactorWithdrawalService } from "../services/twoFactorWithdrawalService";
import { totpService } from "../services/auth/totp";
import {
  CancelTransactionResponse,
  PhoneSearchResponse,
  TransactionDetailResponse,
  TransactionResponse,
} from "../types/api";
import {
  checkDestinationTrustline,
  TrustlineError,
} from "../stellar/trustlines";
import { getConfiguredPaymentAsset } from "../services/stellar/assetService";
import { ERROR_CODES } from "../constants/errorCodes";
import { travelRuleService } from "../compliance/travelRule";
import { createError } from "../middleware/errorHandler";
import { sep08Service } from "../services/compliance/sep08";
import { validateMemo } from "../utils/stellarValidators";
import { validateWebhookUrl } from "../security/ssrf";
import {
  escapeCsvField,
  neutralizeCsvFormula,
  transactionRowToCsv,
} from "../utils/csvExporter";

const IDEMPOTENCY_TTL_HOURS = Number(
  process.env.IDEMPOTENCY_KEY_TTL_HOURS || 24,
);
const timeoutMinutes = Number(process.env.TRANSACTION_TIMEOUT_MINUTES || 30);

type TransactionRequestType = "deposit" | "withdraw";
type CreateTransactionResponse = TransactionResponse;

// Initialized for upcoming transaction execution work.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const stellarService = new StellarService();
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const mobileMoneyService = new MobileMoneyService();
const transactionModel = new TransactionModel();

export { wantsKeysetPagination };

/**
 * Responds with one keyset page (#2663). Replies 400 `invalid_cursor` for a
 * malformed or tampered `before`/`after` cursor.
 */
export async function sendTransactionKeysetPage(
  req: Request,
  res: Response,
  params: Omit<TransactionPageParams, "before" | "after">,
  model: TransactionModel = transactionModel,
) {
  try {
    const { before, after } = readKeysetQuery(req.query as Record<string, unknown>);
    const page = await new TransactionService(model).listTransactionsPage({
      ...params,
      before,
      after,
    });
    return res.json(page);
  } catch (err) {
    if (isInvalidCursorError(err)) {
      return res.status(400).json(invalidCursorBody(err));
    }
    throw err;
  }
}

async function addTransactionJob(
  data: TransactionJobData,
  options?: {
    priority?: number;
    delay?: number;
    repeat?: { every: number };
    jobId?: string;
  },
) {
  const queue = require("../queue/transactionQueue.js");
  return queue.addTransactionJob(data, options);
}

async function getJobProgress(jobId: string) {
  const queue = require("../queue/transactionQueue.js");
  return queue.getJobProgress(jobId);
}

export const transactionSchema = z.object({
  amount: z.number().positive({ message: "Amount must be a positive number" }),
  phoneNumber: z
    .string()
    .regex(/^\+?\d{10,15}$/, { message: "Invalid phone number format" }),
  provider: z.enum(["mtn", "airtel", "orange"], {
    message: "Provider must be mtn, airtel, or orange",
  }),
  stellarAddress: z
    .string()
    .regex(/^G[A-Z2-7]{55}$/, { message: "Invalid Stellar address format" }),
  userId: z.string().nonempty({ message: "userId is required" }),
  notes: z
    .string()
    .max(256, { message: "Note cannot exceed 256 characters" })
    .optional(),
  memoType: z.enum(["text", "id", "hash", "none"]).optional(),
  memoValue: z.union([z.string(), z.number()]).optional(),
  requireMemo: z.boolean().optional(),
  // Optional 2FA fields for withdrawals
  twoFactorToken: z.string().optional(),
  totpCode: z.string().optional(),
  backupCode: z.string().optional(),
});

export const validateTransaction = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const parsedBody = transactionSchema.parse(req.body);

    const memoRes = validateMemo(parsedBody.memoType, parsedBody.memoValue);
    if (!memoRes.valid) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        memoRes.error || "Invalid memo structure",
        { error: memoRes.error },
      );
    }

    if (parsedBody.requireMemo) {
      if (
        !parsedBody.memoType ||
        parsedBody.memoType === "none" ||
        parsedBody.memoValue === undefined ||
        parsedBody.memoValue === null ||
        parsedBody.memoValue === ""
      ) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "Payments without memos are rejected because destination account requires memo mapping",
          { error: "Missing required memo" },
        );
      }
    }

    next();
  } catch (err: any) {
    if (err && (err as any).code) throw err;
    const message =
      err.errors?.map((e: any) => e.message).join(", ") || "Invalid input";
    throw createError(ERROR_CODES.MISSING_FIELD, message, { error: message });
  }
};

export const getTransactionHistoryHandler = async (
  req: Request,
  res: Response,
) => {
  try {
    const {
      startDate,
      endDate,
      offset = "0",
      limit = "20",
      // Advanced Filters
      minAmount,
      maxAmount,
      provider,
      tags,
    } = req.query;

    const isValidISO = (dateStr: unknown) => {
      if (!dateStr) return true;
      if (typeof dateStr !== "string") return false;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;

      const d = new Date(`${dateStr}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(dateStr);
    };

    // Date Validation
    if (!isValidISO(startDate) || !isValidISO(endDate)) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "Invalid date format. Please use ISO 8601 (YYYY-MM-DD)",
        { error: "Invalid date format. Please use ISO 8601 (YYYY-MM-DD)" },
      );
    }

    if (
      startDate &&
      endDate &&
      new Date(startDate as string) > new Date(endDate as string)
    ) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "startDate cannot be greater than endDate",
        { error: "startDate cannot be greater than endDate" },
      );
    }

    // Pagination Parsing
    const limitNum = Math.max(
      1,
      Math.min(100, parseInt(limit as string) || 20),
    );
    const offsetNum = Math.max(0, parseInt(offset as string) || 0);

    // Filter Construction
    // Note: tags are expected as a comma-separated string in the query (e.g. ?tags=refund,priority)
    const filters = {
      minAmount: minAmount ? parseFloat(minAmount as string) : undefined,
      maxAmount: maxAmount ? parseFloat(maxAmount as string) : undefined,
      provider: provider as string | undefined,
      tags: tags
        ? (tags as string).split(",").map((t) => t.trim().toLowerCase())
        : undefined,
    };

    // Database Queries
    let transactions = [] as any[];
    let total: number | undefined;

    // Keyset pagination (#2663): signed (created_at, id) cursors via
    // `before` / `after`, or `pagination=keyset` for the first page.
    // Offset paging stays as a fallback for older clients.
    if (wantsKeysetPagination(req.query as Record<string, unknown>)) {
      return await sendTransactionKeysetPage(req, res, {
        limit: limitNum,
        startDate: startDate as string | undefined,
        endDate: endDate as string | undefined,
        filters,
      });
    }

    const rows = await transactionModel.list(
      limitNum + 1,
      offsetNum,
      startDate as string | undefined,
      endDate as string | undefined,
      filters,
    );
    const hasMore = rows.length > limitNum;
    transactions = rows.slice(0, limitNum);

    if (offsetNum === 0) {
      total = await transactionModel.count(
        startDate as string | undefined,
        endDate as string | undefined,
        filters,
      );
    }

    // Response
    return res.json({
      data: transactions,
      pagination: {
        total: total ?? null,
        limit: limitNum,
        offset: offsetNum,
        hasMore,
      },
    });
  } catch (error: any) {
    if (error.code) throw error;
    logger.error("History Fetch Error:", error);
    throw createError(
      ERROR_CODES.INTERNAL_ERROR,
      error instanceof Error ? error.message : "Unknown error",
      { error: "Failed to fetch transaction history from database" },
    );
  }
};

function getRequestAmount(amount: unknown): number {
  if (typeof amount === "number") {
    return amount;
  }

  if (typeof amount === "string") {
    return parseFloat(amount);
  }

  return Number.NaN;
}

function getIdempotencyKey(req: Request): string | null {
  const key = req.header("Idempotency-Key")?.trim();

  if (!key) {
    return null;
  }

  if (key.length > 255) {
    throw new Error("Idempotency-Key must be 255 characters or fewer");
  }

  return key;
}

function buildIdempotencyExpiry(): Date {
  const now = Date.now();
  return new Date(now + IDEMPOTENCY_TTL_HOURS * 60 * 60 * 1000);
}

function buildTransactionResponse(
  transaction: Transaction,
): CreateTransactionResponse {
  return {
    transactionId: transaction.id,
    referenceNumber: transaction.referenceNumber,
    status: transaction.status,
    jobId: transaction.id,
  };
}

async function applyPreDispatchAMLProfile(
  transaction: Transaction,
): Promise<void> {
  if (!transaction.userId) return;

  const amount = Number(transaction.amount);
  if (!Number.isFinite(amount) || amount < 0) return;

  try {
    const result = await amlService.profileTransaction({
      id: transaction.id,
      userId: transaction.userId,
      type: transaction.type as import("../services/aml").AMLTransactionType,
      amount,
      createdAt:
        transaction.createdAt instanceof Date
          ? transaction.createdAt
          : new Date(transaction.createdAt),
      status: transaction.status,
      currency: transaction.currency,
      originalAmount:
        transaction.originalAmount !== undefined &&
        transaction.originalAmount !== null
          ? Number(transaction.originalAmount)
          : Number(transaction.amount),
      convertedAmount:
        transaction.convertedAmount !== undefined &&
        transaction.convertedAmount !== null
          ? Number(transaction.convertedAmount)
          : null,
      locationMetadata: transaction.locationMetadata ?? null,
    });

    if (!result.flagged) {
      return;
    }

    await Promise.all([
      transactionModel.addTags(transaction.id, ["aml-flagged", "aml-review"]),
      transactionModel.patchMetadata(transaction.id, {
        amlProfile: {
          riskScore: result.riskScore,
          scoreThreshold: result.scoreThreshold,
          recommendedAction: result.recommendedAction,
          reasons: result.reasons,
          profile: result.profile ?? null,
          flaggedAt: new Date().toISOString(),
        },
      }),
      transactionModel.updateAdminNotes(
        transaction.id,
        `[AML-PROFILE:${result.riskScore}/${result.scoreThreshold}] ${result.reasons.join(" | ")}`.slice(
          0,
          1000,
        ),
      ),
    ]);
  } catch (error) {
    console.error(
      `Pre-dispatch AML profiling failed for transaction ${transaction.id}:`,
      error,
    );
  }
}

/**
 * Rolling-window velocity check (1h / 24h / 30d). A breach flags the
 * transaction for compliance review and holds it in PENDING_REVIEW.
 * Returns true when the transaction was held and must not be dispatched.
 * Fails open on infrastructure errors, like the other AML pre-dispatch checks.
 */
async function applyAMLVelocityHold(transaction: Transaction): Promise<boolean> {
  if (!transaction.userId) return false;

  const amount = Number(transaction.amount);
  if (!Number.isFinite(amount) || amount < 0) return false;

  try {
    const result = await amlVelocityService.enforce({
      id: transaction.id,
      userId: transaction.userId,
      type: transaction.type as import("../services/aml").AMLTransactionType,
      amount,
      createdAt:
        transaction.createdAt instanceof Date
          ? transaction.createdAt
          : new Date(transaction.createdAt),
      status: transaction.status,
      currency: transaction.currency,
    });
    return result.held;
  } catch (error) {
    logger.error(
      `AML velocity check failed for transaction ${transaction.id}:`,
      error,
    );
    return false;
  }
}

/**
 * Per-recipient anti-smurfing check (24h transfer count and corridor volume
 * per phone number). Runs for every transfer, including those without a user
 * id, so the recipient window always reflects reality. Fails open on
 * infrastructure errors (e.g. Redis unavailable).
 */
async function applyRecipientVelocityHold(
  transaction: Transaction,
): Promise<boolean> {
  const amount = Number(transaction.amount);
  if (!transaction.phoneNumber || !Number.isFinite(amount) || amount < 0) {
    return false;
  }

  try {
    const result = await recipientVelocityMonitor.check({
      id: transaction.id,
      phoneNumber: transaction.phoneNumber,
      amount,
    });
    return result.held;
  } catch (error) {
    logger.error(
      `Recipient velocity check failed for transaction ${transaction.id}:`,
      error,
    );
    return false;
  }
}

async function monitorTransactionForAML(
  transaction: Transaction,
): Promise<void> {
  if (!transaction.userId) return;

  const amount = Number(transaction.amount);
  if (!Number.isFinite(amount) || amount < 0) return;

  try {
    const result = await amlService.monitorTransaction({
      id: transaction.id,
      userId: transaction.userId,
      type: transaction.type as import("../services/aml").AMLTransactionType,
      amount,
      createdAt:
        transaction.createdAt instanceof Date
          ? transaction.createdAt
          : new Date(transaction.createdAt),
      status: transaction.status,
      currency: transaction.currency,
      originalAmount:
        transaction.originalAmount !== undefined &&
        transaction.originalAmount !== null
          ? Number(transaction.originalAmount)
          : Number(transaction.amount),
      convertedAmount:
        transaction.convertedAmount !== undefined &&
        transaction.convertedAmount !== null
          ? Number(transaction.convertedAmount)
          : null,
      locationMetadata: transaction.locationMetadata ?? null,
    });

    if (!result.flagged || !result.alert) {
      return;
    }

    const amlMetadata = {
      aml: {
        alertId: result.alert.id,
        status: result.alert.status,
        severity: result.alert.severity,
        reasons: result.alert.reasons,
        flaggedAt: result.alert.createdAt,
      },
    };

    await Promise.all([
      transactionModel.addTags(transaction.id, ["aml-flagged", "aml-review"]),
      transactionModel.patchMetadata(transaction.id, amlMetadata),
      transactionModel.updateAdminNotes(
        transaction.id,
        `[AML:${result.alert.id}] ${result.alert.reasons.join(" | ")}`.slice(
          0,
          1000,
        ),
      ),
    ]);

    try {
      const highValueAssessment = amlService.isHighValueAlert(
        {
          id: transaction.id,
          userId: transaction.userId,
          type: transaction.type as import("../services/aml").AMLTransactionType,
          amount,
          createdAt:
            transaction.createdAt instanceof Date
              ? transaction.createdAt
              : new Date(transaction.createdAt),
          status: transaction.status,
          currency: transaction.currency,
          originalAmount:
            transaction.originalAmount !== undefined &&
            transaction.originalAmount !== null
              ? Number(transaction.originalAmount)
              : Number(transaction.amount),
          convertedAmount:
            transaction.convertedAmount !== undefined &&
            transaction.convertedAmount !== null
              ? Number(transaction.convertedAmount)
              : null,
          locationMetadata: transaction.locationMetadata ?? null,
        },
        result.alert,
      );

      const report = highValueAssessment
        ? await generateHighValueTransactionComplianceReport(
            transaction,
            result.alert,
            highValueAssessment,
          )
        : await generateFlaggedTransactionComplianceReport(
            transaction,
            result.alert,
          );

      await transactionModel.patchMetadata(transaction.id, {
        complianceReport: {
          pdfUrl: report.pdfUrl,
          storageKey: report.storageKey ?? null,
          template: report.template,
          source: report.source,
          templateVersion: report.templateVersion,
          generatedAt: new Date().toISOString(),
          thresholdUsd: highValueAssessment?.thresholdUsd,
          usdEquivalent: highValueAssessment?.usdEquivalent,
        },
      });
    } catch (error) {
      logger.error(
        `Failed to generate compliance report PDF for transaction ${transaction.id}:`,
        error,
      );
    }
  } catch (error) {
    logger.error(
      `AML monitoring failed for transaction ${transaction.id}:`,
      error,
    );
  }
}

/**
 * Captures Travel Rule identity data for deposits >= $1,000.
 * Derives sender/receiver from the transaction record.
 * PII is encrypted at rest inside travelRuleService.capture().
 */
async function applyTravelRule(transaction: Transaction): Promise<void> {
  if (transaction.type !== "deposit") return;

  const amount = Number(transaction.amount);
  if (!travelRuleService.applies(amount)) return;

  try {
    // Sender = the mobile money account holder initiating the deposit
    // Receiver = the Stellar address receiving the funds
    // Full KYC identity should be supplied by the caller via req.body.travelRule;
    // here we fall back to the phone number / stellar address as account identifiers.
    await travelRuleService.capture({
      transactionId: transaction.id,
      amount,
      currency: transaction.currency ?? "USD",
      sender: {
        name: (transaction.metadata?.senderName as string) ?? "Unknown",
        account: transaction.phoneNumber,
        address: transaction.metadata?.senderAddress as string | undefined,
        dob: transaction.metadata?.senderDob as string | undefined,
        idNumber: transaction.metadata?.senderIdNumber as string | undefined,
      },
      receiver: {
        name: (transaction.metadata?.receiverName as string) ?? "Unknown",
        account: transaction.stellarAddress,
        address: transaction.metadata?.receiverAddress as string | undefined,
      },
      originatingVasp: transaction.provider,
    });

    await transactionModel.addTags(transaction.id, ["travel-rule-captured"]);
  } catch (error) {
    // Non-fatal — log and continue; compliance team can back-fill
    logger.error(
      `[travel-rule] capture failed for transaction ${transaction.id}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Applies SEP-08 regulated asset compliance verification for deposit transactions.
 * Verifies approval status before ledger submission per SEP-08 specification.
 * Rejects transactions if verification returns failed status.
 */
async function applySEP08Verification(transaction: Transaction): Promise<void> {
  if (transaction.type !== "deposit") return;

  try {
    const paymentAsset = getConfiguredPaymentAsset();
    const verificationResult = await sep08Service.verifyDepositApproval(
      transaction,
      paymentAsset.code,
    );

    if (verificationResult.status === "failed") {
      await transactionModel.updateStatus(
        transaction.id,
        TransactionStatus.Failed,
      );
      await transactionModel.addTags(transaction.id, ["sep08-rejected"]);
      await transactionModel.updateAdminNotes(
        transaction.id,
        `[SEP-08 REJECTED] ${verificationResult.message}`,
      );

      throw createError(ERROR_CODES.COMPLIANCE_REQUIRED, null, {
        error:
          verificationResult.message || "SEP-08 compliance verification failed",
        code: "SEP08_VERIFICATION_FAILED",
        details: {
          transactionId: transaction.id,
          approvalServer: verificationResult.approvalServer,
        },
      });
    }

    if (verificationResult.status === "pending") {
      await transactionModel.updateStatus(
        transaction.id,
        TransactionStatus.Failed,
      );
      await transactionModel.addTags(transaction.id, ["sep08-pending"]);
      await transactionModel.updateAdminNotes(
        transaction.id,
        `[SEP-08 PENDING] ${verificationResult.message}`,
      );

      throw createError(ERROR_CODES.COMPLIANCE_REQUIRED, null, {
        error: verificationResult.message || "SEP-08 approval pending",
        code: "SEP08_APPROVAL_PENDING",
        details: {
          transactionId: transaction.id,
          approvalServer: verificationResult.approvalServer,
        },
      });
    }

    // Verification successful - tag transaction and continue
    await transactionModel.addTags(transaction.id, ["sep08-verified"]);
    logger.info("[sep08] Verification passed for transaction", {
      transactionId: transaction.id,
    });
  } catch (error) {
    // If it's already a createError from our verification, re-throw it
    if (error && typeof error === "object" && "code" in error) {
      throw error;
    }

    // Log unexpected errors but don't fail the transaction if SEP-08 is not configured
    logger.error(
      `[sep08] verification error for transaction ${transaction.id}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  return "code" in error && error.code === "23505";
}

async function findExistingIdempotentTransaction(
  idempotencyKey: string,
): Promise<Transaction | null> {
  await transactionModel.releaseExpiredIdempotencyKey(idempotencyKey);
  return transactionModel.findActiveByIdempotencyKey(idempotencyKey);
}

async function processTransactionRequest(
  req: Request,
  res: Response,
  type: TransactionRequestType,
): Promise<Response> {
  try {
    // Normalize provider to lowercase
    if (typeof req.body.provider === "string") {
      req.body.provider = req.body.provider.toLowerCase();
    }

    const { amount, phoneNumber, provider, stellarAddress, notes } = req.body;

    const requestAmount = getRequestAmount(amount);
    if (!Number.isFinite(requestAmount) || requestAmount <= 0) {
      throw createError(
        ERROR_CODES.INVALID_AMOUNT,
        "Amount must be a positive number",
        { error: "Amount must be a positive number" },
      );
    }

    // Recipient Mobile Network Validation
    const networkMatch = validatePhoneProviderMatch(phoneNumber, provider);
    if (!networkMatch.valid) {
      throw createError(ERROR_CODES.INVALID_INPUT, "Invalid Network Provider", {
        error: networkMatch.error,
        code: "INVALID_NETWORK_FOR_PROVIDER",
      });
    }

    const idempotencyKey = getIdempotencyKey(req);

    const providerLimitCheck = validateProviderLimits(
      provider as MobileMoneyProvider,
      parseFloat(amount),
    );
    if (!providerLimitCheck.valid) {
      return res.status(400).json({ error: providerLimitCheck.error });
    }

    const userId = req.jwtUser?.userId;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    // Check mandatory 2FA for withdrawals
    if (type === "withdraw") {
      const requires2FA =
        await twoFactorWithdrawalService.requires2FAForWithdrawal(userId);
      if (requires2FA) {
        const twoFactorToken =
          req.body.totpCode ||
          req.body.twoFactorToken ||
          (req.headers["x-totp-code"] as string) ||
          (req.headers["x-2fa-token"] as string);
        const backupCode = req.body.backupCode;

        if (!twoFactorToken && !backupCode) {
          throw createError(
            ERROR_CODES.INVALID_INPUT,
            "This account requires 2FA verification for all withdrawals. Please provide a TOTP token or backup code.",
            {
              code: "TWO_FACTOR_REQUIRED",
              error: "2FA verification required for withdrawal",
            },
          );
        }

        const verificationResult =
          await twoFactorWithdrawalService.verifyWithdrawal2FA({
            userId,
            token: twoFactorToken,
            backupCode,
          });

        if (!verificationResult.success) {
          throw createError(
            ERROR_CODES.INVALID_INPUT,
            verificationResult.error || "Invalid 2FA token or backup code",
            {
              error: "2FA verification failed",
              code: "TWO_FACTOR_INVALID",
            },
          );
        }
      }
    }

    // Verify destination Stellar account has a trustline for the payment asset
    // before creating the transaction record, to avoid on-chain failures.
    if (type === "withdraw") {
      try {
        const paymentAsset = getConfiguredPaymentAsset();
        await checkDestinationTrustline(stellarAddress, paymentAsset);
      } catch (err) {
        if (err instanceof TrustlineError) {
          throw createError(ERROR_CODES.TRUSTLINE_MISSING, null, {
            error: err.message,
          });
        }
        // Unexpected Horizon error — surface as 502 so callers can retry

        throw createError(ERROR_CODES.SERVICE_UNAVAILABLE, null, {
          error: "Failed to verify destination trustline",
        });
      }
    }

    const createOrReuse = async (): Promise<CreateTransactionResponse> => {
      if (idempotencyKey) {
        const existingTransaction =
          await findExistingIdempotentTransaction(idempotencyKey);
        if (existingTransaction) {
          return buildTransactionResponse(existingTransaction);
        }
      }

      try {
        return await lockManager.withLock(
          LockKeys.phoneNumber(phoneNumber),
          async () => {
            if (idempotencyKey) {
              const existingTransaction =
                await findExistingIdempotentTransaction(idempotencyKey);
              if (existingTransaction) {
                return buildTransactionResponse(existingTransaction);
              }
            }

            const transaction = await transactionModel.create({
              type,
              amount: String(amount),
              phoneNumber,
              provider,
              stellarAddress,
              status: TransactionStatus.Pending,
              tags: [],
              notes,
              userId,
              idempotencyKey,
              idempotencyExpiresAt: idempotencyKey
                ? buildIdempotencyExpiry()
                : null,
              locationMetadata: (req.geoLocation as
                | Record<string, unknown>
                | null
                | undefined) ?? null,
            });

            await applyPreDispatchAMLProfile(transaction);
            void monitorTransactionForAML(transaction);
            void applyTravelRule(transaction);
            await applySEP08Verification(transaction);

            // Evaluate both velocity checks so each records the transfer in its window.
            const userVelocityHeld = await applyAMLVelocityHold(transaction);
            const recipientVelocityHeld =
              await applyRecipientVelocityHold(transaction);
            if (userVelocityHeld || recipientVelocityHeld) {
              return {
                ...buildTransactionResponse(transaction),
                status: TransactionStatus.PendingReview,
              };
            }

            const job = await addTransactionJob(
              {
                transactionId: transaction.id,
                type,
                amount: String(amount),
                phoneNumber,
                provider,
                stellarAddress,
                requestId: (req as any).id,
              },
              {
                jobId: transaction.id,
              },
            );

            return {
              ...buildTransactionResponse(transaction),
              jobId: String(job.id ?? transaction.id),
            };
          },
          15000,
        );
      } catch (error) {
        if (idempotencyKey && isUniqueViolation(error)) {
          const existingTransaction =
            await findExistingIdempotentTransaction(idempotencyKey);

          if (existingTransaction) {
            return buildTransactionResponse(existingTransaction);
          }
        }

        throw error;
      }
    };

    const result = idempotencyKey
      ? await lockManager.withLock(
          LockKeys.idempotency(idempotencyKey),
          createOrReuse,
          15000,
        )
      : await createOrReuse();

    return res.status(200).json(result);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      throw error;
    }

    if (
      error instanceof Error &&
      error.message.includes("Idempotency-Key must be")
    ) {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: error.message,
      });
    }

    if (
      error instanceof Error &&
      error.message.includes("Unable to acquire lock")
    ) {
      throw createError(ERROR_CODES.TRANSACTION_EXISTS, null, {
        error: "Transaction already in progress for this resource",
      });
    }
    throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
      error: "Transaction failed",
    });
  }
}

export const depositHandler = async (req: Request, res: Response) => {
  return processTransactionRequest(req, res, "deposit");
};

export const withdrawHandler = async (req: Request, res: Response) => {
  return processTransactionRequest(req, res, "withdraw");
};

export const getTransactionHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    let transaction = await transactionModel.findById(id);

    if (!transaction && typeof id === "string" && id.trim()) {
      transaction = await transactionModel.findByReferenceNumber(id.trim());
    }

    if (!transaction) {
      throw createError(ERROR_CODES.NOT_FOUND, null, {
        error: "Transaction not found",
      });
    }

    let jobProgress = null;
    if (transaction.status === TransactionStatus.Pending) {
      jobProgress = await getJobProgress(transaction.id);
    }

    if (transaction.status === TransactionStatus.Pending) {
      const createdAt = new Date(transaction.createdAt).getTime();
      const now = Date.now();
      const diffMinutes = (now - createdAt) / (1000 * 60);

      if (diffMinutes > timeoutMinutes) {
        await transactionModel.updateStatus(id, TransactionStatus.Failed);
        transaction.status = TransactionStatus.Failed;

        const body: TransactionDetailResponse = {
          ...transaction,
          reason: "Transaction timeout",
          jobProgress,
        };

        return res.json(body);
      }
    }

    const body: TransactionDetailResponse = {
      ...transaction,
      jobProgress,
    };

    return res.json(body);
  } catch (err) {
    if (err && (err as any).code) throw err;
    logger.error("Failed to fetch transaction:", err);
    throw createError(
      ERROR_CODES.INTERNAL_ERROR,
      "Failed to fetch transaction",
      {
        error: "Failed to fetch transaction",
      },
    );
  }
};

export const cancelTransactionHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.jwtUser?.userId;

    if (!userId) {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Valid token required",
      });
    }

    const transaction = await transactionModel.findById(id, userId);
    if (!transaction) {
      throw createError(ERROR_CODES.NOT_FOUND, null, {
        error: "Transaction not found",
      });
    }

    if (transaction.status !== TransactionStatus.Pending) {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: `Cannot cancel transaction with status '${transaction.status}'`,
      });
    }

    await transactionModel.updateStatus(id, TransactionStatus.Cancelled);
    const updatedTransaction = await transactionModel.findById(id);

    if (!updatedTransaction) {
      throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
        error: "Failed to load transaction after cancel",
      });
    }

    if (process.env.WEBHOOK_URL) {
      try {
        await validateWebhookUrl(process.env.WEBHOOK_URL);
        await fetch(process.env.WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            event: "transaction.cancelled",
            data: updatedTransaction,
          }),
        });
      } catch (webhookError) {
        logger.error("Webhook notification failed", webhookError);
      }
    }

    const body: CancelTransactionResponse = {
      message: "Transaction cancelled successfully",
      transaction: updatedTransaction,
    };

    return res.json(body);
  } catch (err) {
    if (err && (err as any).code) throw err;
    logger.error("Failed to cancel transaction:", err);
    throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
      error: "Failed to cancel transaction",
    });
  }
};

export const updateNotesHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { notes } = req.body;

    if (typeof notes !== "string") {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "Notes must be a string",
      });
    }

    const transaction = await transactionModel.updateNotes(id, notes);
    if (!transaction)
      throw createError(ERROR_CODES.NOT_FOUND, null, {
        error: "Transaction not found",
      });

    return res.json(transaction);
  } catch (err) {
    if (err && (err as any).code) throw err;
    const message =
      err instanceof Error ? err.message : "Failed to update notes";

    throw createError(
      err instanceof Error && err.message.includes("characters")
        ? ERROR_CODES.MISSING_FIELD
        : ERROR_CODES.INTERNAL_ERROR,
      message,
      {
        error: message,
      },
    );
  }
};

export const refundTransactionHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const transaction = await transactionModel.findById(id);
    if (!transaction) {
      throw createError(ERROR_CODES.NOT_FOUND, null, {
        error: "Transaction not found",
      });
    }

    if (transaction.type !== "withdraw") {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "Only withdrawal transactions can be refunded",
      });
    }

    if (transaction.status !== TransactionStatus.Failed) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        `Cannot refund transaction with status '${transaction.status}'. Only failed transactions are eligible.`,
        {
          error: `Cannot refund transaction with status '${transaction.status}'. Only failed transactions are eligible.`,
        },
      );
    }

    const amount = parseFloat(transaction.amount);
    const { calculateFee } = await import("../utils/fees.js");
    const { fee } = await calculateFee(amount);
    const refundAmount = parseFloat((amount - fee).toFixed(2));

    if (refundAmount <= 0) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "Refund amount after fees is zero or negative",
        {
          error: "Refund amount after fees is zero or negative",
        },
      );
    }

    await transactionModel.updateStatus(id, TransactionStatus.Completed);

    return res.json({
      message: "Refund processed successfully",
      transactionId: id,
      originalAmount: amount,
      feeDeducted: fee,
      refundAmount,
    });
  } catch (err) {
    if (err && (err as any).code) throw err;
    logger.error("Refund error:", err);
    throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to process refund", {
      error: "Failed to process refund",
    });
  }
};

export const updateAdminNotesHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { admin_notes: adminNotes } = req.body;

    if (typeof adminNotes !== "string") {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "Admin notes must be a string",
      });
    }

    const transaction = await transactionModel.updateAdminNotes(id, adminNotes);
    if (!transaction) {
      throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
        error: "Transaction not found",
      });
    }

    return res.json(transaction);
  } catch (err) {
    if (err && (err as any).code) throw err;
    const message =
      err instanceof Error ? err.message : "Failed to update admin notes";

    throw createError(
      err instanceof Error && err.message.includes("characters")
        ? ERROR_CODES.INVALID_INPUT
        : ERROR_CODES.INTERNAL_ERROR,
      message,
      {
        error: message,
      },
    );
  }
};

export const searchTransactionsHandler = async (
  req: Request,
  res: Response,
) => {
  try {
    const { phoneNumber, page = "1", limit = "50" } = req.query;

    if (!phoneNumber || typeof phoneNumber !== "string") {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "phoneNumber query parameter is required",
      });
    }

    const sanitized = phoneNumber.trim();

    if (!/^\+?\d{1,20}$/.test(sanitized)) {
      throw createError(ERROR_CODES.INVALID_PHONE_FORMAT, null, {
        error:
          "Invalid phone number format. Use digits only, optional leading +",
      });
    }

    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.max(
      1,
      Math.min(100, parseInt(limit as string) || 50),
    );
    const offset = (pageNum - 1) * limitNum;

    const { transactions, total } = await transactionModel.searchByPhoneNumber(
      sanitized,
      limitNum,
      offset,
    );

    const masked = transactions.map((tx: any) => ({
      ...tx,
      phoneNumber: maskPhoneNumber(tx.phoneNumber),
      phone_number: maskPhoneNumber(tx.phone_number),
    }));

    const body: PhoneSearchResponse = {
      success: true,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
      data: masked,
    };

    return res.json(body);
  } catch (error) {
    if (error && (error as any).code) throw error;
    logger.error("Phone number search error:", error);
    throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
      error: "Failed to search transactions",
    });
  }
};

export const listTransactionsHandler = async (req: Request, res: Response) => {
  try {
    const filters = (req as any).transactionFilters || {
      statuses: [],
      limit: 50,
      offset: 0,
    };

    if (wantsKeysetPagination(req.query as Record<string, unknown>)) {
      return await sendTransactionKeysetPage(req, res, {
        limit: filters.limit,
        startDate: filters.startDate,
        endDate: filters.endDate,
        filters: {
          statuses: filters.statuses?.length ? filters.statuses : undefined,
          referenceNumber: filters.reference,
        },
      });
    }

    let results: any[];
    let total: number;

    if (filters.reference) {
      const listFilters: TransactionListFilters = {
        statuses: filters.statuses?.length ? filters.statuses : undefined,
        referenceNumber: filters.reference,
      };
      [results, total] = await Promise.all([
        transactionModel.list(
          filters.limit,
          filters.offset,
          filters.startDate,
          filters.endDate,
          listFilters,
        ),
        transactionModel.count(filters.startDate, filters.endDate, listFilters),
      ]);
    } else {
      [results, total] = await Promise.all([
        transactionModel.findByStatuses(
          filters.statuses,
          filters.limit,
          filters.offset,
        ),
        transactionModel.countByStatuses(filters.statuses),
      ]);
    }

    return res.json({
      data: results,
      pagination: {
        total,
        limit: filters.limit,
        offset: filters.offset,
        hasMore: filters.offset + filters.limit < total,
        totalPages: Math.ceil(total / filters.limit),
        currentPage: Math.floor(filters.offset / filters.limit) + 1,
      },
      filters: {
        statuses:
          filters.statuses.length === 0 ? VALID_STATUSES : filters.statuses,
      },
    });
  } catch (err) {
    logger.error("Failed to list transactions:", err);
    throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
      error: "Failed to list transactions",
    });
  }
};

export const listAmlAlertsHandler = async (req: Request, res: Response) => {
  try {
    const { status, userId, startDate, endDate } = req.query;
    const validStatuses = ["pending_review", "reviewed", "dismissed"] as const;
    const statusFilter =
      typeof status === "string" &&
      validStatuses.includes(status as (typeof validStatuses)[number])
        ? status
        : undefined;

    const parsedStart =
      typeof startDate === "string" ? new Date(startDate) : undefined;
    const parsedEnd =
      typeof endDate === "string" ? new Date(endDate) : undefined;

    if (
      (parsedStart && Number.isNaN(parsedStart.getTime())) ||
      (parsedEnd && Number.isNaN(parsedEnd.getTime()))
    ) {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "Invalid date format for startDate/endDate",
      });
    }

    const alerts = amlService.getAlerts({
      status: statusFilter as
        "pending_review" | "reviewed" | "dismissed" | undefined,
      userId: typeof userId === "string" ? userId : undefined,
      startDate: parsedStart,
      endDate: parsedEnd,
    });

    return res.json({
      data: alerts,
      total: alerts.length,
      pendingReview: alerts.filter((a: any) => a.status === "pending_review")
        .length,
    });
  } catch (error) {
    logger.error("Failed to list AML alerts:", error);
    throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
      error: "Failed to list AML alerts",
    });
  }
};

export const reviewAmlAlertHandler = async (req: Request, res: Response) => {
  try {
    const { alertId } = req.params;
    const { status, reviewedBy, reviewNotes } = req.body as {
      status?: "reviewed" | "dismissed";
      reviewedBy?: string;
      reviewNotes?: string;
    };

    if (!status || !["reviewed", "dismissed"].includes(status)) {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "status must be one of: reviewed, dismissed",
      });
    }

    if (!reviewedBy || typeof reviewedBy !== "string") {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "reviewedBy is required",
      });
    }

    if (reviewNotes !== undefined && typeof reviewNotes !== "string") {
      throw createError(ERROR_CODES.INVALID_INPUT, null, {
        error: "reviewNotes must be a string",
      });
    }

    const updated = amlService.reviewAlert(alertId, {
      status,
      reviewedBy,
      reviewNotes,
    });

    if (!updated) {
      throw createError(ERROR_CODES.NOT_FOUND, null, {
        error: "AML alert not found",
      });
    }

    return res.json(updated);
  } catch (error) {
    logger.error("Failed to review AML alert:", error);
    throw createError(ERROR_CODES.INTERNAL_ERROR, null, {
      error: "Failed to review AML alert",
    });
  }
};

// ── Metadata Handlers ─────────────────────────────────────────────────

export const updateMetadataHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { metadata } = req.body;

    if (metadata === undefined || metadata === null) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "metadata field is required",
        {
          error: "metadata field is required",
        },
      );
    }

    if (typeof metadata !== "object" || Array.isArray(metadata)) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "metadata must be a JSON object",
        {
          error: "metadata must be a JSON object",
        },
      );
    }

    const transaction = await transactionModel.updateMetadata(id, metadata);
    if (!transaction) {
      throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
        error: "Transaction not found",
      });
    }

    return res.json(transaction);
  } catch (err) {
    if (err && (err as any).code) throw err;
    const message =
      err instanceof Error ? err.message : "Failed to update metadata";

    throw createError(
      err instanceof Error && err.message.includes("size")
        ? ERROR_CODES.INVALID_INPUT
        : ERROR_CODES.INTERNAL_ERROR,
      message,
      {
        error: "Transaction not found",
      },
    );
  }
};

export const patchMetadataHandler = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { metadata } = req.body;

    if (metadata === undefined || metadata === null) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "metadata field is required",
        {
          error: "metadata field is required",
        },
      );
    }

    if (typeof metadata !== "object" || Array.isArray(metadata)) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "metadata must be a JSON object",
        {
          error: "metadata must be a JSON object",
        },
      );
    }

    const transaction = await transactionModel.patchMetadata(id, metadata);
    if (!transaction) {
      throw createError(
        ERROR_CODES.NOT_FOUND,
        "metadata must be a JSON object",
        {
          error: "Transaction not found",
        },
      );
    }

    return res.json(transaction);
  } catch (err) {
    if (err && (err as any).code) throw err;
    const message =
      err instanceof Error ? err.message : "Failed to patch metadata";

    throw createError(
      err instanceof Error && err.message.includes("size")
        ? ERROR_CODES.INVALID_INPUT
        : ERROR_CODES.INTERNAL_ERROR,
      message,
      {
        error: message,
      },
    );
  }
};

export const deleteMetadataKeysHandler = async (
  req: Request,
  res: Response,
) => {
  try {
    const { id } = req.params;
    const { keys } = req.body;

    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string")) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "keys must be an array of strings",
        {
          error: "keys must be an array of strings",
        },
      );
    }

    const transaction = await transactionModel.removeMetadataKeys(id, keys);
    if (!transaction) {
      throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
        error: "Transaction not found",
      });
    }

    return res.json(transaction);
  } catch (err) {
    if (err && (err as any).code) throw err;
    logger.error("Failed to delete metadata keys:", err);

    throw createError(
      ERROR_CODES.INTERNAL_ERROR,
      "Failed to delete metadata keys",
      {
        error: "Failed to delete metadata keys",
      },
    );
  }
};

export const searchByMetadataHandler = async (req: Request, res: Response) => {
  try {
    const { filter } = req.body;

    if (
      filter === undefined ||
      filter === null ||
      typeof filter !== "object" ||
      Array.isArray(filter)
    ) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "filter must be a JSON object",
        {
          error: "filter must be a JSON object",
        },
      );
    }

    const transactions = await transactionModel.findByMetadata(filter);
    return res.json({ data: transactions, total: transactions.length });
  } catch (err) {
    if (err && (err as any).code) throw err;
    logger.error("Metadata search error:", err);
    throw createError(
      ERROR_CODES.INTERNAL_ERROR,
      "Failed to search by metadata",
      {
        error: "Failed to search by metadata",
      },
    );
  }
};

// ── Bulk transaction status (#2370) ────────────────────────────────────────

const MAX_BATCH_STATUS_IDS = 50;

const batchStatusSchema = z.object({
  transaction_ids: z
    .array(z.string().min(1))
    .min(1, "transaction_ids must contain at least one ID")
    .max(
      MAX_BATCH_STATUS_IDS,
      `transaction_ids must not contain more than ${MAX_BATCH_STATUS_IDS} items`,
    ),
});

export interface BatchTransactionStatusEntry {
  id: string;
  status: TransactionStatus;
  amount: string;
  convertedAmount: string | null;
  currency: string | undefined;
  updatedAt: Date;
}

/**
 * POST /api/v1/transactions/batch-status
 *
 * Lets integrators query the status of up to 50 transactions in a single
 * request instead of issuing one request per transaction during periodic
 * batch reconciliation. IDs that don't match any transaction (wrong ID,
 * belongs to another user, etc.) are simply omitted from `data` rather than
 * failing the whole request — callers diff the input array against the
 * response keys to find the gaps.
 */
export const batchStatusHandler = async (req: Request, res: Response) => {
  try {
    const parsed = batchStatusSchema.parse(req.body);

    // De-duplicate while preserving the single-query contract — looking up
    // the same ID twice would be wasted work for no behavioral difference.
    const uniqueIds = [...new Set(parsed.transaction_ids)];

    const transactions = await transactionModel.findByIds(uniqueIds);

    const data: Record<string, BatchTransactionStatusEntry> = {};
    for (const tx of transactions) {
      data[tx.id] = {
        id: tx.id,
        status: tx.status,
        amount: tx.amount,
        convertedAmount: tx.convertedAmount ?? null,
        currency: tx.currency,
        updatedAt: tx.updatedAt,
      };
    }

    return res.json({
      data,
      requested: uniqueIds.length,
      found: transactions.length,
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      const message = err.issues[0]?.message ?? "Invalid batch-status request";
      throw createError(ERROR_CODES.INVALID_INPUT, message, { error: message });
    }
    if (err && (err as any).code) throw err;
    logger.error("Batch transaction status error:", err);
    throw createError(
      ERROR_CODES.INTERNAL_ERROR,
      "Failed to fetch batch transaction status",
      {
        error: "Failed to fetch batch transaction status",
      },
    );
  }
};

// ── Admin CSV Export (#2716) ───────────────────────────────────────────────

export { neutralizeCsvFormula, escapeCsvField };

export const ADMIN_CSV_EXPORT_HEADERS = [
  "id",
  "referenceNumber",
  "type",
  "amount",
  "currency",
  "phoneNumber",
  "provider",
  "status",
  "notes",
  "adminNotes",
  "createdAt",
] as const;

export interface AdminExportFilterParams {
  startDate?: string;
  endDate?: string;
  status?: string;
  provider?: string;
}

/**
 * Extracts and normalizes active filter query parameters for admin CSV export.
 */
export function parseAdminExportQuery(
  query: Record<string, unknown>,
): AdminExportFilterParams {
  const readString = (key: string): string | undefined => {
    const val = query[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
    return undefined;
  };

  return {
    startDate: readString("startDate"),
    endDate: readString("endDate"),
    status: readString("status"),
    provider: readString("provider"),
  };
}

/**
 * GET /api/v1/transactions/export-csv
 * Streams RFC-4180 CSV rows with formula-injection neutralization while
 * preserving active date range, status, and provider filters.
 */
export const exportTransactionsCsvHandler = async (
  req: Request,
  res: Response,
) => {
  try {
    const filters = parseAdminExportQuery(
      req.query as Record<string, unknown>,
    );

    const listFilters: TransactionListFilters = {
      provider: filters.provider,
      statuses: filters.status
        ? (filters.status
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean) as TransactionStatus[])
        : undefined,
    };

    const filenameParts = ["transactions"];
    if (filters.startDate) filenameParts.push(filters.startDate);
    if (filters.endDate) filenameParts.push(filters.endDate);
    const filename = `${filenameParts.join("_")}.csv`;

    res.status(200);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

    const headers = [...ADMIN_CSV_EXPORT_HEADERS];
    res.write(`\uFEFF${headers.join(",")}\r\n`);

    const batchSize = 500;
    let offset = 0;

    while (true) {
      const rows = await transactionModel.list(
        batchSize,
        offset,
        filters.startDate,
        filters.endDate,
        listFilters,
      );

      for (const row of rows) {
        const line = transactionRowToCsv(
          row as unknown as Record<string, unknown>,
          headers,
        ).replace(/\r?\n$/, "\r\n");
        res.write(line);
      }

      if (rows.length < batchSize) {
        break;
      }
      offset += batchSize;
    }

    res.end();
    return res;
  } catch (err) {
    if (err && (err as any).code) throw err;
    logger.error("Admin CSV export error:", err);
    if (!res.headersSent) {
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to export transactions CSV",
        { error: "Failed to export transactions CSV" },
      );
    }
    res.end();
    return res;
  }
};
