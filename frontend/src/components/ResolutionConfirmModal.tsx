import React, { useState } from "react";
import { ResolutionAction } from "../api/disputesApi";

interface ResolutionConfirmModalProps {
  isOpen: boolean;
  disputeId: string;
  action: ResolutionAction;
  submitting: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: (resolutionNote: string) => void;
}

export const ResolutionConfirmModal: React.FC<ResolutionConfirmModalProps> = ({
  isOpen,
  disputeId,
  action,
  submitting,
  errorMessage,
  onCancel,
  onConfirm,
}) => {
  const [note, setNote] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  if (!isOpen) {
    return null;
  }

  const actionLabel = action === "refund" ? "Refund" : "Reject";

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = note.trim();
    if (!trimmed) {
      setValidationError("Resolution note is required before submitting.");
      return;
    }
    setValidationError(null);
    onConfirm(trimmed);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="resolution-modal-title"
      data-testid="resolution-confirm-modal"
    >
      <h2 id="resolution-modal-title">
        Confirm {actionLabel} for Dispute {disputeId}
      </h2>
      <p>
        You are about to <strong>{action}</strong> dispute{" "}
        <code>{disputeId}</code>. This action will be recorded in the audit
        trail.
      </p>

      <form onSubmit={handleSubmit}>
        <label htmlFor="resolution-note-input">
          Resolution Note (required)
        </label>
        <textarea
          id="resolution-note-input"
          data-testid="resolution-note-input"
          rows={4}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            if (validationError) setValidationError(null);
          }}
          placeholder="Explain the evidence reviewed and reason for this decision..."
          disabled={submitting}
        />

        {validationError && (
          <div role="alert" data-testid="resolution-validation-error">
            {validationError}
          </div>
        )}

        {errorMessage && (
          <div role="alert" data-testid="resolution-submit-error">
            {errorMessage}
          </div>
        )}

        <div>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            data-testid="resolution-cancel-btn"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            data-testid="resolution-confirm-btn"
          >
            {submitting ? "Submitting..." : `Confirm ${actionLabel}`}
          </button>
        </div>
      </form>
    </div>
  );
};
