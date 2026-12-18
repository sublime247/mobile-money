import test from "node:test";
import assert from "node:assert/strict";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function headerValue(headers, name) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  );
  return key ? headers[key] : undefined;
}

async function clientWithCapturingTransport() {
  const { StellarBridgeClient } = await import("../ts/client.ts");
  const client = new StellarBridgeClient({ baseUrl: "https://api.example.com" });
  const requests = [];
  client.transport = {
    async request(options) {
      requests.push(options);
      return {
        status: 200,
        data: { url: "https://bridge/flow", id: "tx-1", status: "pending" },
        headers: {},
      };
    },
  };
  return { client, requests };
}

test("initiateDeposit generates a UUID v4 Idempotency-Key when the caller omits one", async () => {
  const { client, requests } = await clientWithCapturingTransport();

  await client.initiateDeposit({ assetCode: "USDC", account: "GABC" });

  assert.match(
    headerValue(requests[0].headers, "Idempotency-Key"),
    UUID_V4,
  );
});

test("initiateWithdrawal generates a distinct Idempotency-Key per call", async () => {
  const { client, requests } = await clientWithCapturingTransport();

  await client.initiateWithdrawal({ assetCode: "USDC", account: "GABC" });
  await client.initiateWithdrawal({ assetCode: "USDC", account: "GABC" });

  const first = headerValue(requests[0].headers, "Idempotency-Key");
  const second = headerValue(requests[1].headers, "Idempotency-Key");
  assert.match(first, UUID_V4);
  assert.match(second, UUID_V4);
  assert.notEqual(first, second);
});

test("a caller-supplied idempotencyKey is respected and never overwritten", async () => {
  const { client, requests } = await clientWithCapturingTransport();

  await client.initiateDeposit({
    assetCode: "USDC",
    account: "GABC",
    idempotencyKey: "caller-key-123",
  });

  assert.equal(
    headerValue(requests[0].headers, "Idempotency-Key"),
    "caller-key-123",
  );
});

test("an Idempotency-Key configured on the client is preserved", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");
  const client = new StellarBridgeClient({
    baseUrl: "https://api.example.com",
    headers: { "Idempotency-Key": "config-key-456" },
  });
  const requests = [];
  client.transport = {
    async request(options) {
      requests.push(options);
      return { status: 200, data: { url: "u", id: "1" }, headers: {} };
    },
  };

  await client.initiateDeposit({ assetCode: "USDC", account: "GABC" });

  assert.equal(
    headerValue(requests[0].headers, "Idempotency-Key"),
    "config-key-456",
  );
});

test("the generated Idempotency-Key is reused across automatic retries", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");
  const originalFetch = globalThis.fetch;
  const keys = [];
  let calls = 0;

  globalThis.fetch = async (_url, init) => {
    calls++;
    keys.push(headerValue(init.headers, "Idempotency-Key"));
    if (calls < 3) throw new TypeError("network drop");
    return new Response(
      JSON.stringify({ url: "https://bridge/flow", id: "tx-1", status: "pending" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const client = new StellarBridgeClient({
      baseUrl: "https://api.example.com",
      retry: { baseDelayMs: 1, maxDelayMs: 2, maxRetries: 2 },
    });
    await client.initiateDeposit({ assetCode: "USDC", account: "GABC" });

    assert.equal(calls, 3, "initial attempt plus two retries");
    assert.match(keys[0], UUID_V4);
    assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("read-only calls do not receive an Idempotency-Key", async () => {
  const { StellarBridgeClient } = await import("../ts/client.ts");
  const client = new StellarBridgeClient({ baseUrl: "https://api.example.com" });
  const requests = [];
  client.transport = {
    async request(options) {
      requests.push(options);
      return { status: 200, data: { transaction: { id: "tx-1", status: "completed" } }, headers: {} };
    },
  };

  await client.getTransactionStatus("tx-1");

  assert.equal(headerValue(requests[0].headers, "Idempotency-Key"), undefined);
});
