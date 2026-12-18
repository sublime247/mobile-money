/**
 * AsyncLocalStorage-backed request context shared by HTTP middleware, the
 * structured logger, provider adapters, and queue workers.
 *
 * Keeping the store in its own module avoids a cycle between the logger and
 * the middleware that stamps the logger. The logger re-exports the same
 * instance so existing `import { requestContext } from "./utils/logger"`
 * call sites keep working.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";
export const CORRELATION_ID_HEADER = "x-correlation-id";

export interface RequestContext {
  /** ID of the current HTTP hop (X-Request-ID). */
  requestId?: string;
  /** Distributed trace ID (X-Trace-ID, falls back to the request ID). */
  trace_id: string;
  /** Logical request ID propagated across services (X-Correlation-ID). */
  correlation_id?: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * Incoming IDs are echoed to clients and written into logs, so restrict them
 * to characters that cannot break a response header or a JSON line. Anything
 * else is replaced with a fresh UUID v4.
 */
const SAFE_TRACE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isSafeTraceId(value: unknown): value is string {
  return typeof value === "string" && SAFE_TRACE_ID.test(value);
}

/** Accept a safe incoming ID, otherwise generate a UUID v4. */
export function resolveTraceId(value: unknown): string {
  const candidate = Array.isArray(value) ? value[0] : value;
  return isSafeTraceId(candidate) ? candidate : randomUUID();
}

/** Run `fn` with the given context, preserving any fields already set. */
export function runWithRequestContext<T>(
  context: Partial<RequestContext> & Pick<RequestContext, "trace_id">,
  fn: () => T,
): T {
  return requestContext.run(
    { ...requestContext.getStore(), ...context },
    fn,
  );
}

export function getCurrentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

export function getCurrentTraceId(): string | undefined {
  return requestContext.getStore()?.trace_id;
}

export function getCurrentCorrelationId(): string | undefined {
  return requestContext.getStore()?.correlation_id;
}
