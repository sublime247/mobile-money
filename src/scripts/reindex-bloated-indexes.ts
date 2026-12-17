#!/usr/bin/env tsx
import { printError } from "./momo-cli";
/**
 * Automated Index Defragmentation Script (issue #2665)
 *
 * Estimates B-tree index bloat on the core high-write tables and runs
 * non-blocking `REINDEX INDEX CONCURRENTLY` on indexes whose estimated bloat
 * meets the threshold. REINDEX is skipped during peak traffic hours
 * (INDEX_REINDEX_PEAK_HOURS, UTC) unless --force is given.
 *
 * Usage:
 *   npm run reindex:bloated-indexes -- [--dry-run] [--force] [--threshold=0.3]
 *   tsx src/scripts/reindex-bloated-indexes.ts --dry-run
 *
 * Flags:
 *   --dry-run        Print candidate indexes and estimated bloat ratio only.
 *   --force          Run REINDEX even during peak traffic hours.
 *   --threshold=N    Bloat ratio (0..1) to act on; overrides
 *                    INDEX_REINDEX_BLOAT_THRESHOLD.
 */

import dotenv from "dotenv";
import { IndexReindexOptions, runIndexReindexJob } from "../jobs/indexReindexJob";

dotenv.config();

export function parseReindexArgs(argv: string[]): IndexReindexOptions {
  const options: IndexReindexOptions = {
    dryRun: argv.includes("--dry-run"),
    force: argv.includes("--force"),
  };

  const thresholdArg = argv.find((arg) => arg.startsWith("--threshold="));
  if (thresholdArg) {
    const value = Number(thresholdArg.slice("--threshold=".length));
    if (!(value > 0 && value < 1)) {
      throw new Error(
        `--threshold must be a number between 0 and 1, got "${thresholdArg}"`,
      );
    }
    options.bloatThreshold = value;
  }

  return options;
}

async function main() {
  const options = parseReindexArgs(process.argv.slice(2));

  console.log("================================================");
  console.log("🔧 Automated Index Defragmentation");
  console.log("================================================");
  console.log(`Started: ${new Date().toISOString()}`);
  console.log(`Mode: ${options.dryRun ? "dry run" : "execute"}${options.force ? " (forced)" : ""}`);
  console.log("");

  try {
    const result = await runIndexReindexJob(options);
    console.log("");
    console.log(
      `✅ Index maintenance script completed (status=${result.status}, candidates=${result.candidates.length}, reindexed=${result.reindexed.length})`,
    );
  } catch (error) {
    printError("❌ Index maintenance script failed:", error);
    process.exit(1);
  }
}

if (
  require.main === module ||
  process.argv[1]?.endsWith("reindex-bloated-indexes.ts")
) {
  void main();
}
