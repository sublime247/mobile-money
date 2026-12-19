import speakeasy from "speakeasy";
import QRCode from "qrcode";
import argon2 from "argon2";
import bcrypt from "bcrypt";
import crypto from "crypto";
import { totpService } from "../services/auth/totp";

export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_LENGTH = 10;

/**
 * Unambiguous uppercase alphanumeric alphabet (32 symbols = 5 bits/char,
 * yielding 50 bits of entropy per 10-character recovery code).
 */
export const RECOVERY_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/**
 * Argon2id hashing parameters for single-use 2FA recovery codes (OWASP
 * minimum recommendation: 19 MiB memory, 2 iterations, 1 lane).
 */
export const RECOVERY_CODE_ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19 * 1024,
  timeCost: 2,
  parallelism: 1,
} as const;

const ARGON2ID_PREFIX = "$argon2id$";
const BCRYPT_PREFIX = /^\$2[aby]\$/;

export interface TOTPSecret {
  secret: string;
  qrCode: string;
  backupCodes: string[];
}

export interface BackupCode {
  id: string;
  code_hash: string;
  used: boolean;
  created_at: Date;
}

export interface RecoveryCodeRecord {
  id: string;
  user_id: string;
  code_hash: string;
  used: boolean;
  used_at: Date | null;
  created_at: Date;
}

export interface RecoveryCodeQueryExecutor {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;
}

export interface RecoveryCodeDbClient extends RecoveryCodeQueryExecutor {
  release: () => void;
}

export interface RecoveryCodeDbPool extends RecoveryCodeQueryExecutor {
  connect: () => Promise<RecoveryCodeDbClient>;
}

export interface ConsumeRecoveryCodeResult {
  valid: boolean;
  codeId?: string;
  remainingCount?: number;
}

async function getDefaultPool(): Promise<RecoveryCodeDbPool> {
  const mod = await import("../config/database");
  return mod.pool as unknown as RecoveryCodeDbPool;
}

/**
 * Normalizes a user-entered recovery code by trimming whitespace, removing
 * optional hyphen/space separators, and uppercasing.
 */
export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]+/g, "").toUpperCase();
}

/**
 * Generate a new TOTP secret for a user
 * @param userEmail User's email for the TOTP issuer
 * @returns TOTP secret, QR code data, and 10 single-use recovery codes
 */
export function generateTOTPSecret(userEmail: string): TOTPSecret {
  const secret = speakeasy.generateSecret({
    name: `Mobile Money (${userEmail})`,
    issuer: "Mobile Money",
    length: 32,
  });

  // Generate QR code
  const otpauthUrl = speakeasy.otpauthURL({
    secret: secret.base32,
    label: `Mobile Money (${userEmail})`,
    issuer: "Mobile Money",
  });

  // Generate 10 cryptographically random 10-character recovery codes
  const backupCodes = generateRecoveryCodes();

  return {
    secret: secret.base32,
    qrCode: otpauthUrl,
    backupCodes,
  };
}

/**
 * Convert QR code URL to base64 image
 * @param qrCodeUrl The OTPAuth URL for QR code
 * @returns Base64 encoded QR code image
 */
export async function generateQRCodeDataURL(
  qrCodeUrl: string,
): Promise<string> {
  try {
    return await QRCode.toDataURL(qrCodeUrl);
  } catch (error: unknown) {
    throw new Error("Failed to generate QR code", { cause: error });
  }
}

/**
 * Verify a TOTP token
 * @param secret The user's TOTP secret
 * @param token The token to verify
 * @param window Time window for verification (default: 2)
 * @returns True if token is valid
 */
export function verifyTOTPToken(
  secret: string,
  token: string,
  window: number = 2,
): boolean {
  return totpService.verifyTOTP(secret, token, window);
}

/**
 * Generate cryptographically random single-use recovery codes.
 * Defaults to 10 unique 10-character codes.
 */
