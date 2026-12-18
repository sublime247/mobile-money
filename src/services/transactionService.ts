import logger from "../utils/logger.js";
import {
  TransactionModel,
  TransactionStatus,
  TransactionListFilters,
  TransactionRow,
  Transaction,
  TRANSACTION_SELECT_COLUMNS,
  mapTransactionRow,
} from "../models/transaction.js";
import { queryRead, queryWrite } from "../config/database.js";
import { decodeCursor, encodeCursor } from "../utils/cursor.js";

export const KEYSET_MAX_LIMIT = 100;

export interface TransactionPageParams {
  limit?: number;
  /** Signed cursor: return rows newer than this position. */
  before?: string;
  /** Signed cursor: return rows older than this position. */
  after?: string;
  startDate?: string;
  endDate?: string;
  filters?: TransactionListFilters;
}

export interface TransactionPage {
  data: Transaction[];
  pagination: {
    limit: number;
    count: number;
    next_cursor: string | null;
    prev_cursor: string | null;
    has_next: boolean;
    has_prev: boolean;
  };
}

/**
 * `created_at` as Postgres renders it, with microseconds. The cursor must hold
 * this exact value: a JS Date would truncate to milliseconds.
 */
const CURSOR_TS_SQL = `to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS "__cursorTs"`;

export const MIN_WITHDRAWAL_AMOUNT = 1;

export class TransactionService {
  constructor(private txModel: TransactionModel) {}

  async findByUserId(userId: string) {
    return await this.txModel.findByUserId(userId);
  }

  // ============================================================================
  // KEYSET PAGINATION — issue #2663
  // Pages are ordered newest first by (created_at DESC, id DESC). Each page
  // seeks from a signed (created_at, id) cursor instead of using OFFSET, so
  // deep pages cost the same as the first and rows inserted while paging
  // never shift, skip or repeat older rows.
  // ============================================================================

  /**
   * @throws InvalidCursorError when `before`/`after` is malformed or tampered with.
   */
  async listTransactionsPage(params: TransactionPageParams): Promise<TransactionPage> {
    const limit = Math.min(
      Math.max(Math.trunc(params.limit ?? 20) || 20, 1),
      KEYSET_MAX_LIMIT,
    );
    const { before, after } = params;
    if (before !== undefined && after !== undefined) {
      throw new Error("Use either before or after cursor, not both");
    }
    const backward = before !== undefined;
    const cursor =
      before !== undefined ? decodeCursor(before) : after !== undefined ? decodeCursor(after) : null;

    const { whereSql, params: sqlParams } = this.txModel.buildListWhere(
      params.startDate,
      params.endDate,
      params.filters ?? {},
    );
    const values: unknown[] = [...sqlParams];
    let seek = "";
    if (cursor) {
      values.push(cursor.createdAt, cursor.id);
      seek = ` AND (created_at, id) ${backward ? ">" : "<"} ($${values.length - 1}::timestamp, $${values.length})`;
    }
    values.push(limit + 1);
    const order = backward ? "ASC" : "DESC";

    const result = await queryRead<TransactionRow & { __cursorTs: string }>(
      `SELECT ${TRANSACTION_SELECT_COLUMNS}, ${CURSOR_TS_SQL}
         FROM transactions
        WHERE ${whereSql}${seek}
        ORDER BY created_at ${order}, id ${order}
        LIMIT $${values.length}`,
      values,
    );

    const hasMore = result.rows.length > limit;
    const rows = result.rows.slice(0, limit);
    if (backward) rows.reverse(); // always return newest first

    const cursorOf = (row: { __cursorTs: string; id: string }) =>
      encodeCursor({ createdAt: row.__cursorTs, id: String(row.id) });
    const first = rows[0];
    const last = rows[rows.length - 1];

    // Going forward, older rows remain when the page over-fetched; newer rows
    // exist whenever we started from a cursor. Backward is the mirror image.
    const hasNext = backward ? true : hasMore;
    const hasPrev = backward ? hasMore : cursor !== null;

    return {
      data: rows
        .map((row) => {
          const { __cursorTs: _ts, ...rest } = row;
          return mapTransactionRow(rest as TransactionRow);
        })
        .filter((tx): tx is Transaction => tx !== null),
      pagination: {
        limit,
        count: rows.length,
        next_cursor: hasNext ? (last ? cursorOf(last) : (before ?? null)) : null,
        prev_cursor: hasPrev ? (first ? cursorOf(first) : (after ?? null)) : null,
        has_next: hasNext,
        has_prev: hasPrev,
      },
    };
  }

  // ============================================================================
  // WITHDRAWAL LOGIC
  // ============================================================================
  async withdraw(payload: {
    userId: string;
    amount: number;
    currency: string;
    [key: string]: any;
  }) {
    // Enforce a strict minimum of $1 to prevent micro-transaction gas/fee losses.
    if (payload.amount < 1) {
      throw new Error("Amount too small");
    }

    // TODO: Proceed with the rest of the withdrawal logic using this.txModel
    // e.g., return await this.txModel.createTransaction({ ...payload, type: 'WITHDRAWAL' });
  }

  // ============================================================================
  // TRANSACTION HOLD — issue #2470
  // Places a transaction on compliance hold for officer review when AML
  // smurfing_velocity or structuring rules are triggered.
  // ============================================================================

  /**
   * Place a transaction on compliance hold.
   *
   * Sets the transaction status to `review` and records the AML alert ID
   * and reason in the metadata for the compliance officer's queue.
   *
   * @param transactionId   UUID of the transaction to hold
   * @param alertId         AML alert ID that triggered the hold
   * @param reason          Human-readable reason for the hold
   */
  async holdForComplianceReview(
    transactionId: string,
    alertId: string,
    reason: string,
  ): Promise<void> {
    logger.warn(
      { transactionId, alertId, reason },
      "[transactionService] Placing transaction on compliance hold",
    );

    await queryWrite(
      `UPDATE transactions
          SET status     = $1,
              admin_notes = COALESCE(admin_notes || E'\n', '') || $2,
              updated_at  = NOW()
        WHERE id = $3
          AND status NOT IN ('completed', 'cancelled', 'reversed', 'clawed_back')`,
      [
        TransactionStatus.Review,
        `[AML HOLD] alertId=${alertId} reason=${reason}`,
        transactionId,
      ],
    );
  }

  /**
   * Release a compliance hold, returning the transaction to `pending`.
   * Should only be called by a compliance officer after review.
   *
   * @param transactionId   UUID of the transaction
   * @param reviewedBy      Officer's user ID
   * @param notes           Review notes
   */
  async releaseComplianceHold(
    transactionId: string,
    reviewedBy: string,
    notes: string,
  ): Promise<void> {
    logger.info(
      { transactionId, reviewedBy },
      "[transactionService] Releasing compliance hold",
    );

    await queryWrite(
      `UPDATE transactions
          SET status     = $1,
              admin_notes = COALESCE(admin_notes || E'\n', '') || $2,
              updated_at  = NOW()
        WHERE id = $3
          AND status = $4`,
      [
        TransactionStatus.Pending,
        `[AML RELEASE] reviewedBy=${reviewedBy} notes=${notes}`,
        transactionId,
        TransactionStatus.Review,
      ],
    );
  }
}
