import * as fs from "fs";
import * as path from "path";
import {
  computeClockOffset,
  createQuoteCountdownController,
  secondsRemaining,
  startCountdown,
} from "../../frontend/components/quoteCountdown";

describe("SEP-38 quote countdown (#2039, #2709)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => jest.useRealTimers());

  it("computes seconds remaining and never goes negative", () => {
    const now = Date.now();
    expect(secondsRemaining(new Date(now + 30_000).toISOString())).toBe(30);
    expect(secondsRemaining(new Date(now - 5_000).toISOString())).toBe(0);
    expect(secondsRemaining("not-a-date")).toBe(0);
  });

  it("corrects for client clock drift using the server timestamp", () => {
    // Client clock is 20s ahead of the server.
    const serverTime = new Date(Date.now() - 20_000).toISOString();
    const offset = computeClockOffset(serverTime);
    expect(offset).toBe(-20_000);
    const expiresAt = new Date(Date.now() + 10_000).toISOString();
    expect(secondsRemaining(expiresAt, 0)).toBe(10);
    expect(secondsRemaining(expiresAt, offset)).toBe(30);
    expect(computeClockOffset(undefined)).toBe(0);
  });

  it("ticks every second and fires onExpire exactly once", () => {
    const onTick = jest.fn();
    const onExpire = jest.fn();
    startCountdown({
      expiresAt: new Date(Date.now() + 3_000).toISOString(),
      onTick,
      onExpire,
    });
    expect(onTick).toHaveBeenLastCalledWith(3);

    jest.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenLastCalledWith(2);
    expect(onExpire).not.toHaveBeenCalled();

    jest.advanceTimersByTime(2000);
    expect(onTick).toHaveBeenLastCalledWith(0);
    expect(onExpire).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(5000);
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  it("stop function cancels the timer cleanly", () => {
    const onTick = jest.fn();
    const stop = startCountdown({
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
      onTick,
      onExpire: jest.fn(),
    });
    stop();
    onTick.mockClear();
    jest.advanceTimersByTime(3000);
    expect(onTick).not.toHaveBeenCalled();
  });

  it("disables submission and shows refresh prompt on expiration, then re-enables on quote refresh", () => {
    const onExpire = jest.fn();
    const onChange = jest.fn();
    const controller = createQuoteCountdownController({
      expiresAt: new Date(Date.now() + 3_000).toISOString(),
      onChange,
      onExpire,
    });

    expect(controller.getState()).toMatchObject({
      secondsLeft: 3,
      isExpired: false,
      canSubmit: true,
      showRefreshPrompt: false,
    });

    // Advance until expiration
    jest.advanceTimersByTime(3_000);
    expect(controller.getState()).toMatchObject({
      secondsLeft: 0,
      isExpired: true,
      canSubmit: false,
      showRefreshPrompt: true,
    });
    expect(onExpire).toHaveBeenCalledTimes(1);

    // Refresh with a new quote valid for 15 seconds
    const refreshedExpiry = new Date(Date.now() + 15_000).toISOString();
    controller.refresh(refreshedExpiry);

    expect(controller.getState()).toMatchObject({
      secondsLeft: 15,
      isExpired: false,
      canSubmit: true,
      showRefreshPrompt: false,
    });

    jest.advanceTimersByTime(5_000);
    expect(controller.getState().secondsLeft).toBe(10);
    expect(controller.getState().canSubmit).toBe(true);

    // Clean unmount/stop prevents further ticks
    controller.stop();
    const callsAfterStop = onChange.mock.calls.length;
    jest.advanceTimersByTime(15_000);
    expect(onChange.mock.calls.length).toBe(callsAfterStop);
  });
});

describe("QuoteCountdown and FxCalculator ARIA & layout stability (#2708, #2709)", () => {
  const quoteCountdownPath = path.join(
    __dirname,
    "../../frontend/components/QuoteCountdown.tsx",
  );
  const fxCalculatorPath = path.join(
    __dirname,
    "../../frontend/components/FxCalculator.tsx",
  );
  const hookPath = path.join(
    __dirname,
    "../../frontend/components/useQuoteCountdown.ts",
  );

  it("QuoteCountdown uses useQuoteCountdown hook, disables submit when expired, and prevents layout shift", () => {
    const source = fs.readFileSync(quoteCountdownPath, "utf8");
    const hookSource = fs.readFileSync(hookPath, "utf8");

    expect(source).toContain("useQuoteCountdown");
    expect(source).toContain('aria-live="polite"');
    expect(source).toContain('aria-atomic="true"');
    expect(source).toContain("disabled={!canSubmit}");
    expect(source).toContain("Refresh Quote");
    expect(source).toContain('fontVariantNumeric: "tabular-nums"');
    expect(source).toContain('contain: "layout style"');
    expect(hookSource).toContain("return () =>");
  });

  it("FxCalculator wraps dynamic rates and fees in aria-live='polite' with labeled controls and swap button", () => {
    const source = fs.readFileSync(fxCalculatorPath, "utf8");

    expect(source).toContain('aria-live="polite"');
    expect(source).toContain('aria-atomic="true"');
    expect(source).toContain('aria-label="Target currency"');
    expect(source).toContain("aria-pressed={reversed}");
    expect(source).toContain('fontVariantNumeric: "tabular-nums"');
  });
});
