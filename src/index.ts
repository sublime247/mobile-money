// Bootstrap vault secrets first
import "./config/vault";

import logger from "./utils/logger";
// Initialize centralized configuration first
import "./config/init";

import "./tracer";
import path from "path";
import express, { NextFunction, Request, Response } from "express";
import { IncomingMessage, Server } from "http";
import { compressionMiddleware } from "./middleware/compression";
import dotenv from "dotenv";
import axios from "axios";
import * as Sentry from "@sentry/node";
import http2 from "http2";
import fs from "fs";
import session from "express-session";
import type { SessionOptions } from "express-session";
import {
  apiVersionMiddleware,
  validateVersionMiddleware,
  VersionedRequest,
} from "./middleware/apiVersion";
import { createGracefulShutdownHandler } from "./server";
import {
  bulkRoutesV1,
  disputeRoutesV1,
  statsRoutesV1,
  accountingRoutesV1,
  transactionDisputeRoutesV1,
  transactionRoutesV1,
  vaultRoutesV1,
  institutionalRoutesV1,
} from "./routes/v1";
import { quotesRouter } from "./routes/quotes";
import { transactionRoutes } from "./routes/transactions";
import { initializeEscrowEventProcessing } from "./services/stellar/stellarService";
import { authRoutes } from "./routes/auth";
import { bulkRoutes } from "./routes/bulk";
import { transactionDisputeRoutes, disputeRoutes } from "./routes/disputes";
import { statsRoutes } from "./routes/stats";
import { contactsRoutes } from "./routes/contacts";
import { reportsRoutes } from "./routes/reports";
import { requireFinanceAccess } from "./middleware/requireFinanceAccess";
import feesRoutes from "./routes/fees";
import deepHealthRoutes from "./routes/health";
import { docsRouter } from "./routes/docs";
import { createKYCRoutes } from "./routes/kycRoutes";
import { adminRoutes } from "./routes/admin";
import kycTierUpgradeRoutes from "./routes/kycTierUpgradeRoutes";
import { userRoutes } from "./routes/users";
import { createError, errorHandler } from "./middleware/errorHandler";
import { slidingRateLimiter } from "./middleware/slidingRateLimiter";
import {
  connectRedis,
  disconnectRedis,
  redisClient,
  createRedisStore,
  SESSION_TTL_SECONDS,
} from "./config/redis";
import { createOAuthRouter } from "./auth/oauth";
import { pool, getPrimaryPool } from "./config/database";
import { createDbPoolGuard } from "./middleware/dbPoolGuard";
import {
  getSessionCookieOptions,
  getSessionTrustProxy,
} from "./config/session";
import {
  globalTimeout,
  haltOnTimedout,
  timeoutErrorHandler,
} from "./middleware/timeout";
import { requireAuth } from "./middleware/auth";
import { responseTime } from "./middleware/responseTime";
import { jsonDepthGuard } from "./middleware/jsonDepthGuard";
import { requestId } from "./middleware/requestId";
import { correlationIdMiddleware } from "./middleware/correlationId";
import { readReplicaRoutingMiddleware } from "./middleware/readReplicaRouting";
import {
  dbConnectionLeakDetector,
  PoolStarvationMonitor,
} from "./middleware/dbConnectionLeakDetector";
import {
  publicApiRateLimiter,
  sepRateLimiter,
} from "./middleware/rateLimitRedis";
import {
  merchantRateLimiter,
  publicRateLimiter,
} from "./middleware/rateLimiter";
import merchantWebhookRouter from "./routes/merchantWebhooks";
import { i18nMiddleware } from "./utils/i18n";
import { metricsMiddleware } from "./middleware/metrics";
import { tracingMetricsMiddleware } from "./middleware/tracingMetrics";
import { validateStellarNetwork, logStellarNetwork } from "./config/stellar";
import { sessionAnomalyLogger } from "./services/logger";
import { HealthCheckResponse, ReadinessCheckResponse } from "./types/api";
import { getReplicationLagReport } from "./services/databaseHealth";
import { privacyRoutes } from "./routes/privacy";
import { developerDashboardRoutes } from "./routes/developerDashboard";
import { travelRuleRoutes } from "./routes/travelRule";
import { complianceRoutes } from "./routes/compliance";
import { makerCheckerRoutes } from "./routes/makerChecker";
import mtnCallbacksRouter from "./routes/mtnCallbacks";
import mpesaCallbacksRouter from "./routes/mpesaCallbacks";
import waveWebhookRouter from "./providers/wave/waveWebhook";
import { createMpesaC2BRouter } from "./providers/mpesa/c2b";
import orangeMadagascarCallbacksRouter from "./routes/orangeMadagascarCallbacks";
import orangeGuineaCallbacksRouter from "./routes/orangeGuineaCallbacks";
import { createMoovRouter } from "./routes/moovRoutes";
import { createOrangeQrRouter } from "./providers/orange/qrCode";
import multisigCallbacksRouter from "./routes/multisigCallbacks";
import adminWithdrawalsRouter from "./routes/adminWithdrawals";
import { createMetricsRouter } from "./routes/metrics";
import sep31Router from "./stellar/sep31";
import sep24Router from "./stellar/sep24";
import sep38Router from "./stellar/sep38";
import { createSep12Router } from "./stellar/sep12";
import { createSep10Router } from "./stellar/sep10";
import { createSep8Router } from "./stellar/sep8";
import { sep30Routes } from "./routes/sep30";
import { createAdminSep10Router } from "./stellar/adminSep10";
import tomlRouter from "./routes/toml";
import feeStrategiesRouter from "./routes/feeStrategies";
import { ipBlacklistMiddleware } from "./middleware/ipBlacklist";
import { providerLogMaskingMiddleware } from "./middleware/providerLogMasking";
import { sanitizationMiddleware } from "./middleware/sanitization";
import crossChainRouter from "./routes/crossChain";
import stellarRouter from "./routes/stellar";
import reconciliationRoutes from "./routes/reconciliation";
import accountingReconciliationRoutes from "./routes/accountingReconciliation";
import exchangeRateBufferRoutes from "./routes/exchangeRateBuffers";
import adminAssetRoutes from "./routes/admin/assets";
import settingsRoutes from "./routes/settings";
import { statementsRoutes } from "./routes/statements";
import { paymentLinkRoutes } from "./routes/paymentLinkRoutes";
import { renderSep24InteractivePage } from "./services/sep24InteractivePage";
import providerStatusRouter from "./routes/providerStatus";
import adminControllerRouter from "./controllers/adminController";
import {
  startHeartbeatService,
  stopHeartbeatService,
} from "./services/heartbeatService";
import { startStellarExporter } from "./services/stellarExporter";
import { StellarService } from "./services/stellar/stellarService";
import {
  startStellarCollector,
  stopStellarCollector,
} from "./monitoring/stellarCollector";
import {
  startSyntheticProbeWorker,
  stopSyntheticProbeWorker,
} from "./workers/syntheticProbeWorker";
import { stopHorizonHealthProbes } from "./config/stellar";

