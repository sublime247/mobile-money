import { NextFunction, Request, Response } from "express";
import {
  CORRELATION_ID_HEADER,
  getCurrentCorrelationId,
  requestContext,
  resolveTraceId,
  runWithRequestContext,
} from "../utils/requestContext";

export interface RequestWithCorrelationId extends Request {
  correlationId: string;
}

/**
 * Reads X-Correlation-ID from the incoming request, or generates a UUIDv4
 * when absent, then:
 * - echoes it back on the response so callers can log/trace by it too,
 * - attaches it to `req.correlationId` for direct use in route handlers,
 * - runs the rest of the request inside `requestContext` (AsyncLocalStorage),
 *   so every Winston log line written during this request is automatically
 *   stamped with `correlation_id` and `trace_id` via `enrichInfo()` in
 *   `utils/logger.ts` - no need to thread it through every log call manually.
 *
 * A correlation ID identifies one logical request as it crosses service and
 * provider boundaries. It is distinct from `X-Request-ID` (`requestId.ts`),
 * which identifies a single hop; that value is preserved in the context.
 */
export function correlationIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const correlationId = resolveTraceId(req.headers[CORRELATION_ID_HEADER]);

  (req as RequestWithCorrelationId).correlationId = correlationId;
  res.setHeader("X-Correlation-ID", correlationId);

  const existingStore = requestContext.getStore();
  runWithRequestContext(
    {
      trace_id: existingStore?.trace_id ?? correlationId,
      correlation_id: correlationId,
    },
    () => next(),
  );
}

/**
 * Reads the correlation ID for the current request, for use in code paths
 * that don't have direct access to `req` (e.g. a service or provider client
 * called several layers deep). Returns `undefined` outside of a request
 * handled by `correlationIdMiddleware`.
 */
export { CORRELATION_ID_HEADER, getCurrentCorrelationId };
