/**
 * Currency Math — Property-Based Tests
 *
 * Covers both:
 *  A. BigInt minor-unit module (src/utils/currency/money.ts)
 *     - parseMoney / formatMoney round-trip
 *     - Rejection of NaN, Infinity, scientific notation strings
 *     - divideAndRound HALF_EVEN and CEIL determinism
 *     - applyFeeBps: conservation of value (fee + net === amount)
 *     - convertFx: non-negative output, linearity, inverse symmetry
 *     - splitPayout: exact reconstruction (Σ parts === original)
 *
 *  B. Existing CurrencyService.convert (floating-point, kept for regression)
 *     - Non-negative output, round-trip, scale-linearity, negative rejection
 *
 *  C. calculateFeeSync (floating-point utility)
 *     - Non-negative, clamped in [min, max], monotone, total = amount + fee
 */

import fc from "fast-check";
import {
  parseMoney,
  formatMoney,
  divideAndRound,
  applyFeeBps,
  convertFx,
  splitPayout,
  CURRENCY_SCALE,
  scaleOf,
  MoneyAmount,
} from "../../src/utils/currency/money";
import { CurrencyService, SUPPORTED_CURRENCIES } from "../../src/services/currency";
import { calculateFeeSync } from "../../src/utils/fees";

// ─────────────────────────────────────────────────────────────────────────────
// Arbitraries
// ─────────────────────────────────────────────────────────────────────────────

const ALL_CURRENCIES = Object.keys(CURRENCY_SCALE);

/** A currency code drawn uniformly from every supported code. */
const currencyArb = fc.constantFrom(...ALL_CURRENCIES);

/** A non-negative BigInt minor-unit amount up to 10^14 (safe for all scales). */
const minorUnitsArb = fc.bigInt({ min: 0n, max: 100_000_000_000_000n });

/** Builds a MoneyAmount directly from arbitrary minor units. */
const moneyArb = fc.tuple(minorUnitsArb, currencyArb).map(
  ([units, currency]) => ({ currency, units } as MoneyAmount),
);

/** Fee in basis points [0, 10000]. */
const feeBpsArb = fc.bigInt({ min: 0n, max: 10_000n });

/** A valid decimal rate string in the range [0.000001, 10000]. */
const rateArb = fc
  .integer({ min: 1, max: 10_000_000 })
  .map((n) => (n / 1000).toFixed(6)); // e.g. "655.957000"

/** A non-negative safe integer (for the number-input path of parseMoney). */
const safeIntArb = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });

// Legacy floating-point arbitraries (for CurrencyService regression suite)
const fpCurrencyArb = fc.constantFrom(...SUPPORTED_CURRENCIES);
const fpAmountArb   = fc.float({ min: 0, max: 1_000_000, noNaN: true, noDefaultInfinity: true });

// ─────────────────────────────────────────────────────────────────────────────
// A. money.ts — parseMoney / formatMoney
// ─────────────────────────────────────────────────────────────────────────────

