/**
 * Index bloat estimation helpers (issue #2665).
 *
 * Pure functions and SQL text only: no database pool is imported here, so the
 * same helpers can be shared by the scheduled reindex job
 * (`src/jobs/indexReindexJob.ts`) and the standalone audit script
 * (`scripts/audit-indexes.ts`), which opens its own connection.
 *
 * The estimate follows the usual statistics-based B-tree approach: from
 * `pg_class.reltuples` and the average width of the indexed columns in
 * `pg_stats`, compute how many pages a freshly built index would need, and
 * compare that with the index's actual size. It is an estimate — it needs
 * reasonably fresh ANALYZE statistics — but it is cheap and needs no
 * extension (unlike `pgstattuple`).
 */

/** Core high-write tables whose indexes are checked for bloat. */
export const CORE_HIGH_WRITE_TABLES: readonly string[] = [
  "transactions",
  "outbox_events",
  "idempotency_keys",
  "audit_logs",
  "ledger_entries",
];

/** Raw row returned by {@link INDEX_BLOAT_STATS_QUERY}. */
export interface IndexBloatStatsRow {
  schemaname: string;
  tablename: string;
  indexname: string;
  size_bytes: string | number;
  idx_scan: string | number;
  reltuples: string | number;
  key_width: string | number | null;
  block_size: string | number;
  fillfactor: string | number | null;
  n_live_tup: string | number | null;
  n_dead_tup: string | number | null;
}

/** An index whose estimated bloat has been computed. */
export interface IndexBloatEstimate {
  schemaname: string;
  tablename: string;
  indexname: string;
  sizeBytes: number;
  expectedBytes: number;
  /** Fraction (0..1) of the index estimated to be wasted space. */
  bloatRatio: number;
  idxScan: number;
  /** Fraction (0..1) of dead tuples in the parent table. */
  tableDeadTupleRatio: number;
}

/**
 * Collects size, usage and statistics for the non-primary-key B-tree indexes
 * of the given tables, plus the parent table's live/dead tuple counts.
 *
 * Parameters:
 *   $1 — text[] of table names (see {@link CORE_HIGH_WRITE_TABLES})
 *   $2 — minimum index size in bytes
 */
export const INDEX_BLOAT_STATS_QUERY = `
  WITH idx AS (
    SELECT
      s.schemaname,
      s.relname AS tablename,
      s.indexrelname AS indexname,
      s.indexrelid,
      i.indrelid,
      i.indkey,
      pg_relation_size(s.indexrelid) AS size_bytes,
      COALESCE(s.idx_scan, 0) AS idx_scan,
      c.reltuples,
      (
        SELECT substring(opt FROM 'fillfactor=([0-9]+)')::int
        FROM unnest(c.reloptions) AS opt
        WHERE opt LIKE 'fillfactor=%'
      ) AS fillfactor
    FROM pg_stat_user_indexes s
    JOIN pg_index i ON i.indexrelid = s.indexrelid
    JOIN pg_class c ON c.oid = s.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    WHERE s.schemaname = 'public'
      AND s.relname = ANY($1::text[])
      AND am.amname = 'btree'
      AND NOT i.indisprimary
      AND i.indisvalid
      AND pg_relation_size(s.indexrelid) >= $2
  ),
  widths AS (
    SELECT idx.indexrelid, SUM(COALESCE(st.avg_width, 8)) AS key_width
    FROM idx
    JOIN pg_attribute a
      ON a.attrelid = idx.indrelid
     AND a.attnum = ANY(idx.indkey::int2[])
    LEFT JOIN pg_stats st
      ON st.schemaname = idx.schemaname
     AND st.tablename = idx.tablename
     AND st.attname = a.attname
    GROUP BY idx.indexrelid
  )
  SELECT
    idx.schemaname,
    idx.tablename,
    idx.indexname,
    idx.size_bytes,
    idx.idx_scan,
    idx.reltuples,
    w.key_width,
    current_setting('block_size')::int AS block_size,
    idx.fillfactor,
    t.n_live_tup,
    t.n_dead_tup
  FROM idx
  LEFT JOIN widths w ON w.indexrelid = idx.indexrelid
  LEFT JOIN pg_stat_user_tables t ON t.relid = idx.indrelid
  ORDER BY idx.size_bytes DESC
`;

const PAGE_HEADER_BYTES = 24;
const BTREE_SPECIAL_BYTES = 16;
const INDEX_TUPLE_HEADER_BYTES = 8;
const LINE_POINTER_BYTES = 4;
const DEFAULT_BTREE_FILLFACTOR = 90;
const DEFAULT_KEY_WIDTH = 8;

