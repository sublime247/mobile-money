/**
 * Daily PnL aggregation job.
 *
 * Computes realized PnL for a UTC calendar day by pulling three revenue/cost
 * buckets from the double-entry ledger and the transactions table:
 *
 *  1. Platform fee revenue
 *     SUM of credit amounts on ledger accounts 4100 (deposit fee) and 4200
 *     (withdrawal fee) for entries dated `date`.
 *
 *  2. FX conversion spread
 *     SUM of credit amounts on ledger account 4300 (FX spread revenue) for
 *     entries dated `date`.  When account 4300 has no entries the column
 *     defaults to 0 so the query is always safe.
 *
 *  3. Stellar base fees (cost)
 *     SUM of debit amounts on ledger account 5100 (Stellar network fees) for
 *     entries dated `date`.
 *
 * PnL  =  fee_revenue + fx_spread_revenue  −  stellar_base_fees
 *
 * The result is upserted into `daily_pnl_snapshots` so the job is idempotent:
 * re-running it for the same date overwrites the previous values, which is
 * useful when back-dated ledger entries land after the initial run.
 */

import { pool } from "../config/database";
import logger from "../utils/logger";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface DailyPnlResult {
  date: string;
  /** Credits on fee revenue accounts (4100 + 4200). In ledger currency units. */
  feeRevenue: number;
  /** Credits on FX spread account (4300). In ledger currency units. */
  fxSpreadRevenue: number;
  /** Debits on Stellar fee expense account (5100). In ledger currency units. */
  stellarBaseFees: number;
  /** feeRevenue + fxSpreadRevenue − stellarBaseFees */
  pnl: number;
  /** Whether this result overwrote a prior row for the same date. */
  wasUpsert: boolean;
}

// ── Ledger account codes ──────────────────────────────────────────────────────

const FEE_REVENUE_ACCOUNTS = ["4100", "4200"]; // deposit fee, withdrawal fee
const FX_SPREAD_ACCOUNT = "4300";              // FX conversion spread
const STELLAR_FEE_ACCOUNT = "5100";            // Stellar network fee expense

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Calculate and persist the daily PnL for `date` (YYYY-MM-DD, UTC).
 * Defaults to yesterday when omitted so the scheduled midnight run always
 * covers the just-completed day.
 */
export async function runDailyPnlJob(
  date?: string,
): Promise<DailyPnlResult> {
  const targetDate =
    date ??
    (() => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - 1);
      return d.toISOString().slice(0, 10);
    })();

  logger.info("[pnl] Computing daily PnL", { date: targetDate });

  // ── 1. Fee revenue (accounts 4100 + 4200) ────────────────────────────────
  const feeResult = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(le.credit_amount), 0)::text AS total
       FROM ledger_entries le
       JOIN accounts a ON a.id = le.account_id
      WHERE a.code = ANY($1::text[])
        AND le.entry_date = $2::date`,
    [FEE_REVENUE_ACCOUNTS, targetDate],
  );
  const feeRevenue = parseFloat(feeResult.rows[0]?.total ?? "0");

  // ── 2. FX spread revenue (account 4300) ───────────────────────────────────
  const fxResult = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(le.credit_amount), 0)::text AS total
       FROM ledger_entries le
       JOIN accounts a ON a.id = le.account_id
      WHERE a.code = $1
        AND le.entry_date = $2::date`,
    [FX_SPREAD_ACCOUNT, targetDate],
  );
  const fxSpreadRevenue = parseFloat(fxResult.rows[0]?.total ?? "0");

  // ── 3. Stellar base fees (account 5100) ───────────────────────────────────
  const stellarResult = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(le.debit_amount), 0)::text AS total
       FROM ledger_entries le
       JOIN accounts a ON a.id = le.account_id
      WHERE a.code = $1
        AND le.entry_date = $2::date`,
    [STELLAR_FEE_ACCOUNT, targetDate],
  );
  const stellarBaseFees = parseFloat(stellarResult.rows[0]?.total ?? "0");

  // ── Totals ────────────────────────────────────────────────────────────────
  const pnl = feeRevenue + fxSpreadRevenue - stellarBaseFees;

  // ── Upsert into daily_pnl_snapshots ───────────────────────────────────────
  const upsertResult = await pool.query<{ xmax: string }>(
    `INSERT INTO daily_pnl_snapshots
       (report_date, fee_revenue, fx_spread_revenue, stellar_base_fees, pnl)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (report_date)
     DO UPDATE SET
       fee_revenue        = EXCLUDED.fee_revenue,
       fx_spread_revenue  = EXCLUDED.fx_spread_revenue,
       stellar_base_fees  = EXCLUDED.stellar_base_fees,
       pnl                = EXCLUDED.pnl,
       updated_at         = NOW()
     RETURNING xmax::text`,
    [targetDate, feeRevenue, fxSpreadRevenue, stellarBaseFees, pnl],
  );

  // xmax != 0 means the row already existed and was updated (upsert path).
  const wasUpsert = parseInt(upsertResult.rows[0]?.xmax ?? "0", 10) !== 0;

  const result: DailyPnlResult = {
    date: targetDate,
    feeRevenue,
    fxSpreadRevenue,
    stellarBaseFees,
    pnl,
    wasUpsert,
  };

  logger.info("[pnl] Daily PnL computed", result);
  return result;
}
