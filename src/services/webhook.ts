import { createHmac } from "crypto";
import http from "http";
import https from "https";
import {
  webhookPayloadSchema,
  flatWebhookPayloadSchema,
} from "./webhookSchema";
import { gzip } from "zlib";
import { promisify } from "util";
import { Transaction, WebhookDeliveryUpdate } from "../models/transaction";
import { enqueueWebhookRetry } from "../queue/webhookRetryQueue";
import { signWebhookPayload } from "../crypto/webhookSigning";
import { SsrfBlockedError, validateWebhookUrl } from "../security/ssrf";
import {
  createSsrfSafeHttpAgent,
  createSsrfSafeHttpsAgent,
  type DnsLookupAllFn,
} from "../utils/networkSecurity";
import { createWebhookSignature } from "../utils/webhookSigner";

const gzipAsync = promisify(gzip);

export type WebhookEvent = "transaction.completed" | "transaction.failed";
export type WebhookDeliveryStatus =
  "pending" | "delivered" | "failed" | "skipped";

export interface WebhookPayload {
  event: WebhookEvent;
  timestamp: string;
  data: Record<string, string>;
}

export type WebhookOutboxStatus =
  "pending" | "processing" | "delivered" | "failed";

export interface WebhookOutboxEntry {
  id: string;
  eventType: string;
  payload: WebhookPayload | FlatWebhookPayload;
  status: WebhookOutboxStatus;
  attempts: number;
  maxAttempts: number;
  lastAttemptAt?: Date;
  nextAttemptAt?: Date;
  errorMessage?: string;
  createdAt: Date;
  compress?: boolean;
}

export interface FlatWebhookPayload {
  event_id: string;
  event_type: WebhookEvent;
  timestamp: string;
  transaction_id: string;
  reference_number: string;
  transaction_type: "deposit" | "withdraw";
  amount: string;
  currency: string;
  phone_number: string;
  provider: string;
  stellar_address: string;
  status: "pending" | "completed" | "failed" | "cancelled";
  user_id?: string;
  notes?: string;
  tags?: string;
  created_at: string;
  updated_at?: string;
  metadata_key?: string;
  metadata_value?: string;
  webhook_delivery_status?: string;
  webhook_delivered_at?: string;
}

export interface WebhookDeliveryResult {
  status: Exclude<WebhookDeliveryStatus, "pending">;
  attempts: number;
  statusCode?: number;
  lastAttemptAt: Date | null;
  deliveredAt: Date | null;
  lastError?: string | null;
}

interface WebhookLogger {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface WebhookServiceOptions {
  fetchImpl?: typeof fetch;
  webhookUrl?: string;
  webhookSecret?: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  /**
   * Per-request timeout for outbound webhook deliveries, in milliseconds.
   * Applied via AbortController so a hung/unresponsive endpoint can't block
   * the caller indefinitely — this matters most for processOutbox, where
   * entries are delivered sequentially and one stuck connection would
   * otherwise stall every entry behind it in the batch.
   */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  logger?: WebhookLogger;
  /** When true, payloads are Gzip-compressed before sending (Content-Encoding: gzip) */
  compress?: boolean;
  /**
   * Stellar secret seed ("S...") or PEM-encoded Ed25519 private key. When
   * set, outbound deliveries are cryptographically signed with Ed25519
   * (`X-Webhook-Signature: ed25519=<hex>`) instead of HMAC-SHA256.
   */
  ed25519SigningKey?: string;
  /** Optional DNS lookup override used by the SSRF-safe HTTP/HTTPS agents. */
  dnsLookupAll?: DnsLookupAllFn;
  /** Optional pre-configured SSRF-safe HTTP agent for outbound deliveries. */
  httpAgent?: http.Agent;
  /** Optional pre-configured SSRF-safe HTTPS agent for outbound deliveries. */
  httpsAgent?: https.Agent;
}

export interface SafeWebhookAgents {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
}

/**
 * Create HTTP and HTTPS agents wired with a DNS-checked lookup hook so every
 * outbound webhook connection pins and validates all A/AAAA records at
 * connect time, eliminating TOCTOU DNS-rebinding windows.
 */
export function createSafeWebhookAgents(
  lookupAll?: DnsLookupAllFn,
): SafeWebhookAgents {
  return {
    httpAgent: createSsrfSafeHttpAgent({ lookupAll }),
    httpsAgent: createSsrfSafeHttpsAgent({ lookupAll }),
  };
}

/**
 * Execute an outbound HTTP/HTTPS request using the SSRF-safe agents with
 * automatic redirects disabled (any 3xx response throws immediately).
 */
export async function requestWithSafeWebhookAgents(
  url: string,
  init: RequestInit,
  agents: SafeWebhookAgents,
): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(
      `url scheme "${parsed.protocol}" is not allowed; use http or https`,
      url,
    );
  }

  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;
  const agent = isHttps ? agents.httpsAgent : agents.httpAgent;

  const headers: Record<string, string> = {};
  if (init.headers && typeof init.headers === "object") {
    for (const [key, value] of Object.entries(
      init.headers as Record<string, string>,
    )) {
      if (value !== undefined) {
        headers[key] = String(value);
      }
    }
  }

  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      parsed,
      {
        method: init.method ?? "POST",
        headers,
        agent,
        signal: init.signal ?? undefined,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(
            new SsrfBlockedError(
              `Redirect responses are blocked for outbound webhooks (HTTP ${status})`,
              url,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf-8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage ?? "",
            url,
            redirected: false,
            text: async () => bodyText,
            json: async () => JSON.parse(bodyText),
          } as Response);
        });
      },
    );

    req.on("error", reject);

    if (init.body !== undefined && init.body !== null) {
      req.write(Buffer.isBuffer(init.body) ? init.body : String(init.body));
    }
    req.end();
  });
}

