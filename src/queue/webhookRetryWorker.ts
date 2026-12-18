import { Worker, Job } from "bullmq";
import { trace } from "@opentelemetry/api";
import { webhookRetryQueue, WebhookRetryJobData } from "./webhookRetryQueue";
import { WebhookService, WebhookEvent } from "../services/webhook";
import { TransactionModel } from "../models/transaction";
import logger from "../utils/logger";
import { queueOptions, getWebhookRetryWorkerConcurrency } from "./config";
import { capturePersistentFailure } from "./dlq";
import { notifyDlqRetryLimitExceeded } from "./dlqNotifier";
import { webhookWorkerSettings } from "./webhookQueue";
import { withJobTrace } from "./jobTracing";
import { consumeValidatedJob } from "./jobValidation";

let webhookRetryWorker: Worker<WebhookRetryJobData> | null = null;

export function startWebhookRetryWorker(): void {
  if (webhookRetryWorker) {
    return;
  }

  const transactionModel = new TransactionModel();
  const webhookService = new WebhookService();

  webhookRetryWorker = new Worker<WebhookRetryJobData>(
    "webhook-callback-retries",
    async (job: Job<WebhookRetryJobData>) => {
      await consumeValidatedJob("webhook", job, async (validatedData) => {
        // Continues the trace of whatever enqueued the retry.
        await withJobTrace(
          "queue.webhook.retry",
          validatedData,
          async () => {
            const {
              webhookId,
              userId,
              url,
              secret,
              eventType,
              payload,
              useFlatPayload,
            } = validatedData;

          logger.info(
            { webhookId, eventType, attempt: job.attemptsMade },
            "Processing webhook retry job",
          );

          try {
            const transaction = await transactionModel.findById(webhookId);
            if (!transaction) {
              logger.warn(
                { webhookId },
                "Webhook retry: transaction not found, skipping",
              );
              return;
            }

            // Provider name only: nothing that identifies the customer.
            trace
              .getActiveSpan()
              ?.setAttribute("provider", String(transaction.provider ?? "unknown"));

            const retryService = new WebhookService({
              webhookUrl: url,
              webhookSecret: secret,
              maxAttempts: 1,
              baseDelayMs: 0,
            });

            const result = useFlatPayload
              ? await retryService.sendFlatTransactionEvent(
                  eventType as WebhookEvent,
                  transaction,
                )
              : await retryService.sendTransactionEvent(
                  eventType as WebhookEvent,
                  transaction,
                );

            if (result.status === "delivered") {
              logger.info(
                { webhookId, eventType, statusCode: result.statusCode },
                "Webhook retry delivered successfully",
              );
            } else {
              logger.warn(
                {
                  webhookId,
                  eventType,
                  status: result.status,
                  statusCode: result.statusCode,
                  error: result.lastError,
                },
                "Webhook retry failed after processing",
              );
              throw new Error(result.lastError || "Webhook delivery failed");
            }
          } catch (error) {
            logger.error(
              { webhookId, eventType, error },
              "Webhook retry job failed",
            );
            throw error;
          }
        },
        {
          "messaging.system": "bullmq",
          "job.attempt": job.attemptsMade + 1,
          "transaction.id": validatedData.webhookId,
        },
        );
      });
    },
    {
      ...queueOptions,
      concurrency: getWebhookRetryWorkerConcurrency(),
      // Full-jitter exponential backoff for retries (#2563).
      settings: webhookWorkerSettings(),
    },
  );

  webhookRetryWorker.on("completed", (job) => {
    logger.info({ jobId: job?.id }, "Webhook retry job completed");
  });

  webhookRetryWorker.on("failed", (job, error) => {
    logger.error(
      { jobId: job?.id, error: error.message },
      "Webhook retry job failed",
    );

    if (job) {
      // No-ops until attemptsMade reaches the job's configured max (8
      // by default via WEBHOOK_RETRY_MAX_ATTEMPTS), at which point the
      // exhausted job is moved to the dead-letter queue for inspection.
      capturePersistentFailure(job).catch((dlqError) =>
        logger.error(
          { jobId: job.id, dlqError },
          "[DLQ] Failed to capture exhausted webhook retry job",
        ),
      );

      notifyDlqRetryLimitExceeded(job, error, {
        queueName: "webhook-callback-retries",
      });
    }
  });

  logger.info("Webhook retry worker started");
}

export async function closeWebhookRetryWorker(): Promise<void> {
  if (!webhookRetryWorker) {
    return;
  }

  await webhookRetryWorker.close();
  webhookRetryWorker = null;
  logger.info("Webhook retry worker closed");
}
