import logger from "./logger";

export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 25_000;

/** The parts of a BullMQ Worker the drain needs. */
export interface DrainableBullWorker {
  pause(doNotWaitActive?: boolean): Promise<void>;
  close(): Promise<void>;
  on?(event: any, listener: any): unknown;
}

function drainTimeoutFromEnv(): number {
  const value = Number(process.env.SHUTDOWN_DRAIN_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
}

/**
 * Call when the workers are created, so jobs already running at shutdown are
 * counted.
 */
export function createWorkerDrain(
  workers: DrainableBullWorker[],
  timeoutMs: number = drainTimeoutFromEnv(),
) {
  const active = new Set<string>();
  workers.forEach((worker, index) => {
    worker.on?.("active", (job: { id?: string }) => active.add(`${index}:${job?.id}`));
    worker.on?.("completed", (job: { id?: string }) => active.delete(`${index}:${job?.id}`));
    worker.on?.("failed", (job: { id?: string }) => active.delete(`${index}:${job?.id}`));
  });

  /** Stops fetching new jobs without waiting for the running ones. */
  const pause = async (): Promise<void> => {
    await Promise.all(workers.map((worker) => worker.pause(true)));
  };

  /** Resolves false when jobs were still running at the deadline. */
  const drain = async (): Promise<boolean> => {
    await pause();
    let timer: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      Promise.all(workers.map((worker) => worker.close())).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!drained) {
      logger.warn(
        `[Shutdown] ${active.size} job(s) still active after ${timeoutMs}ms; BullMQ will retry them as stalled`,
      );
    }
    return drained;
  };

  return { pause, drain };
}
