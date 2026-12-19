import crypto from "crypto";
import type { IncomingMessage, ServerResponse } from "http";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import helmet, { type HelmetOptions } from "helmet";
import { SEP24_INTERACTIVE_CSP_HASHES } from "../services/sep24InteractivePage";

export interface PermissionsPolicyOverrides {
  camera?: string | string[];
  microphone?: string | string[];
  geolocation?: string | string[];
}

export interface InteractiveSecurityHeadersOptions {
  /**
   * Explicit HTTPS wallet origins allowed to frame SEP-24 interactive views.
   * Falls back to comma-separated `SEP24_FRAME_ANCESTORS` env var when omitted.
   */
  walletOrigins?: string[];
  /**
   * Optional Permissions-Policy overrides for interactive flows that
   * explicitly require hardware sensors (e.g. camera for KYC capture).
   */
  permissionsPolicy?: PermissionsPolicyOverrides;
  /**
   * Base Helmet options to extend (defaults to strict API security defaults).
   */
  baseHelmetOptions?: HelmetOptions;
}

const VALID_HTTPS_ORIGIN = /^https:\/\/[^\s'";,]+$/;

/**
 * Generates a cryptographically strong 128-bit base64 nonce for per-request
 * Content-Security-Policy enforcement.
 */
export function generateCspNonce(): string {
  return crypto.randomBytes(16).toString("base64");
}

/**
 * Parses and validates configured wallet origins allowed to embed SEP-24
 * interactive views via CSP `frame-ancestors`.
 *
 * Only exact `https://` origins without whitespace, quotes, commas, or
 * semicolons are accepted; `'self'` is always included first.
 */
export function getConfiguredWalletOrigins(
  explicitOrigins?: string[],
): string[] {
  const rawList =
    explicitOrigins ??
    (process.env.SEP24_FRAME_ANCESTORS ?? "")
      .split(",")
      .map((origin) => origin.trim());

  const validated = rawList
    .map((origin) => origin.trim())
    .filter((origin) => VALID_HTTPS_ORIGIN.test(origin));

  return ["'self'", ...Array.from(new Set(validated))];
}

function formatPermissionsAllowlist(value?: string | string[]): string {
  if (!value) {
    return "()";
  }

  const rawItems = Array.isArray(value) ? value : value.split(",");
  const formatted = rawItems
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item === "self" || item === "'self'") {
        return "self";
      }
      if (VALID_HTTPS_ORIGIN.test(item)) {
        return `"${item}"`;
      }
      return null;
    })
    .filter((item): item is string => item !== null);

  return formatted.length > 0 ? `(${formatted.join(" ")})` : "()";
}

/**
 * Builds a restrictive `Permissions-Policy` header string disabling `camera`,
 * `microphone`, `geolocation`, and other sensitive browser APIs unless
 * explicitly permitted via `overrides`.
 */
export function buildPermissionsPolicyHeader(
  overrides: PermissionsPolicyOverrides = {},
): string {
  const camera = formatPermissionsAllowlist(overrides.camera);
  const microphone = formatPermissionsAllowlist(overrides.microphone);
  const geolocation = formatPermissionsAllowlist(overrides.geolocation);

  return [
    `camera=${camera}`,
    `microphone=${microphone}`,
    `geolocation=${geolocation}`,
    "payment=()",
    "usb=()",
    "bluetooth=()",
    "accelerometer=()",
    "gyroscope=()",
    "magnetometer=()",
    "ambient-light-sensor=()",
    "display-capture=()",
    "picture-in-picture=()",
    "fullscreen=(self)",
  ].join(", ");
}

/**
 * Creates middleware that sets the `Permissions-Policy` header, disabling
 * camera, microphone, and geolocation unless explicitly required.
 */
export function createPermissionsPolicyMiddleware(
  overrides: PermissionsPolicyOverrides = {},
): RequestHandler {
  const headerValue = buildPermissionsPolicyHeader(overrides);
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader("Permissions-Policy", headerValue);
    next();
  };
}

/**
 * Default restrictive Permissions-Policy middleware denying camera, microphone,
 * and geolocation on all routes.
 */
export const permissionsPolicyMiddleware: RequestHandler =
  createPermissionsPolicyMiddleware();

/**
 * Middleware that generates a fresh per-request CSP nonce and attaches it to
 * `res.locals.cspNonce` for downstream template injection.
 */
export function cspNonceMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!res.locals) {
    (res as Response & { locals: Record<string, unknown> }).locals = {};
  }
  res.locals.cspNonce = generateCspNonce();
  next();
}

