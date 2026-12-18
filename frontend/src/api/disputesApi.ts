export type DisputeStatus =
  | "open"
  | "investigating"
  | "resolved"
  | "rejected"
  | "reversed"
  | "upheld"
  | "refunded";

export type DisputePriority = "low" | "medium" | "high" | "critical";

export type ResolutionAction = "refund" | "reject";

export interface StateTransitionEntry {
  id: string;
  fromStatus: DisputeStatus | null;
  toStatus: DisputeStatus;
  actor: string;
  timestamp: string;
  note?: string;
}

export interface ProviderLogEntry {
  id: string;
  provider: string;
  timestamp: string;
  level: "info" | "warn" | "error";
  event: string;
  payload?: Record<string, unknown>;
}

export interface AdminDispute {
  id: string;
  transactionId: string;
  amount: string;
  currency: string;
  provider: string;
  status: DisputeStatus;
  priority: DisputePriority;
  reason: string;
  reportedBy?: string;
  assignedTo?: string;
  slaDeadline: string;
  createdAt: string;
  updatedAt: string;
  resolutionNote?: string;
  stateHistory: StateTransitionEntry[];
  providerLogs: ProviderLogEntry[];
}

export interface DisputeListFilter {
  status?: DisputeStatus | "all";
  priority?: DisputePriority | "all";
  search?: string;
}

export interface ResolutionPayload {
  action: ResolutionAction;
  resolutionNote: string;
}

export class DisputeApiError extends Error {
  public readonly status: number;
  public readonly isAuthError: boolean;
  public readonly isForbiddenError: boolean;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DisputeApiError";
    this.status = status;
    this.isAuthError = status === 401;
    this.isForbiddenError = status === 403;
  }
}

export function getRbacErrorMessage(status: number, fallback?: string): string {
  if (status === 401) {
    return "Your operator session has expired or is unauthenticated (401). Please sign in again to continue.";
  }
  if (status === 403) {
    return "Access denied (403): Your account lacks the required RBAC operator permissions for dispute management.";
  }
  return fallback || `Request failed with status ${status}.`;
}

function buildHeaders(authToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  return headers;
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let serverMessage: string | undefined;
    try {
      const body = (await response.json()) as {
        error?: string;
        message?: string;
      };
      serverMessage = body.message || body.error;
    } catch {
      // Ignore non-JSON error body
    }

    if (response.status === 401 || response.status === 403) {
      throw new DisputeApiError(
        response.status,
        getRbacErrorMessage(response.status, serverMessage),
      );
    }

    throw new DisputeApiError(
      response.status,
      serverMessage || `Request failed with status ${response.status}`,
    );
  }

  return (await response.json()) as T;
}

export async function fetchAdminDisputes(
  filter: DisputeListFilter = {},
  authToken?: string,
  baseUrl: string = "",
): Promise<AdminDispute[]> {
  const params = new URLSearchParams();
  if (filter.status && filter.status !== "all") {
    params.set("status", filter.status);
  }
  if (filter.priority && filter.priority !== "all") {
    params.set("priority", filter.priority);
  }
  if (filter.search && filter.search.trim().length > 0) {
    params.set("search", filter.search.trim());
  }

  const query = params.toString();
  const url = `${baseUrl}/api/admin/disputes${query ? `?${query}` : ""}`;
  const response = await fetch(url, {
    method: "GET",
    headers: buildHeaders(authToken),
  });

  const data = await handleResponse<
    AdminDispute[] | { disputes?: AdminDispute[]; data?: AdminDispute[] }
  >(response);

  if (Array.isArray(data)) {
    return data;
  }
  return data.disputes ?? data.data ?? [];
}

export async function fetchAdminDisputeDetail(
  disputeId: string,
  authToken?: string,
  baseUrl: string = "",
): Promise<AdminDispute> {
  const url = `${baseUrl}/api/admin/disputes/${encodeURIComponent(disputeId)}`;
  const response = await fetch(url, {
    method: "GET",
    headers: buildHeaders(authToken),
  });
  return handleResponse<AdminDispute>(response);
}

export async function submitDisputeResolution(
  disputeId: string,
  payload: ResolutionPayload,
  authToken?: string,
  baseUrl: string = "",
): Promise<AdminDispute> {
  const trimmedNote = payload.resolutionNote.trim();
  if (!trimmedNote) {
    throw new DisputeApiError(400, "A mandatory resolution note is required.");
  }

  const url = `${baseUrl}/api/admin/disputes/${encodeURIComponent(disputeId)}/resolve`;
  const response = await fetch(url, {
    method: "POST",
    headers: buildHeaders(authToken),
    body: JSON.stringify({
      action: payload.action,
      resolutionNote: trimmedNote,
      resolution: trimmedNote,
    }),
  });

  return handleResponse<AdminDispute>(response);
}
