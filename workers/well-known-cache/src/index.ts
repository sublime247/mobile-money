/// <reference types="@cloudflare/workers-types" />

export interface Env {
  STELLAR_TOML_MAX_AGE?: string;
  STELLAR_TOML_STALE_WHILE_REVALIDATE?: string;
  DEFAULT_MAX_AGE?: string;
  DEFAULT_STALE_WHILE_REVALIDATE?: string;
  DR_FAILOVER_URL?: string;
  DR_FAILOVER_MODE?: "PROXY" | "REDIRECT";
}

export const DEFAULT_STELLAR_TOML_MAX_AGE_SECONDS = 300; // 5 minutes
export const DEFAULT_STELLAR_TOML_SWR_SECONDS = 86400; // 24 hours
export const DEFAULT_OTHER_MAX_AGE_SECONDS = 300;
export const DEFAULT_OTHER_SWR_SECONDS = 3600;
export const CACHE_TIMESTAMP_HEADER = "x-cache-timestamp";

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

interface ErrorResponse {
  status: number;
  error: string;
  message: string;
  timestamp: string;
}

function errorResponse(
  status: number,
  error: string,
  message: string,
): Response {
  const body: ErrorResponse = {
    status,
    error,
    message,
    timestamp: new Date().toISOString(),
  };
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

export function isStellarTomlPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/stellar.toml" ||
    pathname.endsWith("/stellar.toml")
  );
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getCacheTimings(
  pathname: string,
  env: Env,
): { maxAge: number; swr: number } {
  if (isStellarTomlPath(pathname)) {
    return {
      maxAge: parsePositiveInt(
        env.STELLAR_TOML_MAX_AGE,
        DEFAULT_STELLAR_TOML_MAX_AGE_SECONDS,
      ),
      swr: parsePositiveInt(
        env.STELLAR_TOML_STALE_WHILE_REVALIDATE,
        DEFAULT_STELLAR_TOML_SWR_SECONDS,
      ),
    };
  }
  return {
    maxAge: parsePositiveInt(
      env.DEFAULT_MAX_AGE,
      DEFAULT_OTHER_MAX_AGE_SECONDS,
    ),
    swr: parsePositiveInt(
      env.DEFAULT_STALE_WHILE_REVALIDATE,
      DEFAULT_OTHER_SWR_SECONDS,
    ),
  };
}

export function cacheControlFor(pathname: string, env: Env = {}): string {
  const { maxAge, swr } = getCacheTimings(pathname, env);
  return `public, max-age=${maxAge}, stale-while-revalidate=${swr}`;
}

export function buildCacheKey(url: URL, method: string): Request {
  const cacheUrl = new URL(url.toString());
  cacheUrl.searchParams.delete("nocache");
  return new Request(cacheUrl.toString(), { method });
}

function decorateResponse(
  source: Response,
  pathname: string,
  env: Env,
  cacheStatus: "HIT" | "MISS" | "BYPASS" | "STALE",
  extraHeaders: Record<string, string> = {},
): Response {
  const res = new Response(source.body, {
    status: source.status,
    statusText: source.statusText,
    headers: new Headers(source.headers),
  });

  if (isStellarTomlPath(pathname)) {
    res.headers.set("Content-Type", "text/plain; charset=utf-8");
  }
  res.headers.set("Cache-Control", cacheControlFor(pathname, env));
  res.headers.set("cf-cache-status", cacheStatus);

  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    res.headers.set(k, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.headers.set(k, v);
  }
  return res;
}

interface RequestMetrics {
  method: string;
  pathname: string;
  cacheStatus: "HIT" | "MISS" | "BYPASS" | "STALE";
  statusCode: number;
  latencyMs: number;
  responseBytes: number;
  timestamp: string;
  userAgent: string;
  failoverActive?: boolean;
  failoverMode?: "PROXY" | "REDIRECT";
}

function logMetrics(metrics: RequestMetrics): void {
  console.log(
    JSON.stringify({
      level: "info",
      type: "edge_request_metrics",
      ...metrics,
    }),
  );
}

async function revalidateInBackground(
  request: Request,
  cacheKey: Request,
  cache: Cache,
  pathname: string,
  env: Env,
): Promise<void> {
  try {
    const originRes = await fetch(request);
    // Preserve stale copy if origin returns 5xx or non-OK response
    if (!originRes.ok || originRes.status >= 500) {
      return;
    }
    const fresh = decorateResponse(originRes, pathname, env, "HIT", {
      [CACHE_TIMESTAMP_HEADER]: String(Date.now()),
    });
    await cache.put(cacheKey, fresh);
  } catch {
    // Network/origin error — preserve existing stale cached copy
  }
}

