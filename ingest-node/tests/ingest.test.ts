import test from "node:test";
import assert from "node:assert/strict";

// Tests run with REDIS_ENABLED=false and NATS_ENABLED=false so no real
// Redis/NATS connection is required; rate-limit falls back to its
// in-memory store, and publish() short-circuits to a no-op.
process.env.REDIS_ENABLED = "false";
process.env.NATS_ENABLED = "false";
process.env.RATE_LIMIT_MAX = "3";
process.env.RATE_LIMIT_WINDOW_MS = "60000";

let app: import("fastify").FastifyInstance;

test.before(async () => {
  ({ app } = await import("../src/index"));
});

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    eventId: "evt-123",
    event_type: "payment.completed",
    provider: "mtn",
    reference: "ref-abc",
    amount: 100,
    currency: "USD",
    status: "success",
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// Each schema-validation test uses its own IP so none of them share a
// rate-limit bucket with each other or with the dedicated rate-limit tests.
let nextTestIp = 10;
function uniqueIp(): string {
  return `10.0.0.${nextTestIp++}`;
}

test("accepts a valid callback payload", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/ingest",
    payload: validPayload(),
    remoteAddress: uniqueIp(),
  });
  assert.equal(res.statusCode, 202);
  const body = res.json();
  assert.equal(body.status, "accepted");
});

test("rejects a payload missing eventId with 400", async () => {
  const payload = validPayload();
  delete (payload as Record<string, unknown>).eventId;

  const res = await app.inject({
    method: "POST",
    url: "/ingest",
    payload,
    remoteAddress: uniqueIp(),
  });
  assert.equal(res.statusCode, 400);
});

test("rejects a payload missing provider with 400", async () => {
  const payload = validPayload();
  delete (payload as Record<string, unknown>).provider;

  const res = await app.inject({
    method: "POST",
    url: "/ingest",
    payload,
    remoteAddress: uniqueIp(),
  });
  assert.equal(res.statusCode, 400);
});

test("rejects a payload with invalid status enum", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/ingest",
    payload: validPayload({ status: "not-a-real-status" }),
    remoteAddress: uniqueIp(),
  });
  assert.equal(res.statusCode, 400);
});

test("rejects a payload with non-positive amount", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/ingest",
    payload: validPayload({ amount: -5 }),
    remoteAddress: uniqueIp(),
  });
  assert.equal(res.statusCode, 400);
});

test("rejects a payload with malformed currency length", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/ingest",
    payload: validPayload({ currency: "USDOLLAR" }),
    remoteAddress: uniqueIp(),
  });
  assert.equal(res.statusCode, 400);
});

test("enforces per-IP rate limiting with a structured 429 response", async () => {
  const max = Number(process.env.RATE_LIMIT_MAX);
  const remoteAddress = "203.0.113.42";

  let lastRes;
  for (let i = 0; i < max + 1; i++) {
    lastRes = await app.inject({
      method: "POST",
      url: "/ingest",
      payload: validPayload({ eventId: `evt-rl-${i}` }),
      remoteAddress,
    });
  }

  assert.equal(lastRes!.statusCode, 429);
  const body = lastRes!.json();
  assert.equal(body.statusCode, 429);
  assert.equal(body.error, "rate_limit_exceeded");
});

test("rate limit is tracked independently per IP", async () => {
  const max = Number(process.env.RATE_LIMIT_MAX);

  for (let i = 0; i < max; i++) {
    const res = await app.inject({
      method: "POST",
      url: "/ingest",
      payload: validPayload({ eventId: `evt-ip2-${i}` }),
      remoteAddress: "198.51.100.7",
    });
    assert.notEqual(res.statusCode, 429);
  }
});
