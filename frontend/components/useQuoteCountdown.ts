import { useCallback, useEffect, useRef, useState } from "react";
import { secondsRemaining, startCountdown } from "./quoteCountdown";

export interface UseQuoteCountdownOptions {
  /** ISO timestamp or Date when the locked SEP-38 quote expires. */
  expiresAt: string | number | Date;
  /** Optional server-vs-client clock drift in ms (see `computeClockOffset`). */
  clockOffsetMs?: number;
  /** Called once each time the active quote reaches 0 seconds. */
  onExpire?: () => void;
  /** Called when the user triggers a quote refresh. */
  onRefresh?: () => void | Promise<void>;
}

export interface UseQuoteCountdownResult {
  secondsLeft: number;
  isExpired: boolean;
  canSubmit: boolean;
  showRefreshPrompt: boolean;
  isRefreshing: boolean;
  refresh: () => Promise<void>;
}

/**
 * React hook that tracks remaining seconds for a locked SEP-38 quote (#2709).
 * Updates every second, disables submission once expired, and clears its
 * interval cleanly on unmount or whenever `expiresAt` changes.
 */
export function useQuoteCountdown({
  expiresAt,
  clockOffsetMs = 0,
  onExpire,
  onRefresh,
}: UseQuoteCountdownOptions): UseQuoteCountdownResult {
  const [secondsLeft, setSecondsLeft] = useState(() =>
    secondsRemaining(expiresAt, clockOffsetMs),
  );
  const [isRefreshing, setIsRefreshing] = useState(false);

  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;

  useEffect(() => {
    const stop = startCountdown({
      expiresAt,
      clockOffsetMs,
      onTick: setSecondsLeft,
      onExpire: () => onExpireRef.current?.(),
    });
    return () => {
      stop();
    };
  }, [expiresAt, clockOffsetMs]);

  const refresh = useCallback(async () => {
    if (!onRefresh || isRefreshing) return;
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setIsRefreshing(false);
    }
  }, [onRefresh, isRefreshing]);

  const isExpired = secondsLeft <= 0;

  return {
    secondsLeft,
    isExpired,
    canSubmit: !isExpired && !isRefreshing,
    showRefreshPrompt: isExpired,
    isRefreshing,
    refresh,
  };
}
