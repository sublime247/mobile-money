/**
 * Signed keyset cursor codec (#2663).
 *
 * A cursor is an opaque base64url token for one `(created_at, id)` position:
 *
 *   base64url(JSON {"t": created_at, "i": id}) "." base64url(HMAC-SHA256)
 *
 * The HMAC stops clients from editing the position (e.g. to probe rows by
 * timestamp). `created_at` is kept as Postgres renders it, with microseconds,
 * because a JS Date would truncate to milliseconds and the keyset comparison
 * would then skip rows created within the same millisecond.
 *
 * Secret: CURSOR_HMAC_SECRET, falling back to JWT_SECRET. Replicas must share
 * it, or a cursor issued by one is rejected by another.
 */
import crypto from "crypto";

export const INVALID_CURSOR = "invalid_cursor";

export interface CursorPosition {
  /** Timestamp as `YYYY-MM-DDTHH:MM:SS[.ffffff]` (Postgres TIMESTAMP, no zone). */
  createdAt: string;
  id: string;
}

export class InvalidCursorError extends Error {
  readonly code = INVALID_CURSOR;
  readonly statusCode = 400;

  constructor(message = "Pagination cursor is malformed or has been tampered with") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

export const isInvalidCursorError = (err: unknown): err is InvalidCursorError =>
  err instanceof InvalidCursorError;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/;
const MAX_ID_LENGTH = 128;
const SIG_BYTES = 32;

let processSecret: string | null = null;

function resolveSecret(): string {
  const configured = process.env.CURSOR_HMAC_SECRET || process.env.JWT_SECRET;
  if (configured) return configured;
  // No shared secret: cursors still work, but only on the replica that issued them.
  processSecret ??= crypto.randomBytes(32).toString("hex");
  return processSecret;
}

function sign(payload: string, secret: string): Buffer {
  return crypto.createHmac("sha256", secret).update(payload).digest();
}

export function encodeCursor(position: CursorPosition, secret = resolveSecret()): string {
  if (!TIMESTAMP.test(position.createdAt) || !position.id || position.id.length > MAX_ID_LENGTH) {
    throw new Error("encodeCursor: invalid cursor position");
  }
  const payload = Buffer.from(
    JSON.stringify({ t: position.createdAt, i: position.id }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(payload, secret).toString("base64url")}`;
}

export function decodeCursor(token: unknown, secret = resolveSecret()): CursorPosition {
  if (typeof token !== "string" || token.length === 0 || token.length > 512) {
    throw new InvalidCursorError();
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) {
    throw new InvalidCursorError();
  }

  const [payload, signature] = parts;
  const given = Buffer.from(signature, "base64url");
  const expected = sign(payload, secret);
  if (given.length !== SIG_BYTES || !crypto.timingSafeEqual(given, expected)) {
    throw new InvalidCursorError();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  const { t, i } = (parsed ?? {}) as { t?: unknown; i?: unknown };
  if (typeof t !== "string" || !TIMESTAMP.test(t) || typeof i !== "string" || !i || i.length > MAX_ID_LENGTH) {
    throw new InvalidCursorError();
  }
  return { createdAt: t, id: i };
}

export interface KeysetQuery {
  before?: string;
  after?: string;
}

/**
 * Whether a request asked for keyset pagination: it sent a `before`/`after`
 * cursor, or `pagination=keyset` to get the first page with cursors.
 */
export function wantsKeysetPagination(query: Record<string, unknown>): boolean {
  return (
    query.before !== undefined ||
    query.after !== undefined ||
    query.pagination === "keyset"
  );
}

/** Pulls `before`/`after` from a query string, rejecting both at once or non-string values. */
export function readKeysetQuery(query: Record<string, unknown>): KeysetQuery {
  const { before, after } = query;
  if (before !== undefined && typeof before !== "string") throw new InvalidCursorError();
  if (after !== undefined && typeof after !== "string") throw new InvalidCursorError();
  if (before !== undefined && after !== undefined) {
    throw new InvalidCursorError("Use either before or after, not both");
  }
  return { before: before as string | undefined, after: after as string | undefined };
}

export function invalidCursorBody(err: InvalidCursorError) {
  return { error: INVALID_CURSOR, code: INVALID_CURSOR, message: err.message };
}
