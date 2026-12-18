/**
 * Official Stellar Mobile Money Bridge Client
 */

import type {
  ClientConfig,
  AuthParams,
  AuthResult,
  CustomerParams,
  CustomerResult,
  QuoteParams,
  QuoteResult,
  DepositParams,
  DepositResult,
  TransactionStatusResult,
  ListTransactionsParams,
  TransactionListItem,
  TransactionListResponse,
} from "./types.ts";
import { type Transport, FetchTransport } from "./transport.ts";
import {
  MobileMoneyError,
  BridgeError,
  AuthenticationError,
  InsufficientFundsError,
  TelcoTimeoutError,
  RateLimitError,
  ValidationError,
  NotFoundError,
  parseApiError,
} from "./errors.ts";

export {
  MobileMoneyError,
  BridgeError,
  AuthenticationError,
  InsufficientFundsError,
  TelcoTimeoutError,
  RateLimitError,
  ValidationError,
  NotFoundError,
  parseApiError,
};

/**
 * API response error interceptor for custom HTTP clients or interceptor pipelines
 */
export function apiResponseInterceptor(response: {
  status: number;
  data?: unknown;
  headers?: Record<string, string>;
}): void {
  if (response.status >= 400) {
    throw parseApiError(response.status, response.data, response.headers);
  }
}