// Sentry Middleware
import { initSentry, sentryBreadcrumbMiddleware } from "./middleware/sentry";
import { WebSocketManager } from "./websocket";
import { layeredCache } from "./services/layeredCache";
import { ERROR_CODES } from "./constants/errorCodes";
import { startApolloServer } from "./graphql/server";
import {
  applySecurityMiddleware,
  interactiveSecurityMiddleware,
} from "./config/express";
import { createCorsMiddleware } from "./middleware/cors";

dotenv.config();

logger.info(
  {
    datadog: {
      service: process.env.DD_SERVICE || "mobile-money",
      env: process.env.DD_ENV || process.env.NODE_ENV || "development",
      logInjection: true,
      agentUrl: process.env.DD_TRACE_AGENT_URL || undefined,
    },
  },
  "Datadog tracer initialized",
);

if (process.env.SENTRY_DSN) {
  initSentry(process.env.SENTRY_DSN, process.env.SENTRY_RELEASE);
}

validateStellarNetwork();
logStellarNetwork();

const app = express();
app.set("trust proxy", getSessionTrustProxy());
const PORT = process.env.PORT || 3000;
const SHUTDOWN_TIMEOUT_MS = parseInt(
  process.env.SHUTDOWN_TIMEOUT_MS || "10000",
  10,
);
const QUEUE_SHUTDOWN_TIMEOUT_MS = parseInt(
  process.env.QUEUE_SHUTDOWN_TIMEOUT_MS || "30000",
  10,
);

