import React, { useState } from "react";

/**
 * Active filter state for the admin transactions table.
 */
export interface AdminTransactionFilters {
  /** Inclusive ISO start date (YYYY-MM-DD). */
  startDate?: string;
  /** Inclusive ISO end date (YYYY-MM-DD). */
  endDate?: string;
  /** Transaction status filter (e.g., "completed", "failed", "pending"). */
  status?: string;
  /** Mobile money provider filter (e.g., "mtn", "orange", "airtel"). */
  provider?: string;
}

/**
 * Row model rendered in the admin transactions table.
 */
export interface AdminTransactionRow {
  id: string;
  referenceNumber: string;
  type: string;
  amount: string;
  currency?: string;
  provider: string;
  status: string;
  createdAt: string;
}

/**
 * Props for {@link AdminTransactionsTable}.
 */
export interface AdminTransactionsTableProps {
  /** Transactions currently displayed in the table. */
  transactions: AdminTransactionRow[];
  /** Active filter state preserved on CSV export requests. */
  filters: AdminTransactionFilters;
  /** Base endpoint URL for transaction CSV export. Defaults to "/api/transactions/export". */
  exportEndpoint?: string;
  /** Optional authorization headers (e.g., Bearer token or X-API-Key). */
  authHeaders?: Record<string, string>;
  /** Optional callback fired after a CSV export completes. */
  onExportComplete?: (filename: string, byteCount: number) => void;
  /** Optional callback fired if the export request fails. */
  onExportError?: (error: Error) => void;
}

/**
 * Builds the CSV export URL preserving active date range, status, and provider filters.
 */
export function buildCsvExportUrl(
  baseEndpoint: string,
  filters: AdminTransactionFilters,
): string {
  const params = new URLSearchParams();
  params.set("format", "csv");

  if (filters.startDate?.trim()) {
    params.set("startDate", filters.startDate.trim());
  }
  if (filters.endDate?.trim()) {
    params.set("endDate", filters.endDate.trim());
  }
  if (filters.status?.trim()) {
    params.set("status", filters.status.trim());
  }
  if (filters.provider?.trim()) {
    params.set("provider", filters.provider.trim());
  }

  const separator = baseEndpoint.includes("?") ? "&" : "?";
  return `${baseEndpoint}${separator}${params.toString()}`;
}

/**
 * Streams a potentially large CSV response chunk-by-chunk using ReadableStream
 * so the browser main thread remains responsive, then triggers a file download.
 */
export async function streamCsvDownload(
  url: string,
  headers: Record<string, string> = {},
  fallbackFilename = "transactions.csv",
): Promise<{ filename: string; byteCount: number }> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/csv",
      ...headers,
    },
  });

  if (!response.ok) {
    throw new Error(`CSV export failed with status ${response.status}`);
  }

  const disposition = response.headers.get("content-disposition") || "";
  const filenameMatch = disposition.match(/filename="?([^";]+)"?/i);
  const filename = filenameMatch?.[1] || fallbackFilename;

  const chunks: Uint8Array[] = [];
  let byteCount = 0;

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        byteCount += value.byteLength;
      }
      // Yield to the event loop between chunks to keep the tab responsive.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } else {
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    chunks.push(bytes);
    byteCount = bytes.byteLength;
  }

  const blob = new Blob(chunks, { type: "text/csv;charset=utf-8;" });
  const objectUrl = URL.createObjectURL(blob);

  try {
    const link = document.createElement("a");
    link.href = objectUrl;
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  return { filename, byteCount };
}

/**
 * Admin transaction table with a filter-preserving, streaming RFC-4180 CSV export button.
 */
export const AdminTransactionsTable: React.FC<AdminTransactionsTableProps> = ({
  transactions,
  filters,
  exportEndpoint = "/api/transactions/export",
  authHeaders,
  onExportComplete,
  onExportError,
}) => {
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const handleExportCsv = async () => {
    if (isExporting) return;
    setIsExporting(true);
    setExportError(null);

    try {
      const url = buildCsvExportUrl(exportEndpoint, filters);
      const result = await streamCsvDownload(url, authHeaders);
      onExportComplete?.(result.filename, result.byteCount);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      setExportError(error.message);
      onExportError?.(error);
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Admin Transactions
          </h2>
          <p className="text-xs text-slate-500">
            Showing {transactions.length} transactions
          </p>
        </div>

        <button
          type="button"
          data-testid="export-csv-button"
          disabled={isExporting}
          onClick={handleExportCsv}
          className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isExporting ? "Exporting CSV..." : "Export CSV"}
        </button>
      </div>

      {exportError && (
        <div
          role="alert"
          className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700"
        >
          {exportError}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
          <thead className="bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Reference</th>
              <th className="px-4 py-2.5">Type</th>
              <th className="px-4 py-2.5">Amount</th>
              <th className="px-4 py-2.5">Provider</th>
              <th className="px-4 py-2.5">Status</th>
              <th className="px-4 py-2.5">Created At</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-slate-700">
            {transactions.map((tx) => (
              <tr key={tx.id}>
                <td className="px-4 py-2.5 font-mono text-xs">
                  {tx.referenceNumber}
                </td>
                <td className="px-4 py-2.5 capitalize">{tx.type}</td>
                <td className="px-4 py-2.5 font-medium">
                  {tx.amount} {tx.currency ?? ""}
                </td>
                <td className="px-4 py-2.5 uppercase">{tx.provider}</td>
                <td className="px-4 py-2.5 capitalize">{tx.status}</td>
                <td className="px-4 py-2.5 text-xs text-slate-500">
                  {tx.createdAt}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
};

export default AdminTransactionsTable;
