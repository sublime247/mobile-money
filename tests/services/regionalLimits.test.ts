/**
 * Regional Provider Limit Service — Unit Tests
 *
 * Covers:
 *  - checkAndRecordVolume: boundary amounts, min_limit_not_met, daily_limit_exceeded
 *  - Concurrent limit saturation (two calls racing to consume the last slot)
 *  - rollbackVolume: compensating DECRBY
 *  - Fail-open behaviour when Redis eval throws
 *  - No regional limit configured → allowed unconditionally
 */

import { RegionalProviderLimitService } from "../../src/services/regionalProviderLimitService";

// ─────────────────────────────────────────────────────────────────────────────
// Mock the Redis client and the DB pool before any imports that resolve them
// ─────────────────────────────────────────────────────────────────────────────

const mockEval    = jest.fn();
const mockGet     = jest.fn();
const mockDecrBy  = jest.fn();

jest.mock("../../src/config/redis", () => ({
  redisClient: {
    eval:   (...args: any[]) => mockEval(...args),
    get:    (...args: any[]) => mockGet(...args),
    decrBy: (...args: any[]) => mockDecrBy(...args),
  },
}));

jest.mock("../../src/config/database", () => ({
  pool: { query: jest.fn() },
}));

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const PROVIDER   = "mtn";
const CURRENCY   = "XAF";   // 0 decimal places → minorUnits === majorUnits
const COUNTRY    = "CM";
const USER_ID    = "user-001";

/** Returns a service instance with getRegionalLimit stubbed to return `limit`. */
function makeService(limit: {
  daily_limit_xaf: number;
  per_transaction_limit_xaf: number;
  currency?: string;
} | null) {
  const svc = new RegionalProviderLimitService();
  jest.spyOn(svc as any, "getRegionalLimit").mockResolvedValue(
    limit
      ? {
          provider_name: PROVIDER,
          region_code: "cm",
          country_code: COUNTRY,
          daily_limit_xaf: limit.daily_limit_xaf,
          per_transaction_limit_xaf: limit.per_transaction_limit_xaf,
          currency: limit.currency ?? CURRENCY,
          is_active: true,
          effective_date: new Date(),
        }
      : null,
  );
  jest.spyOn(svc as any, "getRegionalLimitByRegion").mockResolvedValue(null);
  return svc;
}

