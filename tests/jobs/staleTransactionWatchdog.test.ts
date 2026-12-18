const mockPoolQuery = jest.fn();
const mockUpdateStatus = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();
const mockStaleCounterInc = jest.fn();
const mockRecordTransactionMetrics = jest.fn();

jest.mock("../../src/config/database", () => ({
  pool: { query: (...args: unknown[]) => mockPoolQuery(...args) },
}));

jest.mock("../../src/models/transaction", () => ({
  TransactionModel: jest.fn().mockImplementation(() => ({
    updateStatus: (...args: unknown[]) => mockUpdateStatus(...args),
  })),
  TransactionStatus: {
    Completed: "completed",
    Failed: "failed",
    Expired: "expired",
  },
}));

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: {
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

jest.mock("../../src/utils/metrics", () => ({
  recordTransactionMetrics: (...args: unknown[]) =>
    mockRecordTransactionMetrics(...args),
  staleTransactionsResolvedTotal: {
    inc: (...args: unknown[]) => mockStaleCounterInc(...args),
  },
}));

// Mock the entire service module to avoid pulling in axios/provider dependencies
jest.mock("../../src/services/mobilemoney/mobileMoneyService", () => ({
  MobileMoneyService: jest.fn(),
}));

import {
  runStaleTransactionWatchdog,
  type StaleTransactionAuditEvent,
} from "../../src/jobs/staleTransactionWatchdog";
import { MobileMoneyService } from "../../src/services/mobilemoney/mobileMoneyService";

function makeService(
  statusMap: Record<
    string,
    "completed" | "successful" | "failed" | "rejected" | "pending" | "unknown"
  >,
): MobileMoneyService {
  return {
    getTransactionStatus: jest.fn(async (provider: string, ref: string) => ({
      success: true,
      data: { status: statusMap[ref] ?? "unknown" },
    })),
  } as unknown as MobileMoneyService;
}

function makeUnreachableService(): MobileMoneyService {
  return {
    getTransactionStatus: jest.fn(async () => ({
      success: false,
      error: "provider unreachable",
    })),
  } as unknown as MobileMoneyService;
}

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  delete process.env.STALE_TRANSACTION_HOURS;
  delete process.env.STALE_TX_TIMEOUT_MINUTES;
});