let server: Server | null = null;

export const shutdownHandler = createGracefulShutdownHandler({
  pool,
  disconnectRedis,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  onCleanupTimeoutMs: QUEUE_SHUTDOWN_TIMEOUT_MS,
  onShutdownStart: async () => {
    const { pauseWorkers } = await import("./queue/worker.js");
    await pauseWorkers();
  },
  onCleanup: async () => {
    console.log("[Shutdown] Draining queue resources");
    const { shutdownQueue } = await import("./queue/index.js");
    await shutdownQueue();
    console.log("[Shutdown] Queue resources closed");

    console.log("[Shutdown] Stopping heartbeat service");
    stopHeartbeatService();
    console.log("[Shutdown] Heartbeat service stopped");

    const { currencyService } = await import("./services/currency.js");
    currencyService.shutdown();
    stopStellarCollector();
    stopSyntheticProbeWorker();
    stopHorizonHealthProbes();
  },
});

if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

// import rateLimitMiddleware from "./middleware/rateLimit"; // TODO: Commented out because the module has no default export and I don't know each middleware was .

app.use(sentryBreadcrumbMiddleware);

app.use(metricsMiddleware);
app.use(tracingMetricsMiddleware);
// Helmet, CORS, and related security headers are applied inside
// applySecurityMiddleware() imported from "./config/express".
applySecurityMiddleware(app);
// Stricter, view-specific headers for server-rendered SEP-24 web views.
app.use("/sep24/interactive", interactiveSecurityMiddleware);

// Compression middleware
if (process.env.COMPRESSION_ENABLED !== "false") {
  app.use(compressionMiddleware);
}

app.use(
  express.json({
    limit: process.env.REQUEST_SIZE_LIMIT || "10mb",
    verify: (req: IncomingMessage, _res, buf) => {
      (req as IncomingMessage & { rawBody?: Buffer }).rawBody = buf;
    },
  }),
);
app.use(
  express.urlencoded({
    limit: process.env.REQUEST_SIZE_LIMIT || "10mb",
    extended: true,
  }),
);
// Before anything that walks the body recursively.
app.use(jsonDepthGuard());
app.use(sanitizationMiddleware);
// app.use(rateLimitMiddleware);
app.use(responseTime);
app.use(requestId);
app.use(correlationIdMiddleware);
app.use(readReplicaRoutingMiddleware);
app.use(i18nMiddleware);
// Block requests from blacklisted IPs as early as possible — before any
// business logic, session handling, or route matching.
app.use(ipBlacklistMiddleware);
app.use(dbConnectionLeakDetector);
// Shed non-critical reads with 503 when the PostgreSQL pool queue backs up (#2662).
app.use(createDbPoolGuard({ getPool: getPrimaryPool, poolName: "primary" }));
app.use(providerLogMaskingMiddleware);

app.use(shutdownHandler.middleware);

const sessionSecret =
  process.env.SESSION_SECRET || "default-secret-change-in-production";
const redisStore = createRedisStore();

app.use(
  session(<SessionOptions>{
    store: redisStore,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: getSessionCookieOptions(),
  }),
);
app.use(sessionAnomalyLogger);

// Samples primary pool active/idle/waiting counts into Prometheus and alerts on
// sustained starvation (#2293). The getter follows pool replacement on reconnect.
const poolStarvationMonitor = new PoolStarvationMonitor(() => pool);