export default {
  async fetch(
    request: Request,
    env: Env = {},
    ctx?: ExecutionContext,
  ): Promise<Response> {
    const startTime = Date.now();
    let cacheStatus: "HIT" | "MISS" | "BYPASS" | "STALE" = "BYPASS";
    let failoverActive = false;
    let failoverMode: "PROXY" | "REDIRECT" | undefined;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (!["GET", "HEAD"].includes(request.method)) {
      return errorResponse(
        405,
        "Method Not Allowed",
        `HTTP method ${request.method} is not supported. Use GET or HEAD.`,
      );
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return errorResponse(400, "Bad Request", "Invalid request URL.");
    }

    const bypassCache = url.searchParams.get("nocache") === "1";
    const cacheKey = buildCacheKey(url, request.method);
    const { maxAge, swr } = getCacheTimings(url.pathname, env);

    const getMetrics = (res: Response): RequestMetrics => ({
      method: request.method,
      pathname: url.pathname,
      cacheStatus,
      statusCode: res.status,
      latencyMs: Date.now() - startTime,
      responseBytes: Number(res.headers.get("content-length") || 0),
      timestamp: new Date().toISOString(),
      userAgent: request.headers.get("user-agent") || "",
      ...(failoverActive ? { failoverActive, failoverMode } : {}),
    });

    try {
      const cache = caches.default;
      const cached = await cache.match(cacheKey);

      if (!bypassCache && cached) {
        const cachedAtRaw = cached.headers.get(CACHE_TIMESTAMP_HEADER);
        const cachedAt = cachedAtRaw ? Number(cachedAtRaw) : 0;
        const ageSeconds =
          cachedAt > 0 ? Math.max(0, (Date.now() - cachedAt) / 1000) : 0;

        if (cachedAt === 0 || ageSeconds < maxAge) {
          // Fresh cache hit within 5-minute window
          cacheStatus = "HIT";
          const res = decorateResponse(cached, url.pathname, env, "HIT");
          logMetrics(getMetrics(res));
          return res;
        }

        if (ageSeconds < maxAge + swr) {
          // Stale-while-revalidate: serve stale copy immediately and revalidate asynchronously
          cacheStatus = "STALE";
          const res = decorateResponse(cached, url.pathname, env, "STALE");
          const revalidationPromise = revalidateInBackground(
            request,
            cacheKey,
            cache,
            url.pathname,
            env,
          );
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(revalidationPromise);
          } else {
            void revalidationPromise;
          }
          logMetrics(getMetrics(res));
          return res;
        }
      }

      // Cache miss, expired beyond SWR window, or ?nocache=1 bypass
      let origin: Response | null = null;
      let originError: Error | null = null;
      let isBackendDrop = false;

      try {
        origin = await fetch(request);
        if (!origin.ok && origin.status >= 500) {
          isBackendDrop = true;
        }
      } catch (err) {
        originError = err instanceof Error ? err : new Error(String(err));
        isBackendDrop = true;
      }

      if (isBackendDrop && env.DR_FAILOVER_URL) {
        failoverActive = true;
        failoverMode = env.DR_FAILOVER_MODE || "PROXY";
        const drUrl = new URL(url.pathname + url.search, env.DR_FAILOVER_URL);

        console.warn(
          `DR Failover active: routing to ${drUrl.toString()} using mode ${failoverMode}`,
        );

        if (failoverMode === "REDIRECT") {
          const res = Response.redirect(drUrl.toString(), 307);
          logMetrics(getMetrics(res));
          return res;
        } else {
          try {
            const drRequest = new Request(drUrl.toString(), request);
            const drOrigin = await fetch(drRequest);

            if (drOrigin.ok) {
              cacheStatus = bypassCache ? "BYPASS" : "MISS";
              const res = decorateResponse(
                drOrigin,
                url.pathname,
                env,
                cacheStatus,
                {
                  "x-dr-failover": "true",
                  [CACHE_TIMESTAMP_HEADER]: String(Date.now()),
                },
              );
              await cache.put(cacheKey, res.clone());
              logMetrics(getMetrics(res));
              return res;
            }
          } catch {
            // Fall through to stale copy preservation or error response
          }
        }
      }

      // If origin returned 5xx or failed, preserve and serve stale copy if available (unless ?nocache=1)
      if (isBackendDrop) {
        if (!bypassCache && cached) {
          cacheStatus = "STALE";
          const res = decorateResponse(cached, url.pathname, env, "STALE", {
            Warning: '110 - "Response is Stale"',
          });
          logMetrics(getMetrics(res));
          return res;
        }

        // Do not overwrite cache on 5xx; return error response
        const res = origin
          ? errorResponse(
              origin.status,
              origin.statusText || "Upstream Error",
              `Origin server returned ${origin.status} for ${url.pathname}.`,
            )
          : errorResponse(
              502,
              "Bad Gateway",
              `Failed to fetch origin: ${originError?.message}`,
            );
        logMetrics(getMetrics(res));
        return res;
      }

      const primaryRes = origin!;
      if (!primaryRes.ok) {
        // Primary returned a 4xx status code
        const res = errorResponse(
          primaryRes.status,
          primaryRes.statusText || "Upstream Error",
          `Origin server returned ${primaryRes.status} for ${url.pathname}.`,
        );
        logMetrics(getMetrics(res));
        return res;
      }

      cacheStatus = bypassCache ? "BYPASS" : "MISS";
      const res = decorateResponse(primaryRes, url.pathname, env, cacheStatus, {
        [CACHE_TIMESTAMP_HEADER]: String(Date.now()),
      });

      await cache.put(cacheKey, res.clone());
      logMetrics(getMetrics(res));
      return res;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "An unexpected error occurred.";
      const res = errorResponse(
        502,
        "Bad Gateway",
        `Failed to fetch origin: ${message}`,
      );
      logMetrics(getMetrics(res));
      return res;
    }
  },
} satisfies ExportedHandler<Env>;
