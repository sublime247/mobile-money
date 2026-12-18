/// <reference types="@cloudflare/workers-types" />

export interface Env {
  PRIMARY_ORIGIN: string;
  BACKUP_ORIGIN: string;
  HEALTH_CHECK_PATH?: string;

  ALLOWED_ORIGINS?: string;

  // Origin protection shared secret (bound via wrangler secret put)
  ORIGIN_SHARED_SECRET?: string;

  // Edge request validation limits
  MAX_REQUEST_BODY_BYTES?: string;
  MAX_URL_LENGTH?: string;

  // Geo-routing
  GEO_ROUTING_ENABLED?: string;
  REGION_NA_ORIGIN?: string;
  REGION_EU_ORIGIN?: string;
  REGION_APAC_ORIGIN?: string;
  REGION_AF_ORIGIN?: string;
  REGION_SA_ORIGIN?: string;
}

export const ORIGIN_SIGNATURE_HEADER = "X-Origin-Signature";
export const ORIGIN_TIMESTAMP_HEADER = "X-Origin-Timestamp";

export const DEFAULT_MAX_REQUEST_BODY_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_MAX_URL_LENGTH = 4096;
export const MAX_HEADER_VALUE_LENGTH = 16_384;
export const MAX_HEADER_COUNT = 100;

const ALLOWED_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

// Country → region mapping (compiled constant for performance).
// Covers the top 80+ countries by traffic; unknown countries fall back
// to continent-level mapping.
const COUNTRY_TO_REGION: Record<string, string> = {
  // North America (NA)
  US: "NA",
  CA: "NA",
  MX: "NA",
  // Europe (EU)
  GB: "EU",
  DE: "EU",
  FR: "EU",
  IT: "EU",
  ES: "EU",
  NL: "EU",
  BE: "EU",
  CH: "EU",
  SE: "EU",
  NO: "EU",
  DK: "EU",
  FI: "EU",
  AT: "EU",
  IE: "EU",
  PL: "EU",
  CZ: "EU",
  PT: "EU",
  GR: "EU",
  HU: "EU",
  RO: "EU",
  BG: "EU",
  SK: "EU",
  HR: "EU",
  SI: "EU",
  LT: "EU",
  LV: "EU",
  EE: "EU",
  IS: "EU",
  LU: "EU",
  MT: "EU",
  UA: "EU",
  RU: "EU",
  TR: "EU",
  // Asia-Pacific (APAC)
  IN: "APAC",
  JP: "APAC",
  AU: "APAC",
  SG: "APAC",
  KR: "APAC",
  CN: "APAC",
  HK: "APAC",
  TW: "APAC",
  NZ: "APAC",
  MY: "APAC",
  TH: "APAC",
  VN: "APAC",
  PH: "APAC",
  ID: "APAC",
  PK: "APAC",
  BD: "APAC",
  LK: "APAC",
  MM: "APAC",
  KH: "APAC",
  LA: "APAC",
  // Africa (AF)
  NG: "AF",
  ZA: "AF",
  KE: "AF",
  GH: "AF",
  EG: "AF",
  MA: "AF",
  TN: "AF",
  DZ: "AF",
  SN: "AF",
  CI: "AF",
  CM: "AF",
  UG: "AF",
  ET: "AF",
  TZ: "AF",
  ZM: "AF",
  ZW: "AF",
  MZ: "AF",
  AO: "AF",
  SD: "AF",
  LY: "AF",
  // South America (SA)
  BR: "SA",
  AR: "SA",
  CL: "SA",
  CO: "SA",
  PE: "SA",
  VE: "SA",
  EC: "SA",
  BO: "SA",
  UY: "SA",
  PY: "SA",
  GY: "SA",
  SR: "SA",
};

// Continent code → region code fallback.
const CONTINENT_TO_REGION: Record<string, string> = {
  NA: "NA",
  EU: "EU",
  AS: "APAC",
  OC: "APAC",
  AF: "AF",
  SA: "SA",
  AN: "NA", // Antarctica → nearest PoP is typically North/South America
};

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseAllowedOrigins(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((o) => o.trim())
      .filter((o) => o.length > 0 && !o.includes("*")),
  );
}

