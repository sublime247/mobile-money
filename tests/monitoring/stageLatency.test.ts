import {
  TRANSACTION_STAGES,
  getTransactionStageQuantiles,
  recordTransactionStageDuration,
  timeTransactionStage,
  transactionStageDurationSeconds,
} from "../../src/monitoring/metrics";

describe("transaction stage latency (#2686)", () => {
  beforeEach(() => {
    transactionStageDurationSeconds.reset();
  });

  describe("recordTransactionStageDuration", () => {
    it("records an observation under the given stage/corridor/provider/outcome labels", async () => {
      recordTransactionStageDuration(
        "provider_collection",
        "GH-KE",
        "mtn",
        "success",
        1.2,
      );

      const metric = await transactionStageDurationSeconds.get();
      const sum = metric.values.find(
        (v) =>
          v.metricName?.endsWith("_sum") &&
          v.labels.stage === "provider_collection" &&
          v.labels.corridor === "GH-KE" &&
          v.labels.provider === "mtn" &&
          v.labels.outcome === "success",
      );
      expect(sum?.value).toBeCloseTo(1.2, 5);
    });

    it("clamps a negative duration to zero instead of recording it", async () => {
      recordTransactionStageDuration(
        "compliance_check",
        "GH-KE",
        "internal",
        "success",
        -5,
      );

      const metric = await transactionStageDurationSeconds.get();
      const sum = metric.values.find(
        (v) => v.metricName?.endsWith("_sum") && v.labels.stage === "compliance_check",
      );
      expect(sum?.value).toBe(0);
    });
  });

  describe("timeTransactionStage", () => {
    it("records a success outcome and returns the resolved value", async () => {
      const result = await timeTransactionStage(
        "stellar_settlement",
        "GH-KE",
        "stellar",
        async () => "settled",
      );

      expect(result).toBe("settled");
      const metric = await transactionStageDurationSeconds.get();
      const count = metric.values.find(
        (v) =>
          v.metricName?.endsWith("_count") &&
          v.labels.stage === "stellar_settlement" &&
          v.labels.outcome === "success",
      );
      expect(count?.value).toBe(1);
    });

    it("records a failure outcome and rethrows when the stage function throws", async () => {
      await expect(
        timeTransactionStage("provider_payout", "GH-KE", "mtn", async () => {
          throw new Error("payout rejected");
        }),
      ).rejects.toThrow("payout rejected");

      const metric = await transactionStageDurationSeconds.get();
      const count = metric.values.find(
        (v) =>
          v.metricName?.endsWith("_count") &&
          v.labels.stage === "provider_payout" &&
          v.labels.outcome === "failure",
      );
      expect(count?.value).toBe(1);
    });
  });

  describe("getTransactionStageQuantiles", () => {
    it("returns zeroed quantiles for every stage when nothing has been recorded", async () => {
      const quantiles = await getTransactionStageQuantiles();

      for (const stage of TRANSACTION_STAGES) {
        expect(quantiles[stage]).toEqual({ p50: 0, p95: 0, p99: 0, count: 0 });
      }
    });

    it("estimates p50/p95/p99 for a stage from its recorded observations", async () => {
      const durations = [0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 2, 8];
      for (const d of durations) {
        recordTransactionStageDuration(
          "compliance_check",
          "GH-KE",
          "internal",
          "success",
          d,
        );
      }

      const quantiles = await getTransactionStageQuantiles();
      const stage = quantiles.compliance_check;

      expect(stage.count).toBe(10);
      // 8 of 10 observations are <= 0.25s, so p50 falls in that bucket.
      expect(stage.p50).toBeLessThanOrEqual(0.25);
      // The two outliers (2s, 8s) push p95/p99 into the higher buckets.
      expect(stage.p95).toBeGreaterThan(stage.p50);
      expect(stage.p99).toBeGreaterThanOrEqual(stage.p95);
    });
  });
});
