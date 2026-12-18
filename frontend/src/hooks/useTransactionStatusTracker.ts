import { useEffect, useRef, useState } from "react";

export type TransactionTrackerStage =
  | "initiated"
  | "mobile_money_confirmed"
  | "stellar_settled"
  | "completed"
  | "failed"
  | "cancelled"
  | "refunded";

export interface TrackerStep {
  key: "initiated" | "mobile_money_confirmed" | "stellar_settled" | "completed";
  label: string;
  state: "completed" | "active" | "pending" | "failed";
}

export interface TransactionStatusEvent {
  transactionId: string;
  status: string;
  updatedAt?: string;
  error?: string;
}

export type TransportMode = "sse" | "polling" | "closed";

export interface UseTransactionStatusTrackerOptions {
  apiBaseUrl?: string;
  authToken?: string;
  pollIntervalMs?: number;
  maxConsecutiveSseErrors?: number;
}

export interface UseTransactionStatusTrackerResult {
  status: TransactionTrackerStage;
  steps: TrackerStep[];
  transportMode: TransportMode;
  consecutiveSseErrors: number;
  isTerminal: boolean;
  lastUpdatedAt: string | null;
  error: string | null;
}

export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_MAX_SSE_ERRORS = 3;

export const TERMINAL_STATUSES: ReadonlySet<TransactionTrackerStage> = new Set([
  "completed",
  "failed",
  "cancelled",
  "refunded",
]);

const PROGRESS_STAGES: Array<{
  key: TrackerStep["key"];
  label: string;
}> = [
  { key: "initiated", label: "Initiated" },
  { key: "mobile_money_confirmed", label: "Mobile Money Confirmed" },
  { key: "stellar_settled", label: "Stellar Settled" },
  { key: "completed", label: "Completed" },
];

export function normalizeTransactionStatus(
  rawStatus: string | undefined,
): TransactionTrackerStage {
  const normalized = (rawStatus || "initiated").trim().toLowerCase();
  switch (normalized) {
    case "pending":
    case "initiated":
    case "created":
      return "initiated";
    case "mobile_money_confirmed":
    case "momo_confirmed":
    case "provider_confirmed":
    case "processing":
      return "mobile_money_confirmed";
    case "stellar_settled":
    case "settled":
    case "anchored":
      return "stellar_settled";
    case "completed":
    case "success":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "refunded":
    case "reversed":
      return "refunded";
    default:
      return "initiated";
  }
}

export function buildTrackerSteps(
  status: TransactionTrackerStage,
): TrackerStep[] {
  const isFailure =
    status === "failed" || status === "cancelled" || status === "refunded";
  const currentIndex = PROGRESS_STAGES.findIndex((s) => s.key === status);

  return PROGRESS_STAGES.map((stage, index) => {
    if (status === "completed") {
      return { ...stage, state: "completed" };
    }
    if (isFailure) {
      return {
        ...stage,
        state: index === 0 ? "failed" : "pending",
      };
    }
    if (index < currentIndex) {
      return { ...stage, state: "completed" };
    }
    if (index === currentIndex) {
      return { ...stage, state: "active" };
    }
    return { ...stage, state: "pending" };
  });
}

export function useTransactionStatusTracker(
  transactionId: string | null | undefined,
  options: UseTransactionStatusTrackerOptions = {},
): UseTransactionStatusTrackerResult {
  const {
    apiBaseUrl = "",
    authToken,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxConsecutiveSseErrors = DEFAULT_MAX_SSE_ERRORS,
  } = options;

  const [status, setStatus] = useState<TransactionTrackerStage>("initiated");
  const [transportMode, setTransportMode] = useState<TransportMode>("sse");
  const [consecutiveSseErrors, setConsecutiveSseErrors] = useState(0);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const errorCountRef = useRef(0);
  const terminalRef = useRef(false);

  useEffect(() => {
    if (!transactionId) {
      return;
    }

    let cancelled = false;
    terminalRef.current = false;
    errorCountRef.current = 0;
    setStatus("initiated");
    setConsecutiveSseErrors(0);
    setError(null);

    const closeEventSource = () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };

    const stopPolling = () => {
      if (pollTimerRef.current !== null) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };

    const applyStatusUpdate = (rawStatus: string, updatedAt?: string) => {
      if (cancelled) return;
      const nextStatus = normalizeTransactionStatus(rawStatus);
      setStatus(nextStatus);
      setLastUpdatedAt(updatedAt ?? new Date().toISOString());
      setError(null);

      if (TERMINAL_STATUSES.has(nextStatus)) {
        terminalRef.current = true;
        closeEventSource();
        stopPolling();
        setTransportMode("closed");
      }
    };

    const pollOnce = async () => {
      if (cancelled || terminalRef.current) return;
      try {
        const headers: Record<string, string> = {};
        if (authToken) {
          headers.Authorization = `Bearer ${authToken}`;
        }
        const res = await fetch(
          `${apiBaseUrl}/api/transactions/${encodeURIComponent(transactionId)}`,
          { method: "GET", headers },
        );
        if (!res.ok) {
          throw new Error(`Status poll failed with HTTP ${res.status}`);
        }
        const body = (await res.json()) as {
          status?: string;
          updatedAt?: string;
        };
        if (body.status) {
          applyStatusUpdate(body.status, body.updatedAt);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to poll transaction status",
          );
        }
      }
    };

    const startPollingFallback = () => {
      closeEventSource();
      if (cancelled || terminalRef.current) return;
      setTransportMode("polling");
      void pollOnce();
      stopPolling();
      pollTimerRef.current = setInterval(() => {
        void pollOnce();
      }, pollIntervalMs);
    };

    if (typeof EventSource === "undefined") {
      startPollingFallback();
      return () => {
        cancelled = true;
        closeEventSource();
        stopPolling();
      };
    }

    const eventsUrl = `${apiBaseUrl}/api/transactions/${encodeURIComponent(transactionId)}/events`;
    setTransportMode("sse");
    const es = new EventSource(eventsUrl);
    eventSourceRef.current = es;

    const handleMessage = (event: MessageEvent) => {
      if (cancelled || terminalRef.current) return;
      errorCountRef.current = 0;
      setConsecutiveSseErrors(0);

      try {
        const parsed = JSON.parse(String(event.data)) as TransactionStatusEvent;
        if (parsed.status) {
          applyStatusUpdate(parsed.status, parsed.updatedAt);
        }
      } catch {
        // Fallback if plain status string was sent
        if (typeof event.data === "string" && event.data.trim().length > 0) {
          applyStatusUpdate(event.data.trim());
        }
      }
    };

    es.onmessage = handleMessage;
    es.addEventListener("status", handleMessage as EventListener);

    es.onerror = () => {
      if (cancelled || terminalRef.current) return;
      errorCountRef.current += 1;
      setConsecutiveSseErrors(errorCountRef.current);

      if (errorCountRef.current >= maxConsecutiveSseErrors) {
        setError(
          `Real-time stream disconnected after ${maxConsecutiveSseErrors} consecutive errors. Switched to ${Math.round(pollIntervalMs / 1000)}s polling fallback.`,
        );
        startPollingFallback();
      }
    };

    return () => {
      cancelled = true;
      closeEventSource();
      stopPolling();
    };
  }, [
    transactionId,
    apiBaseUrl,
    authToken,
    pollIntervalMs,
    maxConsecutiveSseErrors,
  ]);

  return {
    status,
    steps: buildTrackerSteps(status),
    transportMode,
    consecutiveSseErrors,
    isTerminal: TERMINAL_STATUSES.has(status),
    lastUpdatedAt,
    error,
  };
}
