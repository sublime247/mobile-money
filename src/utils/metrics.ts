import {
  Registry,
  RegistryContentType,
  Counter,
  Histogram,
  Gauge,
  Summary,
  collectDefaultMetrics,
} from "prom-client";
import { installCardinalityGuard } from "../monitoring/cardinalityGuard";

const register = new Registry();

// Must run before any metric below is created.
installCardinalityGuard(register);

// Exemplars (trace_id / span_id attached to latency histograms) are only
// serialized in the OpenMetrics exposition format. Opt-in because it changes
// the /metrics content type from text/plain 0.0.4 to application/openmetrics-text.
if (process.env.METRICS_OPENMETRICS === "true") {
  // prom-client types `Registry` as Prometheus-text by default; the runtime
  // accepts either content type.
  (register as unknown as Registry<RegistryContentType>).setContentType(
    Registry.OPENMETRICS_CONTENT_TYPE,
  );
}

// Add default metrics (CPU, Memory, etc.)
collectDefaultMetrics({ register });

// HTTP Metrics
export const httpRequestsTotal = new Counter({
  name: "http_requests_total",
  help: "Total number of HTTP requests",
  labelNames: ["method", "route", "status_code"],
  registers: [register],
});

export const httpRequestDurationSeconds = new Histogram({
  name: "http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], // standard latency buckets
  registers: [register],
});

export const httpRequestDurationSummary = new Summary({
  name: "http_request_duration_summary_seconds",
  help: "Summary of HTTP request durations with p50, p95, and p99 percentiles",
  labelNames: ["method", "route", "status_code"],
  percentiles: [0.5, 0.95, 0.99],
  registers: [register],
});

// Business Logic Metrics
export const transactionsTotal = new Counter({
  name: "transactions_total",
  help: "Total number of transactions processed",
  labelNames: ["provider", "status", "currency"],
  registers: [register],
});

export const transactionTotal = new Counter({
  name: "transaction_total",
  help: "Total number of transactions processed",
  labelNames: ["type", "provider", "status"], // type: payment/payout
  registers: [register],
});

export const activeTransactions = new Gauge({
  name: "active_transactions",
  help: "Current number of active transactions being processed",
  labelNames: ["provider"],
  registers: [register],
});

export interface RecordTransactionParams {
  provider: string;
  status: string;
  currency: string;
  count?: number;
}

export function recordTransactionMetrics({
  provider,
  status,
  currency,
  count = 1,
}: RecordTransactionParams): void {
  transactionsTotal.inc({ provider, status, currency }, count);
  // Also keep backward-compatible transactionTotal updated
  transactionTotal.inc({ type: "payment", provider, status }, count);
}

export const transactionErrorsTotal = new Counter({
  name: "transaction_errors_total",
  help: "Total number of transaction errors",
  labelNames: ["type", "provider", "error_type"],
  registers: [register],
});

export const providerResponseTimeSeconds = new Histogram({
  name: "provider_response_time_seconds",
  help: "Duration of provider operations in seconds",
  labelNames: ["provider", "operation", "status"],
  buckets: [0.1, 0.3, 0.5, 1, 3, 5, 10, 30],
  registers: [register],
});

export const providerResponseTimeSummary = new Summary({
  name: "provider_response_time_summary",
  help: "Summary of provider operation durations in seconds",
  labelNames: ["provider", "operation"],
  percentiles: [0.5, 0.9, 0.95, 0.99],
  registers: [register],
});

// Failover metrics
export const providerFailoverTotal = new Counter({
  name: "provider_failover_total",
  help: "Total number of automatic provider failovers",
  labelNames: ["type", "from_provider", "to_provider", "reason"],
  registers: [register],
});

export const providerFailoverAlerts = new Counter({
  name: "provider_failover_alerts_total",
  help: "Number of failover alert notifications emitted",
  labelNames: ["provider"],
  registers: [register],
});

export const providerCircuitBreakerTransitionsTotal = new Counter({
  name: "provider_circuit_breaker_transitions_total",
  help: "Total number of provider circuit breaker state transitions",
  labelNames: ["provider", "operation", "state"],
  registers: [register],
});

