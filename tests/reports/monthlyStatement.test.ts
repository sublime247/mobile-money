import fs from "fs";
import os from "os";
import path from "path";
import { Writable } from "stream";

jest.mock("../../src/config/database", () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

jest.mock("../../src/services/email", () => ({
  EmailService: jest.fn().mockImplementation(() => ({
    sendEmail: jest.fn().mockResolvedValue(undefined),
  })),
}));

import {
  buildMonthlyCustomerStatement,
  computeLedgerStatementSummary,
  computeStatementChecksum,
  createCustomerStatementPDFStream,
  CustomerStatementData,
  getMonthDateRange,
  StatementLedgerEntry,
  StatementQueryExecutor,
  streamCustomerStatementPDF,
} from "../../src/controllers/bankStatementController";
import { runMonthlyCustomerStatementJob } from "../../src/jobs/monthlyReconciliationReportJob";

function collectStreamToBuffer(
  statement: CustomerStatementData,
  options?: { compress?: boolean },
): Promise<{
  buffer: Buffer;
  chunkCount: number;
  verificationHash: string;
  pageCount: number;
}> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let chunkCount = 0;

    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunkCount += 1;
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });

    streamCustomerStatementPDF(statement, sink, options)
      .then((meta) => {
        resolve({
          buffer: Buffer.concat(chunks),
          chunkCount,
          verificationHash: meta.verificationHash,
          pageCount: meta.pageCount,
        });
      })
      .catch(reject);
  });
}

