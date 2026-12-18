import logger from "../utils/logger";

export const TERMINAL_TRANSACTION_STATUSES = new Set(["COMPLETED", "REFUNDED"]);

export function isTerminalTransactionStatus(status?: string | null): boolean {
  if (!status) return false;
  return TERMINAL_TRANSACTION_STATUSES.has(status.trim().toUpperCase());
}

export interface DlqJobRecord {
  id: string;
  queueName: string;
  errorCode?: string;
  failedReason?: string;
  timestamp: number;
  transactionId?: string;
  data?: Record<string, unknown>;
  retry?: () => Promise<void>;
}

export interface DlqReplayFilter {
  queueName?: string;
  errorCode?: string;
  olderThan?: number | string | Date;
  limit?: number;
}

export interface DlqReplayOptions extends DlqReplayFilter {
  dryRun?: boolean;
}

export interface DlqReplayDependencies {
  getJobs: () => Promise<DlqJobRecord[]>;
  getTransactionStatus?: (
    transactionId: string,
  ) => Promise<string | null | undefined>;
  reEnqueue?: (job: DlqJobRecord) => Promise<void>;
}

export interface SkippedTerminalJob {
  jobId: string;
  transactionId: string;
  status: string;
}

export interface DlqReplayError {
  jobId: string;
  message: string;
}

export interface DlqReplayResult {
  dryRun: boolean;
  matched: number;
  matchedJobIds: string[];
  replayed: number;
  replayedJobIds: string[];
  skippedTerminal: SkippedTerminalJob[];
  errors: DlqReplayError[];
}

export function parseOlderThan(
  olderThan?: number | string | Date,
): number | undefined {
  if (olderThan === undefined) return undefined;
  if (olderThan instanceof Date) {
    const ms = olderThan.getTime();
    if (Number.isNaN(ms)) throw new Error("Invalid olderThan date");
    return ms;
  }
  if (typeof olderThan === "number") {
    if (!Number.isFinite(olderThan)) {
      throw new Error("Invalid olderThan timestamp");
    }
    return olderThan;
  }
  const trimmed = olderThan.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid olderThan timestamp: "${olderThan}"`);
  }
  return parsed;
}

export function filterDlqJobs(
  jobs: DlqJobRecord[],
  filter: DlqReplayFilter = {},
): DlqJobRecord[] {
  const olderThanMs = parseOlderThan(filter.olderThan);
  const targetQueue = filter.queueName?.trim().toLowerCase();
  const targetError = filter.errorCode?.trim().toLowerCase();

  let matched = jobs.filter((job) => {
    if (targetQueue && job.queueName.toLowerCase() !== targetQueue) {
      return false;
    }

    if (targetError) {
      const codeMatch = job.errorCode?.toLowerCase() === targetError;
      const reasonMatch =
        job.failedReason?.toLowerCase().includes(targetError) ?? false;
      if (!codeMatch && !reasonMatch) {
        return false;
      }
    }

    if (olderThanMs !== undefined && job.timestamp >= olderThanMs) {
      return false;
    }

    return true;
  });

  if (filter.limit !== undefined && filter.limit > 0) {
    matched = matched.slice(0, filter.limit);
  }

  return matched;
}

function extractTransactionId(job: DlqJobRecord): string | undefined {
  if (job.transactionId) return job.transactionId;
  const candidate = job.data?.transactionId;
  return typeof candidate === "string" && candidate.trim()
    ? candidate.trim()
    : undefined;
}

/**
 * Filters DLQ jobs and safely replays them while skipping transactions
 * that have already reached a terminal state (COMPLETED or REFUNDED).
 */
export async function replayDlqJobs(
  options: DlqReplayOptions,
  deps: DlqReplayDependencies,
): Promise<DlqReplayResult> {
  const allJobs = await deps.getJobs();
  const matchedJobs = filterDlqJobs(allJobs, options);
  const matchedJobIds = matchedJobs.map((j) => j.id);

  if (options.dryRun) {
    return {
      dryRun: true,
      matched: matchedJobs.length,
      matchedJobIds,
      replayed: 0,
      replayedJobIds: [],
      skippedTerminal: [],
      errors: [],
    };
  }

  const replayedJobIds: string[] = [];
  const skippedTerminal: SkippedTerminalJob[] = [];
  const errors: DlqReplayError[] = [];

  for (const job of matchedJobs) {
    try {
      const transactionId = extractTransactionId(job);
      if (transactionId && deps.getTransactionStatus) {
        const status = await deps.getTransactionStatus(transactionId);
        if (isTerminalTransactionStatus(status)) {
          skippedTerminal.push({
            jobId: job.id,
            transactionId,
            status: status!.toUpperCase(),
          });
          logger.info(
            { jobId: job.id, transactionId, status },
            "[dlq-replay] Skipping DLQ job for terminal transaction",
          );
          continue;
        }
      }

      if (deps.reEnqueue) {
        await deps.reEnqueue(job);
      } else if (job.retry) {
        await job.retry();
      } else {
        throw new Error("No re-enqueue handler available for job");
      }

      replayedJobIds.push(job.id);
    } catch (err) {
      errors.push({
        jobId: job.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    dryRun: false,
    matched: matchedJobs.length,
    matchedJobIds,
    replayed: replayedJobIds.length,
    replayedJobIds,
    skippedTerminal,
    errors,
  };
}
