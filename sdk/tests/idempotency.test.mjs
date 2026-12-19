import test from "node:test";
import assert from "node:assert/strict";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("initiateDeposit auto-generates a UUID v4 Idempotency-Key when none is supplied", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");

  let capturedHeaders;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    capturedHeaders = init.headers;
    return jsonResponse(200, { url: "https://example.com/deposit", id: "tx-1" });
  };

  try {
    const client = new StellarBridgeClient({ baseUrl: "https://api.bridge.stellarwave.io" });
    await client.initiateDeposit({ assetCode: "USDC", account: "GABC..." });

    const key = capturedHeaders["Idempotency-Key"];
    assert.ok(key, "Idempotency-Key header must be present");
    assert.match(
      key,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      "generated key must be a UUID v4",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("initiateWithdrawal auto-generates a UUID v4 Idempotency-Key when none is supplied", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");

  let capturedHeaders;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    capturedHeaders = init.headers;
    return jsonResponse(200, { url: "https://example.com/withdraw", id: "tx-2" });
  };

  try {
    const client = new StellarBridgeClient({ baseUrl: "https://api.bridge.stellarwave.io" });
    await client.initiateWithdrawal({ assetCode: "USDC", account: "GABC..." });

    const key = capturedHeaders["Idempotency-Key"];
    assert.ok(key, "Idempotency-Key header must be present");
    assert.match(
      key,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      "generated key must be a UUID v4",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("initiateDeposit respects a caller-supplied idempotencyKey without overwriting it", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");

  let capturedHeaders;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    capturedHeaders = init.headers;
    return jsonResponse(200, { url: "https://example.com/deposit", id: "tx-3" });
  };

  try {
    const client = new StellarBridgeClient({ baseUrl: "https://api.bridge.stellarwave.io" });
    await client.initiateDeposit({
      assetCode: "USDC",
      account: "GABC...",
      idempotencyKey: "caller-supplied-key-123",
    });

    assert.strictEqual(capturedHeaders["Idempotency-Key"], "caller-supplied-key-123");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the same auto-generated Idempotency-Key is reused across automatic retries of one call", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");

  const seenKeys = [];
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    calls++;
    seenKeys.push(init.headers["Idempotency-Key"]);
    if (calls < 3) throw new TypeError("network drop");
    return jsonResponse(200, { url: "https://example.com/deposit", id: "tx-4" });
  };

  try {
    const client = new StellarBridgeClient({
      baseUrl: "https://api.bridge.stellarwave.io",
      retry: { baseDelayMs: 1, maxDelayMs: 2 },
    });
    await client.initiateDeposit({ assetCode: "USDC", account: "GABC..." });

    assert.strictEqual(calls, 3, "should have retried twice before succeeding");
    assert.strictEqual(seenKeys.length, 3);
    assert.ok(seenKeys[0], "first attempt must carry a key");
    assert.strictEqual(seenKeys[1], seenKeys[0], "retry 1 must reuse the same key");
    assert.strictEqual(seenKeys[2], seenKeys[0], "retry 2 must reuse the same key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("two separate initiateDeposit calls get two different auto-generated keys", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");

  const seenKeys = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    seenKeys.push(init.headers["Idempotency-Key"]);
    return jsonResponse(200, { url: "https://example.com/deposit", id: "tx-5" });
  };

  try {
    const client = new StellarBridgeClient({ baseUrl: "https://api.bridge.stellarwave.io" });
    await client.initiateDeposit({ assetCode: "USDC", account: "GABC..." });
    await client.initiateDeposit({ assetCode: "USDC", account: "GABC..." });

    assert.strictEqual(seenKeys.length, 2);
    assert.notStrictEqual(seenKeys[0], seenKeys[1], "each logical call must get its own key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an auto-generated Idempotency-Key makes the deposit POST eligible for retry on a transient failure", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");

  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    if (calls < 2) throw new TypeError("network drop");
    return jsonResponse(200, { url: "https://example.com/deposit", id: "tx-6" });
  };

  try {
    const client = new StellarBridgeClient({
      baseUrl: "https://api.bridge.stellarwave.io",
      retry: { baseDelayMs: 1, maxDelayMs: 2 },
    });
    const result = await client.initiateDeposit({ assetCode: "USDC", account: "GABC..." });

    assert.strictEqual(calls, 2, "the auto-attached key should have made this POST retryable");
    assert.strictEqual(result.id, "tx-6");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
