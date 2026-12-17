import logger from "../utils/logger";
import {
  isDeadlockOrSerializationError,
  withDeadlockRetry,
} from "../config/deadlockDetector";
import { isTransientError, withRetry } from "./retry";

export const RECONCILIATION_DB_RETRY_OPTIONS = {
  maxAttempts: 3,
  baseDelayMs: 250,
} as const;

/**
 * Retries a reconciliation database operation.
 *
 * Deadlocks (40P01) and serialization failures (40001) are retried quickly
 * with 10–100ms jitter by `withDeadlockRetry`, which also records
 * `db_deadlock_retries_total{operation}`. Other transient failures
 * (connection resets, lock/statement timeouts) use the slower exponential
 * backoff below. Deadlocks that exhaust their own retries are not retried
 * again by the outer loop, so attempts never multiply.
 */
export async function withReconciliationDbRetry<T>(
  operation: string,
  context: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  return withRetry(() => withDeadlockRetry(operation, fn), {
    ...RECONCILIATION_DB_RETRY_OPTIONS,
    shouldRetry: (error) =>
      !isDeadlockOrSerializationError(error) && isTransientError(error),
    onRetry: ({ attempt, error }) => {
      logger.warn(
        {
          operation,
          attempt,
          ...context,
          error,
        },
        "Retrying reconciliation database operation after transient failure",
      );
    },
  });
}