function toNumber(value: string | number | null | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function alignTo8(n: number): number {
  return Math.ceil(n / 8) * 8;
}

/**
 * Estimates the size a freshly built B-tree would have for `reltuples` rows.
 * Returns null when statistics are missing (never analyzed: reltuples < 0).
 */
export function estimateExpectedIndexBytes(params: {
  reltuples: number;
  keyWidth: number;
  blockSize: number;
  fillfactor?: number | null;
}): number | null {
  const { reltuples, blockSize } = params;
  if (!(reltuples >= 0) || !(blockSize > 0)) return null;

  const keyWidth = params.keyWidth > 0 ? params.keyWidth : DEFAULT_KEY_WIDTH;
  const fillfactor =
    params.fillfactor && params.fillfactor > 0
      ? params.fillfactor
      : DEFAULT_BTREE_FILLFACTOR;

  const tupleBytes =
    alignTo8(INDEX_TUPLE_HEADER_BYTES + keyWidth) + LINE_POINTER_BYTES;
  const usableBytesPerPage =
    ((blockSize - PAGE_HEADER_BYTES - BTREE_SPECIAL_BYTES) * fillfactor) / 100;

  // +1 for the B-tree metapage.
  const leafPages = Math.ceil((reltuples * tupleBytes) / usableBytesPerPage);
  return (leafPages + 1) * blockSize;
}

/** Bloat ratio in [0, 1): share of `actualBytes` beyond `expectedBytes`. */
export function computeBloatRatio(
  actualBytes: number,
  expectedBytes: number,
): number {
  if (!(actualBytes > 0) || expectedBytes >= actualBytes) return 0;
  return (actualBytes - Math.max(expectedBytes, 0)) / actualBytes;
}

/**
 * Converts a raw stats row into an estimate, or null when the table has no
 * usable statistics yet (so the index is never reindexed on a guess).
 */
export function estimateIndexBloat(
  row: IndexBloatStatsRow,
): IndexBloatEstimate | null {
  const sizeBytes = toNumber(row.size_bytes);
  const expectedBytes = estimateExpectedIndexBytes({
    reltuples: Number(row.reltuples),
    keyWidth: toNumber(row.key_width),
    blockSize: toNumber(row.block_size),
    fillfactor: row.fillfactor == null ? null : toNumber(row.fillfactor),
  });
  if (expectedBytes === null) return null;

  const live = toNumber(row.n_live_tup);
  const dead = toNumber(row.n_dead_tup);

  return {
    schemaname: row.schemaname,
    tablename: row.tablename,
    indexname: row.indexname,
    sizeBytes,
    expectedBytes,
    bloatRatio: computeBloatRatio(sizeBytes, expectedBytes),
    idxScan: toNumber(row.idx_scan),
    tableDeadTupleRatio: live + dead > 0 ? dead / (live + dead) : 0,
  };
}

/** Estimates every row and keeps those at or above `threshold`, worst first. */
export function selectBloatedIndexes(
  rows: IndexBloatStatsRow[],
  threshold: number,
): IndexBloatEstimate[] {
  return rows
    .map(estimateIndexBloat)
    .filter(
      (e): e is IndexBloatEstimate => e !== null && e.bloatRatio >= threshold,
    )
    .sort((a, b) => b.bloatRatio - a.bloatRatio);
}

/** One human-readable line per candidate, as printed by `--dry-run`. */
export function formatBloatCandidate(c: IndexBloatEstimate): string {
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(2);
  return (
    `${c.schemaname}.${c.indexname} on ${c.tablename}: ` +
    `bloat=${(c.bloatRatio * 100).toFixed(1)}% ` +
    `size=${mb(c.sizeBytes)}MB expected=${mb(c.expectedBytes)}MB ` +
    `scans=${c.idxScan} table_dead_tuples=${(c.tableDeadTupleRatio * 100).toFixed(1)}%`
  );
}

/**
 * Parses a peak-hours window "HH-HH" (UTC, end exclusive, may wrap past
 * midnight, e.g. "22-02"). Returns null for an empty or invalid value.
 */
export function parsePeakHours(
  value: string | undefined | null,
): { start: number; end: number } | null {
  if (!value) return null;
  const match = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(value);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > 23 || end > 24 || start === end) return null;
  return { start, end };
}

/** Whether `date` (UTC hour) falls in the peak-hours window. */
export function isWithinPeakHours(
  date: Date,
  window: { start: number; end: number } | null,
): boolean {
  if (!window) return false;
  const hour = date.getUTCHours();
  return window.start < window.end
    ? hour >= window.start && hour < window.end
    : hour >= window.start || hour < window.end;
}
