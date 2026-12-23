import { randomUUID } from "crypto";
import { Request, Response, NextFunction } from "express";
import { requestContext } from "../utils/logger";

/**
 * Accept only header values that are safe to echo back verbatim and to log:
 * ASCII letters, digits, `-`, and `_`, capped at a sane length. Anything
 * else (empty, too long, control characters, header-injection attempts,
 * etc.) is treated the same as a missing header - a fresh UUID v4 is
 * generated instead of trusting the caller-supplied value (#2684).
 */
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function sanitizeIncomingRequestId(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  return SAFE_REQUEST_ID_PATTERN.test(raw) ? raw : undefined;
}

/**
 * Generates (or validates/echoes) a per-hop `X-Request-ID`, then runs the
 * rest of the request inside `requestContext` (AsyncLocalStorage) so every
 * Winston log line written during this request - including from a callback
 * fired after an `await`, inside a `setTimeout`, or from a Promise
 * continuation - is automatically stamped with `request_id` via
 * `enrichInfo()` in `utils/logger.ts`, with no need to thread it through
 * every log call or service function manually.
 *
 * Distinct from `X-Correlation-ID` (`correlationId.ts`), which identifies a
 * whole logical request as it crosses service/provider boundaries;
 * `X-Request-ID` identifies this single hop. Any existing ALS store fields
 * (e.g. `trace_id`/`correlation_id` set by a middleware that happens to run
 * first) are preserved, not overwritten, since this starts a nested
 * `AsyncLocalStorage` run.
 */
export const requestId = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const request = req as Request & { id: string };
  request.id = sanitizeIncomingRequestId(req.headers["x-request-id"]) || randomUUID();
  res.setHeader("X-Request-ID", request.id);

  const existingStore = requestContext.getStore();
  requestContext.run(
    {
      ...existingStore,
      trace_id: existingStore?.trace_id ?? request.id,
      request_id: request.id,
    },
    () => next(),
  );
};