export function generateRecoveryCodes(
  count: number = RECOVERY_CODE_COUNT,
  length: number = RECOVERY_CODE_LENGTH,
): string[] {
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error("Recovery code count must be a positive integer");
  }
  if (!Number.isInteger(length) || length < 8) {
    throw new Error("Recovery code length must be an integer >= 8");
  }

  const codes = new Set<string>();
  const alphabetLen = RECOVERY_CODE_ALPHABET.length;

  while (codes.size < count) {
    let code = "";
    for (let i = 0; i < length; i++) {
      code += RECOVERY_CODE_ALPHABET[crypto.randomInt(0, alphabetLen)];
    }
    codes.add(code);
  }

  return Array.from(codes);
}

/**
 * Generate 10 single-use 10-character backup recovery codes.
 */
export function generateBackupCodes(): string[] {
  return generateRecoveryCodes(RECOVERY_CODE_COUNT, RECOVERY_CODE_LENGTH);
}

/**
 * Hash a single recovery code using Argon2id.
 */
export async function hashRecoveryCode(code: string): Promise<string> {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) {
    throw new Error("Recovery code must be a non-empty string");
  }
  return argon2.hash(normalized, RECOVERY_CODE_ARGON2_OPTIONS);
}

/**
 * Hash an array of recovery codes using Argon2id.
 */
export async function hashRecoveryCodes(codes: string[]): Promise<string[]> {
  const hashedCodes: string[] = [];
  for (const code of codes) {
    hashedCodes.push(await hashRecoveryCode(code));
  }
  return hashedCodes;
}

/**
 * Hash backup codes for storage using Argon2id.
 * @param codes Array of backup codes
 * @returns Array of Argon2id hashed backup codes
 */
export async function hashBackupCodes(codes: string[]): Promise<string[]> {
  return hashRecoveryCodes(codes);
}

/**
 * Verify a candidate recovery code against a stored Argon2id hash (with
 * fallback support for legacy bcrypt hashes).
 */
