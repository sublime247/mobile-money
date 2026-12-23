import * as Sentry from "@sentry/node";
import { Request, Response, NextFunction } from "express";
import { scrubInlineString } from "../services/structuredLogger";
import type { RequestWithCorrelationId } from "./correlationId";

/** A bare 32+ char hex string, as a raw API key, HMAC secret or private key would appear inline. Scoped to Sentry only — not applied to general application logs. */
const INLINE_HEX_SECRET_PATTERN = /\b[0-9a-fA-F]{32,}\b/g;

/**
 * Masks Stellar secret seeds and bearer tokens (via the shared
 * `scrubInlineString` helper) plus bare hex secrets, in free text that may
 * reach Sentry outside any structured field — exception messages, stack
 * frame context lines, and breadcrumb messages.
 */
const scrubInlineSecretsForSentry = (text: string): string =>
  scrubInlineString(text, false).replace(
    INLINE_HEX_SECRET_PATTERN,
    "[REDACTED]",
  );

/**
 * PII Scrubbing logic
 * Filters out sensitive fields from the data object before it's sent to Sentry.
 */
const scrubSensitiveData = (data: any): any => {
  if (!data || typeof data !== "object") return data;

  if (Array.isArray(data)) {
    return data.map((item) => scrubSensitiveData(item));
  }

  const sensitiveKeys = [
    "password",
    "secret",
    "token",
    "apiKey",
    "phoneNumber",
    "email",
    "stellarSeed",
    "mnemonic",
    "authorization",
    "x-api-key",
  ];

  const scrubbed: Record<string, any> = { ...data };

  for (const key of Object.keys(scrubbed)) {
    const isSensitive = sensitiveKeys.some((sk) =>
      key.toLowerCase().includes(sk.toLowerCase()),
    );

    if (isSensitive) {
      scrubbed[key] = "[REDACTED]";
    } else if (typeof scrubbed[key] === "object") {
      scrubbed[key] = scrubSensitiveData(scrubbed[key]);
    }
  }

  return scrubbed;
};

/**
 * Middleware to enrich Sentry reports with custom breadcrumbs
 */
export const sentryBreadcrumbMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const scope = Sentry.getCurrentScope();
  const correlationId = (req as RequestWithCorrelationId).correlationId;

  scope.setContext("request_info", {
    method: req.method,
    url: req.url,
    route: req.path,
    params: scrubSensitiveData(req.params),
    query: scrubSensitiveData(req.query),
    ...(correlationId ? { correlationId } : {}),
  });

  // Preserved for debugging (#2683): correlation ID ties a Sentry event
  // back to the request's structured logs and traces.
  if (correlationId) {
    scope.setTag("correlation_id", correlationId);
  }

  Sentry.addBreadcrumb({
    category: "auth",
    message: `Authenticated request to ${req.path}`,
    level: "info",
    data: {
      userId: (req as any).user?.id || "anonymous",
    },
  });

  next();
};

/**
 * Request headers that must never reach Sentry, matched case-insensitively.
 * Authorization and Cookie can carry bearer tokens / session secrets, so
 * they are redacted outright rather than passed through the generic
 * scrubSensitiveData key-matching above.
 */
const SENSITIVE_HEADERS = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
];

const scrubHeaders = (
  headers: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (!headers) return headers;

  const scrubbed: Record<string, unknown> = { ...headers };
  for (const key of Object.keys(scrubbed)) {
    if (SENSITIVE_HEADERS.includes(key.toLowerCase())) {
      scrubbed[key] = "[REDACTED]";
    }
  }
  return scrubbed;
};

/**
 * Global Sentry configuration with PII scrubbing in beforeSend.
 * Scrubs the request body (via scrubSensitiveData) and sensitive request
 * headers (Authorization, Cookie, Set-Cookie, X-Api-Key) before any event
 * is transmitted.
 */
export const initSentry = (dsn: string, release?: string) => {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || "development",
    release: release || process.env.SENTRY_RELEASE,
    beforeSend(event) {
      if (event.request?.data) {
        event.request.data = scrubSensitiveData(event.request.data);
      }
      if (event.request?.headers) {
        event.request.headers = scrubHeaders(
          event.request.headers as Record<string, unknown>,
        ) as typeof event.request.headers;
      }
      // Stellar secret seeds and hex secrets can appear inline in a thrown
      // error's message rather than in a structured field — e.g. an SDK
      // error that echoes back the value it rejected (#2683). Stack frames
      // (filename/function/line) are left untouched for debugging.
      if (event.message) {
        event.message = scrubInlineSecretsForSentry(event.message);
      }
      if (event.exception?.values) {
        event.exception.values = event.exception.values.map((value) => ({
          ...value,
          value: value.value
            ? scrubInlineSecretsForSentry(value.value)
            : value.value,
        }));
      }
      return event;
    },
    tracesSampleRate: 1.0,
  });

  registerProcessErrorCapture();
};

/**
 * Captures process-level failures that never reach Express's error
 * middleware: unhandled promise rejections and uncaught exceptions.
 * Safe to call multiple times; listeners are only attached once.
 */
let processHandlersRegistered = false;
export const registerProcessErrorCapture = () => {
  if (processHandlersRegistered) return;
  processHandlersRegistered = true;

  process.on("unhandledRejection", (reason) => {
    Sentry.captureException(
      reason instanceof Error ? reason : new Error(String(reason)),
      { tags: { source: "unhandledRejection" } },
    );
  });

  process.on("uncaughtException", (error) => {
    Sentry.captureException(error, {
      tags: { source: "uncaughtException" },
    });
  });
};
