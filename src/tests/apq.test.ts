/**
 * Tests for Automatic Persisted Queries (APQ) — Redis cache adapter
 *
 * Covers:
 *  - Hash-only request hits cache and returns correct response
 *  - Cache miss returns undefined (Apollo emits PersistedQueryNotFound)
 *  - Full query + hash request caches and responds correctly
 *  - Redis downtime falls back gracefully (no crash, returns undefined)
 *  - Payload size reduction verified (hash vs full query string)
 *  - TTL is applied on set
 *  - Key prefix isolation (apq: namespace)
 *  - In-memory fallback capped at 1,000 entries with LRU eviction (#2669)
 *  - Explicit 24 h TTL on every persisted entry (#2669)
 *  - Apollo APQ hit / PersistedQueryNotFound / depth-limit rejection (#2669)
 */

import { createHash } from "crypto";
import { EventEmitter } from "events";
import { ApolloServer } from "apollo-server-express";
import { makeExecutableSchema } from "@graphql-tools/schema";
import {
  APQ_DEFAULT_MEMORY_MAX_ENTRIES,
  APQ_DEFAULT_TTL_SECONDS,
  InMemoryLRUAPQCache,
  RedisAPQCache,
} from "../graphql/apqCache";
import { createGraphqlValidationRules } from "../graphql/validationRules";
import { register } from "../monitoring/metrics";

// ---------------------------------------------------------------------------
// Mock ioredis client
// ---------------------------------------------------------------------------

