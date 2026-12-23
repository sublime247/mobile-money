import fs from "fs";
import os from "os";
import path from "path";
import util from "util";
import { randomUUID } from "crypto";
import zlib from "zlib";
import {
  CIRCULAR_REF,
  DEFAULT_REDACT_MAX_DEPTH,
  isSensitiveKey,
  MAX_DEPTH_EXCEEDED,
  REDACTED,
} from "../utils/redact";

export const REDACTION_MAX_DEPTH = DEFAULT_REDACT_MAX_DEPTH;
export const REDACTION_PLACEHOLDER = REDACTED;
export const CIRCULAR_PLACEHOLDER = CIRCULAR_REF;
export const MAX_DEPTH_PLACEHOLDER = MAX_DEPTH_EXCEEDED;

export const SENSITIVE_LOG_KEYS = [
  "authorization",
  "cookie",
  "secret",
  "seed",
  "privateKey",
  "pin",
  "otp",
  "token",
] as const;

export interface RedactSerializerOptions {
  /** Maximum object nesting depth to recursively inspect (default: 5). */
  maxDepth?: number;
  /** Log level (e.g. "debug", "info", "warn", "error"). */
  level?: string;
  /** Whether to mask MSISDNs and national IDs unless explicitly hashed (default: true). */
  maskPii?: boolean;
}

const EXPLICIT_HASH_VALUE_PATTERN =
  /^(?:(?:sha256|sha384|sha512|hmac|hash|hashed|blake2b|pbkdf2):[A-Za-z0-9+/=._$-]{8,}|\$argon2id?\$[^\s]+|\$2[aby]\$\d{2}\$[^\s]+)$/i;

const HASHED_IDENTIFIER_KEY_PATTERN =
  /(?:^|[_-])(?:hashed|hash)$|^hashed[_-]?|(?:msisdn|phone|mobile|national[_-]?id|identity|id[_-]?number)[_-]?hash$/i;

const MSISDN_KEY_PATTERN =
  /^(?:(?:subscriber|payer|payee|customer|sender|recipient|user)[_ -]?)?(?:msisdn|phone(?:[_ -]?number)?|mobile(?:[_ -]?number)?|telephone)$/i;

const NATIONAL_ID_KEY_PATTERN =
  /^(?:(?:customer|user|subscriber)[_ -]?)?(?:national[_ -]?id(?:[_ -]?number)?|(?:identity|id)[_ -]?number|nin|ssn)$/i;

const TWO_DIGIT_CALLING_CODES = new Set([
  "20",
  "27",
  "30",
  "31",
  "32",
  "33",
  "34",
  "36",
  "39",
  "40",
  "41",
  "43",
  "44",
  "45",
  "46",
  "47",
  "48",
  "49",
  "51",
  "52",
  "53",
  "54",
  "55",
  "56",
  "57",
  "58",
  "60",
  "61",
  "62",
  "63",
  "64",
  "65",
  "66",
  "81",
  "82",
  "84",
  "86",
  "90",
  "91",
  "92",
  "93",
  "94",
  "95",
  "98",
]);

const INLINE_BEARER_PATTERN = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/g;
const INLINE_STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;
const INLINE_E164_PHONE_PATTERN =
  /(?<![\w+])\+[1-9](?:[ .()-]?\d){7,14}(?![ .()-]?\d)/g;
