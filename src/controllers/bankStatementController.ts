import crypto from "crypto";
import { PassThrough, Writable } from "stream";
import { Request, Response } from "express";
import PDFDocument from "pdfkit";
import { pool } from "../config/database";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "../middleware/errorHandler";
import { reconcileBankStatement } from "../services/bankStatement/bankDepositReconciliation";
import { BankStatementParseError } from "../services/bankStatement/types";

const LEDGER_SCALE = 10_000_000; // Matches DECIMAL(20, 7) precision in ledger_entries

const FEE_ACCOUNT_CODES = new Set([
  "4000",
  "4100",
  "4200",
  "4300",
  "5000",
  "5100",
]);

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export interface StatementQueryExecutor {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;
}

export interface StatementLedgerEntry {
  id: string;
  entryDate: string;
  referenceNumber: string;
  description: string;
  accountCode: string;
  debitAmount: number;
  creditAmount: number;
  feeAmount?: number;
  isFee?: boolean;
  currency?: string;
  transactionId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ItemizedStatementRow extends StatementLedgerEntry {
  runningBalance: number;
}

export interface StatementMathSummary {
  openingBalance: number;
  totalCredits: number;
  totalDebits: number;
  totalFees: number;
  netChange: number;
  closingBalance: number;
  transactionCount: number;
  entryCount: number;
}

export interface CustomerStatementData {
  statementId: string;
  customerId: string;
  customerName: string;
  customerEmail?: string;
  accountCode: string;
  normalBalance: "credit" | "debit";
  currency: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  openingBalance: number;
  entries: ItemizedStatementRow[];
  summary: StatementMathSummary;
  verificationHash: string;
}

export interface BuildMonthlyStatementParams {
  customerId: string;
  year: number;
  month: number;
  accountCode?: string;
  currency?: string;
  customerName?: string;
  customerEmail?: string;
  db?: StatementQueryExecutor;
}

export interface StreamStatementPdfOptions {
  /** Override PDFKit stream compression (defaults to true for compact output). */
  compress?: boolean;
  /** Optional brand title shown in the statement header. */
  brandName?: string;
}

function toScaledInt(amount: number): bigint {
  if (!Number.isFinite(amount)) {
    return 0n;
  }
  return BigInt(Math.round(amount * LEDGER_SCALE));
}

function fromScaledInt(scaled: bigint): number {
  return Number(scaled) / LEDGER_SCALE;
}

function formatFixedAmount(amount: number, decimals = 2): string {
  return amount.toFixed(decimals);
}

function formatDateIso(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  const str = String(value);
  return str.length >= 10 ? str.slice(0, 10) : str;
}

function isFeeLedgerEntry(entry: StatementLedgerEntry): boolean {
  if (entry.isFee === true) {
    return true;
  }
  if (FEE_ACCOUNT_CODES.has(entry.accountCode)) {
    return true;
  }
  const metaType = String(entry.metadata?.entry_type ?? "").toLowerCase();
  const metaCategory = String(entry.metadata?.category ?? "").toLowerCase();
  return metaType === "fee" || metaCategory === "fee";
}

/**
 * Computes opening balance, total credits/debits, itemized fees, per-row
 * running balances, and closing balance strictly from double-entry ledger
 * entries using 7-decimal fixed-point arithmetic (DECIMAL(20, 7)).
 */
export function computeLedgerStatementSummary(
  openingBalance: number,
  entries: StatementLedgerEntry[],
  normalBalance: "credit" | "debit" = "credit",
): { summary: StatementMathSummary; itemizedRows: ItemizedStatementRow[] } {
  const openingScaled = toScaledInt(openingBalance);
  let runningScaled = openingScaled;
  let totalCreditsScaled = 0n;
  let totalDebitsScaled = 0n;
  let totalFeesScaled = 0n;
  const distinctTxIds = new Set<string>();

  const itemizedRows: ItemizedStatementRow[] = entries.map((entry) => {
    const debitScaled = toScaledInt(entry.debitAmount || 0);
    const creditScaled = toScaledInt(entry.creditAmount || 0);

    totalDebitsScaled += debitScaled;
    totalCreditsScaled += creditScaled;

    if (normalBalance === "credit") {
      runningScaled += creditScaled - debitScaled;
    } else {
      runningScaled += debitScaled - creditScaled;
    }

    if (isFeeLedgerEntry(entry)) {
      totalFeesScaled += debitScaled > 0n ? debitScaled : creditScaled;
    } else if (typeof entry.feeAmount === "number" && entry.feeAmount > 0) {
      totalFeesScaled += toScaledInt(entry.feeAmount);
    }

    const txKey = entry.transactionId || entry.referenceNumber || entry.id;
    distinctTxIds.add(txKey);

    return {
      ...entry,
      entryDate: formatDateIso(entry.entryDate),
      debitAmount: fromScaledInt(debitScaled),
      creditAmount: fromScaledInt(creditScaled),
      runningBalance: fromScaledInt(runningScaled),
    };
  });

  const netChangeScaled = runningScaled - openingScaled;

  return {
    summary: {
      openingBalance: fromScaledInt(openingScaled),
      totalCredits: fromScaledInt(totalCreditsScaled),
      totalDebits: fromScaledInt(totalDebitsScaled),
      totalFees: fromScaledInt(totalFeesScaled),
      netChange: fromScaledInt(netChangeScaled),
      closingBalance: fromScaledInt(runningScaled),
      transactionCount: distinctTxIds.size,
      entryCount: itemizedRows.length,
    },
    itemizedRows,
  };
}

/**
 * Computes a deterministic SHA-256 verification digest over the statement
 * identity, period, opening/closing/fee totals, and every ordered ledger entry
 * for tamper detection in the PDF footer.
 */
export function computeStatementChecksum(input: {
  statementId: string;
  customerId: string;
  accountCode: string;
  currency: string;
  periodStart: string;
  periodEnd: string;
  summary: StatementMathSummary;
  entries: Array<{
    id: string;
    entryDate: string;
    referenceNumber: string;
    accountCode: string;
    debitAmount: number;
    creditAmount: number;
    feeAmount?: number;
  }>;
}): string {
  const canonicalPayload = JSON.stringify({
    v: 1,
    statementId: input.statementId,
    customerId: input.customerId,
    accountCode: input.accountCode,
    currency: input.currency,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    openingBalance: input.summary.openingBalance.toFixed(7),
    totalCredits: input.summary.totalCredits.toFixed(7),
    totalDebits: input.summary.totalDebits.toFixed(7),
    totalFees: input.summary.totalFees.toFixed(7),
    closingBalance: input.summary.closingBalance.toFixed(7),
    entries: input.entries.map((entry) => ({
      id: entry.id,
      date: formatDateIso(entry.entryDate),
      ref: entry.referenceNumber,
      acct: entry.accountCode,
      dr: (entry.debitAmount || 0).toFixed(7),
      cr: (entry.creditAmount || 0).toFixed(7),
      fee: (entry.feeAmount || 0).toFixed(7),
    })),
  });

  return crypto.createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
}

/**
 * Computes the inclusive UTC date bounds (`YYYY-MM-DD`) for a given calendar
 * year and 1-indexed month.
 */
export function getMonthDateRange(
  year: number,
  month: number,
): { periodStart: string; periodEnd: string } {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new Error("Year must be an integer between 2000 and 2100");
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error("Month must be an integer between 1 and 12");
  }

  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 0));
  return {
    periodStart: start.toISOString().slice(0, 10),
    periodEnd: end.toISOString().slice(0, 10),
  };
}

