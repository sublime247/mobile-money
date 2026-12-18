import React from "react";
import { useQuoteCountdown } from "./useQuoteCountdown";

export interface QuoteCountdownProps {
  /** `expires_at` / `expiresAt` from the SEP-38 firm quote response. */
  expiresAt?: string;
  /** Optional quote object containing `expiresAt` (or `expires_at`). */
  quote?: { expiresAt?: string; expires_at?: string };
  /** Total validity of the quote in seconds, used to size the progress ring. */
  totalSeconds: number;
  /** Server-vs-client clock difference in ms (see `computeClockOffset`). */
  clockOffsetMs?: number;
  /** Called once when the quote expires. */
  onExpire?: () => void;
  /** Called when the user clicks "Refresh Quote". */
  onRefresh: () => void | Promise<void>;
  /** Label for the submit button. */
  submitLabel?: string;
  /** Called when the user submits while the quote is still valid. */
  onSubmit?: () => void;
  className?: string;
}

const SIZE = 64;
const STROKE = 6;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const QuoteCountdown: React.FC<QuoteCountdownProps> = ({
  expiresAt,
  quote,
  totalSeconds,
  clockOffsetMs = 0,
  onExpire,
  onRefresh,
  submitLabel = "Confirm",
  onSubmit,
  className,
}) => {
  const resolvedExpiresAt =
    expiresAt ?? quote?.expiresAt ?? quote?.expires_at ?? "";

  const {
    secondsLeft,
    isExpired,
    canSubmit,
    showRefreshPrompt,
    isRefreshing,
    refresh,
  } = useQuoteCountdown({
    expiresAt: resolvedExpiresAt,
    clockOffsetMs,
    onExpire,
    onRefresh,
  });

  const fraction =
    totalSeconds > 0 ? Math.min(1, secondsLeft / totalSeconds) : 0;
  const color = isExpired
    ? "#dc2626"
    : secondsLeft <= 10
      ? "#f59e0b"
      : "#16a34a";

  return (
    <div
      className={className}
      data-testid="quote-countdown"
      style={{ contain: "layout style" }}
    >
      <div
        role="timer"
        aria-live="polite"
        aria-atomic="true"
        aria-label={
          isExpired
            ? "Quote expired"
            : `Quote expires in ${secondsLeft} seconds`
        }
        style={{
          position: "relative",
          width: SIZE,
          height: SIZE,
          flexShrink: 0,
        }}
      >
        <svg
          width={SIZE}
          height={SIZE}
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          aria-hidden="true"
        >
          <circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke="#e5e7eb"
            strokeWidth={STROKE}
          />
          <circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke={color}
            strokeWidth={STROKE}
            strokeLinecap="round"
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={CIRCUMFERENCE * (1 - fraction)}
            transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
            style={{ transition: "stroke-dashoffset 1s linear, stroke 0.3s" }}
          />
        </svg>
        <span
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontWeight: 600,
            fontVariantNumeric: "tabular-nums",
            minWidth: "3ch",
          }}
        >
          {secondsLeft}s
        </span>
      </div>

      {/* Fixed min-height prevents layout shift when expiration prompt appears */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        style={{ minHeight: "1.5rem", margin: "8px 0" }}
      >
        {showRefreshPrompt && (
          <p style={{ color: "#dc2626", margin: 0 }}>
            This quote has expired. Refresh to get a new price.
          </p>
        )}
      </div>

      <div style={{ display: "flex", gap: 8, minHeight: "2.5rem" }}>
        <button
          type="button"
          disabled={!canSubmit}
          aria-disabled={!canSubmit}
          onClick={onSubmit}
        >
          {submitLabel}
        </button>
        {showRefreshPrompt && (
          <button
            type="button"
            disabled={isRefreshing}
            onClick={() => void refresh()}
          >
            {isRefreshing ? "Refreshing..." : "Refresh Quote"}
          </button>
        )}
      </div>
    </div>
  );
};

export default QuoteCountdown;
