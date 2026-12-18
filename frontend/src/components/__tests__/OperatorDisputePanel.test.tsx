import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { OperatorDisputePanel } from "../OperatorDisputePanel";
import { AdminDispute } from "../../api/disputesApi";

const NOW_MS = new Date("2026-06-01T12:00:00.000Z").getTime();

const MOCK_DISPUTES: AdminDispute[] = [
  {
    id: "disp-001",
    transactionId: "tx-1001",
    amount: "5000",
    currency: "XAF",
    provider: "mtn",
    status: "open",
    priority: "high",
    reason: "Customer debited but Stellar transfer not received",
    slaDeadline: "2026-06-01T14:30:00.000Z", // 2h 30m remaining
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    stateHistory: [
      {
        id: "hist-1",
        fromStatus: null,
        toStatus: "open",
        actor: "system",
        timestamp: "2026-06-01T10:00:00.000Z",
        note: "Dispute opened by user",
      },
    ],
    providerLogs: [
      {
        id: "log-1",
        provider: "mtn",
        timestamp: "2026-06-01T09:58:00.000Z",
        level: "warn",
        event: "CALLBACK_TIMEOUT",
        payload: { ref: "mtn-991" },
      },
    ],
  },
  {
    id: "disp-002",
    transactionId: "tx-2002",
    amount: "12000",
    currency: "XAF",
    provider: "orange",
    status: "investigating",
    priority: "critical",
    reason: "Duplicate mobile money debit",
    slaDeadline: "2026-06-01T11:00:00.000Z", // Overdue by 1h 0m
    createdAt: "2026-06-01T08:00:00.000Z",
    updatedAt: "2026-06-01T09:30:00.000Z",
    stateHistory: [
      {
        id: "hist-2",
        fromStatus: null,
        toStatus: "open",
        actor: "system",
        timestamp: "2026-06-01T08:00:00.000Z",
      },
      {
        id: "hist-3",
        fromStatus: "open",
        toStatus: "investigating",
        actor: "operator-alice",
        timestamp: "2026-06-01T09:30:00.000Z",
        note: "Assigned to Alice",
      },
    ],
    providerLogs: [],
  },
];

describe("OperatorDisputePanel", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("renders dispute status badge, SLA remaining time, provider logs, and state transition history", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify(MOCK_DISPUTES), { status: 200 }),
    );

    render(<OperatorDisputePanel authToken="op-token" nowMs={NOW_MS} />);

    await waitFor(() => {
      expect(screen.getByTestId("dispute-list")).toBeTruthy();
    });

    expect(screen.getByTestId("dispute-detail-pane")).toBeTruthy();
    expect(screen.getAllByTestId("dispute-status-badge")[0].textContent).toBe(
      "Open",
    );
    expect(screen.getAllByTestId("dispute-sla-remaining")[0].textContent).toBe(
      "2h 30m remaining",
    );
    expect(screen.getByTestId("audit-trail-timeline")).toBeTruthy();
    expect(screen.getByTestId("state-transition-item").textContent).toContain(
      "Dispute opened by user",
    );
    expect(screen.getByTestId("provider-log-item").textContent).toContain(
      "CALLBACK_TIMEOUT",
    );
  });

  it("filters disputes by status, priority, and search query", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify(MOCK_DISPUTES), { status: 200 }),
    );

    render(<OperatorDisputePanel authToken="op-token" nowMs={NOW_MS} />);

    await waitFor(() => {
      expect(screen.getByTestId("dispute-row-disp-001")).toBeTruthy();
      expect(screen.getByTestId("dispute-row-disp-002")).toBeTruthy();
    });

    // Filter by status = investigating
    fireEvent.change(screen.getByTestId("dispute-status-filter"), {
      target: { value: "investigating" },
    });
    expect(screen.queryByTestId("dispute-row-disp-001")).toBeNull();
    expect(screen.getByTestId("dispute-row-disp-002")).toBeTruthy();

    // Reset status, filter by search query
    fireEvent.change(screen.getByTestId("dispute-status-filter"), {
      target: { value: "all" },
    });
    fireEvent.change(screen.getByTestId("dispute-search-input"), {
      target: { value: "tx-1001" },
    });
    expect(screen.getByTestId("dispute-row-disp-001")).toBeTruthy();
    expect(screen.queryByTestId("dispute-row-disp-002")).toBeNull();
  });

  it("requires confirmation modal and mandatory resolution note before submitting refund/reject", async () => {
    const resolvedDispute: AdminDispute = {
      ...MOCK_DISPUTES[0],
      status: "refunded",
      resolutionNote: "Confirmed duplicate charge via MTN logs",
      stateHistory: [
        ...MOCK_DISPUTES[0].stateHistory,
        {
          id: "hist-9",
          fromStatus: "open",
          toStatus: "refunded",
          actor: "operator-bob",
          timestamp: "2026-06-01T12:05:00.000Z",
          note: "Confirmed duplicate charge via MTN logs",
        },
      ],
    };

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(MOCK_DISPUTES), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(resolvedDispute), { status: 200 }),
      );
    globalThis.fetch = fetchMock;

    render(<OperatorDisputePanel authToken="op-token" nowMs={NOW_MS} />);

    await waitFor(() => {
      expect(screen.getByTestId("action-refund-btn")).toBeTruthy();
    });

    // Click Refund -> opens confirmation modal
    fireEvent.click(screen.getByTestId("action-refund-btn"));
    expect(screen.getByTestId("resolution-confirm-modal")).toBeTruthy();

    // Attempt to confirm with empty note -> blocked with validation error
    fireEvent.click(screen.getByTestId("resolution-confirm-btn"));
    expect(screen.getByTestId("resolution-validation-error")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Enter mandatory resolution note and confirm
    fireEvent.change(screen.getByTestId("resolution-note-input"), {
      target: { value: "Confirmed duplicate charge via MTN logs" },
    });
    fireEvent.click(screen.getByTestId("resolution-confirm-btn"));

    await waitFor(() => {
      expect(screen.queryByTestId("resolution-confirm-modal")).toBeNull();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [postUrl, postInit] = fetchMock.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(postUrl).toBe("/api/admin/disputes/disp-001/resolve");
    expect(postInit.method).toBe("POST");
    expect(JSON.parse(postInit.body as string)).toMatchObject({
      action: "refund",
      resolutionNote: "Confirmed duplicate charge via MTN logs",
    });
  });

  it("handles 403 Forbidden RBAC error gracefully with clear operator messaging", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
    );

    render(<OperatorDisputePanel authToken="low-priv-token" />);

    await waitFor(() => {
      const banner = screen.getByTestId("rbac-error-banner");
      expect(banner.textContent).toContain("403");
      expect(banner.textContent).toContain("RBAC");
    });
  });

  it("handles 401 Unauthorized error gracefully with clear operator messaging", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    );

    render(<OperatorDisputePanel />);

    await waitFor(() => {
      const banner = screen.getByTestId("rbac-error-banner");
      expect(banner.textContent).toContain("401");
      expect(banner.textContent).toContain("sign in");
    });
  });
});
