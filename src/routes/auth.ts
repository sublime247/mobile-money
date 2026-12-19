import logger from "../utils/logger";
import { Router, Request, Response } from "express";
import { z } from "zod";
import {
  generateToken,
  verifyToken,
  JWTPayload,
  generateRefreshToken,
  verifyRefreshToken,
} from "../auth/jwt";
import { createSSORouter } from "../auth/sso";
import { createOIDCRouter, initializeOIDCProviders } from "../auth/oidc";
import { enforceSSOForEmployees } from "../middleware/ssoEnforcement";
import { tokenController } from "../controllers/tokenController";
import { authenticateToken } from "../middleware/auth";
import {
  authenticateUser,
  createUser,
  getUserPermissions,
  getUserByPhoneNumber,
  getUserById,
  User,
} from "../services/userService";
import { smsService } from "../services/sms";
import { translate } from "../utils/i18n";
import { getLockoutStatus, recordFailedAttempt } from "../auth/lockout";
import {
  verifyTOTPToken,
  verifyBackupCode,
  consumeRecoveryCode,
  is2FAEnabled,
} from "../auth/2fa";
import { evaluateAdminLoginAnomaly } from "../services/loginAnomaly";
import {
  twoFactorRateLimiter,
  MAX_ATTEMPTS,
  LOCKOUT_DURATION_SECONDS,
} from "../services/twoFactorRateLimiter";
import { validateRequest } from "../middleware/validation";
import { hashPassword } from "../utils/password";
import { redisClient } from "../config/redis";
import { TransactionModel } from "../models/transaction";
import { EmailService } from "../services/email";
import {
  loginRateLimiter,
  registerRateLimiter,
} from "../middleware/authRateLimit";
import {
  verifyDeviceRateLimiter,
  resendVerificationRateLimiter,
} from "../middleware/rateLimiter";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "../middleware/errorHandler";
import {
  checkDeviceVerification,
  generateVerificationOTP,
  verifyOTP,
  setVerificationPending,
  clearVerificationPending,
  getPendingVerificationId,
} from "../services/deviceVerification";
import { extractFingerprint } from "../middleware/fingerprint";
import { issueCsrfToken } from "../middleware/csrfProtection";
import { getCurrentRequestIp } from "../services/loginAnomaly";
import { trackLoginSession } from "../services/userSessionTracking";
import { userSessionModel } from "../models/userSession";

const emailService = new EmailService();

export const authRoutes = Router();

export const registerSchema = z.object({
  phone_number: z.string().min(1, "phone_number is required"),
  password: z
    .string()
    .min(12, "Password must be at least 12 characters")
    .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
    .regex(/[a-z]/, "Password must contain at least one lowercase letter")
    .regex(/[0-9]/, "Password must contain at least one number")
    .regex(
      /[^A-Za-z0-9]/,
      "Password must contain at least one special character",
    ),
});

/**
 * POST /api/auth/register
 *
 * Registers a new user with phone number and password.
 * Returns 409 Conflict if phone number already registered (active user).
 * Allows re-registration if prior account was soft-deleted.
 */
