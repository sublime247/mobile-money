/**
 * Timer logic for the SEP-38 quote countdown (#2039). Kept free of React so it
 * can be unit tested directly.
 */

/**
 * Difference (ms) between the server clock and the local clock. Compute it once
 * when the quote response arrives, from the server timestamp (e.g. the
 * response `Date` header) and `Date.now()` at receipt.
 */
export function computeClockOffset(
  serverTime: string | number | Date | undefined,
  receivedAt: number = Date.now(),
): number {
  if (serverTime === undefined) return 0;
  const server = new Date(serverTime).getTime();
  return Number.isNaN(server) ? 0 : server - receivedAt;
}

/** Whole seconds left before `expiresAt`, corrected for clock drift. Never negative. */
export function secondsRemaining(
  expiresAt: string | number | Date,
  clockOffsetMs = 0,
  now: number = Date.now(),
): number {
  const expiry = new Date(expiresAt).getTime();
  if (Number.isNaN(expiry)) return 0;
  return Math.max(0, Math.ceil((expiry - (now + clockOffsetMs)) / 1000));
}

export interface CountdownOptions {
  expiresAt: string | number | Date;
  clockOffsetMs?: number;
  onTick: (secondsLeft: number) => void;
  onExpire: () => void;
}

export interface QuoteCountdownState {
  expiresAt: string | number | Date;
  secondsLeft: number;
  isExpired: boolean;
  canSubmit: boolean;
  showRefreshPrompt: boolean;
}

export interface QuoteCountdownController {
  getState: () => QuoteCountdownState;
  refresh: (
    nextExpiresAt: string | number | Date,
    nextClockOffsetMs?: number,
  ) => void;
  stop: () => void;
}

/** Ticks once per second; calls `onExpire` exactly once. Returns a stop function. */
export function startCountdown(opts: CountdownOptions): () => void {
  let expired = false;
  let stopped = false;
  let id: ReturnType<typeof setInterval> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (id !== null) {
      clearInterval(id);
      id = null;
    }
  };

  const tick = () => {
    if (stopped) return;
    const left = secondsRemaining(opts.expiresAt, opts.clockOffsetMs);
    opts.onTick(left);
    if (left <= 0 && !expired) {
      expired = true;
      stop();
      opts.onExpire();
    }
  };

  id = setInterval(tick, 1000);
  tick();
  return stop;
}

/**
 * Stateful countdown controller for SEP-38 quotes (#2709).
 * Tracks remaining seconds, disables submission when expired, prompts for
 * refresh, and supports cleanly restarting on quote refresh without leaking timers.
 */
export function createQuoteCountdownController(opts: {
  expiresAt: string | number | Date;
  clockOffsetMs?: number;
  onChange?: (state: QuoteCountdownState) => void;
  onExpire?: () => void;
}): QuoteCountdownController {
  let currentExpiresAt = opts.expiresAt;
  let currentOffset = opts.clockOffsetMs ?? 0;
  let stopTimer: (() => void) | null = null;
  let state: QuoteCountdownState = buildState(currentExpiresAt, currentOffset);

  function buildState(
    expiresAt: string | number | Date,
    clockOffsetMs: number,
  ): QuoteCountdownState {
    const left = secondsRemaining(expiresAt, clockOffsetMs);
    const isExpired = left <= 0;
    return {
      expiresAt,
      secondsLeft: left,
      isExpired,
      canSubmit: !isExpired,
      showRefreshPrompt: isExpired,
    };
  }

  function start() {
    if (stopTimer) {
      stopTimer();
      stopTimer = null;
    }
    stopTimer = startCountdown({
      expiresAt: currentExpiresAt,
      clockOffsetMs: currentOffset,
      onTick: (secondsLeft) => {
        const isExpired = secondsLeft <= 0;
        state = {
          expiresAt: currentExpiresAt,
          secondsLeft,
          isExpired,
          canSubmit: !isExpired,
          showRefreshPrompt: isExpired,
        };
        opts.onChange?.(state);
      },
      onExpire: () => {
        opts.onExpire?.();
      },
    });
  }

  start();

  return {
    getState: () => ({ ...state }),
    refresh: (
      nextExpiresAt: string | number | Date,
      nextClockOffsetMs?: number,
    ) => {
      currentExpiresAt = nextExpiresAt;
      if (nextClockOffsetMs !== undefined) {
        currentOffset = nextClockOffsetMs;
      }
      start();
    },
    stop: () => {
      if (stopTimer) {
        stopTimer();
        stopTimer = null;
      }
    },
  };
}
