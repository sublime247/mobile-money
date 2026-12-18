import logger from "../utils/logger";
import { Request, Response } from "express";
import { StatsService } from "../services/statsService";
import { Cache } from "../services/cache";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "../middleware/errorHandler";
import { isQueryCanceledError } from "../config/databaseErrors";

const statsService = new StatsService();

export class StatsController {
  /**
   * GET /api/stats
   * Get system-wide statistics and metrics
   */
  @Cache()
  static async getStats(req: Request, res: Response) {
    try {
      const { startDate, endDate } = req.query;

      const start = startDate ? new Date(startDate as string) : undefined;
      const end = endDate ? new Date(endDate as string) : undefined;

      // Validate dates
      if (startDate && isNaN(start!.getTime())) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "Invalid startDate format",
          {
            error: "Invalid startDate format",
          },
        );
      }
      if (endDate && isNaN(end!.getTime())) {
        throw createError(ERROR_CODES.INVALID_INPUT, "Invalid endDate format", {
          error: "Invalid endDate format",
        });
      }

      // Two scans instead of four: one for the overview (totals and active
      // users share the same filter), one for the provider/daily breakdown.
      const [overview, breakdown] = await Promise.all([
        statsService.getOverview(start, end),
        statsService.getVolumeBreakdown("day", start, end),
      ]);

      const response = {
        totalTransactions: overview.totalTransactions,
        successRate: parseFloat(overview.successRate.toFixed(2)),
        totalVolume: overview.totalVolume,
        averageAmount: parseFloat(overview.averageAmount.toFixed(2)),
        activeUsers: overview.activeUsers,
        byProvider: breakdown.byProvider,
        trends: breakdown.trends,
        timestamp: new Date().toISOString(),
        cached: false,
      };
      return res.json(response);
    } catch (error) {
      logger.error("Error fetching stats:", error);

      // Map PostgreSQL timeout error (57014) to HTTP 504 with retry-after guidance
      if (isQueryCanceledError(error)) {
        res.setHeader("Retry-After", "30");
        throw createError(
          ERROR_CODES.QUERY_TIMEOUT,
          "Query timeout - please retry with a smaller date range",
          {
            error: "Query timeout",
            retryAfter: 30,
          },
        );
      }

      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to calculate statistics",
        {
          error: "Internal server error",
        },
      );
    }
  }
}
