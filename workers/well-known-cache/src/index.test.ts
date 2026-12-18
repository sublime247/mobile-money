import worker, {
  CACHE_TIMESTAMP_HEADER,
  DEFAULT_STELLAR_TOML_MAX_AGE_SECONDS,
  cacheControlFor,
} from "./index";

class InMemoryCache {
  private store = new Map<string, Response>();

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = typeof request === "string" ? request : request.toString();
    const keyStr =
      request instanceof Request ? `${request.method}:${request.url}` : key;
    const found = this.store.get(keyStr);
    return found ? found.clone() : undefined;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const keyStr =
      request instanceof Request
        ? `${request.method}:${request.url}`
        : String(request);
    this.store.set(keyStr, response.clone());
  }

  async delete(request: RequestInfo | URL): Promise<boolean> {
    const keyStr =
      request instanceof Request
        ? `${request.method}:${request.url}`
        : String(request);
    return this.store.delete(keyStr);
  }

  clear(): void {
    this.store.clear();
  }
}

describe("well-known-cache worker (stellar.toml SWR)", () => {
  let memoryCache: InMemoryCache;
  let originalFetch: typeof globalThis.fetch;
  let originalCaches: unknown;
  let waitUntilPromises: Promise<unknown>[];
  let mockCtx: ExecutionContext;

  const SAMPLE_TOML = `NETWORK_PASSPHRASE="Test SDF Network ; September 2015"\n[[CURRENCIES]]\ncode="XLM"\nstatus="live"`;

  beforeEach(() => {
    memoryCache = new InMemoryCache();
    originalFetch = globalThis.fetch;
    originalCaches = (globalThis as unknown as { caches?: unknown }).caches;
    (globalThis as unknown as { caches: { default: InMemoryCache } }).caches = {
      default: memoryCache,
    };

    waitUntilPromises = [];
    mockCtx = {
      waitUntil: jest.fn((p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      }),
      passThroughOnException: jest.fn(),
    } as unknown as ExecutionContext;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    (globalThis as unknown as { caches?: unknown }).caches = originalCaches;
    jest.restoreAllMocks();
  });

  it("sets Access-Control-Allow-Origin: * and Content-Type: text/plain; charset=utf-8 on stellar.toml", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(SAMPLE_TOML, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      }),
    );

    const req = new Request("https://anchor.example.com/.well-known/stellar.toml");
    const res = await worker.fetch(req, {}, mockCtx);

    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe(
      `public, max-age=${DEFAULT_STELLAR_TOML_MAX_AGE_SECONDS}, stale-while-revalidate=86400`,
    );
    expect(res.headers.get("cf-cache-status")).toBe("MISS");
    expect(await res.text()).toBe(SAMPLE_TOML);
  });

  it("handles CORS preflight OPTIONS requests", async () => {
    const req = new Request(
      "https://anchor.example.com/.well-known/stellar.toml",
      { method: "OPTIONS" },
    );
    const res = await worker.fetch(req, {}, mockCtx);

    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET");
  });

  it("serves cached stellar.toml for 5 minutes (HIT) without hitting origin", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(new Response(SAMPLE_TOML, { status: 200 }));
    globalThis.fetch = fetchMock;

    const url = "https://anchor.example.com/.well-known/stellar.toml";
    const first = await worker.fetch(new Request(url), {}, mockCtx);
    expect(first.headers.get("cf-cache-status")).toBe("MISS");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await worker.fetch(new Request(url), {}, mockCtx);
    expect(second.headers.get("cf-cache-status")).toBe("HIT");
    expect(second.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(second.headers.get("Content-Type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("serves stale copy after 5 minutes and revalidates asynchronously in background", async () => {
    const url = "https://anchor.example.com/.well-known/stellar.toml";
    const staleTimestamp = Date.now() - 310 * 1000; // 5m 10s ago (> 300s)

    await memoryCache.put(
      new Request(url, { method: "GET" }),
      new Response("OLD_TOML_CONTENT", {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          [CACHE_TIMESTAMP_HEADER]: String(staleTimestamp),
        },
      }),
    );

    const fetchMock = jest
      .fn()
      .mockResolvedValue(new Response("FRESH_TOML_CONTENT", { status: 200 }));
    globalThis.fetch = fetchMock;

    const staleRes = await worker.fetch(new Request(url), {}, mockCtx);
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get("cf-cache-status")).toBe("STALE");
    expect(await staleRes.text()).toBe("OLD_TOML_CONTENT");
    expect(mockCtx.waitUntil).toHaveBeenCalledTimes(1);

    await Promise.all(waitUntilPromises);

    const refreshedRes = await worker.fetch(new Request(url), {}, mockCtx);
    expect(refreshedRes.headers.get("cf-cache-status")).toBe("HIT");
    expect(await refreshedRes.text()).toBe("FRESH_TOML_CONTENT");
  });

  it("preserves stale cached copy when background revalidation receives 5xx from origin", async () => {
    const url = "https://anchor.example.com/.well-known/stellar.toml";
    const staleTimestamp = Date.now() - 320 * 1000;

    await memoryCache.put(
      new Request(url, { method: "GET" }),
      new Response("STALE_GOOD_COPY", {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          [CACHE_TIMESTAMP_HEADER]: String(staleTimestamp),
        },
      }),
    );

    globalThis.fetch = jest
      .fn()
      .mockResolvedValue(new Response("Origin Error", { status: 503 }));

    const res = await worker.fetch(new Request(url), {}, mockCtx);
    expect(res.status).toBe(200);
    expect(res.headers.get("cf-cache-status")).toBe("STALE");
    expect(await res.text()).toBe("STALE_GOOD_COPY");

    await Promise.all(waitUntilPromises);

    const cachedAfterFailure = await memoryCache.match(
      new Request(url, { method: "GET" }),
    );
    expect(cachedAfterFailure).toBeDefined();
    expect(await cachedAfterFailure!.text()).toBe("STALE_GOOD_COPY");
  });

  it("bypasses cache when ?nocache=1 is provided and preserves stale copy on origin 5xx", async () => {
    const baseUrl = "https://anchor.example.com/.well-known/stellar.toml";
    await memoryCache.put(
      new Request(baseUrl, { method: "GET" }),
      new Response("CACHED_COPY", {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          [CACHE_TIMESTAMP_HEADER]: String(Date.now()),
        },
      }),
    );

    globalThis.fetch = jest
      .fn()
      .mockResolvedValue(new Response("Upstream Failure", { status: 502 }));

    const bypassRes = await worker.fetch(
      new Request(`${baseUrl}?nocache=1`),
      {},
      mockCtx,
    );
    expect(bypassRes.status).toBe(502);

    // Stale copy must still be intact in cache
    const stillCached = await memoryCache.match(
      new Request(baseUrl, { method: "GET" }),
    );
    expect(stillCached).toBeDefined();
    expect(await stillCached!.text()).toBe("CACHED_COPY");
  });

  it("bypasses cache on ?nocache=1 and returns fresh origin content when origin succeeds", async () => {
    const baseUrl = "https://anchor.example.com/.well-known/stellar.toml";
    await memoryCache.put(
      new Request(baseUrl, { method: "GET" }),
      new Response("OLD_COPY", {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          [CACHE_TIMESTAMP_HEADER]: String(Date.now()),
        },
      }),
    );

    globalThis.fetch = jest
      .fn()
      .mockResolvedValue(new Response("BYPASSED_FRESH_COPY", { status: 200 }));

    const bypassRes = await worker.fetch(
      new Request(`${baseUrl}?nocache=1`),
      {},
      mockCtx,
    );
    expect(bypassRes.status).toBe(200);
    expect(bypassRes.headers.get("cf-cache-status")).toBe("BYPASS");
    expect(bypassRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(bypassRes.headers.get("Content-Type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(await bypassRes.text()).toBe("BYPASSED_FRESH_COPY");
  });

  it("computes cacheControlFor with custom env overrides", () => {
    expect(
      cacheControlFor("/.well-known/stellar.toml", {
        STELLAR_TOML_MAX_AGE: "600",
        STELLAR_TOML_STALE_WHILE_REVALIDATE: "3600",
      }),
    ).toBe("public, max-age=600, stale-while-revalidate=3600");
  });
});
