/**
 * Zod schemas for BullMQ job payloads (#2657).
 *
 * Validates payloads at both producer enqueue and worker consume boundaries
 * for `payout`, `webhook`, `reconciliation`, and `notification` jobs so
 * malformed or version-skewed payloads fail fast instead of entering infinite
 * retry loops.
 */

import { z } from "zod";

const traceMetadataFields = {
  _traceId: z.string().min(1).optional(),
  _traceparent: z.string().min(1).optional(),
  schemaVersion: z.number().int().positive().optional(),
};

const positiveAmountSchema = z.union([
  z
    .string()
    .trim()
    .regex(/^\d+(\.\d+)?$/, "amount must be a positive numeric string")
    .refine((value) => Number.parseFloat(value) > 0, {
      message: "amount must be greater than 0",
    }),
  z.number().finite("amount must be finite").positive("amount must be greater than 0"),
]);

/**
 * Payout job payload schema (covers mobile money payouts & transaction queue jobs).
 */
export const payoutJobSchema = z
  .object({
    transactionId: z.string().trim().min(1, "transactionId is required"),
    type: z.enum(["deposit", "withdraw"]).optional(),
    amount: positiveAmountSchema,
    phoneNumber: z
      .string()
      .trim()
      .min(4, "phoneNumber must be at least 4 characters"),
    provider: z.string().trim().min(1, "provider is required"),
    stellarAddress: z.string().trim().min(1).optional(),
    currency: z.string().trim().min(3).max(12).optional(),
    clientIp: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
    tier: z.string().trim().min(1).optional(),
    priority: z.number().int().min(1).max(10).optional(),
    category: z
      .enum(["instant_refund", "withdrawal", "deposit", "batch_sync"])
      .optional(),
    ...traceMetadataFields,
  })
  .strict();

/**
 * Outbound webhook delivery / retry job payload schema.
 */
export const webhookJobSchema = z
  .object({
    webhookId: z.string().trim().min(1, "webhookId is required"),
    userId: z.string().trim().min(1, "userId is required"),
    url: z
      .string()
      .trim()
      .url("url must be a valid URL")
      .refine((value) => /^https?:\/\//i.test(value), {
        message: "url must use http or https protocol",
      }),
    secret: z.string().min(1, "secret is required"),
    eventType: z.string().trim().min(1, "eventType is required"),
    payload: z.record(z.string(), z.unknown()),
    useFlatPayload: z.boolean().optional(),
    ...traceMetadataFields,
  })
  .strict();

/**
 * Reconciliation job payload schema (float, ledger, and provider reconciliation).
 */
export const reconciliationJobSchema = z
  .object({
    triggeredBy: z.enum(["scheduler", "manual", "alert", "webhook"]),
    provider: z.string().trim().min(1).optional(),
    corridor: z.string().trim().min(1).optional(),
    fromDate: z.string().datetime({ offset: true }).optional(),
    toDate: z.string().datetime({ offset: true }).optional(),
    dryRun: z.boolean().optional(),
    ...traceMetadataFields,
  })
  .strict();

/**
 * Notification job payload schema (email, SMS, push, Slack, PagerDuty, in-app).
 */
export const notificationJobSchema = z
  .object({
    channel: z.enum(["email", "sms", "push", "slack", "pagerduty", "in_app"]),
    recipient: z.string().trim().min(1, "recipient is required"),
    template: z.string().trim().min(1, "template is required"),
    subject: z.string().trim().min(1).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    priority: z.enum(["low", "normal", "high", "critical"]).optional(),
    transactionId: z.string().trim().min(1).optional(),
    locale: z.string().trim().min(2).max(10).optional(),
    ...traceMetadataFields,
  })
  .strict();

export const QUEUE_JOB_SCHEMAS = {
  payout: payoutJobSchema,
  webhook: webhookJobSchema,
  reconciliation: reconciliationJobSchema,
  notification: notificationJobSchema,
} as const;

export type QueueJobType = keyof typeof QUEUE_JOB_SCHEMAS;

export type PayoutJobPayload = z.infer<typeof payoutJobSchema>;
export type WebhookJobPayload = z.infer<typeof webhookJobSchema>;
export type ReconciliationJobPayload = z.infer<typeof reconciliationJobSchema>;
export type NotificationJobPayload = z.infer<typeof notificationJobSchema>;

export interface QueueJobPayloadMap {
  payout: PayoutJobPayload;
  webhook: WebhookJobPayload;
  reconciliation: ReconciliationJobPayload;
  notification: NotificationJobPayload;
}

export interface QueueJobValidationIssue {
  path: string;
  message: string;
  code: string;
}

/**
 * Descriptive validation error thrown synchronously on invalid enqueue payloads
 * and used to classify unparseable legacy payloads on worker consume.
 */
export class QueueJobValidationError extends Error {
  public readonly jobType: QueueJobType;
  public readonly issues: QueueJobValidationIssue[];

  constructor(jobType: QueueJobType, issues: QueueJobValidationIssue[]) {
    const summary = issues
      .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
      .join("; ");
    super(`Invalid "${jobType}" job payload: ${summary}`);
    this.name = "QueueJobValidationError";
    this.jobType = jobType;
    this.issues = issues;
  }
}

/**
 * Synchronously validates a BullMQ job payload against the Zod schema for `jobType`.
 * Throws `QueueJobValidationError` with field-level details on failure.
 */
export function validateQueueJobPayload<T extends QueueJobType>(
  jobType: T,
  payload: unknown,
): QueueJobPayloadMap[T] {
  const schema = QUEUE_JOB_SCHEMAS[jobType];
  const result = schema.safeParse(payload);

  if (!result.success) {
    const issues: QueueJobValidationIssue[] = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
      code: issue.code,
    }));
    throw new QueueJobValidationError(jobType, issues);
  }

  return result.data as QueueJobPayloadMap[T];
}
