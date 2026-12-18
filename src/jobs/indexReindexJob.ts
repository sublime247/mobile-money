import logger from "../utils/logger";
import { pool } from "../config/database";
import {
  APP_MAINTENANCE_MODE,
  INDEX_REINDEX_JOB_ENABLED,
  INDEX_REINDEX_MAX_ACTIVE_CONNECTIONS,
  INDEX_REINDEX_MIN_SIZE_MB,
} from "../config/env";
import {
  CORE_HIGH_WRITE_TABLES,
  INDEX_BLOAT_STATS_QUERY,
  IndexBloatEstimate,
  IndexBloatStatsRow,
  formatBloatCandidate,
  isWithinPeakHours,
  parsePeakHours,
  selectBloatedIndexes,
} from "../utils/indexBloat";

/** Default share of wasted space at which an index is reindexed. */
export const DEFAULT_BLOAT_THRESHOLD = 0.3;
/** Default peak-traffic window (UTC, end exclusive) during which REINDEX is skipped. */
export const DEFAULT_PEAK_HOURS = "07-21";

export interface IndexReindexOptions {
  /** Print candidate indexes and their bloat ratio without running REINDEX. */
  dryRun?: boolean;
  /** Run REINDEX even during peak traffic hours. */
  force?: boolean;
  /** Bloat ratio (0..1) at or above which an index is a candidate. */
  bloatThreshold?: number;
  /** Peak-hours window "HH-HH" in UTC. */
  peakHours?: string;
  /** Tables to inspect; defaults to the core high-write tables. */
  tables?: readonly string[];
  /** Clock override for tests. */
  now?: Date;
}

export interface IndexReindexResult {
  status:
    | "disabled"
    | "maintenance"
    | "replica"
    | "busy"
    | "peak_hours"
    | "no_candidates"
    | "dry_run"
    | "completed";
  candidates: IndexBloatEstimate[];
  reindexed: string[];
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function resolveThreshold(value: number | undefined): number {
  const fromEnv = process.env.INDEX_REINDEX_BLOAT_THRESHOLD;
  const threshold =
    value ?? (fromEnv ? Number(fromEnv) : DEFAULT_BLOAT_THRESHOLD);
  if (!(threshold > 0 && threshold < 1)) {
    throw new Error(
      `Index bloat threshold must be between 0 and 1 (exclusive), got ${threshold}`,
    );
  }
  return threshold;
}

async function isPrimaryDatabase(): Promise<boolean> {
  const result = await pool.query<{ pg_is_in_recovery: boolean }>(
    "SELECT pg_is_in_recovery() AS pg_is_in_recovery",
  );
  return !result.rows[0]?.pg_is_in_recovery;
}

async function getActiveConnectionCount(): Promise<number> {
  const result = await pool.query<{ active_connections: string }>(
    `SELECT count(*) AS active_connections
     FROM pg_stat_activity
     WHERE datname = current_database()
       AND state = 'active'
       AND pid <> pg_backend_pid()`,
  );

  return parseInt(result.rows[0]?.active_connections || "0", 10);
}

/**
 * Queries pg_stat_user_indexes (joined with pg_stats / pg_stat_user_tables)
 * for the core high-write tables and returns indexes whose estimated bloat
 * meets `threshold`, worst first.
 */
export async function findBloatedIndexes(
  threshold: number,
  tables: readonly string[] = CORE_HIGH_WRITE_TABLES,
): Promise<IndexBloatEstimate[]> {
  const result = await pool.query<IndexBloatStatsRow>(INDEX_BLOAT_STATS_QUERY, [
    [...tables],
    INDEX_REINDEX_MIN_SIZE_MB * 1024 * 1024,
  ]);
  return selectBloatedIndexes(result.rows, threshold);
}

export async function runIndexReindexJob(
  options: IndexReindexOptions = {},
): Promise<IndexReindexResult> {
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const result: IndexReindexResult = {
    status: "completed",
    candidates: [],
    reindexed: [],
  };

  console.info(
    `[index-reindex] Starting index reindex maintenance job${dryRun ? " (dry run)" : ""}`,
  );

  if (!INDEX_REINDEX_JOB_ENABLED && !dryRun) {
    console.info(
      "[index-reindex] Skipping because INDEX_REINDEX_JOB_ENABLED=false",
    );
    return { ...result, status: "disabled" };
  }

  if (APP_MAINTENANCE_MODE && !dryRun) {
    console.info(
      "[index-reindex] Skipping because application maintenance mode is active",
    );
    return { ...result, status: "maintenance" };
  }

  try {
    const threshold = resolveThreshold(options.bloatThreshold);

    if (!dryRun) {
      if (!(await isPrimaryDatabase())) {
        console.info(
          "[index-reindex] Skipping because this database is a replica",
        );
        return { ...result, status: "replica" };
      }

      const peakHoursValue =
        options.peakHours ??
        process.env.INDEX_REINDEX_PEAK_HOURS ??
        DEFAULT_PEAK_HOURS;
      const now = options.now ?? new Date();
      if (isWithinPeakHours(now, parsePeakHours(peakHoursValue))) {
        if (!force) {
          console.info(
            `[index-reindex] Skipping during peak traffic hours (${peakHoursValue} UTC); use --force to override`,
          );
          return { ...result, status: "peak_hours" };
        }
        console.info(
          `[index-reindex] Peak traffic hours (${peakHoursValue} UTC) overridden by --force`,
        );
      }

      const activeConnections = await getActiveConnectionCount();
      if (activeConnections > INDEX_REINDEX_MAX_ACTIVE_CONNECTIONS) {
        console.info(
          `[index-reindex] Skipping due to active connections: ${activeConnections} > ${INDEX_REINDEX_MAX_ACTIVE_CONNECTIONS}`,
        );
        return { ...result, status: "busy" };
      }
    }

    const candidates = await findBloatedIndexes(
      threshold,
      options.tables ?? CORE_HIGH_WRITE_TABLES,
    );
    result.candidates = candidates;

    if (candidates.length === 0) {
      console.info(
        `[index-reindex] No indexes above ${(threshold * 100).toFixed(0)}% estimated bloat`,
      );
      return { ...result, status: "no_candidates" };
    }

    console.info(
      `[index-reindex] Found ${candidates.length} candidate index(es) at or above ${(threshold * 100).toFixed(0)}% estimated bloat`,
    );

    if (dryRun) {
      for (const candidate of candidates) {
        console.info(`[index-reindex] [dry-run] ${formatBloatCandidate(candidate)}`);
      }
      console.info("[index-reindex] Dry run: no REINDEX statements executed");
      return { ...result, status: "dry_run" };
    }

    for (const index of candidates) {
      const qualifiedIndexName = `${quoteIdentifier(index.schemaname)}.${quoteIdentifier(
        index.indexname,
      )}`;
      console.info(`[index-reindex] Reindexing ${formatBloatCandidate(index)}`);
      await pool.query(`REINDEX INDEX CONCURRENTLY ${qualifiedIndexName};`);
      result.reindexed.push(qualifiedIndexName);
    }

    console.info("[index-reindex] Completed reindex maintenance job");
    return result;
  } catch (error) {
    logger.error(
      "[index-reindex] Failed to complete reindex maintenance:",
      error,
    );
    throw error;
  }
}
