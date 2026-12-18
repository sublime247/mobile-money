import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { BackpressureGuard } from "./backpressure";

describe("BackpressureGuard (#2706)", () => {
  it("accepts requests up to MAX_INFLIGHT_EVENTS and rejects once saturated", () => {
    const guard = new BackpressureGuard({
      highWaterMark: 3,
      lowWaterMark: 2,
      retryAfterSeconds: 5,
    });

    assert.equal(guard.tryAcquire(), true);
    assert.equal(guard.tryAcquire(), true);
    assert.equal(guard.tryAcquire(), true);
    assert.equal(guard.getInFlight(), 3);
    assert.equal(guard.isSaturated(), false);

    // 4th concurrent event exceeds high-water mark and trips saturation
    assert.equal(guard.tryAcquire(), false);
    assert.equal(guard.isSaturated(), true);
    assert.equal(guard.getRetryAfterSeconds(), 5);
  });

  it("stays saturated until in-flight count drops strictly below low-water mark", () => {
    const guard = new BackpressureGuard({
      highWaterMark: 4,
      lowWaterMark: 2,
    });

    for (let i = 0; i < 4; i++) {
      assert.equal(guard.tryAcquire(), true);
    }
    assert.equal(guard.tryAcquire(), false);
    assert.equal(guard.isSaturated(), true);

    // Drop to 3 (still >= lowWaterMark 2) -> remains saturated
    guard.release();
    assert.equal(guard.getInFlight(), 3);
    assert.equal(guard.isSaturated(), true);
    assert.equal(guard.tryAcquire(), false);

    // Drop to 2 (still >= lowWaterMark 2) -> remains saturated
    guard.release();
    assert.equal(guard.getInFlight(), 2);
    assert.equal(guard.isSaturated(), true);
    assert.equal(guard.tryAcquire(), false);

    // Drop to 1 (< lowWaterMark 2) -> automatically recovers
    guard.release();
    assert.equal(guard.getInFlight(), 1);
    assert.equal(guard.isSaturated(), false);
    assert.equal(guard.tryAcquire(), true);
    assert.equal(guard.getInFlight(), 2);
  });

  it("returns HTTP 503 with Retry-After: 5 when saturated and recovers to 202", async () => {
    const guard = new BackpressureGuard({
      highWaterMark: 2,
      lowWaterMark: 1,
      retryAfterSeconds: 5,
    });

    const app = Fastify();
    const pendingResolvers: Array<() => void> = [];

    app.post("/ingest", async (_req, reply) => {
      if (!guard.tryAcquire()) {
        const retryAfter = guard.getRetryAfterSeconds();
        return reply
          .header("Retry-After", String(retryAfter))
          .status(503)
          .send({ error: "Service overloaded", retry_after: retryAfter });
      }
      try {
        await new Promise<void>((resolve) => pendingResolvers.push(resolve));
        return reply.status(202).send({ status: "accepted" });
      } finally {
        guard.release();
      }
    });

    // Saturate with 2 concurrent in-flight requests
    const req1 = app.inject({ method: "POST", url: "/ingest" });
    const req2 = app.inject({ method: "POST", url: "/ingest" });
    await new Promise((r) => setImmediate(r));

    // 3rd request receives HTTP 503 + Retry-After: 5
    const rejected = await app.inject({ method: "POST", url: "/ingest" });
    assert.equal(rejected.statusCode, 503);
    assert.equal(rejected.headers["retry-after"], "5");

    // Complete both in-flight requests so count drops below lowWaterMark (0 < 1)
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()!();
    }
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.statusCode, 202);
    assert.equal(res2.statusCode, 202);

    // Next request recovers automatically to 202
    const recoveredPromise = app.inject({ method: "POST", url: "/ingest" });
    await new Promise((r) => setImmediate(r));
    pendingResolvers.shift()!();
    const recovered = await recoveredPromise;
    assert.equal(recovered.statusCode, 202);

    await app.close();
  });
});
