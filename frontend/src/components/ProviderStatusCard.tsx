import React from "react";

/**
 * Operational health state of a mobile money provider corridor.
 */
export type ProviderHealthState =
  | "HEALTHY"
  | "DEGRADED"
  | "CIRCUIT_OPEN"
  | "MAINTENANCE";

/**
 * Supported color themes for the provider status card.
 */
export type ProviderStatusCardTheme = "light" | "dark";

/**
 * Props for the {@link ProviderStatusCard} component.
 */
export interface ProviderStatusCardProps {
  /** Unique identifier of the mobile money provider (e.g., "mtn-cm", "orange-sn"). */
  providerId: string;
  /** Human-readable display name of the provider (e.g., "MTN MoMo Cameroon"). */
  providerName: string;
  /** ISO country or corridor label (e.g., "CM · XAF", "SN · XOF"). */
  corridor: string;
  /** Current health state of the provider integration. */
  status: ProviderHealthState;
  /** Average API response latency in milliseconds. */
  latencyMs?: number;
  /** Rolling transaction success rate percentage (0-100). */
  successRate?: number;
  /** ISO-8601 timestamp string of the most recent health probe. */
  lastCheckedAt?: string;
  /** Optional operational message or incident summary shown on the card. */
  statusMessage?: string;
  /** Whether a refresh/retry probe is currently in flight. */
  isRefreshing?: boolean;
  /** Visual color theme ("light" or "dark"). Defaults to "light". */
  theme?: ProviderStatusCardTheme;
  /** Callback invoked when the operator clicks the retry/refresh button. */
  onRefresh?: (providerId: string) => void;
}

interface StatusStyleConfig {
  label: string;
  badgeLight: string;
  badgeDark: string;
  dotColor: string;
  defaultMessage: string;
}

const STATUS_CONFIG: Record<ProviderHealthState, StatusStyleConfig> = {
  HEALTHY: {
    label: "Healthy",
    badgeLight: "bg-emerald-100 text-emerald-800 border-emerald-200",
    badgeDark: "bg-emerald-900/40 text-emerald-300 border-emerald-700",
    dotColor: "bg-emerald-500",
    defaultMessage: "All mobile money rails operating normally.",
  },
  DEGRADED: {
    label: "Degraded",
    badgeLight: "bg-amber-100 text-amber-800 border-amber-200",
    badgeDark: "bg-amber-900/40 text-amber-300 border-amber-700",
    dotColor: "bg-amber-500",
    defaultMessage: "Elevated latency or intermittent provider timeouts detected.",
  },
  CIRCUIT_OPEN: {
    label: "Circuit Open",
    badgeLight: "bg-rose-100 text-rose-800 border-rose-200",
    badgeDark: "bg-rose-900/40 text-rose-300 border-rose-700",
    dotColor: "bg-rose-500",
    defaultMessage: "Circuit breaker tripped; traffic temporarily paused to prevent cascading failures.",
  },
  MAINTENANCE: {
    label: "Maintenance",
    badgeLight: "bg-sky-100 text-sky-800 border-sky-200",
    badgeDark: "bg-sky-900/40 text-sky-300 border-sky-700",
    dotColor: "bg-sky-500",
    defaultMessage: "Scheduled provider maintenance window in progress.",
  },
};

/**
 * Returns the visual metadata for a given provider health state.
 */
export function getProviderStatusConfig(
  status: ProviderHealthState,
): StatusStyleConfig {
  return STATUS_CONFIG[status];
}

/**
 * Displays real-time operational health metrics and status for a mobile money
 * provider corridor, with light/dark theme support and a manual refresh/retry action.
 */
export const ProviderStatusCard: React.FC<ProviderStatusCardProps> = ({
  providerId,
  providerName,
  corridor,
  status,
  latencyMs,
  successRate,
  lastCheckedAt,
  statusMessage,
  isRefreshing = false,
  theme = "light",
  onRefresh,
}) => {
  const isDark = theme === "dark";
  const config = getProviderStatusConfig(status);
  const message = statusMessage ?? config.defaultMessage;
  const actionLabel =
    status === "CIRCUIT_OPEN" || status === "DEGRADED" ? "Retry" : "Refresh";

  const handleRefreshClick = () => {
    if (!isRefreshing && onRefresh) {
      onRefresh(providerId);
    }
  };

  return (
    <article
      data-testid={`provider-status-card-${providerId}`}
      data-status={status}
      data-theme={theme}
      className={`rounded-xl border p-5 shadow-sm transition-colors ${
        isDark
          ? "border-slate-700 bg-slate-900 text-slate-100"
          : "border-slate-200 bg-white text-slate-900"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold leading-tight">
            {providerName}
          </h3>
          <p
            className={`mt-0.5 text-xs ${
              isDark ? "text-slate-400" : "text-slate-500"
            }`}
          >
            {corridor}
          </p>
        </div>

        <span
          role="status"
          aria-label={`Status: ${config.label}`}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
            isDark ? config.badgeDark : config.badgeLight
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${config.dotColor}`}
          />
          {config.label}
        </span>
      </div>

      <p
        className={`mt-3 text-sm ${
          isDark ? "text-slate-300" : "text-slate-600"
        }`}
      >
        {message}
      </p>

      <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
        <div
          className={`rounded-lg p-2.5 ${
            isDark ? "bg-slate-800/70" : "bg-slate-50"
          }`}
        >
          <dt className={isDark ? "text-slate-400" : "text-slate-500"}>
            Latency
          </dt>
          <dd className="mt-1 text-sm font-semibold">
            {typeof latencyMs === "number" ? `${latencyMs} ms` : "—"}
          </dd>
        </div>
        <div
          className={`rounded-lg p-2.5 ${
            isDark ? "bg-slate-800/70" : "bg-slate-50"
          }`}
        >
          <dt className={isDark ? "text-slate-400" : "text-slate-500"}>
            Success Rate
          </dt>
          <dd className="mt-1 text-sm font-semibold">
            {typeof successRate === "number"
              ? `${successRate.toFixed(1)}%`
              : "—"}
          </dd>
        </div>
      </dl>

      <div className="mt-4 flex items-center justify-between gap-2 pt-2">
        <span
          className={`text-xs ${
            isDark ? "text-slate-400" : "text-slate-500"
          }`}
        >
          {lastCheckedAt ? `Updated ${lastCheckedAt}` : "Awaiting probe"}
        </span>

        <button
          type="button"
          data-testid="provider-refresh-button"
          disabled={isRefreshing}
          onClick={handleRefreshClick}
          className={`inline-flex items-center rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
            isDark
              ? "border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700"
              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
          }`}
        >
          {isRefreshing ? "Checking..." : actionLabel}
        </button>
      </div>
    </article>
  );
};

export default ProviderStatusCard;