app.get("/health", async (_req: Request, res: Response) => {
  // #2484: cached replica snapshot only, so this liveness hot path performs no
  // database round trip. Replication lag is reported in milliseconds along
  // with an explicit alert flag for a replica more than 10s behind primary.
  const replicationLag = await getReplicationLagReport();
  const body: HealthCheckResponse = {
    status: "ok",
    timestamp: new Date().toISOString(),
    gitHash: process.env.BUILD_HASH,
    database: {
      pool: poolStarvationMonitor.getState(),
      replicationLag,
    },
  };
  res.json(body);
});

// GET /health/deep: full dependency health check (database, Redis, Horizon,
// mobile money provider gateways) plus memory/uptime stats. See src/routes/health.ts.
app.use(deepHealthRoutes);

app.get(
  "/api/live-rates",
  publicApiRateLimiter,
  async (_req: Request, res: Response) => {
    try {
      const response = await axios.get(
        "https://open.er-api.com/v6/latest/USD",
        {
          timeout: 5000,
        },
      );
      if (response.data && response.data.result === "success") {
        res.json({
          success: true,
          rates: response.data.rates,
          provider: "live",
        });
        return;
      }
    } catch (error) {
      logger.warn(
        "[API] Live rates fetch failed, using fallback:",
        (error as Error).message,
      );
    }

    // Fallback to our hardcoded rates
    res.json({
      success: true,
      rates: {
        USD: 1,
        XAF: 600,
        NGN: 1550,
        KES: 130,
        GHS: 15,
        TZS: 2600,
        ZMW: 27,
        RWF: 1320,
      },
      provider: "fallback",
    });
  },
);

app.get("/ready", async (_req: Request, res: Response) => {
  const isShuttingDown = shutdownHandler.getIsShuttingDown();
  const checks: Record<string, string> = {
    database: "down",
    redis: "down",
    shutdown: isShuttingDown ? "in-progress" : "idle",
  };
  let allReady = true;

  if (isShuttingDown) {
    allReady = false;
  }

  try {
    await pool.query("SELECT 1");
    checks.database = "ok";
  } catch (err) {
    logger.error("Database check failed", err);
    allReady = false;
  }

  try {
    if (redisClient?.isOpen) {
      await redisClient.ping();
      checks.redis = "ok";
    } else {
      checks.redis = "closed";
      allReady = false;
    }
  } catch (err) {
    logger.error("Redis check failed", err);
    allReady = false;
  }

  const body: ReadinessCheckResponse = {
    status: allReady ? "ready" : "not ready",
    checks,
    timestamp: new Date().toISOString(),
  };
  res.status(allReady ? 200 : 503).json(body);
});

// Load Balancer Health Check
let lbHealthCache: { data: any; timestamp: number } | null = null;
const LB_HEALTH_CACHE_TTL = 5000;

app.get("/health/lb", async (req: Request, res: Response) => {
  const now = Date.now();
  if (lbHealthCache && now - lbHealthCache.timestamp < LB_HEALTH_CACHE_TTL) {
    res
      .status(lbHealthCache.data.status === "ok" ? 200 : 503)
      .json(lbHealthCache.data);
    return;
  }

  const checks: Record<string, string> = {
    database: "down",
    redis: "down",
    memory: "ok",
  };
  let healthy = true;

  if (shutdownHandler.getIsShuttingDown()) {
    healthy = false;
  }

  try {
    await pool.query("SELECT 1");
    checks.database = "ok";
  } catch (err) {
    healthy = false;
  }

  try {
    if (redisClient?.isOpen) {
      await redisClient.ping();
      checks.redis = "ok";
    } else {
      checks.redis = "closed";
      healthy = false;
    }
  } catch (err) {
    healthy = false;
  }

  const memUsage = process.memoryUsage();
  if (memUsage.heapUsed > 1024 * 1024 * 1024) {
    // 1GB limit
    checks.memory = "high";
    healthy = false;
  }

  const responseData = {
    status: healthy ? "ok" : "error",
    checks,
    timestamp: new Date().toISOString(),
  };

  lbHealthCache = { data: responseData, timestamp: now };
  res.status(healthy ? 200 : 503).json(responseData);
});