describe("runStaleTransactionWatchdog", () => {
  it("logs and returns early when no stale transactions exist", async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });
    await runStaleTransactionWatchdog(makeService({}));
    expect(mockUpdateStatus).not.toHaveBeenCalled();
    expect(mockLoggerInfo).toHaveBeenCalledWith("No stale transactions found");
  });

  it("finalises a completed transaction when provider reports completed", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-1", reference_number: "REF-001", provider: "mtn", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeService({ "REF-001": "completed" }));

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-1", "completed");
  });

  it("finalises a completed transaction when provider reports successful", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-1b", reference_number: "REF-001B", provider: "mtn", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeService({ "REF-001B": "successful" }));

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-1b", "completed");
  });

  it("finalises as failed when the provider actually reports failed (issue #1793)", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-2", reference_number: "REF-002", provider: "airtel", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeService({ "REF-002": "failed" }));

    // A genuine provider-reported failure is Failed, not Expired.
    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-2", "failed");
  });

  it("finalises as failed when the provider reports rejected", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-2b", reference_number: "REF-002B", provider: "airtel", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeService({ "REF-002B": "rejected" }));

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-2b", "failed");
  });

  it("finalises as expired (not failed) when the provider still reports pending (issue #1793)", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-3", reference_number: "REF-003", provider: "orange", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeService({ "REF-003": "pending" }));

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-3", "expired");
    expect(mockUpdateStatus).not.toHaveBeenCalledWith("tx-3", "failed");
  });

  it("finalises as expired (not failed) when the provider returns unknown (issue #1793)", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-4", reference_number: "REF-004", provider: "mtn", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeService({ "REF-004": "unknown" }));

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-4", "expired");
  });

  it("finalises as expired (not failed) when the provider is unreachable (issue #1793)", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-4b", reference_number: "REF-004B", provider: "mtn", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(makeUnreachableService());

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-4b", "expired");
    expect(mockUpdateStatus).not.toHaveBeenCalledWith("tx-4b", "failed");
  });

  it("handles multiple transactions with mixed outcomes, correctly separating failed from expired", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-5", reference_number: "REF-005", provider: "mtn", created_at: new Date() },
        { id: "tx-6", reference_number: "REF-006", provider: "airtel", created_at: new Date() },
        { id: "tx-7", reference_number: "REF-007", provider: "orange", created_at: new Date() },
      ],
    });

    await runStaleTransactionWatchdog(
      makeService({ "REF-005": "completed", "REF-006": "failed", "REF-007": "unknown" }),
    );

    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-5", "completed");
    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-6", "failed");
    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-7", "expired");
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { resolved: 2, expired: 1, errors: 0 },
      "Stale transaction watchdog completed",
    );
  });

  it("counts errors and continues when updateStatus throws", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { id: "tx-8", reference_number: "REF-008", provider: "mtn", created_at: new Date() },
      ],
    });
    mockUpdateStatus.mockRejectedValueOnce(new Error("DB error"));

    await runStaleTransactionWatchdog(makeService({ "REF-008": "completed" }));

    expect(mockLoggerError).toHaveBeenCalledWith(
      { error: expect.any(Error), transactionId: "tx-8" },
      "Error processing stale transaction",
    );
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { resolved: 0, expired: 0, errors: 1 },
      "Stale transaction watchdog completed",
    );
  });

  it("uses STALE_TRANSACTION_HOURS env var in query", async () => {
    process.env.STALE_TRANSACTION_HOURS = "24";
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });

    await runStaleTransactionWatchdog(makeService({}));

    expect(mockPoolQuery).toHaveBeenCalledWith(expect.stringContaining("24 hours"));
  });

  it("defaults to 12 hours when env var is not set", async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });

    await runStaleTransactionWatchdog(makeService({}));

    expect(mockPoolQuery).toHaveBeenCalledWith(expect.stringContaining("12 hours"));
  });

  // ── Issue #2654: Hung intermediate states, STALE_TX_TIMEOUT_MINUTES, refund, audit & metrics ──

  it("queries non-terminal intermediate states older than STALE_TX_TIMEOUT_MINUTES via indexed scan", async () => {
    process.env.STALE_TX_TIMEOUT_MINUTES = "45";
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });

    const summary = await runStaleTransactionWatchdog(makeService({}));

    expect(summary).toEqual({
      scanned: 0,
      resolved: 0,
      failed: 0,
      expired: 0,
      refunded: 0,
      errors: 0,
    });
    const sql = mockPoolQuery.mock.calls[0][0] as string;
    expect(sql).toContain("status IN ('pending', 'processing', 'awaiting_provider')");
    expect(sql).toContain("updated_at < NOW() - INTERVAL '45 minutes'");
  });

  it("recovers a hung PROCESSING order when provider confirms completion (no refund triggered)", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "tx-proc-1",
          reference_number: "REF-PROC-1",
          provider: "mtn",
          status: "processing",
          created_at: new Date(),
          updated_at: new Date(),
        },
      ],
    });

    const service = makeService({ "REF-PROC-1": "completed" });
    const onTriggerRefund = jest.fn(async () => undefined);
    const auditEvents: StaleTransactionAuditEvent[] = [];

    const summary = await runStaleTransactionWatchdog({
      service,
      timeoutMinutes: 30,
      skipMtnProactiveWatchdog: true,
      onTriggerRefund,
      emitAuditEvent: (evt) => {
        auditEvents.push(evt);
      },
    });

    expect(service.getTransactionStatus).toHaveBeenCalledTimes(1);
    expect(service.getTransactionStatus).toHaveBeenCalledWith("mtn", "REF-PROC-1");
    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-proc-1", "completed");
    expect(onTriggerRefund).not.toHaveBeenCalled();
    expect(mockStaleCounterInc).toHaveBeenCalledWith({
      provider: "mtn",
      outcome: "completed",
    });
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      event: "stale_transaction_resolved",
      transactionId: "tx-proc-1",
      referenceNumber: "REF-PROC-1",
      provider: "mtn",
      previousStatus: "processing",
      newStatus: "completed",
      providerStatus: "completed",
      refundTriggered: false,
      reason: "provider_confirmed_completed",
    });
    expect(summary).toEqual({
      scanned: 1,
      resolved: 1,
      failed: 0,
      expired: 0,
      refunded: 0,
      errors: 0,
    });
  });

  it("queries provider once and transitions hung AWAITING_PROVIDER order to FAILED with refund on timeout", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "tx-await-1",
          reference_number: "REF-AWAIT-1",
          provider: "airtel",
          status: "awaiting_provider",
          created_at: new Date(),
          updated_at: new Date(),
        },
      ],
    });

    const service = makeService({ "REF-AWAIT-1": "pending" });
    const onTriggerRefund = jest.fn(async () => undefined);
    const auditEvents: StaleTransactionAuditEvent[] = [];

    const summary = await runStaleTransactionWatchdog({
      service,
      timeoutMinutes: 30,
      skipMtnProactiveWatchdog: true,
      onTriggerRefund,
      emitAuditEvent: (evt) => {
        auditEvents.push(evt);
      },
    });

    expect(service.getTransactionStatus).toHaveBeenCalledTimes(1);
    expect(service.getTransactionStatus).toHaveBeenCalledWith("airtel", "REF-AWAIT-1");
    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-await-1", "failed");
    expect(onTriggerRefund).toHaveBeenCalledTimes(1);
    expect(onTriggerRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: "tx-await-1", reference_number: "REF-AWAIT-1" }),
      "corridor_sla_timeout_pending",
    );
    expect(mockStaleCounterInc).toHaveBeenCalledWith({
      provider: "airtel",
      outcome: "failed",
    });
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      event: "stale_transaction_resolved",
      transactionId: "tx-await-1",
      previousStatus: "awaiting_provider",
      newStatus: "failed",
      providerStatus: "pending",
      refundTriggered: true,
      reason: "corridor_sla_timeout_pending",
    });
    expect(summary).toEqual({
      scanned: 1,
      resolved: 0,
      failed: 1,
      expired: 0,
      refunded: 1,
      errors: 0,
    });
  });

  it("transitions hung PROCESSING order to FAILED and triggers refund when provider is unreachable", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "tx-proc-unreach",
          reference_number: "REF-UNREACH-1",
          provider: "orange",
          status: "processing",
          created_at: new Date(),
          updated_at: new Date(),
        },
      ],
    });

    const service = makeUnreachableService();
    const onTriggerRefund = jest.fn(async () => undefined);
    const auditEvents: StaleTransactionAuditEvent[] = [];

    const summary = await runStaleTransactionWatchdog({
      service,
      timeoutMinutes: 60,
      skipMtnProactiveWatchdog: true,
      onTriggerRefund,
      emitAuditEvent: (evt) => {
        auditEvents.push(evt);
      },
    });

    expect(service.getTransactionStatus).toHaveBeenCalledTimes(1);
    expect(mockUpdateStatus).toHaveBeenCalledWith("tx-proc-unreach", "failed");
    expect(onTriggerRefund).toHaveBeenCalledTimes(1);
    expect(mockStaleCounterInc).toHaveBeenCalledWith({
      provider: "orange",
      outcome: "failed",
    });
    expect(auditEvents[0]).toMatchObject({
      transactionId: "tx-proc-unreach",
      previousStatus: "processing",
      newStatus: "failed",
      providerStatus: "unreachable",
      refundTriggered: true,
      reason: "provider_status_unreachable",
    });
    expect(summary.failed).toBe(1);
    expect(summary.refunded).toBe(1);
  });
});
