import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { redisClient } from "../config/redis";
import { createError } from "./errorHandler";
import { ERROR_CODES } from "../constants/errorCodes";
import logger from "../utils/logger";
import { withTimeout } from "../utils/withTimeout";
import { checkSlidingWindow } from "../utils/slidingWindow";
import { rateLimiterFailOpenTotal } from "../utils/metrics";

/** Budget for the Redis call before the limiter fails open. */
const REDIS_TIMEOUT_MS = Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 1000;

export interface SlidingRateLimiterOptions {
  windowMs: number;
  anonymousLimit: number;
  authenticatedLimit: number;
}

/**
 * Redis-backed sliding window rate limiter.
 *
 * Counts requests atomically via a single Lua script (see
 * `src/utils/slidingWindow.ts`) so concurrent bursts can't under-count
 * past a plain MULTI/EXEC's read-then-write gap. Sets the standard
 * `X-RateLimit-*` headers, plus `Retry-After` when a request is blocked.
 * Fails open (allows the request) and emits a warning metric if Redis is
 * unreachable, so a Redis outage degrades to "unlimited" rather than
 * rejecting all traffic.
 */
export function slidingRateLimiter(options: SlidingRateLimiterOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Determine if caller is authenticated
      const isAuth = !!(
        (req as any).user ||
        (req as any).jwtUser ||
        req.headers.authorization ||
        req.headers["x-api-key"]
      );
      const limit = isAuth ? options.authenticatedLimit : options.anonymousLimit;

      // Use IP address or user ID as identifier
      const clientId =
        (req as any).user?.id ||
        (req as any).jwtUser?.userId ||
        req.headers["x-api-key"] ||
        req.ip ||
        req.connection.remoteAddress ||
        "unknown";

      // Normalize path to avoid query params, e.g. /sep38/prices
      const path = req.baseUrl ? req.baseUrl + req.path : req.path;
      const key = `ratelimit:sliding:${path}:${clientId}`;
      const member = crypto.randomUUID();
      const now = Date.now();

      const result = await withTimeout(
        checkSlidingWindow(redisClient as any, key, options.windowMs, limit, member, now),
        REDIS_TIMEOUT_MS,
      );

      if (!result) {
        throw new Error("Redis sliding window check timed out");
      }

      res.setHeader("X-RateLimit-Limit", limit);
      res.setHeader("X-RateLimit-Remaining", result.remaining);
      res.setHeader("X-RateLimit-Reset", result.resetSeconds);

      if (!result.allowed) {
        res.setHeader("Retry-After", Math.ceil(result.retryAfterMs / 1000));
        return next(
          createError(ERROR_CODES.LIMIT_EXCEEDED, "Too many requests, please try again later.", {
            error: "Too many requests",
          }),
        );
      }

      next();
    } catch (error) {
      // If Redis fails or times out, log it, record a fail-open metric, and
      // allow the request through rather than rejecting all traffic.
      logger.error(error, "Sliding rate limiter error:");
      rateLimiterFailOpenTotal.inc({ limiter: "sliding" });
      next();
    }
  };
}
