import React from "react";
import { DisputeStatus } from "../api/disputesApi";

interface DisputeStatusBadgeProps {
  status: DisputeStatus;
}

const STATUS_LABELS: Record<DisputeStatus, string> = {
  open: "Open",
  investigating: "Investigating",
  resolved: "Resolved",
  rejected: "Rejected",
  reversed: "Reversed",
  upheld: "Upheld",
  refunded: "Refunded",
};

const STATUS_STYLES: Record<DisputeStatus, React.CSSProperties> = {
  open: { backgroundColor: "#fef3c7", color: "#92400e" },
  investigating: { backgroundColor: "#dbeafe", color: "#1e40af" },
  resolved: { backgroundColor: "#dcfce7", color: "#166534" },
  refunded: { backgroundColor: "#dcfce7", color: "#166534" },
  reversed: { backgroundColor: "#ede9fe", color: "#5b21b6" },
  upheld: { backgroundColor: "#e0f2fe", color: "#075985" },
  rejected: { backgroundColor: "#fee2e2", color: "#991b1b" },
};

export const DisputeStatusBadge: React.FC<DisputeStatusBadgeProps> = ({
  status,
}) => {
  const style: React.CSSProperties = {
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: "9999px",
    fontSize: "12px",
    fontWeight: 600,
    ...(STATUS_STYLES[status] || STATUS_STYLES.open),
  };

  return (
    <span
      data-testid="dispute-status-badge"
      data-status={status}
      style={style}
    >
      {STATUS_LABELS[status] ?? status}
    </span>
  );
};
