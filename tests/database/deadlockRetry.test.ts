/**
 * Issue #2667 — retry PostgreSQL transactions on 40P01 / 40001 with jitter.
 */
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  computeDeadlockRetryDelay,
  dbDeadlockRetriesTotal,
  isDeadlockOrSerializationError,
  withDeadlockRetry,
} from "../../src/config/deadlockDetector";
import { withReconciliationDbRetry } from "../../src/services/reconciliationDbRetry";
import { register } from "../../src/utils/metrics";

function pgError(code: string, message = "pg error"): Error {
  return Object.assign(new Error(message), { code });
}

const serializationFailure = () =>
  pgError("40001", "could not serialize access due to concurrent update");
const deadlock = () => pgError("40P01", "deadlock detected");

async function retriesFor(operation: string): Promise<number> {
  const metric = await dbDeadlockRetriesTotal.get();
  return metric.values
    .filter((v) => v.labels.operation === operation)
    .reduce((sum, v) => sum + v.value, 0);
}

describe("withDeadlockRetry", () => {
  const noSleep = jest.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    dbDeadlockRetriesTotal.reset();
    noSleep.mockClear();
  });

  it("commits after 2 serialization failures", async () => {
    const queries: string[] = [];
    let attempts = 0;

    // Simulates BEGIN / UPDATE / COMMIT where the first two COMMITs fail.
    const transaction = jest.fn(async () => {
      attempts++;
      queries.push("BEGIN", "UPDATE balances SET amount = amount - 10");
      if (attempts <= 2) {
        queries.push("ROLLBACK");
        throw serializationFailure();
      }
      queries.push("COMMIT");
      return "committed";
    });

    const result = await withDeadlockRetry("ledger.transfer", transaction, {
      sleep: noSleep,
    });

    expect(result).toBe("committed");
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(queries.filter((q) => q === "ROLLBACK")).toHaveLength(2);
    expect(queries[queries.length - 1]).toBe("COMMIT");
    expect(noSleep).toHaveBeenCalledTimes(2);
    expect(await retriesFor("ledger.transfer")).toBe(2);
  });

  it("tags the counter by operation name and SQLSTATE", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(deadlock())
      .mockResolvedValueOnce("ok");

    await withDeadlockRetry("payout.settle", fn, { sleep: noSleep });

    const metrics = await register.getMetricsAsJSON();
    const counter = metrics.find((m) => m.name === "db_deadlock_retries_total");
    expect(counter).toBeDefined();
    expect((counter as any).values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: 1,
          labels: { operation: "payout.settle", sqlstate: "40P01" },
        }),
      ]),
    );
  });

  it("gives up after 3 retries and rethrows the last error", async () => {
    const fn = jest.fn().mockRejectedValue(deadlock());

    await expect(
      withDeadlockRetry("always.deadlocks", fn, { sleep: noSleep }),
    ).rejects.toMatchObject({ code: "40P01" });

    expect(fn).toHaveBeenCalledTimes(4); // 1 attempt + 3 retries
    expect(await retriesFor("always.deadlocks")).toBe(3);
  });

  it("does not retry non-transient errors", async () => {
    const fn = jest.fn().mockRejectedValue(pgError("23505", "duplicate key"));

    await expect(
      withDeadlockRetry("insert.user", fn, { sleep: noSleep }),
    ).rejects.toMatchObject({ code: "23505" });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
    expect(await retriesFor("insert.user")).toBe(0);
  });

  it("recognises wrapped driver errors", () => {
    expect(isDeadlockOrSerializationError({ originalError: deadlock() })).toBe(
      true,
    );
    expect(isDeadlockOrSerializationError(pgError("55P03"))).toBe(false);
    expect(isDeadlockOrSerializationError("40001")).toBe(false);
  });

  it("waits a randomized 10–100ms between attempts", async () => {
    const delays: number[] = [];
    const fn = jest.fn().mockRejectedValue(serializationFailure());

    await expect(
      withDeadlockRetry("jitter", fn, {
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toBeDefined();

    expect(delays).toHaveLength(3);
    for (const d of delays) {
      expect(d).toBeGreaterThanOrEqual(10);
      expect(d).toBeLessThanOrEqual(100);
    }
  });

  it("grows the jitter ceiling exponentially, capped at 100ms", () => {
    const max = () => 1;
    const min = () => 0;
    expect(
      [1, 2, 3, 4, 10].map((r) =>
        computeDeadlockRetryDelay(r, { random: max }),
      ),
    ).toEqual([20, 40, 80, 100, 100]);
    expect(computeDeadlockRetryDelay(3, { random: min })).toBe(10);
  });
});

describe("withReconciliationDbRetry integration", () => {
  beforeEach(() => {
    dbDeadlockRetriesTotal.reset();
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it("retries serialization failures via the deadlock wrapper", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(serializationFailure())
      .mockRejectedValueOnce(serializationFailure())
      .mockResolvedValueOnce({ rowCount: 1 });

    await expect(
      withReconciliationDbRetry(
        "reconciliation.recordRun",
        { runId: "r1" },
        fn,
      ),
    ).resolves.toEqual({ rowCount: 1 });

    expect(fn).toHaveBeenCalledTimes(3);
    expect(await retriesFor("reconciliation.recordRun")).toBe(2);
  });

  it("does not multiply deadlock retries in the outer backoff loop", async () => {
    const fn = jest.fn().mockRejectedValue(deadlock());

    await expect(
      withReconciliationDbRetry("reconciliation.stuck", {}, fn),
    ).rejects.toMatchObject({ code: "40P01" });

    expect(fn).toHaveBeenCalledTimes(4);
  });
});
