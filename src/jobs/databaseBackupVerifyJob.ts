import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { execFile } from "child_process";
import { promisify } from "util";
import logger from "../utils/logger";
import {
  listBackups,
  getBackupMetadata,
  validateBackupIntegrity,
  verifyDataSafety,
} from "../services/backupService";
import { backupVerifyLastSuccessTimestamp } from "../utils/metrics";

const execFileAsync = promisify(execFile);

/** Core tables asserted readable after restoring into the isolated verification database. */
export const CORE_VERIFICATION_TABLES = [
  "users",
  "transactions",
  "ledger_entries",
] as const;

export interface ArchiveVerificationResult {
  valid: boolean;
  checksum: string;
  checksumVerified: boolean;
  isGzip: boolean;
  gzipVerified: boolean;
  uncompressedBytes?: number;
  error?: string;
}

export interface RestoreSmokeTestOptions {
  backupFilePath?: string;
  expectedChecksum?: string;
  requiredTables?: readonly string[];
  scriptPath?: string;
}

export interface RestoreSmokeTestResult {
  passed: boolean;
  tablesVerified: string[];
  stdout?: string;
  stderr?: string;
}

export interface DatabaseBackupVerifyJobOptions {
  /** Optional local backup archive path to verify before running restore smoke test. */
  backupFilePath?: string;
  /** Expected SHA-256 checksum for local backupFilePath. */
  expectedChecksum?: string;
  /** Core tables to assert readable during restore smoke test. */
  requiredTables?: readonly string[];
  /** Run isolated restore smoke test script (defaults to true when enabled). */
  runRestoreTest?: boolean;
  /** Injectable restore smoke test runner for unit testing. */
  restoreRunner?: (
    opts: RestoreSmokeTestOptions,
  ) => Promise<RestoreSmokeTestResult>;
  /** Injectable clock (returns Unix seconds) for deterministic metric assertions. */
  nowSeconds?: () => number;
}

export interface DatabaseBackupVerifyJobResult {
  backupId: string;
  checksumVerified: boolean;
  gzipVerified: boolean;
  restoreVerified: boolean;
  tablesVerified: string[];
  completedAtUnix: number;
}

/**
 * Verifies a backup archive's SHA-256 checksum and gzip integrity BEFORE
 * attempting a PostgreSQL restore. Detects truncated, tampered, or corrupted
 * gzip archives early so restore containers are never fed broken dumps.
 */
export async function verifyBackupArchiveIntegrity(
  filePath: string,
  expectedChecksum?: string,
): Promise<ArchiveVerificationResult> {
  if (!fs.existsSync(filePath)) {
    return {
      valid: false,
      checksum: "",
      checksumVerified: false,
      isGzip: false,
      gzipVerified: false,
      error: `Backup file not found: ${filePath}`,
    };
  }

  const rawBuffer = await fs.promises.readFile(filePath);
  if (rawBuffer.length === 0) {
    return {
      valid: false,
      checksum: "",
      checksumVerified: false,
      isGzip: filePath.endsWith(".gz"),
      gzipVerified: false,
      error: "Backup archive is empty",
    };
  }

  const actualChecksum = crypto
    .createHash("sha256")
    .update(rawBuffer)
    .digest("hex");

  let checksumVerified = false;
  if (expectedChecksum !== undefined && expectedChecksum !== "") {
    if (actualChecksum !== expectedChecksum.toLowerCase()) {
      return {
        valid: false,
        checksum: actualChecksum,
        checksumVerified: false,
        isGzip: false,
        gzipVerified: false,
        error: `Checksum mismatch: expected ${expectedChecksum}, got ${actualChecksum}`,
      };
    }
    checksumVerified = true;
  }

  const hasGzipMagic =
    rawBuffer.length >= 2 && rawBuffer[0] === 0x1f && rawBuffer[1] === 0x8b;
  const isGzip = filePath.endsWith(".gz") || hasGzipMagic;

  if (isGzip) {
    try {
      const decompressed = zlib.gunzipSync(rawBuffer);
      if (decompressed.length === 0) {
        return {
          valid: false,
          checksum: actualChecksum,
          checksumVerified,
          isGzip: true,
          gzipVerified: false,
          error: "Corrupted gzip archive: decompressed payload is empty",
        };
      }
      return {
        valid: true,
        checksum: actualChecksum,
        checksumVerified,
        isGzip: true,
        gzipVerified: true,
        uncompressedBytes: decompressed.length,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        valid: false,
        checksum: actualChecksum,
        checksumVerified,
        isGzip: true,
        gzipVerified: false,
        error: `Corrupted gzip archive: ${message}`,
      };
    }
  }

  return {
    valid: true,
    checksum: actualChecksum,
    checksumVerified,
    isGzip: false,
    gzipVerified: true,
    uncompressedBytes: rawBuffer.length,
  };
}

/**
 * Executes `scripts/backup-restore-test.sh` to restore a backup into an
 * isolated PostgreSQL container and assert core tables are readable.
 */
