import React, { useEffect, useId, useState } from "react";

export type SupportedCurrency = "XAF" | "XOF" | "KES" | "NGN";

export type FxCalculatorProps = {
  pricesUrl?: string;
  currency: SupportedCurrency;
  bridgeFeePercent?: number;
  networkFee?: number;
};

type PriceResponse = { buy_assets?: Array<{ price: string }> };

const SUPPORTED_CURRENCIES: SupportedCurrency[] = ["XAF", "XOF", "KES", "NGN"];

/**
 * Embeddable USDC calculator backed by the SEP-38 /prices endpoint.
 * Includes ARIA live regions, accessible labels, focus indicators, currency
 * swap button, and layout-shift-free numeric regions (#2708).
 */
export function FxCalculator({
  pricesUrl = "/sep38/prices",
  currency,
  bridgeFeePercent = 0,
  networkFee = 0,
}: FxCalculatorProps) {
  const [selectedCurrency, setSelectedCurrency] =
    useState<SupportedCurrency>(currency);
  const [reversed, setReversed] = useState(false);
  const [amount, setAmount] = useState("");
  const [price, setPrice] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const amountInputId = useId();
  const currencySelectId = useId();
  const liveSummaryId = useId();

  useEffect(() => {
    setSelectedCurrency(currency);
  }, [currency]);

  useEffect(() => {
    if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) {
      setPrice(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const sellAsset = reversed
          ? `iso4217:${selectedCurrency}`
          : "stellar:USDC";
        const buyAsset = reversed
          ? "stellar:USDC"
          : `iso4217:${selectedCurrency}`;
        const query = new URLSearchParams({
          sell_asset: sellAsset,
          sell_amount: amount,
          buy_asset: buyAsset,
        });
        const response = await fetch(`${pricesUrl}?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok)
          throw new Error(`Unable to fetch rate (${response.status})`);
        const item = ((await response.json()) as PriceResponse).buy_assets?.[0];
        if (!item) throw new Error("No rate available for this currency");
        setPrice(Number(item.price));
      } catch (requestError) {
        if (!controller.signal.aborted) {
          setError(
            requestError instanceof Error
              ? requestError.message
              : String(requestError),
          );
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [amount, selectedCurrency, reversed, pricesUrl]);

  const sellLabel = reversed ? selectedCurrency : "USDC";
  const buyLabel = reversed ? "USDC" : selectedCurrency;
  const gross = price === null ? 0 : Number(amount) * price;
  const bridgeFee = (gross * bridgeFeePercent) / 100;
  const received = Math.max(0, gross - bridgeFee - networkFee);

  const handleSwap = () => {
    setReversed((prev) => !prev);
  };

  return (
    <fieldset
      aria-label="FX quote calculator"
      aria-describedby={liveSummaryId}
      style={{ contain: "layout style" }}
    >
      <legend>
        {sellLabel} to {buyLabel}
      </legend>

      <div>
        <label htmlFor={amountInputId}>{sellLabel} amount</label>
        <input
          id={amountInputId}
          type="number"
          min="0"
          step="any"
          inputMode="decimal"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
      </div>

      <div>
        <label htmlFor={currencySelectId}>Target currency</label>
        <select
          id={currencySelectId}
          aria-label="Target currency"
          value={selectedCurrency}
          onChange={(event) =>
            setSelectedCurrency(event.target.value as SupportedCurrency)
          }
        >
          {SUPPORTED_CURRENCIES.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
      </div>

      <button
        type="button"
        onClick={handleSwap}
        aria-label={`Swap direction between ${sellLabel} and ${buyLabel}`}
        aria-pressed={reversed}
      >
        Swap {sellLabel} ↔ {buyLabel}
      </button>

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        style={{ minHeight: "1.5rem" }}
      >
        {loading && <p>Loading live rate…</p>}
      </div>

      {error && <p role="alert">{error}</p>}

      <div
        id={liveSummaryId}
        aria-live="polite"
        aria-atomic="true"
        style={{
          minHeight: "6rem",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {price !== null && (
          <dl>
            <dt>Rate</dt>
            <dd>
              {price.toFixed(4)} {buyLabel}/{sellLabel}
            </dd>
            <dt>Network fee</dt>
            <dd>
              {networkFee.toFixed(2)} {buyLabel}
            </dd>
            <dt>Bridge fee</dt>
            <dd>
              {bridgeFee.toFixed(2)} {buyLabel}
            </dd>
            <dt>Net received</dt>
            <dd>
              {received.toFixed(2)} {buyLabel}
            </dd>
          </dl>
        )}
      </div>
    </fieldset>
  );
}
