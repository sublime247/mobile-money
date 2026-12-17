export interface FeeDetail {
  description: string;
  amount: string;
}

export interface FeeCalculation {
  fee: number;
  total: number;
  feeDetails: FeeDetail[];
}

export interface FeeCalculationConfig {
  baseNetworkFee?: number;
  providerProcessingFee?: number;
  fxConversionMarginPercent?: number;
}

const DECIMAL_PLACES = 7;
const UNIT = 10 ** DECIMAL_PLACES;

function toUnits(amount: number): number {
  return Math.round(amount * UNIT);
}

function formatAmount(units: number): string {
  return (units / UNIT).toFixed(DECIMAL_PLACES).replace(/0+$/, "").replace(/\.$/, "") || "0";
}

/**
 * Calculates the SEP-31 fee and keeps each component on the same rounded
 * precision used by Stellar asset amounts so the itemized sum is exact.
 */
export function calculateFee(
  amount: number,
  config: FeeCalculationConfig = {},
): FeeCalculation {
  const baseNetworkFee = toUnits(
    config.baseNetworkFee ?? parseFloat(process.env.SEP31_BASE_NETWORK_FEE || "0"),
  );
  const providerProcessingFee = toUnits(
    config.providerProcessingFee ?? parseFloat(process.env.SEP31_FEE_FIXED || "1.00"),
  );
  const fxConversionMargin = toUnits(
    (amount *
      (config.fxConversionMarginPercent ??
        parseFloat(process.env.SEP31_FEE_PERCENT || "0.5"))) /
      100,
  );

  const feeUnits = baseNetworkFee + providerProcessingFee + fxConversionMargin;
  const fee = feeUnits / UNIT;

  return {
    fee,
    total: parseFloat((amount + fee).toFixed(DECIMAL_PLACES)),
    feeDetails: [
      {
        description: "Base network fee",
        amount: formatAmount(baseNetworkFee),
      },
      {
        description: "Provider processing fee",
        amount: formatAmount(providerProcessingFee),
      },
      {
        description: "FX conversion margin",
        amount: formatAmount(fxConversionMargin),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// SEP-24 deposit fee preview
// ---------------------------------------------------------------------------

/** Fee overrides for one mobile money provider; omitted parts are inherited. */
export interface ProviderFeeRates {
  fee_fixed?: number;
  fee_percent?: number;
}

/** The subset of a SEP-24 asset definition that drives fees and limits. */
export interface DepositFeeAsset extends ProviderFeeRates {
  min_amount?: number;
  max_amount?: number;
  provider_fees?: Record<string, ProviderFeeRates>;
}

export interface DepositFeeBreakdown {
  fee_fixed: number;
  fee_percent: number;
  fee_amount: number;
  net_amount: number;
  /** Normalized provider slug the rates were resolved for, if any. */
  provider?: string;
  within_limits: boolean;
  limit_error: string | null;
}

const isFeeRate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const roundToCents = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

const normalizeProviderSlug = (provider?: unknown): string | undefined =>
  (typeof provider === "string" && provider.trim().toLowerCase()) || undefined;

/**
 * Parses `SEP24_PROVIDER_FEES_JSON`, e.g. `{"mtn":{"fee_percent":1}}`.
 * Invalid JSON and invalid rates are ignored so a configuration typo falls
 * back to the asset's default fees instead of breaking every deposit.
 */
export function parseProviderFees(
  raw: string | undefined,
): Record<string, ProviderFeeRates> | undefined {
  if (!raw?.trim()) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }

  const fees: Record<string, ProviderFeeRates> = {};
  for (const [provider, rates] of Object.entries(parsed)) {
    const slug = normalizeProviderSlug(provider);
    if (!slug || !rates || typeof rates !== "object") continue;
    const { fee_fixed, fee_percent } = rates as ProviderFeeRates;
    fees[slug] = {
      ...(isFeeRate(fee_fixed) ? { fee_fixed } : {}),
      ...(isFeeRate(fee_percent) ? { fee_percent } : {}),
    };
  }
  return fees;
}

/** Resolves the rates for a provider, inheriting whatever it doesn't override. */
export function resolveFeeRates(
  asset: DepositFeeAsset,
  provider?: string,
): Required<ProviderFeeRates> {
  const slug = normalizeProviderSlug(provider);
  const override =
    slug && asset.provider_fees && Object.hasOwn(asset.provider_fees, slug)
      ? asset.provider_fees[slug]
      : undefined;
  return {
    fee_fixed: override?.fee_fixed ?? asset.fee_fixed ?? 0,
    fee_percent: override?.fee_percent ?? asset.fee_percent ?? 0,
  };
}

/** Returns why `amount` is not an allowed deposit, or `null` when it is. */
export function validateDepositLimits(
  amount: number,
  asset: Pick<DepositFeeAsset, "min_amount" | "max_amount">,
): string | null {
  if (!Number.isFinite(amount) || amount <= 0) {
    return "Deposit amount must be a positive number";
  }
  if (asset.min_amount && amount < asset.min_amount) {
    return `Minimum deposit amount is ${asset.min_amount}`;
  }
  if (asset.max_amount && amount > asset.max_amount) {
    return `Maximum deposit amount is ${asset.max_amount}`;
  }
  return null;
}

/** Computes the fee breakdown shown before an interactive deposit starts. */
export function calculateDepositFee({
  amount,
  asset,
  provider,
}: {
  amount: number;
  asset: DepositFeeAsset;
  provider?: string;
}): DepositFeeBreakdown {
  const rates = resolveFeeRates(asset, provider);
  const feeAmount = roundToCents(
    rates.fee_fixed + (amount * rates.fee_percent) / 100,
  );
  const limitError = validateDepositLimits(amount, asset);

  return {
    ...rates,
    fee_amount: feeAmount,
    net_amount: Math.max(0, roundToCents(amount - feeAmount)),
    provider: normalizeProviderSlug(provider),
    within_limits: limitError === null,
    limit_error: limitError,
  };
}
