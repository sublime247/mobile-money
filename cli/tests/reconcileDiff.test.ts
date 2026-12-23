/**
 * `momo-cli reconcile:diff` (#2694): listing open discrepancies and
 * resolving (approving/dismissing) them with a required audit reason.
 */
jest.mock("../src/api", () => ({
  checkAuth: jest.fn(),
  listOpenDiscrepancies: jest.fn(),
  resolveAccountingDiscrepancy: jest.fn(),
}));
// dashboard.ts pulls in chalk/cli-table3 (pure ESM, incompatible with this
// repo's CJS jest config); stub it the same way other command tests avoid it.
jest.mock("../src/dashboard", () => ({
  printError: jest.fn(),
}));

import {
  buildOpenDiscrepancyTable,
  registerReconcileDiffCommand,
} from "../src/commands/reconcileDiff";
import {
  checkAuth,
  listOpenDiscrepancies,
  resolveAccountingDiscrepancy,
} from "../src/api";
import { Command } from "commander";

const mockCheckAuth = checkAuth as jest.Mock;
const mockListOpenDiscrepancies = listOpenDiscrepancies as jest.Mock;
const mockResolveAccountingDiscrepancy = resolveAccountingDiscrepancy as jest.Mock;

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerReconcileDiffCommand(program);
  return program;
}

const SAMPLE_ROWS = [
  {
    report: {
      id: "report-1",
      provider: "quickbooks",
      connectionId: "conn-1",
      reportDate: "2026-12-01",
      status: "completed",
    },
    discrepancy: {
      id: "disc-1234567890",
      reportId: "report-1",
      internalAccountName: "Cash",
      externalAccountName: "Checking",
      type: "balance_mismatch",
      internalValue: "100.00",
      externalValue: "90.00",
      reviewStatus: "pending",
      createdAt: "2026-12-01T00:00:00Z",
    },
  },
];

describe("reconcile:diff", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("buildOpenDiscrepancyTable", () => {
    it("truncates long discrepancy ids and includes report/type/value columns", () => {
      const table = buildOpenDiscrepancyTable(SAMPLE_ROWS as any);
      expect(table).toContain("disc-123…");
      expect(table).toContain("quickbooks");
      expect(table).toContain("balance_mismatch");
      expect(table).toContain("100.00");
      expect(table).toContain("90.00");
    });

    it("renders an empty table with headers when there are no rows", () => {
      const table = buildOpenDiscrepancyTable([]);
      expect(table).toContain("Discrepancy ID");
    });
  });

  describe("list subcommand", () => {
    it("prints a table of open discrepancies by default", async () => {
      mockListOpenDiscrepancies.mockResolvedValue(SAMPLE_ROWS);
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await buildProgram().parseAsync(["reconcile:diff", "list"], { from: "user" });
        expect(mockListOpenDiscrepancies).toHaveBeenCalledWith(10);
        const printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        expect(printed).toContain("Open Discrepancies");
        expect(printed).toContain("disc-123…");
      } finally {
        logSpy.mockRestore();
      }
    });

    it("prints valid JSON when --json is passed", async () => {
      mockListOpenDiscrepancies.mockResolvedValue(SAMPLE_ROWS);
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await buildProgram().parseAsync(["reconcile:diff", "list", "--json"], { from: "user" });
        const printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        const parsed = JSON.parse(printed);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].discrepancy.id).toBe("disc-1234567890");
      } finally {
        logSpy.mockRestore();
      }
    });

    it("reports when there are no open discrepancies", async () => {
      mockListOpenDiscrepancies.mockResolvedValue([]);
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await buildProgram().parseAsync(["reconcile:diff", "list"], { from: "user" });
        const printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        expect(printed).toContain("No open discrepancies found.");
      } finally {
        logSpy.mockRestore();
      }
    });

    it("respects a custom --limit", async () => {
      mockListOpenDiscrepancies.mockResolvedValue([]);
      await buildProgram().parseAsync(["reconcile:diff", "list", "--limit", "25"], {
        from: "user",
      });
      expect(mockListOpenDiscrepancies).toHaveBeenCalledWith(25);
    });
  });

  describe("resolve subcommand", () => {
    it("verifies auth before resolving, and records an approval note", async () => {
      mockCheckAuth.mockResolvedValue({ status: "ok" });
      mockResolveAccountingDiscrepancy.mockResolvedValue(undefined);
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await buildProgram().parseAsync(
          ["reconcile:diff", "resolve", "disc-1", "--reason", "Verified matching bank statement"],
          { from: "user" },
        );
        expect(mockCheckAuth).toHaveBeenCalled();
        expect(mockResolveAccountingDiscrepancy).toHaveBeenCalledWith(
          "disc-1",
          "[APPROVED] Verified matching bank statement",
        );
        const printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        expect(printed).toContain("approved");
      } finally {
        logSpy.mockRestore();
      }
    });

    it("records a dismissal note when --dismiss is passed", async () => {
      mockCheckAuth.mockResolvedValue({ status: "ok" });
      mockResolveAccountingDiscrepancy.mockResolvedValue(undefined);
      await buildProgram().parseAsync(
        ["reconcile:diff", "resolve", "disc-1", "--reason", "Known rounding artifact", "--dismiss"],
        { from: "user" },
      );
      expect(mockResolveAccountingDiscrepancy).toHaveBeenCalledWith(
        "disc-1",
        "[DISMISSED] Known rounding artifact",
      );
    });

    it("rejects an empty --reason without calling the API", async () => {
      const program = buildProgram();
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        await program.parseAsync(["reconcile:diff", "resolve", "disc-1", "--reason", "   "], {
          from: "user",
        });
      } catch {
        // printError + process.exitCode=1 path; no throw expected, but guard anyway
      } finally {
        errSpy.mockRestore();
      }
      expect(mockCheckAuth).not.toHaveBeenCalled();
      expect(mockResolveAccountingDiscrepancy).not.toHaveBeenCalled();
    });

    it("does not resolve when auth verification fails", async () => {
      mockCheckAuth.mockRejectedValue(new Error("invalid API key"));
      const program = buildProgram();
      await program.parseAsync(
        ["reconcile:diff", "resolve", "disc-1", "--reason", "Some reason"],
        { from: "user" },
      );
      expect(mockResolveAccountingDiscrepancy).not.toHaveBeenCalled();
    });
  });
});
