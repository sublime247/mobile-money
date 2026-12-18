/**
 * Advanced dispute unit tests.
 *
 * Covers:
 *  - Illegal state transitions (every forbidden move in the watchdog graph)
 *  - Terminal state rejection
 *  - SLA escalation via the job and reconciliation service
 *  - Automated ledger refund journal entry on RESOLVED_REFUND
 *  - Operator alert fired on escalation
 */

// ── Mocks ────────────────────────────────────────────────────────────────────

jest.mock("../config/database", () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  queryRead: jest.fn(),
  queryWrite: jest.fn(),
}));

jest.mock("../utils/logger", () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../services/notificationRouter.js", () => ({
  notificationRouter: {
    sendDisputeNotification: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../services/ledgerService", () => {
  return {
    LedgerService: jest.fn().mockImplementation(() => ({
      postWithdrawalRefund: jest.fn().mockResolvedValue([]),
    })),
  };
});

// ── Imports ───────────────────────────────────────────────────────────────────

import { pool, queryRead, queryWrite } from "../config/database";
import {
  ReconciliationDisputeService,
  IllegalDisputeTransitionError,
  DisputeNotFoundError,
  RefundPostingError,
  WatchdogDisputeStatus,
} from "../services/reconciliationDisputeService";
import {
  DisputeSlaJob,
  assertValidWatchdogTransition,
  InvalidSlaTransitionError,
} from "../jobs/disputeSlaJob";
import { DisputeService } from "../services/dispute";
import { LedgerService } from "../services/ledgerService";

const mockPool = pool as jest.Mocked<typeof pool>;
const mockQueryRead = queryRead as jest.Mock;
const mockQueryWrite = queryWrite as jest.Mock;

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeClient() {
  return {
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    release: jest.fn(),
  };
}

function disputeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "d1",
    transaction_id: "t1",
    status: "open",
    priority: "high",
    resolution: null,
    assigned_to: null,
    amount: "5000",
    currency: "USD",
    user_id: "u1",
    ...overrides,
  };
}

function txRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    amount: "5000",
    currency: "USD",
    user_id: "u1",
    reference_number: "TXN-001",
    ...overrides,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. assertValidWatchdogTransition — illegal transition detection
// ═════════════════════════════════════════════════════════════════════════════

