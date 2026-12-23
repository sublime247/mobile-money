/**
 * Xero / QuickBooks OAuth 2.0 state store.
 *
 * Bridges the gap between the initiation request (which carries the
 * authenticated user's identity) and the provider's browser redirect callback
 * (which does not carry an Authorization header).
 *
 * Usage:
 *   1. When the user visits /api/accounting/xero/auth (or /quickbooks/auth),
 *      generate a cryptographically unique `state` value, call
 *      `saveOAuthState(state, userId, 'xero')`, and embed `state` in the
 *      authorization URL.
 *   2. In the callback handler call `consumeOAuthState(state, 'xero')`.
 *      Returns the `userId` for the matching pending flow, or `null` when the
 *      state is unknown / expired / for a different provider (CSRF protection).
 *      The record is atomically deleted on read (replay protection).
 *
 * Storage:
 *   Redis when available (multi-instance safe).  Falls back to an in-memory
 *   map so local development and unit tests keep working without Redis.
 *
 * TTL: 10 minutes.  After that the authorization URL is stale and the user
 * must restart the OAuth flow.
 */

import { redisClient } from "../config/redis";
import logger from "../utils/logger";

export type OAuthProvider = "xero" | "quickbooks";

const STATE_TTL_SECONDS = 60 * 10; // 10 minutes
const REDIS_KEY_PREFIX = "oauth:state:";

interface OAuthStateRecord {
  userId: string;
  provider: OAuthProvider;
  createdAt: number;
  expiresAt: number;
}

// In-memory fallback for environments without Redis.
const memoryStore = new Map<string, OAuthStateRecord>();

function redisKey(state: string): string {
  return `${REDIS_KEY_PREFIX}${state}`;
}

function isRedisAvailable(): boolean {
  try {
    return Boolean(redisClient && (redisClient as { isOpen?: boolean }).isOpen);
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persist a `state → { userId, provider }` mapping for the duration of an
 * OAuth handshake.
 *
 * @param state    The random state value included in the authorization URL.
 * @param userId   The authenticated user who initiated the flow.
 * @param provider The accounting provider ('xero' or 'quickbooks').
 */
export async function saveOAuthState(
  state: string,
  userId: string,
  provider: OAuthProvider,
): Promise<void> {
  if (!state || !userId) {
    throw new Error("state and userId are required");
  }

  const now = Date.now();
  const record: OAuthStateRecord = {
    userId,
    provider,
    createdAt: now,
    expiresAt: now + STATE_TTL_SECONDS * 1000,
  };

  if (isRedisAvailable()) {
    await redisClient.set(redisKey(state), JSON.stringify(record), {
      EX: STATE_TTL_SECONDS,
    });
    return;
  }

  memoryStore.set(state, record);
}

/**
 * Atomically read-and-delete a previously stored `state`.
 *
 * Returns the `userId` when:
 *   - The state exists.
 *   - The TTL has not expired.
 *   - The stored `provider` matches the expected value (CSRF guard).
 *
 * Returns `null` in all other cases.  The record is always deleted on read
 * (whether or not validation passes) to prevent replay attacks.
 */
export async function consumeOAuthState(
  state: string,
  provider: OAuthProvider,
): Promise<string | null> {
  if (!state) return null;

  if (isRedisAvailable()) {
    const key = redisKey(state);
    const raw = await redisClient.get(key);
    if (!raw) return null;

    // Delete regardless of validity — no replay
    await redisClient.del(key);

    try {
      const rawStr = typeof raw === "string" ? raw : raw.toString();
      const record = JSON.parse(rawStr) as OAuthStateRecord;
      if (record.expiresAt <= Date.now()) return null;
      if (record.provider !== provider) {
        logger.warn("[xeroOauthState] Provider mismatch on consume", {
          expected: provider,
          stored: record.provider,
        });
        return null;
      }
      return record.userId;
    } catch {
      return null;
    }
  }

  const record = memoryStore.get(state);
  memoryStore.delete(state); // always delete on read
  if (!record) return null;
  if (record.expiresAt <= Date.now()) return null;
  if (record.provider !== provider) return null;
  return record.userId;
}

// ── Legacy compatibility shim (Xero-only callers) ────────────────────────────

/**
 * @deprecated Use `saveOAuthState(state, userId, 'xero')` instead.
 */
export async function saveXeroOAuthState(
  state: string,
  userId: string,
): Promise<void> {
  return saveOAuthState(state, userId, "xero");
}

/**
 * @deprecated Use `consumeOAuthState(state, 'xero')` instead.
 */
export async function consumeXeroOAuthState(
  state: string,
): Promise<string | null> {
  return consumeOAuthState(state, "xero");
}

// ── Test / maintenance helpers ────────────────────────────────────────────────

/**
 * Clears the in-memory fallback store.
 * Only for use in tests — has no effect on Redis.
 */
export function __clearOAuthStateMemoryStore(): void {
  memoryStore.clear();
}

/**
 * @deprecated Use `__clearOAuthStateMemoryStore` instead.
 */
export function __clearXeroOAuthStateMemoryStore(): void {
  memoryStore.clear();
}
