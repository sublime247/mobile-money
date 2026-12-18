const mockPoolQuery = jest.fn();
const mockExpireStaleQuotes = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerDebug = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();

jest.mock("../../src/config/database", () => ({
  pool: { query: (...args: unknown[]) => mockPoolQuery(...args) },
}));

jest.mock("../../src/services/sep38/quoteService", () => ({
  expireStaleQuotes: (...args: unknown[]) => mockExpireStaleQuotes(...args),
}));

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: {
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    debug: (...args: unknown[]) => mockLoggerDebug(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

import {
  DEFAULT_QUOTE_PURGE_BATCH_SIZE,
  DEFAULT_QUOTE_PURGE_RETENTION_DAYS,
  purgeExpiredUnexecutedQuotes,
  runQuoteExpirationJob,
  runQuotePurgeJob,
} from "../../src/jobs/quoteExpirationJob";

interface MockQuoteRow {
  id: string;
  status: "active" | "pending_execution" | "executed" | "cancelled" | "expired";
  expires_at: Date;
}

describe("quoteExpirationJob (#2656)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SEP38_QUOTE_PURGE_BATCH_SIZE;
    delete process.env.SEP38_QUOTE_PURGE_RETENTION_DAYS;
  });

  it("uses default retention of 30 days and batch size of 1000 with reference guards", async () => {
    mockPoolQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

    let clock = 1_000;
    const result = await purgeExpiredUnexecutedQuotes({
      nowMs: () => {
        const current = clock;
        clock += 42;
        return current;
      },
    });

    expect(result).toEqual({
      totalPurged: 0,
      batchesProcessed: 1,
      retentionDays: DEFAULT_QUOTE_PURGE_RETENTION_DAYS,
      batchSize: DEFAULT_QUOTE_PURGE_BATCH_SIZE,
      durationMs: 42,
    });

    expect(mockPoolQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockPoolQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("q.status <> 'executed'");
    expect(sql).toContain("expires_at < NOW() - ($1::int * INTERVAL '1 day')");
    expect(sql).toContain("FROM transactions t");
    expect(sql).toContain("FROM sep31_transactions s");
    expect(sql).toContain("LIMIT $2");
    expect(params).toEqual([30, 1000]);

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        totalPurged: 0,
        batchesProcessed: 1,
        retentionDays: 30,
        batchSize: 1000,
        durationMs: 42,
      }),
      expect.stringContaining("Completed stale unexecuted SEP-38 quote purge"),
    );
  });

  it("preserves executed quotes, recent quotes, and quotes referenced by transactions or sep31_transactions", async () => {
    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000);

    const quotes: MockQuoteRow[] = [
      { id: "q-old-expired-1", status: "expired", expires_at: daysAgo(45) },
      { id: "q-old-cancelled-2", status: "cancelled", expires_at: daysAgo(60) },
      { id: "q-old-executed", status: "executed", expires_at: daysAgo(90) },
      { id: "q-recent-expired", status: "expired", expires_at: daysAgo(10) },
      { id: "q-ref-tx", status: "expired", expires_at: daysAgo(50) },
      { id: "q-ref-sep31", status: "expired", expires_at: daysAgo(50) },
    ];
    const txQuoteIds = new Set(["q-ref-tx"]);
    const sep31QuoteIds = new Set(["q-ref-sep31"]);

    const simulatedQuery = jest.fn(async (_sql: string, params?: unknown[]) => {
      const [retentionDays, limit] = params as [number, number];
      const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;

      const eligible = quotes
        .filter(
          (q) =>
            q.status !== "executed" &&
            q.expires_at.getTime() < cutoff &&
            !txQuoteIds.has(q.id) &&
            !sep31QuoteIds.has(q.id),
        )
        .sort((a, b) => a.expires_at.getTime() - b.expires_at.getTime())
        .slice(0, limit);

      const deletedIds = new Set(eligible.map((q) => q.id));
      for (let i = quotes.length - 1; i >= 0; i--) {
        if (deletedIds.has(quotes[i].id)) {
          quotes.splice(i, 1);
        }
      }

      return { rowCount: eligible.length, rows: eligible.map((q) => ({ id: q.id })) };
    });

    const result = await purgeExpiredUnexecutedQuotes({
      batchSize: 1000,
      retentionDays: 30,
      query: simulatedQuery,
    });

    expect(result.totalPurged).toBe(2);
    expect(result.batchesProcessed).toBe(1);
    expect(quotes.map((q) => q.id)).toEqual([
      "q-old-executed",
      "q-recent-expired",
      "q-ref-tx",
      "q-ref-sep31",
    ]);
  });

  it("purges in multiple batches respecting batch size limit and stops on partial batch", async () => {
    mockPoolQuery
      .mockResolvedValueOnce({ rowCount: 1000, rows: [] })
      .mockResolvedValueOnce({ rowCount: 1000, rows: [] })
      .mockResolvedValueOnce({ rowCount: 250, rows: [] });

    const result = await purgeExpiredUnexecutedQuotes({ batchSize: 1000 });

    expect(mockPoolQuery).toHaveBeenCalledTimes(3);
    expect(result.totalPurged).toBe(2250);
    expect(result.batchesProcessed).toBe(3);
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        totalPurged: 2250,
        batchesProcessed: 3,
      }),
      expect.any(String),
    );
  });

  it("stops when maxBatches cap is reached", async () => {
    mockPoolQuery
      .mockResolvedValueOnce({ rowCount: 500, rows: [] })
      .mockResolvedValueOnce({ rowCount: 500, rows: [] });

    const result = await purgeExpiredUnexecutedQuotes({
      batchSize: 500,
      maxBatches: 2,
    });

    expect(mockPoolQuery).toHaveBeenCalledTimes(2);
    expect(result.totalPurged).toBe(1000);
    expect(result.batchesProcessed).toBe(2);
  });

  it("falls back gracefully when sep31_transactions table does not exist (42P01)", async () => {
    const missingTableErr = Object.assign(
      new Error('relation "sep31_transactions" does not exist'),
      { code: "42P01" },
    );

    mockPoolQuery
      .mockRejectedValueOnce(missingTableErr)
      .mockResolvedValueOnce({ rowCount: 15, rows: [] });

    const result = await purgeExpiredUnexecutedQuotes();

    expect(result.totalPurged).toBe(15);
    expect(result.batchesProcessed).toBe(1);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("sep31_transactions"),
    );
    const [fallbackSql] = mockPoolQuery.mock.calls[1] as [string];
    expect(fallbackSql).toContain("FROM transactions t");
    expect(fallbackSql).not.toContain("FROM sep31_transactions s");
  });

  it("rejects invalid batchSize or retentionDays", async () => {
    await expect(
      purgeExpiredUnexecutedQuotes({ batchSize: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      purgeExpiredUnexecutedQuotes({ retentionDays: -5 }),
    ).rejects.toThrow(RangeError);
    await expect(
      purgeExpiredUnexecutedQuotes({ maxBatches: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it("runQuotePurgeJob logs and rethrows unexpected database errors", async () => {
    mockPoolQuery.mockRejectedValueOnce(new Error("connection reset"));

    await expect(runQuotePurgeJob()).rejects.toThrow("connection reset");
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      expect.stringContaining("Error occurred while purging"),
    );
  });

  it("runQuoteExpirationJob continues to sweep active expired quotes", async () => {
    mockExpireStaleQuotes.mockResolvedValueOnce(4);

    await runQuoteExpirationJob();

    expect(mockExpireStaleQuotes).toHaveBeenCalledTimes(1);
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { expiredCount: 4 },
      expect.stringContaining("Successfully swept expired SEP-38 quotes"),
    );
  });
});