interface WebhookTransactionModel {
  findById(id: string): Promise<Transaction | null>;
  updateWebhookDelivery?(
    id: string,
    delivery: WebhookDeliveryUpdate,
  ): Promise<void>;
}

export interface WebhookOutboxModel {
  insert(entry: Omit<WebhookOutboxEntry, "id" | "createdAt">): Promise<string>;
  findNextToProcess(limit: number): Promise<WebhookOutboxEntry[]>;
  update(id: string, update: Partial<WebhookOutboxEntry>): Promise<void>;
  delete(id: string): Promise<void>;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getStringValue(
  transaction: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = transaction[key];
    if (value !== undefined && value !== null) return String(value);
  }
  return undefined;
}

function toWebhookData(transaction: Transaction): Record<string, string> {
  const record = transaction as unknown as Record<string, unknown>;
  const data: Record<string, string> = {};
  const mappings: Array<[string, string[]]> = [
    ["id", ["id"]],
    ["referenceNumber", ["referenceNumber", "reference_number"]],
    ["type", ["type"]],
    ["amount", ["amount"]],
    ["status", ["status"]],
    ["phoneNumber", ["phoneNumber", "phone_number"]],
    ["provider", ["provider"]],
    ["stellarAddress", ["stellarAddress", "stellar_address"]],
    ["userId", ["userId", "user_id"]],
  ];
  for (const [targetKey, sourceKeys] of mappings) {
    const value = getStringValue(record, ...sourceKeys);
    if (value) data[targetKey] = value;
  }
  return data;
}

/** Gzip-compress the payload if compression is enabled. Returns body + extra headers. */
async function prepareBody(
  rawPayload: string,
  compress: boolean,
): Promise<{ body: Buffer | string; extraHeaders: Record<string, string> }> {
  if (compress) {
    const body = await gzipAsync(Buffer.from(rawPayload, "utf-8"));
    return { body, extraHeaders: { "Content-Encoding": "gzip" } };
  }
  return { body: rawPayload, extraHeaders: {} };
}

export class WebhookService {
  private readonly fetchImpl: typeof fetch;
  private readonly webhookUrl: string;
  private readonly webhookSecret: string;
  private readonly ed25519SigningKey: string | undefined;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly logger: WebhookLogger;
  private readonly safeAgents: SafeWebhookAgents;
  /** Whether to Gzip-compress outgoing webhook payloads */
  readonly compress: boolean;

