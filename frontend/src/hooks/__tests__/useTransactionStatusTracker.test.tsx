import React from "react";
import { render, screen, act, waitFor } from "@testing-library/react";
import { TransactionStatusTracker } from "../../components/TransactionStatusTracker";
import { DEFAULT_POLL_INTERVAL_MS } from "../useTransactionStatusTracker";

class MockEventSource {
  static instances: MockEventSource[] = [];

  public url: string;
  public readyState = 1;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;
  public closed = false;
  private listeners = new Map<string, Array<(ev: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (ev: Event) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: (ev: Event) => void): void {
    const existing = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      existing.filter((l) => l !== listener),
    );
  }

  emitMessage(data: unknown): void {
    const event = { data: JSON.stringify(data) } as MessageEvent;
    if (this.onmessage) {
      this.onmessage(event);
    }
  }

  emitError(): void {
    if (this.onerror) {
      this.onerror(new Event("error"));
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

describe("useTransactionStatusTracker & TransactionStatusTracker", () => {
  let originalEventSource: unknown;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
    MockEventSource.instances = [];
    originalEventSource = (globalThis as unknown as { EventSource?: unknown })
      .EventSource;
    originalFetch = globalThis.fetch;
    (globalThis as unknown as { EventSource: typeof MockEventSource }).EventSource =
      MockEventSource;
  });

  afterEach(() => {
    jest.useRealTimers();
    (globalThis as unknown as { EventSource?: unknown }).EventSource =
      originalEventSource;
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("subscribes to GET /api/transactions/:id/events, updates step-by-step progress, and closes EventSource on terminal status", () => {
    render(<TransactionStatusTracker transactionId="tx-555" />);

    expect(MockEventSource.instances).toHaveLength(1);
    const es = MockEventSource.instances[0];
    expect(es.url).toBe("/api/transactions/tx-555/events");
    expect(
      screen.getByTestId("tracker-step-initiated").getAttribute("data-step-state"),
    ).toBe("active");

    act(() => {
      es.emitMessage({
        transactionId: "tx-555",
        status: "mobile_money_confirmed",
      });
    });
    expect(
      screen.getByTestId("tracker-step-initiated").getAttribute("data-step-state"),
    ).toBe("completed");
    expect(
      screen
        .getByTestId("tracker-step-mobile_money_confirmed")
        .getAttribute("data-step-state"),
    ).toBe("active");
    expect(es.closed).toBe(false);

    act(() => {
      es.emitMessage({ transactionId: "tx-555", status: "stellar_settled" });
    });
    expect(
      screen
        .getByTestId("tracker-step-stellar_settled")
        .getAttribute("data-step-state"),
    ).toBe("active");
    expect(es.closed).toBe(false);

    act(() => {
      es.emitMessage({ transactionId: "tx-555", status: "completed" });
    });
    expect(
      screen.getByTestId("tracker-step-completed").getAttribute("data-step-state"),
    ).toBe("completed");
    expect(es.closed).toBe(true);
    expect(screen.getByTestId("tracker-terminal-notice")).toBeTruthy();
  });

  it("falls back to 5-second interval polling after 3 consecutive EventSource errors and stops on terminal status", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: "tx-777", status: "stellar_settled" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "tx-777", status: "completed" }), {
          status: 200,
        }),
      );
    globalThis.fetch = fetchMock;

    render(<TransactionStatusTracker transactionId="tx-777" />);

    const es = MockEventSource.instances[0];

    // First 2 errors keep SSE active
    act(() => {
      es.emitError();
      es.emitError();
    });
    expect(es.closed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // 3rd consecutive error closes SSE and switches to 5s polling fallback
    await act(async () => {
      es.emitError();
    });

    expect(es.closed).toBe(true);
    expect(
      screen
        .getByTestId("transaction-status-tracker")
        .getAttribute("data-transport"),
    ).toBe("polling");

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/transactions/tx-777",
      expect.objectContaining({ method: "GET" }),
    );

    // Advance 5 seconds -> second poll returns completed -> stops polling
    await act(async () => {
      jest.advanceTimersByTime(DEFAULT_POLL_INTERVAL_MS);
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(
        screen
          .getByTestId("transaction-status-tracker")
          .getAttribute("data-status"),
      ).toBe("completed");
    });

    // Advancing another 10 seconds should NOT trigger further polls
    await act(async () => {
      jest.advanceTimersByTime(DEFAULT_POLL_INTERVAL_MS * 2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
