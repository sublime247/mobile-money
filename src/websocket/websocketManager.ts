import { randomUUID } from "node:crypto";
import logger from "../utils/logger";
import { WebSocketServer, WebSocket } from "ws";
import { IncomingMessage, Server } from "http";
import { createClient, RedisClientType } from "redis";
import { verifyToken } from "../auth/jwt";
import { TransactionModel, type Transaction } from "../models/transaction";
import {
  logWebSocketDispatch,
  parseSubscriptionCorrelationId,
  serializeTransactionUpdate,
  type WebSocketMessage,
} from "./eventEmitter";
import {
  WS_CLOSE_TOKEN_EXPIRED,
  WS_CLOSE_UNAUTHORIZED_TOPIC,
  authorizeTransactionTopic,
  buildTransactionTopic,
  scheduleTokenExpiry,
} from "./topicAuthorizer";
import {
  websocketActiveConnections,
  websocketConnectionEventsTotal,
} from "../monitoring/metrics";

/** Close code sent when a user already holds the maximum number of sockets. */
export const WS_CLOSE_CONNECTION_LIMIT = 4429;

export interface WebSocketManagerOptions {
  /** Max concurrent sockets per authenticated user (env WS_MAX_CONNECTIONS_PER_USER, default 5). */
  maxConnectionsPerUser?: number;
  /** Interval between ping frames (env WS_HEARTBEAT_INTERVAL_MS, default 30s). */
  heartbeatIntervalMs?: number;
  /** Time a socket has to answer a ping with a pong (env WS_PONG_TIMEOUT_MS, default 10s). */
  pongTimeoutMs?: number;
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { WebSocketMessage } from "./eventEmitter";

export interface TransactionUpdatePayload {
  id: string;
  status: string;
  userId?: string | null;
  correlationId?: string | null;
  [key: string]: unknown;
}

interface TransactionDetailsRequestPayload {
  transactionId: string;
}

interface TransactionDetailsResponsePayload {
  transactionId: string;
  transaction: Transaction | null;
}

interface AuthenticatedWebSocket extends WebSocket {
  isAlive: boolean;
  userId?: string;
  subscriptions: Set<string>;
  pongTimer?: ReturnType<typeof setTimeout> | null; // pending pong deadline
  expiryTimer?: ReturnType<typeof setTimeout> | null; // closes the socket at JWT exp
}

// ---------------------------------------------------------------------------
// WebSocket Manager
// ---------------------------------------------------------------------------

/**
 * WebSocketManager sets up a WebSocket server attached to an existing HTTP
 * server. It supports:
 *  - JWT-based authentication on connection
 *  - Per-transaction subscriptions
 *  - Broadcasting transaction status updates to subscribed clients
 *  - Heartbeat / ping-pong to clean up stale connections
 *  - Redis pub/sub for horizontal scaling across multiple process instances
 */
export class WebSocketManager {
  private static activeInstance: WebSocketManager | null = null;

  private wss: WebSocketServer;
  private clients: Map<string, AuthenticatedWebSocket> = new Map();
  // Map of userId -> Set of client IDs for per-user broadcasts
  private userRooms: Map<string, Set<string>> = new Map();
  // Map of transactionId -> Set of client IDs subscribed to that transaction
  private subscriptions: Map<string, Set<string>> = new Map();
  private transactionModel = new TransactionModel();
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private redisSub: RedisClientType | null = null;
  private redisPub: RedisClientType | null = null;
  public redisReady: Promise<void>;

  private readonly REDIS_CHANNEL = "transaction.updates";
  private readonly maxConnectionsPerUser: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pongTimeoutMs: number;

  constructor(httpServer: Server, options: WebSocketManagerOptions = {}) {
    this.maxConnectionsPerUser =
      options.maxConnectionsPerUser ??
      positiveIntFromEnv("WS_MAX_CONNECTIONS_PER_USER", 5);
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ??
      positiveIntFromEnv("WS_HEARTBEAT_INTERVAL_MS", 30_000);
    this.pongTimeoutMs =
      options.pongTimeoutMs ?? positiveIntFromEnv("WS_PONG_TIMEOUT_MS", 10_000);
    this.wss = new WebSocketServer({ server: httpServer });
    WebSocketManager.activeInstance = this;
    this.init();
    this.startHeartbeat();
    this.redisReady = this.setupRedis().catch((err) =>
      console.warn("Redis pub/sub unavailable, running without it:", err),
    );
  }

  // -------------------------------------------------------------------------
  // Initialisation
  // -------------------------------------------------------------------------

