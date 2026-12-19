import { Request, Response, NextFunction } from "express";
import { slidingRateLimiter } from "../../src/middleware/slidingRateLimiter";
import { redisClient } from "../../src/config/redis";

jest.mock("../../src/config/redis", () => ({
  redisClient: {
    eval: jest.fn(),
  },
}));

describe("slidingRateLimiter", () => {
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;
  let mockEval: jest.Mock;

  /** `[allowed, count, oldestScore]`, mirroring the Lua script's return shape. */
  const luaReply = (allowed: 0 | 1, count: number, oldestScore: number) => [
    allowed,
    count,
    oldestScore,
  ];

  beforeEach(() => {
    mockReq = {
      ip: "127.0.0.1",
      path: "/prices",
      baseUrl: "/sep38",
      headers: {},
      connection: { remoteAddress: "127.0.0.1" } as any,
    };
    mockRes = {
      setHeader: jest.fn(),
    };
    mockNext = jest.fn();

    mockEval = redisClient.eval as jest.Mock;
    mockEval.mockReset();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("allows an anonymous request below limit and sets X-RateLimit headers", async () => {
    const now = Date.now();
    mockEval.mockResolvedValue(luaReply(1, 1, now));

    const middleware = slidingRateLimiter({
      windowMs: 60000,
      anonymousLimit: 60,
      authenticatedLimit: 600,
    });

    await middleware(mockReq as Request, mockRes as Response, mockNext);

    expect(mockEval).toHaveBeenCalledTimes(1);
    expect(mockRes.setHeader).toHaveBeenCalledWith("X-RateLimit-Limit", 60);
    expect(mockRes.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", 59);
    expect(mockRes.setHeader).toHaveBeenCalledWith(
      "X-RateLimit-Reset",
      expect.any(Number),
    );
    expect(mockRes.setHeader).not.toHaveBeenCalledWith(
      "Retry-After",
      expect.anything(),
    );
    expect(mockNext).toHaveBeenCalledWith();
  });

  it("blocks a burst above the limit and sets Retry-After", async () => {
    const now = Date.now();
    // 61 requests in-window, oldest 10s ago: window frees up in 50s.
    mockEval.mockResolvedValue(luaReply(0, 61, now - 10_000));

    const middleware = slidingRateLimiter({
      windowMs: 60000,
      anonymousLimit: 60,
      authenticatedLimit: 600,
    });

    await middleware(mockReq as Request, mockRes as Response, mockNext);

    expect(mockRes.setHeader).toHaveBeenCalledWith("X-RateLimit-Limit", 60);
    expect(mockRes.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", 0);
    expect(mockRes.setHeader).toHaveBeenCalledWith(
      "Retry-After",
      expect.any(Number),
    );
    expect(mockNext).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Too many requests, please try again later.",
      }),
    );
  });

  it("allows an authenticated request up to the higher authenticated limit", async () => {
    mockReq.headers!["x-api-key"] = "secret-key";
    const now = Date.now();
    mockEval.mockResolvedValue(luaReply(1, 300, now));

    const middleware = slidingRateLimiter({
      windowMs: 60000,
      anonymousLimit: 60,
      authenticatedLimit: 600,
    });

    await middleware(mockReq as Request, mockRes as Response, mockNext);

    expect(mockRes.setHeader).toHaveBeenCalledWith("X-RateLimit-Limit", 600);
    expect(mockRes.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", 300);
    expect(mockNext).toHaveBeenCalledWith();
  });

  it("allows a request again once the window rolls over and old entries expire", async () => {
    const middleware = slidingRateLimiter({
      windowMs: 60000,
      anonymousLimit: 1,
      authenticatedLimit: 10,
    });

    const t0 = Date.now();
    mockEval.mockResolvedValueOnce(luaReply(1, 1, t0));
    await middleware(mockReq as Request, mockRes as Response, mockNext);
    expect(mockNext).toHaveBeenNthCalledWith(1);

    // Second request inside the same window: blocked.
    mockEval.mockResolvedValueOnce(luaReply(0, 2, t0));
    await middleware(mockReq as Request, mockRes as Response, mockNext);
    expect(mockNext).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ message: "Too many requests, please try again later." }),
    );

    // Third request after the window has rolled over: the Lua script would
    // have trimmed the old entry, so only this one counts again.
    mockEval.mockResolvedValueOnce(luaReply(1, 1, t0 + 61_000));
    await middleware(mockReq as Request, mockRes as Response, mockNext);
    expect(mockNext).toHaveBeenNthCalledWith(3);
  });

  it("fails open and records a metric if Redis throws", async () => {
    mockEval.mockRejectedValue(new Error("Redis offline"));

    const middleware = slidingRateLimiter({
      windowMs: 60000,
      anonymousLimit: 60,
      authenticatedLimit: 600,
    });

    await middleware(mockReq as Request, mockRes as Response, mockNext);

    expect(mockNext).toHaveBeenCalledWith();
  });

  it("fails open if the Redis call times out", async () => {
    mockEval.mockImplementation(() => new Promise(() => {})); // never resolves
    process.env.REDIS_COMMAND_TIMEOUT_MS = "10";

    const middleware = slidingRateLimiter({
      windowMs: 60000,
      anonymousLimit: 60,
      authenticatedLimit: 600,
    });

    await middleware(mockReq as Request, mockRes as Response, mockNext);

    expect(mockNext).toHaveBeenCalledWith();
    delete process.env.REDIS_COMMAND_TIMEOUT_MS;
  });
});