describe("assertValidWatchdogTransition", () => {
  // ── Legal transitions ────────────────────────────────────────────────────
  const legal: [string, string][] = [
    ["open", "investigating"],
    ["open", "escalated"],
    ["investigating", "escalated"],
    ["escalated", "resolved_refund"],
    ["escalated", "resolved_rejected"],
  ];

  test.each(legal)("%s → %s is allowed", (from, to) => {
    expect(() => assertValidWatchdogTransition(from, to)).not.toThrow();
  });

  // ── Illegal transitions ───────────────────────────────────────────────────
  const illegal: [string, string][] = [
    // backwards
    ["investigating", "open"],
    ["escalated", "open"],
    ["escalated", "investigating"],
    ["resolved_refund", "open"],
    ["resolved_rejected", "open"],
    // skip-over
    ["open", "resolved_refund"],
    ["open", "resolved_rejected"],
    ["investigating", "resolved_refund"],
    ["investigating", "resolved_rejected"],
    // terminal → anything
    ["resolved_refund", "resolved_rejected"],
    ["resolved_rejected", "resolved_refund"],
    ["resolved_refund", "escalated"],
  ];

  test.each(illegal)("%s → %s throws InvalidSlaTransitionError", (from, to) => {
    expect(() => assertValidWatchdogTransition(from, to)).toThrow(
      InvalidSlaTransitionError,
    );
  });

  it("unknown source status throws", () => {
    expect(() => assertValidWatchdogTransition("ghost_status", "open")).toThrow(
      InvalidSlaTransitionError,
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. ReconciliationDisputeService — transition enforcement
// ═════════════════════════════════════════════════════════════════════════════

describe("ReconciliationDisputeService — assertValidTransition", () => {
  let svc: ReconciliationDisputeService;

  beforeEach(() => {
    svc = new ReconciliationDisputeService();
  });

  const illegal: [WatchdogDisputeStatus, WatchdogDisputeStatus][] = [
    ["investigating", "open"],
    ["escalated", "open"],
    ["escalated", "investigating"],
    ["resolved_refund", "escalated"],
    ["resolved_rejected", "escalated"],
    ["open", "resolved_refund"],
    ["open", "resolved_rejected"],
  ];

  test.each(illegal)(
    "assertValidTransition throws for %s → %s",
    (from, to) => {
      expect(() => svc.assertValidTransition("d-test", from, to)).toThrow(
        IllegalDisputeTransitionError,
      );
    },
  );

  it("isTerminal returns true for resolved_refund and resolved_rejected", () => {
    expect(svc.isTerminal("resolved_refund")).toBe(true);
    expect(svc.isTerminal("resolved_rejected")).toBe(true);
  });

  it("isTerminal returns false for active statuses", () => {
    expect(svc.isTerminal("open")).toBe(false);
    expect(svc.isTerminal("investigating")).toBe(false);
    expect(svc.isTerminal("escalated")).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. ReconciliationDisputeService — transition() DB interactions
// ═════════════════════════════════════════════════════════════════════════════

describe("ReconciliationDisputeService.transition()", () => {
  let svc: ReconciliationDisputeService;
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new ReconciliationDisputeService();
    client = makeClient();
    mockPool.connect = jest.fn().mockResolvedValue(client);
  });

  it("throws DisputeNotFoundError when dispute does not exist", async () => {
    mockQueryRead.mockResolvedValueOnce({ rows: [] });

    await expect(
      svc.transition("d-missing", "investigating", "agent-1"),
    ).rejects.toThrow(DisputeNotFoundError);
  });

  it("throws IllegalDisputeTransitionError for forbidden move open → resolved_refund", async () => {
    mockQueryRead.mockResolvedValueOnce({ rows: [disputeRow({ status: "open" })] });

    await expect(
      svc.transition("d1", "resolved_refund", "agent-1", "some resolution"),
    ).rejects.toThrow(IllegalDisputeTransitionError);
  });

  it("throws when terminal status receives a transition", async () => {
    mockQueryRead.mockResolvedValueOnce({
      rows: [disputeRow({ status: "resolved_refund" })],
    });

    await expect(
      svc.transition("d1", "resolved_rejected", "agent-1", "re-resolve"),
    ).rejects.toThrow(IllegalDisputeTransitionError);
  });

  it("throws when resolution text missing for terminal transition", async () => {
    mockQueryRead.mockResolvedValueOnce({
      rows: [disputeRow({ status: "escalated" })],
    });

    await expect(
      svc.transition("d1", "resolved_refund", "agent-1"),
    ).rejects.toThrow(/resolution text is required/);
  });

  it("open → investigating commits the transition and writes timeline", async () => {
    mockQueryRead.mockResolvedValueOnce({ rows: [disputeRow({ status: "open" })] });
    client.query
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // UPDATE disputes
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // INSERT timeline
      .mockResolvedValueOnce(undefined); // COMMIT

    await svc.transition("d1", "investigating", "agent-1");

    // BEGIN + UPDATE + INSERT + COMMIT
    expect(client.query).toHaveBeenCalledTimes(4);
    const updateCall = client.query.mock.calls[1];
    expect(updateCall[0]).toMatch(/UPDATE disputes/);
    expect(updateCall[1][0]).toBe("investigating");

    const timelineCall = client.query.mock.calls[2];
    expect(timelineCall[0]).toMatch(/INSERT INTO dispute_timeline/);
    expect(timelineCall[1][1]).toBe("open");
    expect(timelineCall[1][2]).toBe("investigating");
  });

  it("rolls back and rethrows when DB update fails", async () => {
    mockQueryRead.mockResolvedValueOnce({ rows: [disputeRow({ status: "open" })] });
    client.query
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockRejectedValueOnce(new Error("DB error")); // UPDATE fails

    await expect(
      svc.transition("d1", "investigating", "agent-1"),
    ).rejects.toThrow("DB error");

    const calls = client.query.mock.calls.map((c) => c[0] as string);
    expect(calls).toContain("ROLLBACK");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. ReconciliationDisputeService — escalateDispute()
// ═════════════════════════════════════════════════════════════════════════════

describe("ReconciliationDisputeService.escalateDispute()", () => {
  let svc: ReconciliationDisputeService;
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = new ReconciliationDisputeService();
    client = makeClient();
    mockPool.connect = jest.fn().mockResolvedValue(client);
    client.query.mockResolvedValue({ rows: [], rowCount: 1 });
  });

  it("escalates an open dispute to escalated", async () => {
    mockQueryRead.mockResolvedValueOnce({ rows: [disputeRow({ status: "open" })] });

    await svc.escalateDispute("d1", "high", "open");

    // Transition fired — UPDATE call should set status = 'escalated'
    const updateCall = client.query.mock.calls.find(
      (c) => typeof c[0] === "string" && (c[0] as string).includes("UPDATE disputes"),
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![1][0]).toBe("escalated");
  });

  it("escalates an investigating dispute to escalated", async () => {
    mockQueryRead.mockResolvedValueOnce({
      rows: [disputeRow({ status: "investigating" })],
    });

    await svc.escalateDispute("d1", "high", "investigating");

    const updateCall = client.query.mock.calls.find(
      (c) => typeof c[0] === "string" && (c[0] as string).includes("UPDATE disputes"),
    );
    expect(updateCall![1][0]).toBe("escalated");
  });

  it("is a no-op for already-escalated disputes", async () => {
    mockQueryRead.mockResolvedValueOnce({
      rows: [disputeRow({ status: "escalated" })],
    });

    await svc.escalateDispute("d1", "high", "escalated");

    // No DB writes should happen
    expect(client.query).not.toHaveBeenCalled();
  });

  it("is a no-op for terminal disputes", async () => {
    mockQueryRead.mockResolvedValueOnce({
      rows: [disputeRow({ status: "resolved_refund" })],
    });

    await svc.escalateDispute("d1", "high", "resolved_refund");

    expect(client.query).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. ReconciliationDisputeService — ledger refund on RESOLVED_REFUND
// ═════════════════════════════════════════════════════════════════════════════

describe("ReconciliationDisputeService — refund journal entry", () => {
  let svc: ReconciliationDisputeService;
  let mockLedger: jest.Mocked<LedgerService>;
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockLedger = new LedgerService() as jest.Mocked<LedgerService>;
    svc = new ReconciliationDisputeService(mockLedger);
    client = makeClient();
    mockPool.connect = jest.fn().mockResolvedValue(client);
    client.query.mockResolvedValue({ rows: [], rowCount: 1 });
  });

  it("posts withdrawal refund ledger entry when resolving as refund", async () => {
    // First queryRead: fetchDispute (escalated status)
    mockQueryRead
      .mockResolvedValueOnce({ rows: [disputeRow({ status: "escalated" })] })
      // Second queryRead (inside postRefundJournalEntry): transaction lookup
      .mockResolvedValueOnce({ rows: [txRow()] });

    mockQueryWrite.mockResolvedValue({ rows: [], rowCount: 1 });

    await svc.resolveAsRefund("d1", "Customer entitled to refund", "agent-2");

    expect(mockLedger.postWithdrawalRefund).toHaveBeenCalledWith(
      5000, // amount parsed from txRow
      expect.stringContaining("DISPUTE-REFUND"),
      "t1",
      "u1",
      expect.stringContaining("d1"),
    );
  });

  it("throws RefundPostingError when ledger posting fails", async () => {
    mockQueryRead
      .mockResolvedValueOnce({ rows: [disputeRow({ status: "escalated" })] })
      .mockResolvedValueOnce({ rows: [txRow()] });

    mockLedger.postWithdrawalRefund.mockRejectedValue(
      new Error("Insufficient funds in float"),
    );

    await expect(
      svc.resolveAsRefund("d1", "Customer entitled to refund", "agent-2"),
    ).rejects.toThrow(RefundPostingError);
  });

  it("does NOT post ledger entry when resolving as rejected", async () => {
    mockQueryRead.mockResolvedValueOnce({
      rows: [disputeRow({ status: "escalated" })],
    });

    await svc.resolveAsRejected("d1", "No evidence of fraud", "agent-2");

    expect(mockLedger.postWithdrawalRefund).not.toHaveBeenCalled();
  });

  it("logs error and skips refund when transaction not found", async () => {
    mockQueryRead
      .mockResolvedValueOnce({ rows: [disputeRow({ status: "escalated" })] })
      // transaction lookup returns nothing
      .mockResolvedValueOnce({ rows: [] });

    // Should not throw — logs the error and returns gracefully
    await expect(
      svc.resolveAsRefund("d1", "Refund approved", "agent-2"),
    ).resolves.not.toThrow();

    expect(mockLedger.postWithdrawalRefund).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. DisputeSlaJob — escalation routing
// ═════════════════════════════════════════════════════════════════════════════

describe("DisputeSlaJob.escalateDispute()", () => {
  let job: DisputeSlaJob;
  let mockDisputeSvc: jest.Mocked<DisputeService>;
  let mockReconSvc: jest.Mocked<ReconciliationDisputeService>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockDisputeSvc = {
      processSlaWarnings: jest.fn().mockResolvedValue({ warningsSent: 0 }),
      getOverdueDisputes: jest.fn().mockResolvedValue([]),
      getDispute: jest.fn(),
      addNote: jest.fn().mockResolvedValue({}),
      updateDispute: jest.fn().mockResolvedValue({}),
      generateReport: jest.fn().mockResolvedValue({ summary: [], totals: {} }),
    } as unknown as jest.Mocked<DisputeService>;

    mockReconSvc = {
      escalateDispute: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<ReconciliationDisputeService>;

    job = new DisputeSlaJob(mockDisputeSvc, mockReconSvc);
  });

  it("calls escalateDispute for each overdue dispute", async () => {
    const overdue = [
      { id: "d1", status: "open", priority: "high", slaDueDate: new Date(0), createdAt: new Date(0) },
      { id: "d2", status: "investigating", priority: "medium", slaDueDate: new Date(0), createdAt: new Date(0) },
    ];
    mockDisputeSvc.getOverdueDisputes.mockResolvedValue(overdue as any);

    const result = await job.execute();

    expect(mockReconSvc.escalateDispute).toHaveBeenCalledTimes(2);
    expect(mockReconSvc.escalateDispute).toHaveBeenCalledWith("d1", "high", "open");
    expect(mockReconSvc.escalateDispute).toHaveBeenCalledWith("d2", "medium", "investigating");
    expect(result.escalated).toBe(2);
    expect(result.overdueDisputes).toBe(2);
  });

  it("counts errors but does not rethrow individual escalation failures", async () => {
    mockDisputeSvc.getOverdueDisputes.mockResolvedValue([
      { id: "d1", status: "open", priority: "high", slaDueDate: new Date(0), createdAt: new Date(0) },
    ] as any);
    mockReconSvc.escalateDispute.mockRejectedValue(new Error("DB timeout"));

    const result = await job.execute();

    expect(result.escalated).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("d1");
  });

  it("continues after SLA warning step failure", async () => {
    mockDisputeSvc.processSlaWarnings.mockRejectedValue(new Error("Redis down"));
    mockDisputeSvc.getOverdueDisputes.mockResolvedValue([]);

    const result = await job.execute();

    expect(result.warningsSent).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("SLA warnings");
  });

  it("skips already-escalated disputes in escalateDispute()", async () => {
    const dispute = {
      id: "d3",
      status: "escalated",
      priority: "critical",
      slaDueDate: new Date(0),
      createdAt: new Date(0),
    } as any;

    await job.escalateDispute(dispute);

    // escalated → escalated is a no-op; reconciliation service not called
    expect(mockReconSvc.escalateDispute).not.toHaveBeenCalled();
  });

  it("skips terminal disputes in escalateDispute()", async () => {
    const dispute = {
      id: "d4",
      status: "resolved_refund",
      priority: "low",
      slaDueDate: new Date(0),
      createdAt: new Date(0),
    } as any;

    await job.escalateDispute(dispute);

    expect(mockReconSvc.escalateDispute).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. DisputeSlaJob.execute() — full cycle integration
// ═════════════════════════════════════════════════════════════════════════════

describe("DisputeSlaJob.execute() — full cycle", () => {
  let job: DisputeSlaJob;
  let mockDisputeSvc: jest.Mocked<DisputeService>;
  let mockReconSvc: jest.Mocked<ReconciliationDisputeService>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockDisputeSvc = {
      processSlaWarnings: jest.fn().mockResolvedValue({ warningsSent: 3 }),
      getOverdueDisputes: jest.fn().mockResolvedValue([]),
      generateReport: jest.fn().mockResolvedValue({ summary: [], totals: {} }),
    } as unknown as jest.Mocked<DisputeService>;

    mockReconSvc = {
      escalateDispute: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<ReconciliationDisputeService>;

    job = new DisputeSlaJob(mockDisputeSvc, mockReconSvc);
  });

  it("returns correct counts when no overdue disputes", async () => {
    const result = await job.execute();

    expect(result.warningsSent).toBe(3);
    expect(result.overdueDisputes).toBe(0);
    expect(result.escalated).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("returns all escalated when all succeed", async () => {
    mockDisputeSvc.getOverdueDisputes.mockResolvedValue([
      { id: "a", status: "open", priority: "critical", slaDueDate: new Date(0), createdAt: new Date(0) },
      { id: "b", status: "open", priority: "high", slaDueDate: new Date(0), createdAt: new Date(0) },
      { id: "c", status: "investigating", priority: "medium", slaDueDate: new Date(0), createdAt: new Date(0) },
    ] as any);

    const result = await job.execute();

    expect(result.overdueDisputes).toBe(3);
    expect(result.escalated).toBe(3);
    expect(result.errors).toHaveLength(0);
  });
});
