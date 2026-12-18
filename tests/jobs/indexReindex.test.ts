/**
 * Issue #2665 — bloated index detection and safe REINDEX CONCURRENTLY job.
 */
const mockQuery = jest.fn();

jest.mock("../../src/config/database", () => ({
  pool: { query: (...args: unknown[]) => mockQuery(...args) },
}));

jest.mock("../../src/config/env", () => ({
  APP_MAINTENANCE_MODE: false,
  INDEX_REINDEX_JOB_ENABLED: true,
  INDEX_REINDEX_MAX_ACTIVE_CONNECTIONS: 5,
  INDEX_REINDEX_MIN_SIZE_MB: 1,
}));

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("../../src/scripts/momo-cli", () => ({ printError: jest.fn() }));

import { runIndexReindexJob } from "../../src/jobs/indexReindexJob";
import { parseReindexArgs } from "../../src/scripts/reindex-bloated-indexes";
import {
  CORE_HIGH_WRITE_TABLES,
  IndexBloatStatsRow,
  computeBloatRatio,
  estimateExpectedIndexBytes,
  estimateIndexBloat,
  isWithinPeakHours,
  parsePeakHours,
  selectBloatedIndexes,
} from "../../src/utils/indexBloat";

const MB = 1024 * 1024;
const OFF_PEAK = new Date("2026-12-17T03:00:00Z");
const PEAK = new Date("2026-12-17T12:00:00Z");

/** pg_stat row for an index of `sizeMb` holding `reltuples` 8-byte keys. */
function statRow(
  indexname: string,
  sizeMb: number,
  overrides: Partial<IndexBloatStatsRow> = {},
): IndexBloatStatsRow {
  return {
    schemaname: "public",
    tablename: "transactions",
    indexname,
    size_bytes: String(sizeMb * MB),
    idx_scan: "42",
    reltuples: "100000",
    key_width: "8",
    block_size: "8192",
    fillfactor: null,
    n_live_tup: "100000",
    n_dead_tup: "25000",
    ...overrides,
  };
}

// 100k tuples * 20 bytes / 7336.8 usable bytes per page => 273 leaf pages
// + metapage = 274 pages = ~2.14 MB. A 10 MB index is ~79% bloated; a
// 2.2 MB index is ~3% bloated.
const BLOATED = statRow("idx_transactions_status_created_at", 10);
const HEALTHY = statRow("idx_transactions_phone_number", 2.2);

function mockStats(rows: IndexBloatStatsRow[]) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes("pg_is_in_recovery")) {
      return { rows: [{ pg_is_in_recovery: false }] };
    }
    if (sql.includes("pg_stat_activity")) {
      return { rows: [{ active_connections: "0" }] };
    }
    if (sql.includes("pg_stat_user_indexes")) return { rows };
    return { rows: [] };
  });
}

const reindexCalls = () =>
  mockQuery.mock.calls.filter(([sql]) =>
    String(sql).includes("REINDEX INDEX CONCURRENTLY"),
  );

describe("index bloat estimation", () => {
  it("estimates the size of a freshly built B-tree", () => {
    expect(
      estimateExpectedIndexBytes({
        reltuples: 100000,
        keyWidth: 8,
        blockSize: 8192,
      }),
    ).toBe(274 * 8192);
  });

  it("returns null when the table has never been analyzed", () => {
    expect(
      estimateIndexBloat(statRow("idx_unanalyzed", 50, { reltuples: "-1" })),
    ).toBeNull();
  });

  it("computes a bloat ratio clamped to zero for compact indexes", () => {
    expect(computeBloatRatio(100, 25)).toBeCloseTo(0.75);
    expect(computeBloatRatio(100, 150)).toBe(0);
    expect(computeBloatRatio(0, 10)).toBe(0);
  });

  it("keeps only indexes above threshold, worst first", () => {
    const worse = statRow("idx_transactions_created_id", 20);
    const selected = selectBloatedIndexes([HEALTHY, BLOATED, worse], 0.3);

    expect(selected.map((c) => c.indexname)).toEqual([
      "idx_transactions_created_id",
      "idx_transactions_status_created_at",
    ]);
    expect(selected[1].bloatRatio).toBeCloseTo(1 - (274 * 8192) / (10 * MB));
    expect(selected[1].tableDeadTupleRatio).toBeCloseTo(0.2);
  });

  it("parses peak-hour windows, including ones that wrap midnight", () => {
    expect(parsePeakHours("07-21")).toEqual({ start: 7, end: 21 });
    expect(parsePeakHours("")).toBeNull();
    expect(parsePeakHours("garbage")).toBeNull();

    const day = parsePeakHours("07-21");
    expect(isWithinPeakHours(PEAK, day)).toBe(true);
    expect(isWithinPeakHours(OFF_PEAK, day)).toBe(false);

    const night = parsePeakHours("22-04");
    expect(isWithinPeakHours(OFF_PEAK, night)).toBe(true);
    expect(isWithinPeakHours(PEAK, night)).toBe(false);
  });
});

