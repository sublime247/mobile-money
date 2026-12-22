import { Counter, Gauge, Histogram } from "prom-client";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { register } from "../utils/metrics";

export { register } from "../utils/metrics";
export { assertBoundedLabels, UNBOUNDED_LABELS } from "./cardinalityGuard";
export {
  dbPoolActiveConnections,
  dbPoolIdleConnections,
  dbPoolWaitingClients,
  poolActiveConnections,
  poolWaitingRequests,
  emitPoolMetrics,
} from "../utils/metrics";
export {
  startStellarCollector,
  stopStellarCollector,
  refreshStellarWalletMetrics,
  stellarWalletBaseReserveUtilizationPercent,
  stellarWalletReserveBytes,
  stellarWalletSequenceNumber,
  stellarWalletSubentriesTotal,
  stellarWalletXlmBalance,
} from "./stellarCollector";
export {
  startRuntimeHealthMonitor,
  stopRuntimeHealthMonitor,
  requestHeapSnapshot,
  sampleHeapUsedRatio,
  nodejsEventloopLagSeconds,
  processHeapUsedRatio,
  UnauthorizedHeapSnapshotError,
} from "./runtimeHealth";

// Pool saturation aliases are defined in src/utils/metrics.ts to keep
// pool event emission cycle-free; re-exported above for compatibility.

/**
 * FX Exchange Rate Cache Metrics (#2505)
 */
export const fxCacheRequestsTotal = new Counter({
  name: "fx_cache_requests_total",
  help: "Total number of FX exchange rate cache requests",
  labelNames: ["result"] as const,
  registers: [register],
});

export const fxCacheHitRatio = new Gauge({
  name: "fx_cache_hit_ratio",
  help: "FX exchange rate cache hit ratio (hits / (hits + misses))",
  registers: [register],
});

type PushProvider = "mpesa" | "mtn";
type PushOutcome = "success" | "failed" | "timeout";

export const ussdPushRequestsTotal = new Counter({
  name: "ussd_push_requests_total",
  help: "USSD payment prompt dispatches and terminal outcomes",
  labelNames: ["provider", "country", "status"] as const,
  registers: [register],
});

const confirmationDeadlineMs = 5 * 60_000;
const pending = new Map<string, { country: string; timer: NodeJS.Timeout }>();
const completed = new Map<string, number>();

export function mtnPushCountry(phone?: unknown): string {
  if (typeof phone === "string" && /^\+?\d{8,15}$/.test(phone)) {
    const country = parsePhoneNumberFromString(
      phone.startsWith("+") ? phone : `+${phone}`,
    )?.country;
    if (country) return country;
  }
  const configured = process.env.MTN_COUNTRY_CODE?.toUpperCase();
  return configured && /^[A-Z]{2}$/.test(configured) ? configured : "unknown";
}

export function recordUssdPushDispatch(
  provider: PushProvider,
  country: string,
  reference: string,
): void {
  const key = `${provider}:${reference}`;
  if (pending.has(key)) return;

  ussdPushRequestsTotal.inc({ provider, country, status: "dispatched" });
  if ((completed.get(key) ?? 0) > Date.now()) return;

  const timer = setTimeout(() => {
    recordUssdPushOutcome(provider, country, reference, "timeout");
  }, confirmationDeadlineMs);
  timer.unref();
  pending.set(key, { country, timer });
}

export function recordUssdPushOutcome(
  provider: PushProvider,
  country: string,
  reference: string,
  status: PushOutcome,
  requireDispatch = false,
): void {
  const key = `${provider}:${reference}`;
  const tracked = pending.get(key);
  if ((requireDispatch && !tracked) || (completed.get(key) ?? 0) > Date.now()) {
    return;
  }
  if (tracked) {
    clearTimeout(tracked.timer);
    pending.delete(key);
  }

  completed.delete(key);
  completed.set(key, Date.now() + confirmationDeadlineMs);
  if (completed.size > 50_000) {
    const oldest = completed.keys().next();
    if (!oldest.done) completed.delete(oldest.value);
  }
  ussdPushRequestsTotal.inc({
    provider,
    country: tracked?.country ?? country,
    status,
  });
}

export function mtnPushOutcome(
  status: unknown,
  reason: unknown,
): PushOutcome | undefined {
  const timedOut = (value: unknown) =>
    typeof value === "string" &&
    /TIME[_ ]?OUT|TIMED[_ ]?OUT|EXPIRED/i.test(value);
  if (status === "SUCCESSFUL" || status === "SUCCESS") return "success";
  if (timedOut(status)) return "timeout";
  if (status === "FAILED" || status === "REJECTED") {
    const reasonCode =
      typeof reason === "object" && reason !== null && "code" in reason
        ? reason.code
        : reason;
    return timedOut(reasonCode) ? "timeout" : "failed";
  }
  return undefined;
}