export const providerCircuitBreakerState = new Gauge({
  name: "provider_circuit_breaker_state",
  help: "Current provider circuit breaker state (0=closed, 0.5=half_open, 1=open)",
  labelNames: ["provider", "operation"],
  registers: [register],
});

// Horizon node rotation / failover metrics
export const horizonNodeFailuresTotal = new Counter({
  name: "horizon_node_failures_total",
  help: "Total number of failed Horizon requests, labelled per node",
  labelNames: ["node", "error_type"],
  registers: [register],
});

export const horizonNodeHealth = new Gauge({
  name: "horizon_node_health",
  help: "Current Horizon node health (1=in rotation, 0=removed/cooldown)",
  labelNames: ["node"],
  registers: [register],
});

export const horizonRequestFailoverTotal = new Counter({
  name: "horizon_request_failover_total",
  help: "Total number of Horizon requests retried on an alternative node",
  labelNames: ["from_node", "to_node", "operation"],
  registers: [register],
});

export const horizonFailoverAlertsTotal = new Counter({
  name: "horizon_failover_alerts_total",
  help: "Total number of Horizon node failover alerts raised",
  labelNames: ["from_node", "to_node"],
  registers: [register],
});

export const horizonProbeLatencySeconds = new Histogram({
  name: "horizon_probe_latency_seconds",
  help: "Latency of Horizon health probes in seconds",
  labelNames: ["node", "status"],
  buckets: [0.1, 0.5, 1, 2, 5],
  registers: [register],
});

export const horizonCircuitBreakerState = new Gauge({
  name: "horizon_circuit_breaker_state",
  help: "Current Horizon node circuit breaker state (0=closed, 1=open)",
  labelNames: ["node"],
  registers: [register],
});

export const healthCheckResponseTimeSeconds = new Histogram({
  name: "health_check_response_time_seconds",
  help: "Duration of provider health checks in seconds",
  labelNames: ["provider", "status"],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 3, 5, 10],
  registers: [register],
});

// Batch Payout Metrics
export const batchPayoutTotal = new Counter({
  name: "batch_payout_total",
  help: "Total number of batch payout operations",
  labelNames: ["provider", "status"],
  registers: [register],
});

export const batchPayoutItemsTotal = new Counter({
  name: "batch_payout_items_total",
  help: "Total number of items processed in batch payouts",
  labelNames: ["provider", "status"],
  registers: [register],
});

export const batchPayoutDurationSeconds = new Histogram({
  name: "batch_payout_duration_seconds",
  help: "Duration of batch payout operations in seconds",
  labelNames: ["provider"],
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60],
  registers: [register],
});

export const batchPayoutSize = new Histogram({
  name: "batch_payout_size",
  help: "Number of items in each batch payout",
  labelNames: ["provider"],
  buckets: [1, 5, 10, 20, 30, 40, 50],
  registers: [register],
});

// Connection Metrics
export const activeConnections = new Gauge({
  name: "active_connections",
  help: "Number of active HTTP connections",
  registers: [register],
});

export const dbReplicaLagSeconds = new Gauge({
  name: "db_replica_lag_seconds",
  help: "Replication lag in seconds for each read replica",
  labelNames: ["replica_url"],
  registers: [register],
});

export const dbReplicaReadEnabled = new Gauge({
  name: "db_replica_read_enabled",
  help: "Whether the replica is currently enabled for read routing (1=enabled, 0=disabled)",
  labelNames: ["replica_url"],
  registers: [register],
});

export { register };

// Cache Metrics
export const cacheHitsTotal = new Counter({
  name: "cache_hits_total",
  help: "Total number of cache hits",
  labelNames: ["route"],
  registers: [register],
});

export const cacheMissesTotal = new Counter({
  name: "cache_misses_total",
  help: "Total number of cache misses",
  labelNames: ["route"],
  registers: [register],
});

// A gauge that mirrors the hit ratio for easier scraping; updated on each hit/miss
export const cacheHitRatio = new Gauge({
  name: "cache_hit_ratio",
  help: "Cache hit ratio (hits / (hits+misses))",
  labelNames: ["route"],
  registers: [register],
});

