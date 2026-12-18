/**
 * In-flight publish backpressure guard with high/low water-mark hysteresis (#2706).
 *
 * When in-flight events reach `highWaterMark` (`MAX_INFLIGHT_EVENTS`), the guard
 * enters the saturated state and rejects new requests so the HTTP layer can
 * respond with HTTP 503 and `Retry-After: 5`. It automatically recovers once
 * the in-flight count drops strictly below `lowWaterMark`.
 */

export interface BackpressureOptions {
  /** Maximum concurrent in-flight publish events before rejecting (default: 1000). */
  highWaterMark: number;
  /**
   * Recovery threshold. Once saturated, new requests are rejected until
   * `inFlight < lowWaterMark`. Defaults to 80% of `highWaterMark` (minimum 1).
   */
  lowWaterMark?: number;
  /** Value for the HTTP `Retry-After` header in seconds (default: 5). */
  retryAfterSeconds?: number;
}

export interface BackpressureStats {
  inFlight: number;
  highWaterMark: number;
  lowWaterMark: number;
  saturated: boolean;
  retryAfterSeconds: number;
}

export class BackpressureGuard {
  private inFlight = 0;
  private saturated = false;
  private readonly highWaterMark: number;
  private readonly lowWaterMark: number;
  private readonly retryAfterSeconds: number;

  constructor(options: BackpressureOptions) {
    const hwm = Math.max(1, Math.floor(options.highWaterMark));
    const defaultLwm = Math.max(1, Math.floor(hwm * 0.8));
    const rawLwm =
      options.lowWaterMark !== undefined
        ? Math.floor(options.lowWaterMark)
        : defaultLwm;

    this.highWaterMark = hwm;
    // Ensure lowWaterMark is in [1, highWaterMark] so recovery always occurs
    // when inFlight drops below lowWaterMark (including to 0).
    this.lowWaterMark = Math.min(Math.max(1, rawLwm), hwm);
    this.retryAfterSeconds = Math.max(
      1,
      Math.floor(options.retryAfterSeconds ?? 5),
    );
  }

  /**
   * Attempts to acquire an in-flight slot.
   * Returns `true` if accepted, or `false` if the queue is saturated.
   */
  tryAcquire(): boolean {
    if (this.saturated) {
      return false;
    }
    if (this.inFlight >= this.highWaterMark) {
      this.saturated = true;
      return false;
    }
    this.inFlight += 1;
    return true;
  }

  /**
   * Releases an in-flight slot and clears saturation once `inFlight < lowWaterMark`.
   */
  release(): void {
    if (this.inFlight > 0) {
      this.inFlight -= 1;
    }
    if (this.saturated && this.inFlight < this.lowWaterMark) {
      this.saturated = false;
    }
  }

  isSaturated(): boolean {
    return this.saturated;
  }

  getInFlight(): number {
    return this.inFlight;
  }

  getRetryAfterSeconds(): number {
    return this.retryAfterSeconds;
  }

  getStats(): BackpressureStats {
    return {
      inFlight: this.inFlight,
      highWaterMark: this.highWaterMark,
      lowWaterMark: this.lowWaterMark,
      saturated: this.saturated,
      retryAfterSeconds: this.retryAfterSeconds,
    };
  }
}
