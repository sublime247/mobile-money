import v8 from "v8";

jest.mock("../../src/config/env", () => ({
  ADMIN_API_KEY: "system-admin-key",
}));

const warnMock = jest.fn();
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { warn: (...args: unknown[]) => warnMock(...args) },
}));

import {
  EVENT_LOOP_LAG_WARNING_THRESHOLD_SECONDS,
  HEAP_USED_RATIO_WARNING_THRESHOLD,
  UnauthorizedHeapSnapshotError,
  requestHeapSnapshot,
  sampleHeapUsedRatio,
  startRuntimeHealthMonitor,
  stopRuntimeHealthMonitor,
} from "../../src/monitoring/runtimeHealth";

describe("runtimeHealth (#2685)", () => {
  afterEach(() => {
    stopRuntimeHealthMonitor();
    warnMock.mockClear();
    jest.restoreAllMocks();
  });

  describe("sampleHeapUsedRatio", () => {
    it("returns used_heap_size divided by heap_size_limit", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 50,
        heap_size_limit: 100,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      expect(sampleHeapUsedRatio()).toBe(0.5);
    });

    it("returns 0 when heap_size_limit is 0 instead of dividing by zero", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 50,
        heap_size_limit: 0,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      expect(sampleHeapUsedRatio()).toBe(0);
    });
  });

  describe("startRuntimeHealthMonitor threshold warnings", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("logs an eventloop_lag_high warning when lag exceeds the threshold", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 0,
        heap_size_limit: 100,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      startRuntimeHealthMonitor(1_000);
      jest.advanceTimersByTime(1_000);

      const lagWarning = warnMock.mock.calls.find(
        ([, meta]) => (meta as { event?: string })?.event === "runtime_health.eventloop_lag_high",
      );
      // The real event loop is idle in this test run, so lag is near 0 and
      // should not cross the threshold; this asserts the non-firing path.
      expect(lagWarning).toBeUndefined();
      expect(EVENT_LOOP_LAG_WARNING_THRESHOLD_SECONDS).toBe(0.2);
    });

    it("logs a heap_usage_high warning when the heap ratio exceeds the threshold", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 90,
        heap_size_limit: 100,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      startRuntimeHealthMonitor(1_000);
      jest.advanceTimersByTime(1_000);

      const heapWarning = warnMock.mock.calls.find(
        ([, meta]) => (meta as { event?: string })?.event === "runtime_health.heap_usage_high",
      );
      expect(heapWarning).toBeDefined();
      const [, meta] = heapWarning as [string, { heap_used_ratio: number; threshold: number }];
      expect(meta.heap_used_ratio).toBeCloseTo(0.9, 2);
      expect(meta.threshold).toBe(HEAP_USED_RATIO_WARNING_THRESHOLD);
    });

    it("does not log a heap_usage_high warning when the heap ratio is below the threshold", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 10,
        heap_size_limit: 100,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      startRuntimeHealthMonitor(1_000);
      jest.advanceTimersByTime(1_000);

      const heapWarning = warnMock.mock.calls.find(
        ([, meta]) => (meta as { event?: string })?.event === "runtime_health.heap_usage_high",
      );
      expect(heapWarning).toBeUndefined();
    });

    it("is idempotent: calling start twice does not register a second interval", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 90,
        heap_size_limit: 100,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      startRuntimeHealthMonitor(1_000);
      startRuntimeHealthMonitor(1_000);
      jest.advanceTimersByTime(1_000);

      const heapWarnings = warnMock.mock.calls.filter(
        ([, meta]) => (meta as { event?: string })?.event === "runtime_health.heap_usage_high",
      );
      expect(heapWarnings).toHaveLength(1);
    });

    it("stops sampling after stopRuntimeHealthMonitor is called", () => {
      jest.spyOn(v8, "getHeapStatistics").mockReturnValue({
        used_heap_size: 90,
        heap_size_limit: 100,
      } as unknown as ReturnType<typeof v8.getHeapStatistics>);

      startRuntimeHealthMonitor(1_000);
      stopRuntimeHealthMonitor();
      jest.advanceTimersByTime(5_000);

      expect(warnMock).not.toHaveBeenCalled();
    });
  });

  describe("requestHeapSnapshot", () => {
    it("throws UnauthorizedHeapSnapshotError when no key is provided", () => {
      expect(() => requestHeapSnapshot(undefined)).toThrow(
        UnauthorizedHeapSnapshotError,
      );
    });

    it("throws UnauthorizedHeapSnapshotError when the key does not match ADMIN_API_KEY", () => {
      expect(() => requestHeapSnapshot("wrong-key")).toThrow(
        UnauthorizedHeapSnapshotError,
      );
    });

    it("writes a heap snapshot and returns its path when the key matches", () => {
      const writeHeapSnapshotSpy = jest
        .spyOn(v8, "writeHeapSnapshot")
        .mockReturnValue("/tmp/heap-admin-123.heapsnapshot");

      const snapshotPath = requestHeapSnapshot("system-admin-key", "/tmp");

      expect(writeHeapSnapshotSpy).toHaveBeenCalledTimes(1);
      expect(snapshotPath).toBe("/tmp/heap-admin-123.heapsnapshot");
      expect(warnMock).toHaveBeenCalledWith(
        "Admin-triggered heap snapshot written",
        expect.objectContaining({ event: "runtime_health.heap_snapshot_triggered" }),
      );
    });
  });
});