describe("Monthly PDF Customer Statement Generator (#2634)", () => {
  describe("double-entry ledger math", () => {
    it("computes opening, running, fee, and closing balances strictly from double-entry ledger entries", () => {
      const entries: StatementLedgerEntry[] = [
        {
          id: "le-1",
          entryDate: "2026-11-02",
          referenceNumber: "DEP-1001",
          description: "MTN MoMo Deposit",
          accountCode: "2000",
          debitAmount: 0,
          creditAmount: 500.1,
          transactionId: "tx-1",
        },
        {
          id: "le-2",
          entryDate: "2026-11-05",
          referenceNumber: "WDR-1002",
          description: "Bank Withdrawal",
          accountCode: "2000",
          debitAmount: 120.2,
          creditAmount: 0,
          transactionId: "tx-2",
        },
        {
          id: "le-3",
          entryDate: "2026-11-05",
          referenceNumber: "FEE-1002",
          description: "Withdrawal Processing Fee",
          accountCode: "2000",
          debitAmount: 2.5,
          creditAmount: 0,
          isFee: true,
          transactionId: "tx-2",
        },
        {
          id: "le-4",
          entryDate: "2026-11-18",
          referenceNumber: "DEP-1003",
          description: "Airtel Deposit",
          accountCode: "2000",
          debitAmount: 0,
          creditAmount: 0.2,
          transactionId: "tx-3",
        },
      ];

      const { summary, itemizedRows } = computeLedgerStatementSummary(
        1000.0,
        entries,
        "credit",
      );

      // Opening 1000.00 + 500.10 - 120.20 - 2.50 + 0.20 = 1377.60
      expect(summary.openingBalance).toBe(1000);
      expect(summary.totalCredits).toBe(500.3);
      expect(summary.totalDebits).toBe(122.7);
      expect(summary.totalFees).toBe(2.5);
      expect(summary.netChange).toBe(377.6);
      expect(summary.closingBalance).toBe(1377.6);
      expect(summary.transactionCount).toBe(3);
      expect(summary.entryCount).toBe(4);

      expect(itemizedRows.map((r) => r.runningBalance)).toEqual([
        1500.1, 1379.9, 1377.4, 1377.6,
      ]);
      expect(itemizedRows[itemizedRows.length - 1].runningBalance).toBe(
        summary.closingBalance,
      );
    });

    it("supports debit-normal accounts and empty statement periods", () => {
      const debitEntries: StatementLedgerEntry[] = [
        {
          id: "le-d1",
          entryDate: "2026-11-03",
          referenceNumber: "FLT-01",
          description: "Float top-up",
          accountCode: "1100",
          debitAmount: 250,
          creditAmount: 0,
        },
        {
          id: "le-d2",
          entryDate: "2026-11-10",
          referenceNumber: "FLT-02",
          description: "Payout disbursement",
          accountCode: "1100",
          debitAmount: 0,
          creditAmount: 75.5,
        },
      ];

      const debitResult = computeLedgerStatementSummary(
        500,
        debitEntries,
        "debit",
      );
      expect(debitResult.summary.closingBalance).toBe(674.5);

      const emptyResult = computeLedgerStatementSummary(250.75, [], "credit");
      expect(emptyResult.summary.openingBalance).toBe(250.75);
      expect(emptyResult.summary.closingBalance).toBe(250.75);
      expect(emptyResult.summary.totalCredits).toBe(0);
      expect(emptyResult.summary.totalDebits).toBe(0);
      expect(emptyResult.summary.totalFees).toBe(0);
      expect(emptyResult.summary.entryCount).toBe(0);
    });

    it("builds statement strictly from double-entry ledger queries", async () => {
      const mockDb: StatementQueryExecutor = {
        query: jest
          .fn()
          // 1. accounts lookup
          .mockResolvedValueOnce({
            rows: [
              {
                code: "2000",
                name: "Customer Balances",
                normal_balance: "credit",
              },
            ],
          })
          // 2. user lookup
          .mockResolvedValueOnce({
            rows: [
              {
                id: "cust-12345678",
                email: "jane@example.com",
                phone_number: "+254712345678",
              },
            ],
          })
          // 3. opening balance from ledger_entries prior to periodStart
          .mockResolvedValueOnce({
            rows: [{ total_debits: "200.0000000", total_credits: "850.0000000" }],
          })
          // 4. period ledger_entries
          .mockResolvedValueOnce({
            rows: [
              {
                id: "e-1",
                entry_date: "2026-11-04",
                reference_number: "DEP-2026-01",
                description: "Customer Deposit",
                account_code: "2000",
                debit_amount: "0",
                credit_amount: "300.0000000",
                transaction_id: "tx-a",
                metadata: { currency: "USD" },
              },
              {
                id: "e-2",
                entry_date: "2026-11-12",
                reference_number: "FEE-2026-01",
                description: "Transfer Fee",
                account_code: "2000",
                debit_amount: "4.5000000",
                credit_amount: "0",
                transaction_id: "tx-a",
                metadata: { entry_type: "fee", currency: "USD" },
              },
            ],
          }),
      };

      const statement = await buildMonthlyCustomerStatement({
        customerId: "cust-12345678",
        year: 2026,
        month: 11,
        db: mockDb,
      });

      expect(getMonthDateRange(2026, 11)).toEqual({
        periodStart: "2026-11-01",
        periodEnd: "2026-11-30",
      });
      // Opening = 850 - 200 = 650; Closing = 650 + 300 - 4.50 = 945.50
      expect(statement.openingBalance).toBe(650);
      expect(statement.summary.totalCredits).toBe(300);
      expect(statement.summary.totalDebits).toBe(4.5);
      expect(statement.summary.totalFees).toBe(4.5);
      expect(statement.summary.closingBalance).toBe(945.5);
      expect(statement.verificationHash).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe("SHA-256 tamper-detection checksum", () => {
    it("produces a deterministic SHA-256 hash that changes if any balance or entry is altered", () => {
      const baseEntries: StatementLedgerEntry[] = [
        {
          id: "le-1",
          entryDate: "2026-11-01",
          referenceNumber: "REF-001",
          description: "Deposit",
          accountCode: "2000",
          debitAmount: 0,
          creditAmount: 200,
        },
      ];
      const { summary, itemizedRows } = computeLedgerStatementSummary(
        100,
        baseEntries,
      );

      const hash1 = computeStatementChecksum({
        statementId: "STMT-202611-CUST0001",
        customerId: "cust-0001",
        accountCode: "2000",
        currency: "USD",
        periodStart: "2026-11-01",
        periodEnd: "2026-11-30",
        summary,
        entries: itemizedRows,
      });
      const hash2 = computeStatementChecksum({
        statementId: "STMT-202611-CUST0001",
        customerId: "cust-0001",
        accountCode: "2000",
        currency: "USD",
        periodStart: "2026-11-01",
        periodEnd: "2026-11-30",
        summary,
        entries: itemizedRows,
      });

      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
      expect(hash1).toBe(hash2);

      // Tampering with closing balance by $0.01 must invalidate checksum
      const tamperedHash = computeStatementChecksum({
        statementId: "STMT-202611-CUST0001",
        customerId: "cust-0001",
        accountCode: "2000",
        currency: "USD",
        periodStart: "2026-11-01",
        periodEnd: "2026-11-30",
        summary: { ...summary, closingBalance: summary.closingBalance + 0.01 },
        entries: itemizedRows,
      });
      expect(tamperedHash).not.toBe(hash1);
    });
  });

  describe("streaming PDF generation via pdfkit", () => {
    function makeSampleStatement(entryCount: number): CustomerStatementData {
      const entries: StatementLedgerEntry[] = Array.from(
        { length: entryCount },
        (_, idx) => ({
          id: `le-${idx + 1}`,
          entryDate: `2026-11-${String((idx % 28) + 1).padStart(2, "0")}`,
          referenceNumber: `TXN-${String(idx + 1).padStart(4, "0")}`,
          description:
            idx % 5 === 0 ? "Service Fee Charge" : `Mobile Transfer #${idx + 1}`,
          accountCode: "2000",
          debitAmount: idx % 2 === 0 ? 10.5 : 0,
          creditAmount: idx % 2 === 1 ? 25.0 : 0,
          isFee: idx % 5 === 0,
          transactionId: `tx-${idx + 1}`,
        }),
      );

      const { summary, itemizedRows } = computeLedgerStatementSummary(
        500,
        entries,
        "credit",
      );
      const statementId = "STMT-202611-TEST0001";
      const verificationHash = computeStatementChecksum({
        statementId,
        customerId: "cust-test-0001",
        accountCode: "2000",
        currency: "USD",
        periodStart: "2026-11-01",
        periodEnd: "2026-11-30",
        summary,
        entries: itemizedRows,
      });

      return {
        statementId,
        customerId: "cust-test-0001",
        customerName: "Ada Lovelace",
        customerEmail: "ada@example.com",
        accountCode: "2000",
        normalBalance: "credit",
        currency: "USD",
        periodStart: "2026-11-01",
        periodEnd: "2026-11-30",
        generatedAt: "2026-12-01T01:00:00.000Z",
        openingBalance: summary.openingBalance,
        entries: itemizedRows,
        summary,
        verificationHash,
      };
    }

    it("streams a valid PDF buffer containing statement summary and SHA-256 checksum footer", async () => {
      const statement = makeSampleStatement(6);

      // Verify compressed PDF buffer validity (%PDF- ... %%EOF)
      const compressed = await collectStreamToBuffer(statement, {
        compress: true,
      });
      expect(compressed.chunkCount).toBeGreaterThan(0);
      expect(compressed.buffer.length).toBeGreaterThan(500);
      expect(compressed.buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(compressed.buffer.toString("latin1")).toContain("%%EOF");
      expect(compressed.verificationHash).toBe(statement.verificationHash);
      expect(compressed.pageCount).toBe(1);

      // Verify uncompressed PDF content embeds branding, balances, and SHA-256 footer
      const uncompressed = await collectStreamToBuffer(statement, {
        compress: false,
      });
      const pdfText = uncompressed.buffer.toString("latin1");
      expect(pdfText).toContain("MONTHLY CUSTOMER ACCOUNT STATEMENT");
      expect(pdfText).toContain(`SHA-256 Checksum: ${statement.verificationHash}`);
      expect(pdfText).toContain(statement.statementId);
      expect(pdfText).toContain(statement.summary.openingBalance.toFixed(2));
      expect(pdfText).toContain(statement.summary.closingBalance.toFixed(2));
      expect(pdfText).toContain(statement.summary.totalFees.toFixed(2));
    });

    it("streams multi-page statements without page buffering via PassThrough stream", async () => {
      const largeStatement = makeSampleStatement(90);
      const { stream, verificationHash, done } =
        createCustomerStatementPDFStream(largeStatement);

      const chunks: Buffer[] = [];
      const streamEnded = new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        stream.on("end", resolve);
        stream.on("error", reject);
      });

      const [meta] = await Promise.all([done, streamEnded]);
      const pdfBuffer = Buffer.concat(chunks);

      expect(verificationHash).toBe(largeStatement.verificationHash);
      expect(meta.pageCount).toBeGreaterThan(1);
      expect(pdfBuffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(pdfBuffer.toString("latin1")).toContain("%%EOF");
    });
  });

  describe("scheduled monthly customer statement job", () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "momo-statements-"));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("generates streamed PDF statements on disk for active customers", async () => {
      const mockDb: StatementQueryExecutor = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes("FROM users") && sql.includes("deleted_at IS NULL")) {
            return {
              rows: [
                {
                  id: "user-0001",
                  email: "alice@example.com",
                  phone_number: "+254700000001",
                },
              ],
            };
          }
          if (sql.includes("FROM accounts")) {
            return {
              rows: [
                {
                  code: "2000",
                  name: "Customer Balances",
                  normal_balance: "credit",
                },
              ],
            };
          }
          if (sql.includes("entry_date < $2")) {
            return {
              rows: [{ total_debits: "50.0000000", total_credits: "300.0000000" }],
            };
          }
          if (sql.includes("entry_date >= $2")) {
            return {
              rows: [
                {
                  id: "le-job-1",
                  entry_date: "2026-11-15",
                  reference_number: "DEP-JOB-1",
                  description: "Deposit",
                  account_code: "2000",
                  debit_amount: "0",
                  credit_amount: "100.0000000",
                  transaction_id: "tx-job-1",
                  metadata: { currency: "USD" },
                },
              ],
            };
          }
          return { rows: [] };
        }),
      };

      const jobResult = await runMonthlyCustomerStatementJob({
        year: 2026,
        month: 11,
        outputDir: tempDir,
        sendEmails: false,
        db: mockDb,
      });

      expect(jobResult.processed).toBe(1);
      expect(jobResult.succeeded).toBe(1);
      expect(jobResult.failed).toBe(0);
      expect(jobResult.statements).toHaveLength(1);

      const record = jobResult.statements[0];
      expect(record.openingBalance).toBe(250);
      expect(record.closingBalance).toBe(350);
      expect(record.verificationHash).toMatch(/^[a-f0-9]{64}$/);
      expect(record.filePath).toBeDefined();

      const writtenPdf = fs.readFileSync(record.filePath!);
      expect(writtenPdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(writtenPdf.toString("latin1")).toContain("%%EOF");
    });
  });
});
