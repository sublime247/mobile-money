// Existing jurisdiction restrictions and FATF high-risk jurisdictions.
// https://www.fatf-gafi.org/en/countries/black-and-grey-lists.html
export const blockedPaymentCountries: ReadonlySet<string> = new Set([
  "CU",
  "IR",
  "KP",
  "SY",
  "RU",
  "BY",
  "VE",
  "MM",
  "SD",
  "SS",
]);

function readThreshold(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

/** Fuzzy sanctions thresholds can be tightened for higher-risk corridors. */
export const sanctionsSimilarityThresholds = Object.freeze({
  standard: readThreshold("SANCTIONS_FUZZY_THRESHOLD_STANDARD", 0.85),
  highRisk: readThreshold("SANCTIONS_FUZZY_THRESHOLD_HIGH_RISK", 0.8),
});
