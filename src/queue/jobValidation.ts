/**
 * BullMQ Job Payload Validation Helpers (#2657)
 *
 * Enforces Zod schema validation at both boundaries:
 *   - Producer enqueue: fails synchronously with `QueueJobValidationError`.
 *   - Worker consume: routes unparseable / legacy payloads directly to the DLQ
 *     and throws BullMQ `UnrecoverableError` to prevent infinite retries.
 */

import { Job, JobsOptions, Queue, UnrecoverableError } from "bullmq";
import {
  QueueJobPayloadMap,
  QueueJobType,
  QueueJobValidationError,
  validateQueueJobPayload,
} from "../schemas/queueJobs";
import logger from "../utils/logger";
import { deadLetterQueue } from "./dlq";

export {
  QUEUE_JOB_SCHEMAS,
  QueueJobValidationError,
  validateQueueJobPayload,
} from "../schemas/queueJobs";
export type {
  NotificationJobPayload,
  PayoutJobPayload,
  QueueJobPayloadMap,
  QueueJobType,
  QueueJobValidationIssue,
  ReconciliationJobPayload,
  WebhookJobPayload,
} from "../schemas/queueJobs";

export interface DlqTarget {
  add: Pick<Queue, "add">["add"];
}

export interface ConsumeValidationOptions {
  /** Optional DLQ override for unit testing. Defaults to `deadLetterQueue`. */
  dlq?: DlqTarget;
}

/**
 * Synchronously validates a payload at the producer enqueue boundary.
 * Throws `QueueJobValidationError` immediately if invalid.
 */
export function validateEnqueuePayload<T extends QueueJobType>(
  jobType: T,
  payload: unknown,
): QueueJobPayloadMap[T] {
  return validateQueueJobPayload(jobType, payload);
}

/**
 * Validates `payload` synchronously BEFORE calling `queue.add(...)`.
 *
 * Intentionally NOT `async` so invalid payloads throw `QueueJobValidationError`
 * synchronously at the call site without ever touching Redis/BullMQ.
 */
export function validatedEnqueue<T extends QueueJobType>(
  queue: Pick<Queue, "add">,
  jobName: string,
  jobType: T,
  payload: unknown,
  options?: JobsOptions,
): Promise<Job> {
  const validated = validateEnqueuePayload(jobType, payload);
  return queue.add(jobName, validated, options);
}

/**
 * Moves an unparseable or schema-mismatched legacy job directly to the DLQ
 * without retrying it.
 */
export async function moveUnparseableJobToDlq(
  job: Pick<Job, "id" | "name" | "queueName" | "data" | "attemptsMade">,
  jobType: QueueJobType,
  error: QueueJobValidationError,
  dlq: DlqTarget = deadLetterQueue,
): Promise<void> {
  await dlq.add(
    "unparseable-job-payload",
    {
      originalJobId: job.id,
      queueName: job.queueName,
      jobName: job.name,
      jobType,
      data: job.data,
      failedReason: error.message,
      validationIssues: error.issues,
      attemptsMade: job.attemptsMade,
      unparseable: true,
      timestamp: new Date().toISOString(),
    },
    {
      removeOnComplete: false,
      attempts: 1,
    },
  );
}

/**
 * Validates a BullMQ job payload at the worker consume boundary before invoking
 * `handler`.
 *
 * If validation fails (e.g., corrupted or version-skewed legacy payload):
 *   1. Logs the validation failure with structured context.
 *   2. Moves the raw job payload directly into the Dead Letter Queue.
 *   3. Throws BullMQ `UnrecoverableError` so the job is NOT retried.
 */
export async function consumeValidatedJob<T extends QueueJobType, R>(
  jobType: T,
  job: Job<unknown>,
  handler: (
    payload: QueueJobPayloadMap[T],
    job: Job<QueueJobPayloadMap[T]>,
  ) => Promise<R>,
  options: ConsumeValidationOptions = {},
): Promise<R> {
  let parsed: QueueJobPayloadMap[T];
  try {
    parsed = validateQueueJobPayload(jobType, job.data);
  } catch (err) {
    if (err instanceof QueueJobValidationError) {
      logger.error(
        {
          jobId: job.id,
          queueName: job.queueName,
          jobType,
          issues: err.issues,
        },
        "[QueueValidation] Unparseable job payload detected on consume; moving directly to DLQ",
      );
      await moveUnparseableJobToDlq(job, jobType, err, options.dlq);
      throw new UnrecoverableError(err.message);
    }
    throw err;
  }

  return handler(parsed, job as Job<QueueJobPayloadMap[T]>);
}

/**
 * Wraps a BullMQ worker processor with consume-boundary Zod validation and
 * immediate DLQ routing for unparseable payloads.
 */
export function createValidatedProcessor<T extends QueueJobType, R>(
  jobType: T,
  handler: (
    payload: QueueJobPayloadMap[T],
    job: Job<QueueJobPayloadMap[T]>,
  ) => Promise<R>,
  options: ConsumeValidationOptions = {},
): (job: Job<unknown>) => Promise<R> {
  return (job: Job<unknown>) =>
    consumeValidatedJob(jobType, job, handler, options);
}
