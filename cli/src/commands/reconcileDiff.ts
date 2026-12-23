/**
 * `momo-cli reconcile:diff` (#2694): list open accounting reconciliation
 * discrepancies and approve or dismiss them with an audit reason note.
 *
 * Deliberately avoids chalk/cli-table3 (pure-ESM packages that break under
 * this repo's CJS jest config, same as dlqReplay.ts) so this command stays
 * unit-testable; plain fixed-width text table instead.
 */
import { Command } from "commander";
import {
  checkAuth,
  listOpenDiscrepancies,
  resolveAccountingDiscrepancy,
} from "../api";
import { printError } from "../dashboard";

export interface ReconcileDiffListOptions {
  limit?: string;
  json?: boolean;
}

export interface ReconcileDiffResolveOptions {
  reason?: string;
  dismiss?: boolean;
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, c) =>
    Math.max(h.length, ...rows.map((r) => (r[c] ?? "").length)),
  );
  const render = (cells: string[]) =>
    widths.map((w, c) => (cells[c] ?? "").padEnd(w)).join(" | ").trimEnd();
  return [render(headers), widths.map((w) => "-".repeat(w)).join("-+-"), ...rows.map(render)].join("\n");
}

export function buildOpenDiscrepancyTable(
  rows: Awaited<ReturnType<typeof listOpenDiscrepancies>>,
): string {
  return table(
    ["Discrepancy ID", "Report", "Type", "Internal", "External"],
    rows.map(({ report, discrepancy }) => [
      discrepancy.id.length > 12
        ? discrepancy.id.slice(0, 8) + "…"
        : discrepancy.id,
      `${report.provider} (${report.reportDate})`,
      discrepancy.type,
      discrepancy.internalValue ?? discrepancy.internalAccountName ?? "-",
      discrepancy.externalValue ?? discrepancy.externalAccountName ?? "-",
    ]),
  );
}

export function registerReconcileDiffCommand(program: Command): void {
  const diff = program
    .command("reconcile:diff")
    .description(
      "Inspect open accounting reconciliation discrepancies and approve or dismiss them",
    );

  diff
    .command("list")
    .description("List open (pending) discrepancies across recent reports")
    .option("--limit <n>", "Number of recent reports to scan", "10")
    .option("--json", "Output machine-readable JSON")
    .action(async (options: ReconcileDiffListOptions) => {
      try {
        const rows = await listOpenDiscrepancies(
          Number.parseInt(options.limit ?? "10", 10),
        );

        if (options.json) {
          console.log(
            JSON.stringify(
              rows.map(({ report, discrepancy }) => ({ report, discrepancy })),
              null,
              2,
            ),
          );
          return;
        }

        if (rows.length === 0) {
          console.log("No open discrepancies found.");
          return;
        }

        console.log("\nOpen Discrepancies");
        console.log(buildOpenDiscrepancyTable(rows));
        console.log();
      } catch (err) {
        printError(
          err instanceof Error ? err.message : String(err),
          err instanceof Error ? err : undefined,
          "ERR_RECONCILE_DIFF_LIST",
        );
        process.exitCode = 1;
      }
    });

  diff
    .command("resolve <discrepancyId>")
    .description("Approve or dismiss a discrepancy with an audit reason note")
    .requiredOption(
      "--reason <reason>",
      "Required audit note explaining the decision",
    )
    .option(
      "--dismiss",
      "Record this as a dismissal rather than an approval (both call the same resolve endpoint; the backend has no separate dismissed state, so the distinction is recorded in the note)",
    )
    .action(
      async (discrepancyId: string, options: ReconcileDiffResolveOptions) => {
        try {
          if (!options.reason || !options.reason.trim()) {
            throw new Error("--reason is required and cannot be empty.");
          }

          // Verify the operator's token is valid before submitting a mutation.
          await checkAuth();

          const prefix = options.dismiss ? "[DISMISSED]" : "[APPROVED]";
          await resolveAccountingDiscrepancy(
            discrepancyId,
            `${prefix} ${options.reason.trim()}`,
          );

          console.log(
            `Discrepancy ${discrepancyId} ${options.dismiss ? "dismissed" : "approved"}.`,
          );
        } catch (err) {
          printError(
            err instanceof Error ? err.message : String(err),
            err instanceof Error ? err : undefined,
            "ERR_RECONCILE_DIFF_RESOLVE",
          );
          process.exitCode = 1;
        }
      },
    );
}