app.use("/.well-known/stellar.toml", publicApiRateLimiter, tomlRouter);
app.use(express.static(path.join(process.cwd(), "public")));
app.use(globalTimeout);
app.use(haltOnTimedout);

app.use(apiVersionMiddleware);
app.use(validateVersionMiddleware);
app.use("/oauth", createOAuthRouter());
app.use("/api/docs", docsRouter);
app.use("/api/auth", authRoutes);

app.use("/api/v1/transactions", transactionRoutesV1);
app.use("/api/v1/transactions", transactionDisputeRoutesV1);
app.use("/api/v1/transactions/bulk", bulkRoutesV1);
app.use("/api/v1/disputes", disputeRoutesV1);
app.use("/api/v1/stats", statsRoutesV1);
app.use("/api/v1/accounting", accountingRoutesV1);
app.use("/api/v1/vaults", vaultRoutesV1);
app.use("/api/v1/compliance/travel-rule", travelRuleRoutes);
app.use("/api/v1/compliance", complianceRoutes);
app.use("/api/admin", makerCheckerRoutes);

app.use(
  "/api/transactions",
  (req: VersionedRequest, res, next) => {
    req.apiVersion = "v1";
    res.setHeader("API-Version", "v1");
    res.setHeader("Deprecation", "true");
    res.setHeader(
      "Sunset",
      new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toUTCString(),
    );
    res.setHeader(
      "Url",
      `https://example.com${req.originalUrl.replace("/api/", "/api/v1/")}`,
    );
    next();
  },
  transactionRoutes,
);
app.use("/api/transactions", transactionDisputeRoutes);
app.use("/api/transactions/bulk", bulkRoutes);
app.use("/api/disputes", disputeRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/contacts", contactsRoutes);
app.use("/api/mtn", mtnCallbacksRouter);
app.use("/api/mpesa", mpesaCallbacksRouter);
app.use("/api/webhooks/wave", waveWebhookRouter);
app.use("/api/mpesa/c2b", createMpesaC2BRouter());
app.use("/api/orange-madagascar", orangeMadagascarCallbacksRouter);
app.use("/api/orange-guinea", orangeGuineaCallbacksRouter);
app.use("/api/orange/qr", createOrangeQrRouter());
app.use("/api/multisig", multisigCallbacksRouter);

// Apply custom configurable CORS allowlist for admin routes
app.use("/api/admin", createCorsMiddleware());
app.use("/api/admin/withdrawals", adminWithdrawalsRouter);
app.use("/api/reports", reportsRoutes);
app.use("/api/v1/reports", reportsRoutes);
// Gate any financial export handler mounted under this prefix.
app.use("/api/v1/export/financial", requireAuth, requireFinanceAccess);
app.use("/api/fees", feesRoutes);
app.use("/api/users", userRoutes);
app.use("/api/kyc", createKYCRoutes(pool));
app.use("/api/fee-strategies", feeStrategiesRouter);
app.use("/api/cross-chain", crossChainRouter);
app.use("/api/stellar", stellarRouter);
app.use("/api/reconciliation", reconciliationRoutes);
app.use("/api/exchange-rate-buffers", exchangeRateBufferRoutes);
app.use(
  "/api/rates",
  publicApiRateLimiter,
  slidingRateLimiter({
    windowMs: 60 * 1000,
    anonymousLimit: 60,
    authenticatedLimit: 600,
  }),
);
app.use("/api/admin/assets", adminAssetRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/statements", statementsRoutes);
app.use("/api/monitoring", adminControllerRouter);
app.get("/", interactiveSecurityMiddleware, (_req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const nonce =
    typeof res.locals?.cspNonce === "string" ? res.locals.cspNonce : undefined;
  res.send(renderSep24InteractivePage({ nonce }));
});
app.use("/", paymentLinkRoutes);

app.use("/api/merchant/webhooks", merchantRateLimiter, merchantWebhookRouter);
app.use("/api/gdpr", privacyRoutes);
app.use("/api/developer", developerDashboardRoutes);
app.use("/api/admin", requireAuth, adminRoutes);
app.use("/api/v1/admin", requireAuth, adminRoutes);
app.use("/api/admin/providers/status", requireAuth, providerStatusRouter);
app.use("/api/admin/kyc-upgrades", requireAuth, kycTierUpgradeRoutes);

if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") {
  // Use require so that we don't load mock dependencies in production
  const mockWaveRouter = require("./routes/mockWave").default;
  app.use("/mock/wave", mockWaveRouter);
}
app.use("/api/admin/auth", sepRateLimiter, createAdminSep10Router());
app.use("/sep10", sepRateLimiter, createSep10Router());
app.use("/sep8", sepRateLimiter, createSep8Router(pool));
app.use("/sep31", sepRateLimiter, sep31Router);
app.use("/sep24", sepRateLimiter, sep24Router);
app.use(["/sep38", "/api/sep38"], sepRateLimiter, sep38Router);
app.use("/api/v1/moov", requireAuth, createMoovRouter());
app.use("/sep12", sepRateLimiter, createSep12Router(pool));
app.use("/sep30", sepRateLimiter, sep30Routes);

// Prometheus Metrics Scraper Endpoint
app.use("/metrics", createMetricsRouter());

app.use(
  (
    err: Error & { type?: string },
    _req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    if (err.type === "entity.too.large") {
      throw createError(ERROR_CODES.LIMIT_EXCEEDED, "Payload Too Large", {
        error: "Payload Too Large",
        message: `Request exceeds the maximum size of ${process.env.REQUEST_SIZE_LIMIT || "10mb"}`,
      });
    }

    next(err);
  },
);

if (process.env.SENTRY_DSN) {
  app.use(Sentry.expressErrorHandler() as any);
}

app.use(timeoutErrorHandler);
app.use(errorHandler);

shutdownHandler.registerSignalHandlers();

export let wsManager: WebSocketManager | null = null;

async function initializeRuntime(): Promise<void> {
  if (process.env.NODE_ENV === "test") {
    return;
  }

  // Initialize background jobs and monitoring
  const { startJobs } = await import("./jobs/scheduler.js");
  startJobs();

  poolStarvationMonitor.start();

  // Local fiat rates from the on-chain oracle, when ORACLE_RATES_ENABLED is set
  // and configured. Not awaited: until the first refresh completes, and for any
  // currency the oracle cannot price, the static rates apply.
  const { getOracleRateProvider } =
    await import("./services/oracle/oracleRateProvider.js");
  const oracleRates = getOracleRateProvider();
  if (oracleRates) {
    const { currencyService } = await import("./services/currency.js");
    currencyService.setRateSource(oracleRates);
    void currencyService.initialize().catch((err: Error) => {
      console.error("[OracleRates] Initial rate refresh failed:", err.message);
    });
  }

  // Start JWT key rotation worker (issue #1971): rotates the signing key
  // on schedule and deprecates old secrets after the grace window.
  const { startKeyRotationWorker } = await import("./workers/keyRotation.js");
  startKeyRotationWorker();

  // Initialize Prometheus Horizon Scraper
  startStellarExporter();
  startStellarCollector();
  startSyntheticProbeWorker();

  // Verify Horizon reachability before starting runtime workers
  try {
    const stellarService = new StellarService();
    await stellarService.pingHorizon();
    console.log("Horizon server reachable");
  } catch (err) {
    console.error("Horizon unreachable during startup. Halting startup.", err);
    process.exit(1);
  }

  // Initialize System Heartbeat Metric
  startHeartbeatService();

  const { getQueueHealth, pauseQueueEndpoint, resumeQueueEndpoint } =
    await import("./queue/health.js");
  const { queueDepthHandler, queueDepthPrometheusHandler } =
    await import("./queue/queueDepthMetrics.js");

  app.get("/health/queue", getQueueHealth);
  app.get("/health/queue/depth", queueDepthHandler);
  app.get("/metrics/queue_depth", queueDepthPrometheusHandler);
  app.post("/admin/queues/pause", pauseQueueEndpoint);
  app.post("/admin/queues/resume", resumeQueueEndpoint);

  const useHTTP2 = process.env.USE_HTTP2 === "true";

  if (useHTTP2) {
    const sslOptions = {
      key: fs.readFileSync(path.join(__dirname, "../certs/key.pem")),
      cert: fs.readFileSync(path.join(__dirname, "../certs/cert.pem")),
      requestCert: true,
      rejectUnauthorized: false,
    };

    const http2Server = http2.createSecureServer(
      { ...sslOptions, allowHTTP1: true },
      app as any,
    );
    http2Server.listen(PORT, () => {
      console.log(`HTTP/2 server running on https://localhost:${PORT}`);
    });
    server = http2Server as unknown as Server;
    shutdownHandler.setServer(server);
  } else {
    server = app.listen(PORT, () => {
      console.log(`HTTP/1.1 server running on http://localhost:${PORT}`);
    });
    shutdownHandler.setServer(server);

    wsManager = new WebSocketManager(server);
    console.log("WebSocket server attached");

    // Start Apollo Server with APQ enabled (must run after HTTP server is created)
    await startApolloServer(app, server);
    console.log("Apollo GraphQL server started at /graphql with Redis APQ");
  }

  try {
    await connectRedis();
    console.log("Redis initialized");

    await layeredCache.init();
    console.log("Layered cache (L1/L2) initialized");

    // SSE Last-Event-ID catch-up replay backed by Redis Streams (#2671)
    const { configureTransactionEventStore, RedisStreamEventStore } =
      await import("./services/transactionEventStream.js");
    await configureTransactionEventStore(
      new RedisStreamEventStore(redisClient as never),
    );
    console.log("SSE replay stream initialized");

    const { providerSettingsService } =
      await import("./services/providerSettingsService.js");
    await providerSettingsService.getAllSettings();
    console.log("Provider settings cache initialized");

    const {
      startProviderBalanceAlertWorker,
      scheduleProviderBalanceAlertJob,
      startAccountingTokenRefreshWorker,
      startWebhookRetryWorker,
      startWebhookRetryBacklogWatcher,
      startRefundWorker,
      startReceivingAnchorWebhookWorker,
      startBankDepositSettlementWorker,
      startRedisBackpressureMonitor,
      startTransactionOutboxRelay,
      startScheduledJobs,
    } = await import("./queue/index.js");
    startRedisBackpressureMonitor();
    startTransactionOutboxRelay();
    startProviderBalanceAlertWorker();
    startAccountingTokenRefreshWorker();
    startWebhookRetryWorker();
    startWebhookRetryBacklogWatcher();
    startRefundWorker();
    startReceivingAnchorWebhookWorker();
    startBankDepositSettlementWorker();
    await scheduleProviderBalanceAlertJob();
    console.log("Provider balance alert queue initialized");
    await startScheduledJobs();
    console.log("Float reconciliation job initialized");

    // STK push query polling fallback (#1969): poll `stkpushquery` when the
    // callback does not arrive within 30s. Safe to start unconditionally —
    // it only schedules work when `onStkPushInitiated` is called.
    const { mpesaStkQueryWorker } =
      await import("./workers/mpesaStkQueryWorker.js");
    mpesaStkQueryWorker.start();
    console.log("M-Pesa STK query worker started");
  } catch (err) {
    logger.error("Redis failed", err);
    console.warn("Distributed locks not available");
  }

  const { createQueueDashboard } = await import("./queue/dashboard.js");
  app.use("/admin/queues", createQueueDashboard());
}

if (process.env.NODE_ENV !== "test") {
  void initializeRuntime();
  initializeEscrowEventProcessing();
}

export default app;
