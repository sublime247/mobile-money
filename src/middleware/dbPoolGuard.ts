/**
 * PostgreSQL pool saturation guard (#2662).
 *
 * When more than `waitingThreshold` requests are already queued for a pool
 * connection, non-critical reads are rejected straight away with
 * `503 Service Unavailable` and `Retry-After: 2`. Without this the pool queue
 * grows without bound under load, and every request waits until it times out.
 *
 * Writes (POST/PUT/PATCH/DELETE), provider callbacks/webhooks and health or
 * metrics probes always pass: shedding them would lose money movements or
 * make the instance look dead to the orchestrator.
 *
 * Environment:
 *   DB_POOL_GUARD_ENABLED          "false" turns the guard off (default on)
 *   DB_POOL_WAITING_THRESHOLD      queued requests above which reads shed (default 10)
 *   DB_POOL_GUARD_CRITICAL_PATHS   extra comma-separated path prefixes never shed
 */
import { Counter } from "prom-client";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import logger from "../utils/logger";
import { register, type PoolMetricsSource } from "../utils/metrics";

export const DB_POOL_RETRY_AFTER_SECONDS = 2;
export const DB_POOL_SATURATION_LOG_INTERVAL_MS = 30_000;

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const DEFAULT_CRITICAL_PATH_PREFIXES = [
  "/health",
  "/ready",
  "/live",
  "/metrics",
  "/api/webhooks",
  "/api/mtn",
  "/api/mpesa",
  "/api/orange-madagascar",
  "/api/orange-guinea",
  "/api/multisig",
];

export const dbPoolGuardRejectionsTotal = new Counter({
  name: "db_pool_guard_rejections_total",
  help: "Requests rejected with 503 because the PostgreSQL pool was saturated",
  labelNames: ["pool"] as const,
  registers: [register],
});

export interface DbPoolGuardOptions {
  /** Returns the pool to inspect; read per request because the pool can be replaced on reconnect. */
  getPool: () => PoolMetricsSource | null | undefined;
  poolName?: string;
  waitingThreshold?: number;
  criticalPathPrefixes?: string[];
  /** Overrides the default read/critical classification. */
  isCritical?: (req: Request) => boolean;
  logIntervalMs?: number;
  now?: () => number;
  log?: Pick<typeof logger, "warn">;
  /** Defaults to DB_POOL_GUARD_ENABLED !== "false". */
  enabled?: boolean;
}

function parseThreshold(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createDbPoolGuard(options: DbPoolGuardOptions): RequestHandler {
  const enabled = options.enabled ?? process.env.DB_POOL_GUARD_ENABLED !== "false";
  if (!enabled) {
    return (_req, _res, next) => next();
  }

  const poolName = options.poolName ?? "primary";
  const threshold =
    options.waitingThreshold ??
    parseThreshold(process.env.DB_POOL_WAITING_THRESHOLD, 10);
  const prefixes = options.criticalPathPrefixes ?? [
    ...DEFAULT_CRITICAL_PATH_PREFIXES,
    ...(process.env.DB_POOL_GUARD_CRITICAL_PATHS ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
  ];
  const logIntervalMs = options.logIntervalMs ?? DB_POOL_SATURATION_LOG_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const log = options.log ?? logger;

  let lastLogAt = Number.NEGATIVE_INFINITY;
  let shedSinceLastLog = 0;

  const isCritical =
    options.isCritical ??
    ((req: Request) => {
      if (!READ_METHODS.has(req.method.toUpperCase())) return true;
      const p = req.path || req.originalUrl || "";
      return prefixes.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
    });

  return function dbPoolGuard(req: Request, res: Response, next: NextFunction) {
    let pool: PoolMetricsSource | null | undefined;
    try {
      pool = options.getPool();
    } catch {
      // Never let the guard itself fail requests; without pool stats, let them through.
      pool = null;
    }
    const waiting = pool?.waitingCount ?? 0;

    if (waiting <= threshold || isCritical(req)) {
      next();
      return;
    }

    dbPoolGuardRejectionsTotal.labels(poolName).inc();
    shedSinceLastLog++;

    const at = now();
    if (at - lastLogAt >= logIntervalMs) {
      log.warn(
        {
          pool: poolName,
          waiting,
          threshold,
          total: pool?.totalCount ?? 0,
          idle: pool?.idleCount ?? 0,
          shedSinceLastLog,
        },
        "db_pool_saturated: shedding non-critical reads",
      );
      lastLogAt = at;
      shedSinceLastLog = 0;
    }

    res.setHeader("Retry-After", String(DB_POOL_RETRY_AFTER_SECONDS));
    res.status(503).json({
      error: "service_unavailable",
      message: "Database is saturated. Retry shortly.",
      retryAfter: DB_POOL_RETRY_AFTER_SECONDS,
    });
  };
}
