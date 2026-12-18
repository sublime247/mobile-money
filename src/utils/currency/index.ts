// Currency Formatter Utility - Main Export
export { CurrencyFormatter } from "./CurrencyFormatter";
export { CurrencyConfig } from "./CurrencyConfig";
export { ValidationEngine } from "./ValidationEngine";
export { FormatterCache } from "./FormatterCache";

// Export types and interfaces
export type {
  CurrencyRule,
  CurrencyConfiguration,
  FormatOptions,
  FormattingResult,
  ValidationResult,
  CacheEntry,
  PerformanceMetrics,
  ErrorResponse,
} from "./types";

// Export constants
export { DEFAULT_CONFIG, SUPPORTED_CURRENCIES } from "./constants";

// BigInt minor-unit monetary arithmetic
export {
  CURRENCY_SCALE,
  scaleOf,
  multiplierOf,
  divideAndRound,
  parseMoney,
  formatMoney,
  addMoney,
  subtractMoney,
  compareMoney,
  applyFeeBps,
  applyFeePercent,
  convertFx,
  splitPayout,
  // Shorthand aliases
  parse,
  format,
  feeBps,
  fx,
  split,
} from "./money";

export type { MoneyAmount, RoundingMode, SplitPart } from "./money";
