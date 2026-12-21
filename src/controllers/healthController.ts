import { Request, Response } from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import logger from "../utils/logger";
import { hasCurrentMonthPartition } from "../jobs/partitionManager";

export class HealthController {
  static async getHorizonHealth(req: Request, res: Response) {
    const horizonUrl =
      process.env.STELLAR_HORIZON_URL || "https://horizon-testnet.stellar.org";
    const startTime = Date.now();
    try {
      const server = new StellarSdk.Horizon.Server(horizonUrl, {
        allowHttp: horizonUrl.startsWith("http://"),
      });
      const root = await server.root();
      const latency = Date.now() - startTime;

      return res.json({
        status: "up",
        url: horizonUrl,
        latencyMs: latency,
        horizonVersion: root.horizon_version,
        coreVersion: root.core_version,
        latestLedger: root.ingest_latest_ledger,
        timestamp: new Date().toISOString(),
      });
    } catch (error: any) {
      const latency = Date.now() - startTime;
      logger.error("Horizon health check failed:", error);
      return res.status(503).json({
        status: "down",
        url: horizonUrl,
        latencyMs: latency,
        error: error.message || "Connection failed",
        timestamp: new Date().toISOString(),
      });
    }
  }

  static async getAuditPartitionHealth(req: Request, res: Response) {
    try {
      const hasCurrentPartition = await hasCurrentMonthPartition();
      const now = new Date();
      const currentMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

      if (!hasCurrentPartition) {
        logger.warn(
          { currentMonth },
          "[HealthController] Current month audit_logs partition is missing",
        );
        return res.status(503).json({
          status: "degraded",
          issue: "current_month_partition_missing",
          currentMonth,
          message: `Audit logs partition for ${currentMonth} is missing. Run partition manager job to create it.`,
          timestamp: new Date().toISOString(),
        });
      }

      return res.json({
        status: "healthy",
        currentMonth,
        message: "Current month audit_logs partition exists",
        timestamp: new Date().toISOString(),
      });
    } catch (error: any) {
      logger.error("Audit partition health check failed:", error);
      return res.status(503).json({
        status: "error",
        error: error.message || "Health check failed",
        timestamp: new Date().toISOString(),
      });
    }
  }
}
