import { createServer, Server } from "http";
import type { Socket } from "net";
import { WebSocket } from "ws";
import jwt from "jsonwebtoken";
import { WebSocketManager, WS_CLOSE_CONNECTION_LIMIT } from "../src/websocket";
import { register } from "../src/monitoring/metrics";

const TEST_SECRET = "test-jwt-secret";
const TEST_PORT = 9877;

function makeToken(
  payload: object = { userId: "user-1", email: "u@test.com" },
) {
  return jwt.sign(payload, TEST_SECRET, { expiresIn: "1h" });
}

function waitForMessage(ws: WebSocket): Promise<object> {
  return new Promise((resolve, reject) => {
    ws.once("message", (raw) => {
      try {
        resolve(JSON.parse(raw.toString()));
      } catch (e) {
        reject(e);
      }
    });
    ws.once("error", reject);
  });
}

function waitForClose(
  ws: WebSocket,
): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reasonBuf) =>
      resolve({ code, reason: reasonBuf.toString() }),
    );
  });
}

describe("WebSocketManager", () => {
  let manager: WebSocketManager;
  let baseUrl: string;
  let httpServer: Server;
  const sockets = new Set<Socket>();

  beforeAll((done) => {
    process.env.JWT_SECRET = TEST_SECRET;
    httpServer = createServer();
    httpServer.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    manager = new WebSocketManager(httpServer);
    httpServer.listen(TEST_PORT, done);
    baseUrl = `ws://localhost:${TEST_PORT}`;
  });

  afterAll(async () => {
    await manager.close();
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => httpServer.close(resolve));
  }, 15_000);

  // ---------------------------------------------------------------------------
  // Authentication
  // ---------------------------------------------------------------------------

  describe("authentication", () => {
    it("rejects connections with no token", async () => {
      const ws = new WebSocket(baseUrl);
      const { code } = await waitForClose(ws);
      expect(code).toBe(1008);
    });

    it("rejects connections with an invalid token", async () => {
      const ws = new WebSocket(`${baseUrl}?token=not-a-valid-jwt`);
      const { code } = await waitForClose(ws);
      expect(code).toBe(1008);
    });

    it("accepts connections with a valid Bearer token", async () => {
      const token = makeToken();
      const ws = new WebSocket(baseUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const msg = (await waitForMessage(ws)) as {
        type: string;
        data: { userId: string };
      };
      expect(msg.type).toBe("connection.ack");
      expect(msg.data.userId).toBe("user-1");
      ws.close();
    });

    it("accepts connections with a valid ?token= query parameter", async () => {
      const token = makeToken();
      const ws = new WebSocket(`${baseUrl}?token=${token}`);
      const msg = (await waitForMessage(ws)) as { type: string };
      expect(msg.type).toBe("connection.ack");
      ws.close();
    });

    it("falls back to sub claim when userId is absent", async () => {
      const token = makeToken({ sub: "sub-user-99", email: "s@test.com" });
      const ws = new WebSocket(`${baseUrl}?token=${token}`);
      const msg = (await waitForMessage(ws)) as {
        type: string;
        data: { userId: string };
      };
      expect(msg.type).toBe("connection.ack");
      expect(msg.data.userId).toBe("sub-user-99");
      ws.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Subscribe / Unsubscribe
  // ---------------------------------------------------------------------------

  describe("subscribe / unsubscribe", () => {
    it("acknowledges a valid subscribe message", async () => {
      const ws = new WebSocket(`${baseUrl}?token=${makeToken()}`);
      await waitForMessage(ws); // connection.ack

      ws.send(
        JSON.stringify({
          type: "subscribe",
          data: { transactionId: "tx-abc" },
        }),
      );
      const ack = (await waitForMessage(ws)) as {
        type: string;
        data: { transactionId: string };
      };
      expect(ack.type).toBe("subscribe.ack");
      expect(ack.data.transactionId).toBe("tx-abc");
      ws.close();
    });

    it("returns an error for unknown message types", async () => {
      const ws = new WebSocket(`${baseUrl}?token=${makeToken()}`);
      await waitForMessage(ws); // connection.ack

      ws.send(JSON.stringify({ type: "unknown.type", data: {} }));
      const err = (await waitForMessage(ws)) as {
        type: string;
        data: { message: string };
      };
      expect(err.type).toBe("error");
      expect(err.data.message).toMatch(/unknown message type/i);
      ws.close();
    });

    it("returns an error for malformed JSON", async () => {
      const ws = new WebSocket(`${baseUrl}?token=${makeToken()}`);
      await waitForMessage(ws); // connection.ack

      ws.send("this is not json");
      const err = (await waitForMessage(ws)) as {
        type: string;
        data: { message: string };
      };
      expect(err.type).toBe("error");
      expect(err.data.message).toMatch(/invalid json/i);
      ws.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Broadcasting
  // ---------------------------------------------------------------------------

  describe("broadcastTransactionUpdate", () => {
    it("delivers a status update to subscribed clients", async () => {
      const ws = new WebSocket(`${baseUrl}?token=${makeToken()}`);
      await waitForMessage(ws); // connection.ack

      ws.send(
        JSON.stringify({
          type: "subscribe",
          data: { transactionId: "tx-broadcast-1" },
        }),
      );
      await waitForMessage(ws); // subscribe.ack

      const broadcastPromise = waitForMessage(ws);
      await manager.broadcastTransactionUpdate({
        id: "tx-broadcast-1",
        status: "completed",
      });
      const update = (await broadcastPromise) as {
        type: string;
        data: { id: string; status: string };
      };
      expect(update.type).toBe("transaction.updated");
      expect(update.data.id).toBe("tx-broadcast-1");
      expect(update.data.status).toBe("completed");
      ws.close();
    });

    it("does not deliver updates to unsubscribed clients", async () => {
      const ws = new WebSocket(`${baseUrl}?token=${makeToken()}`);
      await waitForMessage(ws); // connection.ack

      // Subscribe to a different transaction
      ws.send(
        JSON.stringify({
          type: "subscribe",
          data: { transactionId: "tx-other" },
        }),
      );
      await waitForMessage(ws); // subscribe.ack

      const received: unknown[] = [];
      ws.on("message", (data) => {
        received.push(JSON.parse(data.toString()));
      });

      await manager.broadcastTransactionUpdate({
        id: "tx-not-subscribed",
        status: "failed",
      });

      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      expect(received).toHaveLength(0);
      ws.close();
    });

    it("stops delivering updates after unsubscribe", async () => {
      const ws = new WebSocket(`${baseUrl}?token=${makeToken()}`);
      await waitForMessage(ws); // connection.ack

      ws.send(
        JSON.stringify({
          type: "subscribe",
          data: { transactionId: "tx-unsub" },
        }),
      );
      await waitForMessage(ws); // subscribe.ack

      // Unsubscribe
      ws.send(
        JSON.stringify({
          type: "unsubscribe",
          data: { transactionId: "tx-unsub" },
        }),
      );

      // Small delay to let the unsubscribe message reach the server
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const received: unknown[] = [];
      ws.on("message", (data) => {
        received.push(JSON.parse(data.toString()));
      });

      await manager.broadcastTransactionUpdate({
        id: "tx-unsub",
        status: "pending",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      expect(received).toHaveLength(0);
      ws.close();
    });
  });

  // ---------------------------------------------------------------------------
  // connectionCount
  // ---------------------------------------------------------------------------

  describe("connectionCount", () => {
    it("tracks the number of connected clients", async () => {
      const before = manager.connectionCount;

      const ws1 = new WebSocket(
        `${baseUrl}?token=${makeToken({ userId: "c1", email: "c1@t.com" })}`,
      );
      const ws2 = new WebSocket(
        `${baseUrl}?token=${makeToken({ userId: "c2", email: "c2@t.com" })}`,
      );

      await waitForMessage(ws1);
      await waitForMessage(ws2);

      expect(manager.connectionCount).toBe(before + 2);

      ws1.close();
      ws2.close();
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(manager.connectionCount).toBe(before);
    });
  });
});

// ---------------------------------------------------------------------------
// Resource limits (#2670): per-user cap and heartbeat eviction
// ---------------------------------------------------------------------------

describe("WebSocketManager resource limits", () => {
  const LIMIT_PORT = 9878;
  const limitUrl = `ws://localhost:${LIMIT_PORT}`;
  let manager: WebSocketManager;
  let httpServer: Server;
  const sockets = new Set<Socket>();
  const open: WebSocket[] = [];

  async function connect(
    userId: string,
    options: { autoPong?: boolean } = {},
  ): Promise<WebSocket> {
    const ws = new WebSocket(
      `${limitUrl}?token=${makeToken({ userId, email: `${userId}@t.com` })}`,
      options,
    );
    open.push(ws);
    await waitForMessage(ws); // connection.ack
    return ws;
  }

  async function metricValue(
    name: string,
    labels: Record<string, string> = {},
  ) {
    const metric = await register.getSingleMetric(name)?.get();
    const match = metric?.values.find((v) =>
      Object.entries(labels).every(([k, val]) => v.labels[k] === val),
    );
    return match?.value ?? 0;
  }

  beforeAll((done) => {
    process.env.JWT_SECRET = TEST_SECRET;
    httpServer = createServer();
    httpServer.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    manager = new WebSocketManager(httpServer, {
      maxConnectionsPerUser: 2,
      heartbeatIntervalMs: 60_000, // driven manually via runHeartbeat()
      pongTimeoutMs: 100,
    });
    httpServer.listen(LIMIT_PORT, done);
  });

  afterEach(async () => {
    open.splice(0).forEach((ws) => ws.terminate());
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  afterAll(async () => {
    await manager.close();
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => httpServer.close(resolve));
  }, 15_000);

  it("defaults to 5 sockets per user, 30s ping interval and 10s pong timeout", () => {
    const defaults = new WebSocketManager(createServer()) as unknown as {
      maxConnectionsPerUser: number;
      heartbeatIntervalMs: number;
      pongTimeoutMs: number;
      close: () => Promise<void>;
    };
    expect(defaults.maxConnectionsPerUser).toBe(5);
    expect(defaults.heartbeatIntervalMs).toBe(30_000);
    expect(defaults.pongTimeoutMs).toBe(10_000);
    return defaults.close();
  });

  it("rejects a connection once the user reaches the per-user cap", async () => {
    const rejectedBefore = await metricValue(
      "websocket_connection_events_total",
      { event: "rejected_user_cap" },
    );
    await connect("cap-user");
    await connect("cap-user");
    expect(manager.connectionCountForUser("cap-user")).toBe(2);

    const third = new WebSocket(
      `${limitUrl}?token=${makeToken({ userId: "cap-user", email: "c@t.com" })}`,
    );
    open.push(third);
    const { code, reason } = await waitForClose(third);

    expect(code).toBe(WS_CLOSE_CONNECTION_LIMIT);
    expect(reason).toMatch(/too many connections/i);
    expect(manager.connectionCountForUser("cap-user")).toBe(2);
    expect(
      await metricValue("websocket_connection_events_total", {
        event: "rejected_user_cap",
      }),
    ).toBe(rejectedBefore + 1);
  });

  it("does not count other users' sockets against the cap", async () => {
    await connect("cap-a");
    await connect("cap-a");
    const other = await connect("cap-b");
    expect(other.readyState).toBe(WebSocket.OPEN);
  });

  it("frees a slot when one of the user's sockets disconnects", async () => {
    const first = await connect("cap-free");
    await connect("cap-free");
    first.close();
    await waitForClose(first);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const replacement = await connect("cap-free");
    expect(replacement.readyState).toBe(WebSocket.OPEN);
    expect(manager.connectionCountForUser("cap-free")).toBe(2);
  });

  it("terminates a socket that does not answer a ping within the pong timeout", async () => {
    const evictedBefore = await metricValue(
      "websocket_connection_events_total",
      { event: "evicted_idle" },
    );
    const idle = await connect("idle-user", { autoPong: false });
    const alive = await connect("alive-user");
    const idleClosed = waitForClose(idle);

    manager.runHeartbeat();
    const { code } = await idleClosed;

    expect(code).toBe(1006); // terminated without a close frame
    expect(manager.connectionCountForUser("idle-user")).toBe(0);
    expect(alive.readyState).toBe(WebSocket.OPEN);
    expect(manager.connectionCountForUser("alive-user")).toBe(1);
    expect(
      await metricValue("websocket_connection_events_total", {
        event: "evicted_idle",
      }),
    ).toBe(evictedBefore + 1);
  });

  it("keeps sockets that answer pings open across heartbeats", async () => {
    const ws = await connect("pong-user");
    manager.runHeartbeat();
    await new Promise((resolve) => setTimeout(resolve, 250));
    manager.runHeartbeat();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(manager.connectionCountForUser("pong-user")).toBe(1);
  });

  it("tracks open connections in the websocket_active_connections gauge", async () => {
    const before = await metricValue("websocket_active_connections");
    const ws = await connect("gauge-user");
    expect(await metricValue("websocket_active_connections")).toBe(before + 1);
    ws.close();
    await waitForClose(ws);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await metricValue("websocket_active_connections")).toBe(before);
  });
});
