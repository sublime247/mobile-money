/**
 * money.ts — BigInt minor-unit monetary arithmetic
 *
 * All monetary values are represented as `MoneyAmount`: a currency code plus
 * an integer count of that currency's smallest indivisible unit (minor units).
 *
 *   Currency  | Decimal places | 1 major unit
 *   ----------|----------------|-------------
 *   NGN / KES / GHS / USD  |  2  | 100 minor units
 *   XAF / XOF              |  0  | 1 minor unit (no subdivisions)
 *   XLM / USDC (Stellar)   |  7  | 10_000_000 stroops
 *
 * Design principles:
 *  - No floating-point arithmetic anywhere on the hot path.
 *  - `parseMoney` is the only entry point from string/number land; it
 *    validates strictly and rejects NaN, Infinity, and scientific notation.
 *  - All intermediate calculations are done in BigInt minor units.
 *  - Rounding modes `HALF_EVEN` (banker's rounding — default) and `CEIL`
 *    are provided for fee/FX calculations that must be deterministic.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Currency registry
// ─────────────────────────────────────────────────────────────────────────────

/** Number of decimal places (minor-unit exponent) for each supported currency. */
export const CURRENCY_SCALE: Readonly<Record<string, number>> = {
  // Fiat — 0 dp
  XAF: 0,
  XOF: 0,
  // Fiat — 2 dp
  NGN: 2,
  KES: 2,
  GHS: 2,
  USD: 2,
  EUR: 2,
  GBP: 2,
  // Stellar — 7 dp
  XLM:  7,
  USDC: 7,
};

export type SupportedCurrencyCode = keyof typeof CURRENCY_SCALE;

/** Decimal scale (exponent) for `currency`, defaulting to 2 for unknown codes. */
export function scaleOf(currency: string): number {
  return CURRENCY_SCALE[currency.toUpperCase()] ?? 2;
}

/** 10n ** BigInt(scale) — the multiplier to convert major → minor units. */
export function multiplierOf(currency: string): bigint {
  return 10n ** BigInt(scaleOf(currency));
}

// ─────────────────────────────────────────────────────────────────────────────
// Core type
// ─────────────────────────────────────────────────────────────────────────────

/**
 * An immutable monetary value: `units` minor units of `currency`.
 * Always non-negative unless you explicitly construct one with negative units
 * (useful for representing debits in an accounting context).
 */
export interface MoneyAmount {
  readonly currency: string;
  /** Integer count of minor units (e.g. 150 for NGN 1.50). */
  readonly units: bigint;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rounding modes
// ─────────────────────────────────────────────────────────────────────────────

export type RoundingMode = "HALF_EVEN" | "CEIL" | "FLOOR" | "TRUNC";

/**
 * Divide `numerator` by `denominator` and round using `mode`.
 *
 * Both operands are BigInt; the result is a BigInt.
 * Uses the "remainder comparison" technique — no floating-point.
 */
export function divideAndRound(
  numerator: bigint,
  denominator: bigint,
  mode: RoundingMode = "HALF_EVEN",
): bigint {
  if (denominator === 0n) throw new RangeError("Division by zero");

  const neg = (numerator < 0n) !== (denominator < 0n);
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;

  const quotient  = absNum / absDen;
  const remainder = absNum % absDen;

  if (remainder === 0n) return neg ? -quotient : quotient;

  // double the remainder to compare against the denominator without fractions
  const doubled = remainder * 2n;

  let rounded: bigint;
  switch (mode) {
    case "TRUNC":
      rounded = quotient;
      break;

    case "FLOOR":
      rounded = neg ? quotient + 1n : quotient;
      break;

    case "CEIL":
      rounded = neg ? quotient : quotient + 1n;
      break;

    case "HALF_EVEN":
    default: {
      if (doubled < absDen) {
        // remainder < 0.5 — truncate
        rounded = quotient;
      } else if (doubled > absDen) {
        // remainder > 0.5 — round away from zero
        rounded = quotient + 1n;
      } else {
        // remainder === exactly 0.5 — round to even
        rounded = quotient % 2n === 0n ? quotient : quotient + 1n;
      }
      break;
    }
  }

  return neg ? -rounded : rounded;
}

// ─────────────────────────────────────────────────────────────────────────────
// Parsing
// ─────────────────────────────────────────────────────────────────────────────

/** Characters that must not appear in a valid decimal money string. */
const INVALID_CHARS = /[eE]/;
/** Canonical decimal form: optional leading minus, digits, optional dot+digits. */
const DECIMAL_RE    = /^-?\d+(\.\d+)?$/;

/**
 * Parse a decimal string (e.g. `"1234.56"`) or a safe integer number into a
 * `MoneyAmount` for the given currency.
 *
 * Rejects:
 *  - `NaN`, `Infinity`, `-Infinity` (whether number or string form)
 *  - Scientific notation strings (`"1.5e3"`, `"2E10"`)
 *  - Strings with currency symbols, commas, or whitespace
 *  - Numbers that are not safe integers (use the string overload instead)
 *
 * Fractional digits beyond the currency's scale are **truncated** silently
 * so that `parseMoney("1.999", "XAF")` → 1 XAF (0 dp) rather than throwing.
 * To apply rounding call `roundTo` after parsing with a higher-precision
 * intermediate currency.
 */
export function parseMoney(value: string | number, currency: string): MoneyAmount {
  const cur = currency.toUpperCase();

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`parseMoney: invalid number ${value} for ${cur}`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(
        `parseMoney: unsafe float ${value} for ${cur} — pass a decimal string instead`,
      );
    }
    // Safe integer: treat as a whole major-unit amount with no fractional part.
    return { currency: cur, units: BigInt(value) * multiplierOf(cur) };
  }

  // String path
  const s = value.trim();
  if (s === "" || s === "NaN" || s === "Infinity" || s === "-Infinity") {
    throw new RangeError(`parseMoney: invalid value "${s}" for ${cur}`);
  }
  if (INVALID_CHARS.test(s)) {
    throw new RangeError(
      `parseMoney: scientific notation is not allowed — got "${s}" for ${cur}`,
    );
  }
  if (!DECIMAL_RE.test(s)) {
    throw new RangeError(
      `parseMoney: cannot parse "${s}" as a decimal amount for ${cur}`,
    );
  }

  const neg = s.startsWith("-");
  const abs = neg ? s.slice(1) : s;
  const [intPart, fracPart = ""] = abs.split(".");
  const scale = scaleOf(cur);

  // Pad or truncate fractional part to exactly `scale` digits.
  const frac = fracPart.padEnd(scale, "0").slice(0, scale);

  const units = BigInt(intPart + frac);
  return { currency: cur, units: neg ? -units : units };
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatting
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Convert a `MoneyAmount` back to a decimal string with the currency's
 * canonical number of decimal places.
 *
 * `formatMoney({ currency: "NGN", units: 150n })` → `"1.50"`
 * `formatMoney({ currency: "XAF", units: 500n })` → `"500"`
 */