authRoutes.post(
  "/register",
  registerRateLimiter,
  validateRequest(registerSchema),
  async (req: Request, res: Response) => {
    const { phone_number, password } = req.body as z.infer<
      typeof registerSchema
    >;
    try {
      const passwordHash = await hashPassword(password);
      const user = await createUser({
        phone_number,
        password_hash: passwordHash,
      } as any);
      res
        .status(201)
        .json({ message: "User registered successfully", userId: user.id });
    } catch (error) {
      // Handle unique constraint violation for phone_number
      // PostgreSQL error code 23505 = unique constraint violation
      const pgError = error as any;
      if (pgError?.code === "23505" && pgError?.detail?.includes("phone_number")) {
        res.status(409).json({
          error: "Phone number already registered",
          message: "This phone number is already associated with an active account. If you believe this is an error, please contact support.",
          code: "PHONE_NUMBER_EXISTS",
        });
        return;
      }

      throw createError(ERROR_CODES.INTERNAL_ERROR, "Registration failed", {
        error: "Registration failed",
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  },
);

// Initialize OIDC Strategy (Google/Azure)
initializeOIDCProviders();

// Mount SSO routes
authRoutes.use("/sso", createSSORouter());
authRoutes.use("/sso/oidc", createOIDCRouter());

/**
 * POST /api/auth/login
 *
 * Authenticates a user and returns JWT + refresh token.
 * Enforces account lockout after 5 failed attempts within 10 minutes.
 * Sends an email notification when an account is locked.
 */
authRoutes.post(
  "/login",
  loginRateLimiter,
  async (req: Request, res: Response) => {
    const { phone_number } = req.body;

    if (!phone_number) {
      throw createError(ERROR_CODES.MISSING_FIELD, "phone_number is required", {
        error: "Missing required fields",
      });
    }

    // Use the phone number as the lockout identifier.
    const lockoutId = phone_number;

    try {
      // ── 1. Gate: reject immediately if the account is already locked ──────────
      const lockoutStatus = await getLockoutStatus(lockoutId);
      if (lockoutStatus.isLocked) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Your account is temporarily locked. ` +
            `Please try again in ${lockoutStatus.minutesRemaining} minute${lockoutStatus.minutesRemaining === 1 ? "" : "s"}.`,
          {
            unlocksAt: lockoutStatus.unlocksAt,
            minutesRemaining: lockoutStatus.minutesRemaining,
            error: "ACCOUNT_LOCKED",
          },
        );
      }

      // ── 2. Attempt authentication ─────────────────────────────────────────────
      const user = await authenticateUser(phone_number);

      if (!user) {
        // ── 3a. Authentication failed: record the attempt ──────────────────────
        const result = await recordFailedAttempt(lockoutId);

        if (result.justLocked) {
          // ── 3b. Account just got locked: send notification email ───────────
          // Best-effort: look up the user's email to notify them.
          try {
            const userRecord = await getUserByPhoneNumber(phone_number);
            const userEmail = (userRecord as any)?.email as string | undefined;
            if (userEmail) {
              void emailService.sendAccountLockoutNotification(userEmail, {
                minutesRemaining: result.lockoutStatus.minutesRemaining ?? 30,
                unlocksAt: result.lockoutStatus.unlocksAt ?? new Date(),
                ipAddress: req.ip,
              });
            }
          } catch (emailErr) {
            logger.error(
              "[Login] Failed to send lockout notification:",
              emailErr,
            );
          }

          throw createError(ERROR_CODES.ACCOUNT_LOCKED, result.message, {
            error: "ACCOUNT_LOCKED",
            unlocksAt: result.lockoutStatus.unlocksAt,
            minutesRemaining: result.lockoutStatus.minutesRemaining,
          });
        }

        throw createError(ERROR_CODES.UNAUTHORIZED, result.message, {
          error: "Unauthorized",
          attemptsRemaining: result.lockoutStatus.attemptsRemaining,
        });
      }

      const anomaly = await evaluateAdminLoginAnomaly(req, user);

      if (anomaly.suspicious) {
        if (!is2FAEnabled(user)) {
          throw createError(
            ERROR_CODES.FORBIDDEN,
            "Anomalous admin login was blocked. Enable two-factor authentication and retry.",
            {
              error: "Suspicious admin login detected",
              requiresTwoFactor: true,
              anomaly: anomaly.reason,
            },
          );
        }

        if (await twoFactorRateLimiter.isLocked(user.id)) {
          const retryAfter =
            await twoFactorRateLimiter.getLockoutTimeRemaining(user.id);
          res.setHeader("Retry-After", String(retryAfter));
          throw createError(
            ERROR_CODES.ACCOUNT_LOCKED,
            "Two-factor verification is temporarily locked due to too many failed attempts.",
            {
              error: "ACCOUNT_LOCKED",
              retryAfterSeconds: retryAfter,
            },
          );
        }

        const twoFactorToken = req.headers["x-2fa-token"] as string | undefined;
        const backupCode = req.body["backupCode"] || req.body["backup_code"];

        let verified2fa = false;

        if (twoFactorToken && user.two_factor_secret) {
          verified2fa = verifyTOTPToken(user.two_factor_secret, twoFactorToken);
        }

        if (!verified2fa && backupCode) {
          if (user.backup_codes) {
            const backupCodes = user.backup_codes.map((item, index) =>
              typeof item === "string"
                ? {
                    id: String(index),
                    code_hash: item,
                    used: false,
                    created_at: new Date(),
                  }
                : item,
            );
            const verification = await verifyBackupCode(
              backupCode,
              backupCodes,
            );
            verified2fa = verification.valid;
          }

          if (!verified2fa && typeof consumeRecoveryCode === "function") {
            const recovery = await consumeRecoveryCode(user.id, backupCode);
            verified2fa = recovery.valid;
          }
        }

        if (!verified2fa) {
          // Only count submitted codes; the initial challenge carries none.
          const attempts =
            twoFactorToken || backupCode
              ? await twoFactorRateLimiter.incrementFailures(user.id)
              : 0;
          if (attempts >= MAX_ATTEMPTS) {
            throw createError(
              ERROR_CODES.ACCOUNT_LOCKED,
              "Two-factor verification is temporarily locked due to too many failed attempts.",
              {
                error: "ACCOUNT_LOCKED",
                retryAfterSeconds: LOCKOUT_DURATION_SECONDS,
              },
            );
          }
          throw createError(
            ERROR_CODES.FORBIDDEN,
            "Suspicious admin login detected. Provide X-2FA-Token header or backupCode to continue.",
            {
              error: "Two-factor authentication required",
              requiresTwoFactor: true,
              anomaly: anomaly.reason,
            },
          );
        }

        await twoFactorRateLimiter.resetFailures(user.id);
      }

      // Device verification check for all users
      const ipAddress = getCurrentRequestIp(req);
      const fingerprint = extractFingerprint(req);

      if (ipAddress && fingerprint) {
        const deviceCheck = await checkDeviceVerification(
          user.id,
          ipAddress,
          fingerprint,
        );

        if (deviceCheck.requiresVerification && deviceCheck.verificationId) {
          // Generate OTP
          const otp = await generateVerificationOTP(deviceCheck.verificationId);

          if (otp) {
            // Mark verification as pending for this user
            await setVerificationPending(user.id, deviceCheck.verificationId);

            // Send OTP via SMS
            try {
              const locale = "en";
              const message = translate("sms.otp", locale, { otp });
              await smsService.sendToPhone(user.phone_number, message);
              logger.info({ userId: user.id, verificationId: deviceCheck.verificationId }, "Device verification OTP sent via SMS");
            } catch (smsErr) {
              logger.error({ smsErr, userId: user.id }, "Failed to send device verification OTP SMS");
            }

            logger.info(
              {
                userId: user.id,
                verificationId: deviceCheck.verificationId,
                reason: deviceCheck.reason,
              },
              "Device verification required - OTP generated",
            );

            throw createError(
              ERROR_CODES.FORBIDDEN,
              "New device or IP detected. Please verify your identity using the code sent to your registered contact.",
              {
                error: "Device verification required",
                requiresDeviceVerification: true,
                verificationId: deviceCheck.verificationId,
                reason: deviceCheck.reason,
                isNewDevice: deviceCheck.isNewDevice,
                isNewIp: deviceCheck.isNewIp,
                // In production, remove this and send via email/SMS
                otp: process.env.NODE_ENV === "development" ? otp : undefined,
              },
            );
          }
        }
      }

      const payload = {
        userId: user.id,
        email: user.phone_number,
        role: user.role_name || "user",
      };

      const token = generateToken(payload);
      const refreshToken = await generateRefreshToken(user.id);
      const permissions = await getUserPermissions(user.id);

      // Record the session (device + geo-location) — best-effort, must not
      // delay or block the login response.
      void trackLoginSession({
        userId: user.id,
        fingerprint,
        ipAddress,
        userAgent: Array.isArray(req.headers["user-agent"])
          ? (req.headers["user-agent"][0] ?? null)
          : (req.headers["user-agent"] ?? null),
      });

      // Double Submit Cookie CSRF token for browser sessions (#2565).
      const csrfToken = issueCsrfToken(res);

      res.json({
        message: "Login successful",
        token,
        refreshToken,
        csrfToken,
        user: {
          userId: user.id,
          email: user.phone_number,
          role: user.role_name || "user",
          permissions,
        },
      });
    } catch (error) {
      // Preserve intentional API errors (lockouts, 2FA required, etc.).
      if ((error as { statusCode?: number })?.statusCode) {
        throw error;
      }
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        error instanceof Error ? error.message : "Unknown error",
        { error: "Token generation failed" },
      );
    }
  },
);

/**
 * POST /api/auth/refresh
 *
 * Rotates refresh token, issues new access and refresh tokens, and enforces strict rotation
 */
authRoutes.post("/refresh", async (req: Request, res: Response) => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    throw createError(ERROR_CODES.MISSING_FIELD, "Refresh token is required", {
      error: "Refresh token is required",
    });
  }
  try {
    // Verify and check for reuse
    const decoded = await verifyRefreshToken(refreshToken);
    // Issue new access and refresh tokens (rotate)
    const token = generateToken({ userId: decoded.userId, email: "" }); // You may want to fetch email if needed
    const newRefreshToken = await generateRefreshToken(
      decoded.userId,
      decoded.familyId,
      decoded.tokenId,
    );
    res.json({
      message: "Token rotation successful",
      token,
      refreshToken: newRefreshToken,
    });
  } catch (error) {
    throw createError(
      ERROR_CODES.UNAUTHORIZED,
      error instanceof Error ? error.message : "Unknown error",
      {
        error: "Refresh failed",
      },
    );
  }
});

/**
 * GET /api/auth/tokens
 *
 * List all active refresh token
 */
authRoutes.get(
  "/tokens/active/:family_id",
  authenticateToken,
  tokenController.findAll,
);

/**
 * DELETE /api/auth/tokens
 *
 * Delete all refresh token
 */
authRoutes.delete(
  "/tokens/revoke-all/:family_id",
  authenticateToken,
  tokenController.revokeAll,
);

/**
 * DELETE /api/auth/tokens
 *
 * Delete a specific refresh token
 */
authRoutes.delete(
  "/tokens/:token_id/:family_id",
  authenticateToken,
  tokenController.revoke,
);

/**
 * GET /api/auth/sessions
 *
 * List the authenticated user's active sessions, with device fingerprint
 * and resolved geo-location metadata.
 */
authRoutes.get(
  "/sessions",
  authenticateToken,
  async (req: Request, res: Response) => {
    const userId = req.jwtUser?.userId;
    if (!userId) {
      throw createError(ERROR_CODES.UNAUTHORIZED, "Unauthorized", {
        error: "Unauthorized",
      });
    }

    const sessions = await userSessionModel.getActiveSessionsForUser(userId);
    res.json({ sessions });
  },
);

/**
 * DELETE /api/auth/sessions/:session_id
 *
 * Revoke a specific active session belonging to the authenticated user.
 */
authRoutes.delete(
  "/sessions/:session_id",
  authenticateToken,
  async (req: Request, res: Response) => {
    const userId = req.jwtUser?.userId;
    if (!userId) {
      throw createError(ERROR_CODES.UNAUTHORIZED, "Unauthorized", {
        error: "Unauthorized",
      });
    }

    const revoked = await userSessionModel.revokeSession(
      req.params.session_id,
      userId,
    );

    if (!revoked) {
      throw createError(
        ERROR_CODES.NOT_FOUND,
        "Session not found or already revoked",
        { error: "Not found" },
      );
    }

    res.json({ revoked: true });
  },
);

/**
 * POST /api/auth/verify
 *
 * Verify a JWT token and return the decoded payload
 */
authRoutes.post("/verify", (req: Request, res: Response) => {
  const { token } = req.body;

  if (!token) {
    throw createError(
      ERROR_CODES.MISSING_FIELD,
      "Token is required for verification",
      {
        error: "Missing token",
      },
    );
  }

  try {
    const payload = verifyToken(token);
    res.json({
      valid: true,
      payload,
    });
  } catch (error) {
    throw createError(
      ERROR_CODES.UNAUTHORIZED,
      error instanceof Error ? error.message : "Unknown error",
      {
        error: "Token verification failed",
      },
    );
  }
});

/**
 * GET /api/auth/me
 *
 * Protected route that returns current user information
 * Requires valid JWT token in Authorization header
 */
authRoutes.get(
  "/me",
  authenticateToken,
  async (req: Request, res: Response) => {
    const payload = req.jwtUser as JWTPayload;

    if (!payload) {
      throw createError(ERROR_CODES.MISSING_FIELD, "No token provided", {
        error: "Access denied",
      });
    }

    try {
      const permissions = await getUserPermissions(payload.userId);

      const cacheKey = `user:balance:stats:${payload.userId}`;
      let balanceStats = {
        total_deposited: "0",
        total_withdrawn: "0",
        current_balance: "0",
        available_balance: "0",
        pending_balance: "0",
      };

      if (redisClient.isOpen) {
        const cachedStats = await redisClient.get(cacheKey);
        if (cachedStats) {
          try {
            balanceStats = JSON.parse(cachedStats.toString());
          } catch (e) {
            logger.error("Error parsing cached balance stats", e);
          }
        } else {
          const transactionModel = new TransactionModel();
          const dbStats = await transactionModel.getBalanceStatistics(
            payload.userId,
          );
          if (dbStats) {
            balanceStats = {
              total_deposited: dbStats.total_deposited || "0",
              total_withdrawn: dbStats.total_withdrawn || "0",
              current_balance: dbStats.current_balance || "0",
              available_balance: dbStats.available_balance || "0",
              pending_balance: dbStats.pending_balance || "0",
            };
            await redisClient.set(cacheKey, JSON.stringify(balanceStats), {
              EX: 3600,
            });
          }
        }
      } else {
        const transactionModel = new TransactionModel();
        const dbStats = await transactionModel.getBalanceStatistics(
          payload.userId,
        );
        if (dbStats) {
          balanceStats = {
            total_deposited: dbStats.total_deposited || "0",
            total_withdrawn: dbStats.total_withdrawn || "0",
            current_balance: dbStats.current_balance || "0",
            available_balance: dbStats.available_balance || "0",
            pending_balance: dbStats.pending_balance || "0",
          };
        }
      }

      res.json({
        user: {
          userId: payload.userId,
          email: payload.email,
          role: payload.role,
          permissions,
          total_deposited: balanceStats.total_deposited,
          total_withdrawn: balanceStats.total_withdrawn,
          current_balance: balanceStats.current_balance,
          available_balance: balanceStats.available_balance,
          pending_balance: balanceStats.pending_balance,
        },
        tokenInfo: {
          issuedAt: payload.iat,
          expiresAt: payload.exp,
        },
      });
    } catch (error) {
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Unable to fetch user info",
        {
          error: "Unable to fetch user info",
          message: error instanceof Error ? error.message : "Unknown error",
        },
      );
    }
  },
);

/**
 * POST /api/auth/verify-device
 *
 * Verify device OTP code and release session
 * This endpoint allows users to complete device verification after login
 */
authRoutes.post(
  "/verify-device",
  verifyDeviceRateLimiter,
  authenticateToken,
  async (req: Request, res: Response) => {
    const payload = req.jwtUser as JWTPayload;

    if (!payload) {
      throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
        error: "Authentication required",
      });
    }

    const { verificationId, otp } = req.body;

    if (!verificationId || !otp) {
      throw createError(
        ERROR_CODES.MISSING_FIELD,
        "Verification ID and OTP are required",
        {
          error: "Missing required fields",
        },
      );
    }

    try {
      // Verify the OTP
      const result = await verifyOTP(verificationId, otp);

      if (result.success) {
        // Clear pending verification for this user
        await clearVerificationPending(payload.userId);

        // Generate new tokens for the verified session
        const token = generateToken({
          userId: payload.userId,
          email: payload.email,
          role: payload.role,
        });
        const refreshToken = await generateRefreshToken(payload.userId);
        const permissions = await getUserPermissions(payload.userId);

        logger.info(
          {
            userId: payload.userId,
            verificationId,
          },
          "Device verification successful",
        );

        res.json({
          message: "Device verification successful",
          token,
          refreshToken,
          user: {
            userId: payload.userId,
            email: payload.email,
            role: payload.role,
            permissions,
          },
        });
      } else {
        throw createError(
          ERROR_CODES.UNAUTHORIZED,
          result.message || "Verification failed",
          {
            error: "Verification failed",
          },
        );
      }
    } catch (error) {
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }

      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        error instanceof Error ? error.message : "Unknown error",
        {
          error: "Verification failed",
        },
      );
    }
  },
);

/**
 * POST /api/auth/resend-verification
 *
 * Resend verification OTP code
 */
authRoutes.post(
  "/resend-verification",
  resendVerificationRateLimiter,
  authenticateToken,
  async (req: Request, res: Response) => {
    const payload = req.jwtUser as JWTPayload;

    if (!payload) {
      throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
        error: "Authentication required",
      });
    }

    try {
      // Get pending verification ID for this user
      const verificationId = await getPendingVerificationId(payload.userId);

      if (!verificationId) {
        throw createError(
          ERROR_CODES.NOT_FOUND,
          "No pending verification found",
          {
            error: "No pending verification",
          },
        );
      }

      // Generate new OTP
      const otp = await generateVerificationOTP(verificationId);

      if (!otp) {
        throw createError(
          ERROR_CODES.INTERNAL_ERROR,
          "Failed to generate verification code",
          {
            error: "Code generation failed",
          },
        );
      }

      // Fetch user to get their phone number
      const user = await getUserById(payload.userId);
      if (user) {
        // Send OTP via SMS
        try {
          const locale = "en";
          const message = translate("sms.otp", locale, { otp });
          await smsService.sendToPhone(user.phone_number, message);
          logger.info({ userId: payload.userId, verificationId }, "Verification OTP resent via SMS");
        } catch (smsErr) {
          logger.error({ smsErr, userId: payload.userId }, "Failed to resend verification OTP SMS");
        }
      }

      logger.info(
        {
          userId: payload.userId,
          verificationId,
        },
        "Verification code resent",
      );

      // In production, send OTP via email/SMS
      res.json({
        message: "Verification code resent",
        verificationId,
        // In production, remove this and send via email/SMS
        otp: process.env.NODE_ENV === "development" ? otp : undefined,
      });
    } catch (error) {
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }

      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        error instanceof Error ? error.message : "Unknown error",
        {
          error: "Failed to resend verification code",
        },
      );
    }
  },
);
