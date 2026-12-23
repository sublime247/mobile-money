import fs from "fs";
import path from "path";
import { Writable } from "stream";
import cron, { type ScheduledTask } from "node-cron";
import { pool } from "../config/database";
import { LedgerService } from "../services/ledgerService";
import { EmailService } from "../services/email";
import logger from "../utils/logger";
import PDFDocument from "pdfkit";
import {
  buildMonthlyCustomerStatement,
  CustomerStatementData,
  StatementQueryExecutor,
  streamCustomerStatementPDF,
} from "../controllers/bankStatementController";

const ledgerService = new LedgerService();
const emailService = new EmailService();

export interface LedgerBalanceCheck {
  total_debits: number;
  total_credits: number;
  difference: number;
  is_balanced: boolean;
}

export interface TrialBalance {
  account_code: string;
  account_name: string;
  account_type: string;
  debit_balance: number;
  credit_balance: number;
}

export async function generateReconciliationReportPDF(
  merchantName: string,
  month: number,
  year: number,
  ledgerCheck: LedgerBalanceCheck,
  trialBalance: TrialBalance[],
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 50 });
      const chunks: Buffer[] = [];

      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", (err) => reject(err));

      // Header - Branding
      doc
        .fillColor("#2c3e50")
        .fontSize(20)
        .text("MOBILE MONEY RECONCILIATION REPORT", 50, 45)
        .fontSize(10)
        .fillColor("#7f8c8d")
        .text(`Merchant: ${merchantName}`, 50, 70)
        .text(
          `Period: ${new Date(year, month - 1).toLocaleString("default", { month: "long" })} ${year}`,
          50,
          85,
        )
        .text("System Reconciliation Service", 200, 45, { align: "right" })
        .moveDown();

      // Horizontal Line
      doc.moveTo(50, 110).lineTo(550, 110).strokeColor("#bdc3c7").stroke();

      // Ledger Balance Status
      doc
        .fontSize(14)
        .fillColor("#2c3e50")
        .text("Ledger Balance Summary", 50, 130)
        .moveDown(0.5);

      doc
        .fontSize(10)
        .fillColor("#34495e")
        .text(
          `Total Debits: ${ledgerCheck.total_debits.toFixed(2)} USD`,
          50,
          160,
        )
        .text(
          `Total Credits: ${ledgerCheck.total_credits.toFixed(2)} USD`,
          50,
          175,
        )
        .text(`Difference: ${ledgerCheck.difference.toFixed(2)} USD`, 50, 190);

      const balanceText = ledgerCheck.is_balanced
        ? "STATUS: LEDGER IS BALANCED"
        : "STATUS: LEDGER IS OUT OF BALANCE";
      const balanceColor = ledgerCheck.is_balanced ? "#27ae60" : "#c0392b";

      doc
        .fontSize(12)
        .fillColor(balanceColor)
        .text(balanceText, 50, 215, { underline: true })
        .moveDown(1.5);

      // Trial Balance Table
      doc
        .fontSize(14)
        .fillColor("#2c3e50")
        .text("Trial Balance Details", 50, 250)
        .moveDown();

      let y = 280;
      doc.fontSize(10).fillColor("#34495e");
      doc.font("Helvetica-Bold");
      doc.text("Account Code", 50, y);
      doc.text("Account Name", 150, y);
      doc.text("Type", 300, y);
      doc.text("Debits", 400, y);
      doc.text("Credits", 480, y);
      doc.font("Helvetica");
      y += 20;
      doc
        .moveTo(50, y - 5)
        .lineTo(550, y - 5)
        .strokeColor("#ecf0f1")
        .stroke();

      trialBalance.forEach((row) => {
        if (y > 700) {
          doc.addPage();
          y = 50;
        }
        doc.text(row.account_code || "", 50, y);
        doc.text(row.account_name || "", 150, y);
        doc.text(row.account_type || "", 300, y);
        doc.text(row.debit_balance.toFixed(2), 400, y);
        doc.text(row.credit_balance.toFixed(2), 480, y);
        y += 20;
      });

      // Footer
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        doc
          .fontSize(8)
          .fillColor("#95a5a6")
          .text(
            "Confidential - Internal Merchant Financial Report. Generated automatically by Mobile Money.",
            50,
            750,
            { align: "center", width: 500 },
          );
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export async function runMonthlyReconciliationReportJob() {
  // Determine previous month
  const now = new Date();
  const year = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
  const month = now.getMonth() === 0 ? 12 : now.getMonth();

  logger.info(
    `Starting monthly reconciliation report job for ${month}/${year}`,
  );

  try {
    // 1. Fetch active merchants
    const merchantsResult = await pool.query(
      "SELECT id, name, email FROM merchants WHERE status = 'active'",
    );

    if (merchantsResult.rows.length === 0) {
      logger.info("No active merchants found to send monthly reports to.");
      return;
    }

    // 2. Fetch double-entry ledger details
    const ledgerCheck = await ledgerService.checkLedgerBalance();
    const trialBalance = await ledgerService.getTrialBalance();

    for (const merchant of merchantsResult.rows) {
      try {
        if (!merchant.email) continue;

        // 3. Generate PDF report
        const pdfBuffer = await generateReconciliationReportPDF(
          merchant.name,
          month,
          year,
          ledgerCheck,
          trialBalance,
        );

        // 4. Dispatch Email with attachment
        await emailService.sendEmail({
          to: merchant.email,
          templateId:
            process.env.SENDGRID_RECONCILIATION_REPORT_TEMPLATE_ID ||
            "d-generic-reconciliation-report",
          dynamicTemplateData: {
            month: new Date(year, month - 1).toLocaleString("default", {
              month: "long",
            }),
            year: year,
            merchantName: merchant.name,
            isBalanced: ledgerCheck.is_balanced,
          },
          attachments: [
            {
              content: pdfBuffer.toString("base64"),
              filename: `Reconciliation_Report_${month}_${year}.pdf`,
              type: "application/pdf",
              disposition: "attachment",
            },
          ],
        });

        logger.info(
          `Successfully sent monthly reconciliation report to ${merchant.name} (${merchant.email})`,
        );
      } catch (merchantErr) {
        logger.error(
          merchantErr,
          `Failed to send reconciliation report to merchant ${merchant.id}`,
        );
      }
    }
  } catch (err) {
    logger.error(err, "Monthly reconciliation report job failed");
  }
}

