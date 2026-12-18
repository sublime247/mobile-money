import React from "react";
import { ProviderLogEntry, StateTransitionEntry } from "../api/disputesApi";

interface AuditTrailTimelineProps {
  stateHistory: StateTransitionEntry[];
  providerLogs?: ProviderLogEntry[];
}

export const AuditTrailTimeline: React.FC<AuditTrailTimelineProps> = ({
  stateHistory,
  providerLogs = [],
}) => {
  return (
    <div data-testid="audit-trail-timeline">
      <section aria-label="State Transition History">
        <h3>State Transition History</h3>
        {stateHistory.length === 0 ? (
          <p>No state transitions recorded yet.</p>
        ) : (
          <ol data-testid="state-transition-list">
            {stateHistory.map((entry) => (
              <li key={entry.id} data-testid="state-transition-item">
                <div>
                  <strong>
                    {entry.fromStatus ? `${entry.fromStatus} -> ` : ""}
                    {entry.toStatus}
                  </strong>{" "}
                  <span>by {entry.actor}</span>{" "}
                  <time dateTime={entry.timestamp}>{entry.timestamp}</time>
                </div>
                {entry.note && <p>{entry.note}</p>}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-label="Provider Logs">
        <h3>Provider Logs</h3>
        {providerLogs.length === 0 ? (
          <p>No provider logs available.</p>
        ) : (
          <ul data-testid="provider-logs-list">
            {providerLogs.map((log) => (
              <li key={log.id} data-testid="provider-log-item">
                <code>[{log.level.toUpperCase()}]</code>{" "}
                <strong>{log.provider}</strong>: {log.event}{" "}
                <time dateTime={log.timestamp}>{log.timestamp}</time>
                {log.payload && (
                  <pre>{JSON.stringify(log.payload, null, 2)}</pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};
