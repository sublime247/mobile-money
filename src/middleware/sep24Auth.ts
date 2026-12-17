import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "./errorHandler";

/**
 * Authenticates SEP-24 deposit/withdraw calls with the SEP-10 bearer token
 * documented in docs/openapi.yaml, exposing the account as `req.user.id`.
 *
 * Must run before `sep24RateLimiter`, which is keyed by `req.user.id` and
 * answers 401 when it is missing.
 */
export function requireSep24Auth(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const request = req as Request & { user?: { id?: string } };
  // Already authenticated by an upstream middleware.
  if (request.user?.id) return next();

  const unauthorized = (message: string) =>
    next(createError(ERROR_CODES.UNAUTHORIZED, message, { error: message }));

  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return unauthorized("Missing SEP-10 bearer token");

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return next(
      createError(
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "SEP-10 authentication is not configured",
      ),
    );
  }

  try {
    const claims = jwt.verify(token, secret, { algorithms: ["HS256"] });
    // SEP-10 tokens always carry the authenticated account as `sub`.
    if (typeof claims !== "string" && claims.sub) {
      request.user = { ...request.user, id: claims.sub };
      return next();
    }
  } catch {
    // Fall through: expired, malformed or wrongly signed token.
  }
  return unauthorized("Invalid or expired SEP-10 token");
}
