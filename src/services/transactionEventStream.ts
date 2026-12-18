/**
 * Server-Sent Events stream for transaction progress.
 *
 * Every published event gets a monotonic sequence id. The most recent events
 * are retained in a bounded ring buffer so a client that reconnects with a
 * `Last-Event-ID` header can replay everything it missed while it was
 * disconnected, in order, without the server holding per-client state.
 *
 * When the requested id has already been evicted from the ring buffer (client
 * was away longer than the buffer window), the stream emits a `stream-gap`
 * control event describing what was lost before replaying what remains, so the
 * client knows its view is incomplete instead of silently missing events.
 *
 * Optionally (#2671) every event is also appended to a Redis Stream (see
 * `RedisStreamEventStore`). On reconnect, when the requested id predates the
 * in-process ring buffer (for example after a restart or deploy), the missed
 * events are read back from the stream before the client switches to the live
 * feed. Live events that arrive during that read are held and flushed after
 * the replay, so ordering is preserved and nothing is delivered twice.
 */
import { EventEmitter } from "events";
import type { Request, Response } from "express";

/** Event name used for live/replayed transaction events. Deliberately omitted
 *  from the frame so plain `EventSource.onmessage` consumers receive it. */
const TRANSACTION_EVENT = "transaction-event";

const DEFAULT_REPLAY_BUFFER_SIZE = 100;
const DEFAULT_HEARTBEAT_MS = 15000;
const DEFAULT_RETRY_MS = 3000;

export interface TransactionStreamEvent {
  transactionId: string;
  /** Owner of the transaction. Events are only delivered to that user. */
  userId?: string;
  status?: string;
  correlation_id?: string | null;
  step?: string;
  message?: string;
  timestamp?: number;
  [key: string]: unknown;
}

export interface BufferedTransactionEvent extends TransactionStreamEvent {
  id: number;
  timestamp: number;
}

export type LastEventId =
  | { kind: "absent" }
  | { kind: "invalid"; raw: string }
  | { kind: "valid"; value: number };

export interface ReplayResult {
  /** Retained events with `id > lastEventId`, oldest first. */
  events: BufferedTransactionEvent[];
  /** Set when the requested id predates the oldest retained event. */
  gap: { requestedId: number; oldestRetainedId: number } | null;
}

export interface TransactionStreamStats {
  connections: number;
  listeners: number;
  heartbeats: number;
  bufferedEvents: number;
  nextEventId: number;
}

/**
 * Durable replay log. Implementations must keep events in id order and may
 * trim old entries; `readAfter` reports the oldest id still retained so the
 * stream can tell the client about anything that was trimmed.
 */
export interface TransactionEventStore {
  append(event: BufferedTransactionEvent): Promise<void>;
  readAfter(lastEventId: number): Promise<{
    events: BufferedTransactionEvent[];
    oldestRetainedId: number | null;
  }>;
  /** Most recent events, oldest first, used to warm the in-process buffer. */
  readLatest(count: number): Promise<BufferedTransactionEvent[]>;
}

/** Subset of the node-redis v4 client used by `RedisStreamEventStore`. */
export interface RedisStreamClient {
  xAdd(
    key: string,
    id: string,
    message: Record<string, string>,
    options?: unknown,
  ): Promise<unknown>;
  xRange(
    key: string,
    start: string,
    end: string,
    options?: { COUNT?: number },
  ): Promise<Array<{ id: string; message: Record<string, string> }>>;
  xRevRange(
    key: string,
    start: string,
    end: string,
    options?: { COUNT?: number },
  ): Promise<Array<{ id: string; message: Record<string, string> }>>;
}

const DEFAULT_STREAM_KEY = "sse:transaction-events";
const DEFAULT_STREAM_MAXLEN = 1000;

/**
 * Redis Streams replay log. Entries use auto-generated stream ids and carry
 * the SSE event id in the payload; the stream is capped (approximately) at
 * `maxLen` entries, which defines the retention window.
 */
export class RedisStreamEventStore implements TransactionEventStore {
  constructor(
    private readonly client: RedisStreamClient,
    private readonly key = process.env.SSE_REPLAY_STREAM_KEY ||
      DEFAULT_STREAM_KEY,
    private readonly maxLen = envInt(
      "SSE_REPLAY_STREAM_MAXLEN",
      DEFAULT_STREAM_MAXLEN,
    ),
  ) {}

  async append(event: BufferedTransactionEvent): Promise<void> {
    await this.client.xAdd(
      this.key,
      "*",
      { eventId: String(event.id), payload: JSON.stringify(event) },
      {
        TRIM: {
          strategy: "MAXLEN",
          strategyModifier: "~",
          threshold: this.maxLen,
        },
      },
    );
  }

  async readAfter(lastEventId: number) {
    const entries = await this.client.xRange(this.key, "-", "+", {
      COUNT: this.maxLen * 2,
    });
    const events = entries
      .map((entry) => decodeStreamEntry(entry.message))
      .filter((e): e is BufferedTransactionEvent => e !== null);
    return {
      events: events.filter((e) => e.id > lastEventId),
      oldestRetainedId: events.length > 0 ? events[0].id : null,
    };
  }

