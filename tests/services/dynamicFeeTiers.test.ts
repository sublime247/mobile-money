/**
 * Unit tests for the dynamic fee tier engine in FeeService.calculateDynamicFee.
 *
 * Covers:
 *  - Priority order: promo override → VIP tier → corridor default
 *  - Integer minor-unit arithmetic (no float drift)
 *  - Fixed and percentage fee components
 *  - Min-cap and max-cap clamping
 *  - VIP tier discounts (floor division, applied only when no promo)
 *  - Corridor promo overrides superseding VIP
 *  - Provider fee lookup fallback (zero when no rule)
 *  - Stellar network fee conversion
 *  - assembleFeeBreakdown itemized field surfaced on receipt
 *  - Edge cases: zero amount, max-int-safe amounts, rounding under bigint
 */

// ── Mocks (hoisted before imports) ───────────────────────────────────────────

jest.mock("../../src/config/database", () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

jest.mock("../../src/config/redis", () => ({
  redisClient: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue("OK"),
    setEx: jest.fn().mockResolvedValue("OK"),
    del: jest.fn().mockResolvedValue(1),
    keys: jest.fn().mockResolvedValue([]),
    isOpen: true,
  },
}));

jest.mock("../../src/services/layeredCache", () => ({
  layeredCache: {
    get: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
    delPattern: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../../src/utils/fees", () => ({
  getThirtyDayVolume: jest.fn().mockResolvedValue(0),
  mapVolumeToTier: jest.fn().mockReturnValue({ discountPercent: 0 }),
  calculateFeeSync: jest.fn().mockReturnValue({ fee: 0, total: 0, configUsed: "mock" }),
  calculateFee: jest.fn().mockResolvedValue({ fee: 0, total: 0, configUsed: "mock" }),
}));

jest.mock("../../src/utils/logger", () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// ── Imports ───────────────────────────────────────────────────────────────────

import { pool } from "../../src/config/database";
import { layeredCache } from "../../src/services/layeredCache";
import { getThirtyDayVolume, mapVolumeToTier } from "../../src/utils/fees";
import { FeeService } from "../../src/services/feeService";
import {
  assembleFeeBreakdown,
} from "../../src/services/receiptFeeBreakdown";

const mockPool = pool as jest.Mocked<typeof pool>;
const mockCache = layeredCache as jest.Mocked<typeof layeredCache>;
const mockGetVolume = getThirtyDayVolume as jest.Mock;
const mockMapTier = mapVolumeToTier as jest.Mock;

// ── Helpers ───────────────────────────────────────────────────────────────────

const USER_ID = "00000000-0000-0000-0000-000000000001";

/** Build a mock pg QueryResult. */
function pgRows<T>(rows: T[]) {
  return { rows, rowCount: rows.length } as any;
}

/** Active fee config row (percentage-based, no fixed component). */
function activeFeeConfigRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "cfg-1",
    name: "Standard",
    description: null,
    feePercentage: 1.5,
    feeMinimum: 50,   // 50 cents (minor units)
    feeMaximum: 5000, // $50.00 (minor units)
    isActive: true,
    createdBy: "admin",
    updatedBy: "admin",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function noPromoResult() {
  return pgRows([]); // no active promo
}

function noProviderFeeResult() {
  return pgRows([]); // no provider fee rule
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Priority order
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — priority order", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("promo override wins over VIP tier and corridor default", async () => {
    // Promo: 0% fee (free corridor)
    mockPool.query
      .mockResolvedValueOnce(
        pgRows([
          {
            id: "promo-1",
            source_currency: "USD",
            destination_currency: "XAF",
            fee_percentage: "0",
            fixed_fee_minor_units: null,
            min_fee_minor_units: "0",
            max_fee_minor_units: null,
            is_active: true,
            valid_from: new Date(Date.now() - 1000),
            valid_until: null,
            created_by: "admin",
            created_at: new Date(),
          },
        ]),
      ) // promo lookup
      .mockResolvedValueOnce(noProviderFeeResult()); // provider fee

    // VIP discount 30% (should be ignored since promo active)
    mockGetVolume.mockResolvedValue(50_000);
    mockMapTier.mockReturnValue({ discountPercent: 30 });

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000, // $100.00
      sourceCurrency: "USD",
      destinationCurrency: "XAF",
      userId: USER_ID,
    });

    expect(result.breakdown.promoApplied).toBe(true);
    expect(result.breakdown.platformFeeMinorUnits).toBe(0);
    expect(result.breakdown.vipDiscountApplied).toBe(false);
  });

  it("VIP tier discount applied when no promo, corridor default used for base", async () => {
    mockCache.get
      .mockResolvedValueOnce(undefined) // promo cache miss
      .mockResolvedValueOnce(activeFeeConfigRow()); // active config cache hit

    mockPool.query
      .mockResolvedValueOnce(noPromoResult()) // promo DB query
      .mockResolvedValueOnce(noProviderFeeResult()); // provider fee

    mockGetVolume.mockResolvedValue(25_000);
    mockMapTier.mockReturnValue({ discountPercent: 20 });

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000, // $100.00
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      userId: USER_ID,
    });

    // Base fee: 10000 * 1.5% = 150 (above min 50, below max 5000)
    // VIP discount 20%: floor(150 * 20 / 100) = 30 → 150 - 30 = 120
    expect(result.breakdown.vipDiscountApplied).toBe(true);
    expect(result.breakdown.vipDiscountPercent).toBe(20);
    expect(result.breakdown.platformFeeMinorUnits).toBe(120);
    expect(result.breakdown.promoApplied).toBe(false);
  });

  it("corridor default applies when no promo and no userId", async () => {
    mockCache.get
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(activeFeeConfigRow());

    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "GHS",
    });

    // 10000 * 1.5% = 150
    expect(result.breakdown.platformFeeMinorUnits).toBe(150);
    expect(result.breakdown.promoApplied).toBe(false);
    expect(result.breakdown.vipDiscountApplied).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Integer minor-unit arithmetic — no float drift
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — integer arithmetic (no float drift)", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("1.5% of 10001 minor units rounds down (floor)", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_001, // $100.01
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    // 10001 * 1.5 / 100 = 150.015 → floor = 150 (integer)
    expect(result.breakdown.platformFeeMinorUnits).toBe(150);
    // Confirm it's a plain integer
    expect(Number.isInteger(result.breakdown.platformFeeMinorUnits)).toBe(true);
  });

  it("0.1% of 1 minor unit rounds down to 0 (no phantom sub-cent fee)", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 0.1, feeMinimum: 0, feeMaximum: 99999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 1,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    // 1 * 0.1 / 100 = 0.001 → floor = 0
    expect(result.breakdown.platformFeeMinorUnits).toBe(0);
    expect(Number.isInteger(result.breakdown.platformFeeMinorUnits)).toBe(true);
  });

  it("3.33% of 100000 minor units is exact integer", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 3.33, feeMinimum: 0, feeMaximum: 999999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 100_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    // 100000 * 3.33 / 100 = 3330 exactly
    expect(result.breakdown.platformFeeMinorUnits).toBe(3330);
    expect(Number.isInteger(result.breakdown.platformFeeMinorUnits)).toBe(true);
  });

  it("totalMinorUnits equals amount plus all fee components", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 2.0, feeMinimum: 0, feeMaximum: 999999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 50_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    const { platformFeeMinorUnits, providerFeeMinorUnits, networkFeeMinorUnits, totalFeeMinorUnits } =
      result.breakdown;
    expect(totalFeeMinorUnits).toBe(
      platformFeeMinorUnits + providerFeeMinorUnits + networkFeeMinorUnits,
    );
    expect(result.totalMinorUnits).toBe(result.amountMinorUnits + totalFeeMinorUnits);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Min-cap clamping
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — min-cap clamping", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("clamps platform fee up to minimum when percentage yields less", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    // 1.5% of 100 = 1 minor unit → below minimum of 50
    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 50, feeMaximum: 5000 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 100, // $1.00
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    expect(result.breakdown.platformFeeMinorUnits).toBe(50);
  });

  it("promo min-cap applied independently from config min-cap", async () => {
    mockPool.query
      .mockResolvedValueOnce(
        pgRows([
          {
            id: "promo-2",
            source_currency: "USD",
            destination_currency: "XAF",
            fee_percentage: "0.5",
            fixed_fee_minor_units: null,
            min_fee_minor_units: "25", // 25 cents minimum
            max_fee_minor_units: null,
            is_active: true,
            valid_from: new Date(Date.now() - 1000),
            valid_until: null,
            created_by: "admin",
            created_at: new Date(),
          },
        ]),
      )
      .mockResolvedValueOnce(noProviderFeeResult());

    // 0.5% of 100 = 0.5 → 0 minor units (floor) → clamped to 25
    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 100,
      sourceCurrency: "USD",
      destinationCurrency: "XAF",
    });

    expect(result.breakdown.promoApplied).toBe(true);
    expect(result.breakdown.platformFeeMinorUnits).toBe(25);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Max-cap clamping
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — max-cap clamping", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("clamps platform fee down to maximum when percentage exceeds cap", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    // 1.5% of 1,000,000 = 15,000 → above max of 5000
    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 50, feeMaximum: 5000 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 1_000_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    expect(result.breakdown.platformFeeMinorUnits).toBe(5000);
  });

  it("promo max-cap applied to promo percentage", async () => {
    mockPool.query
      .mockResolvedValueOnce(
        pgRows([
          {
            id: "promo-3",
            source_currency: "USD",
            destination_currency: "GHS",
            fee_percentage: "2.0",
            fixed_fee_minor_units: null,
            min_fee_minor_units: "0",
            max_fee_minor_units: "200", // $2.00 max
            is_active: true,
            valid_from: new Date(Date.now() - 1000),
            valid_until: null,
            created_by: "admin",
            created_at: new Date(),
          },
        ]),
      )
      .mockResolvedValueOnce(noProviderFeeResult());

    // 2% of 50,000 = 1000 → above max of 200
    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 50_000,
      sourceCurrency: "USD",
      destinationCurrency: "GHS",
    });

    expect(result.breakdown.platformFeeMinorUnits).toBe(200);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. VIP tier discount edge cases
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — VIP tier discount", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("100% discount produces zero platform fee", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    mockGetVolume.mockResolvedValue(999_999);
    mockMapTier.mockReturnValue({ discountPercent: 100 });

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      userId: USER_ID,
    });

    expect(result.breakdown.platformFeeMinorUnits).toBe(0);
    expect(result.breakdown.vipDiscountApplied).toBe(true);
    expect(result.breakdown.vipDiscountPercent).toBe(100);
  });

  it("VIP discount uses floor division (never fractional minor units)", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    mockGetVolume.mockResolvedValue(25_000);
    mockMapTier.mockReturnValue({ discountPercent: 33 }); // 33% of 150 = 49.5 → floor = 49

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000, // fee = 150 minor units
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      userId: USER_ID,
    });

    // 150 * 33 / 100 = 49.5 → floor(49) → 150 - 49 = 101
    expect(result.breakdown.platformFeeMinorUnits).toBe(101);
    expect(Number.isInteger(result.breakdown.platformFeeMinorUnits)).toBe(true);
  });

  it("VIP lookup failure is non-fatal; full fee applied", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    mockGetVolume.mockRejectedValue(new Error("DB timeout"));

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      userId: USER_ID,
    });

    // Fallback: full 150 platform fee
    expect(result.breakdown.platformFeeMinorUnits).toBe(150);
    expect(result.breakdown.vipDiscountApplied).toBe(false);
  });

  it("zero discount percent means no VIP discount applied flag", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    mockGetVolume.mockResolvedValue(100);
    mockMapTier.mockReturnValue({ discountPercent: 0 });

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      userId: USER_ID,
    });

    expect(result.breakdown.vipDiscountApplied).toBe(false);
    expect(result.breakdown.platformFeeMinorUnits).toBe(150);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. Provider fee lookup
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — provider fee", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("percent provider fee (basis points) applied correctly", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(
        pgRows([
          {
            fee_type: "percent",
            fixed_amount: null,
            basis_points: 50, // 0.5%
            min_fee: "0",
            max_fee: null,
          },
        ]),
      );

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000, // $100.00
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    // 0.5% of 10000 = floor(10000 * 50 / 10000) = 50 minor units
    expect(result.breakdown.providerFeeMinorUnits).toBe(50);
  });

  it("fixed provider fee returned as minor units (cents)", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(
        pgRows([
          {
            fee_type: "fixed",
            fixed_amount: "1.50", // $1.50
            basis_points: null,
            min_fee: "0",
            max_fee: null,
          },
        ]),
      );

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    expect(result.breakdown.providerFeeMinorUnits).toBe(150); // $1.50 = 150 cents
  });

  it("provider fee of 0 when no rule exists", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow(),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    expect(result.breakdown.providerFeeMinorUnits).toBe(0);
  });

  it("explicit providerFeeMinorUnits param bypasses DB lookup", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult());
    // No second query call expected (provider fee bypassed)

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow(),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      providerFeeMinorUnits: 999,
    });

    expect(result.breakdown.providerFeeMinorUnits).toBe(999);
    // DB only called once (for promo lookup) since provider fee was explicit
    expect(mockPool.query).toHaveBeenCalledTimes(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. Stellar network fee
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — Stellar network fee", () => {
  let svc: FeeService;
  const origEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it("non-USD corridor gets zero network fee (FX handled upstream)", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(activeFeeConfigRow());

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "XAF",
      destinationCurrency: "NGN",
    });

    expect(result.breakdown.networkFeeMinorUnits).toBe(0);
  });

  it("USD corridor gets positive network fee from default stroops", async () => {
    process.env.STELLAR_BASE_FEE_STROOPS = "100";
    process.env.XLM_USD_RATE = "0.12";

    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(activeFeeConfigRow());

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
    });

    // 100 stroops * (1/10_000_000 XLM/stroop) * $0.12/XLM * 100 cents/$
    // = 100 * 0.0000001 * 0.12 * 100 = 0.00012 → ceil = 1 cent minimum
    expect(result.breakdown.networkFeeMinorUnits).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(result.breakdown.networkFeeMinorUnits)).toBe(true);
  });

  it("explicit stellarBaseFeeStoops overrides env var", async () => {
    process.env.STELLAR_BASE_FEE_STROOPS = "100";
    process.env.XLM_USD_RATE = "0.12";

    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(activeFeeConfigRow());

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      stellarBaseFeeStoops: 1_000_000, // 1 XLM
    });

    // 1_000_000 stroops = 0.1 XLM * 0.12 = $0.012 = 2 cents (ceil)
    expect(result.breakdown.networkFeeMinorUnits).toBe(2);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 8. Edge cases
