import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AdminDispute,
  DisputeApiError,
  DisputePriority,
  DisputeStatus,
  ResolutionAction,
  fetchAdminDisputes,
  submitDisputeResolution,
} from "../api/disputesApi";
import { DisputeStatusBadge } from "./DisputeStatusBadge";
import { SlaCountdown } from "./SlaCountdown";
import { AuditTrailTimeline } from "./AuditTrailTimeline";
import { ResolutionConfirmModal } from "./ResolutionConfirmModal";

export interface OperatorDisputePanelProps {
  authToken?: string;
  apiBaseUrl?: string;
  nowMs?: number;
}

const RESOLVED_STATUSES = new Set<DisputeStatus>([
  "resolved",
  "rejected",
  "reversed",
  "upheld",
  "refunded",
]);

export const OperatorDisputePanel: React.FC<OperatorDisputePanelProps> = ({
  authToken,
  apiBaseUrl = "",
  nowMs,
}) => {
  const [disputes, setDisputes] = useState<AdminDispute[]>([]);
  const [selectedDisputeId, setSelectedDisputeId] = useState<string | null>(
    null,
  );
  const [statusFilter, setStatusFilter] = useState<DisputeStatus | "all">(
    "all",
  );
  const [priorityFilter, setPriorityFilter] = useState<
    DisputePriority | "all"
  >("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [rbacError, setRbacError] = useState<string | null>(null);
  const [generalError, setGeneralError] = useState<string | null>(null);

  const [pendingAction, setPendingAction] = useState<ResolutionAction | null>(
    null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const loadDisputes = useCallback(async () => {
    setLoading(true);
    setRbacError(null);
    setGeneralError(null);
    try {
      const items = await fetchAdminDisputes({}, authToken, apiBaseUrl);
      setDisputes(items);
      if (items.length > 0) {
        setSelectedDisputeId((prev) => prev ?? items[0].id);
      }
    } catch (err) {
      if (err instanceof DisputeApiError && (err.isAuthError || err.isForbiddenError)) {
        setRbacError(err.message);
      } else {
        setGeneralError(
          err instanceof Error ? err.message : "Failed to load disputes.",
        );
      }
    } finally {
      setLoading(false);
    }
  }, [authToken, apiBaseUrl]);

  useEffect(() => {
    void loadDisputes();
  }, [loadDisputes]);

  const filteredDisputes = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return disputes.filter((d) => {
      if (statusFilter !== "all" && d.status !== statusFilter) return false;
      if (priorityFilter !== "all" && d.priority !== priorityFilter) return false;
      if (query) {
        const matches =
          d.id.toLowerCase().includes(query) ||
          d.transactionId.toLowerCase().includes(query) ||
          d.reason.toLowerCase().includes(query) ||
          d.provider.toLowerCase().includes(query);
        if (!matches) return false;
      }
      return true;
    });
  }, [disputes, statusFilter, priorityFilter, searchQuery]);

  const selectedDispute = useMemo(
    () =>
      filteredDisputes.find((d) => d.id === selectedDisputeId) ??
      filteredDisputes[0] ??
      null,
    [filteredDisputes, selectedDisputeId],
  );

  const handleConfirmResolution = async (resolutionNote: string) => {
    if (!selectedDispute || !pendingAction) return;

    setSubmitting(true);
    setSubmitError(null);
    try {
      const updated = await submitDisputeResolution(
        selectedDispute.id,
        { action: pendingAction, resolutionNote },
        authToken,
        apiBaseUrl,
      );
      setDisputes((prev) =>
        prev.map((d) => (d.id === updated.id ? updated : d)),
      );
      setPendingAction(null);
    } catch (err) {
      if (err instanceof DisputeApiError && (err.isAuthError || err.isForbiddenError)) {
        setRbacError(err.message);
        setPendingAction(null);
      } else {
        setSubmitError(
          err instanceof Error ? err.message : "Failed to submit resolution.",
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-testid="operator-dispute-panel">
      <header>
        <h1>Operator Dispute Resolution</h1>
      </header>

      {rbacError && (
        <div role="alert" data-testid="rbac-error-banner">
          <strong>Permission / Authentication Error:</strong> {rbacError}
        </div>
      )}

      {generalError && (
        <div role="alert" data-testid="dispute-error-banner">
          {generalError}
        </div>
      )}

      <div data-testid="dispute-filters">
        <label htmlFor="dispute-status-filter">Status</label>
        <select
          id="dispute-status-filter"
          data-testid="dispute-status-filter"
          value={statusFilter}
          onChange={(e) =>
            setStatusFilter(e.target.value as DisputeStatus | "all")
          }
        >
          <option value="all">All Statuses</option>
          <option value="open">Open</option>
          <option value="investigating">Investigating</option>
          <option value="resolved">Resolved</option>
          <option value="refunded">Refunded</option>
          <option value="reversed">Reversed</option>
          <option value="upheld">Upheld</option>
          <option value="rejected">Rejected</option>
        </select>

        <label htmlFor="dispute-priority-filter">Priority</label>
        <select
          id="dispute-priority-filter"
          data-testid="dispute-priority-filter"
          value={priorityFilter}
          onChange={(e) =>
            setPriorityFilter(e.target.value as DisputePriority | "all")
          }
        >
          <option value="all">All Priorities</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
          <option value="critical">Critical</option>
        </select>

        <input
          type="search"
          aria-label="Search disputes"
          data-testid="dispute-search-input"
          placeholder="Search by dispute ID, transaction ID, or reason..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
      </div>

      {loading ? (
        <p data-testid="disputes-loading">Loading disputes...</p>
      ) : filteredDisputes.length === 0 ? (
        <p data-testid="disputes-empty">No matching disputes found.</p>
      ) : (
        <div style={{ display: "flex", gap: "24px" }}>
          <ul data-testid="dispute-list">
            {filteredDisputes.map((dispute) => (
              <li
                key={dispute.id}
                data-testid={`dispute-row-${dispute.id}`}
                onClick={() => setSelectedDisputeId(dispute.id)}
              >
                <div>
                  <strong>{dispute.id}</strong> — Tx {dispute.transactionId}
                </div>
                <div>
                  {dispute.amount} {dispute.currency} ({dispute.provider})
                </div>
                <DisputeStatusBadge status={dispute.status} />{" "}
                <SlaCountdown
                  slaDeadline={dispute.slaDeadline}
                  status={dispute.status}
                  nowMs={nowMs}
                />
              </li>
            ))}
          </ul>

          {selectedDispute && (
            <section data-testid="dispute-detail-pane">
              <h2>Dispute {selectedDispute.id}</h2>
              <div>
                <DisputeStatusBadge status={selectedDispute.status} />{" "}
                <SlaCountdown
                  slaDeadline={selectedDispute.slaDeadline}
                  status={selectedDispute.status}
                  nowMs={nowMs}
                />
              </div>
              <p>
                <strong>Transaction:</strong> {selectedDispute.transactionId} |{" "}
                <strong>Amount:</strong> {selectedDispute.amount}{" "}
                {selectedDispute.currency} | <strong>Provider:</strong>{" "}
                {selectedDispute.provider}
              </p>
              <p>
                <strong>Reason:</strong> {selectedDispute.reason}
              </p>

              {!RESOLVED_STATUSES.has(selectedDispute.status) && (
                <div data-testid="dispute-resolution-actions">
                  <button
                    type="button"
                    data-testid="action-refund-btn"
                    onClick={() => {
                      setSubmitError(null);
                      setPendingAction("refund");
                    }}
                  >
                    Refund Transaction
                  </button>
                  <button
                    type="button"
                    data-testid="action-reject-btn"
                    onClick={() => {
                      setSubmitError(null);
                      setPendingAction("reject");
                    }}
                  >
                    Reject Dispute
                  </button>
                </div>
              )}

              <AuditTrailTimeline
                stateHistory={selectedDispute.stateHistory}
                providerLogs={selectedDispute.providerLogs}
              />
            </section>
          )}
        </div>
      )}

      {selectedDispute && pendingAction && (
        <ResolutionConfirmModal
          isOpen={true}
          disputeId={selectedDispute.id}
          action={pendingAction}
          submitting={submitting}
          errorMessage={submitError}
          onCancel={() => {
            setPendingAction(null);
            setSubmitError(null);
          }}
          onConfirm={handleConfirmResolution}
        />
      )}
    </div>
  );
};
