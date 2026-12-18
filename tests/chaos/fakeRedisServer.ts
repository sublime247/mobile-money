import { AddressInfo, createServer, Server, Socket } from "net";

/**
 * Minimal in-process Redis speaking RESP2, just enough for the real
 * node-redis client. Lets chaos tests exercise genuine socket failures
 * (ECONNREFUSED, dropped connections, silent servers) without a Redis binary.
 */
export class FakeRedisServer {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly data = new Map<string, string>();
  private port = 0;
  /** When true, commands are accepted but never answered. */
  hanging = false;
  /** Names of the commands received, oldest first. */
  readonly received: string[] = [];

  get url(): string {
    return `redis://127.0.0.1:${this.port}`;
  }

  /** Starts listening; restarts reuse the original port. */
  async start(): Promise<void> {
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", resolve);
    });
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  /** Drops every connection and refuses new ones (ECONNREFUSED). */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    const closed = new Promise((resolve) => server.close(resolve));
    this.sockets.forEach((socket) => socket.destroy());
    await closed;
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => undefined);

    let buffer = "";
    let queued: string[][] | null = null; // commands inside MULTI
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        const parsed = readCommand(buffer);
        if (!parsed) return;
        buffer = parsed.rest;
        const name = parsed.args[0].toUpperCase();
        this.received.push(name);
        if (this.hanging) continue;

        if (name === "MULTI") {
          queued = [];
          socket.write("+OK\r\n");
        } else if (name === "EXEC") {
          const replies = (queued ?? []).map((args) => this.reply(args));
          queued = null;
          socket.write(`*${replies.length}\r\n${replies.join("")}`);
        } else if (queued) {
          queued.push(parsed.args);
          socket.write("+QUEUED\r\n");
        } else {
          socket.write(this.reply(parsed.args));
        }
      }
    });
  }

  private reply([command, key, ...rest]: string[]): string {
    switch (command.toUpperCase()) {
      case "PING":
        return "+PONG\r\n";
      case "GET": {
        const value = this.data.get(key);
        return value === undefined
          ? "$-1\r\n"
          : `$${value.length}\r\n${value}\r\n`;
      }
      case "SET":
        this.data.set(key, rest[0]);
        return "+OK\r\n";
      case "SETEX":
        this.data.set(key, rest[1]);
        return "+OK\r\n";
      case "DEL":
        return `:${this.data.delete(key) ? 1 : 0}\r\n`;
      case "INCR": {
        const next = Number(this.data.get(key) ?? 0) + 1;
        this.data.set(key, String(next));
        return `:${next}\r\n`;
      }
      case "EVAL": // token bucket: allowed, remaining, retryAfterMs
        return "*3\r\n:1\r\n:9\r\n:0\r\n";
      case "ZCARD":
      case "ZADD":
      case "EXPIRE":
      case "PEXPIRE":
        return ":1\r\n";
      case "ZREMRANGEBYSCORE":
      case "PUBLISH":
        return ":0\r\n";
      default: // CLIENT SETINFO, QUIT, ...
        return "+OK\r\n";
    }
  }
}

/** Reads one RESP array of bulk strings, or null when it is incomplete. */
function readCommand(buffer: string): { args: string[]; rest: string } | null {
  const header = /^\*(\d+)\r\n/.exec(buffer);
  if (!header) return null;
  let offset = header[0].length;
  const args: string[] = [];
  for (let i = 0; i < Number(header[1]); i++) {
    const length = /^\$(\d+)\r\n/.exec(buffer.slice(offset));
    if (!length) return null;
    offset += length[0].length;
    const end = offset + Number(length[1]);
    if (buffer.length < end + 2) return null;
    args.push(buffer.slice(offset, end));
    offset = end + 2;
  }
  return { args, rest: buffer.slice(offset) };
}
