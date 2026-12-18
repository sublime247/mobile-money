import worker, {
  Env,
  ORIGIN_SIGNATURE_HEADER,
  ORIGIN_TIMESTAMP_HEADER,
  signOriginRequest,
  validateEdgeRequest,
} from "./index";

describe("edge-router worker (HMAC signing & request validation)", () => {
  let originalFetch: typeof globalThis.fetch;

  const baseEnv: Env = {
    PRIMARY_ORIGIN: "https://primary.internal.example",
    BACKUP_ORIGIN: "https://backup.internal.example",
    HEALTH_CHECK_PATH: "/health",
    GEO_ROUTING_ENABLED: "false",
    ORIGIN_SHARED_SECRET: "super-secret-origin-key-12345",
  };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("injects valid HMAC X-Origin-Signature and X-Origin-Timestamp headers when forwarding", async () => {
    const forwardedRequests: Request[] = [];

    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/health")) {
        return new Response("ok", { status: 200 });
      }
      if (input instanceof Request) {
        forwardedRequests.push(input);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const req = new Request("https://edge.example.com/api/transactions/123?foo=bar", {
      method: "GET",
      headers: {
        // Attempted spoofed headers should be stripped and replaced
        [ORIGIN_SIGNATURE_HEADER]: "v1=spoofed",
        [ORIGIN_TIMESTAMP_HEADER]: "0",
      },
    });

    const res = await worker.fetch(req, baseEnv);
    expect(res.status).toBe(200);
    expect(forwardedRequests).toHaveLength(1);

    const forwarded = forwardedRequests[0];
    const ts = forwarded.headers.get(ORIGIN_TIMESTAMP_HEADER);
    const sig = forwarded.headers.get(ORIGIN_SIGNATURE_HEADER);

    expect(ts).toMatch(/^\d+$/);
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);

    const expectedSig = await signOriginRequest(
      baseEnv.ORIGIN_SHARED_SECRET!,
      ts!,
      "/api/transactions/123",
    );
    expect(sig).toBe(expectedSig);
  });

  it("rejects oversized request bodies (413) before hitting origin", async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock;

    const req = new Request("https://edge.example.com/api/transactions", {
      method: "POST",
      headers: {
        "Content-Length": String(5 * 1024 * 1024), // 5 MiB > 1 MiB default
      },
    });

    const res = await worker.fetch(req, baseEnv);
    expect(res.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects oversized URLs (414) before hitting origin", async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock;

    const longQuery = "a".repeat(5000);
    const req = new Request(`https://edge.example.com/api/search?q=${longQuery}`);

    const res = await worker.fetch(req, baseEnv);
    expect(res.status).toBe(414);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed Content-Length headers (400) before hitting origin", async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock;

    const req = new Request("https://edge.example.com/api/transactions", {
      method: "POST",
      headers: {
        "Content-Length": "-42",
      },
    });

    const res = await worker.fetch(req, baseEnv);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects paths with encoded null bytes or control characters (400)", async () => {
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock;

    const req = new Request("https://edge.example.com/api/users/%00admin");
    const res = await worker.fetch(req, baseEnv);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects unsupported HTTP methods (405)", () => {
    const fakeReq = {
      method: "TRACE",
      url: "https://edge.example.com/api/health",
      headers: new Headers(),
    } as unknown as Request;

    const result = validateEdgeRequest(fakeReq, baseEnv);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(405);
    }
  });

  it("never logs ORIGIN_SHARED_SECRET or user Authorization headers on fallback errors", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/health")) {
        return new Response("ok", { status: 200 });
      }
      if (url.startsWith(baseEnv.PRIMARY_ORIGIN)) {
        return new Response("Internal Error", { status: 502 });
      }
      return new Response(JSON.stringify({ recovered: true }), { status: 200 });
    }) as typeof fetch;

    const userJwt = "Bearer eyJhbGciOiJIUzI1NiJ9.secret-user-token";
    const req = new Request("https://edge.example.com/api/disputes", {
      method: "GET",
      headers: {
        Authorization: userJwt,
      },
    });

    const res = await worker.fetch(req, baseEnv);
    expect(res.status).toBe(200);

    const allLogs = [
      ...warnSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
    ].join(" ");

    expect(allLogs).not.toContain(baseEnv.ORIGIN_SHARED_SECRET);
    expect(allLogs).not.toContain(userJwt);
    expect(allLogs).not.toContain("secret-user-token");
  });
});