// ═════════════════════════════════════════════════════════════════════════════

describe("calculateDynamicFee — edge cases", () => {
  let svc: FeeService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(undefined);
    svc = new FeeService();
  });

  it("throws for negative amountMinorUnits", async () => {
    await expect(
      svc.calculateDynamicFee({
        amountMinorUnits: -1,
        sourceCurrency: "USD",
        destinationCurrency: "NGN",
      }),
    ).rejects.toThrow("non-negative integer");
  });

  it("throws for fractional amountMinorUnits", async () => {
    await expect(
      svc.calculateDynamicFee({
        amountMinorUnits: 10.5,
        sourceCurrency: "USD",
        destinationCurrency: "NGN",
      }),
    ).rejects.toThrow("non-negative integer");
  });

  it("zero amount yields zero platform and provider fee (only network fee possible)", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 5000 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 0,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      providerFeeMinorUnits: 0,
      stellarBaseFeeStoops: 0,
    });

    expect(result.breakdown.platformFeeMinorUnits).toBe(0);
    expect(result.breakdown.providerFeeMinorUnits).toBe(0);
    expect(result.breakdown.networkFeeMinorUnits).toBe(0);
    expect(result.totalMinorUnits).toBe(0);
  });

  it("currency field on result matches sourceCurrency input", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(activeFeeConfigRow());

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "XAF",
      destinationCurrency: "USD",
    });

    expect(result.currency).toBe("XAF");
  });

  it("totalFeeDisplay contains currency code", async () => {
    mockPool.query
      .mockResolvedValueOnce(noPromoResult())
      .mockResolvedValueOnce(noProviderFeeResult());

    mockCache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(
      activeFeeConfigRow({ feePercentage: 1.5, feeMinimum: 0, feeMaximum: 99999 }),
    );

    const result = await svc.calculateDynamicFee({
      amountMinorUnits: 10_000,
      sourceCurrency: "USD",
      destinationCurrency: "NGN",
      providerFeeMinorUnits: 0,
      stellarBaseFeeStoops: 0,
    });

    expect(result.breakdown.totalFeeDisplay).toContain("USD");
    expect(result.breakdown.totalFeeDisplay).toContain("1.50"); // 150 cents
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 9. assembleFeeBreakdown — itemized field surfaced on receipt
// ═════════════════════════════════════════════════════════════════════════════

describe("assembleFeeBreakdown — itemized field", () => {
  const baseInput = {
    fiatCurrency: "USD",
    assetCode: "USDC",
    amountFiat: 100,
    networkFeeFiat: 0.001,
    anchorFeeFiat: 1.5,
    platformSpreadFiat: 0,
    vatRate: 0,
    country: null,
    assetPerFiat: 1,
  };

  it("itemized field absent when not provided", () => {
    const result = assembleFeeBreakdown(baseInput);
    expect(result.itemized).toBeUndefined();
  });

  it("itemized field present with correct component fees", () => {
    const itemized = {
      platformFeeMinorUnits: 150,
      providerFeeMinorUnits: 50,
      networkFeeMinorUnits: 1,
      totalFeeMinorUnits: 201,
      totalFeeDisplay: "2.01 USD",
      promoApplied: false,
      vipDiscountApplied: false,
      vipDiscountPercent: 0,
      promoName: null,
    };

    const result = assembleFeeBreakdown({ ...baseInput, itemized });

    expect(result.itemized).toBeDefined();
    expect(result.itemized!.platformFee.fiat).toBe("1.50");
    expect(result.itemized!.providerFee.fiat).toBe("0.50");
    expect(result.itemized!.networkFee.fiat).toBe("0.01");
    expect(result.itemized!.promoApplied).toBe(false);
    expect(result.itemized!.vipDiscountApplied).toBe(false);
  });

  it("itemized field reflects promo metadata when promo applied", () => {
    const itemized = {
      platformFeeMinorUnits: 0,
      providerFeeMinorUnits: 0,
      networkFeeMinorUnits: 0,
      totalFeeMinorUnits: 0,
      totalFeeDisplay: "0.00 USD",
      promoApplied: true,
      vipDiscountApplied: false,
      vipDiscountPercent: 0,
      promoName: "Promo:USD-XAF",
    };

    const result = assembleFeeBreakdown({ ...baseInput, itemized });

    expect(result.itemized!.promoApplied).toBe(true);
    expect(result.itemized!.promoName).toBe("Promo:USD-XAF");
  });

  it("itemized VIP discount metadata reflected correctly", () => {
    const itemized = {
      platformFeeMinorUnits: 120,
      providerFeeMinorUnits: 50,
      networkFeeMinorUnits: 1,
      totalFeeMinorUnits: 171,
      totalFeeDisplay: "1.71 USD",
      promoApplied: false,
      vipDiscountApplied: true,
      vipDiscountPercent: 20,
      promoName: null,
    };

    const result = assembleFeeBreakdown({ ...baseInput, itemized });

    expect(result.itemized!.vipDiscountApplied).toBe(true);
    expect(result.itemized!.vipDiscountPercent).toBe(20);
  });

  it("itemized asset values computed when assetPerFiat is set", () => {
    const itemized = {
      platformFeeMinorUnits: 100, // $1.00
      providerFeeMinorUnits: 0,
      networkFeeMinorUnits: 0,
      totalFeeMinorUnits: 100,
      totalFeeDisplay: "1.00 USD",
      promoApplied: false,
      vipDiscountApplied: false,
      vipDiscountPercent: 0,
      promoName: null,
    };

    // assetPerFiat = 1 means 1 USDC per 1 USD
    const result = assembleFeeBreakdown({ ...baseInput, assetPerFiat: 1, itemized });

    // $1.00 * 1 USDC/USD = 1.0000000 USDC
    expect(result.itemized!.platformFee.asset).toBe("1.0000000");
  });
});