  async readLatest(count: number): Promise<BufferedTransactionEvent[]> {
    const entries = await this.client.xRevRange(this.key, "+", "-", {
      COUNT: count,
    });
    return entries
      .map((entry) => decodeStreamEntry(entry.message))
      .filter((e): e is BufferedTransactionEvent => e !== null)
      .reverse();
  }
}

function decodeStreamEntry(
  message: Record<string, string>,
): BufferedTransactionEvent | null {
  try {
    const event = JSON.parse(message.payload) as BufferedTransactionEvent;
    return Number.isSafeInteger(event?.id) ? event : null;
  } catch {
    return null;
  }
}

export interface TransactionStreamClient {
  userId: string;
  transactionId?: string;
}

const emitter = new EventEmitter();
// One listener per open stream; connections are tracked explicitly via
// getTransactionStreamStats() rather than by warning thresholds.
emitter.setMaxListeners(0);

let buffer: BufferedTransactionEvent[] = [];
let nextEventId = 1;
const activeConnections = new Set<symbol>();
const heartbeatTimers = new Set<NodeJS.Timeout>();
let eventStore: TransactionEventStore | null = null;

function envInt(name: string, fallback: number, min = 1): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= min ? Math.floor(raw) : fallback;
}

/**
 * Installs (or, with `null`, removes) the durable replay log and warms the
 * in-process buffer from it so ids keep increasing across restarts.
 */
export async function configureTransactionEventStore(
  store: TransactionEventStore | null,
): Promise<void> {
  eventStore = store;
  if (!store) return;
  try {
    const latest = await store.readLatest(replayBufferSize());
    if (latest.length === 0) return;
    const newestId = latest[latest.length - 1].id;
    if (newestId >= nextEventId) nextEventId = newestId + 1;
    if (buffer.length === 0) buffer = latest;
  } catch (err) {
    console.warn("[SSE] Failed to warm replay buffer from event store", err);
  }
}

/** Capacity of the replay ring buffer — overridable for tests/deployments. */
export function replayBufferSize(): number {
  return envInt("SSE_REPLAY_BUFFER_SIZE", DEFAULT_REPLAY_BUFFER_SIZE);
}

/**
 * Appends an event to the ring buffer and broadcasts it to connected streams.
 * Synchronous: subscribers observe the event before this function returns,
 * which lets streams replay from a snapshot without a subscribe/replay race.
 */
export function publishTransactionEvent(
  event: TransactionStreamEvent,
): BufferedTransactionEvent {
  const buffered: BufferedTransactionEvent = {
    ...event,
    id: nextEventId++,
    timestamp: event.timestamp ?? Date.now(),
  };

  buffer.push(buffered);
  const capacity = replayBufferSize();
  if (buffer.length > capacity) {
    buffer.splice(0, buffer.length - capacity);
  }

  emitter.emit(TRANSACTION_EVENT, buffered);
  eventStore?.append(buffered).catch((err) => {
    console.warn("[SSE] Failed to append event to replay stream", err);
  });
  return buffered;
}

/**
 * Parses the `Last-Event-ID` request header.
 * Anything that is not a non-negative safe integer is reported as invalid
 * rather than guessed at — a corrupt client id must not crash the stream.
 */
export function parseLastEventId(
  header: string | string[] | undefined,
): LastEventId {
  if (header === undefined) return { kind: "absent" };

  const raw =
    (Array.isArray(header) ? header[header.length - 1] : header) ?? "";
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { kind: "invalid", raw: trimmed };

  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { kind: "invalid", raw: trimmed };
  return { kind: "valid", value };
}

/**
 * Events a client with `lastEventId` still needs, plus a gap notice when the
 * requested position has already been evicted from the ring buffer.
 */
export function getReplayEvents(lastEventId: number): ReplayResult {
  if (buffer.length === 0) return { events: [], gap: null };

  const oldestRetainedId = buffer[0].id;
  if (lastEventId < oldestRetainedId - 1) {
    return {
      events: [...buffer],
      gap: { requestedId: lastEventId, oldestRetainedId },
    };
  }

  return { events: buffer.filter((e) => e.id > lastEventId), gap: null };
}

/** Live + buffered event counts, and the listener/timer bookkeeping used to
 *  assert that disconnected clients leave nothing behind. */
export function getTransactionStreamStats(): TransactionStreamStats {
  return {
    connections: activeConnections.size,
    listeners: emitter.listenerCount(TRANSACTION_EVENT),
    heartbeats: heartbeatTimers.size,
    bufferedEvents: buffer.length,
    nextEventId,
  };
}

/**
 * Drops all buffered events, listeners, heartbeats and the id counter.
 * For tests and process teardown — production code never needs it.
 */
export function resetTransactionEventStream(): void {
  for (const timer of heartbeatTimers) clearInterval(timer);
  heartbeatTimers.clear();
  activeConnections.clear();
  emitter.removeAllListeners();
  buffer = [];
  nextEventId = 1;
  eventStore = null;
}

