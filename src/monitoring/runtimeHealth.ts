import { monitorEventLoopDelay } from "perf_hooks";
import v8 from "v8";
import path from "path";
import { Gauge } from "prom-client";
import { register } from "../utils/metrics";
import logger from "../utils/logger";
import { ADMIN_API_KEY } from "../config/env";

/**
 * Runtime health monitor (#2685): samples Node.js event-loop lag and V8
 * heap usage on an interval, exposing both as Prometheus gauges and
 * logging a structured warning when either crosses its threshold, so a
 * memory leak or a CPU-blocking synchronous handler is visible before it
 * takes the process down.
 */

export const EVENT_LOOP_LAG_WARNING_THRESHOLD_SECONDS = 0.2;
export const HEAP_USED_RATIO_WARNING_THRESHOLD = 0.85;

// Prefixed with `runtime_health_` because prom-client's own
// `collectDefaultMetrics` (wired in `../utils/metrics`) already registers a
// built-in `nodejs_eventloop_lag_seconds` histogram; reusing that name
// throws on registration.
export const nodejsEventloopLagSeconds = new Gauge({
  name: "runtime_health_eventloop_lag_seconds",
  help: "Sampled Node.js event-loop lag, in seconds.",
  registers: [register],
});

export const processHeapUsedRatio = new Gauge({
  name: "runtime_health_heap_used_ratio",
  help: "V8 used heap size as a ratio of the heap size limit (0-1).",
  registers: [register],
});

/** Seconds of event-loop delay observed by perf_hooks' own histogram (mean, reset each sample). */
function sampleEventLoopLagSeconds(
  histogram: ReturnType<typeof monitorEventLoopDelay>,
): number {
  const lagSeconds = histogram.mean / 1e9;
  histogram.reset();
  return Number.isFinite(lagSeconds) ? Math.max(0, lagSeconds) : 0;
}

export function sampleHeapUsedRatio(): number {
  const { used_heap_size, heap_size_limit } = v8.getHeapStatistics();
  if (!heap_size_limit) return 0;
  return used_heap_size / heap_size_limit;
}

let monitorHandle: NodeJS.Timeout | null = null;
let eventLoopHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null;

/**
 * Starts periodic sampling. Idempotent — calling it again while already
 * running is a no-op, matching the other interval-based monitors in this
 * codebase (e.g. `EventIndexerService.start`).
 */
export function startRuntimeHealthMonitor(intervalMs = 10_000): void {
  if (monitorHandle) return;

  eventLoopHistogram = monitorEventLoopDelay({ resolution: 10 });
  eventLoopHistogram.enable();

  monitorHandle = setInterval(() => {
    const lagSeconds = sampleEventLoopLagSeconds(eventLoopHistogram!);
    const heapRatio = sampleHeapUsedRatio();

    nodejsEventloopLagSeconds.set(lagSeconds);
    processHeapUsedRatio.set(heapRatio);

    if (lagSeconds > EVENT_LOOP_LAG_WARNING_THRESHOLD_SECONDS) {
      logger.warn("Event-loop lag threshold exceeded", {
        event: "runtime_health.eventloop_lag_high",
        lag_seconds: Number(lagSeconds.toFixed(3)),
        threshold_seconds: EVENT_LOOP_LAG_WARNING_THRESHOLD_SECONDS,
      });
    }

    if (heapRatio > HEAP_USED_RATIO_WARNING_THRESHOLD) {
      logger.warn("Heap usage threshold exceeded", {
        event: "runtime_health.heap_usage_high",
        heap_used_ratio: Number(heapRatio.toFixed(3)),
        threshold: HEAP_USED_RATIO_WARNING_THRESHOLD,
      });
    }
  }, intervalMs);
  monitorHandle.unref?.();
}

export function stopRuntimeHealthMonitor(): void {
  if (monitorHandle) {
    clearInterval(monitorHandle);
    monitorHandle = null;
  }
  eventLoopHistogram?.disable();
  eventLoopHistogram = null;
}

export class UnauthorizedHeapSnapshotError extends Error {
  constructor() {
    super("A valid admin API key is required to trigger a heap snapshot.");
    this.name = "UnauthorizedHeapSnapshotError";
  }
}

/**
 * Writes an on-demand V8 heap snapshot, gated by the same `ADMIN_API_KEY`
 * every other admin-only surface in this codebase already requires (see
 * `middleware/maintenanceMode.ts`, `middleware/auth.ts`). Intended for use
 * from an authenticated admin CLI or script — never exposed to an
 * unauthenticated caller — so an on-call engineer can pull a snapshot from
 * a running production process without shell access.
 */
export function requestHeapSnapshot(
  providedApiKey: string | undefined,
  snapshotDir: string = process.cwd(),
): string {
  if (!ADMIN_API_KEY || providedApiKey !== ADMIN_API_KEY) {
    throw new UnauthorizedHeapSnapshotError();
  }

  const filename = path.join(
    snapshotDir,
    `heap-admin-${Date.now()}.heapsnapshot`,
  );
  const snapshotPath = v8.writeHeapSnapshot(filename);
  logger.warn("Admin-triggered heap snapshot written", {
    event: "runtime_health.heap_snapshot_triggered",
    path: snapshotPath,
  });
  return snapshotPath;
}