const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/** Generate a UUID v4 using Web Crypto, available in browsers and Node 18+. */
function generateUuidV4(): string {
  const webCrypto = (globalThis as unknown as {
    crypto?: {
      randomUUID?: () => string;
      getRandomValues?: (array: Uint8Array) => Uint8Array;
    };
  }).crypto;

  if (webCrypto?.randomUUID) return webCrypto.randomUUID();

  const bytes = new Uint8Array(16);
  if (webCrypto?.getRandomValues) {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class StellarBridgeClient {
  private readonly baseUrl: string;
  private jwtToken?: string;
  private readonly timeoutMs: number;
  private readonly transport: Transport;
  private readonly defaultHeaders: Record<string, string>;

  constructor(config: ClientConfig) {
    if (!config.baseUrl) {
      throw new ValidationError("baseUrl is required to initialize StellarBridgeClient");
    }
    let sanitizedUrl = config.baseUrl;
    while (sanitizedUrl.endsWith("/")) {
      sanitizedUrl = sanitizedUrl.slice(0, -1);
    }
    this.baseUrl = sanitizedUrl;
    this.jwtToken = config.jwtToken;
    this.timeoutMs = config.timeoutMs || 15000;
    this.transport = new FetchTransport(config.retry);
    this.defaultHeaders = config.headers || {};
  }

  /**
   * Set or update active JWT authorization token
   */
  public setJwtToken(token: string): void {
    this.jwtToken = token;
  }

  /**
   * Get active JWT authorization token
   */
  public getJwtToken(): string | undefined {
    return this.jwtToken;
  }

  private getAuthHeaders(): Record<string, string> {
    const headers = { ...this.defaultHeaders };
    if (this.jwtToken) {
      headers["Authorization"] = `Bearer ${this.jwtToken}`;
    }
    return headers;
  }

  /**
   * Headers for a mutating SEP-24 call. A caller-supplied key (per call or at
   * client construction) is never replaced; otherwise a UUID v4 is generated.
   * The returned object is handed to the transport once, so automatic retries
   * reuse the exact same key.
   */
  private getMutatingHeaders(idempotencyKey?: string): Record<string, string> {
    const headers = this.getAuthHeaders();
    const lowerHeader = IDEMPOTENCY_KEY_HEADER.toLowerCase();

    const supplied = idempotencyKey?.trim();
    if (supplied) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === lowerHeader) delete headers[key];
      }
      headers[IDEMPOTENCY_KEY_HEADER] = supplied;
      return headers;
    }

    if (Object.keys(headers).some((key) => key.toLowerCase() === lowerHeader)) {
      return headers;
    }
    headers[IDEMPOTENCY_KEY_HEADER] = generateUuidV4();
    return headers;
  }

  /**
   * SEP-10 Stellar Authentication:
   * 1. If signedTransactionXdr is not provided: requests a challenge transaction XDR.
   * 2. If signedTransactionXdr is provided: exchanges the signed transaction for a JWT token.
   */
  public async auth(params: AuthParams): Promise<AuthResult> {
    if (!params.account) {
      throw new ValidationError("account (Stellar public key) is required for auth");
    }

    if (params.signedTransactionXdr) {
      // Step 2: Submit signed challenge to receive JWT
      const response = await this.transport.request<{ token: string }>({
        method: "POST",
        url: `${this.baseUrl}/sep10/auth`,
        headers: this.defaultHeaders,
        body: { transaction: params.signedTransactionXdr },
        timeoutMs: this.timeoutMs,
      });

      if (response.data.token) {
        this.jwtToken = response.data.token;
      }

      return {
        token: response.data.token,
      };
    } else {
      // Step 1: Fetch challenge transaction
      const response = await this.transport.request<{ transaction: string; network_passphrase?: string }>({
        method: "GET",
        url: `${this.baseUrl}/sep10/auth`,
        headers: this.defaultHeaders,
        params: {
          account: params.account,
          home_domain: params.homeDomain,
        },
        timeoutMs: this.timeoutMs,
      });

      return {
        challengeXdr: response.data.transaction,
        networkPassphrase: response.data.network_passphrase,
      };
    }
  }

  /**
   * SEP-12 KYC: Create or update customer KYC record
   */
  public async createCustomer(params: CustomerParams): Promise<CustomerResult> {
    if (!params.account) {
      throw new ValidationError("account is required to create a customer");
    }

    const response = await this.transport.request<{ id: string; status: "ACCEPTED" | "PROCESSING" | "NEEDS_INFO" | "REJECTED"; fields?: Record<string, unknown>; message?: string }>({
      method: "PUT",
      url: `${this.baseUrl}/sep12/customer`,
      headers: this.getAuthHeaders(),
      body: {
        account: params.account,
        first_name: params.firstName,
        last_name: params.lastName,
        email_address: params.emailAddress,
        mobile_number: params.mobileNumber,
        type: params.type,
      },
      timeoutMs: this.timeoutMs,
    });

    return {
      id: response.data.id,
      status: response.data.status,
      fields: response.data.fields,
      message: response.data.message,
    };
  }

  /**
   * SEP-38: Request firm exchange rate quote
   */
  public async getQuote(params: QuoteParams): Promise<QuoteResult> {
    if (!params.sellAsset || !params.buyAsset) {
      throw new ValidationError("sellAsset and buyAsset are required to fetch a quote");
    }

    const response = await this.transport.request<{
      id: string;
      price: string;
      total_price: string;
      sell_asset: string;
      sell_amount: string;
      buy_asset: string;
      buy_amount: string;
      expires_at: string;
      fee?: { total: string; asset: string };
    }>({
      method: "POST",
      url: `${this.baseUrl}/sep38/quote`,
      headers: this.getAuthHeaders(),
      body: {
        context: params.context || "sep24",
        sell_asset: params.sellAsset,
        buy_asset: params.buyAsset,
        sell_amount: params.sellAmount,
        buy_amount: params.buyAmount,
        expire_after: params.expireAfter,
      },
      timeoutMs: this.timeoutMs,
    });

    const d = response.data;
    return {
      id: d.id,
      price: d.price,
      totalPrice: d.total_price || d.price,
      sellAsset: d.sell_asset,
      sellAmount: d.sell_amount,
      buyAsset: d.buy_asset,
      buyAmount: d.buy_amount,
      expiresAt: d.expires_at,
      fee: d.fee,
    };
  }

  /**
   * SEP-24: Initiate interactive deposit flow
   */
  public async initiateDeposit(params: DepositParams): Promise<DepositResult> {
    if (!params.assetCode || !params.account) {
      throw new ValidationError("assetCode and account are required to initiate deposit");
    }

    const response = await this.transport.request<{ url: string; id: string; status?: string }>({
      method: "POST",
      url: `${this.baseUrl}/sep24/transactions/deposit/interactive`,
      headers: this.getMutatingHeaders(params.idempotencyKey),
      body: {
        asset_code: params.assetCode,
        account: params.account,
        amount: params.amount,
        phone_number: params.phoneNumber,
        provider: params.provider,
        client_domain: params.clientDomain,
      },
      timeoutMs: this.timeoutMs,
    });

    return {
      url: response.data.url,
      id: response.data.id,
      status: response.data.status || "pending_user_transfer_start",
    };
  }

  /**
   * SEP-24: Query transaction status by transaction ID
   */
  public async getTransactionStatus(transactionId: string): Promise<TransactionStatusResult> {
    if (!transactionId) {
      throw new ValidationError("transactionId is required");
    }

    const response = await this.transport.request<{ transaction: any }>({
      method: "GET",
      url: `${this.baseUrl}/sep24/transaction`,
      headers: this.getAuthHeaders(),
      params: { id: transactionId },
      timeoutMs: this.timeoutMs,
    });

    const tx = response.data.transaction || response.data;
    return {
      id: tx.id || transactionId,
      status: tx.status,
      amountIn: tx.amount_in,
      amountOut: tx.amount_out,
      amountFee: tx.amount_fee,
      assetIn: tx.asset_in,
      assetOut: tx.asset_out,
      startedAt: tx.started_at,
      completedAt: tx.completed_at,
      message: tx.message,
    };
  }

  /**
   * SEP-24: Initiate interactive withdrawal flow
   */
  public async initiateWithdrawal(params: DepositParams): Promise<DepositResult> {
    if (!params.assetCode || !params.account) {
      throw new ValidationError("assetCode and account are required to initiate withdrawal");
    }

    const response = await this.transport.request<{ url: string; id: string; status?: string }>({
      method: "POST",
      url: `${this.baseUrl}/sep24/transactions/withdraw/interactive`,
      headers: this.getMutatingHeaders(params.idempotencyKey),
      body: {
        asset_code: params.assetCode,
        account: params.account,
        amount: params.amount,
        phone_number: params.phoneNumber,
        provider: params.provider,
        client_domain: params.clientDomain,
      },
      timeoutMs: this.timeoutMs,
    });

    return {
      url: response.data.url,
      id: response.data.id,
      status: response.data.status || "pending_user_transfer_start",
    };
  }

  /**
   * Async iterator over transaction history that follows pagination
   * automatically. Usage: `for await (const tx of client.listTransactions()) {}`
   *
   * Pages are fetched lazily as the previous page is exhausted, using the
   * server's `next_cursor` (or `next_token`). If the server answers with
   * offset-style pagination (no cursor), `offset` is advanced instead.
   * Iteration ends when there are no more pages or `maxItems` is reached.
   */
  public async *listTransactions(
    params: ListTransactionsParams = {},
  ): AsyncGenerator<TransactionListItem, void, undefined> {
    const { maxItems, limit } = params;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new ValidationError("limit must be a positive integer");
    }
    if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 0)) {
      throw new ValidationError("maxItems must be a non-negative integer");
    }

    let cursor = params.cursor;
    let offset = 0;
    let yielded = 0;

    while (maxItems === undefined || yielded < maxItems) {
      // Don't over-fetch on the final page when a cap is set.
      const remaining = maxItems === undefined ? undefined : maxItems - yielded;
      const pageLimit =
        limit === undefined
          ? remaining === undefined ? undefined : Math.min(remaining, 20)
          : remaining === undefined ? limit : Math.min(limit, remaining);

      const response = await this.transport.request<TransactionListResponse>({
        method: "GET",
        url: `${this.baseUrl}/api/transactions`,
        headers: this.getAuthHeaders(),
        params: {
          limit: pageLimit,
          after: cursor,
          offset: cursor || offset === 0 ? undefined : offset,
          startDate: params.startDate,
          endDate: params.endDate,
          minAmount: params.minAmount,
          maxAmount: params.maxAmount,
          provider: params.provider,
          tags: params.tags?.length ? params.tags.join(",") : undefined,
        },
        timeoutMs: this.timeoutMs,
      });

      const items = response.data?.data ?? [];
      const page = response.data?.pagination ?? {};

      for (const item of items) {
        if (maxItems !== undefined && yielded >= maxItems) return;
        yielded++;
        yield item;
      }

      const nextCursor = page.next_cursor ?? page.next_token ?? undefined;
      if (nextCursor && (page.has_next ?? true)) {
        cursor = nextCursor;
      } else if (!nextCursor && page.hasMore && items.length > 0) {
        offset += items.length;
        cursor = undefined;
      } else {
        return;
      }
    }
  }
}