function isEventVisible(
  event: BufferedTransactionEvent,
  client: TransactionStreamClient,
): boolean {
  if (client.transactionId && event.transactionId !== client.transactionId) {
    return false;
  }
  if (event.userId) return event.userId === client.userId;
  // Ownerless events are only shown to a client that explicitly subscribed to
  // that exact transaction (whose ownership was verified at connect time).
  return Boolean(client.transactionId);
}

function encodeEventFrame(event: BufferedTransactionEvent): string {
  return `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
}

function encodeControlFrame(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Same rule as `getReplayEvents`: a gap exists when ids between the
 *  requested position and the oldest retained event are gone. */
function detectGap(
  lastEventId: number,
  oldestRetainedId: number | null,
): ReplayResult["gap"] {
  if (oldestRetainedId === null || lastEventId >= oldestRetainedId - 1) {
    return null;
  }
  return { requestedId: lastEventId, oldestRetainedId };
}

/**
 * Upgrades `res` to an SSE stream: replays missed events for
 * `Last-Event-ID`, then delivers live events until the client disconnects.
 * All per-connection state (listener + heartbeat timer) is released on close.
 */
export function attachTransactionStream(
  req: Request,
  res: Response,
  client: TransactionStreamClient,
): void {
  const token = Symbol("transaction-stream");
  activeConnections.add(token);
  let closed = false;

  const write = (frame: string): void => {
    if (closed || res.writableEnded) return;
    try {
      res.write(frame);
    } catch {
      cleanup();
    }
  };

  // While a replay from the durable store is in flight, live events are
  // held here and flushed afterwards; `lastSentId` drops duplicates.
  let pendingLive: BufferedTransactionEvent[] | null = null;
  let lastSentId = 0;

  const send = (event: BufferedTransactionEvent): void => {
    if (event.id <= lastSentId || !isEventVisible(event, client)) return;
    lastSentId = event.id;
    write(encodeEventFrame(event));
  };

  const onEvent = (event: BufferedTransactionEvent): void => {
    if (pendingLive) pendingLive.push(event);
    else send(event);
  };

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, no-transform");
  res.setHeader("Connection", "keep-alive");
  // Bypass proxy buffering so frames reach the client immediately.
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  // Subscribe before replaying. publish() is synchronous, so there is no
  // window in which an event could be neither replayed nor delivered live.
  emitter.on(TRANSACTION_EVENT, onEvent);
  write(`retry: ${envInt("SSE_RETRY_MS", DEFAULT_RETRY_MS)}\n: connected\n\n`);

  const lastEventId = parseLastEventId(req.headers["last-event-id"]);
  if (lastEventId.kind === "invalid") {
    write(
      `: invalid last-event-id "${lastEventId.raw}", resuming live stream\n\n`,
    );
  } else if (lastEventId.kind === "valid") {
    const { events, gap } = getReplayEvents(lastEventId.value);
    const store = eventStore;
    if (gap && store) {
      // The in-process buffer no longer covers the requested id: catch up
      // from the Redis Stream before switching to the live feed.
      pendingLive = [];
      void replayFromStore(store, lastEventId.value, events, gap);
    } else {
      if (gap) write(encodeControlFrame("stream-gap", gap));
      for (const event of events) send(event);
    }
  }

  async function replayFromStore(
    store: TransactionEventStore,
    lastId: number,
    localEvents: BufferedTransactionEvent[],
    localGap: NonNullable<ReplayResult["gap"]>,
  ): Promise<void> {
    let replay = localEvents;
    let gap: ReplayResult["gap"] = localGap;
    try {
      const stored = await store.readAfter(lastId);
      const byId = new Map<number, BufferedTransactionEvent>();
      for (const e of stored.events) byId.set(e.id, e);
      for (const e of localEvents) byId.set(e.id, e);
      replay = [...byId.values()].sort((a, b) => a.id - b.id);
      gap = detectGap(
        lastId,
        stored.oldestRetainedId ?? localGap.oldestRetainedId,
      );
    } catch (err) {
      console.warn("[SSE] Replay stream read failed; using local buffer", err);
    }
    if (gap) write(encodeControlFrame("stream-gap", gap));
    for (const event of replay) send(event);
    const held = pendingLive ?? [];
    pendingLive = null;
    for (const event of held) send(event);
  }

  const heartbeat = setInterval(
    () => {
      write(": ping\n\n");
    },
    envInt("SSE_HEARTBEAT_MS", DEFAULT_HEARTBEAT_MS),
  );
  heartbeat.unref?.();
  heartbeatTimers.add(heartbeat);

  function cleanup(): void {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    heartbeatTimers.delete(heartbeat);
    emitter.off(TRANSACTION_EVENT, onEvent);
    activeConnections.delete(token);
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // Connection already gone — nothing left to release.
      }
    }
  }

  res.on("close", cleanup);
  res.on("error", cleanup);
  req.on("close", cleanup);
  req.on("error", cleanup);
}