// Cross-Chain Asset Monitoring Metrics
export const crossChainBalanceGauge = new Gauge({
  name: "cross_chain_balance",
  help: "Current asset balance per chain/address",
  labelNames: ["chain", "asset", "address"],
  registers: [register],
});

export const crossChainAnomalyTotal = new Counter({
  name: "cross_chain_anomaly_total",
  help: "Number of cross-chain balance anomalies detected",
  labelNames: ["chain", "asset", "reason"],
  registers: [register],
});

// System Heartbeat Metric
export const systemHeartbeat = new Gauge({
  name: "system_heartbeat",
  help: "System heartbeat metric indicating baseline availability state (1=available, 0=unavailable)",
  labelNames: ["service"],
  registers: [register],
});

// AML and KYC Metrics
export const kycRequestsTotal = new Counter({
  name: "kyc_requests_total",
  help: "Total number of KYC and AML check requests",
  labelNames: ["provider", "status"],
  registers: [register],
});

// ---------------------------------------------------------------------------
// Provider HTTP response tracking (issue #2357)
// ---------------------------------------------------------------------------
// Labelled counter used by the ProviderHighErrorRate Prometheus alert rule in
// monitoring/alerts.yml.  Increment this in any service layer that makes
// outbound HTTP calls to an external mobile money provider.
//
// Usage:
//   import { providerHttpRequestsTotal } from "../utils/metrics";
//   providerHttpRequestsTotal.inc({ provider: "mpesa", status_code: "200" });
//
// The alert expression is:
//   rate(provider_http_requests_total{status_code=~"5.."}[5m])
//   / rate(provider_http_requests_total[5m]) > 0.05
export const providerHttpRequestsTotal = new Counter({
  name: "provider_http_requests_total",
  help: "Total number of outbound HTTP requests made to external mobile money providers, labelled by provider name and HTTP status code",
  labelNames: ["provider", "status_code"],
  registers: [register],
});
// Database Connection Pool Health Metrics
export const dbPoolActiveConnections = new Gauge({
  name: "db_pool_active_connections",
  help: "Number of active connections checked out from the database pool",
  labelNames: ["pool"],
  registers: [register],
});

export const dbPoolIdleConnections = new Gauge({
  name: "db_pool_idle_connections",
  help: "Number of idle connections available in the database pool",
  labelNames: ["pool"],
  registers: [register],
});

export const dbPoolWaitingClients = new Gauge({
  name: "db_pool_waiting_clients",
  help: "Number of clients waiting for a database pool connection",
  labelNames: ["pool"],
  registers: [register],
});

/**
 * Compatibility aliases for ops dashboards (#2479).
 * Kept in utils/metrics so emission stays on the hot path without circular deps.
 */
export const poolActiveConnections = new Gauge({
  name: "pool_active_connections",
  help: "Number of active PostgreSQL pool connections (alias)",
  labelNames: ["pool"] as const,
  registers: [register],
});

export const poolWaitingRequests = new Gauge({
  name: "pool_waiting_requests",
  help: "Number of waiting PostgreSQL pool requests (alias)",
  labelNames: ["pool"] as const,
  registers: [register],
});

/**
 * Raw pg.Pool counters (#2662). These mirror the pool's own totalCount /
 * idleCount / waitingCount so saturation alerts and the dbPoolGuard
 * fast-fail threshold read the same numbers.
 */
export const dbPoolTotal = new Gauge({
  name: "db_pool_total",
  help: "Total connections (idle + checked out) held by the PostgreSQL pool",
  labelNames: ["pool"] as const,
  registers: [register],
});

export const dbPoolIdle = new Gauge({
  name: "db_pool_idle",
  help: "Idle connections in the PostgreSQL pool",
  labelNames: ["pool"] as const,
  registers: [register],
});

export const dbPoolWaiting = new Gauge({
  name: "db_pool_waiting",
  help: "Requests queued waiting for a PostgreSQL pool connection",
  labelNames: ["pool"] as const,
  registers: [register],
});

export const dbPoolAcquireDurationSeconds = new Histogram({
  name: "db_pool_acquire_duration_seconds",
  help: "Time spent waiting to acquire a PostgreSQL pool connection",
  labelNames: ["pool"] as const,
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
  registers: [register],
});

