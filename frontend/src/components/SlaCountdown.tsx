import React from "react";
import { DisputeStatus } from "../api/disputesApi";

interface SlaCountdownProps {
  slaDeadline: string;
  status: DisputeStatus;
  nowMs?: number;
}

const TERMINAL_STATUSES = new Set<DisputeStatus>([
  "resolved",
  "rejected",
  "reversed",
  "upheld",
  "refunded",
]);

export function formatSlaRemaining(
  slaDeadline: string,
  status: DisputeStatus,
  nowMs: number = Date.now(),
): { label: string; isOverdue: boolean } {
  if (TERMINAL_STATUSES.has(status)) {
    return { label: "SLA Closed", isOverdue: false };
  }

  const deadlineMs = new Date(slaDeadline).getTime();
  if (Number.isNaN(deadlineMs)) {
    return { label: "SLA Unknown", isOverdue: false };
  }

  const diffMs = deadlineMs - nowMs;
  const absMinutes = Math.floor(Math.abs(diffMs) / 60_000);
  const hours = Math.floor(absMinutes / 60);
  const minutes = absMinutes % 60;

  const durationText =
    hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;

  if (diffMs < 0) {
    return { label: `Overdue by ${durationText}`, isOverdue: true };
  }

  return { label: `${durationText} remaining`, isOverdue: false };
}

export const SlaCountdown: React.FC<SlaCountdownProps> = ({
  slaDeadline,
  status,
  nowMs,
}) => {
  const { label, isOverdue } = formatSlaRemaining(slaDeadline, status, nowMs);

  return (
    <span
      data-testid="dispute-sla-remaining"
      data-overdue={isOverdue ? "true" : "false"}
      style={{
        fontSize: "12px",
        fontWeight: 600,
        color: isOverdue ? "#b91c1c" : "#374151",
      }}
    >
      {label}
    </span>
  );
};