function resolveRequestNonce(
  _req: IncomingMessage,
  res: ServerResponse,
): string {
  const expressRes = res as Response;
  if (!expressRes.locals) {
    (expressRes as Response & { locals: Record<string, unknown> }).locals = {};
  }
  if (
    typeof expressRes.locals.cspNonce !== "string" ||
    expressRes.locals.cspNonce.length === 0
  ) {
    expressRes.locals.cspNonce = generateCspNonce();
  }
  return `'nonce-${expressRes.locals.cspNonce}'`;
}

/**
 * Strict default Helmet options for API routes (no inline scripts, no framing).
 */
export function buildApiHelmetOptions(): HelmetOptions {
  const reportUri = process.env.CSP_REPORT_URI;

  return {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'none'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'none'"],
        styleSrcAttr: ["'none'"],
        imgSrc: ["'none'"],
        fontSrc: ["'none'"],
        connectSrc: ["'self'"],
        frameSrc: ["'none'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        ...(reportUri
          ? {
              reportUri: [reportUri],
              reportTo: ["csp-endpoint"],
            }
          : {}),
      },
    },
    strictTransportSecurity: {
      maxAge: 63_072_000,
      includeSubDomains: true,
      preload: true,
    },
    xContentTypeOptions: true,
    xFrameOptions: { action: "deny" },
    xXssProtection: false,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    crossOriginEmbedderPolicy: { policy: "require-corp" },
    originAgentCluster: true,
    hidePoweredBy: true,
    dnsPrefetchControl: { allow: false },
  };
}

/**
 * Builds Helmet options for SEP-24 interactive HTML views.
 *
 * Enforces per-request CSP nonces on inline `<script>` and `<style>` blocks,
 * prohibits `'unsafe-inline'` and `'unsafe-eval'`, and restricts
 * `frame-ancestors` strictly to `'self'` plus configured HTTPS wallet origins.
 */
export function buildInteractiveHelmetOptions(
  options: InteractiveSecurityHeadersOptions = {},
): HelmetOptions {
  const base = options.baseHelmetOptions ?? buildApiHelmetOptions();
  const frameAncestors = getConfiguredWalletOrigins(options.walletOrigins);

  return {
    ...base,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: [
          "'self'",
          resolveRequestNonce,
          ...SEP24_INTERACTIVE_CSP_HASHES.script,
        ],
        scriptSrcAttr: ["'none'"],
        styleSrc: [
          "'self'",
          resolveRequestNonce,
          ...SEP24_INTERACTIVE_CSP_HASHES.style,
        ],
        styleSrcAttr: ["'none'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        frameSrc: ["'none'"],
        frameAncestors,
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    // Legacy fallback for browsers without CSP frame-ancestors support.
    xFrameOptions: { action: "sameorigin" },
    xContentTypeOptions: true,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    // Wallets open SEP-24 views as popups and rely on window.opener /
    // postMessage, which COOP: same-origin would sever.
    crossOriginOpenerPolicy: { policy: "unsafe-none" },
  };
}

/**
 * Creates an Express middleware chain for strict API security headers
 * (Helmet + restrictive Permissions-Policy).
 */
export function createApiSecurityHeadersMiddleware(
  permissionsPolicy?: PermissionsPolicyOverrides,
): RequestHandler {
  const helmetMiddleware = helmet(buildApiHelmetOptions());
  const permissionsMiddleware =
    createPermissionsPolicyMiddleware(permissionsPolicy);

  return (req: Request, res: Response, next: NextFunction): void => {
    helmetMiddleware(req, res, (helmetErr?: unknown) => {
      if (helmetErr) {
        return next(helmetErr);
      }
      return permissionsMiddleware(req, res, next);
    });
  };
}

/**
 * Creates a single Express middleware for SEP-24 interactive pages that:
 *  1. Generates a unique per-request CSP nonce (`res.locals.cspNonce`).
 *  2. Applies hardened Helmet headers with nonce-backed CSP and wallet
 *     `frame-ancestors` restrictions.
 *  3. Applies restrictive `Permissions-Policy` headers (camera, microphone,
 *     and geolocation disabled unless explicitly required).
 */
export function createInteractiveSecurityHeadersMiddleware(
  options: InteractiveSecurityHeadersOptions = {},
): RequestHandler {
  const helmetMiddleware = helmet(buildInteractiveHelmetOptions(options));
  const permissionsMiddleware = createPermissionsPolicyMiddleware(
    options.permissionsPolicy,
  );

  return (req: Request, res: Response, next: NextFunction): void => {
    cspNonceMiddleware(req, res, () => {
      helmetMiddleware(req, res, (helmetErr?: unknown) => {
        if (helmetErr) {
          return next(helmetErr);
        }
        return permissionsMiddleware(req, res, next);
      });
    });
  };
}

export const apiSecurityHeadersMiddleware: RequestHandler =
  createApiSecurityHeadersMiddleware();

export const interactiveSecurityHeadersMiddleware: RequestHandler =
  createInteractiveSecurityHeadersMiddleware();
