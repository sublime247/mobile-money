/**
 * Centralized log redaction utility.
 *
 * Recursively walks any value and replaces the content of fields whose names
 * match a known-sensitive pattern with the string "[REDACTED]".
 *
 * Design goals:
 *  - Zero mutations — always returns a deep clone.
 *  - Case-insensitive, partial-match field name detection (e.g. "accessToken",
 *    "X-Api-Key", "newPassword" all match).
 *  - Handles nested objects, arrays, stringified JSON embedded in string
 *    values, and Error objects.
 *  - No external dependencies — pure Node.js / TypeScript.
 */

export const REDACTED = "[REDACTED]";
export const CIRCULAR_REF = "[Circular]";
export const MAX_DEPTH_EXCEEDED = "[MaxDepth]";
export const DEFAULT_REDACT_MAX_DEPTH = 5;

/**
 * Patterns that identify sensitive field names.
 * Each entry is tested case-insensitively against the full field name, so a
 * partial match (e.g. "accessToken" contains "token") is sufficient.
 */
export const REDACT_KEYS: string[] = [
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "api-key",
  "api_key",
  "privatekey",
  "private-key",
  "private_key",
  "mnemonic",
  "seed",
  "authorization",
  "auth",
  "credential",
  "pin",
  "otp",
  "passphrase",
  "cookie",
  "x-api-key",
  "accesskey",
  "access-key",
  "access_key",
  "clientsecret",
  "client-secret",
  "client_secret",
  "refreshtoken",
  "refresh-token",
  "refresh_token",
  "idtoken",
  "id-token",
  "id_token",
  "bearer",
  "signature",
  "signingkey",
  "signing-key",
  "signing_key",
  "encryptionkey",
  "encryption-key",
  "encryption_key",
  "masterkey",
  "master-key",
  "master_key",
  "walletkey",
  "wallet-key",
  "wallet_key",
  "stellarsecret",
  "stellar-secret",
  "stellar_secret",
  "stellarseed",
  "stellar-seed",
  "stellar_seed",
  "ssn",
  "cvv",
  "cardnumber",
  "card-number",
  "card_number",
  "accountnumber",
  "account-number",
  "account_number",
];

/**
 * Patterns that identify sensitive field names.
 * Each entry is tested case-insensitively against the full field name, so a
 * partial match (e.g. "accessToken" contains "token") is sufficient.
 */
const SENSITIVE_PATTERNS: RegExp[] = [
  ...REDACT_KEYS.map((key) => {
    if (key === "pin") return /pin\b/i;
    if (key === "otp") return /\botp\b/i;
    return new RegExp(key.replace(/[_-]/g, "[_-]?"), "i");
  }),
];

/**
 * Returns true when a field name should have its value redacted.
 */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * Attempts to parse a string as a JSON object or array.
 * Returns the parsed value on success, or null if the string is not valid JSON
 * or does not parse to an object/array (primitives are left as-is).
 */
function tryParseJson(
  value: string,
): Record<string, unknown> | unknown[] | null {
  const trimmed = value.trim();
  if (trimmed[0] !== "{" && trimmed[0] !== "[") return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown> | unknown[];
    }
    return null;
  } catch {
    return null;
  }
}

export interface RedactOptions {
  /** Maximum object/array nesting depth to traverse (default: 5). */
  maxDepth?: number;
}

function redactInternal(
  value: unknown,
  depth: number,
  maxDepth: number,
  ancestors: WeakSet<object>,
): unknown {
  // ── Null / undefined ──────────────────────────────────────────────────────
  if (value === null || value === undefined) {
    return value;
  }

  // ── Strings ───────────────────────────────────────────────────────────────
  // If the string looks like a JSON object/array, parse and redact it, then
  // re-serialize so the log entry stays valid JSON.
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed !== null) {
      return JSON.stringify(
        redactInternal(parsed, depth, maxDepth, ancestors),
      );
    }
    return value;
  }

  // ── Primitives (number, boolean, bigint, symbol, function) ────────────────
  if (typeof value !== "object") {
    return value;
  }

  // ── Circular reference guard ──────────────────────────────────────────────
  if (ancestors.has(value)) {
    return CIRCULAR_REF;
  }

  // ── Depth guard ───────────────────────────────────────────────────────────
  if (depth > maxDepth) {
    return MAX_DEPTH_EXCEEDED;
  }

  ancestors.add(value);
  try {
    // ── Error objects ───────────────────────────────────────────────────────
    if (value instanceof Error) {
      const errorRecord = value as Error & Record<string, unknown>;
      const result: Record<string, unknown> = {
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
      if (errorRecord.cause !== undefined) {
        result.cause = redactInternal(
          errorRecord.cause,
          depth + 1,
          maxDepth,
          ancestors,
        );
      }
      for (const k of Object.keys(errorRecord)) {
        result[k] = isSensitiveKey(k)
          ? REDACTED
          : redactInternal(errorRecord[k], depth + 1, maxDepth, ancestors);
      }
      return result;
    }

    // ── Date / RegExp ───────────────────────────────────────────────────────
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (value instanceof RegExp) {
      return value.toString();
    }

    // ── Arrays ──────────────────────────────────────────────────────────────
    if (Array.isArray(value)) {
      return value.map((item) =>
        redactInternal(item, depth + 1, maxDepth, ancestors),
      );
    }

    // ── Plain objects ───────────────────────────────────────────────────────
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = isSensitiveKey(k)
        ? REDACTED
        : redactInternal(v, depth + 1, maxDepth, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Core recursive redaction function.
 *
 * @param value   - Any value to redact.
 * @param _keyOrOptions - Field name (legacy signature) or {@link RedactOptions}.
 * @returns A deep clone of `value` with sensitive fields replaced.
 */
export function redact(
  value: unknown,
  _keyOrOptions?: string | RedactOptions,
): unknown {
  const maxDepth =
    typeof _keyOrOptions === "object" &&
    _keyOrOptions !== null &&
    typeof _keyOrOptions.maxDepth === "number"
      ? _keyOrOptions.maxDepth
      : DEFAULT_REDACT_MAX_DEPTH;
  return redactInternal(value, 0, maxDepth, new WeakSet<object>());
}
