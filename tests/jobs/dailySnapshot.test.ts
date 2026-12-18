/**
 * Unit tests for the daily balance snapshot job and PnL aggregation.
 *
 * Covers:
 *  - runSnapshotJob idempotency (ON CONFLICT DO NOTHING — second run skips rows)
 *  - Variance detection surfaced in result without throwing
 *  - Fatal errors rethrown from runSnapshotJob
 *  - Legacy snapshot failure treated as non-fatal
 *  - runDailyPnlJob: fee revenue, FX spread, Stellar fee math
 *  - runDailyPnlJob: upsert flag on re-run
 *  - Pure arithmetic helpers: toUnits, fromUnits, computeVariance
 */

// ── Mocks ────────────────────────────────────────────────────────────────────

jest.mock("../../src/config/database", () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  queryRead: jest.fn(),
  queryWrite: jest.fn(),
}));

jest.mock("../../src/utils/logger", () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// runDailyBalanceSnapshot is imported directly — mock at module level
jest.mock("../../src/services/dailyBalanceSnapshotService", () => ({
  runDailyBalanceSnapshot: jest.fn(),
  SnapshotAssertionError: class SnapshotAssertionError extends Error {
    constructor(public summary: unknown) {
      super("variance");
      this.name = "SnapshotAssertionError";
    }
  },
  toUnits: jest.requireActual("../../src/services/dailyBalanceSnapshotService").toUnits,
  fromUnits: jest.requireActual("../../src/services/dailyBalanceSnapshotService").fromUnits,
  computeVariance: jest.requireActual("../../src/services/dailyBalanceSnapshotService").computeVariance,
  netActivityUnits: jest.requireActual("../../src/services/dailyBalanceSnapshotService").netActivityUnits,
  FLOAT_LEDGER_ACCOUNT_CODE: "1100",
}));

jest.mock("../../src/services/snapshotService", () => ({
  SnapshotService: jest.fn().mockImplementation(() => ({
    performDailySnapshot: jest.fn().mockResolvedValue({
      snapshotDate: "2026-12-19",
      totalBalance: "1000000",
      dailyVolume: "50000",
      transactionCount: 42,
    }),
  })),
}));

// ── Imports ───────────────────────────────────────────────────────────────────

import { pool } from "../../src/config/database";
import { runSnapshotJob } from "../../src/jobs/snapshotJob";
import { runDailyPnlJob } from "../../src/jobs/pnl";
import {
  runDailyBalanceSnapshot,
  SnapshotAssertionError,
  toUnits,
  fromUnits,
  computeVariance,
  netActivityUnits,
} from "../../src/services/dailyBalanceSnapshotService";

const mockPool = pool as jest.Mocked<typeof pool>;
const mockRunSnapshot = runDailyBalanceSnapshot as jest.Mock;

// ── Helpers ───────────────────────────────────────────────────────────────────

function pgRows<T>(rows: T[]) {
  return { rows, rowCount: rows.length } as any;
}

function goodSummary(date = "2026-12-19") {
  return {
    snapshotDate: date,
    accountsSnapshotted: 5,
    alreadySnapshotted: 0,
    unverified: [],
  };
}

function idempotentSummary(date = "2026-12-19") {
  return {
    snapshotDate: date,
    accountsSnapshotted: 0,
    alreadySnapshotted: 5,
    unverified: [],
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Pure arithmetic helpers (toUnits, fromUnits, computeVariance)
// ═════════════════════════════════════════════════════════════════════════════

describe("toUnits / fromUnits — exact BigInt arithmetic", () => {
  it("toUnits converts integer string to scaled bigint", () => {
    expect(toUnits("100")).toBe(1_000_000_000_000_000n); // 100 * 10^13? no — SCALE=7
    // 100 → 100 * 10^7 = 1_000_000_000
    expect(toUnits("100")).toBe(1_000_000_000n);
  });

  it("toUnits converts decimal string with 7 dp", () => {
    expect(toUnits("1.0000001")).toBe(10_000_001n);
  });

  it("toUnits handles zero", () => {
    expect(toUnits("0")).toBe(0n);
    expect(toUnits(0)).toBe(0n);
  });

  it("toUnits handles null/undefined as 0", () => {
    expect(toUnits(null)).toBe(0n);
    expect(toUnits(undefined)).toBe(0n);
    expect(toUnits("")).toBe(0n);
  });

  it("toUnits handles negative values", () => {
    expect(toUnits("-50")).toBe(-500_000_000n);
  });

  it("fromUnits round-trips with toUnits", () => {
    const cases = ["0", "1.0000000", "123.4567890", "9999999.9999999"];
    for (const c of cases) {
      const units = toUnits(c);
      // Normalize expected: pad frac to 7 dp
      const [whole, frac = ""] = c.replace(/^-/, "").split(".");
      const expected = `${c.startsWith("-") ? "-" : ""}${whole}.${(frac + "0000000").slice(0, 7)}`;
      expect(fromUnits(units)).toBe(expected);
    }
  });

  it("fromUnits handles negative bigint", () => {
    expect(fromUnits(-10_000_000n)).toBe("-1.0000000");
  });
});

describe("netActivityUnits", () => {
  it("credit-normal: net = credits - debits", () => {
    expect(netActivityUnits(100n, 30n, "credit")).toBe(70n);
  });

  it("debit-normal: net = debits - credits", () => {
    expect(netActivityUnits(100n, 30n, "debit")).toBe(70n);
  });

  it("credit-normal with more debits than credits gives negative net", () => {
    expect(netActivityUnits(10n, 50n, "credit")).toBe(-40n);
  });
});

describe("computeVariance", () => {
  it("returns 0 when closing = opening + net activity (credit-normal)", () => {
    // opening=100, credits=50, debits=20 → net=30 → expected closing=130
    expect(computeVariance(100n, 50n, 20n, 130n, "credit")).toBe(0n);
  });

  it("returns 0 when closing = opening + net activity (debit-normal)", () => {
    // opening=100, debits=50, credits=20 → net=30 → expected closing=130
    expect(computeVariance(100n, 20n, 50n, 130n, "debit")).toBe(0n);
  });

  it("returns positive variance when closing is too high (extra credit)", () => {
    // opening=100, credits=50, debits=20, actual closing=135 (should be 130)
    expect(computeVariance(100n, 50n, 20n, 135n, "credit")).toBe(5n);
  });

  it("returns negative variance when closing is too low (missing credit)", () => {
    // opening=100, credits=50, debits=20, actual closing=125 (should be 130)
    expect(computeVariance(100n, 50n, 20n, 125n, "credit")).toBe(-5n);
  });

  it("handles zero activity", () => {
    expect(computeVariance(500n, 0n, 0n, 500n, "credit")).toBe(0n);
    expect(computeVariance(500n, 0n, 0n, 501n, "credit")).toBe(1n);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. runSnapshotJob — idempotency and error handling
// ═════════════════════════════════════════════════════════════════════════════

describe("runSnapshotJob — idempotency", () => {
  beforeEach(() => jest.clearAllMocks());

  it("first run: snapshots accounts and returns correct counts", async () => {
    mockRunSnapshot.mockResolvedValueOnce(goodSummary());

    const result = await runSnapshotJob("2026-12-19");

    expect(mockRunSnapshot).toHaveBeenCalledWith("2026-12-19");
    expect(result.accountsSnapshotted).toBe(5);
    expect(result.alreadySnapshotted).toBe(0);
    expect(result.unverifiedCount).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("second run for same date: ON CONFLICT skips rows, alreadySnapshotted = 5", async () => {
    mockRunSnapshot.mockResolvedValueOnce(idempotentSummary());

    const result = await runSnapshotJob("2026-12-19");

    expect(result.accountsSnapshotted).toBe(0);
    expect(result.alreadySnapshotted).toBe(5);
    expect(result.unverifiedCount).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("re-running multiple times never duplicates rows (always idempotent)", async () => {
    mockRunSnapshot
      .mockResolvedValueOnce(goodSummary("2026-12-20"))
      .mockResolvedValueOnce(idempotentSummary("2026-12-20"))
      .mockResolvedValueOnce(idempotentSummary("2026-12-20"));

    const r1 = await runSnapshotJob("2026-12-20");
    const r2 = await runSnapshotJob("2026-12-20");
    const r3 = await runSnapshotJob("2026-12-20");

    expect(r1.accountsSnapshotted).toBe(5);
    expect(r2.accountsSnapshotted).toBe(0);
    expect(r3.accountsSnapshotted).toBe(0);
    // No duplicates — total unique snapshots always 5
    expect(r2.alreadySnapshotted).toBe(5);
  });

  it("legacySummaryRan is true when legacy service succeeds", async () => {
    mockRunSnapshot.mockResolvedValueOnce(goodSummary());

    const result = await runSnapshotJob("2026-12-19");

    expect(result.legacySummaryRan).toBe(true);
  });

  it("legacySummaryRan is false and error recorded when legacy service fails", async () => {
    mockRunSnapshot.mockResolvedValueOnce(goodSummary());

    // Override SnapshotService mock for this test
    const { SnapshotService } = require("../../src/services/snapshotService");
    SnapshotService.mockImplementationOnce(() => ({
      performDailySnapshot: jest.fn().mockRejectedValue(new Error("Email service down")),
    }));

    const result = await runSnapshotJob("2026-12-19");

    expect(result.legacySummaryRan).toBe(false);
    expect(result.errors.some((e) => e.includes("Legacy snapshot failed"))).toBe(true);
  });
});

describe("runSnapshotJob — variance / assertion errors", () => {
  beforeEach(() => jest.clearAllMocks());

  it("captures unverified accounts in result without rethrowing", async () => {
    const unverified = [
      { accountType: "merchant", accountId: "m1", currency: "USD", variance: "5.0000000" },
      { accountType: "liquidity_provider", accountId: "mtn", currency: "USD", variance: "-2.0000000" },
    ];
    const summary = {
      snapshotDate: "2026-12-19",
      accountsSnapshotted: 3,
      alreadySnapshotted: 0,
      unverified,
    };

    // SnapshotAssertionError is thrown by runDailyBalanceSnapshot
    const { SnapshotAssertionError: SAE } = require("../../src/services/dailyBalanceSnapshotService");
    mockRunSnapshot.mockRejectedValueOnce(new SAE(summary));

    const result = await runSnapshotJob("2026-12-19");

    expect(result.unverifiedCount).toBe(2);
    expect(result.accountsSnapshotted).toBe(3);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("Variance detected");
  });

  it("rethrows fatal (non-assertion) errors", async () => {
    mockRunSnapshot.mockRejectedValueOnce(new Error("DB connection lost"));

    await expect(runSnapshotJob("2026-12-19")).rejects.toThrow("DB connection lost");
  });

  it("snapshotDate in result matches input date", async () => {
    mockRunSnapshot.mockResolvedValueOnce(goodSummary("2026-01-15"));

    const result = await runSnapshotJob("2026-01-15");

    expect(result.snapshotDate).toBe("2026-01-15");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. runDailyPnlJob — PnL math
// ═════════════════════════════════════════════════════════════════════════════

describe("runDailyPnlJob — PnL computation", () => {
  beforeEach(() => jest.clearAllMocks());

  function mockPnlQueries(
    feeRevenue: string,
    fxSpread: string,
    stellarFees: string,
    xmax = "0",
  ) {
    mockPool.query
      .mockResolvedValueOnce(pgRows([{ total: feeRevenue }]))   // fee revenue
      .mockResolvedValueOnce(pgRows([{ total: fxSpread }]))     // FX spread
      .mockResolvedValueOnce(pgRows([{ total: stellarFees }]))  // Stellar fees
      .mockResolvedValueOnce(pgRows([{ xmax }]));               // upsert
  }

  it("pnl = feeRevenue + fxSpread − stellarFees", async () => {
    mockPnlQueries("1000", "250", "50");

    const result = await runDailyPnlJob("2026-12-19");

    expect(result.feeRevenue).toBe(1000);
    expect(result.fxSpreadRevenue).toBe(250);
    expect(result.stellarBaseFees).toBe(50);
    expect(result.pnl).toBe(1200); // 1000 + 250 - 50
  });

  it("pnl is negative when costs exceed revenue", async () => {
    mockPnlQueries("100", "0", "500");

    const result = await runDailyPnlJob("2026-12-19");

    expect(result.pnl).toBe(-400); // 100 + 0 - 500
  });

  it("all zeros on a day with no ledger activity", async () => {
    mockPnlQueries("0", "0", "0");

    const result = await runDailyPnlJob("2026-12-19");

    expect(result.feeRevenue).toBe(0);
    expect(result.fxSpreadRevenue).toBe(0);
    expect(result.stellarBaseFees).toBe(0);
    expect(result.pnl).toBe(0);
  });

  it("date defaults to yesterday when not provided", async () => {
    mockPnlQueries("500", "100", "10");

    const result = await runDailyPnlJob();

    // Should be yesterday's UTC date
    const yesterday = new Date();
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const expectedDate = yesterday.toISOString().slice(0, 10);

    expect(result.date).toBe(expectedDate);
  });

  it("wasUpsert = false on first insert (xmax = 0)", async () => {
    mockPnlQueries("1000", "200", "30", "0");

    const result = await runDailyPnlJob("2026-12-19");

    expect(result.wasUpsert).toBe(false);
  });

  it("wasUpsert = true when re-running for same date (xmax != 0)", async () => {
    mockPnlQueries("1000", "200", "30", "12345"); // non-zero xmax = update path

    const result = await runDailyPnlJob("2026-12-19");

    expect(result.wasUpsert).toBe(true);
  });

  it("re-running does not double-count revenue (idempotent via upsert)", async () => {
    // First run
    mockPnlQueries("1000", "200", "30", "0");
    const r1 = await runDailyPnlJob("2026-12-19");

    // Second run (same day, same numbers from ledger)
    mockPnlQueries("1000", "200", "30", "99");
    const r2 = await runDailyPnlJob("2026-12-19");

    // Both produce the same pnl — no double-counting
    expect(r1.pnl).toBe(r2.pnl);
    expect(r2.wasUpsert).toBe(true);
  });

  it("includes date field in result", async () => {
    mockPnlQueries("0", "0", "0");

    const result = await runDailyPnlJob("2026-04-01");

    expect(result.date).toBe("2026-04-01");
  });

  it("queries fee accounts 4100 and 4200 for fee revenue", async () => {
    mockPnlQueries("500", "0", "0");

    await runDailyPnlJob("2026-12-19");

    const firstCall = mockPool.query.mock.calls[0];
    expect(firstCall[1][0]).toContain("4100");
    expect(firstCall[1][0]).toContain("4200");
  });

  it("queries account 4300 for FX spread revenue", async () => {
    mockPnlQueries("0", "300", "0");

    await runDailyPnlJob("2026-12-19");

    const secondCall = mockPool.query.mock.calls[1];
    expect(secondCall[1][0]).toBe("4300");
  });

  it("queries account 5100 for Stellar fees", async () => {
    mockPnlQueries("0", "0", "75");

    await runDailyPnlJob("2026-12-19");

    const thirdCall = mockPool.query.mock.calls[2];
    expect(thirdCall[1][0]).toBe("5100");
  });

  it("handles decimal values correctly", async () => {
    mockPnlQueries("1234.567890", "98.765432", "12.345678");

    const result = await runDailyPnlJob("2026-12-19");

    expect(result.feeRevenue).toBeCloseTo(1234.567890, 5);
    expect(result.fxSpreadRevenue).toBeCloseTo(98.765432, 5);
    expect(result.stellarBaseFees).toBeCloseTo(12.345678, 5);
    // pnl ≈ 1234.567890 + 98.765432 - 12.345678 = 1320.987644
    expect(result.pnl).toBeCloseTo(1320.987644, 4);
  });
});