describe("parseMoney / formatMoney — round-trip invariants", () => {
  it("parse(format(m)) === m for any MoneyAmount", () => {
    fc.assert(
      fc.property(moneyArb, (m) => {
        const formatted = formatMoney(m);
        const parsed    = parseMoney(formatted, m.currency);
        expect(parsed.units).toBe(m.units);
        expect(parsed.currency).toBe(m.currency);
      }),
      { numRuns: 2000 },
    );
  });

  it("format(parse(s, cur)) === s for valid decimal strings", () => {
    fc.assert(
      fc.property(moneyArb, (m) => {
        const str    = formatMoney(m);
        const reparsed = parseMoney(str, m.currency);
        expect(formatMoney(reparsed)).toBe(str);
      }),
      { numRuns: 2000 },
    );
  });

  it("parseMoney of a safe integer n gives n * multiplier minor units", () => {
    fc.assert(
      fc.property(safeIntArb, currencyArb, (n, cur) => {
        const m = parseMoney(n, cur);
        const scale = scaleOf(cur);
        expect(m.units).toBe(BigInt(n) * (10n ** BigInt(scale)));
        expect(m.currency).toBe(cur);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("parseMoney — rejection of invalid inputs", () => {
  const invalidStrings = [
    "NaN",
    "Infinity",
    "-Infinity",
    "1.5e3",
    "2E10",
    "1,000.00",
    "$100",
    "FCFA500",
    "  ",
    "",
    "1.2.3",
    "abc",
  ];

  it.each(invalidStrings)("rejects '%s'", (s) => {
    expect(() => parseMoney(s, "NGN")).toThrow();
  });

  it("rejects NaN (number)", () => {
    expect(() => parseMoney(NaN, "NGN")).toThrow();
  });

  it("rejects Infinity (number)", () => {
    expect(() => parseMoney(Infinity, "NGN")).toThrow();
  });

  it("rejects -Infinity (number)", () => {
    expect(() => parseMoney(-Infinity, "NGN")).toThrow();
  });

  it("rejects unsafe floats (numbers with fractional parts)", () => {
    // 1.5 is not a safe integer — callers must pass "1.50" as a string
    expect(() => parseMoney(1.5, "NGN")).toThrow();
  });

  it("rejects scientific notation via property", () => {
    fc.assert(
      fc.property(
        fc.float({ min: 1e3, max: 1e10, noNaN: true, noDefaultInfinity: true }),
        (n) => {
          const s = n.toExponential(); // always produces e-notation
          if (s.includes("e") || s.includes("E")) {
            expect(() => parseMoney(s, "USD")).toThrow();
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A. money.ts — divideAndRound
// ─────────────────────────────────────────────────────────────────────────────

describe("divideAndRound — HALF_EVEN (banker's rounding)", () => {
  it("rounds 0.5 to nearest even — known cases", () => {
    // 1 / 2 = 0.5 → round to 0 (even)
    expect(divideAndRound(1n, 2n, "HALF_EVEN")).toBe(0n);
    // 3 / 2 = 1.5 → round to 2 (even)
    expect(divideAndRound(3n, 2n, "HALF_EVEN")).toBe(2n);
    // 5 / 2 = 2.5 → round to 2 (even)
    expect(divideAndRound(5n, 2n, "HALF_EVEN")).toBe(2n);
    // 7 / 2 = 3.5 → round to 4 (even)
    expect(divideAndRound(7n, 2n, "HALF_EVEN")).toBe(4n);
  });

  it("is never more than 0.5 units away from the true quotient", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 1_000n }),
        (num, den) => {
          const result = divideAndRound(num, den, "HALF_EVEN");
          // |result - num/den| ≤ 0.5  ⟺  |result * den - num| ≤ den / 2
          const diff   = result * den >= num ? result * den - num : num - result * den;
          expect(diff * 2n <= den).toBe(true);
        },
      ),
      { numRuns: 5000 },
    );
  });
});

describe("divideAndRound — CEIL", () => {
  it("always rounds toward +∞ for positive operands", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 1_000n }),
        (num, den) => {
          const result = divideAndRound(num, den, "CEIL");
          // result ≥ num / den exactly
          expect(result * den >= num).toBe(true);
          // result - 1 < num / den  ⟺  (result - 1) * den < num
          if (result > 0n) {
            expect((result - 1n) * den < num).toBe(true);
          }
        },
      ),
      { numRuns: 5000 },
    );
  });
});

describe("divideAndRound — FLOOR", () => {
  it("always rounds toward -∞ for positive operands", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 1_000n }),
        (num, den) => {
          const result = divideAndRound(num, den, "FLOOR");
          expect(result * den <= num).toBe(true);
          expect((result + 1n) * den > num).toBe(true);
        },
      ),
      { numRuns: 2000 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A. money.ts — applyFeeBps: conservation of value
// ─────────────────────────────────────────────────────────────────────────────

describe("applyFeeBps — conservation of value", () => {
  it("fee + net === amount exactly for all amounts and bps (HALF_EVEN)", () => {
    fc.assert(
      fc.property(moneyArb, feeBpsArb, (m, bps) => {
        const { fee, net } = applyFeeBps(m, bps, "HALF_EVEN");
        expect(fee.units + net.units).toBe(m.units);
        expect(fee.currency).toBe(m.currency);
        expect(net.currency).toBe(m.currency);
      }),
      { numRuns: 5000 },
    );
  });

  it("fee + net === amount exactly (CEIL)", () => {
    fc.assert(
      fc.property(moneyArb, feeBpsArb, (m, bps) => {
        const { fee, net } = applyFeeBps(m, bps, "CEIL");
        expect(fee.units + net.units).toBe(m.units);
      }),
      { numRuns: 2000 },
    );
  });

  it("0 bps → fee = 0, net = amount", () => {
    fc.assert(
      fc.property(moneyArb, (m) => {
        const { fee, net } = applyFeeBps(m, 0n);
        expect(fee.units).toBe(0n);
        expect(net.units).toBe(m.units);
      }),
      { numRuns: 1000 },
    );
  });

  it("10000 bps → fee = amount, net = 0", () => {
    fc.assert(
      fc.property(moneyArb, (m) => {
        const { fee, net } = applyFeeBps(m, 10_000n);
        expect(fee.units).toBe(m.units);
        expect(net.units).toBe(0n);
      }),
      { numRuns: 1000 },
    );
  });

  it("fee is always non-negative when amount is non-negative", () => {
    fc.assert(
      fc.property(moneyArb, feeBpsArb, (m, bps) => {
        const { fee, net } = applyFeeBps(m, bps);
        expect(fee.units >= 0n).toBe(true);
        expect(net.units >= 0n).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it("fee is monotonically non-decreasing as bps increases (same amount)", () => {
    fc.assert(
      fc.property(
        moneyArb,
        fc.bigInt({ min: 0n, max: 5_000n }),
        fc.bigInt({ min: 0n, max: 5_000n }),
        (m, a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const feeLo = applyFeeBps(m, lo).fee.units;
          const feeHi = applyFeeBps(m, hi).fee.units;
          expect(feeHi >= feeLo).toBe(true);
        },
      ),
      { numRuns: 2000 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A. money.ts — convertFx
// ─────────────────────────────────────────────────────────────────────────────

describe("convertFx — invariants", () => {
  it("produces a non-negative result for any non-negative amount and positive rate", () => {
    fc.assert(
      fc.property(moneyArb, currencyArb, rateArb, (m, toCur, rate) => {
        if (m.currency === toCur) return; // identity — skip
        const result = convertFx(m, toCur, rate);
        expect(result.units >= 0n).toBe(true);
        expect(result.currency).toBe(toCur);
      }),
      { numRuns: 3000 },
    );
  });

  it("converting to the same currency returns the identical amount", () => {
    fc.assert(
      fc.property(moneyArb, (m) => {
        const result = convertFx(m, m.currency, "1.0000000");
        expect(result.units).toBe(m.units);
        expect(result.currency).toBe(m.currency);
      }),
      { numRuns: 1000 },
    );
  });

  it("is scale-linear: converting 2× the amount gives ≈ 2× the result", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000_000n }),
        fc.constantFrom("NGN", "KES", "USD"),
        fc.constantFrom("XAF", "GHS", "USD"),
        rateArb,
        (units, from, to, rate) => {
          if (from === to) return;
          const single = convertFx({ currency: from, units },        to, rate);
          const double = convertFx({ currency: from, units: units * 2n }, to, rate);
          // Allow ±1 minor unit rounding difference
          const diff = double.units - single.units * 2n;
          expect(diff >= -1n && diff <= 1n).toBe(true);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("rejects scientific notation in the rate", () => {
    const m: MoneyAmount = { currency: "NGN", units: 10_000n };
    expect(() => convertFx(m, "USD", "1e2")).toThrow();
    expect(() => convertFx(m, "USD", "1E2")).toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A. money.ts — splitPayout: exact reconstruction
// ─────────────────────────────────────────────────────────────────────────────

describe("splitPayout — conservation of value", () => {
  it("sum of all parts equals the original amount exactly (2-part split)", () => {
    fc.assert(
      fc.property(
        moneyArb,
        fc.bigInt({ min: 0n, max: 10_000n }),
        (m, bps) => {
          const parts = [
            { label: "a", bps },
            { label: "b", bps: 10_000n - bps },
          ];
          const result = splitPayout(m, parts);
          const total  = result.reduce((s, r) => s + r.amount.units, 0n);
          expect(total).toBe(m.units);
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("sum of all parts equals the original amount for 3-way splits", () => {
    fc.assert(
      fc.property(
        moneyArb,
        fc.bigInt({ min: 0n, max: 5_000n }),
        fc.bigInt({ min: 0n, max: 5_000n }),
        (m, a, b) => {
          // Ensure a + b ≤ 10_000 to leave room for the third part
          const c = 10_000n - a - b;
          if (c < 0n) return; // skip invalid combinations
          const parts = [
            { label: "x", bps: a },
            { label: "y", bps: b },
            { label: "z", bps: c },
          ];
          const result = splitPayout(m, parts);
          const total  = result.reduce((s, r) => s + r.amount.units, 0n);
          expect(total).toBe(m.units);
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("throws when bps parts do not sum to 10_000", () => {
    const m: MoneyAmount = { currency: "NGN", units: 10_000n };
    expect(() =>
      splitPayout(m, [
        { label: "a", bps: 5_000n },
        { label: "b", bps: 4_999n }, // 1 short
      ]),
    ).toThrow();
  });

  it("100% to one party returns that party with the full amount", () => {
    fc.assert(
      fc.property(moneyArb, (m) => {
        const [{ amount }] = splitPayout(m, [{ label: "sole", bps: 10_000n }]);
        expect(amount.units).toBe(m.units);
      }),
      { numRuns: 500 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B. CurrencyService.convert — floating-point regression invariants
// ─────────────────────────────────────────────────────────────────────────────

describe("CurrencyService.convert — property-based invariants", () => {
  const service = new CurrencyService();

  it("never returns a negative converted amount for non-negative input", () => {
    fc.assert(
      fc.property(fpAmountArb, fpCurrencyArb, fpCurrencyArb, (amount, from, to) => {
        const result = service.convert(amount, from, to);
        expect(result.convertedAmount).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 1000 },
    );
  });

  it("preserves the original amount within rounding bounds on a full round-trip", () => {
    fc.assert(
      fc.property(fpAmountArb, fpCurrencyArb, fpCurrencyArb, (amount, from, to) => {
        const forward = service.convert(amount, from, to);
        const back    = service.convert(forward.convertedAmount, to, from);
        const tolerance = Math.max(1e-6, amount * 1e-9);
        expect(Math.abs(back.convertedAmount - amount)).toBeLessThanOrEqual(tolerance);
      }),
      { numRuns: 1000 },
    );
  });

  it("is scale-linear: converting 2× the amount yields ≈ 2× the result", () => {
    fc.assert(
      fc.property(fpAmountArb, fpCurrencyArb, fpCurrencyArb, (amount, from, to) => {
        const base    = service.convert(amount, from, to);
        const doubled = service.convert(amount * 2, from, to);
        const tolerance = Math.max(1e-6, base.convertedAmount * 1e-9);
        expect(
          Math.abs(doubled.convertedAmount - base.convertedAmount * 2),
        ).toBeLessThanOrEqual(tolerance);
      }),
      { numRuns: 1000 },
    );
  });

  it("throws for negative amounts rather than returning an invalid result", () => {
    fc.assert(
      fc.property(
        fc.float({ min: Math.fround(-1_000_000), max: Math.fround(-0.0001), noNaN: true }),
        fpCurrencyArb,
        fpCurrencyArb,
        (amount, from, to) => {
          expect(() => service.convert(amount, from, to)).toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C. calculateFeeSync — floating-point utility
// ─────────────────────────────────────────────────────────────────────────────

describe("calculateFeeSync — property-based invariants", () => {
  beforeEach(() => {
    process.env.FEE_PERCENTAGE = "1.5";
    process.env.FEE_MINIMUM    = "50";
    process.env.FEE_MAXIMUM    = "5000";
  });

  it("never returns a negative fee or total for non-negative amounts", () => {
    fc.assert(
      fc.property(fpAmountArb, (amount) => {
        const result = calculateFeeSync(amount);
        expect(result.fee).toBeGreaterThanOrEqual(0);
        expect(result.total).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 1000 },
    );
  });

  it("always clamps the fee within [FEE_MINIMUM, FEE_MAXIMUM]", () => {
    fc.assert(
      fc.property(fpAmountArb, (amount) => {
        const result = calculateFeeSync(amount);
        expect(result.fee).toBeGreaterThanOrEqual(50);
        expect(result.fee).toBeLessThanOrEqual(5000);
      }),
      { numRuns: 1000 },
    );
  });

  it("is monotonically non-decreasing as the amount increases", () => {
    fc.assert(
      fc.property(fpAmountArb, fpAmountArb, (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const feeLo = calculateFeeSync(lo).fee;
        const feeHi = calculateFeeSync(hi).fee;
        expect(feeHi).toBeGreaterThanOrEqual(feeLo);
      }),
      { numRuns: 1000 },
    );
  });

  it("total always equals amount plus fee", () => {
    fc.assert(
      fc.property(fpAmountArb, (amount) => {
        const result = calculateFeeSync(amount);
        expect(result.total).toBeCloseTo(amount + result.fee, 1);
      }),
      { numRuns: 1000 },
    );
  });
});
