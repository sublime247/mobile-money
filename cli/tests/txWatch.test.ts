import assert from "node:assert/strict";
import test from "node:test";
import {
  watchTransaction,
  exitCodeForResult,
  DEFAULT_TIMEOUT_MS,
  TxWatchResult,
} from "../src/commands/txWatch";
import { Transaction } from "../src/api";

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: "tx-1",
    referenceNumber: "REF-1",
    type: "deposit",
    amount: "100.00",
    phoneNumber: "+250700000000",
    provider: "MTN",
    status: "pending",
    retryCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** A fake clock: each call to now() advances by `stepMs`, so elapsed time
 * progresses deterministically without real timers. */
function makeFakeClock(stepMs: number) {
  let current = 0;
  return () => {
    const value = current;
    current += stepMs;
    return value;
  };
}

test("txWatch command test suite", async (t) => {
  await t.test("returns immediately with outcome 'terminal' when the first poll is already completed", async () => {
    const fetchTransaction = async () => makeTx({ status: "completed" });

    const result = await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {},
      now: makeFakeClock(1000),
    });

    assert.equal(result.outcome, "terminal");
    assert.equal(result.transaction.status, "completed");
  });

  await t.test("polls through pending states until a terminal status is reached", async () => {
    const statuses = ["pending", "processing", "processing", "completed"];
    let callIndex = 0;
    const fetchTransaction = async () => {
      const status = statuses[callIndex];
      callIndex += 1;
      return makeTx({ status });
    };

    let sleepCount = 0;
    const result = await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {
        sleepCount += 1;
      },
      now: makeFakeClock(500),
    });

    assert.equal(callIndex, 4);
    assert.equal(sleepCount, 3);
    assert.equal(result.outcome, "terminal");
    assert.equal(result.transaction.status, "completed");
  });

  await t.test("treats 'failed' as a terminal status", async () => {
    const fetchTransaction = async () => makeTx({ status: "failed" });

    const result = await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {},
      now: makeFakeClock(1000),
    });

    assert.equal(result.outcome, "terminal");
    assert.equal(result.transaction.status, "failed");
  });

  await t.test("treats 'refunded' as a terminal status", async () => {
    const fetchTransaction = async () => makeTx({ status: "refunded" });

    const result = await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {},
      now: makeFakeClock(1000),
    });

    assert.equal(result.outcome, "terminal");
    assert.equal(result.transaction.status, "refunded");
  });

  await t.test("returns outcome 'timeout' when the status never reaches a terminal state before timeoutMs", async () => {
    const fetchTransaction = async () => makeTx({ status: "pending" });

    const result = await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {},
      now: makeFakeClock(1000),
      timeoutMs: 3000,
    });

    assert.equal(result.outcome, "timeout");
    assert.equal(result.transaction.status, "pending");
    assert.ok(result.elapsedMs >= 3000);
  });

  await t.test("uses DEFAULT_TIMEOUT_MS when no timeoutMs is provided", async () => {
    let callIndex = 0;
    const fetchTransaction = async () => {
      callIndex += 1;
      // Stay pending long enough to exceed the default timeout, then stop.
      return makeTx({ status: "pending" });
    };

    const result = await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {},
      now: makeFakeClock(DEFAULT_TIMEOUT_MS / 2),
    });

    assert.equal(result.outcome, "timeout");
    assert.ok(result.elapsedMs >= DEFAULT_TIMEOUT_MS);
  });

  await t.test("calls onUpdate with each poll's transaction and elapsed time", async () => {
    const statuses = ["pending", "completed"];
    let callIndex = 0;
    const fetchTransaction = async () => {
      const status = statuses[callIndex];
      callIndex += 1;
      return makeTx({ status });
    };

    const updates: Array<{ status: string; elapsedMs: number }> = [];
    await watchTransaction("tx-1", {
      fetchTransaction,
      sleep: async () => {},
      now: makeFakeClock(750),
      onUpdate: (tx, elapsedMs) => updates.push({ status: tx.status, elapsedMs }),
    });

    assert.equal(updates.length, 2);
    assert.equal(updates[0].status, "pending");
    assert.equal(updates[1].status, "completed");
  });

  await t.test("exitCodeForResult returns 0 for a completed terminal result", () => {
    const result: TxWatchResult = {
      transaction: makeTx({ status: "completed" }),
      outcome: "terminal",
      elapsedMs: 1000,
    };
    assert.equal(exitCodeForResult(result), 0);
  });

  await t.test("exitCodeForResult returns non-zero for a failed terminal result", () => {
    const result: TxWatchResult = {
      transaction: makeTx({ status: "failed" }),
      outcome: "terminal",
      elapsedMs: 1000,
    };
    assert.notEqual(exitCodeForResult(result), 0);
  });

  await t.test("exitCodeForResult returns non-zero for a refunded terminal result", () => {
    const result: TxWatchResult = {
      transaction: makeTx({ status: "refunded" }),
      outcome: "terminal",
      elapsedMs: 1000,
    };
    assert.notEqual(exitCodeForResult(result), 0);
  });

  await t.test("exitCodeForResult returns non-zero for a timeout outcome regardless of last-seen status", () => {
    const result: TxWatchResult = {
      transaction: makeTx({ status: "pending" }),
      outcome: "timeout",
      elapsedMs: 1000,
    };
    assert.notEqual(exitCodeForResult(result), 0);
  });
});