export function formatMoney(m: MoneyAmount): string {
  const scale = scaleOf(m.currency);
  const neg   = m.units < 0n;
  const abs   = neg ? -m.units : m.units;

  if (scale === 0) return `${neg ? "-" : ""}${abs}`;

  const mul    = multiplierOf(m.currency);
  const int    = abs / mul;
  const frac   = (abs % mul).toString().padStart(scale, "0");
  return `${neg ? "-" : ""}${int}.${frac}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Arithmetic helpers
// ─────────────────────────────────────────────────────────────────────────────

function assertSameCurrency(a: MoneyAmount, b: MoneyAmount, op: string): void {
  if (a.currency !== b.currency) {
    throw new TypeError(
      `${op}: currency mismatch — ${a.currency} vs ${b.currency}`,
    );
  }
}

export function addMoney(a: MoneyAmount, b: MoneyAmount): MoneyAmount {
  assertSameCurrency(a, b, "addMoney");
  return { currency: a.currency, units: a.units + b.units };
}

export function subtractMoney(a: MoneyAmount, b: MoneyAmount): MoneyAmount {
  assertSameCurrency(a, b, "subtractMoney");
  return { currency: a.currency, units: a.units - b.units };
}

export function compareMoney(a: MoneyAmount, b: MoneyAmount): -1 | 0 | 1 {
  assertSameCurrency(a, b, "compareMoney");
  return a.units < b.units ? -1 : a.units > b.units ? 1 : 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fee calculation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Apply a fee expressed in basis points (hundredths of a percent) to `amount`.
 *
 * Returns `{ fee, net }` where `fee + net === amount` exactly.
 * Uses `mode` (default `HALF_EVEN`) to round the fee to a whole minor unit.
 *
 * Example: 1.5% fee on NGN 100.00 (10_000 minor units)
 *   feeBps = 150
 *   raw fee = 10_000 × 150 / 10_000 = 150 minor units = NGN 1.50
 *   net = 10_000 − 150 = 9_850 minor units = NGN 98.50
 */
export function applyFeeBps(
  amount: MoneyAmount,
  feeBps: bigint,
  mode: RoundingMode = "HALF_EVEN",
): { fee: MoneyAmount; net: MoneyAmount } {
  if (feeBps < 0n || feeBps > 10_000n) {
    throw new RangeError(`applyFeeBps: feeBps must be in [0, 10000], got ${feeBps}`);
  }
  const feeUnits = divideAndRound(amount.units * feeBps, 10_000n, mode);
  const fee: MoneyAmount = { currency: amount.currency, units: feeUnits };
  const net: MoneyAmount = { currency: amount.currency, units: amount.units - feeUnits };
  return { fee, net };
}

/**
 * Apply a fee expressed as a percentage string (e.g. `"1.5"` for 1.5%).
 * Internally converts to basis points × 100 to stay in integer arithmetic.
 */
export function applyFeePercent(
  amount: MoneyAmount,
  percentStr: string,
  mode: RoundingMode = "HALF_EVEN",
): { fee: MoneyAmount; net: MoneyAmount } {
  // Parse the percentage into basis points (1% = 100 bps).
  // We work in units of 1/10 of a basis point to handle e.g. "0.05" (5 mBPS).
  const pct = parseMoney(percentStr, "USD"); // borrow USD (2dp) as an integer scale
  // pct.units is in hundredths of a percent → divide by 100 to get bps × 100
  // We want feeBps = percent * 100 as a bigint.  pct.units = percent * 100 already.
  return applyFeeBps(amount, pct.units, mode);
}

// ─────────────────────────────────────────────────────────────────────────────
// FX conversion
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Convert `amount` from one currency to another using an exchange rate
 * expressed as a decimal string (e.g. `"655.957"` for XAF/EUR).
 *
 * The rate is interpreted as: 1 unit of `amount.currency` = `rate` units
 * of `toCurrency`.  Intermediate arithmetic is done at a higher precision
 * (10 extra digits) and then rounded to the target currency's scale.
 *
 * @param amount       Source amount.
 * @param toCurrency   Target currency code.
 * @param rate         Exchange rate as a decimal string.
 * @param mode         Rounding mode for the final minor-unit result.
 */
export function convertFx(
  amount: MoneyAmount,
  toCurrency: string,
  rate: string,
  mode: RoundingMode = "HALF_EVEN",
): MoneyAmount {
  const to = toCurrency.toUpperCase();
  if (to === amount.currency) return { ...amount };

  // Validate rate
  if (INVALID_CHARS.test(rate) || !DECIMAL_RE.test(rate.trim())) {
    throw new RangeError(`convertFx: invalid rate "${rate}"`);
  }

  const EXTRA_PRECISION = 10; // extra decimal digits during intermediate calc
  const fromScale = scaleOf(amount.currency);
  const toScale   = scaleOf(to);

  // Parse rate into an integer with EXTRA_PRECISION fractional digits.
  const [rateInt, rateFrac = ""] = rate.trim().split(".");
  const rateFracPadded = rateFrac.padEnd(EXTRA_PRECISION, "0").slice(0, EXTRA_PRECISION);
  const rateUnits = BigInt(rateInt + rateFracPadded); // rate × 10^EXTRA_PRECISION

  // Convert:
  //   result_minor(to) = amount_minor(from) × rateUnits × 10^toScale
  //                      ─────────────────────────────────────────────
  //                      10^fromScale × 10^EXTRA_PRECISION
  //
  // All division at the end → one rounding operation.
  const numerator   = amount.units * rateUnits * (10n ** BigInt(toScale));
  const denominator = (10n ** BigInt(fromScale)) * (10n ** BigInt(EXTRA_PRECISION));

  const resultUnits = divideAndRound(numerator, denominator, mode);
  return { currency: to, units: resultUnits };
}

// ─────────────────────────────────────────────────────────────────────────────
// Split payouts
// ─────────────────────────────────────────────────────────────────────────────

export interface SplitPart {
  label: string;
  /** Fraction expressed as basis points (must sum to exactly 10_000). */
  bps: bigint;
}

/**
 * Split `amount` among multiple parties according to `parts` (sum of bps must
 * equal 10_000, i.e. 100%).  Any rounding remainder (from HALF_EVEN) is added
 * to the last part so that `Σ parts = amount` exactly.
 */
export function splitPayout(
  amount: MoneyAmount,
  parts: SplitPart[],
  mode: RoundingMode = "HALF_EVEN",
): Array<{ label: string; amount: MoneyAmount }> {
  const totalBps = parts.reduce((s, p) => s + p.bps, 0n);
  if (totalBps !== 10_000n) {
    throw new RangeError(`splitPayout: parts must sum to 10000 bps, got ${totalBps}`);
  }
  if (parts.length === 0) return [];

  const result: Array<{ label: string; amount: MoneyAmount }> = [];
  let assigned = 0n;

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const isLast = i === parts.length - 1;
    const slice = isLast
      ? amount.units - assigned  // absorb rounding residual
      : divideAndRound(amount.units * p.bps, 10_000n, mode);

    result.push({ label: p.label, amount: { currency: amount.currency, units: slice } });
    assigned += slice;
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Convenience re-exports
// ─────────────────────────────────────────────────────────────────────────────

export {
  parseMoney   as parse,
  formatMoney  as format,
  applyFeeBps  as feeBps,
  convertFx    as fx,
  splitPayout  as split,
};
