import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { execSync } from "child_process";

const mockListBackups = jest.fn();
const mockGetBackupMetadata = jest.fn();
const mockValidateBackupIntegrity = jest.fn();
const mockVerifyDataSafety = jest.fn();
const mockMetricSet = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();

jest.mock("../../src/services/backupService", () => ({
  listBackups: (...args: unknown[]) => mockListBackups(...args),
  getBackupMetadata: (...args: unknown[]) => mockGetBackupMetadata(...args),
  validateBackupIntegrity: (...args: unknown[]) =>
    mockValidateBackupIntegrity(...args),
  verifyDataSafety: (...args: unknown[]) => mockVerifyDataSafety(...args),
}));

jest.mock("../../src/utils/metrics", () => ({
  backupVerifyLastSuccessTimestamp: {
    set: (...args: unknown[]) => mockMetricSet(...args),
  },
}));

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: {
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

import {
  CORE_VERIFICATION_TABLES,
  verifyBackupArchiveIntegrity,
  runDatabaseBackupVerifyJob,
} from "../../src/jobs/databaseBackupVerifyJob";

describe("scripts/backup-restore-test.sh & databaseBackupVerifyJob (#2655)", () => {
  const scriptPath = path.resolve(
    __dirname,
    "../../scripts/backup-restore-test.sh",
  );
  let tmpDir: string;

  beforeEach(() => {
    jest.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-verify-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.BACKUP_FILE;
    delete process.env.BACKUP_CHECKSUM;
    delete process.env.BACKUP_VERIFY_RUN_RESTORE_TEST;
  });

  describe("scripts/backup-restore-test.sh", () => {
    it("exists and verifies checksum, gzip integrity, and core tables", () => {
      expect(fs.existsSync(scriptPath)).toBe(true);
      const content = fs.readFileSync(scriptPath, "utf-8");

      expect(content).toContain("#!/usr/bin/env bash");
      expect(content).toContain("sha256sum");
      expect(content).toContain("gzip -t");
      expect(content).toContain("users transactions ledger_entries");
      expect(content).toContain("SELECT 1 FROM public.");
    });

    it("passes bash syntax validation", () => {
      try {
        execSync(`bash -n "scripts/backup-restore-test.sh"`, {
          encoding: "utf-8",
        });
      } catch (error: any) {
        throw new Error(
          `Syntax error in backup-restore-test.sh: ${error.stderr || error.message}`,
        );
      }
    });
  });

  describe("verifyBackupArchiveIntegrity", () => {
    it("passes for a valid gzipped SQL archive with matching SHA-256 checksum", async () => {
      const sql = Buffer.from("CREATE TABLE users (id UUID PRIMARY KEY);\n");
      const gz = zlib.gzipSync(sql);
      const checksum = crypto.createHash("sha256").update(gz).digest("hex");
      const filePath = path.join(tmpDir, "valid.sql.gz");
      fs.writeFileSync(filePath, gz);

      const res = await verifyBackupArchiveIntegrity(filePath, checksum);

      expect(res.valid).toBe(true);
      expect(res.checksum).toBe(checksum);
      expect(res.checksumVerified).toBe(true);
      expect(res.isGzip).toBe(true);
      expect(res.gzipVerified).toBe(true);
      expect(res.uncompressedBytes).toBe(sql.length);
    });

    it("detects a corrupted gzip archive before attempting restore", async () => {
      // Valid gzip magic header followed by garbage bytes
      const corrupted = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
      const checksum = crypto
        .createHash("sha256")
        .update(corrupted)
        .digest("hex");
      const filePath = path.join(tmpDir, "corrupted.sql.gz");
      fs.writeFileSync(filePath, corrupted);

      const res = await verifyBackupArchiveIntegrity(filePath, checksum);

      expect(res.valid).toBe(false);
      expect(res.isGzip).toBe(true);
      expect(res.gzipVerified).toBe(false);
      expect(res.error).toMatch(/Corrupted gzip archive/i);
    });

    it("detects a truncated gzip archive", async () => {
      const sql = Buffer.from("SELECT * FROM transactions;\n".repeat(50));
      const gz = zlib.gzipSync(sql);
      const truncated = gz.subarray(0, Math.floor(gz.length / 2));
      const filePath = path.join(tmpDir, "truncated.sql.gz");
      fs.writeFileSync(filePath, truncated);

      const res = await verifyBackupArchiveIntegrity(filePath);

      expect(res.valid).toBe(false);
      expect(res.gzipVerified).toBe(false);
      expect(res.error).toMatch(/Corrupted gzip archive/i);
    });

    it("rejects backup files with a checksum mismatch", async () => {
      const gz = zlib.gzipSync(Buffer.from("SELECT 1;"));
      const filePath = path.join(tmpDir, "tampered.sql.gz");
      fs.writeFileSync(filePath, gz);

      const res = await verifyBackupArchiveIntegrity(filePath, "0".repeat(64));

      expect(res.valid).toBe(false);
      expect(res.checksumVerified).toBe(false);
      expect(res.error).toMatch(/Checksum mismatch/i);
    });

    it("rejects empty or missing backup files", async () => {
      const missingRes = await verifyBackupArchiveIntegrity(
        path.join(tmpDir, "does-not-exist.sql.gz"),
      );
      expect(missingRes.valid).toBe(false);
      expect(missingRes.error).toMatch(/not found/i);

      const emptyPath = path.join(tmpDir, "empty.sql.gz");
      fs.writeFileSync(emptyPath, Buffer.alloc(0));
      const emptyRes = await verifyBackupArchiveIntegrity(emptyPath);
      expect(emptyRes.valid).toBe(false);
      expect(emptyRes.error).toMatch(/empty/i);
    });
  });

  describe("runDatabaseBackupVerifyJob", () => {
    it("verifies local gzipped archive, runs isolated restore smoke test, and emits backup_verify_last_success_timestamp", async () => {
      const gz = zlib.gzipSync(Buffer.from("SELECT 1;"));
      const checksum = crypto.createHash("sha256").update(gz).digest("hex");
      const filePath = path.join(tmpDir, "daily.sql.gz");
      fs.writeFileSync(filePath, gz);

      const restoreRunner = jest.fn(async () => ({
        passed: true,
        tablesVerified: [...CORE_VERIFICATION_TABLES],
      }));

      const result = await runDatabaseBackupVerifyJob({
        backupFilePath: filePath,
        expectedChecksum: checksum,
        restoreRunner,
        nowSeconds: () => 1766000000,
      });

      expect(restoreRunner).toHaveBeenCalledTimes(1);
      expect(restoreRunner).toHaveBeenCalledWith(
        expect.objectContaining({
          backupFilePath: filePath,
          expectedChecksum: checksum,
          requiredTables: ["users", "transactions", "ledger_entries"],
        }),
      );
      expect(mockMetricSet).toHaveBeenCalledWith(1766000000);
      expect(result).toEqual({
        backupId: "daily.sql.gz",
        checksumVerified: true,
        gzipVerified: true,
        restoreVerified: true,
        tablesVerified: ["users", "transactions", "ledger_entries"],
        completedAtUnix: 1766000000,
      });
    });

    it("aborts before restore and does not emit success metric when archive is corrupted", async () => {
      const filePath = path.join(tmpDir, "broken.sql.gz");
      fs.writeFileSync(filePath, Buffer.from("not-a-valid-gzip-stream"));

      const restoreRunner = jest.fn();

      await expect(
        runDatabaseBackupVerifyJob({
          backupFilePath: filePath,
          restoreRunner,
        }),
      ).rejects.toThrow(/Corrupted gzip archive/i);

      expect(restoreRunner).not.toHaveBeenCalled();
      expect(mockMetricSet).not.toHaveBeenCalled();
    });

    it("verifies latest S3 backup, runs restore smoke test, and emits metric", async () => {
      mockVerifyDataSafety.mockResolvedValueOnce({ safe: true, details: {} });
      mockListBackups.mockResolvedValueOnce([
        { backupId: "2026-12-17T02-00-00Z", timestamp: "2026-12-17T02:00:00Z", size: 4096 },
      ]);
      mockGetBackupMetadata.mockResolvedValueOnce({
        checksum: "a".repeat(64),
      });
      mockValidateBackupIntegrity.mockResolvedValueOnce(true);

      const restoreRunner = jest.fn(async () => ({
        passed: true,
        tablesVerified: ["users", "transactions", "ledger_entries"],
      }));

      const result = await runDatabaseBackupVerifyJob({
        restoreRunner,
        nowSeconds: () => 1766001234,
      });

      expect(mockValidateBackupIntegrity).toHaveBeenCalledWith(
        "2026-12-17T02-00-00Z",
        { checksum: "a".repeat(64) },
      );
      expect(restoreRunner).toHaveBeenCalledTimes(1);
      expect(mockMetricSet).toHaveBeenCalledWith(1766001234);
      expect(result?.backupId).toBe("2026-12-17T02-00-00Z");
    });

    it("fails when restore smoke test does not verify all core tables", async () => {
      const gz = zlib.gzipSync(Buffer.from("SELECT 1;"));
      const filePath = path.join(tmpDir, "partial.sql.gz");
      fs.writeFileSync(filePath, gz);

      const restoreRunner = jest.fn(async () => ({
        passed: true,
        tablesVerified: ["users", "transactions"], // missing ledger_entries
      }));

      await expect(
        runDatabaseBackupVerifyJob({
          backupFilePath: filePath,
          restoreRunner,
        }),
      ).rejects.toThrow(/ledger_entries/);

      expect(mockMetricSet).not.toHaveBeenCalled();
    });
  });
});
