import React from "react";
import {
  UseTransactionStatusTrackerOptions,
  useTransactionStatusTracker,
} from "../hooks/useTransactionStatusTracker";

export interface TransactionStatusTrackerProps
  extends UseTransactionStatusTrackerOptions {
  transactionId: string;
}

export const TransactionStatusTracker: React.FC<
  TransactionStatusTrackerProps
> = ({ transactionId, ...options }) => {
  const { status, steps, transportMode, isTerminal, error } =
    useTransactionStatusTracker(transactionId, options);

  return (
    <section
      aria-label="Transaction Status Tracker"
      data-testid="transaction-status-tracker"
      data-status={status}
      data-transport={transportMode}
    >
      <header>
        <h2>Transaction {transactionId}</h2>
        <span data-testid="tracker-transport-mode">
          {transportMode === "sse"
            ? "Live (SSE)"
            : transportMode === "polling"
              ? "Polling (5s fallback)"
              : "Closed"}
        </span>
      </header>

      <ol data-testid="tracker-steps">
        {steps.map((step) => (
          <li
            key={step.key}
            data-testid={`tracker-step-${step.key}`}
            data-step-state={step.state}
          >
            <strong>{step.label}</strong> — <span>{step.state}</span>
          </li>
        ))}
      </ol>

      {isTerminal && (
        <p data-testid="tracker-terminal-notice">
          Transaction reached terminal status: <strong>{status}</strong>.
        </p>
      )}

      {error && (
        <div role="status" data-testid="tracker-error-notice">
          {error}
        </div>
      )}
    </section>
  );
};
