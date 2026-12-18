/**
 * `momo-cli config validate` (#2693): pre-flight check of the backend's
 * `.env` against production-readiness rules, without starting the server.
 *
 * Design note: this does NOT import `src/config/env.ts` directly. That
 * module calls envalid's `cleanEnv` at import time, which prints an error
 * and calls `process.exit(1)` on any missing required variable - exactly
 * the opposite of what a "validate and report everything that's wrong"
 * command needs. Instead this module hand-lists the same production-
 * critical keys (DB, Redis, Stellar, encryption) and checks them without
 * ever exiting on its own, so every problem can be reported in one pass.
 */
import fs from "fs";
import path from "path";
import dotenv from "dotenv";

export type ConfigValidationSeverity = "error" | "warning";

export interface ConfigValidationIssue {
  key: string;
  severity: ConfigValidationSeverity;
  message: string;
}

export interface ConfigValidationResult {
  ok: boolean;
  issues: ConfigValidationIssue[];
  checkedKeys: string[];
}

interface RequiredKeyRule {
  key: string;
  desc: string;
  /** Values that are clearly unset placeholders, not real secrets. */
  placeholderValues?: string[];
}

/** DB, Redis, Stellar, and encryption keys the issue calls out explicitly. */
const REQUIRED_KEYS: RequiredKeyRule[] = [
  { key: "DATABASE_URL", desc: "PostgreSQL connection string" },
  { key: "REDIS_URL", desc: "Redis connection URL for queues and locks" },
  {
    key: "STELLAR_ISSUER_SECRET",
    desc: "Stellar secret key for the issuer account",
  },
  {
    key: "DB_ENCRYPTION_KEY",
    desc: "AES-256-GCM key material for PII encryption",
    placeholderValues: ["development-encryption-key-32-chars-long"],
  },
  {
    key: "PII_MASTER_KEY",
    desc: "Master key for per-user HKDF key derivation",
    placeholderValues: ["development-pii-master-key-32-chars!"],
  },
];

function fixHint(key: string, desc: string): string {
  return `Set ${key} in your .env file (${desc}).`;
}

/** Mask a secret value to its first/last 4 chars, or [SET] if too short to mask safely. */
export function maskSecret(value: string): string {
  if (!value) return "[EMPTY]";
  if (value.length <= 8) return "[SET]";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export interface ValidateConfigOptions {
  /** Env vars to validate against; defaults to loading `.env` via dotenv. */
  env?: NodeJS.ProcessEnv;
  /** Path to the .env file to load when `env` is not supplied. */
  envPath?: string;
  nodeEnv?: string;
}

/**
 * Validate environment variables against production-readiness rules.
 * Never throws or exits; every problem is collected into `issues`.
 */
export function validateConfig(
  options: ValidateConfigOptions = {},
): ConfigValidationResult {
  let env = options.env;
  if (!env) {
    const envPath = options.envPath ?? path.resolve(process.cwd(), ".env");
    const parsed = fs.existsSync(envPath)
      ? dotenv.parse(fs.readFileSync(envPath, "utf-8"))
      : {};
    env = { ...parsed, ...process.env };
  }

  const nodeEnv = options.nodeEnv ?? env.NODE_ENV ?? "development";
  const isProduction = nodeEnv === "production";
  const issues: ConfigValidationIssue[] = [];
  const checkedKeys: string[] = [];

  for (const rule of REQUIRED_KEYS) {
    checkedKeys.push(rule.key);
    const value = env[rule.key];

    if (!value || !value.trim()) {
      issues.push({
        key: rule.key,
        severity: "error",
        message: `Missing required variable. ${fixHint(rule.key, rule.desc)}`,
      });
      continue;
    }

    if (
      isProduction &&
      rule.placeholderValues?.some((placeholder) => value === placeholder)
    ) {
      issues.push({
        key: rule.key,
        severity: "error",
        message: `${rule.key} is still set to its development placeholder value while NODE_ENV=production. Set a real secret before deploying.`,
      });
    }
  }

  // Warn when testnet Stellar config is used alongside NODE_ENV=production.
  checkedKeys.push("STELLAR_NETWORK", "STELLAR_HORIZON_URL");
  const network = (env.STELLAR_NETWORK ?? "testnet").toLowerCase();
  const horizonUrl = env.STELLAR_HORIZON_URL ?? "";
  if (isProduction && (network === "testnet" || horizonUrl.includes("testnet"))) {
    issues.push({
      key: "STELLAR_NETWORK",
      severity: "warning",
      message:
        "NODE_ENV=production but STELLAR_NETWORK/STELLAR_HORIZON_URL point at testnet. Confirm this is intentional before processing real funds.",
    });
  }

  // Secret-looking keys that are set to an obviously insecure, short, or
  // placeholder-ish value under NODE_ENV=production.
  checkedKeys.push("ADMIN_API_KEY");
  const adminKey = env.ADMIN_API_KEY ?? "";
  if (isProduction && adminKey && adminKey.length < 16) {
    issues.push({
      key: "ADMIN_API_KEY",
      severity: "warning",
      message:
        "ADMIN_API_KEY is set but shorter than 16 characters in production; consider rotating to a longer, higher-entropy key.",
    });
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    issues,
    checkedKeys,
  };
}

/** Render a validation result as masked, human-readable CLI output. */
export function formatValidationResult(
  result: ConfigValidationResult,
  env: NodeJS.ProcessEnv,
): string {
  const lines: string[] = [];

  for (const key of result.checkedKeys) {
    const raw = env[key];
    const status = raw ? maskSecret(raw) : "[MISSING]";
    lines.push(`  ${key.padEnd(28)} ${status}`);
  }

  if (result.issues.length === 0) {
    lines.push("", "All checks passed.");
    return lines.join("\n");
  }

  lines.push("");
  for (const issue of result.issues) {
    const label = issue.severity === "error" ? "ERROR" : "WARN ";
    lines.push(`  [${label}] ${issue.key}: ${issue.message}`);
  }

  return lines.join("\n");
}
