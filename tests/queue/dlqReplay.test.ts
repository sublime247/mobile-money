import {
  DlqJobRecord,
  filterDlqJobs,
  isTerminalTransactionStatus,
  replayDlqJobs,
} from "../../src/queue/dlqHandler";
import { parseManageDlqArgs, runManageDlq } from "../../src/scripts/manageDlq";

const SAMPLE_JOBS: DlqJobRecord[] = [
  {
    id: "dlq-1",
    queueName: "transaction-processing-queue",
    errorCode: "PROVIDER_TIMEOUT",
    failedReason: "PROVIDER_TIMEOUT: upstream timed out",
    timestamp: Date.parse("2026-01-10T10:00:00Z"),
    transactionId: "tx-1",
  },
  {
    id: "dlq-2",
    queueName: "transaction-processing-queue",
    errorCode: "PROVIDER_TIMEOUT",
    failedReason: "PROVIDER_TIMEOUT: gateway timeout",
    timestamp: Date.parse("2026-01-12T10:00:00Z"),
    transactionId: "tx-2",
  },
  {
    id: "dlq-3",
    queueName: "webhook-callback-retries",
    errorCode: "HTTP_503",
    failedReason: "HTTP_503: service unavailable",
    timestamp: Date.parse("2026-01-10T08:00:00Z"),
    transactionId: "tx-3",
  },
  {
    id: "dlq-4",
    queueName: "transaction-processing-queue",
    errorCode: "INSUFFICIENT_FUNDS",
    failedReason: "INSUFFICIENT_FUNDS",
    timestamp: Date.parse("2026-01-09T08:00:00Z"),
    transactionId: "tx-4",
  },
];

describe("Queue: DLQ replay command and terminal-state guard (#2648)", () => {
  describe("filterDlqJobs", () => {
    it("filters by queueName, errorCode, and olderThan timestamp", () => {
      const filtered = filterDlqJobs(SAMPLE_JOBS, {
        queueName: "transaction-processing-queue",
        errorCode: "PROVIDER_TIMEOUT",
        olderThan: "2026-01-11T00:00:00Z",
      });

      expect(filtered.map((j) => j.id)).toEqual(["dlq-1"]);
    });

    it("filters by errorCode across queues when queueName is omitted", () => {
      const filtered = filterDlqJobs(SAMPLE_JOBS, {
        errorCode: "HTTP_503",
      });

      expect(filtered.map((j) => j.id)).toEqual(["dlq-3"]);
    });
  });

  describe("isTerminalTransactionStatus", () => {
    it("identifies COMPLETED and REFUNDED as terminal", () => {
      expect(isTerminalTransactionStatus("COMPLETED")).toBe(true);
      expect(isTerminalTransactionStatus("refunded")).toBe(true);
      expect(isTerminalTransactionStatus("FAILED")).toBe(false);
      expect(isTerminalTransactionStatus("PENDING")).toBe(false);
      expect(isTerminalTransactionStatus(null)).toBe(false);
    });
  });

  describe("replayDlqJobs", () => {
    it("lists matching job IDs without re-enqueueing in dry-run mode", async () => {
      const reEnqueue = jest.fn().mockResolvedValue(undefined);

      const result = await replayDlqJobs(
        {
          queueName: "transaction-processing-queue",
          errorCode: "PROVIDER_TIMEOUT",
          dryRun: true,
        },
        {
          getJobs: async () => SAMPLE_JOBS,
          reEnqueue,
        },
      );

      expect(result.dryRun).toBe(true);
      expect(result.matched).toBe(2);
      expect(result.matchedJobIds).toEqual(["dlq-1", "dlq-2"]);
      expect(result.replayed).toBe(0);
      expect(reEnqueue).not.toHaveBeenCalled();
    });

    it("skips transactions already in terminal state (COMPLETED / REFUNDED) before re-enqueueing", async () => {
      const reEnqueue = jest.fn().mockResolvedValue(undefined);
      const statuses: Record<string, string> = {
        "tx-1": "COMPLETED",
        "tx-2": "FAILED",
        "tx-4": "REFUNDED",
      };

      const result = await replayDlqJobs(
        {
          queueName: "transaction-processing-queue",
          dryRun: false,
        },
        {
          getJobs: async () => SAMPLE_JOBS,
          getTransactionStatus: async (txId) => statuses[txId],
          reEnqueue,
        },
      );

      expect(result.matched).toBe(3);
      expect(result.replayed).toBe(1);
      expect(result.replayedJobIds).toEqual(["dlq-2"]);
      expect(result.skippedTerminal).toEqual([
        { jobId: "dlq-1", transactionId: "tx-1", status: "COMPLETED" },
        { jobId: "dlq-4", transactionId: "tx-4", status: "REFUNDED" },
      ]);
      expect(reEnqueue).toHaveBeenCalledTimes(1);
      expect(reEnqueue).toHaveBeenCalledWith(SAMPLE_JOBS[1]);
    });
  });

  describe("manageDlq CLI replay command", () => {
    it("parses replay flags correctly", () => {
      const parsed = parseManageDlqArgs([
        "replay",
        "--queue-name",
        "transaction-processing-queue",
        "--error-code",
        "PROVIDER_TIMEOUT",
        "--older-than",
        "2026-01-11T00:00:00Z",
        "--dry-run",
      ]);

      expect(parsed.command).toBe("replay");
      expect(parsed.queueName).toBe("transaction-processing-queue");
      expect(parsed.errorCode).toBe("PROVIDER_TIMEOUT");
      expect(parsed.olderThan).toBe(Date.parse("2026-01-11T00:00:00Z"));
      expect(parsed.dryRun).toBe(true);
    });

    it("prints matching job IDs on --dry-run without re-enqueueing", async () => {
      const output: string[] = [];
      const reEnqueue = jest.fn().mockResolvedValue(undefined);

      const exitCode = await runManageDlq(
        [
          "replay",
          "--queue-name",
          "transaction-processing-queue",
          "--error-code",
          "PROVIDER_TIMEOUT",
          "--dry-run",
        ],
        {
          out: (line) => output.push(line),
          err: (line) => output.push(line),
          dlqDeps: {
            getJobs: async () => SAMPLE_JOBS,
            reEnqueue,
          },
        },
      );

      expect(exitCode).toBe(0);
      expect(reEnqueue).not.toHaveBeenCalled();
      expect(output.join("\n")).toContain(
        "Dry run: 2 DLQ job(s) would be replayed",
      );
      expect(output.join("\n")).toContain("dlq-1");
      expect(output.join("\n")).toContain("dlq-2");
    });
  });
});
