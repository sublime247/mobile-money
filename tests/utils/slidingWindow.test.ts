import { checkSlidingWindow } from "../../src/utils/slidingWindow";

describe("checkSlidingWindow", () => {
  it("calls eval with the sliding-window Lua script and the given args", async () => {
    const evalMock = jest.fn().mockResolvedValue([1, 1, 1000]);
    const client = { eval: evalMock };

    await checkSlidingWindow(client, "key:1", 60000, 10, "member-1", 1000);

    expect(evalMock).toHaveBeenCalledTimes(1);
    const [script, options] = evalMock.mock.calls[0];
    expect(script).toEqual(expect.stringContaining("ZREMRANGEBYSCORE"));
    expect(script).toEqual(expect.stringContaining("ZADD"));
    expect(script).toEqual(expect.stringContaining("ZCARD"));
    expect(options.keys).toEqual(["key:1"]);
    expect(options.arguments).toEqual(["1000", "60000", "10", "member-1"]);
  });

  it("allows the request and reports remaining capacity under the limit", async () => {
    const client = { eval: jest.fn().mockResolvedValue([1, 3, 1000]) };

    const result = await checkSlidingWindow(client, "key:1", 60000, 10, "m", 1000);

    expect(result.allowed).toBe(true);
    expect(result.count).toBe(3);
    expect(result.remaining).toBe(7);
    expect(result.retryAfterMs).toBe(0);
  });

  it("blocks the request once the count exceeds the limit", async () => {
    const now = 100_000;
    const oldestScore = now - 55_000; // oldest entry 55s old in a 60s window
    const client = { eval: jest.fn().mockResolvedValue([0, 11, oldestScore]) };

    const result = await checkSlidingWindow(client, "key:1", 60000, 10, "m", now);

    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
    // Window frees up 60s after the oldest surviving entry.
    expect(result.retryAfterMs).toBe(oldestScore + 60000 - now);
  });

  it("computes resetSeconds from the oldest entry's score plus the window", () => {
    const client = { eval: jest.fn().mockResolvedValue([1, 1, 5000]) };

    return checkSlidingWindow(client, "key:1", 60000, 10, "m", 5000).then((result) => {
      expect(result.resetSeconds).toBe(Math.ceil((5000 + 60000) / 1000));
    });
  });

  it("defaults `now` to the current time when omitted", async () => {
    const client = { eval: jest.fn().mockResolvedValue([1, 1, Date.now()]) };

    await checkSlidingWindow(client, "key:1", 60000, 10, "m");

    const [, options] = client.eval.mock.calls[0];
    expect(Number(options.arguments[0])).toBeGreaterThan(0);
  });
});