export interface PoolMetricsSource {
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
}

export function emitPoolMetrics(
  poolInstance?: PoolMetricsSource | null,
  poolName = "primary",
): void {
  if (!poolInstance) return;
  const total = poolInstance.totalCount ?? 0;
  const idle = poolInstance.idleCount ?? 0;
  const waiting = poolInstance.waitingCount ?? 0;
  const active = Math.max(0, total - idle);

  dbPoolActiveConnections.labels(poolName).set(active);
  dbPoolIdleConnections.labels(poolName).set(idle);
  dbPoolWaitingClients.labels(poolName).set(waiting);
  dbPoolTotal.labels(poolName).set(total);
  dbPoolIdle.labels(poolName).set(idle);
  dbPoolWaiting.labels(poolName).set(waiting);
  poolActiveConnections.labels(poolName).set(active);
  poolWaitingRequests.labels(poolName).set(waiting);
}

// Provider Liquidity Pool Float Balance Metric
export const momoProviderFloatBalance = new Gauge({
  name: "momo_provider_float_balance",
  help: "Current operational float balance for mobile money providers",
  labelNames: ["provider", "currency"],
  registers: [register],
});

// Remittance Funnel Observability Metrics (Issue #2355)
export const remittanceFunnelStageTotal = new Counter({
  name: "remittance_funnel_stage_total",
  help: "Total transactions entering or completing a remittance funnel stage",
  labelNames: ["stage", "status", "provider", "currency"],
  registers: [register],
});

export const remittanceFunnelDurationSeconds = new Histogram({
  name: "remittance_funnel_duration_seconds",
  help: "Latency of remittance funnel stages in seconds",
  labelNames: ["stage", "provider"],
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300],
  registers: [register],
});

export const remittanceDropOffTotal = new Counter({
  name: "remittance_drop_off_total",
  help: "Total dropped transactions per remittance funnel stage",
  labelNames: ["stage", "reason", "provider"],
  registers: [register],
});

// ─── Provider latency & error-rate percentiles (Issue #2357) ─────────────────

/**
 * Fine-grained histogram of outbound provider HTTP request durations.
 *
 * Labels:
 *   provider  – mtn_momo, airtel, orange, etc.
 *   operation – requestPayment, sendPayout, getTransactionStatus, etc.
 *
 * Usage:
 *   momoProviderRequestDurationSeconds.observe({ provider, operation }, durationSeconds);
 */
export const momoProviderRequestDurationSeconds = new Histogram({
  name: "momo_provider_request_duration_seconds",
  help: "HTTP request duration in seconds for each mobile money provider operation",
  labelNames: ["provider", "operation"],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [register],
});

/**
 * Counter of provider errors broken down by error type.
 *
 * Labels:
 *   provider   – mtn_momo, airtel, orange, etc.
 *   error_type – timeout, http_4xx, http_5xx, network, unknown
 */
export const momoProviderErrorsTotal = new Counter({
  name: "momo_provider_errors_total",
  help: "Total number of errors returned by mobile money provider operations",
  labelNames: ["provider", "error_type"],
  registers: [register],
});

// ─── Stale Transaction Watchdog Metrics (Issue #2654) ────────────────────────

export const staleTransactionsResolvedTotal = new Counter({
  name: "stale_transactions_resolved_total",
  help: "Total number of stale transactions resolved by the stale transaction watchdog",
  labelNames: ["provider", "outcome"],
  registers: [register],
});

// ─── Automated Backup Verification Metrics (Issue #2655) ─────────────────────

export const backupVerifyLastSuccessTimestamp = new Gauge({
  name: "backup_verify_last_success_timestamp",
  help: "Unix timestamp (seconds) of the last successful automated PostgreSQL backup verification",
  registers: [register],
});

// ─── Sliding Window Rate Limiter Metrics (Issue #2676) ───────────────────────

export const rateLimiterFailOpenTotal = new Counter({
  name: "rate_limiter_fail_open_total",
  help: "Total number of requests allowed through without rate limiting because Redis was unreachable",
  labelNames: ["limiter"],
  registers: [register],
});
