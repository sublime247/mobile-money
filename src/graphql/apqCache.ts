import logger from "../utils/logger";
/**
 * APQ Redis Cache Adapter
 *
 * Implements the KeyValueCache interface expected by Apollo Server's
 * persistedQueries option. Stores query hash → query string mappings
 * in Redis with an explicit TTL (default 24 h) on every entry.
 *
 * Failure policy: if Redis is unavailable, reads and writes go to a bounded
 * in-memory LRU fallback (default 1,000 entries) so arbitrary client hashes
 * cannot grow process memory without limit, and the server never crashes
 * due to cache downtime.
 */

import Redis from "ioredis";
import {
  apqCacheEvictionsTotal,
  apqCacheRequestsTotal,
  apqCacheSize,
} from "../monitoring/metrics";

export interface KeyValueCache {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, options?: { ttl?: number }): Promise<void>;
  delete(key: string): Promise<boolean | void>;
}

const APQ_KEY_PREFIX = "apq:";
export const APQ_DEFAULT_TTL_SECONDS = 86_400; // 24 h
export const APQ_DEFAULT_MEMORY_MAX_ENTRIES = 1_000;

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** TTL applied to every persisted query entry (env APQ_TTL_SECONDS). */
export function apqTtlSeconds(): number {
  return positiveInt(process.env.APQ_TTL_SECONDS, APQ_DEFAULT_TTL_SECONDS);
}

/** Max entries in the in-memory fallback (env APQ_MEMORY_MAX_ENTRIES). */
export function apqMemoryMaxEntries(): number {
  return positiveInt(
    process.env.APQ_MEMORY_MAX_ENTRIES,
    APQ_DEFAULT_MEMORY_MAX_ENTRIES,
  );
}

/**
 * Size-capped in-memory APQ cache with LRU eviction and per-entry TTL.
 * A Map keeps insertion order, so re-inserting on access makes the first key
 * the least recently used one.
 */
export class InMemoryLRUAPQCache implements KeyValueCache {
  private entries = new Map<string, { value: string; expiresAt: number }>();

  constructor(
    private readonly maxEntries = apqMemoryMaxEntries(),
    private readonly ttlSeconds = apqTtlSeconds(),
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  async get(key: string): Promise<string | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      apqCacheSize.set(this.entries.size);
      return undefined;
    }
    // Refresh recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  async set(
    key: string,
    value: string,
    options?: { ttl?: number },
  ): Promise<void> {
    const ttl = options?.ttl && options.ttl > 0 ? options.ttl : this.ttlSeconds;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + ttl * 1000 });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
      apqCacheEvictionsTotal.inc();
    }
    apqCacheSize.set(this.entries.size);
  }

  async delete(key: string): Promise<boolean> {
    const deleted = this.entries.delete(key);
    apqCacheSize.set(this.entries.size);
    return deleted;
  }
}

export class RedisAPQCache implements KeyValueCache {
  private client: Redis;
  private ttl: number;
  private available = true;
  private readonly fallback: InMemoryLRUAPQCache;

  constructor(
    client: Redis,
    ttlSeconds = apqTtlSeconds(),
    fallback = new InMemoryLRUAPQCache(apqMemoryMaxEntries(), ttlSeconds),
  ) {
    this.client = client;
    this.ttl = ttlSeconds;
    this.fallback = fallback;

    // Track Redis availability so we can degrade gracefully
    this.client.on("error", () => {
      if (this.available) {
        console.warn("[APQ] Redis unavailable — falling back to full queries");
        this.available = false;
      }
    });

    this.client.on("ready", () => {
      if (!this.available) {
        console.log("[APQ] Redis reconnected — persisted queries re-enabled");
        this.available = true;
      }
    });
  }

  async get(key: string): Promise<string | undefined> {
    if (this.available) {
      try {
        const value = await this.client.get(`${APQ_KEY_PREFIX}${key}`);
        apqCacheRequestsTotal.inc({
          backend: "redis",
          result: value == null ? "miss" : "hit",
        });
        return value ?? undefined;
      } catch (err) {
        console.warn("[APQ] Redis get failed", { key, err });
      }
    }
    const value = await this.fallback.get(key);
    apqCacheRequestsTotal.inc({
      backend: "memory",
      result: value === undefined ? "miss" : "hit",
    });
    return value;
  }

  async set(
    key: string,
    value: string,
    options?: { ttl?: number },
  ): Promise<void> {
    // Always write with an explicit, positive TTL so no entry lives forever.
    const ttl = options?.ttl && options.ttl > 0 ? options.ttl : this.ttl;
    if (this.available) {
      try {
        await this.client.set(`${APQ_KEY_PREFIX}${key}`, value, "EX", ttl);
        return;
      } catch (err) {
        console.warn("[APQ] Redis set failed", { key, err });
      }
    }
    await this.fallback.set(key, value, { ttl });
  }

  async delete(key: string): Promise<boolean> {
    const fromMemory = await this.fallback.delete(key);
    if (!this.available) return fromMemory;
    try {
      const deleted = await this.client.del(`${APQ_KEY_PREFIX}${key}`);
      return deleted > 0 || fromMemory;
    } catch (err) {
      console.warn("[APQ] Redis delete failed", { key, err });
      return fromMemory;
    }
  }
}

/**
 * Creates a RedisAPQCache backed by a dedicated ioredis connection.
 * Uses a separate connection from the main Redis client so APQ cache
 * errors don't interfere with sessions, locks, or queues.
 */
export function createAPQCache(): RedisAPQCache {
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  const ttl = apqTtlSeconds();

  const client = new Redis(redisUrl, {
    // Retry forever with capped backoff — APQ is non-critical
    retryStrategy: (times) => Math.min(100 + times * 200, 3000),
    enableOfflineQueue: false, // don't queue commands while disconnected
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });

  client.on("error", (err) => {
    // Suppress noisy repeated errors — the cache adapter already logs once
    if (process.env.NODE_ENV !== "test") {
      logger.error("[APQ] ioredis error:", err.message);
    }
  });

  // Connect in the background — failures are handled by the cache adapter
  client.connect().catch((err) => {
    console.warn("[APQ] Initial Redis connection failed:", err.message);
  });

  return new RedisAPQCache(client, ttl);
}