/** Synthetic corridor probes (#2653). */
export const syntheticProbeDurationSeconds = new Histogram({
  name: "synthetic_probe_duration_seconds",
  help: "Latency of synthetic corridor probes",
  labelNames: ["probe"],
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

export const syntheticProbeSuccess = new Gauge({
  name: "synthetic_probe_success",
  help: "1 when the last synthetic probe succeeded, otherwise 0",
  labelNames: ["probe"],
  registers: [register],
});

/** Real-time WebSocket connection metrics (#2670). */
export const websocketActiveConnections = new Gauge({
  name: "websocket_active_connections",
  help: "Number of currently open, authenticated transaction WebSocket connections",
  registers: [register],
});

export const websocketConnectionEventsTotal = new Counter({
  name: "websocket_connection_events_total",
  help: "WebSocket connection lifecycle events (connected, disconnected, rejected_user_cap, evicted_idle)",
  labelNames: ["event"] as const,
  registers: [register],
});

/** GraphQL Automatic Persisted Query cache metrics (#2669). */
export const apqCacheEvictionsTotal = new Counter({
  name: "graphql_apq_cache_evictions_total",
  help: "Entries evicted from the in-memory APQ fallback cache (LRU)",
  registers: [register],
});

export const apqCacheRequestsTotal = new Counter({
  name: "graphql_apq_cache_requests_total",
  help: "APQ cache lookups by backend and result",
  labelNames: ["backend", "result"] as const,
  registers: [register],
});

export const apqCacheSize = new Gauge({
  name: "graphql_apq_memory_cache_entries",
  help: "Current number of entries in the in-memory APQ fallback cache",
  registers: [register],
});

/** API version deprecation metrics (#2672). */
export const deprecatedRouteHitsTotal = new Counter({
  name: "deprecated_route_hits_total",
  help: "Requests served on deprecated API route prefixes",
  labelNames: ["route", "client_id"] as const,
  registers: [register],
});

/**
 * Transaction stage latency (#2686).
 *
 * Note: this histogram and its helpers are implemented and unit-tested, but
 * are not wired into `src/services/transactionService.ts`. That service only
 * implements listing/pagination, a stubbed `withdraw()`, and compliance-hold
 * transitions - there is no cross-border swap pipeline in this codebase with
 * `provider_collection` / `compliance_check` / `stellar_settlement` /
 * `provider_payout` stages to instrument. Wiring stage timers into call
 * sites that do not exist would fabricate data rather than measure anything
 * real, so that integration is left for when such a pipeline exists.
 */
export const TRANSACTION_STAGES = [
  "provider_collection",
  "compliance_check",
  "stellar_settlement",
  "provider_payout",
] as const;
export type TransactionStage = (typeof TRANSACTION_STAGES)[number];
export type TransactionStageOutcome = "success" | "failure";

export const transactionStageDurationSeconds = new Histogram({
  name: "transaction_stage_duration_seconds",
  help: "Latency of each transaction-processing stage, in seconds",
  labelNames: ["stage", "corridor", "provider", "outcome"] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120],
  registers: [register],
});

/**
 * Records one stage timing. Callers should prefer this over calling
 * `.observe()` directly so the recorded outcome is always one of the two
 * bounded values.
 */
export function recordTransactionStageDuration(
  stage: TransactionStage,
  corridor: string,
  provider: string,
  outcome: TransactionStageOutcome,
  durationSeconds: number,
): void {
  transactionStageDurationSeconds.observe(
    { stage, corridor, provider, outcome },
    Math.max(0, durationSeconds),
  );
}

/**
 * Times an async stage operation and records its duration under `outcome:
 * "success"` or `"failure"` depending on whether it threw. Rethrows.
 */
export async function timeTransactionStage<T>(
  stage: TransactionStage,
  corridor: string,
  provider: string,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = process.hrtime.bigint();
  try {
    const result = await fn();
    recordTransactionStageDuration(
      stage,
      corridor,
      provider,
      "success",
      Number(process.hrtime.bigint() - startedAt) / 1e9,
    );
    return result;
  } catch (err) {
    recordTransactionStageDuration(
      stage,
      corridor,
      provider,
      "failure",
      Number(process.hrtime.bigint() - startedAt) / 1e9,
    );
    throw err;
  }
}

/**
 * Approximates p50/p95/p99 per stage from the histogram's cumulative bucket
 * counts via linear interpolation within the bucket the quantile falls in.
 * Prometheus itself does this with `histogram_quantile()` in PromQL; this
 * gives an equivalent in-process estimate for an admin stats endpoint that
 * doesn't query Prometheus directly.
 */
export async function getTransactionStageQuantiles(): Promise<
  Record<TransactionStage, { p50: number; p95: number; p99: number; count: number }>
> {
  const metric = await transactionStageDurationSeconds.get();
  const result = {} as Record<
    TransactionStage,
    { p50: number; p95: number; p99: number; count: number }
  >;

  for (const stage of TRANSACTION_STAGES) {
    const buckets = metric.values
      .filter((v) => {
        const le = (v.labels as Record<string, string | number | undefined>).le;
        return v.metricName?.endsWith("_bucket") && v.labels.stage === stage && le !== undefined;
      })
      .map((v) => {
        const le = (v.labels as Record<string, string | number | undefined>).le;
        return { le: le === "+Inf" ? Infinity : Number(le), count: v.value };
      })
      .sort((a, b) => a.le - b.le);

    const totalCount = buckets.length > 0 ? buckets[buckets.length - 1].count : 0;
    const quantileAt = (q: number): number => {
      if (totalCount === 0) return 0;
      const target = q * totalCount;
      let previousLe = 0;
      for (const bucket of buckets) {
        if (bucket.count >= target) {
          return bucket.le === Infinity ? previousLe : bucket.le;
        }
        previousLe = bucket.le;
      }
      return previousLe;
    };

    result[stage] = {
      p50: quantileAt(0.5),
      p95: quantileAt(0.95),
      p99: quantileAt(0.99),
      count: totalCount,
    };
  }

  return result;
}

/** BullMQ stuck-job watchdog metrics (#2649). */
export const stuckJobsTotal = new Gauge({
  name: "stuck_jobs_total",
  help: "Current number of active BullMQ jobs exceeding the stuck-job lease threshold",
  labelNames: ["queue"] as const,
  registers: [register],
});