describe("runIndexReindexJob", () => {
  let infoSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.INDEX_REINDEX_BLOAT_THRESHOLD;
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => infoSpy.mockRestore());

  const printed = () => infoSpy.mock.calls.map(([line]) => String(line));

  it("queries pg_stat_user_indexes for the core high-write tables", async () => {
    mockStats([]);

    await runIndexReindexJob({ now: OFF_PEAK, peakHours: "07-21" });

    const statsCall = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes("pg_stat_user_indexes"),
    );
    expect(statsCall).toBeDefined();
    expect(statsCall![0]).toContain("pg_stat_user_tables");
    expect(statsCall![1]).toEqual([[...CORE_HIGH_WRITE_TABLES], 1 * MB]);
  });

  it("dry run prints candidates with their bloat ratio and runs no REINDEX", async () => {
    mockStats([BLOATED, HEALTHY]);

    const result = await runIndexReindexJob({
      dryRun: true,
      now: PEAK,
      peakHours: "07-21",
    });

    expect(result.status).toBe("dry_run");
    expect(result.candidates.map((c) => c.indexname)).toEqual([
      "idx_transactions_status_created_at",
    ]);
    expect(reindexCalls()).toHaveLength(0);
    // A dry run is read-only, so it does not need the primary / load checks.
    expect(
      mockQuery.mock.calls.some(([sql]) =>
        String(sql).includes("pg_is_in_recovery"),
      ),
    ).toBe(false);

    const dryRunLines = printed().filter((l) => l.includes("[dry-run]"));
    expect(dryRunLines).toEqual([
      "[index-reindex] [dry-run] public.idx_transactions_status_created_at on transactions: " +
        "bloat=78.6% size=10.00MB expected=2.14MB scans=42 table_dead_tuples=20.0%",
    ]);
    expect(printed()).toContain(
      "[index-reindex] Dry run: no REINDEX statements executed",
    );
  });

  it("honours a custom threshold in dry run", async () => {
    mockStats([BLOATED]);

    const result = await runIndexReindexJob({
      dryRun: true,
      bloatThreshold: 0.9,
    });

    expect(result.status).toBe("no_candidates");
    expect(result.candidates).toHaveLength(0);
  });

  it("skips REINDEX during peak traffic hours", async () => {
    mockStats([BLOATED]);

    const result = await runIndexReindexJob({ now: PEAK, peakHours: "07-21" });

    expect(result.status).toBe("peak_hours");
    expect(reindexCalls()).toHaveLength(0);
    expect(printed().join("\n")).toContain(
      "Skipping during peak traffic hours",
    );
  });

  it("runs REINDEX during peak hours when forced", async () => {
    mockStats([BLOATED, HEALTHY]);

    const result = await runIndexReindexJob({
      now: PEAK,
      peakHours: "07-21",
      force: true,
    });

    expect(result.status).toBe("completed");
    expect(reindexCalls().map(([sql]) => sql)).toEqual([
      'REINDEX INDEX CONCURRENTLY "public"."idx_transactions_status_created_at";',
    ]);
  });

  it("reindexes bloated indexes off-peak without force", async () => {
    mockStats([BLOATED]);

    const result = await runIndexReindexJob({
      now: OFF_PEAK,
      peakHours: "07-21",
    });

    expect(result.reindexed).toEqual([
      '"public"."idx_transactions_status_created_at"',
    ]);
  });

  it("rejects an out-of-range threshold", async () => {
    mockStats([]);
    await expect(
      runIndexReindexJob({ dryRun: true, bloatThreshold: 1.5 }),
    ).rejects.toThrow(/between 0 and 1/);
  });
});

describe("parseReindexArgs", () => {
  it("parses --dry-run, --force and --threshold", () => {
    expect(
      parseReindexArgs(["--dry-run", "--force", "--threshold=0.45"]),
    ).toEqual({ dryRun: true, force: true, bloatThreshold: 0.45 });
    expect(parseReindexArgs([])).toEqual({ dryRun: false, force: false });
  });

  it("rejects an invalid threshold", () => {
    expect(() => parseReindexArgs(["--threshold=2"])).toThrow();
  });
});