  constructor(options: WebhookServiceOptions = {}) {
    const defaultAgents =
      options.httpAgent && options.httpsAgent
        ? { httpAgent: options.httpAgent, httpsAgent: options.httpsAgent }
        : createSafeWebhookAgents(options.dnsLookupAll);
    this.safeAgents = {
      httpAgent: options.httpAgent ?? defaultAgents.httpAgent,
      httpsAgent: options.httpsAgent ?? defaultAgents.httpsAgent,
    };
    this.fetchImpl =
      options.fetchImpl ??
      ((url: string | URL | Request, init?: RequestInit) =>
        requestWithSafeWebhookAgents(
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.toString()
              : url.url,
          init ?? {},
          this.safeAgents,
        ));
    this.webhookUrl = options.webhookUrl ?? process.env.WEBHOOK_URL ?? "";
    this.webhookSecret =
      options.webhookSecret ?? process.env.WEBHOOK_SECRET ?? "";
    this.ed25519SigningKey =
      options.ed25519SigningKey ?? process.env.WEBHOOK_ED25519_SIGNING_KEY;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 500;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.sleepImpl = options.sleep ?? wait;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? console;
    this.compress =
      options.compress ?? process.env.WEBHOOK_COMPRESSION === "true";
    // Zod schemas for payload validation
    // Imported lazily to avoid circular dependencies
  }

  getWebhookUrl(): string {
    return this.webhookUrl;
  }

  getSafeAgents(): SafeWebhookAgents {
    return this.safeAgents;
  }