/**
 * Builds a monthly customer statement with opening and closing balances
 * computed strictly from the immutable double-entry `ledger_entries` table.
 */
export async function buildMonthlyCustomerStatement(
  params: BuildMonthlyStatementParams,
): Promise<CustomerStatementData> {
  const {
    customerId,
    year,
    month,
    accountCode = "2000",
    currency = "USD",
    db = pool as unknown as StatementQueryExecutor,
  } = params;

  const { periodStart, periodEnd } = getMonthDateRange(year, month);
  const paddedMonth = String(month).padStart(2, "0");
  const statementId = `STMT-${year}${paddedMonth}-${customerId.slice(0, 8).toUpperCase()}`;

  // 1. Resolve account metadata (normal_balance) from chart of accounts
  const accountResult = await db.query(
    `SELECT code, name, normal_balance
       FROM accounts
      WHERE code = $1 AND is_active = true
      LIMIT 1`,
    [accountCode],
  );
  const normalBalance: "credit" | "debit" =
    accountResult.rows[0]?.normal_balance === "debit" ? "debit" : "credit";

  // 2. Resolve customer display info if not already provided
  let customerName = params.customerName;
  let customerEmail = params.customerEmail;
  if (!customerName) {
    const userResult = await db.query(
      `SELECT id, email, phone_number
         FROM users
        WHERE id = $1
        LIMIT 1`,
      [customerId],
    );
    const userRow = userResult.rows[0];
    customerEmail =
      customerEmail ??
      (typeof userRow?.email === "string" ? userRow.email : undefined);
    customerName =
      typeof userRow?.email === "string" && userRow.email
        ? userRow.email
        : typeof userRow?.phone_number === "string" && userRow.phone_number
          ? userRow.phone_number
          : customerId;
  }

  // 3. Compute opening balance strictly from double-entry ledger prior to periodStart
  const openingResult = await db.query(
    `SELECT
       COALESCE(SUM(le.debit_amount), 0)::text  AS total_debits,
       COALESCE(SUM(le.credit_amount), 0)::text AS total_credits
     FROM ledger_entries le
     JOIN accounts a ON le.account_id = a.id
     WHERE a.code = $1
       AND le.entry_date < $2::date
       AND (
         le.posted_by::text = $3
         OR le.metadata->>'user_id' = $3
         OR le.metadata->>'customer_id' = $3
       )`,
    [accountCode, periodStart, customerId],
  );

  const openingDebits = parseFloat(
    String(openingResult.rows[0]?.total_debits ?? "0"),
  );
  const openingCredits = parseFloat(
    String(openingResult.rows[0]?.total_credits ?? "0"),
  );
  const openingBalance = fromScaledInt(
    normalBalance === "credit"
      ? toScaledInt(openingCredits) - toScaledInt(openingDebits)
      : toScaledInt(openingDebits) - toScaledInt(openingCredits),
  );

  // 4. Fetch itemized double-entry ledger lines for the target month
  const entriesResult = await db.query(
    `SELECT
       le.id,
       le.entry_date,
       le.reference_number,
       le.description,
       a.code                        AS account_code,
       le.debit_amount::text         AS debit_amount,
       le.credit_amount::text        AS credit_amount,
       le.transaction_id,
       le.metadata
     FROM ledger_entries le
     JOIN accounts a ON le.account_id = a.id
     WHERE a.code = $1
       AND le.entry_date >= $2::date
       AND le.entry_date <= $3::date
       AND (
         le.posted_by::text = $4
         OR le.metadata->>'user_id' = $4
         OR le.metadata->>'customer_id' = $4
       )
     ORDER BY le.entry_date ASC, le.created_at ASC, le.id ASC`,
    [accountCode, periodStart, periodEnd, customerId],
  );

  const ledgerEntries: StatementLedgerEntry[] = entriesResult.rows.map((row) => {
    const metadata =
      row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
    const parsedFee =
      metadata.fee_amount !== undefined
        ? parseFloat(String(metadata.fee_amount))
        : metadata.fee !== undefined
          ? parseFloat(String(metadata.fee))
          : 0;

    return {
      id: String(row.id),
      entryDate: formatDateIso(row.entry_date as Date | string),
      referenceNumber: String(row.reference_number ?? ""),
      description: String(row.description ?? ""),
      accountCode: String(row.account_code ?? accountCode),
      debitAmount: parseFloat(String(row.debit_amount ?? "0")),
      creditAmount: parseFloat(String(row.credit_amount ?? "0")),
      feeAmount: Number.isFinite(parsedFee) && parsedFee > 0 ? parsedFee : 0,
      isFee:
        String(metadata.entry_type ?? "").toLowerCase() === "fee" ||
        String(metadata.category ?? "").toLowerCase() === "fee",
      currency:
        typeof metadata.currency === "string" ? metadata.currency : currency,
      transactionId:
        row.transaction_id !== null && row.transaction_id !== undefined
          ? String(row.transaction_id)
          : null,
      metadata,
    };
  });

  const { summary, itemizedRows } = computeLedgerStatementSummary(
    openingBalance,
    ledgerEntries,
    normalBalance,
  );

  const verificationHash = computeStatementChecksum({
    statementId,
    customerId,
    accountCode,
    currency,
    periodStart,
    periodEnd,
    summary,
    entries: itemizedRows,
  });

  return {
    statementId,
    customerId,
    customerName,
    customerEmail,
    accountCode,
    normalBalance,
    currency,
    periodStart,
    periodEnd,
    generatedAt: new Date().toISOString(),
    openingBalance: summary.openingBalance,
    entries: itemizedRows,
    summary,
    verificationHash,
  };
}