export async function verifyRecoveryCodeHash(
  code: string,
  storedHash: string,
): Promise<boolean> {
  if (
    typeof code !== "string" ||
    typeof storedHash !== "string" ||
    !code.trim() ||
    !storedHash
  ) {
    return false;
  }

  const normalized = normalizeRecoveryCode(code);
  if (!normalized) {
    return false;
  }

  if (storedHash.startsWith(ARGON2ID_PREFIX)) {
    try {
      return await argon2.verify(storedHash, normalized);
    } catch {
      return false;
    }
  }

  if (BCRYPT_PREFIX.test(storedHash)) {
    try {
      return (
        (await bcrypt.compare(normalized, storedHash)) ||
        (normalized !== code && (await bcrypt.compare(code, storedHash)))
      );
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Verify a backup code against in-memory hashed codes.
 * @param code The backup code to verify
 * @param hashedCodes Array of hashed backup codes
 * @returns True and matching codeId if code is valid and not used
 */
export async function verifyBackupCode(
  code: string,
  hashedCodes: BackupCode[],
): Promise<{ valid: boolean; codeId?: string }> {
  for (const hashedCode of hashedCodes) {
    if (hashedCode.used) continue;

    const isValid = await verifyRecoveryCodeHash(code, hashedCode.code_hash);
    if (isValid) {
      return { valid: true, codeId: hashedCode.id };
    }
  }

  return { valid: false };
}

/**
 * Generate 10 single-use recovery codes on 2FA enrollment, persist ONLY their
 * Argon2id hashes to `two_factor_recovery_codes` inside a transaction
 * (replacing any previous set for the user), and return the plaintext codes
 * once to display to the user.
 */
export async function enrollRecoveryCodes(
  userId: string,
  db?: RecoveryCodeDbPool,
): Promise<string[]> {
  if (!userId || typeof userId !== "string") {
    throw new Error("userId is required to enroll recovery codes");
  }

  const plaintextCodes = generateRecoveryCodes(
    RECOVERY_CODE_COUNT,
    RECOVERY_CODE_LENGTH,
  );
  const hashedCodes = await hashRecoveryCodes(plaintextCodes);
  const targetPool = db ?? (await getDefaultPool());
  const client = await targetPool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM two_factor_recovery_codes WHERE user_id = $1",
      [userId],
    );

    for (const codeHash of hashedCodes) {
      await client.query(
        "INSERT INTO two_factor_recovery_codes (user_id, code_hash) VALUES ($1, $2)",
        [userId, codeHash],
      );
    }

    await client.query("COMMIT");
    return plaintextCodes;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Validate and atomically consume a single-use recovery code for login or
 * withdrawal. Once consumed, `used` is set to `TRUE` and `used_at` is recorded,
 * rejecting any subsequent or concurrent reuse attempts.
 */
export async function consumeRecoveryCode(
  userId: string,
  code: string,
  db?: RecoveryCodeDbPool,
): Promise<ConsumeRecoveryCodeResult> {
  if (
    !userId ||
    typeof userId !== "string" ||
    !code ||
    typeof code !== "string" ||
    !normalizeRecoveryCode(code)
  ) {
    return { valid: false };
  }

  const targetPool = db ?? (await getDefaultPool());
  const client = await targetPool.connect();

  try {
    const { rows } = await client.query(
      `SELECT id, code_hash
         FROM two_factor_recovery_codes
        WHERE user_id = $1 AND used = FALSE
        ORDER BY created_at ASC`,
      [userId],
    );

    for (const row of rows) {
      const id = String(row.id);
      const codeHash = String(row.code_hash ?? "");
      const isMatch = await verifyRecoveryCodeHash(code, codeHash);

      if (isMatch) {
        // Atomic conditional update guards against concurrent reuse / double-spend.
        const updated = await client.query(
          `UPDATE two_factor_recovery_codes
              SET used = TRUE, used_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND user_id = $2 AND used = FALSE
            RETURNING id`,
          [id, userId],
        );

        if (updated.rows.length === 0) {
          return { valid: false };
        }

        return {
          valid: true,
          codeId: id,
          remainingCount: Math.max(0, rows.length - 1),
        };
      }
    }

    return { valid: false };
  } finally {
    client.release();
  }
}

/**
 * Returns the number of unused recovery codes remaining for a user.
 */
export async function getRemainingRecoveryCodeCount(
  userId: string,
  db?: RecoveryCodeDbPool,
): Promise<number> {
  if (!userId || typeof userId !== "string") {
    return 0;
  }

  const targetPool = db ?? (await getDefaultPool());
  const { rows } = await targetPool.query(
    `SELECT COUNT(*) AS count
       FROM two_factor_recovery_codes
      WHERE user_id = $1 AND used = FALSE`,
    [userId],
  );
  return parseInt(String(rows[0]?.count ?? "0"), 10);
}

/**
 * Check if user has 2FA enabled
 * @param user User object with 2FA fields
 * @returns True if 2FA is enabled
 */
interface TwoFactorUser {
  two_factor_secret?: string;
  two_factor_enabled?: boolean;
  two_factor_verified?: boolean;
}

export function is2FAEnabled(user: TwoFactorUser): boolean {
  return !!(
    user.two_factor_secret &&
    user.two_factor_enabled &&
    user.two_factor_verified
  );
}

/**
 * Validate TOTP setup token
 * @param secret The TOTP secret
 * @param token The token to validate
 * @returns True if token is valid for setup
 */
export function validateTOTPSetup(secret: string, token: string): boolean {
  return verifyTOTPToken(secret, token, 1); // Use smaller window for setup
}

/**
 * Generate a random backup code ID
 * @returns Random UUID string
 */
export function generateBackupCodeId(): string {
  return crypto.randomUUID();
}