export async function runRestoreSmokeTest(
  options: RestoreSmokeTestOptions = {},
): Promise<RestoreSmokeTestResult> {
  const requiredTables = [
    ...(options.requiredTables ?? CORE_VERIFICATION_TABLES),
  ];
  const scriptPath =
    options.scriptPath ??
    path.resolve(__dirname, "../../scripts/backup-restore-test.sh");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RESTORE_TEST_REQUIRED_TABLES: requiredTables.join(" "),
  };
  if (options.backupFilePath) {
    env.BACKUP_FILE = options.backupFilePath;
  }
  if (options.expectedChecksum) {
    env.BACKUP_CHECKSUM = options.expectedChecksum;
  }

  const { stdout, stderr } = await execFileAsync("bash", [scriptPath], {
    env,
    maxBuffer: 10 * 1024 * 1024,
  });

  return {
    passed: true,
    tablesVerified: requiredTables,
    stdout,
    stderr,
  };
}

/**
 * Scheduled Database Backup Verification Job (#2655)
 *
 * 1. Verifies backup availability & S3 checksum/decryption integrity (or local
 *    archive checksum + gzip integrity when `backupFilePath` is provided).
 * 2. Restores into an isolated verification database and asserts core tables
 *    (`users`, `transactions`, `ledger_entries`) are readable.
 * 3. Emits `backup_verify_last_success_timestamp` gauge metric on completion.
 */
export async function runDatabaseBackupVerifyJob(
  options: DatabaseBackupVerifyJobOptions = {},
): Promise<DatabaseBackupVerifyJobResult | undefined> {
  const requiredTables = [
    ...(options.requiredTables ?? CORE_VERIFICATION_TABLES),
  ];
  const backupFilePath = options.backupFilePath ?? process.env.BACKUP_FILE;
  const shouldRunRestore =
    options.runRestoreTest ??
    process.env.BACKUP_VERIFY_RUN_RESTORE_TEST !== "false";

  logger.info(
    { backupFilePath: backupFilePath || "s3-latest", requiredTables },
    "[backup-verify-job] Starting scheduled database backup verification",
  );

  try {
    let backupId = "local-backup";
    let checksumVerified = false;
    let gzipVerified = true;

    if (backupFilePath) {
      backupId = path.basename(backupFilePath);
      const archiveCheck = await verifyBackupArchiveIntegrity(
        backupFilePath,
        options.expectedChecksum ?? process.env.BACKUP_CHECKSUM,
      );
      if (!archiveCheck.valid) {
        throw new Error(
          `Backup archive integrity check failed for ${backupId}: ${archiveCheck.error}`,
        );
      }
      checksumVerified = archiveCheck.checksumVerified;
      gzipVerified = archiveCheck.gzipVerified;
    } else {
      const safety = await verifyDataSafety();
      if (!safety.safe) {
        throw new Error(
          "Data safety verification failed. Backups may be missing or bucket inaccessible.",
        );
      }

      const backups = await listBackups();
      if (backups.length === 0) {
        logger.warn("[backup-verify-job] No backups found in S3 to verify.");
        return undefined;
      }

      const latest = backups[0];
      backupId = latest.backupId;
      logger.info(
        { backupId },
        "[backup-verify-job] Verifying latest S3 backup",
      );

      const metadata = await getBackupMetadata(latest.backupId);
      const passed = await validateBackupIntegrity(latest.backupId, metadata);

      if (!passed) {
        throw new Error(
          `Backup integrity validation failed for backup ID: ${latest.backupId}`,
        );
      }
      checksumVerified = true;
    }

    let restoreVerified = false;
    let tablesVerified: string[] = [];

    if (shouldRunRestore) {
      const runner = options.restoreRunner ?? runRestoreSmokeTest;
      const restoreResult = await runner({
        backupFilePath,
        expectedChecksum: options.expectedChecksum ?? process.env.BACKUP_CHECKSUM,
        requiredTables,
      });

      if (!restoreResult.passed) {
        throw new Error(
          `Isolated restore smoke test failed for backup ${backupId}`,
        );
      }

      const missingTables = CORE_VERIFICATION_TABLES.filter(
        (t) => !restoreResult.tablesVerified.includes(t),
      );
      if (missingTables.length > 0) {
        throw new Error(
          `Restore smoke test did not verify required core tables: ${missingTables.join(", ")}`,
        );
      }

      restoreVerified = true;
      tablesVerified = restoreResult.tablesVerified;
    }

    const completedAtUnix = options.nowSeconds
      ? options.nowSeconds()
      : Math.floor(Date.now() / 1000);
    backupVerifyLastSuccessTimestamp.set(completedAtUnix);

    logger.info(
      {
        backupId,
        checksumVerified,
        gzipVerified,
        restoreVerified,
        tablesVerified,
        completedAtUnix,
      },
      "[backup-verify-job] Database backup verification successful",
    );

    return {
      backupId,
      checksumVerified,
      gzipVerified,
      restoreVerified,
      tablesVerified,
      completedAtUnix,
    };
  } catch (error) {
    logger.error(
      { error },
      "[backup-verify-job] Unhandled error during backup verification",
    );
    throw error;
  }
}