/**
 * Streams a branded monthly PDF customer statement directly to `output` using
 * `pdfkit` with `bufferPages: false` so large multi-month reports are never
 * buffered in memory. Every page includes a tamper-detection footer containing
 * the SHA-256 verification hash.
 */
export function streamCustomerStatementPDF(
  statement: CustomerStatementData,
  output: Writable,
  options: StreamStatementPdfOptions = {},
): Promise<{ verificationHash: string; pageCount: number }> {
  return new Promise((resolve, reject) => {
    const brandName = options.brandName ?? "MOBILE MONEY";
    const compress = options.compress ?? true;
    let settled = false;
    let pageCount = 1;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 50,
        bufferPages: false,
        compress,
        info: {
          Title: `${brandName} Monthly Account Statement (${statement.periodStart} to ${statement.periodEnd})`,
          Author: brandName,
          Subject: `SHA-256 Verification Hash: ${statement.verificationHash}`,
          Keywords: `statement,ledger,sha256:${statement.verificationHash}`,
        },
      });

      doc.on("error", fail);
      output.on("error", fail);
      output.on("finish", () => {
        if (settled) return;
        settled = true;
        resolve({
          verificationHash: statement.verificationHash,
          pageCount,
        });
      });

      doc.pipe(output);

      const pageWidth = doc.page.width;
      const pageHeight = doc.page.height;
      const margin = 50;
      const contentWidth = pageWidth - margin * 2;
      const footerTopY = pageHeight - margin - 26;
      const rowLimitY = footerTopY - 24;

      const drawFooter = (pageNum: number) => {
        doc
          .save()
          .moveTo(margin, footerTopY - 4)
          .lineTo(pageWidth - margin, footerTopY - 4)
          .strokeColor("#cbd5e1")
          .lineWidth(0.5)
          .stroke()
          .font("Helvetica")
          .fontSize(7.5)
          .fillColor("#475569")
          .text(
            `SHA-256 Checksum: ${statement.verificationHash}`,
            margin,
            footerTopY,
            { width: contentWidth - 60, align: "left", lineBreak: false },
          )
          .text(`Page ${pageNum}`, margin, footerTopY, {
            width: contentWidth,
            align: "right",
            lineBreak: false,
          })
          .fontSize(7)
          .fillColor("#64748b")
          .text(
            `Statement ID: ${statement.statementId} | Computed strictly from double-entry ledger`,
            margin,
            footerTopY + 11,
            { width: contentWidth, align: "left", lineBreak: false },
          )
          .restore();
      };

      const drawTableHeader = (yPos: number): number => {
        doc
          .rect(margin, yPos, contentWidth, 18)
          .fillColor("#1e293b")
          .fill();

        doc.font("Helvetica-Bold").fontSize(8).fillColor("#ffffff");
        doc.text("Date", margin + 4, yPos + 5, { width: 58, lineBreak: false });
        doc.text("Reference", margin + 64, yPos + 5, {
          width: 82,
          lineBreak: false,
        });
        doc.text("Description", margin + 148, yPos + 5, {
          width: 132,
          lineBreak: false,
        });
        doc.text("Debit", margin + 282, yPos + 5, {
          width: 52,
          align: "right",
          lineBreak: false,
        });
        doc.text("Credit", margin + 336, yPos + 5, {
          width: 52,
          align: "right",
          lineBreak: false,
        });
        doc.text("Fee", margin + 390, yPos + 5, {
          width: 44,
          align: "right",
          lineBreak: false,
        });
        doc.text("Balance", margin + 436, yPos + 5, {
          width: 55,
          align: "right",
          lineBreak: false,
        });
        return yPos + 22;
      };

      // ── Branded Header ────────────────────────────────────────────────────
      doc
        .rect(0, 0, pageWidth, 82)
        .fillColor("#0f172a")
        .fill();

      doc
        .font("Helvetica-Bold")
        .fontSize(18)
        .fillColor("#ffffff")
        .text(brandName, margin, 22, { lineBreak: false })
        .font("Helvetica")
        .fontSize(10)
        .fillColor("#94a3b8")
        .text("MONTHLY CUSTOMER ACCOUNT STATEMENT", margin, 46, {
          lineBreak: false,
        })
        .fontSize(9)
        .fillColor("#e2e8f0")
        .text(`Statement ID: ${statement.statementId}`, margin, 24, {
          width: contentWidth,
          align: "right",
          lineBreak: false,
        })
        .text(
          `Period: ${statement.periodStart} to ${statement.periodEnd}`,
          margin,
          40,
          { width: contentWidth, align: "right", lineBreak: false },
        )
        .text(`Currency: ${statement.currency}`, margin, 54, {
          width: contentWidth,
          align: "right",
          lineBreak: false,
        });

      // ── Customer & Account Details ────────────────────────────────────────
      let y = 98;
      doc
        .font("Helvetica-Bold")
        .fontSize(10)
        .fillColor("#0f172a")
        .text("Account Holder", margin, y)
        .font("Helvetica")
        .fontSize(9)
        .fillColor("#334155")
        .text(`Customer: ${statement.customerName}`, margin, y + 15)
        .text(`Customer ID: ${statement.customerId}`, margin, y + 28)
        .text(`Ledger Account: ${statement.accountCode}`, margin, y + 41);

      // ── Summary Box ───────────────────────────────────────────────────────
      const boxX = margin + 255;
      const boxW = contentWidth - 255;
      doc
        .roundedRect(boxX, y - 4, boxW, 74, 4)
        .fillColor("#f8fafc")
        .fill()
        .roundedRect(boxX, y - 4, boxW, 74, 4)
        .strokeColor("#cbd5e1")
        .lineWidth(0.75)
        .stroke();

      const summaryRows: Array<[string, string, boolean]> = [
        [
          "Opening Balance",
          `${formatFixedAmount(statement.summary.openingBalance)} ${statement.currency}`,
          false,
        ],
        [
          "Total Credits",
          `${formatFixedAmount(statement.summary.totalCredits)} ${statement.currency}`,
          false,
        ],
        [
          "Total Debits",
          `${formatFixedAmount(statement.summary.totalDebits)} ${statement.currency}`,
          false,
        ],
        [
          "Total Fees",
          `${formatFixedAmount(statement.summary.totalFees)} ${statement.currency}`,
          false,
        ],
        [
          "Closing Balance",
          `${formatFixedAmount(statement.summary.closingBalance)} ${statement.currency}`,
          true,
        ],
      ];

      let sy = y + 2;
      for (const [label, val, bold] of summaryRows) {
        doc
          .font(bold ? "Helvetica-Bold" : "Helvetica")
          .fontSize(bold ? 9.5 : 8.5)
          .fillColor(bold ? "#0f172a" : "#334155")
          .text(label, boxX + 10, sy, { width: 110, lineBreak: false })
          .text(val, boxX + 115, sy, {
            width: boxW - 125,
            align: "right",
            lineBreak: false,
          });
        sy += 13;
      }

      // ── Itemized Ledger Transactions ──────────────────────────────────────
      y = 186;
      doc
        .font("Helvetica-Bold")
        .fontSize(11)
        .fillColor("#0f172a")
        .text("Itemized Transactions", margin, y);
      y += 18;
      y = drawTableHeader(y);

      if (statement.entries.length === 0) {
        doc
          .font("Helvetica")
          .fontSize(9)
          .fillColor("#64748b")
          .text(
            "No ledger transactions recorded during this statement period.",
            margin,
            y + 8,
          );
      } else {
        for (let idx = 0; idx < statement.entries.length; idx++) {
          if (y > rowLimitY) {
            drawFooter(pageCount);
            doc.addPage();
            pageCount += 1;
            y = drawTableHeader(margin);
          }

          const entry = statement.entries[idx];
          if (idx % 2 === 1) {
            doc
              .rect(margin, y - 2, contentWidth, 16)
              .fillColor("#f8fafc")
              .fill();
          }

          const feeDisplay = entry.isFee
            ? formatFixedAmount(entry.debitAmount || entry.creditAmount)
            : entry.feeAmount && entry.feeAmount > 0
              ? formatFixedAmount(entry.feeAmount)
              : "0.00";

          doc.font("Helvetica").fontSize(8).fillColor("#1e293b");
          doc.text(entry.entryDate, margin + 4, y + 1, {
            width: 58,
            lineBreak: false,
          });
          doc.text(entry.referenceNumber.slice(0, 16), margin + 64, y + 1, {
            width: 82,
            lineBreak: false,
          });
          doc.text(entry.description.slice(0, 28), margin + 148, y + 1, {
            width: 132,
            lineBreak: false,
          });
          doc.text(
            entry.debitAmount > 0 ? formatFixedAmount(entry.debitAmount) : "-",
            margin + 282,
            y + 1,
            { width: 52, align: "right", lineBreak: false },
          );
          doc.text(
            entry.creditAmount > 0
              ? formatFixedAmount(entry.creditAmount)
              : "-",
            margin + 336,
            y + 1,
            { width: 52, align: "right", lineBreak: false },
          );
          doc.text(feeDisplay, margin + 390, y + 1, {
            width: 44,
            align: "right",
            lineBreak: false,
          });
          doc.text(formatFixedAmount(entry.runningBalance), margin + 436, y + 1, {
            width: 55,
            align: "right",
            lineBreak: false,
          });

          y += 16;
        }
      }

      drawFooter(pageCount);
      doc.end();
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Convenience helper returning a readable PassThrough stream for consumers
 * (HTTP responses, S3 uploads, file writers) that consume a stream directly.
 */
export function createCustomerStatementPDFStream(
  statement: CustomerStatementData,
  options: StreamStatementPdfOptions = {},
): {
  stream: PassThrough;
  verificationHash: string;
  done: Promise<{ verificationHash: string; pageCount: number }>;
} {
  const stream = new PassThrough();
  const done = streamCustomerStatementPDF(statement, stream, options);
  return {
    stream,
    verificationHash: statement.verificationHash,
    done,
  };
}

/**
 * GET /api/reconciliation/statements/:customerId/:year/:month
 * Streams a branded monthly PDF account statement computed strictly from the
 * double-entry ledger directly to the HTTP response without buffering.
 */
export async function downloadMonthlyCustomerStatement(
  req: Request,
  res: Response,
): Promise<void> {
  const { customerId, year, month } = req.params;
  const yearNum = parseInt(year, 10);
  const monthNum = parseInt(month, 10);

  if (
    !customerId ||
    !Number.isInteger(yearNum) ||
    !Number.isInteger(monthNum) ||
    yearNum < 2000 ||
    yearNum > 2100 ||
    monthNum < 1 ||
    monthNum > 12
  ) {
    throw createError(
      ERROR_CODES.INVALID_INPUT,
      "Invalid customerId, year, or month",
      { error: "Invalid customerId, year, or month" },
    );
  }

  const currency =
    typeof req.query.currency === "string" && req.query.currency.trim()
      ? req.query.currency.trim().toUpperCase()
      : "USD";
  const accountCode =
    typeof req.query.accountCode === "string" && req.query.accountCode.trim()
      ? req.query.accountCode.trim()
      : "2000";

  const statement = await buildMonthlyCustomerStatement({
    customerId,
    year: yearNum,
    month: monthNum,
    accountCode,
    currency,
  });

  const monthLabel = MONTH_NAMES[monthNum - 1] ?? String(monthNum);
  const filename = `statement-${customerId}-${yearNum}-${String(monthNum).padStart(2, "0")}.pdf`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("X-Statement-SHA256", statement.verificationHash);
  res.setHeader("X-Statement-Period", `${monthLabel} ${yearNum}`);

  await streamCustomerStatementPDF(statement, res);
}

/**
 * POST /api/reconciliation/bank-statements
 * Multipart upload (field `file`) of an MT940 or CAMT.053 statement.
 * Optional body field `currency` restricts matching to one currency.
 */
export async function uploadBankStatement(
  req: Request,
  res: Response,
): Promise<void> {
  if (!req.file) {
    throw createError(ERROR_CODES.INVALID_INPUT, "No file uploaded", {
      error: "No file uploaded",
    });
  }

  const currency =
    typeof req.body?.currency === "string" && req.body.currency.trim()
      ? req.body.currency.trim().toUpperCase()
      : undefined;
  const user = (req as Request & { user?: { id?: string; userId?: string } }).user;

  try {
    const result = await reconcileBankStatement({
      content: req.file.buffer.toString("utf8"),
      filename: req.file.originalname,
      uploadedBy: req.jwtUser?.userId ?? user?.id ?? user?.userId,
      expectedCurrency: currency,
    });
    res.status(201).json(result);
  } catch (err) {
    if (err instanceof BankStatementParseError) {
      throw createError(ERROR_CODES.INVALID_INPUT, err.message, {
        error: err.message,
      });
    }
    throw err;
  }
}

/** GET /api/reconciliation/bank-statements */
export async function listBankStatementImports(
  _req: Request,
  res: Response,
): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, filename, format, uploaded_by, total_lines, matched_count,
            unmatched_count, ambiguous_count, mismatch_count, duplicate_count,
            created_at
       FROM bank_statement_imports
      ORDER BY created_at DESC
      LIMIT 100`,
  );
  res.json({ imports: rows });
}

/** GET /api/reconciliation/bank-statements/:id/lines */
export async function getBankStatementImportLines(
  req: Request,
  res: Response,
): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, reference, bank_reference, amount::text AS amount, currency,
            direction, value_date, remittance_info, match_status,
            matched_deposit_id, note
       FROM bank_statement_lines
      WHERE import_id = $1
      ORDER BY created_at, id`,
    [req.params.id],
  );
  res.json({ lines: rows });
}
