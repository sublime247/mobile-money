/**
 * Issue #2666 — idempotency payload-hash conflict audit and TTL purge.
 */
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

type Row = {
  key: string;
  status: string;
  response_status?: number;
  response_body?: unknown;
  request_hash: string | null;
};

const store = new Map<string, Row>();

const mockClient = {
  release: jest.fn(),
  query: jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_try_advisory_lock"))
      return { rows: [{ locked: true }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [] };
    if (sql.startsWith("SELECT * FROM idempotency_keys")) {
      const row = store.get(params[0] as string);
      return { rows: row ? [row] : [] };
    }
    if (sql.startsWith("INSERT INTO idempotency_keys")) {
      store.set(params[0] as string, {
        key: params[0] as string,
        status: "processing",
        request_hash: params[1] as string,
      });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE idempotency_keys")) {
      const row = store.get(params[2] as string)!;
      row.status = "completed";
      row.response_status = params[0] as number;
      row.response_body = JSON.parse(params[1] as string);
      return { rows: [] };
    }
    throw new Error(`unexpected query: ${sql}`);
  }),
};

const mockQueryWrite = jest.fn().mockResolvedValue({ rows: [] });
const mockPoolQuery = jest.fn();

jest.mock("../../src/config/database", () => ({
  queryWrite: (...args: unknown[]) => mockQueryWrite(...args),
  queryRead: jest.fn(),
  getPoolClient: jest.fn(async () => mockClient),
  pool: { query: (...args: unknown[]) => mockPoolQuery(...args) },
}));

jest.mock("../../src/config/redis", () => ({ redisClient: {} }));

jest.mock("../../src/utils/lock", () => ({
  lockManager: {},
  isLockAcquisitionError: jest.fn(),
  LockKeys: { idempotency: (k: string) => k },
}));

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: mockLogger,
}));

jest.mock("../../src/models/transaction", () => ({
  TransactionModel: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../../src/services/kycRetentionService", () => ({
  runKycRetentionPurge: jest.fn(),
}));

import {
  computeRequestBodyHash,
  idempotency,
} from "../../src/middleware/idempotency";
import { purgeExpiredIdempotencyRecords } from "../../src/jobs/cleanupJob";

function mockReq(body: unknown, key = "key-123"): Request {
  return {
    headers: { "idempotency-key": key },
    body,
    method: "POST",
    originalUrl: "/api/payments",
    ip: "203.0.113.7",
  } as unknown as Request;
}

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status: jest.fn(function (this: any, code: number) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn(function (this: any, body: unknown) {
      this.body = body;
      return this;
    }),
    send: jest.fn(function (this: any, body: unknown) {
      this.body = body;
      return this;
    }),
  };
  return res as typeof res & Response;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Runs the middleware; if it calls next(), the "handler" responds 201. */
async function run(body: unknown, key?: string) {
  const res = mockRes();
  const next: NextFunction = jest.fn(() => {
    res.statusCode = 201;
    res.send(JSON.stringify({ id: "tx_1", amount: (body as any).amount }));
  });
  await idempotency(mockReq(body, key), res, next);
  await flush();
  return { res, next };
}

describe("idempotency middleware payload hash (#2666)", () => {
  beforeEach(() => {
    store.clear();
    jest.clearAllMocks();
  });

  it("stores the SHA-256 hash of the request body with a new key", async () => {
    const body = { amount: 100, currency: "XLM" };
    await run(body);

    const expected = crypto
      .createHash("sha256")
      .update('{"amount":100,"currency":"XLM"}')
      .digest("hex");
    expect(computeRequestBodyHash(body)).toBe(expected);
    expect(store.get("key-123")?.request_hash).toBe(expected);
  });

  it("hashes payloads independently of key order", () => {
    expect(computeRequestBodyHash({ a: 1, b: { c: 2, d: 3 } })).toBe(
      computeRequestBodyHash({ b: { d: 3, c: 2 }, a: 1 }),
    );
  });

  it("replays the original response for the same key and payload", async () => {
    await run({ amount: 100, currency: "XLM" });

    // Same payload, different key order: still a replay hit.
    const { res, next } = await run({ currency: "XLM", amount: 100 });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({ id: "tx_1", amount: 100 });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("returns 409 idempotency_key_conflict when the payload differs", async () => {
    await run({ amount: 100, currency: "XLM" });

    const { res, next } = await run({ amount: 999, currency: "XLM" });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.body).toMatchObject({ error: "idempotency_key_conflict" });
    // The original record is untouched.
    expect(store.get("key-123")?.response_body).toEqual({
      id: "tx_1",
      amount: 100,
    });
    // Lock and connection are released.
    expect(mockClient.query).toHaveBeenLastCalledWith(
      "SELECT pg_advisory_unlock($1)",
      expect.any(Array),
    );
    expect(mockClient.release).toHaveBeenCalled();
  });

  it("audits the conflict without logging the raw key", async () => {
    await run({ amount: 100 });
    await run({ amount: 5 });

    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    const [fields, message] = mockLogger.warn.mock.calls[0];
    expect(message).toMatch(/different payload/);
    expect(fields).toMatchObject({
      event: "idempotency_key_conflict",
      storedRequestHash: computeRequestBodyHash({ amount: 100 }),
      receivedRequestHash: computeRequestBodyHash({ amount: 5 }),
      method: "POST",
      path: "/api/payments",
    });
    expect(JSON.stringify(fields)).not.toContain("key-123");
  });

  it("treats a conflicting payload on an in-flight key as a conflict", async () => {
    store.set("key-123", {
      key: "key-123",
      status: "processing",
      request_hash: computeRequestBodyHash({ amount: 1 }),
    });

    const { res } = await run({ amount: 2 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.body).toMatchObject({ error: "idempotency_key_conflict" });
  });

  it("skips the hash check for legacy records stored without a hash", async () => {
    store.set("key-123", {
      key: "key-123",
      status: "completed",
      response_status: 200,
      response_body: { ok: true },
      request_hash: null,
    });

    const { res } = await run({ amount: 2 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });
});

describe("purgeExpiredIdempotencyRecords (#2666)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("deletes expired rows in bounded batches until a short batch", async () => {
    mockPoolQuery
      .mockResolvedValueOnce({ rowCount: 500 })
      .mockResolvedValueOnce({ rowCount: 500 })
      .mockResolvedValueOnce({ rowCount: 120 });

    const purged = await purgeExpiredIdempotencyRecords({ batchSize: 500 });

    expect(purged).toBe(1120);
    expect(mockPoolQuery).toHaveBeenCalledTimes(3);
    for (const [sql, params] of mockPoolQuery.mock.calls) {
      expect(sql).toContain("DELETE FROM idempotency_keys");
      expect(sql).toContain("LIMIT $2");
      expect(params).toEqual([7, 500]);
    }
  });

  it("stops after maxBatches even if more rows remain", async () => {
    mockPoolQuery.mockResolvedValue({ rowCount: 10 });

    const purged = await purgeExpiredIdempotencyRecords({
      batchSize: 10,
      maxBatches: 3,
    });

    expect(purged).toBe(30);
    expect(mockPoolQuery).toHaveBeenCalledTimes(3);
  });

  it("uses the 7-day retention window by default", async () => {
    mockPoolQuery.mockResolvedValue({ rowCount: 0 });

    await purgeExpiredIdempotencyRecords();

    expect(mockPoolQuery).toHaveBeenCalledTimes(1);
    expect(mockPoolQuery.mock.calls[0][1]).toEqual([7, 1000]);
  });
});
