import {
  createRedisJobLockBackend,
  JobLockBackend,
  JOB_LOCK_PREFIX,
  withSingletonLock,
} from "../../src/jobs/jobLock";

/** One shared lock store, standing in for the Redis both replicas talk to. */
class SharedLockStore implements JobLockBackend {
  private locks = new Map<string, { token: string; expiresAt: number }>();
  now = 0;

  async acquire(key: string, token: string, ttlMs: number) {
    const held = this.locks.get(key);
    if (held && held.expiresAt > this.now) return false;
    this.locks.set(key, { token, expiresAt: this.now + ttlMs });
    return true;
  }

  async release(key: string, token: string) {
    if (this.locks.get(key)?.token === token) this.locks.delete(key);
  }

  holder(key: string) {
    const held = this.locks.get(key);
    return held && held.expiresAt > this.now ? held.token : undefined;
  }
}

const silentLog = () => ({ debug: jest.fn(), warn: jest.fn(), error: jest.fn() });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("withSingletonLock: two competing replicas", () => {
  it("runs the job on exactly one replica per tick and skips the other with a debug log", async () => {
    const store = new SharedLockStore();
    const gate = deferred();
    const runs: string[] = [];
    const logA = silentLog();
    const logB = silentLog();

    const job = (replica: string) => async () => {
      runs.push(replica);
      await gate.promise;
      return replica;
    };

    const a = withSingletonLock("daily-settlement", job("A"), { backend: store, owner: "A", log: logA });
    const b = withSingletonLock("daily-settlement", job("B"), { backend: store, owner: "B", log: logB });

    const second = await b; // B lost the race and returns without waiting for A
    expect(second).toEqual({ ran: false, reason: "locked" });
    expect(logB.debug).toHaveBeenCalledWith(
      { job: "daily-settlement" },
      expect.stringContaining("another replica holds the lock"),
    );

    gate.resolve();
    expect(await a).toEqual({ ran: true, result: "A" });
    expect(runs).toEqual(["A"]);
    expect(store.holder(`${JOB_LOCK_PREFIX}daily-settlement`)).toBeUndefined();
  });

  it("lets the next tick run on either replica once the lock is released", async () => {
    const store = new SharedLockStore();
    const opts = (owner: string) => ({ backend: store, owner, log: silentLog() });

    expect((await withSingletonLock("report", async () => 1, opts("A"))).ran).toBe(true);
    expect((await withSingletonLock("report", async () => 2, opts("B"))).ran).toBe(true);
  });

  it("uses a separate lock per job", async () => {
    const store = new SharedLockStore();
    const gate = deferred();
    const slow = withSingletonLock("cleanup", () => gate.promise, { backend: store, log: silentLog() });

    const other = await withSingletonLock("report", async () => "ok", { backend: store, log: silentLog() });
    expect(other).toEqual({ ran: true, result: "ok" });

    gate.resolve();
    await slow;
  });

  it("releases the lock in finally when the job throws", async () => {
    const store = new SharedLockStore();
    const failing = withSingletonLock(
      "reconciliation",
      async () => {
        throw new Error("provider timeout");
      },
      { backend: store, owner: "A", log: silentLog() },
    );
    await expect(failing).rejects.toThrow("provider timeout");
    expect(store.holder(`${JOB_LOCK_PREFIX}reconciliation`)).toBeUndefined();

    const retry = await withSingletonLock("reconciliation", async () => "B ran", {
      backend: store,
      owner: "B",
      log: silentLog(),
    });
    expect(retry).toEqual({ ran: true, result: "B ran" });
  });

  it("frees the lock after its TTL if the holder dies mid-run", async () => {
    const store = new SharedLockStore();
    void withSingletonLock("backup", () => new Promise(() => {}), {
      backend: store,
      owner: "A",
      ttlMs: 60_000,
      log: silentLog(),
    });
    await Promise.resolve();

    store.now = 59_999;
    expect((await withSingletonLock("backup", async () => 0, { backend: store, log: silentLog() })).ran).toBe(false);
    store.now = 60_000;
    expect((await withSingletonLock("backup", async () => 0, { backend: store, log: silentLog() })).ran).toBe(true);
  });

  it("never releases a lock another replica took over after expiry", async () => {
    const store = new SharedLockStore();
    const gate = deferred();
    const a = withSingletonLock("fee-bump", () => gate.promise, {
      backend: store,
      owner: "A",
      ttlMs: 1_000,
      log: silentLog(),
    });
    await Promise.resolve();

    store.now = 1_000; // A's lock expired while A is still running
    const gateB = deferred();
    const b = withSingletonLock("fee-bump", () => gateB.promise, {
      backend: store,
      owner: "B",
      ttlMs: 1_000,
      log: silentLog(),
    });
    await Promise.resolve();

    gate.resolve();
    await a;
    expect(store.holder(`${JOB_LOCK_PREFIX}fee-bump`)).toMatch(/^B:/);

    gateB.resolve();
    await b;
  });

  it("fails open by default when the lock backend is down, and skips when configured fail-closed", async () => {
    const down: JobLockBackend = {
      acquire: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      release: jest.fn(),
    };
    const fn = jest.fn().mockResolvedValue("ran");

    expect(await withSingletonLock("job", fn, { backend: down, log: silentLog() })).toEqual({
      ran: true,
      result: "ran",
    });
    expect(
      await withSingletonLock("job", fn, { backend: down, failOpen: false, log: silentLog() }),
    ).toEqual({ ran: false, reason: "lock_unavailable" });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("Redis job lock backend", () => {
  it("acquires with SET NX PX and releases by compare-and-delete", async () => {
    const sendCommand = jest.fn().mockResolvedValueOnce("OK").mockResolvedValueOnce(null).mockResolvedValue(1);
    const backend = createRedisJobLockBackend({ sendCommand });

    expect(await backend.acquire("cron-lock:x", "tok", 5000)).toBe(true);
    expect(sendCommand).toHaveBeenNthCalledWith(1, ["SET", "cron-lock:x", "tok", "NX", "PX", "5000"]);
    expect(await backend.acquire("cron-lock:x", "other", 5000)).toBe(false);

    await backend.release("cron-lock:x", "tok");
    const [cmd, script, numKeys, key, token] = sendCommand.mock.calls[2][0];
    expect([cmd, numKeys, key, token]).toEqual(["EVAL", "1", "cron-lock:x", "tok"]);
    expect(script).toContain('redis.call("get", KEYS[1]) == ARGV[1]');
  });

  it("treats a hung Redis as unavailable instead of blocking the tick", async () => {
    const backend = createRedisJobLockBackend({ sendCommand: () => new Promise(() => {}) }, 20);
    await expect(backend.acquire("cron-lock:x", "tok", 5000)).rejects.toThrow(/timed out/);
  });
});