  private init(): void {
    this.wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
      const client = ws as AuthenticatedWebSocket;
      client.isAlive = true;
      client.subscriptions = new Set();
      client.pongTimer = null;

      // Authenticate the client
      const token = this.extractToken(req);
      if (!token) {
        client.close(1008, "Authentication required");
        return;
      }

      // Optional: enforce allowed origins (set ALLOWED_ORIGINS env var)
      const origin = req.headers["origin"];
      const allowedOrigins = process.env.ALLOWED_ORIGINS;
      if (allowedOrigins && origin) {
        const origins = allowedOrigins.split(",").map((o) => o.trim());
        if (!origins.includes(origin)) {
          client.close(1008, "Origin not allowed");
          return;
        }
      }

      try {
        const decoded = verifyToken(token) as unknown as Record<
          string,
          unknown
        >;
        const candidateUserId =
          typeof decoded.userId === "string"
            ? decoded.userId
            : typeof decoded.sub === "string"
              ? decoded.sub
              : null;

        if (!candidateUserId) {
          client.close(1008, "Invalid authentication payload");
          return;
        }

        // Per-user connection cap: reject before registering the socket.
        const openForUser = this.userRooms.get(candidateUserId)?.size ?? 0;
        if (openForUser >= this.maxConnectionsPerUser) {
          websocketConnectionEventsTotal.inc({ event: "rejected_user_cap" });
          logger.warn(
            { userId: candidateUserId, limit: this.maxConnectionsPerUser },
            "WebSocket connection rejected: per-user connection limit reached",
          );
          client.close(WS_CLOSE_CONNECTION_LIMIT, "Too many connections");
          return;
        }

        client.userId = candidateUserId;

        // Disconnect when the token expires so a stale session cannot keep streaming.
        client.expiryTimer = scheduleTokenExpiry(decoded.exp, () => {
          console.log(`WebSocket token expired, closing client: ${candidateUserId}`);
          client.close(WS_CLOSE_TOKEN_EXPIRED, "Token expired");
        });
      } catch {
        client.close(1008, "Invalid or expired token");
        return;
      }

      const clientId = `${client.userId}::${randomUUID()}`;
      this.clients.set(clientId, client);
      this.joinUserRoom(client.userId, clientId);
      websocketActiveConnections.inc();
      websocketConnectionEventsTotal.inc({ event: "connected" });

      console.log(`WebSocket client connected: ${clientId}`);

      // Handle pong responses to the heartbeat
      client.on("pong", () => {
        client.isAlive = true;
        if (client.pongTimer) clearTimeout(client.pongTimer);
        client.pongTimer = null;
      });

      // Handle incoming messages from client
      client.on("message", (rawData) => {
        void this.handleMessage(clientId, client, rawData.toString());
      });

      // Cleanup on disconnect
      client.on("close", () => {
        this.handleDisconnect(clientId, client);
      });

      client.on("error", (err) => {
        logger.error(err, `WebSocket client error (${clientId}):`);
      });

      // Acknowledge connection
      this.sendToClient(client, {
        type: "connection.ack",
        data: { clientId, userId: client.userId },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  private async handleMessage(
    clientId: string,
    client: AuthenticatedWebSocket,
    rawData: string,
  ): Promise<void> {
    // Reject messages larger than 100KB to prevent memory exhaustion
    if (rawData.length > 102_400) {
      this.sendToClient(client, {
        type: "error",
        data: { message: "Message too large" },
      });
      return;
    }

    let message: WebSocketMessage;

    try {
      message = JSON.parse(rawData) as WebSocketMessage;
    } catch {
      this.sendToClient(client, {
        type: "error",
        data: { message: "Invalid JSON payload" },
      });
      return;
    }

    switch (message?.type) {
      case "subscribe": {
        const payload = message.data as { transactionId: string; correlation_id?: string };
        if (typeof payload?.transactionId !== "string" || !payload.transactionId) break;
        const suppliedId = message.correlation_id === undefined
          ? payload.correlation_id
          : message.correlation_id;
        const correlationId = parseSubscriptionCorrelationId(suppliedId);
        if (suppliedId !== undefined && !correlationId) {
          this.sendToClient(client, {
            type: "error",
            data: { message: "Invalid correlation_id" },
          });
          break;
        }
        // Scoped authorization: the caller must own the transaction behind transaction:{id}.
        const topic = buildTransactionTopic(payload.transactionId);
        const authorization = await authorizeTransactionTopic({
          topic,
          userId: client.userId ?? "",
          findOwnedTransaction: (transactionId, userId) =>
            this.transactionModel.findById(transactionId, userId),
        });
        if (authorization.allowed === false) {
          logger.warn(
            { clientId, topic, reason: authorization.reason },
            "WebSocket subscription rejected by topic authorizer",
          );
          this.sendToClient(client, {
            type: "error",
            correlation_id: correlationId ?? null,
            data: {
              message: "Subscription not authorized for this topic",
              code: authorization.reason,
              topic,
            },
          });
          client.close(WS_CLOSE_UNAUTHORIZED_TOPIC, "Unauthorized topic");
          break;
        }

        this.subscribe(clientId, payload.transactionId);
        this.sendToClient(client, {
          type: "subscribe.ack",
          correlation_id: correlationId,
          data: { transactionId: payload.transactionId },
        });
        break;
      }

      case "unsubscribe": {
        const payload = message.data as { transactionId: string };
        if (!payload?.transactionId) break;
        this.unsubscribe(clientId, client, payload.transactionId);
        break;
      }

      case "transaction.details": {
        const payload = message.data as TransactionDetailsRequestPayload;
        if (!payload?.transactionId) break;
        await this.sendTransactionDetails(client, payload.transactionId);
        break;
      }

      default:
        this.sendToClient(client, {
          type: "error",
          data: { message: `Unknown message type: ${message?.type}` },
        });
    }
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  private subscribe(clientId: string, transactionId: string): void {
    if (!this.subscriptions.has(transactionId)) {
      this.subscriptions.set(transactionId, new Set());
    }
    this.subscriptions.get(transactionId)!.add(clientId);

    const client = this.clients.get(clientId);
    if (client) {
      client.subscriptions.add(transactionId);
    }
  }

  private joinUserRoom(userId: string, clientId: string): void {
    if (!this.userRooms.has(userId)) {
      this.userRooms.set(userId, new Set());
    }
    this.userRooms.get(userId)!.add(clientId);
  }

  private leaveUserRoom(userId: string | undefined, clientId: string): void {
    if (!userId) return;

    const room = this.userRooms.get(userId);
    if (!room) return;

    room.delete(clientId);
    if (room.size === 0) {
      this.userRooms.delete(userId);
    }
  }

  private unsubscribe(
    clientId: string,
    client: AuthenticatedWebSocket,
    transactionId: string,
  ): void {
    this.subscriptions.get(transactionId)?.delete(clientId);
    client.subscriptions.delete(transactionId);
  }

  // -------------------------------------------------------------------------
  // Broadcasting
  // -------------------------------------------------------------------------

  /**
   * Broadcast a transaction update to all clients subscribed to the given
   * transaction. Also publishes to Redis so other server instances pick it up.
   */
  async broadcastTransactionUpdate(
    payload: TransactionUpdatePayload,
  ): Promise<void> {
    const message = serializeTransactionUpdate(payload.id, payload.correlationId);

    // Publish to Redis for inter-process distribution
    if (this.redisPub) {
      try {
        await this.redisPub.publish(
          this.REDIS_CHANNEL,
          JSON.stringify({
            transactionId: payload.id,
            userId: payload.userId ?? null,
            message,
          }),
        );
      } catch (err) {
        console.warn("Redis publish failed, broadcasting locally only:", err);
      }
    }

    if (payload.userId) {
      this.broadcastToUserLocally(payload.userId, message);
      return;
    }

    this.broadcastLocally(payload.id, message);
  }

  private async sendTransactionDetails(
    client: AuthenticatedWebSocket,
    transactionId: string,
  ): Promise<void> {
    try {
      const transaction = await this.transactionModel.findById(
        transactionId,
        client.userId,
      );

      if (!transaction) {
        this.sendToClient(client, {
          type: "transaction.details.not_found",
          data: { transactionId },
        });
        return;
      }

      const response: WebSocketMessage = {
        type: "transaction.details",
        data: {
          transactionId,
          transaction,
        } satisfies TransactionDetailsResponsePayload,
      };

      this.sendToClient(client, response);
    } catch (err) {
      logger.error(err, `Failed to load transaction details (${transactionId}):`);
      this.sendToClient(client, {
        type: "error",
        data: { message: "Failed to load transaction details" },
      });
    }
  }

  /** Send a message to all locally-connected clients subscribed to transactionId. */
  private broadcastLocally(
    transactionId: string,
    message: WebSocketMessage,
  ): void {
    const subscribedClientIds = this.subscriptions.get(transactionId);
    if (!subscribedClientIds) return;

    for (const clientId of subscribedClientIds) {
      const client = this.clients.get(clientId);
      if (client && client.readyState === WebSocket.OPEN) {
        this.sendToClient(client, message);
      }
    }
  }

  /** Send a message to all locally-connected clients for a specific user. */
  private broadcastToUserLocally(
    userId: string,
    message: WebSocketMessage,
  ): void {
    const roomClientIds = this.userRooms.get(userId);
    if (!roomClientIds) return;

    for (const clientId of roomClientIds) {
      const client = this.clients.get(clientId);
      if (client && client.readyState === WebSocket.OPEN) {
        this.sendToClient(client, message);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private sendToClient(client: WebSocket, message: WebSocketMessage): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(message));
      logWebSocketDispatch(message);
    }
  }

  private extractToken(req: IncomingMessage): string | null {
    // Accept token via ?token= query param or Authorization: Bearer header
    const url = new URL(req.url ?? "/", "ws://localhost");
    const queryToken = url.searchParams.get("token");
    if (queryToken && queryToken.trim().length > 0) return queryToken.trim();

    const authHeader = req.headers["authorization"] ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match ? match[1].trim() : null;
    return token && token.length > 0 ? token : null;
  }

  private handleDisconnect(
    clientId: string,
    client: AuthenticatedWebSocket,
  ): void {
    // close and terminate can both lead here; only count the first one.
    if (this.clients.get(clientId) !== client) return;
    // Remove client from all subscription maps
    for (const transactionId of client.subscriptions) {
      this.subscriptions.get(transactionId)?.delete(clientId);
    }
    if (client.expiryTimer) clearTimeout(client.expiryTimer);
    client.expiryTimer = null;
    if (client.pongTimer) clearTimeout(client.pongTimer);
    client.pongTimer = null;
    this.leaveUserRoom(client.userId, clientId);
    this.clients.delete(clientId);
    websocketActiveConnections.dec();
    websocketConnectionEventsTotal.inc({ event: "disconnected" });
    console.log(`WebSocket client disconnected: ${clientId}`);
  }

  // -------------------------------------------------------------------------
  // Heartbeat – detect and clean up stale connections
  // -------------------------------------------------------------------------

  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(
      () => this.runHeartbeat(),
      this.heartbeatIntervalMs,
    );
    this.heartbeatInterval.unref?.();
  }

  /**
   * Ping every open socket and terminate any that has not answered with a
   * pong within `pongTimeoutMs`. Public so tests can drive a heartbeat tick.
   */
  runHeartbeat(): void {
    for (const [clientId, client] of this.clients) {
      if (client.pongTimer) continue; // previous ping still awaiting a pong
      client.isAlive = false;
      client.pongTimer = setTimeout(() => {
        client.pongTimer = null;
        if (client.isAlive) return;
        console.log(
          `Terminating unresponsive WebSocket client (no pong within ${this.pongTimeoutMs}ms): ${clientId}`,
        );
        websocketConnectionEventsTotal.inc({ event: "evicted_idle" });
        client.terminate();
        this.handleDisconnect(clientId, client);
      }, this.pongTimeoutMs);
      client.pongTimer.unref?.();
      try {
        client.ping();
      } catch (err) {
        logger.warn({ err, clientId }, "WebSocket ping failed");
      }
    }
  }

  // -------------------------------------------------------------------------
  // Redis pub/sub for horizontal scaling
  // -------------------------------------------------------------------------

  private async setupRedis(): Promise<void> {
    if (!process.env.REDIS_URL) return;

    this.redisPub = createClient({
      url: process.env.REDIS_URL,
    }) as RedisClientType;

    this.redisSub = createClient({
      url: process.env.REDIS_URL,
    }) as RedisClientType;

    await this.redisPub.connect();
    await this.redisSub.connect();

    await this.redisSub.subscribe(this.REDIS_CHANNEL, (rawMessage: string) => {
      try {
        const { transactionId, userId, message } = JSON.parse(rawMessage) as {
          transactionId: string;
          userId?: string | null;
          message: WebSocketMessage;
        };

        if (typeof userId === "string" && userId.length > 0) {
          this.broadcastToUserLocally(userId, message);
          return;
        }

        // Only broadcast locally – the publishing instance already did so
        this.broadcastLocally(transactionId, message);
      } catch (err) {
        logger.error(err, "Failed to handle Redis message:");
      }
    });

    console.log("WebSocket: Redis pub/sub connected");
  }

  // -------------------------------------------------------------------------
  // Shutdown
  // -------------------------------------------------------------------------

  async close(): Promise<void> {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }
    for (const client of this.clients.values()) {
      if (client.pongTimer) clearTimeout(client.pongTimer);
      client.pongTimer = null;
    }
    try {
      await this.redisSub?.unsubscribe();
      await this.redisSub?.disconnect();
      await this.redisPub?.disconnect();
    } catch (err) {
      logger.warn({ err }, "WebSocket Redis pub/sub teardown failed");
    }
    this.wss.close();

    if (WebSocketManager.activeInstance === this) {
      WebSocketManager.activeInstance = null;
    }
  }

  /** Returns the number of currently connected clients. */
  get connectionCount(): number {
    return this.clients.size;
  }

  /** Returns the number of open sockets held by a user. */
  connectionCountForUser(userId: string): number {
    return this.userRooms.get(userId)?.size ?? 0;
  }

  static getInstance(): WebSocketManager | null {
    return WebSocketManager.activeInstance;
  }
}