export interface MonthlyCustomerStatementJobOptions {
  /** Statement year (defaults to previous calendar month's year). */
  year?: number;
  /** Statement 1-indexed month (defaults to previous calendar month). */
  month?: number;
  /** Account code in double-entry ledger (default: "2000" Customer Balances). */
  accountCode?: string;
  /** Statement currency code (default: "USD"). */
  currency?: string;
  /** Optional directory where streamed PDF statements are persisted on disk. */
  outputDir?: string;
  /** Optional sink factory for streaming PDFs (e.g. S3/disk/null sink). */
  createOutputStream?: (statement: CustomerStatementData) => Writable;
  /** Whether to send email notifications when customer email is available. */
  sendEmails?: boolean;
  /** Optional DB executor for dependency injection in tests. */
  db?: StatementQueryExecutor;
}

export interface GeneratedCustomerStatementRecord {
  customerId: string;
  statementId: string;
  verificationHash: string;
  openingBalance: number;
  closingBalance: number;
  totalFees: number;
  pageCount: number;
  filePath?: string;
}

export interface MonthlyCustomerStatementJobResult {
  period: { year: number; month: number };
  processed: number;
  succeeded: number;
  failed: number;
  statements: GeneratedCustomerStatementRecord[];
}

function createDiscardWritable(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

function resolveDefaultPreviousMonth(now: Date = new Date()): {
  year: number;
  month: number;
} {
  const year = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const month = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();
  return { year, month };
}

/**
 * Scheduled job that generates branded monthly PDF customer statements strictly
 * from the double-entry ledger, streaming each PDF via `pdfkit` without
 * buffering entire reports in memory (#2634).
 */
export async function runMonthlyCustomerStatementJob(
  options: MonthlyCustomerStatementJobOptions = {},
): Promise<MonthlyCustomerStatementJobResult> {
  const fallbackPeriod = resolveDefaultPreviousMonth();
  const year = options.year ?? fallbackPeriod.year;
  const month = options.month ?? fallbackPeriod.month;
  const accountCode = options.accountCode ?? "2000";
  const currency = options.currency ?? "USD";
  const db = options.db ?? (pool as unknown as StatementQueryExecutor);
  const sendEmails = options.sendEmails ?? false;

  logger.info(
    { year, month, accountCode, currency },
    `Starting monthly customer statement job for ${month}/${year}`,
  );

  const result: MonthlyCustomerStatementJobResult = {
    period: { year, month },
    processed: 0,
    succeeded: 0,
    failed: 0,
    statements: [],
  };

  if (options.outputDir) {
    fs.mkdirSync(options.outputDir, { recursive: true });
  }

  const customersResult = await db.query(
    `SELECT id, email, phone_number
       FROM users
      WHERE deleted_at IS NULL
      ORDER BY created_at ASC`,
  );

  for (const row of customersResult.rows) {
    const customerId = String(row.id);
    const customerEmail =
      typeof row.email === "string" && row.email.trim() ? row.email : undefined;
    const customerName =
      customerEmail ??
      (typeof row.phone_number === "string" && row.phone_number.trim()
        ? row.phone_number
        : customerId);

    result.processed += 1;

    try {
      const statement = await buildMonthlyCustomerStatement({
        customerId,
        year,
        month,
        accountCode,
        currency,
        customerName,
        customerEmail,
        db,
      });

      let filePath: string | undefined;
      let outputStream: Writable;

      if (options.createOutputStream) {
        outputStream = options.createOutputStream(statement);
      } else if (options.outputDir) {
        const paddedMonth = String(month).padStart(2, "0");
        filePath = path.join(
          options.outputDir,
          `statement-${customerId}-${year}-${paddedMonth}.pdf`,
        );
        outputStream = fs.createWriteStream(filePath);
      } else {
        outputStream = createDiscardWritable();
      }

      const { verificationHash, pageCount } = await streamCustomerStatementPDF(
        statement,
        outputStream,
      );

      if (sendEmails && customerEmail) {
        await emailService.sendEmail({
          to: customerEmail,
          templateId:
            process.env.SENDGRID_MONTHLY_STATEMENT_TEMPLATE_ID ||
            "d-generic-monthly-statement",
          dynamicTemplateData: {
            month: new Date(Date.UTC(year, month - 1, 1)).toLocaleString(
              "en-US",
              { month: "long", timeZone: "UTC" },
            ),
            year,
            customerName,
            statementId: statement.statementId,
            openingBalance: statement.summary.openingBalance.toFixed(2),
            closingBalance: statement.summary.closingBalance.toFixed(2),
            totalFees: statement.summary.totalFees.toFixed(2),
            verificationHash,
          },
        });
      }

      result.succeeded += 1;
      result.statements.push({
        customerId,
        statementId: statement.statementId,
        verificationHash,
        openingBalance: statement.summary.openingBalance,
        closingBalance: statement.summary.closingBalance,
        totalFees: statement.summary.totalFees,
        pageCount,
        filePath,
      });

      logger.info(
        {
          customerId,
          statementId: statement.statementId,
          verificationHash,
          pageCount,
        },
        `Generated monthly PDF statement for customer ${customerId}`,
      );
    } catch (customerErr) {
      result.failed += 1;
      logger.error(
        customerErr,
        `Failed to generate monthly statement for customer ${customerId}`,
      );
    }
  }

  return result;
}

/**
 * Registers a cron schedule for the monthly customer statement job
 * (defaults to 1st of every month at 01:00 UTC).
 */
export function scheduleMonthlyCustomerStatementJob(
  cronExpression: string = process.env.MONTHLY_STATEMENT_CRON || "0 1 1 * *",
  options: MonthlyCustomerStatementJobOptions = {},
): ScheduledTask {
  return cron.schedule(
    cronExpression,
    () => {
      void runMonthlyCustomerStatementJob(options);
    },
    { timezone: "UTC" },
  );
}