const INLINE_NATIONAL_ID_KV_PATTERN =
  /\b((?:customer[_ -]?)?(?:national[_ -]?id(?:[_ -]?number)?|(?:identity|id)[_ -]?number))\s*([=:])\s*(['"]?)([^\s'",}]+)\3/gi;

export function isExplicitlyHashedValue(value: unknown): boolean {
  return (
    typeof value === "string" && EXPLICIT_HASH_VALUE_PATTERN.test(value.trim())
  );
}

export function isHashedIdentifierKey(key: string): boolean {
  return HASHED_IDENTIFIER_KEY_PATTERN.test(key);
}

export function isMsisdnKey(key: string): boolean {
  return !isHashedIdentifierKey(key) && MSISDN_KEY_PATTERN.test(key);
}

export function isNationalIdKey(key: string): boolean {
  return !isHashedIdentifierKey(key) && NATIONAL_ID_KEY_PATTERN.test(key);
}

export function maskMsisdn(value: unknown): string {
  if (isExplicitlyHashedValue(value)) {
    return (value as string).trim();
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return REDACTION_PLACEHOLDER;
  }
  const raw = String(value).trim();
  if (/^\+?[1-9]?\d{0,2}\*{3,}\d{2,4}$/.test(raw)) {
    return raw;
  }
  const digits = raw.replace(/[ .()-]/g, "");
  if (!/^\+?\d{7,15}$/.test(digits)) {
    return REDACTION_PLACEHOLDER;
  }
  const hasPlus = digits.startsWith("+");
  const normalized = hasPlus ? digits.slice(1) : digits;
  const suffix = normalized.slice(-3);

  if (hasPlus || normalized.length >= 11) {
    let code: string;
    if (normalized.startsWith("1") || normalized.startsWith("7")) {
      code = normalized.slice(0, 1);
    } else if (TWO_DIGIT_CALLING_CODES.has(normalized.slice(0, 2))) {
      code = normalized.slice(0, 2);
    } else {
      code = normalized.slice(0, 3);
    }
    return `+${code}*****${suffix}`;
  }

  return `******${suffix}`;
}

export function maskNationalId(value: unknown): string {
  if (isExplicitlyHashedValue(value)) {
    return (value as string).trim();
  }
  return REDACTION_PLACEHOLDER;
}

/**
 * Scrubs secrets embedded inline in free-text (exception messages, stack
 * traces, log lines) rather than held as a structured field value. Exported
 * so callers outside the logger — e.g. Sentry's `beforeSend` (#2683) — can
 * apply the same inline-secret patterns to text they did not originate.
 */
export function scrubInlineString(text: string, maskPii: boolean): string {
  if (isExplicitlyHashedValue(text)) {
    return text;
  }

  let result = text
    .replace(INLINE_BEARER_PATTERN, `Bearer ${REDACTION_PLACEHOLDER}`)
    .replace(INLINE_STELLAR_SECRET_PATTERN, REDACTION_PLACEHOLDER);

  if (maskPii) {
    result = result
      .replace(INLINE_E164_PHONE_PATTERN, (match) => maskMsisdn(match))
      .replace(
        INLINE_NATIONAL_ID_KV_PATTERN,
        (match, key: string, sep: string, quote: string, val: string) => {
          if (isExplicitlyHashedValue(val)) {
            return match;
          }
          return `${key}${sep}${quote}${REDACTION_PLACEHOLDER}${quote}`;
        },
      );
  }

  return result;
}

function tryParseJsonContainer(
  value: string,
): Record<string, unknown> | unknown[] | null {
  const trimmed = value.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return null;
  }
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

function redactRecursive(
  value: unknown,
  depth: number,
  maxDepth: number,
  maskPii: boolean,
  ancestors: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "string") {
    const parsed = tryParseJsonContainer(value);
    if (parsed !== null) {
      return JSON.stringify(
        redactRecursive(parsed, depth, maxDepth, maskPii, ancestors),
      );
    }
    return scrubInlineString(value, maskPii);
  }

  if (typeof value !== "object") {
    return value;
  }

  if (ancestors.has(value)) {
    return CIRCULAR_PLACEHOLDER;
  }

  if (depth > maxDepth) {
    return MAX_DEPTH_PLACEHOLDER;
  }

  ancestors.add(value);
  try {
    if (value instanceof Date) {
      return value.toISOString();
    }

    if (value instanceof RegExp) {
      return value.toString();
    }

    if (value instanceof Error) {
      const errObj = value as Error & {
        code?: string | number;
        cause?: unknown;
        [key: string]: unknown;
      };
      const serialized: JsonRecord = {
        name: errObj.name,
        message: scrubInlineString(errObj.message, maskPii),
        stack:
          typeof errObj.stack === "string"
            ? scrubInlineString(errObj.stack, maskPii)
            : errObj.stack,
      };
      if (errObj.code !== undefined) {
        serialized.code = String(errObj.code);
      }
      if (errObj.cause !== undefined) {
        serialized.cause = redactRecursive(
          errObj.cause,
          depth + 1,
          maxDepth,
          maskPii,
          ancestors,
        );
      }
      for (const key of Object.keys(errObj)) {
        if (key === "name" || key === "message" || key === "stack" || key === "code") {
          continue;
        }
        serialized[key] = redactFieldValue(
          key,
          errObj[key],
          depth + 1,
          maxDepth,
          maskPii,
          ancestors,
        );
      }
      return serialized;
    }

    if (Array.isArray(value)) {
      return value.map((item) =>
        redactRecursive(item, depth + 1, maxDepth, maskPii, ancestors),
      );
    }

    const out: JsonRecord = {};
    for (const [key, entry] of Object.entries(value as JsonRecord)) {
      out[key] = redactFieldValue(
        key,
        entry,
        depth + 1,
        maxDepth,
        maskPii,
        ancestors,
      );
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function redactFieldValue(
  key: string,
  value: unknown,
  nextDepth: number,
  maxDepth: number,
  maskPii: boolean,
  ancestors: WeakSet<object>,
): unknown {
  if (isHashedIdentifierKey(key)) {
    return value;
  }

  if (isSensitiveKey(key)) {
    return REDACTION_PLACEHOLDER;
  }

  if (maskPii && isMsisdnKey(key)) {
    if (Array.isArray(value)) {
      return value.map((item) => maskMsisdn(item));
    }
    return maskMsisdn(value);
  }

  if (maskPii && isNationalIdKey(key)) {
    if (Array.isArray(value)) {
      return value.map((item) => maskNationalId(item));
    }
    return maskNationalId(value);
  }

  return redactRecursive(value, nextDepth, maxDepth, maskPii, ancestors);
}

/**
 * Recursively redact sensitive fields (authorization, cookie, secret, seed,
 * privateKey, pin, otp, token, etc.) up to `maxDepth` (default 5), mask
 * MSISDNs and national IDs unless explicitly hashed, and safely break circular
 * references on objects and Error instances.
 */
export function redactLogPayload<T = unknown>(
  value: T,
  options: RedactSerializerOptions = {},
): unknown {
  const maxDepth =
    typeof options.maxDepth === "number" && options.maxDepth >= 0
      ? options.maxDepth
      : REDACTION_MAX_DEPTH;
  const maskPii = options.maskPii ?? true;
  return redactRecursive(value, 0, maxDepth, maskPii, new WeakSet<object>());
}

/**
 * Creates a reusable redacting serializer function suitable for Pino
 * `serializers` or Winston custom log transforms.
 */
export function createRedactingSerializer(
  options: RedactSerializerOptions = {},
): (value: unknown) => unknown {
  return (value: unknown) => redactLogPayload(value, options);
}

/**
 * Generates Pino `redact.paths` expressions for all core sensitive keys up to
 * the configured nesting depth (default 5).
 */
export function createPinoRedactionPaths(
  maxDepth: number = REDACTION_MAX_DEPTH,
): string[] {
  const paths: string[] = [];
  for (const key of SENSITIVE_LOG_KEYS) {
    paths.push(key);
    for (let depth = 1; depth <= maxDepth; depth++) {
      const wildcard = Array.from({ length: depth }, () => "*").join(".");
      paths.push(`${wildcard}.${key}`);
    }
  }
  return paths;
}

/**
 * Returns Pino-compatible redaction options (`redact` + `serializers`) so Pino
 * logger instances automatically enforce the same depth-5 secret redaction,
 * PII masking, and circular-safe error serialization.
 */
export function createPinoRedactionConfig(
  options: RedactSerializerOptions = {},
): {
  redact: { paths: string[]; censor: string };
  serializers: {
    req: (value: unknown) => unknown;
    res: (value: unknown) => unknown;
    err: (value: unknown) => unknown;
    payload: (value: unknown) => unknown;
  };
} {
  const serializer = createRedactingSerializer(options);
  const maxDepth = options.maxDepth ?? REDACTION_MAX_DEPTH;
  return {
    redact: {
      paths: createPinoRedactionPaths(maxDepth),
      censor: REDACTION_PLACEHOLDER,
    },
    serializers: {
      req: serializer,
      res: serializer,
      err: serializer,
      payload: serializer,
    },
  };
}

type LogLevel = "debug" | "info" | "warn" | "error";

type JsonRecord = Record<string, unknown>;

interface StructuredError {
  name: string;
  message: string;
  stack?: string;
  code?: string;
}

interface StructuredLogEntry extends JsonRecord {
  "@timestamp": string;
  message: string;
  /** Stable per-process identifier: hostname:pid — used for distributed tracing */
  instance_id: string;
  /** Distributed trace identifier — populated from request context when available */
  trace_id: string;
  log: {
    level: LogLevel;
  };
  service: {
    name: string;
    environment: string;
  };
  host: {
    hostname: string;
  };
  process: {
    pid: number;
  };
  ecs: {
    version: string;
  };
  event: JsonRecord & {
    dataset: string;
  };
}

const SERVICE_NAME = process.env.SERVICE_NAME || "mobile-money-api";
const SERVICE_ENVIRONMENT = process.env.NODE_ENV || "development";
const DEFAULT_LOG_FILE_PATH =
  process.env.LOG_FILE_PATH || path.join(process.cwd(), "logs", "app.log");
const ROLLING_LOG_MAX_BYTES = Math.max(
  1024,
  Number(process.env.LOG_SHARD_MAX_BYTES || 5 * 1024 * 1024),
);
const ROLLING_LOG_RETENTION_DAYS = Math.max(
  1,
  Number(process.env.LOG_SHARD_RETENTION_DAYS || 7),
);
const ROLLING_LOG_COMPRESS =
  process.env.LOG_SHARD_COMPRESS !== "false" &&
  process.env.LOG_SHARD_COMPRESS !== "0";
/** Stable per-process identifier used in every log line for distributed tracing */
const INSTANCE_ID = `${os.hostname()}:${process.pid}`;

let installed = false;
let fileStream: fs.WriteStream | null = null;
let rollingState: {
  initialized: boolean;
  currentDateKey: string;
  shardIndex: number;
  currentBytes: number;
} | null = null;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJsonObject(value: string): JsonRecord | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function serializeError(
  error: Error & {
    code?: string | number;
    cause?: unknown;
    [key: string]: unknown;
  },
  ancestors: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): JsonRecord | string {
  if (ancestors.has(error)) {
    return CIRCULAR_PLACEHOLDER;
  }
  if (depth > REDACTION_MAX_DEPTH) {
    return MAX_DEPTH_PLACEHOLDER;
  }

  ancestors.add(error);
  try {
    const result: JsonRecord = {
      name: error.name,
      message: error.message,
      stack: error.stack,
      code: error.code !== undefined ? String(error.code) : undefined,
    };
    if (error.cause !== undefined) {
      result.cause = serializeUnknown(error.cause, ancestors, depth + 1);
    }
    // Copy all enumerable own properties so that extra fields attached to the
    // Error (e.g. statusCode, details, token) are preserved for redaction.
    for (const key of Object.keys(error)) {
      if (!(key in result)) {
        result[key] = serializeUnknown(error[key], ancestors, depth + 1);
      }
    }
    return result;
  } finally {
    ancestors.delete(error);
  }
}

function serializeUnknown(
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value !== "object") {
    return value;
  }

  if (ancestors.has(value)) {
    return CIRCULAR_PLACEHOLDER;
  }

  if (depth > REDACTION_MAX_DEPTH) {
    return MAX_DEPTH_PLACEHOLDER;
  }

  if (value instanceof Error) {
    return serializeError(
      value as Error & {
        code?: string | number;
        cause?: unknown;
        [key: string]: unknown;
      },
      ancestors,
      depth,
    );
  }

  ancestors.add(value);
  try {
    if (value instanceof Date) {
      return value.toISOString();
    }

    if (Array.isArray(value)) {
      return value.map((item) => serializeUnknown(item, ancestors, depth + 1));
    }

    if (isRecord(value)) {
      return Object.entries(value).reduce<JsonRecord>((acc, [key, entry]) => {
        acc[key] = serializeUnknown(entry, ancestors, depth + 1);
        return acc;
      }, {});
    }

    return value;
  } finally {
    ancestors.delete(value);
  }
}

function toMessage(args: unknown[]): string {
  const printable = args.map((arg) =>
    arg instanceof Error ? arg.message : serializeUnknown(arg),
  );
  return util.format(...printable).trim();
}

function inferDataset(entry: JsonRecord, rawEvent?: unknown): string {
  if (
    typeof entry.sessionId === "string" ||
    rawEvent === "session.ip_mismatch"
  ) {
    return "security.session";
  }

  if (typeof entry["event.dataset"] === "string") {
    return entry["event.dataset"];
  }

  const eventValue = entry.event;
  if (isRecord(eventValue) && typeof eventValue.dataset === "string") {
    return eventValue.dataset;
  }

  if (typeof entry.type === "string" && entry.type === "slow_query") {
    return "db.slow_query";
  }

  if (
    typeof entry.method === "string" &&
    (typeof entry.path === "string" || typeof entry.originalUrl === "string")
  ) {
    return "http.request";
  }

  return "application";
}

function normalizeLevel(level: LogLevel, entry: JsonRecord): LogLevel {
  const logValue = entry.log;
  if (isRecord(logValue) && typeof logValue.level === "string") {
    return (logValue.level.toLowerCase() as LogLevel) || level;
  }

  if (typeof entry.level === "string") {
    return (entry.level.toLowerCase() as LogLevel) || level;
  }

  return level;
}

function buildContext(args: unknown[]): unknown {
  if (args.length === 0) {
    return undefined;
  }

  if (args.length === 1) {
    return serializeUnknown(args[0]);
  }

  return args.map((arg) => serializeUnknown(arg));
}

function isRollingLogMirrorEnabled(): boolean {
  return (
    SERVICE_ENVIRONMENT !== "production" &&
    DEFAULT_LOG_FILE_PATH !== "/dev/null"
  );
}

function getLogDateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function getLogShardPath(dateKey: string, shardIndex: number): string {
  const parsed = path.parse(DEFAULT_LOG_FILE_PATH);
  const shardName = `${parsed.name}-${dateKey}-shard-${String(shardIndex).padStart(4, "0")}${parsed.ext}`;
  return path.join(parsed.dir, shardName);
}

function ensureMirrorDirectory(): void {
  fs.mkdirSync(path.dirname(DEFAULT_LOG_FILE_PATH), { recursive: true });
}

function readCurrentLogSize(): number {
  try {
    return fs.statSync(DEFAULT_LOG_FILE_PATH).size;
  } catch {
    return 0;
  }
}

function compressShardIfNeeded(filePath: string): void {
  if (!ROLLING_LOG_COMPRESS || !fs.existsSync(filePath)) {
    return;
  }

  const gzPath = `${filePath}.gz`;
  const content = fs.readFileSync(filePath);
  fs.writeFileSync(gzPath, zlib.gzipSync(content));
  fs.unlinkSync(filePath);
}

function pruneOldCompressedShards(): void {
  const dir = path.dirname(DEFAULT_LOG_FILE_PATH);
  const parsed = path.parse(DEFAULT_LOG_FILE_PATH);
  const prefix = `${parsed.name}-`;
  const suffix = `${parsed.ext}.gz`;
  const retentionMs = ROLLING_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const now = Date.now();

  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith(prefix) ||
        !entry.name.endsWith(suffix)
      ) {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      let fileDate: number | null = null;

      const match = entry.name.match(/-(\d{4}-\d{2}-\d{2})-shard-/);
      if (match?.[1]) {
        const parsedDate = new Date(`${match[1]}T00:00:00.000Z`).getTime();
        if (!Number.isNaN(parsedDate)) {
          fileDate = parsedDate;
        }
      }

      const ageMs =
        fileDate !== null
          ? now - fileDate
          : now - fs.statSync(fullPath).mtimeMs;

      if (ageMs > retentionMs) {
        fs.unlinkSync(fullPath);
      }
    }
  } catch {
    // Best-effort cleanup only; never block logging.
  }
}

function rotateRollingShard(nextDateKey: string): void {
  if (!rollingState) {
    rollingState = {
      initialized: true,
      currentDateKey: nextDateKey,
      shardIndex: 1,
      currentBytes: readCurrentLogSize(),
    };
    return;
  }

  if (!fs.existsSync(DEFAULT_LOG_FILE_PATH)) {
    rollingState.currentBytes = 0;
    rollingState.currentDateKey = nextDateKey;
    rollingState.shardIndex = 1;
    return;
  }

  const currentSize = readCurrentLogSize();
  if (currentSize <= 0) {
    rollingState.currentBytes = 0;
    rollingState.currentDateKey = nextDateKey;
    rollingState.shardIndex = 1;
    return;
  }

  const previousDateKey = rollingState.currentDateKey;
  const previousShardIndex = rollingState.shardIndex;
  const shardPath = getLogShardPath(previousDateKey, previousShardIndex);
  fs.renameSync(DEFAULT_LOG_FILE_PATH, shardPath);
  compressShardIfNeeded(shardPath);
  pruneOldCompressedShards();

  rollingState.currentBytes = 0;
  rollingState.currentDateKey = nextDateKey;
  rollingState.shardIndex =
    previousDateKey === nextDateKey ? previousShardIndex + 1 : 1;
}

function writeRollingMirror(output: string): void {
  ensureMirrorDirectory();

  const nextBytes = Buffer.byteLength(output);
  const dateKey = getLogDateKey();
  const currentBytes = readCurrentLogSize();

  if (!rollingState) {
    rollingState = {
      initialized: true,
      currentDateKey: dateKey,
      shardIndex: 1,
      currentBytes,
    };
  }

  if (rollingState.currentDateKey !== dateKey) {
    rotateRollingShard(dateKey);
  } else if (
    currentBytes > 0 &&
    currentBytes + nextBytes > ROLLING_LOG_MAX_BYTES
  ) {
    rotateRollingShard(dateKey);
  }

  fs.appendFileSync(DEFAULT_LOG_FILE_PATH, output, "utf8");
  rollingState.currentBytes = readCurrentLogSize();
}

function buildMergedEntry(args: unknown[]): JsonRecord {
  const merged: JsonRecord = {};

  for (const arg of args) {
    if (typeof arg === "string") {
      const parsed = tryParseJsonObject(arg);
      if (parsed) {
        Object.assign(merged, serializeUnknown(parsed));
      }
      continue;
    }

    if (arg instanceof Error) {
      continue;
    }

    if (isRecord(arg)) {
      Object.assign(merged, serializeUnknown(arg));
    }
  }

  return merged;
}

export function buildStructuredLogEntry(
  level: LogLevel,
  args: unknown[],
): StructuredLogEntry {
  const merged = buildMergedEntry(args);
  const normalizedLevel = normalizeLevel(level, merged);
  const timestamp =
    typeof merged.timestamp === "string"
      ? merged.timestamp
      : typeof merged["@timestamp"] === "string"
        ? String(merged["@timestamp"])
        : new Date().toISOString();

  delete merged.timestamp;
  delete merged["@timestamp"];
  delete merged.level;
  delete merged["event.dataset"];
  delete merged.log;

  const rawEvent = merged.event;
  delete merged.event;

  const context = buildContext(
    args.filter((arg) => {
      if (typeof arg !== "string") {
        return true;
      }

      return !tryParseJsonObject(arg);
    }),
  );

  const eventValue = isRecord(rawEvent) ? rawEvent : {};

  const entry: StructuredLogEntry = {
    "@timestamp": timestamp,
    message:
      typeof merged.message === "string" && merged.message.trim().length > 0
        ? merged.message
        : toMessage(args) || `console.${normalizedLevel}`,
    instance_id:
      typeof merged.instance_id === "string" ? merged.instance_id : INSTANCE_ID,
    trace_id:
      typeof merged.trace_id === "string"
        ? merged.trace_id
        : typeof merged.traceId === "string"
          ? merged.traceId
          : randomUUID(),
    log: {
      level: normalizedLevel,
    },
    service: {
      name: SERVICE_NAME,
      environment: SERVICE_ENVIRONMENT,
    },
    host: {
      hostname: os.hostname(),
    },
    process: {
      pid: process.pid,
    },
    ecs: {
      version: "8.11.0",
    },
    event: {
      ...eventValue,
      dataset: inferDataset(merged, rawEvent),
    },
    ...merged,
  };

  if (typeof rawEvent === "string") {
    entry.event.action = rawEvent;
  }

  if (context !== undefined && !("context" in entry)) {
    entry.context = context;
  }

  const errorArg = args.find(
    (arg): arg is Error & { code?: string | number; [key: string]: unknown } =>
      arg instanceof Error,
  );
  if (errorArg && entry.error === undefined) {
    entry.error = serializeError(errorArg);
  }

  return entry;
}

function getLogStream(): fs.WriteStream {
  if (fileStream) {
    return fileStream;
  }

  fs.mkdirSync(path.dirname(DEFAULT_LOG_FILE_PATH), { recursive: true });
  fileStream = fs.createWriteStream(DEFAULT_LOG_FILE_PATH, { flags: "a" });
  return fileStream;
}

function writeLogMirror(output: string): void {
  if (isRollingLogMirrorEnabled()) {
    writeRollingMirror(output);
    return;
  }

  try {
    getLogStream().write(output);
  } catch {
    // Keep stdout/stderr logging alive even if the mirror file is unavailable.
  }
}

function writeEntry(level: LogLevel, args: unknown[]): void {
  const entry = buildStructuredLogEntry(level, args);
  // Redact sensitive fields and mask PII before serialising — covers every log call site.
  const safeEntry = redactLogPayload(entry, {
    level,
    maxDepth: REDACTION_MAX_DEPTH,
    maskPii: true,
  }) as typeof entry;
  const line = JSON.stringify(safeEntry);
  const output = `${line}\n`;

  if (level === "error" || level === "warn") {
    process.stderr.write(output);
  } else {
    process.stdout.write(output);
  }

  writeLogMirror(output);
}

export function logStructured(level: LogLevel, entry: object): void {
  writeEntry(level, [entry]);
}

export function installGlobalLogger(): void {
  if (installed || process.env.NODE_ENV === "test") {
    return;
  }

  installed = true;

  console.debug = (...args: unknown[]) => writeEntry("debug", args);
  console.log = (...args: unknown[]) => writeEntry("info", args);
  console.info = (...args: unknown[]) => writeEntry("info", args);
  console.warn = (...args: unknown[]) => writeEntry("warn", args);
  console.error = (...args: unknown[]) => writeEntry("error", args);
}

export function closeStructuredLogStream(): void {
  rollingState = null;

  if (!fileStream) {
    installed = false;
    return;
  }

  fileStream.end();
  fileStream = null;
  installed = false;
}

export function getStructuredLogMirrorMode(): "rolling" | "stream" {
  return isRollingLogMirrorEnabled() ? "rolling" : "stream";
}

export function getStructuredLogShardPath(
  dateKey: string,
  shardIndex: number,
): string {
  return getLogShardPath(dateKey, shardIndex);
}