beforeEach(() => {
  jest.clearAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// No regional limit configured
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAndRecordVolume — no regional limit configured", () => {
  it("allows any amount without touching Redis", async () => {
    const svc = makeService(null);
    const result = await svc.checkAndRecordVolume(USER_ID, 999_999, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(true);
    expect(mockEval).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Per-transaction size checks (synchronous — no Redis)
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAndRecordVolume — per-transaction size", () => {
  it("rejects amount=0 with min_limit_not_met", async () => {
    const svc = makeService({ daily_limit_xaf: 500_000, per_transaction_limit_xaf: 100_000 });
    const result = await svc.checkAndRecordVolume(USER_ID, 0, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(false);
    expect(result.code).toBe("min_limit_not_met");
    expect(mockEval).not.toHaveBeenCalled();
  });

  it("rejects amount that exceeds the per-transaction ceiling with min_limit_not_met", async () => {
    const svc = makeService({ daily_limit_xaf: 1_000_000, per_transaction_limit_xaf: 50_000 });
    const result = await svc.checkAndRecordVolume(USER_ID, 50_001, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(false);
    expect(result.code).toBe("min_limit_not_met");
    expect(mockEval).not.toHaveBeenCalled();
  });

  it("allows exactly the per-transaction ceiling", async () => {
    const svc = makeService({ daily_limit_xaf: 1_000_000, per_transaction_limit_xaf: 50_000 });
    mockEval.mockResolvedValue("50000");

    const result = await svc.checkAndRecordVolume(USER_ID, 50_000, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(true);
    expect(result.code).toBeUndefined();
  });

  it("allows amount=1 (minimum positive)", async () => {
    const svc = makeService({ daily_limit_xaf: 500_000, per_transaction_limit_xaf: 100_000 });
    mockEval.mockResolvedValue("1");

    const result = await svc.checkAndRecordVolume(USER_ID, 1, PROVIDER, CURRENCY, COUNTRY);
    expect(result.allowed).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 24 h daily cap (via Redis Lua eval)
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAndRecordVolume — 24 h daily cap", () => {
  const DAILY_CAP = 500_000; // XAF (0 dp → same in minor units)
  const PER_TX    = 100_000;

  it("allows a first transaction that fits under the daily cap", async () => {
    const svc = makeService({ daily_limit_xaf: DAILY_CAP, per_transaction_limit_xaf: PER_TX });
    // Redis returns new total = amount (first tx of the day)
    mockEval.mockResolvedValue("100000");

    const result = await svc.checkAndRecordVolume(USER_ID, 100_000, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(true);
    expect(result.currentVolumeMinor).toBe(100_000n);
    expect(result.dailyCapMinor).toBe(BigInt(DAILY_CAP));
  });

  it("allows a transaction that lands exactly on the daily cap", async () => {
    const svc = makeService({ daily_limit_xaf: DAILY_CAP, per_transaction_limit_xaf: PER_TX });
    mockEval.mockResolvedValue(String(DAILY_CAP)); // new total = cap exactly

    const result = await svc.checkAndRecordVolume(USER_ID, 100_000, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(true);
    expect(result.currentVolumeMinor).toBe(BigInt(DAILY_CAP));
  });

  it("rejects a transaction that would push the total 1 unit over the cap", async () => {
    const svc = makeService({ daily_limit_xaf: DAILY_CAP, per_transaction_limit_xaf: PER_TX });
    // After INCRBY the counter would be cap + 1
    mockEval.mockResolvedValue(String(DAILY_CAP + 1));
    mockDecrBy.mockResolvedValue(DAILY_CAP + 1 - 100_000); // compensating DECRBY

    const result = await svc.checkAndRecordVolume(USER_ID, 100_000, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(false);
    expect(result.code).toBe("daily_limit_exceeded");
    // Must roll back the increment
    expect(mockDecrBy).toHaveBeenCalledTimes(1);
  });

  it("includes the previous volume in the rejection result", async () => {
    const svc = makeService({ daily_limit_xaf: DAILY_CAP, per_transaction_limit_xaf: PER_TX });
    const usedBefore = 450_000;
    const attempt    = 100_000;
    mockEval.mockResolvedValue(String(usedBefore + attempt)); // 550_000 > 500_000
    mockDecrBy.mockResolvedValue(usedBefore);

    const result = await svc.checkAndRecordVolume(USER_ID, attempt, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(false);
    expect(result.currentVolumeMinor).toBe(BigInt(usedBefore));
    expect(result.dailyCapMinor).toBe(BigInt(DAILY_CAP));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Concurrent saturation — two calls racing to consume the final slot
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAndRecordVolume — concurrent limit saturation", () => {
  it("only the first concurrent call succeeds; the second is rolled back", async () => {
    const DAILY_CAP = 500_000;
    const PER_TX    = 300_000;
    const svc = makeService({ daily_limit_xaf: DAILY_CAP, per_transaction_limit_xaf: PER_TX });

    // Both calls INCRBY 300_000 on a counter already at 200_000.
    // First caller sees new total = 500_000 (at cap — allowed).
    // Second caller sees new total = 800_000 (over cap — rejected + rollback).
    let callCount = 0;
    mockEval.mockImplementation(() => {
      callCount++;
      return Promise.resolve(callCount === 1 ? "500000" : "800000");
    });
    mockDecrBy.mockResolvedValue(500_000); // after rollback second caller

    const [first, second] = await Promise.all([
      svc.checkAndRecordVolume(USER_ID, 300_000, PROVIDER, CURRENCY, COUNTRY),
      svc.checkAndRecordVolume(USER_ID, 300_000, PROVIDER, CURRENCY, COUNTRY),
    ]);

    // Exactly one allowed, one rejected
    const results = [first, second];
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
    expect(results.filter((r) => !r.allowed)).toHaveLength(1);

    const rejected = results.find((r) => !r.allowed)!;
    expect(rejected.code).toBe("daily_limit_exceeded");
    expect(mockDecrBy).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Fail-open on Redis outage
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAndRecordVolume — Redis outage fail-open", () => {
  it("allows the transaction and does not throw when Redis eval rejects", async () => {
    const svc = makeService({ daily_limit_xaf: 500_000, per_transaction_limit_xaf: 100_000 });
    mockEval.mockRejectedValue(new Error("ECONNREFUSED"));

    const result = await svc.checkAndRecordVolume(USER_ID, 50_000, PROVIDER, CURRENCY, COUNTRY);

    expect(result.allowed).toBe(true);
    // Should not attempt a rollback on outage path
    expect(mockDecrBy).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// rollbackVolume
// ─────────────────────────────────────────────────────────────────────────────

describe("rollbackVolume", () => {
  it("calls DECRBY with the correct minor-unit amount for XAF (0 dp)", async () => {
    const svc = new RegionalProviderLimitService();
    mockDecrBy.mockResolvedValue(400_000);

    await svc.rollbackVolume(USER_ID, 100_000, PROVIDER, CURRENCY);

    expect(mockDecrBy).toHaveBeenCalledTimes(1);
    const [key, amount] = mockDecrBy.mock.calls[0];
    expect(key).toMatch(/^vol:mtn:xaf:user-001:/);
    expect(amount).toBe(100_000); // XAF scale = 0 → minorUnits = majorUnits
  });

  it("calls DECRBY with 2dp minor units for NGN", async () => {
    const svc = new RegionalProviderLimitService();
    mockDecrBy.mockResolvedValue(0);

    await svc.rollbackVolume(USER_ID, 1000.50, PROVIDER, "NGN");

    const [, amount] = mockDecrBy.mock.calls[0];
    expect(amount).toBe(100_050); // 1000.50 NGN = 100050 kobo
  });

  it("does not throw when Redis DECRBY fails", async () => {
    const svc = new RegionalProviderLimitService();
    mockDecrBy.mockRejectedValue(new Error("Redis down"));

    await expect(
      svc.rollbackVolume(USER_ID, 500, PROVIDER, CURRENCY),
    ).resolves.toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getCurrentVolume
// ─────────────────────────────────────────────────────────────────────────────

describe("getCurrentVolume", () => {
  it("returns 0n when the key does not exist in Redis", async () => {
    const svc = new RegionalProviderLimitService();
    mockGet.mockResolvedValue(null);

    const vol = await svc.getCurrentVolume(USER_ID, PROVIDER, CURRENCY);
    expect(vol).toBe(0n);
  });

  it("parses the Redis string as a bigint", async () => {
    const svc = new RegionalProviderLimitService();
    mockGet.mockResolvedValue("250000");

    const vol = await svc.getCurrentVolume(USER_ID, PROVIDER, CURRENCY);
    expect(vol).toBe(250_000n);
  });

  it("returns 0n when Redis get throws", async () => {
    const svc = new RegionalProviderLimitService();
    mockGet.mockRejectedValue(new Error("timeout"));

    const vol = await svc.getCurrentVolume(USER_ID, PROVIDER, CURRENCY);
    expect(vol).toBe(0n);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Boundary: per_transaction_limit_xaf = 0 means no per-tx ceiling
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAndRecordVolume — zero per-tx limit means no ceiling", () => {
  it("skips the per-tx cap when per_transaction_limit_xaf is 0", async () => {
    const svc = makeService({ daily_limit_xaf: 1_000_000, per_transaction_limit_xaf: 0 });
    mockEval.mockResolvedValue("999999");

    const result = await svc.checkAndRecordVolume(USER_ID, 999_999, PROVIDER, CURRENCY, COUNTRY);
    expect(result.allowed).toBe(true);
  });
});
