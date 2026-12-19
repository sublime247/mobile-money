import { Request, Response, NextFunction } from "express";
import { UserModel } from "../models/users";
import {
  is2FAEnabled,
  verifyTOTPToken,
  generateBackupCodes,
  hashBackupCodes,
  verifyRecoveryCodeHash,
  consumeRecoveryCode,
} from "../auth/2fa";
import { pool } from "../config/database";
import { twoFactorRateLimiter } from "./twoFactorRateLimiter";
import bcrypt from "bcrypt";
import logger from "../utils/logger";

export interface TwoFactorVerificationRequest {
  userId: string;
  token?: string; // TOTP token
  backupCode?: string; // Backup code
}

export interface TwoFactorVerificationResult {
  success: boolean;
  method?: "totp" | "backup";
  error?: string;
}

export class TwoFactorWithdrawalService {
  private userModel: UserModel;

  constructor() {
    this.userModel = new UserModel();
  }

  /**
   * Check if user requires 2FA for withdrawals
   */
  async requires2FAForWithdrawal(userId: string): Promise<boolean> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    return user.mandatory2FAWithdrawals === true;
  }

  /**
   * Verify 2FA token for withdrawal
   */
  async verifyWithdrawal2FA(
    request: TwoFactorVerificationRequest,
  ): Promise<TwoFactorVerificationResult> {
    const user = await this.userModel.findById(request.userId);
    if (!user) {
      return { success: false, error: "User not found" };
    }

    // Check if 2FA is enabled for the user
    if (!is2FAEnabled(user)) {
      return { success: false, error: "2FA not enabled for user" };
    }

    // Check if user requires mandatory 2FA for withdrawals
    if (!user.mandatory2FAWithdrawals) {
      return {
        success: false,
        error: "User has not opted into mandatory 2FA withdrawals",
      };
    }

    // Check if user is locked
    if (await twoFactorRateLimiter.isLocked(request.userId)) {
      const timeLeft = await twoFactorRateLimiter.getLockoutTimeRemaining(
        request.userId,
      );
      return {
        success: false,
        error: `2FA locked. Too many failed attempts. Try again in ${Math.ceil(timeLeft / 60)} minutes.`,
      };
    }

    // Try TOTP verification first
    if (request.token) {
      const isValidTOTP = verifyTOTPToken(
        user.two_factor_secret!,
        request.token,
      );
      if (isValidTOTP) {
        await twoFactorRateLimiter.resetFailures(request.userId);
        logger.info(
          {
            userId: request.userId,
            method: "totp",
          },
          `[2FA] Successful TOTP verification for withdrawal`,
        );
        return { success: true, method: "totp" };
      }
    }

    // Try backup code verification
    if (request.backupCode) {
      const backupCodeResult = await this.verifyBackupCode(
        request.userId,
        request.backupCode,
      );
      if (backupCodeResult.success) {
        await twoFactorRateLimiter.resetFailures(request.userId);
        logger.info(
          {
            userId: request.userId,
            method: "backup",
            codeId: backupCodeResult.codeId,
          },
          `[2FA] Successful backup code verification for withdrawal`,
        );
        return { success: true, method: "backup" };
      }
    }

    // Verification failed - increment count
    const newCount = await twoFactorRateLimiter.incrementFailures(
      request.userId,
    );
    const triesLeft = Math.max(0, 3 - newCount);

    logger.warn(
      {
        userId: request.userId,
        hasToken: !!request.token,
        hasBackupCode: !!request.backupCode,
        triesRemaining: triesLeft,
      },
      `[2FA] Failed 2FA verification for withdrawal`,
    );

    return {
      success: false,
      error:
        triesLeft > 0
          ? `Invalid 2FA token or backup code. ${triesLeft} attempts remaining.`
          : "Too many failed attempts. 2FA is now locked for 15 minutes.",
    };
  }

  /**
   * Update user's mandatory 2FA withdrawal preference
   */
  async updateMandatory2FAWithdrawals(
    userId: string,
    enabled: boolean,
  ): Promise<void> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    // If enabling mandatory 2FA, ensure user has 2FA enabled
    if (enabled && !is2FAEnabled(user)) {
      throw new Error(
        "Cannot enable mandatory 2FA withdrawals without 2FA being enabled",
      );
    }

    await this.userModel.updateMandatory2FAWithdrawals(userId, enabled);

    logger.info(
      {
        userId,
        enabled,
        has2FAEnabled: is2FAEnabled(user),
      },
      `[2FA] Updated mandatory 2FA withdrawals preference`,
    );
  }

  /**
   * Get user's 2FA withdrawal settings
   */
  async getWithdrawal2FASettings(userId: string): Promise<{
    mandatory2FAWithdrawals: boolean;
    has2FAEnabled: boolean;
    canEnableMandatory: boolean;
  }> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    const has2FAEnabled = is2FAEnabled(user);
    const canEnableMandatory = has2FAEnabled;

    return {
      mandatory2FAWithdrawals: user.mandatory2FAWithdrawals || false,
      has2FAEnabled,
      canEnableMandatory,
    };
  }

  /**
   * Generate a fresh set of backup codes for the user, replacing any existing ones.
   * The returned plaintext codes must be shown to the user exactly once — they are
   * not recoverable after this call returns.
   */
  async generateAndStoreBackupCodes(userId: string): Promise<string[]> {
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    if (!user.two_factor_secret) {
      throw new Error("Cannot generate backup codes: 2FA setup not initiated");
    }

    const plaintextCodes = generateBackupCodes();
    const hashedCodes = await hashBackupCodes(plaintextCodes);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Wipe all previous backup codes (used or not) for this user
      await client.query("DELETE FROM backup_codes WHERE user_id = $1", [
        userId,
      ]);

      // Insert the new hashed codes
      for (const hash of hashedCodes) {
        await client.query(
          "INSERT INTO backup_codes (user_id, code_hash) VALUES ($1, $2)",
          [userId, hash],
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    logger.info(
      {
        userId,
        count: plaintextCodes.length,
      },
      "[2FA] Generated and stored backup codes",
    );

    return plaintextCodes;
  }

  /**
   * Return the number of unused backup codes remaining for the user.
   */
  async getRemainingBackupCodeCount(userId: string): Promise<number> {
    const client = await pool.connect();
    try {
      const result = await client.query(
        "SELECT COUNT(*) AS count FROM backup_codes WHERE user_id = $1 AND used = FALSE",
        [userId],
      );
      return parseInt(result.rows[0].count, 10);
    } catch (error) {
      logger.error(error, "[2FA] Error counting backup codes");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Verify backup code for withdrawal
   */
  private async verifyBackupCode(
    userId: string,
    code: string,
  ): Promise<{ success: boolean; codeId?: string }> {
    try {
      const client = await pool.connect();

      try {
        // Get unused backup codes for user
        const query = `
          SELECT id, code_hash
          FROM backup_codes
          WHERE user_id = $1 AND used = FALSE
          ORDER BY created_at ASC
        `;

        const result = await client.query(query, [userId]);
        const backupCodes = result.rows;

        // Check each backup code
        for (const backupCode of backupCodes) {
          const isValid =
            typeof backupCode.code_hash === "string" &&
            backupCode.code_hash.startsWith("$argon2id$") &&
            typeof verifyRecoveryCodeHash === "function"
              ? await verifyRecoveryCodeHash(code, backupCode.code_hash)
              : await bcrypt.compare(code, backupCode.code_hash);
          if (isValid) {
            // Atomic conditional update — guards against double-spend under
            // concurrent requests that may have read the same unused code.
            const updateResult = await client.query(
              `UPDATE backup_codes
               SET used = TRUE, used_at = CURRENT_TIMESTAMP
               WHERE id = $1 AND used = FALSE
               RETURNING id`,
              [backupCode.id],
            );

            if (updateResult.rows.length === 0) {
              // Another concurrent request already spent this code
              return { success: false };
            }

            return { success: true, codeId: backupCode.id };
          }
        }

        // Fall back to Argon2id-hashed two_factor_recovery_codes table (#2615)
        if (
          backupCodes.length === 0 &&
          typeof consumeRecoveryCode === "function"
        ) {
          const recovery = await consumeRecoveryCode(userId, code);
          if (recovery.valid) {
            return { success: true, codeId: recovery.codeId };
          }
        }

        return { success: false };
      } finally {
        client.release();
      }
    } catch (error) {
      logger.error(error, "[2FA] Error verifying backup code");
      return { success: false };
    }
  }
}

export const twoFactorWithdrawalService = new TwoFactorWithdrawalService();

/**
 * Express middleware that validates an OTP token before allowing a withdrawal.
 * If the user has mandatory 2FA enabled, a valid `otpToken` or `backupCode`
 * must be present in the request body. Unauthorized requests are rejected with 401.
 */
export async function validate2FAForWithdrawal(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const userId = req.jwtUser?.userId;
  if (!userId) {
    res
      .status(401)
      .json({ error: "Unauthorized", message: "Authentication required" });
    return;
  }

  const requires2FA = await twoFactorWithdrawalService
    .requires2FAForWithdrawal(userId)
    .catch(() => false);
  if (!requires2FA) {
    return next();
  }

  const { otpToken, backupCode } = req.body ?? {};
  const result = await twoFactorWithdrawalService.verifyWithdrawal2FA({
    userId,
    token: otpToken,
    backupCode,
  });

  if (!result.success) {
    res.status(401).json({
      error: "Unauthorized",
      message: result.error ?? "2FA verification failed",
    });
    return;
  }

  next();
}