function buildCorsHeaders(
  origin: string,
  allowedOrigins: ReadonlySet<string>,
): Record<string, string> | null {
  if (!origin || !allowedOrigins.has(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Requested-With, X-Request-ID",
    "Access-Control-Expose-Headers": "X-Request-ID",
    "Access-Control-Max-Age": "600",
  };
}

function addCorsHeaders(
  response: Response,
  corsHeaders: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonErrorResponse(
  status: number,
  error: string,
  message: string,
): Response {
  return new Response(JSON.stringify({ status, error, message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Validates incoming edge requests before forwarding to any origin.
 * Rejects malformed URLs, control characters, unsupported methods,
 * oversized payloads, and oversized headers.
 */
export function validateEdgeRequest(
  request: Request,
  env: Env,
): { ok: true; url: URL } | { ok: false; response: Response } {
  if (!ALLOWED_METHODS.has(request.method.toUpperCase())) {
    return {
      ok: false,
      response: jsonErrorResponse(
        405,
        "Method Not Allowed",
        `HTTP method ${request.method} is not allowed.`,
      ),
    };
  }

  const maxUrlLength = parsePositiveInt(
    env.MAX_URL_LENGTH,
    DEFAULT_MAX_URL_LENGTH,
  );
  if (request.url.length > maxUrlLength) {
    return {
      ok: false,
      response: jsonErrorResponse(
        414,
        "URI Too Long",
        `Request URL exceeds maximum allowed length of ${maxUrlLength} bytes.`,
      ),
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return {
      ok: false,
      response: jsonErrorResponse(400, "Bad Request", "Malformed request URL."),
    };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      ok: false,
      response: jsonErrorResponse(
        400,
        "Bad Request",
        "Unsupported URL protocol.",
      ),
    };
  }

  // Reject control characters or encoded null bytes in pathname
  let decodedPath = parsedUrl.pathname;
  try {
    decodedPath = decodeURIComponent(parsedUrl.pathname);
  } catch {
    return {
      ok: false,
      response: jsonErrorResponse(
        400,
        "Bad Request",
        "Malformed percent-encoding in request path.",
      ),
    };
  }

  if (/[\x00-\x1f\x7f]/.test(decodedPath) || decodedPath.includes("\0")) {
    return {
      ok: false,
      response: jsonErrorResponse(
        400,
        "Bad Request",
        "Request path contains invalid control characters.",
      ),
    };
  }

  // Validate header count and sizes
  let headerCount = 0;
  for (const [, value] of request.headers.entries()) {
    headerCount += 1;
    if (headerCount > MAX_HEADER_COUNT) {
      return {
        ok: false,
        response: jsonErrorResponse(
          431,
          "Request Header Fields Too Large",
          "Too many request headers.",
        ),
      };
    }
    if (value.length > MAX_HEADER_VALUE_LENGTH) {
      return {
        ok: false,
        response: jsonErrorResponse(
          431,
          "Request Header Fields Too Large",
          "A request header value exceeds the maximum allowed size.",
        ),
      };
    }
  }

  // Validate Content-Length if present
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      return {
        ok: false,
        response: jsonErrorResponse(
          400,
          "Bad Request",
          "Malformed Content-Length header.",
        ),
      };
    }
    const contentLength = Number.parseInt(contentLengthHeader.trim(), 10);
    const maxBodyBytes = parsePositiveInt(
      env.MAX_REQUEST_BODY_BYTES,
      DEFAULT_MAX_REQUEST_BODY_BYTES,
    );
    if (contentLength > maxBodyBytes) {
      return {
        ok: false,
        response: jsonErrorResponse(
          413,
          "Payload Too Large",
          `Request body exceeds maximum allowed size of ${maxBodyBytes} bytes.`,
        ),
      };
    }
  }

  return { ok: true, url: parsedUrl };
}

function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes an HMAC-SHA256 signature over `${timestamp}.${pathname}` using the
 * shared origin secret.
 */
export async function signOriginRequest(
  secret: string,
  timestamp: string,
  pathname: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = `${timestamp}.${pathname}`;
  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload),
  );
  return `v1=${bufferToHex(signatureBuffer)}`;
}

async function buildSignedOriginHeaders(
  originalHeaders: Headers,
  pathname: string,
  env: Env,
): Promise<Headers> {
  const headers = new Headers(originalHeaders);
  // Always strip client-supplied origin verification headers to prevent spoofing
  headers.delete(ORIGIN_SIGNATURE_HEADER);
  headers.delete(ORIGIN_TIMESTAMP_HEADER);

  if (env.ORIGIN_SHARED_SECRET) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = await signOriginRequest(
      env.ORIGIN_SHARED_SECRET,
      timestamp,
      pathname,
    );
    headers.set(ORIGIN_TIMESTAMP_HEADER, timestamp);
    headers.set(ORIGIN_SIGNATURE_HEADER, signature);
  }

  return headers;
}

export function resolveOrigin(
  cf: IncomingRequestCfProperties | undefined,
  env: Env,
): string | null {
  if (!cf) {
    return null;
  }

  let regionCode: string | undefined;

  // Try country-level mapping first
  if (cf.country) {
    regionCode = COUNTRY_TO_REGION[cf.country];
  }

  // Fall back to continent-level mapping
  if (!regionCode && cf.continent) {
    regionCode = CONTINENT_TO_REGION[cf.continent];
  }

  // If geo data is ambiguous, return null so the caller uses the default origin.
  if (!regionCode) {
    return null;
  }

  // Resolve region code to an env var name: REGION_{code}_ORIGIN
  const regionOrigin = env[`REGION_${regionCode}_ORIGIN` as keyof Env] as
    | string
    | undefined;
  return regionOrigin || null;
}

async function pingCheck(
  origin: string,
  path: string = "/health",
): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);

    const response = await fetch(`${origin}${path}`, {
      method: "GET",
      signal: controller.signal,
    });

    clearTimeout(timeout);
    return response.ok;
  } catch {
    return false;
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx?: ExecutionContext,
  ): Promise<Response> {
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    const requestOrigin = request.headers.get("Origin") ?? "";
    const corsHeaders = buildCorsHeaders(requestOrigin, allowedOrigins);
    const withCors = (r: Response): Response =>
      corsHeaders ? addCorsHeaders(r, corsHeaders) : r;

    // Validate request shape/size before any routing, health checks, or origin traffic
    const validation = validateEdgeRequest(request, env);
    if (!validation.ok) {
      return withCors(validation.response);
    }

    // Handle CORS preflight before any routing or health checks.
    if (request.method === "OPTIONS") {
      return corsHeaders
        ? new Response(null, { status: 204, headers: corsHeaders })
        : new Response(null, { status: 403 });
    }

    const primary = env.PRIMARY_ORIGIN || "https://api.primary.example.com";
    const backup = env.BACKUP_ORIGIN || "https://api.backup.example.com";
    const healthPath = env.HEALTH_CHECK_PATH || "/health";
    const geoRoutingEnabled = env.GEO_ROUTING_ENABLED !== "false";

    const requestUrl = validation.url;

    // Step 1: Resolve geo-aware origin from Cloudflare cf metadata.
    let targetOrigin: string;
    let usingGeoOrigin = false;

    if (geoRoutingEnabled) {
      const geoOrigin = resolveOrigin(
        request.cf as IncomingRequestCfProperties | undefined,
        env,
      );
      if (geoOrigin && geoOrigin !== primary) {
        // Proactive health check on the geo-proximal origin.
        const isGeoHealthy = await pingCheck(geoOrigin, healthPath);
        if (isGeoHealthy) {
          targetOrigin = geoOrigin;
          usingGeoOrigin = true;
        } else {
          console.warn(
            "[edge-router] Geo origin health check failed. Falling back to primary.",
          );
          const isPrimaryHealthy = await pingCheck(primary, healthPath);
          targetOrigin = isPrimaryHealthy ? primary : backup;
        }
      } else {
        // Geo-routing resolved to primary or no region match — use original flow.
        const isPrimaryHealthy = await pingCheck(primary, healthPath);
        targetOrigin = isPrimaryHealthy ? primary : backup;
      }
    } else {
      // Geo-routing disabled — original active/passive flow.
      const isPrimaryHealthy = await pingCheck(primary, healthPath);
      targetOrigin = isPrimaryHealthy ? primary : backup;
    }

    // Step 2: Sign and forward request to the selected origin.
    const signedHeaders = await buildSignedOriginHeaders(
      request.headers,
      requestUrl.pathname,
      env,
    );

    const targetUrl = new URL(
      requestUrl.pathname + requestUrl.search,
      targetOrigin,
    );

    const hasBody = !["GET", "HEAD"].includes(request.method.toUpperCase());
    const newRequest = new Request(targetUrl.toString(), {
      method: request.method,
      headers: signedHeaders,
      body: hasBody ? request.clone().body : undefined,
      redirect: "manual",
    });

    try {
      const response = await fetch(newRequest);

      // Step 3a: Geo origin returned 5xx — fallback to primary.
      if (response.status >= 500 && usingGeoOrigin) {
        console.warn(
          `[edge-router] Geo origin returned ${response.status}. Falling back to primary.`,
        );
        const primaryUrl = new URL(
          requestUrl.pathname + requestUrl.search,
          primary,
        );
        const fallbackHeaders = await buildSignedOriginHeaders(
          request.headers,
          requestUrl.pathname,
          env,
        );
        const fallbackRequest = new Request(primaryUrl.toString(), {
          method: request.method,
          headers: fallbackHeaders,
          body: hasBody ? request.body : undefined,
          redirect: "manual",
        });
        return withCors(await fetch(fallbackRequest));
      }

      // Step 3b: Primary returned 5xx — fallback to backup (original behaviour).
      if (
        response.status >= 500 &&
        targetOrigin === primary &&
        primary !== backup
      ) {
        console.warn(
          `[edge-router] Primary origin returned ${response.status}. Rerouting to backup.`,
        );
        const backupUrl = new URL(
          requestUrl.pathname + requestUrl.search,
          backup,
        );
        const backupHeaders = await buildSignedOriginHeaders(
          request.headers,
          requestUrl.pathname,
          env,
        );
        const backupRequest = new Request(backupUrl.toString(), {
          method: request.method,
          headers: backupHeaders,
          body: hasBody ? request.body : undefined,
          redirect: "manual",
        });
        return withCors(await fetch(backupRequest));
      }

      return withCors(response);
    } catch {
      // Step 4a: Fetch to geo origin threw — fallback to primary.
      if (usingGeoOrigin) {
        console.error(
          "[edge-router] Fetch to geo origin failed. Falling back to primary.",
        );
        const primaryUrl = new URL(
          requestUrl.pathname + requestUrl.search,
          primary,
        );
        const fallbackHeaders = await buildSignedOriginHeaders(
          request.headers,
          requestUrl.pathname,
          env,
        );
        const fallbackRequest = new Request(primaryUrl.toString(), {
          method: request.method,
          headers: fallbackHeaders,
          body: hasBody ? request.body : undefined,
          redirect: "manual",
        });
        return withCors(await fetch(fallbackRequest));
      }

      // Step 4b: Fetch to primary threw — fallback to backup (original behaviour).
      if (targetOrigin === primary && primary !== backup) {
        console.error(
          "[edge-router] Fetch to primary origin failed. Rerouting to backup.",
        );
        const backupUrl = new URL(
          requestUrl.pathname + requestUrl.search,
          backup,
        );
        const backupHeaders = await buildSignedOriginHeaders(
          request.headers,
          requestUrl.pathname,
          env,
        );
        const backupRequest = new Request(backupUrl.toString(), {
          method: request.method,
          headers: backupHeaders,
          body: hasBody ? request.body : undefined,
          redirect: "manual",
        });
        return withCors(await fetch(backupRequest));
      }

      return withCors(new Response("Service Unavailable", { status: 503 }));
    }
  },
} satisfies ExportedHandler<Env>;