  /**
   * Strict SSRF check on the configured destination. Returns the rejection
   * message when the URL must not be contacted, otherwise `null`. Re-run for
   * every delivery so a destination that changed (or was stored before this
   * guard existed) can never reach a private address.
   */
  private async checkDestination(): Promise<string | null> {
    try {
      await validateWebhookUrl(this.webhookUrl);
      return null;
    } catch (err: unknown) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  getWebhookSecret(): string {
    return this.webhookSecret;
  }

  buildPayload(event: WebhookEvent, transaction: Transaction): WebhookPayload {
    return {
      event,
      timestamp: this.now().toISOString(),
      data: toWebhookData(transaction),
    };
  }

  buildFlatPayload(
    event: WebhookEvent,
    transaction: Transaction,
  ): FlatWebhookPayload {
    const eventId = `evt_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const payload: FlatWebhookPayload = {
      event_id: eventId,
      event_type: event,
      timestamp: this.now().toISOString(),
      transaction_id: transaction.id,
      reference_number: transaction.referenceNumber,
      transaction_type: transaction.type as "deposit" | "withdraw",
      amount: transaction.amount,
      currency: (transaction as any).currency || "USD",
      phone_number: transaction.phoneNumber,
      provider: transaction.provider,
      stellar_address: transaction.stellarAddress,
      status: transaction.status as
        "pending" | "completed" | "failed" | "cancelled",
      user_id: transaction.userId || undefined,
      notes: transaction.notes || undefined,
      tags: transaction.tags ? transaction.tags.join(",") : undefined,
      created_at: transaction.createdAt.toISOString(),
      updated_at: transaction.updatedAt
        ? transaction.updatedAt.toISOString()
        : undefined,
      webhook_delivery_status: (transaction as any).webhook_delivery_status,
      webhook_delivered_at: (transaction as any).webhook_delivered_at
        ? (transaction as any).webhook_delivered_at.toISOString()
        : undefined,
    };
    if (transaction.metadata && typeof transaction.metadata === "object") {
      const entries = Object.entries(transaction.metadata);
      if (entries.length > 0) {
        payload.metadata_key = entries[0][0];
        payload.metadata_value = String(entries[0][1]);
      }
    }
    return payload;
  }

  /**
   * Sign a payload for the `X-Webhook-Signature` header. Uses Ed25519
   * (`ed25519=<hex>`) when `WEBHOOK_ED25519_SIGNING_KEY` is configured,
   * otherwise falls back to HMAC-SHA256 (`sha256=<hex>`).
   */
  signPayload(rawPayload: string): string {
    return signWebhookPayload(
      rawPayload,
      (payload) =>
        `sha256=${createHmac("sha256", this.webhookSecret).update(payload).digest("hex")}`,
      this.ed25519SigningKey,
    ).signature;
  }

  async sendTransactionEvent(
    event: WebhookEvent,
    transaction: Transaction,
  ): Promise<WebhookDeliveryResult> {
    if (!this.webhookUrl) {
      const message = "WEBHOOK_URL is not configured";
      this.logger.warn(`[webhook] ${message}`);
      return {
        status: "skipped",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: message,
      };
    }
    if (!this.webhookSecret) {
      const message = "WEBHOOK_SECRET is not configured";
      this.logger.warn(`[webhook] ${message}`);
      return {
        status: "skipped",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: message,
      };
    }

    const destinationError = await this.checkDestination();
    if (destinationError) {
      this.logger.warn(`[webhook] ${destinationError}`);
      return {
        status: "skipped",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: destinationError,
      };
    }

    const payload = this.buildPayload(event, transaction);
    const validation = webhookPayloadSchema.safeParse(payload);
    if (!validation.success) {
      this.logger.warn(
        `[webhook] payload validation failed: ${validation.error}`,
      );
      return {
        status: "failed",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: "Payload validation failed",
      };
    }
    const rawPayload = JSON.stringify(payload);
    const signature = this.signPayload(rawPayload);
    const { body, extraHeaders } = await prepareBody(rawPayload, this.compress);

    let lastError: string | null = null;
    let lastStatusCode: number | undefined;
    let lastAttemptAt: Date | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      lastAttemptAt = this.now();
      try {
        const response = await this.fetchImpl(this.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Webhook-Signature": signature,
            ...createWebhookSignature(rawPayload, this.webhookSecret),
            ...extraHeaders,
          },
          body: body as any,
          redirect: "error",
        });
        lastStatusCode = response.status;
        if (!response.ok)
          throw new Error(`Webhook responded with HTTP ${response.status}`);
        this.logger.log(
          `[webhook] delivered event=${event} transactionId=${payload.data.id} attempt=${attempt} compressed=${this.compress}`,
        );
        return {
          status: "delivered",
          attempts: attempt,
          statusCode: response.status,
          lastAttemptAt,
          deliveredAt: lastAttemptAt,
          lastError: null,
        };
      } catch (error) {
        lastError =
          error instanceof Error ? error.message : "Unknown webhook error";
        this.logger.warn(
          `[webhook] delivery failed event=${event} transactionId=${payload.data.id} attempt=${attempt}/${this.maxAttempts}: ${lastError}`,
        );
        if (attempt < this.maxAttempts)
          await this.sleepImpl(this.baseDelayMs * 2 ** (attempt - 1));
      }
    }

    this.logger.error(
      `[webhook] delivery exhausted event=${event} transactionId=${payload.data.id}: ${lastError}`,
    );
    return {
      status: "failed",
      attempts: this.maxAttempts,
      statusCode: lastStatusCode,
      lastAttemptAt,
      deliveredAt: null,
      lastError,
    };
  }

  async sendFlatTransactionEvent(
    event: WebhookEvent,
    transaction: Transaction,
  ): Promise<WebhookDeliveryResult> {
    if (!this.webhookUrl) {
      const message = "WEBHOOK_URL is not configured";
      this.logger.warn(`[webhook] ${message}`);
      return {
        status: "skipped",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: message,
      };
    }
    if (!this.webhookSecret) {
      const message = "WEBHOOK_SECRET is not configured";
      this.logger.warn(`[webhook] ${message}`);
      return {
        status: "skipped",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: message,
      };
    }

    const destinationError = await this.checkDestination();
    if (destinationError) {
      this.logger.warn(`[webhook] ${destinationError}`);
      return {
        status: "skipped",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: destinationError,
      };
    }

    const payload = this.buildFlatPayload(event, transaction);
    const validation = flatWebhookPayloadSchema.safeParse(payload);
    if (!validation.success) {
      this.logger.warn(
        `[webhook] flat payload validation failed: ${validation.error}`,
      );
      return {
        status: "failed",
        attempts: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        lastError: "Payload validation failed",
      };
    }
    const rawPayload = JSON.stringify(payload);
    const signature = this.signPayload(rawPayload);
    const { body, extraHeaders } = await prepareBody(rawPayload, this.compress);

    let lastError: string | null = null;
    let lastStatusCode: number | undefined;
    let lastAttemptAt: Date | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      lastAttemptAt = this.now();
      try {
        const response = await this.fetchImpl(this.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Webhook-Signature": signature,
            ...createWebhookSignature(rawPayload, this.webhookSecret),
            ...extraHeaders,
          },
          body: body as any,
          redirect: "error",
        });
        lastStatusCode = response.status;
        if (!response.ok)
          throw new Error(`Webhook responded with HTTP ${response.status}`);
        this.logger.log(
          `[webhook] delivered flat event=${event} transactionId=${payload.transaction_id} attempt=${attempt} compressed=${this.compress}`,
        );
        return {
          status: "delivered",
          attempts: attempt,
          statusCode: response.status,
          lastAttemptAt,
          deliveredAt: lastAttemptAt,
          lastError: null,
        };
      } catch (error) {
        lastError =
          error instanceof Error ? error.message : "Unknown webhook error";
        this.logger.warn(
          `[webhook] delivery failed flat event=${event} transactionId=${payload.transaction_id} attempt=${attempt}/${this.maxAttempts}: ${lastError}`,
        );
        if (attempt < this.maxAttempts)
          await this.sleepImpl(this.baseDelayMs * 2 ** (attempt - 1));
      }
    }

    this.logger.error(
      `[webhook] delivery exhausted flat event=${event} transactionId=${payload.transaction_id}: ${lastError}`,
    );
    return {
      status: "failed",
      attempts: this.maxAttempts,
      statusCode: lastStatusCode,
      lastAttemptAt,
      deliveredAt: null,
      lastError,
    };
  }

  async processOutbox(
    outboxModel: WebhookOutboxModel,
    batchSize: number = 10,
  ): Promise<{ processed: number; failures: number }> {
    const entries = await outboxModel.findNextToProcess(batchSize);
    let processed = 0;
    let failures = 0;

    for (const entry of entries) {
      const rawPayload = JSON.stringify(entry.payload);
      const signature = this.signPayload(rawPayload);
      const useCompress = entry.compress ?? this.compress;
      const { body, extraHeaders } = await prepareBody(rawPayload, useCompress);
      const now = this.now();

      const abortController = new AbortController();
      const timeoutHandle = setTimeout(
        () => abortController.abort(),
        this.timeoutMs,
      );

      try {
        await validateWebhookUrl(this.webhookUrl);
        const response = await this.fetchImpl(this.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Webhook-Signature": signature,
            ...createWebhookSignature(rawPayload, this.webhookSecret),
            ...extraHeaders,
          },
          body: body as any,
          signal: abortController.signal,
          redirect: "error",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        this.logger.log(
          `[webhook-outbox] Delivered entry=${entry.id} compressed=${useCompress}`,
        );
        await outboxModel.update(entry.id, {
          status: "delivered",
          attempts: entry.attempts + 1,
          lastAttemptAt: now,
          errorMessage: undefined,
        });
        processed++;
      } catch (error) {
        failures++;
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const attempts = entry.attempts + 1;
        if (attempts >= entry.maxAttempts) {
          await outboxModel.update(entry.id, {
            status: "failed",
            attempts,
            lastAttemptAt: now,
            errorMessage: `Exhausted retries: ${errorMessage}`,
          });

          // Enqueue to BullMQ retry queue for persistent retry
          if (this.getWebhookUrl() && this.getWebhookSecret()) {
            const isFlat = "event_id" in entry.payload;
            await enqueueWebhookRetry({
              webhookId: entry.id,
              userId: "",
              url: this.getWebhookUrl(),
              secret: this.getWebhookSecret(),
              eventType: entry.eventType,
              payload: entry.payload as unknown as Record<string, unknown>,
              useFlatPayload: isFlat,
            });
          }
        } else {
          const backoffMs = this.baseDelayMs * Math.pow(2, attempts - 1);
          await outboxModel.update(entry.id, {
            status: "pending",
            attempts,
            lastAttemptAt: now,
            nextAttemptAt: new Date(now.getTime() + backoffMs),
            errorMessage,
          });
        }
        this.logger.warn(
          `[webhook-outbox] Failed to deliver entry=${entry.id} attempt=${attempts}/${entry.maxAttempts}: ${errorMessage}`,
        );
      } finally {
        clearTimeout(timeoutHandle);
      }
    }

    return { processed, failures };
  }
}

export async function notifyTransactionWebhook(
  transactionId: string,
  event: WebhookEvent,
  dependencies: {
    transactionModel: WebhookTransactionModel;
    webhookService?: WebhookService;
    logger?: WebhookLogger;
  },
): Promise<WebhookDeliveryResult | null> {
  const webhookService = dependencies.webhookService ?? new WebhookService();
  const logger = dependencies.logger ?? console;
  const transaction =
    await dependencies.transactionModel.findById(transactionId);
  if (!transaction) {
    logger.warn(
      `[webhook] skipped event=${event} transactionId=${transactionId}: transaction not found`,
    );
    return null;
  }
  const result = await webhookService.sendTransactionEvent(event, transaction);

  // Enqueue to BullMQ retry queue if delivery failed
  if (
    result.status === "failed" &&
    webhookService.getWebhookUrl() &&
    webhookService.getWebhookSecret()
  ) {
    await enqueueWebhookRetry({
      webhookId: transactionId,
      userId: transaction.userId || "",
      url: webhookService.getWebhookUrl(),
      secret: webhookService.getWebhookSecret(),
      eventType: event,
      payload: webhookService.buildPayload(
        event,
        transaction,
      ) as unknown as Record<string, unknown>,
      useFlatPayload: false,
    });
  }

  // Guard clause added here
  if (
    typeof dependencies.transactionModel.updateWebhookDelivery === "function"
  ) {
    await dependencies.transactionModel.updateWebhookDelivery(transactionId, {
      status: result.status,
      lastAttemptAt: result.lastAttemptAt,
      deliveredAt: result.deliveredAt,
      lastError: result.lastError ?? null,
    });
  }
  return result;
}

export async function enqueueTransactionWebhook(
  transactionId: string,
  event: WebhookEvent,
  dependencies: {
    transactionModel: WebhookTransactionModel;
    outboxModel: WebhookOutboxModel;
    webhookService?: WebhookService;
    useFlatPayload?: boolean;
    compress?: boolean;
  },
): Promise<string | null> {
  const webhookService = dependencies.webhookService ?? new WebhookService();
  const transaction =
    await dependencies.transactionModel.findById(transactionId);
  if (!transaction) return null;
  const payload = dependencies.useFlatPayload
    ? webhookService.buildFlatPayload(event, transaction)
    : webhookService.buildPayload(event, transaction);
  return dependencies.outboxModel.insert({
    eventType: event,
    payload,
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: new Date(),
    compress: dependencies.compress ?? webhookService.compress,
  });
}

export async function notifyFlatTransactionWebhook(
  transactionId: string,
  event: WebhookEvent,
  dependencies: {
    transactionModel: WebhookTransactionModel;
    webhookService?: WebhookService;
    logger?: WebhookLogger;
  },
): Promise<WebhookDeliveryResult | null> {
  const webhookService = dependencies.webhookService ?? new WebhookService();
  const logger = dependencies.logger ?? console;
  const transaction =
    await dependencies.transactionModel.findById(transactionId);
  if (!transaction) {
    logger.warn(
      `[webhook] skipped flat event=${event} transactionId=${transactionId}: transaction not found`,
    );
    return null;
  }
  const result = await webhookService.sendFlatTransactionEvent(
    event,
    transaction,
  );

  // Enqueue to BullMQ retry queue if delivery failed
  if (
    result.status === "failed" &&
    webhookService.getWebhookUrl() &&
    webhookService.getWebhookSecret()
  ) {
    await enqueueWebhookRetry({
      webhookId: transactionId,
      userId: transaction.userId || "",
      url: webhookService.getWebhookUrl(),
      secret: webhookService.getWebhookSecret(),
      eventType: event,
      payload: webhookService.buildFlatPayload(
        event,
        transaction,
      ) as unknown as Record<string, unknown>,
      useFlatPayload: true,
    });
  }

  // Guard clause added here
  if (
    typeof dependencies.transactionModel.updateWebhookDelivery === "function"
  ) {
    await dependencies.transactionModel.updateWebhookDelivery(transactionId, {
      status: result.status,
      lastAttemptAt: result.lastAttemptAt,
      deliveredAt: result.deliveredAt,
      lastError: result.lastError ?? null,
    });
  }
  return result;
}
