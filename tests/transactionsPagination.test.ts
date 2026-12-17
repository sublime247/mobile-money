import express from "express";
import request from "supertest";

// ── In-memory stand-in for the transactions table ─────────────────────────────
// It honours exactly the parts of the SQL the keyset query relies on: the
// (created_at, id) row comparison, ORDER BY direction and LIMIT.

interface Row {
  id: string;
  created_at: string; // microsecond precision, like Postgres TIMESTAMP
}

const table: Row[] = [];

const compare = (a: Row, b: { created_at: string; id: string }) =>
  a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

const mockQueryRead = jest.fn(async (sql: string, values: unknown[]) => {
  let rows = [...table];
  const seek = /\(created_at, id\) ([<>]) \(\$(\d+)::timestamp, \$(\d+)\)/.exec(sql);
  if (seek) {
    const pos = { created_at: String(values[+seek[2] - 1]), id: String(values[+seek[3] - 1]) };
    rows = rows.filter((r) => (seek[1] === "<" ? compare(r, pos) < 0 : compare(r, pos) > 0));
  }
  const asc = /ORDER BY created_at ASC, id ASC/.test(sql);
  rows.sort((a, b) => (asc ? compare(a, b) : -compare(a, b)));
  const limit = Number(values[values.length - 1]);
  return {
    rows: rows.slice(0, limit).map((r) => ({ id: r.id, createdAt: r.created_at, __cursorTs: r.created_at })),
  };
});

jest.mock("../src/config/database", () => ({
  queryRead: (sql: string, values: unknown[]) => mockQueryRead(sql, values),
  queryWrite: jest.fn(),
}));

jest.mock("../src/models/transaction", () => ({
  TRANSACTION_SELECT_COLUMNS: "id, created_at AS \"createdAt\"",
  mapTransactionRow: (row: any) => (row ? { id: String(row.id), createdAt: row.createdAt } : null),
  TransactionModel: jest.fn().mockImplementation(() => ({
    buildListWhere: () => ({ whereSql: "TRUE", params: [] }),
    list: jest.fn(),
    count: jest.fn(),
  })),
  TransactionStatus: { Pending: "pending", Completed: "completed", Failed: "failed", Review: "review" },
}));

jest.mock("../src/services/stellar/stellarService", () => ({ StellarService: jest.fn() }));
jest.mock("../src/services/mobilemoney/mobileMoneyService", () => ({ MobileMoneyService: jest.fn() }));
jest.mock("../src/services/transactionLimit/transactionLimitService", () => ({
  TransactionLimitService: jest.fn(),
}));
jest.mock("../src/services/kyc/kycService", () => ({ KYCService: jest.fn() }));
jest.mock("../src/services/aml", () => ({
  amlService: { monitorTransaction: jest.fn(), getAlerts: jest.fn() },
}));
jest.mock("../src/services/twoFactorWithdrawalService", () => ({
  twoFactorWithdrawalService: { requires2FAForWithdrawal: jest.fn(), verifyWithdrawal2FA: jest.fn() },
}));
jest.mock("../src/stellar/trustlines", () => ({
  checkDestinationTrustline: jest.fn(),
  TrustlineError: class TrustlineError extends Error {},
}));
jest.mock("../src/services/stellar/assetService", () => ({ getConfiguredPaymentAsset: jest.fn() }));

import { TransactionModel } from "../src/models/transaction";
import { TransactionService } from "../src/services/transactionService";
import { getTransactionHistoryHandler } from "../src/controllers/transactionController";
import { decodeCursor, encodeCursor, InvalidCursorError } from "../src/utils/cursor";

process.env.CURSOR_HMAC_SECRET = "test-cursor-secret";

const service = new TransactionService(new (TransactionModel as any)());

const ts = (second: number, micros = 0) =>
  `2026-12-01T10:00:${String(second).padStart(2, "0")}.${String(micros).padStart(6, "0")}`;

function seed() {
  table.length = 0;
  for (let s = 0; s < 10; s++) table.push({ id: `tx-${String(s).padStart(2, "0")}`, created_at: ts(s) });
  // Same created_at, different ids: ordering must fall back to id.
  table.push({ id: "tx-tie-a", created_at: ts(20) }, { id: "tx-tie-b", created_at: ts(20) });
  // Within the same millisecond: a JS Date would make these equal.
  table.push({ id: "tx-micro-1", created_at: ts(30, 1) }, { id: "tx-micro-2", created_at: ts(30, 2) });
}

async function walkForward(limit: number, after?: string) {
  const ids: string[] = [];
  let cursor = after;
  for (let guard = 0; guard < 50; guard++) {
    const page = await service.listTransactionsPage({ limit, after: cursor });
    ids.push(...page.data.map((t) => t.id));
    if (!page.pagination.has_next) return ids;
    cursor = page.pagination.next_cursor!;
  }
  throw new Error("pagination did not terminate");
}

const expectedDesc = () => [...table].sort((a, b) => -compare(a, b)).map((r) => r.id);