function makeMockRedis(overrides: Partial<Record<string, jest.Mock>> = {}) {
  const store = new Map<string, { value: string; ttl: number }>();
  const emitter = new EventEmitter();

  const client = Object.assign(emitter, {
    get: jest.fn(async (key: string) => store.get(key)?.value ?? null),
    set: jest.fn(
      async (key: string, value: string, _ex: string, ttl: number) => {
        store.set(key, { value, ttl });
        return "OK";
      },
    ),
    del: jest.fn(async (key: string) => {
      const existed = store.has(key);
      store.delete(key);
      return existed ? 1 : 0;
    }),
    connect: jest.fn(async () => {}),
    _store: store,
    ...overrides,
  });

  return client as unknown as import("ioredis").default & {
    _store: Map<string, { value: string; ttl: number }>;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SAMPLE_QUERY = `query GetTransaction($id: ID!) {
  transaction(id: $id) {
    id
    referenceNumber
    amount
    status
    createdAt
  }
}`;

// SHA-256 hex of SAMPLE_QUERY (pre-computed for determinism in tests)
const SAMPLE_HASH = "abc123def456";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("RedisAPQCache", () => {
  describe("get", () => {
    it("returns the cached query string on a cache hit", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      // Pre-populate the store
      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
      const result = await cache.get(SAMPLE_HASH);

      expect(result).toBe(SAMPLE_QUERY);
    });

    it("returns undefined on a cache miss (triggers PersistedQueryNotFound)", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      const result = await cache.get("nonexistent-hash");

      expect(result).toBeUndefined();
    });

    it("uses the apq: key prefix in Redis", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      // Verify set path uses the apq: prefix
      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
      expect(redis.set).toHaveBeenCalledWith(
        `apq:${SAMPLE_HASH}`,
        SAMPLE_QUERY,
        "EX",
        86400,
      );

      // Verify get path also uses the apq: prefix
      await cache.get(SAMPLE_HASH);
      expect(redis.get).toHaveBeenCalledWith(`apq:${SAMPLE_HASH}`);
    });
  });

  describe("set", () => {
    it("stores the query string with the configured TTL", async () => {
      const redis = makeMockRedis();
      const TTL = 3600;
      const cache = new RedisAPQCache(redis as any, TTL);

      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);

      expect(redis.set).toHaveBeenCalledWith(
        `apq:${SAMPLE_HASH}`,
        SAMPLE_QUERY,
        "EX",
        TTL,
      );
    });

    it("respects a per-call TTL override", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      await cache.set(SAMPLE_HASH, SAMPLE_QUERY, { ttl: 600 });

      expect(redis.set).toHaveBeenCalledWith(
        `apq:${SAMPLE_HASH}`,
        SAMPLE_QUERY,
        "EX",
        600,
      );
    });

    it("round-trips: set then get returns original query", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
      const retrieved = await cache.get(SAMPLE_HASH);

      expect(retrieved).toBe(SAMPLE_QUERY);
    });
  });

  describe("delete", () => {
    it("removes an existing key and returns true", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
      const deleted = await cache.delete(SAMPLE_HASH);

      expect(deleted).toBe(true);
      expect(await cache.get(SAMPLE_HASH)).toBeUndefined();
    });

    it("returns false for a non-existent key", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      const deleted = await cache.delete("ghost-hash");
      expect(deleted).toBe(false);
    });
  });

  describe("Redis downtime — graceful degradation", () => {
    it("get returns undefined when Redis is unavailable (no crash)", async () => {
      const redis = makeMockRedis({
        get: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      });
      const cache = new RedisAPQCache(redis as any, 86400);

      // Simulate Redis going down
      redis.emit("error", new Error("ECONNREFUSED"));

      const result = await cache.get(SAMPLE_HASH);
      expect(result).toBeUndefined();
    });

    it("set is a no-op when Redis is unavailable (no crash)", async () => {
      const redis = makeMockRedis({
        set: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      });
      const cache = new RedisAPQCache(redis as any, 86400);

      redis.emit("error", new Error("ECONNREFUSED"));

      // Should not throw
      await expect(
        cache.set(SAMPLE_HASH, SAMPLE_QUERY),
      ).resolves.toBeUndefined();
    });

    it("recovers when Redis reconnects", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      // Simulate outage then recovery
      redis.emit("error", new Error("ECONNREFUSED"));
      redis.emit("ready");

      // After recovery, operations should work again
      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
      const result = await cache.get(SAMPLE_HASH);
      expect(result).toBe(SAMPLE_QUERY);
    });
  });

  describe("APQ protocol flow", () => {
    it("cache miss → set → cache hit (full APQ round-trip)", async () => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);

      // Step 1: client sends hash only — cache miss
      const miss = await cache.get(SAMPLE_HASH);
      expect(miss).toBeUndefined(); // Apollo returns PersistedQueryNotFound

      // Step 2: client retries with full query + hash — server caches it
      await cache.set(SAMPLE_HASH, SAMPLE_QUERY);

      // Step 3: subsequent request with hash only — cache hit
      const hit = await cache.get(SAMPLE_HASH);
      expect(hit).toBe(SAMPLE_QUERY);
    });
  });

  describe("Payload size reduction", () => {
    it("hash is significantly smaller than the full query string", () => {
      // A real SHA-256 hex hash is always 64 characters
      const sha256HexHash = "a".repeat(64);
      const hashPayloadSize = JSON.stringify({
        extensions: {
          persistedQuery: { version: 1, sha256Hash: sha256HexHash },
        },
      }).length;

      const fullQueryPayloadSize = JSON.stringify({
        query: SAMPLE_QUERY,
      }).length;

      // Hash-only payload must be smaller than the full query payload
      expect(hashPayloadSize).toBeLessThan(fullQueryPayloadSize);

      // Log the reduction for visibility in CI output
      const reduction = (
        ((fullQueryPayloadSize - hashPayloadSize) / fullQueryPayloadSize) *
        100
      ).toFixed(1);
      console.log(
        `[APQ] Payload reduction: ${fullQueryPayloadSize}B → ${hashPayloadSize}B (${reduction}% smaller)`,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// #2669 — bounded cache, explicit TTL, limits enforced for APQ documents
// ---------------------------------------------------------------------------

async function evictionCount(): Promise<number> {
  const metric = await register
    .getSingleMetric("graphql_apq_cache_evictions_total")
    ?.get();
  return metric?.values[0]?.value ?? 0;
}

describe("InMemoryLRUAPQCache", () => {
  it("caps the fallback cache at 1,000 entries by default", async () => {
    expect(APQ_DEFAULT_MEMORY_MAX_ENTRIES).toBe(1000);
    const cache = new InMemoryLRUAPQCache();
    const before = await evictionCount();

    for (let i = 0; i < 1500; i++) await cache.set(`hash-${i}`, `q${i}`);

    expect(cache.size).toBe(1000);
    expect(await cache.get("hash-0")).toBeUndefined();
    expect(await cache.get("hash-499")).toBeUndefined();
    expect(await cache.get("hash-500")).toBe("q500");
    expect(await cache.get("hash-1499")).toBe("q1499");
    expect(await evictionCount()).toBe(before + 500);
  });

  it("evicts the least recently used entry, not the oldest inserted", async () => {
    const cache = new InMemoryLRUAPQCache(3, 60);
    await cache.set("a", "A");
    await cache.set("b", "B");
    await cache.set("c", "C");
    await cache.get("a"); // a is now most recently used
    await cache.set("d", "D");

    expect(await cache.get("b")).toBeUndefined();
    expect(await cache.get("a")).toBe("A");
    expect(await cache.get("c")).toBe("C");
    expect(await cache.get("d")).toBe("D");
  });

  it("expires entries after their TTL", async () => {
    let now = 1_000_000;
    const cache = new InMemoryLRUAPQCache(10, 60, () => now);
    await cache.set("k", "v");
    now += 59_000;
    expect(await cache.get("k")).toBe("v");
    now += 2_000;
    expect(await cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
  });
});

describe("RedisAPQCache — TTL and bounded fallback", () => {
  it("defaults to an explicit 24 hour TTL", async () => {
    expect(APQ_DEFAULT_TTL_SECONDS).toBe(86400);
    const redis = makeMockRedis();
    const cache = new RedisAPQCache(redis as any);
    await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
    expect(redis.set).toHaveBeenCalledWith(
      `apq:${SAMPLE_HASH}`,
      SAMPLE_QUERY,
      "EX",
      86400,
    );
  });

  it.each([0, -5, undefined])(
    "never writes an entry without a TTL (ttl option %p)",
    async (ttl) => {
      const redis = makeMockRedis();
      const cache = new RedisAPQCache(redis as any, 86400);
      await cache.set(SAMPLE_HASH, SAMPLE_QUERY, { ttl });
      expect(redis.set).toHaveBeenCalledWith(
        `apq:${SAMPLE_HASH}`,
        SAMPLE_QUERY,
        "EX",
        86400,
      );
    },
  );

  it("serves from the size-capped memory fallback while Redis is down", async () => {
    const redis = makeMockRedis();
    const fallback = new InMemoryLRUAPQCache(2, 60);
    const cache = new RedisAPQCache(redis as any, 86400, fallback);
    redis.emit("error", new Error("ECONNREFUSED"));

    await cache.set("h1", "q1");
    await cache.set("h2", "q2");
    await cache.set("h3", "q3");

    expect(redis.set).not.toHaveBeenCalled();
    expect(fallback.size).toBe(2);
    expect(await cache.get("h1")).toBeUndefined();
    expect(await cache.get("h3")).toBe("q3");
  });

  it("falls back to memory when a Redis write fails", async () => {
    const redis = makeMockRedis({
      set: jest.fn().mockRejectedValue(new Error("READONLY")),
      get: jest.fn().mockRejectedValue(new Error("READONLY")),
    });
    const cache = new RedisAPQCache(redis as any, 86400);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await cache.set(SAMPLE_HASH, SAMPLE_QUERY);
    expect(await cache.get(SAMPLE_HASH)).toBe(SAMPLE_QUERY);
    warn.mockRestore();
  });
});

describe("Apollo APQ request flow with depth/complexity limits", () => {
  const typeDefs = `
    type Node { id: ID!  child: Node }
    type Query { node: Node }
  `;
  const resolvers = {
    Query: { node: () => ({ id: "1" }) },
    Node: { child: (parent: { id: string }) => ({ id: `${parent.id}.1` }) },
  };

  const sha256 = (query: string) =>
    createHash("sha256").update(query).digest("hex");
  const apq = (hash: string) => ({
    persistedQuery: { version: 1, sha256Hash: hash },
  });

  const SHALLOW = "query Shallow { node { id child { id } } }";
  // 6 levels of selection — exceeds the default depth limit of 5.
  const DEEP =
    "query Deep { node { child { child { child { child { child { id } } } } } } }";

  let server: ApolloServer;
  let redis: ReturnType<typeof makeMockRedis>;
  // Apollo namespaces APQ keys with "apq:" before they reach the adapter,
  // which adds its own "apq:" prefix.
  const redisKey = (hash: string) => `apq:apq:${hash}`;

  beforeEach(async () => {
    redis = makeMockRedis();
    server = new ApolloServer({
      schema: makeExecutableSchema({ typeDefs, resolvers }),
      persistedQueries: {
        cache: new RedisAPQCache(redis as any, 86400),
        ttl: 86400,
      },
      validationRules: createGraphqlValidationRules(),
    });
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  it("APQ miss: hash-only request for an unknown hash returns PersistedQueryNotFound", async () => {
    const res = await server.executeOperation({
      extensions: apq(sha256(SHALLOW)),
    } as any);

    expect(res.data).toBeUndefined();
    expect(res.errors?.[0]?.extensions?.code).toBe("PERSISTED_QUERY_NOT_FOUND");
    expect(res.errors?.[0]?.message).toBe("PersistedQueryNotFound");
  });

  it("APQ hit: registers on query + hash, then serves hash-only requests from the cache", async () => {
    const hash = sha256(SHALLOW);
    const register = await server.executeOperation({
      query: SHALLOW,
      extensions: apq(hash),
    } as any);
    expect(register.errors).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(redis._store.get(redisKey(hash))).toEqual({
      value: SHALLOW,
      ttl: 86400,
    });

    const hit = await server.executeOperation({
      extensions: apq(hash),
    } as any);
    expect(hit.errors).toBeUndefined();
    expect(hit.data).toEqual({ node: { id: "1", child: { id: "1.1" } } });
  });

  it("rejects an over-deep query on registration and does not persist it", async () => {
    const hash = sha256(DEEP);
    const res = await server.executeOperation({
      query: DEEP,
      extensions: apq(hash),
    } as any);
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.data).toBeUndefined();
    expect(res.errors?.[0]?.extensions?.code).toBe("GRAPHQL_VALIDATION_FAILED");
    expect(res.errors?.[0]?.message).toMatch(/exceeds maximum operation depth/);
    expect(redis._store.has(redisKey(hash))).toBe(false);
  });

  it("rejects an over-deep query fetched via APQ hash (pre-seeded cache entry)", async () => {
    // e.g. persisted by an instance running with looser limits
    const hash = sha256(DEEP);
    redis._store.set(redisKey(hash), { value: DEEP, ttl: 86400 });

    const res = await server.executeOperation({
      extensions: apq(hash),
    } as any);

    expect(res.data).toBeUndefined();
    expect(res.errors?.[0]?.extensions?.code).toBe("GRAPHQL_VALIDATION_FAILED");
    expect(res.errors?.[0]?.message).toMatch(/exceeds maximum operation depth/);
  });

  it("rejects an APQ-fetched query that exceeds the complexity limit", async () => {
    await server.stop();
    process.env.GRAPHQL_MAX_COMPLEXITY = "2";
    try {
      server = new ApolloServer({
        schema: makeExecutableSchema({ typeDefs, resolvers }),
        persistedQueries: { cache: new RedisAPQCache(redis as any, 86400) },
        validationRules: createGraphqlValidationRules(),
      });
      await server.start();
    } finally {
      delete process.env.GRAPHQL_MAX_COMPLEXITY;
    }
    const hash = sha256(SHALLOW);
    redis._store.set(redisKey(hash), { value: SHALLOW, ttl: 86400 });

    const res = await server.executeOperation({
      extensions: apq(hash),
    } as any);

    expect(res.data).toBeUndefined();
    expect(res.errors?.[0]?.message).toMatch(/complexity/i);
  });
});