describe("cursor codec", () => {
  const secret = "codec-secret";

  it("round-trips a (created_at, id) position as opaque base64url", () => {
    const token = encodeCursor({ createdAt: ts(5, 123456), id: "tx-05" }, secret);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(decodeCursor(token, secret)).toEqual({ createdAt: ts(5, 123456), id: "tx-05" });
  });

  it("rejects a cursor whose payload was edited", () => {
    const token = encodeCursor({ createdAt: ts(5), id: "tx-05" }, secret);
    const [, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ t: ts(9), i: "tx-09" })).toString("base64url");
    expect(() => decodeCursor(`${forged}.${sig}`, secret)).toThrow(InvalidCursorError);
  });

  it("rejects a cursor signed with another secret", () => {
    const token = encodeCursor({ createdAt: ts(5), id: "tx-05" }, "other-secret");
    expect(() => decodeCursor(token, secret)).toThrow(InvalidCursorError);
  });

  it.each(["", "abc", "a.b.c", "not base64!.x", `${"A".repeat(600)}.x`])(
    "rejects malformed cursor %p",
    (bad) => {
      expect(() => decodeCursor(bad, secret)).toThrow(InvalidCursorError);
    },
  );
});

describe("keyset pagination: ordering", () => {
  beforeEach(seed);

  it("walks every row exactly once, newest first, including ties and microsecond neighbours", async () => {
    const ids = await walkForward(3);
    expect(ids).toEqual(expectedDesc());
    expect(new Set(ids).size).toBe(table.length);
  });

  it("stays stable when rows are inserted between page fetches", async () => {
    const before = expectedDesc();
    const first = await service.listTransactionsPage({ limit: 4 });
    expect(first.data.map((t) => t.id)).toEqual(before.slice(0, 4));

    // Concurrent inserts: newer rows, plus one sharing the boundary row's millisecond.
    table.push({ id: "tx-new-1", created_at: ts(40) }, { id: "tx-new-2", created_at: ts(41) });
    table.push({ id: "tx-micro-3", created_at: ts(30, 3) });

    const rest = await walkForward(4, first.pagination.next_cursor!);
    // Nothing from the first page repeats and no older row is skipped.
    expect(rest).toEqual(before.slice(4));
  });

  it("traverses backwards with `before` and returns the same page", async () => {
    const p1 = await service.listTransactionsPage({ limit: 3 });
    const p2 = await service.listTransactionsPage({ limit: 3, after: p1.pagination.next_cursor! });
    const p3 = await service.listTransactionsPage({ limit: 3, after: p2.pagination.next_cursor! });

    const back = await service.listTransactionsPage({ limit: 3, before: p3.pagination.prev_cursor! });
    expect(back.data.map((t) => t.id)).toEqual(p2.data.map((t) => t.id));
    expect(back.pagination.has_prev).toBe(true);

    const top = await service.listTransactionsPage({ limit: 3, before: back.pagination.prev_cursor! });
    expect(top.data.map((t) => t.id)).toEqual(p1.data.map((t) => t.id));
    expect(top.pagination.has_prev).toBe(false);
    expect(top.pagination.prev_cursor).toBeNull();
  });

  it("clamps limit to the existing 1..100 bounds", async () => {
    expect((await service.listTransactionsPage({ limit: 0 })).pagination.limit).toBe(20);
    expect((await service.listTransactionsPage({ limit: 5000 })).pagination.limit).toBe(100);
  });
});

describe("GET /transactions keyset mode", () => {
  beforeEach(seed);

  const app = express();
  app.get("/transactions", getTransactionHistoryHandler);

  it("serves the first page with cursors when pagination=keyset", async () => {
    const res = await request(app).get("/transactions?pagination=keyset&limit=5").expect(200);
    expect(res.body.data.map((t: { id: string }) => t.id)).toEqual(expectedDesc().slice(0, 5));
    expect(res.body.pagination).toMatchObject({ limit: 5, has_next: true, has_prev: false });

    const next = await request(app)
      .get(`/transactions?after=${res.body.pagination.next_cursor}&limit=5`)
      .expect(200);
    expect(next.body.data.map((t: { id: string }) => t.id)).toEqual(expectedDesc().slice(5, 10));
  });

  it("rejects a tampered cursor with 400 invalid_cursor", async () => {
    const res = await request(app).get("/transactions?pagination=keyset&limit=2").expect(200);
    const token: string = res.body.pagination.next_cursor;
    const tampered = `${token.slice(0, 3)}${token[3] === "A" ? "B" : "A"}${token.slice(4)}`;

    const bad = await request(app).get(`/transactions?after=${tampered}`).expect(400);
    expect(bad.body).toMatchObject({ error: "invalid_cursor" });
  });

  it("rejects malformed cursors and before+after together with 400 invalid_cursor", async () => {
    await request(app).get("/transactions?after=garbage").expect(400, /invalid_cursor/);
    await request(app).get("/transactions?before=").expect(400, /invalid_cursor/);
    const token = encodeCursor({ createdAt: ts(5), id: "tx-05" });
    await request(app).get(`/transactions?before=${token}&after=${token}`).expect(400, /invalid_cursor/);
  });
});
