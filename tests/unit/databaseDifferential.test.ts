import { v4 as uuidv4 } from "uuid";
import {
  MockDatabaseStore,
  RealDatabaseState,
  DbDifferentialTester,
} from "../../src/utils/dbDifferentialTester";
import { queryRead } from "../../src/config/database";
import {
  TransactionModel,
  TransactionStatus,
  TransactionListFilters,
} from "../../src/models/transaction";

jest.mock("../../src/websocket", () => ({ WebSocketManager: {} }));
jest.mock("../../src/graphql/redisPubSub", () => ({ getRedisPubSub: jest.fn() }));
jest.mock("../../src/graphql/subscriptions", () => ({
  SubscriptionChannels: {},
  transactionChannel: jest.fn(),
}));
jest.mock("../../src/services/cachedTransactionService", () => ({
  CachedTransactionInvalidation: {},
}));
jest.mock("../../src/services/transactionEventStream", () => ({
  publishTransactionEvent: jest.fn(),
}));

jest.mock("../../src/config/database", () => {
  const original = jest.requireActual("../../src/config/database");
  const { createInMemoryDbMock } = require("../../src/utils/mockDb");
  const { mockQuery } = createInMemoryDbMock();
  return {
    ...original,
    pool: { query: mockQuery },
    queryRead: jest.fn(mockQuery),
    queryWrite: mockQuery,
  };
});

describe("[Unit Test] Database State Differential Suite", () => {
  let mockStore: MockDatabaseStore;
  let realState: RealDatabaseState;

  beforeEach(() => {
    mockStore = new MockDatabaseStore();
    realState = new RealDatabaseState();
  });

  it("verifies user and vault differential parity in unit test suite", async () => {
    const ownerId = uuidv4();
    const vaultId = uuidv4();

    const userPayload = {
      id: ownerId,
      phone_number: "+2347000000001",
      kyc_level: "full" as const,
    };

    const vaultPayload = {
      id: vaultId,
      name: "Unit Differential Vault",
      owner_id: ownerId,
      balance: 100.0,
      status: "active" as const,
    };

    // User Creation Differential
    const userDiff = await DbDifferentialTester.compare(
      "Unit User Creation",
      async () => mockStore.createUser(userPayload),
      async () => realState.createUser(userPayload),
    );
    expect(userDiff.isEqual).toBe(true);

    // Vault Creation Differential
    const vaultDiff = await DbDifferentialTester.compare(
      "Unit Vault Creation",
      async () => mockStore.createVault(vaultPayload),
      async () => realState.createVault(vaultPayload),
    );
    expect(vaultDiff.isEqual).toBe(true);
  });

  it("verifies transaction state transition differential parity", async () => {
    const userId = uuidv4();
    const txId = uuidv4();

    await mockStore.createUser({ id: userId, phone_number: "+254711223344", kyc_level: "basic" });
    await realState.createUser({ id: userId, phone_number: "+254711223344", kyc_level: "basic" });

    const txPayload = {
      id: txId,
      user_id: userId,
      reference_number: "UNIT-TX-DIFF-001",
      type: "deposit" as const,
      amount: 50.0,
      phone_number: "+254711223344",
      provider: "MPESA",
      stellar_address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      status: "pending" as const,
    };

    const txCreateDiff = await DbDifferentialTester.compare(
      "Unit Tx Creation",
      async () => mockStore.createTransaction(txPayload),
      async () => realState.createTransaction(txPayload),
    );
    expect(txCreateDiff.isEqual).toBe(true);

    const txUpdateDiff = await DbDifferentialTester.compare(
      "Unit Tx Completion",
      async () => mockStore.updateTransactionStatus(txId, "completed"),
      async () => realState.updateTransactionStatus(txId, "completed"),
    );
    expect(txUpdateDiff.isEqual).toBe(true);
  });
});

const row = (n: number, createdAt: string, provider: string, status: string) => ({
  id: `tx-${n}`,
  referenceNumber: `REF-${n}`,
  type: "deposit",
  amount: "10",
  phoneNumber: null,
  stellarAddress: null,
  provider,
  status,
  createdAt: new Date(createdAt),
});

type Row = ReturnType<typeof row>;

const ROWS: Row[] = [
  row(1, "2026-01-01T00:00:00.000Z", "mtn", "completed"),
  row(2, "2026-01-01T23:59:59.999Z", "mtn", "failed"),
  row(3, "2026-01-02T00:00:00.000Z", "airtel", "completed"),
  // 23:30 on the 1st in UTC
  row(4, "2026-01-02T00:30:00.000+01:00", "mtn", "completed"),
  row(5, "2026-01-02T12:00:00.000Z", "mtn", "pending"),
  row(6, "2026-01-02T12:00:00.000Z", "mtn", "completed"),
  row(7, "2026-01-03T08:00:00.000Z", "orange", "completed"),
];

const newestFirst = (a: Row, b: Row) =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);

/** Runs the WHERE, ORDER BY and LIMIT that TransactionModel builds over ROWS. */
async function runSql(text: string, params: any[] = []): Promise<any> {
  const sql = text.replace(/\s+/g, " ");
  const where = sql.split("WHERE ")[1].split(" ORDER BY")[0].trim();

  const matched = ROWS.filter((r) =>
    where === "TRUE"
      ? true
      : where.split(" AND ").every((condition) => {
          const parts = condition.match(/^(\w+) (>=|<=|=) (?:ANY\()?\$(\d+)\)?$/);
          if (!parts) throw new Error(`unhandled condition: ${condition}`);
          const [, column, operator, index] = parts;
          const value = params[Number(index) - 1];
          const cell: any = column === "created_at" ? r.createdAt : r[column as keyof Row];
          if (Array.isArray(value)) return value.includes(cell);
          if (operator === ">=") return cell >= value;
          if (operator === "<=") return cell <= value;
          return cell === value;
        }),
  ).sort(newestFirst);

  if (sql.includes("COUNT(*)")) return { rows: [{ total: matched.length }] };

  const limit = params[params.length - 1];
  const start = sql.includes("WITH anchor") ? params[params.length - 2] + 1 : 0;
  return { rows: matched.slice(start, start + limit) };
}

/** The same filters applied by hand, comparing whole UTC days. */
function referenceIds(
  startDate?: string,
  endDate?: string,
  { provider, statuses }: TransactionListFilters = {},
) {
  const day = (r: Row) => r.createdAt.toISOString().slice(0, 10);
  return ROWS.filter(
    (r) =>
      (!startDate || day(r) >= startDate) &&
      (!endDate || day(r) <= endDate) &&
      (!provider || r.provider === provider) &&
      (!statuses?.length || statuses.includes(r.status as TransactionStatus)),
  )
    .sort(newestFirst)
    .map((r) => r.id);
}

describe("[Unit Test] Transaction filter differential", () => {
  const model = new TransactionModel();

  beforeEach(() => {
    (queryRead as jest.Mock).mockImplementation(runSql);
  });

  const completed = [TransactionStatus.Completed];

  it.each<[string, string | undefined, string | undefined, TransactionListFilters]>([
    ["no filters", undefined, undefined, {}],
    ["provider and status", undefined, undefined, { provider: "mtn", statuses: completed }],
    ["single UTC day", "2026-01-01", "2026-01-01", {}],
    ["day, provider and two statuses", "2026-01-02", "2026-01-02", {
      provider: "mtn",
      statuses: [TransactionStatus.Completed, TransactionStatus.Pending],
    }],
    ["open ended range", "2026-01-02", undefined, { statuses: completed }],
    ["empty result", "2026-02-01", undefined, { provider: "mtn" }],
  ])("matches order and totals for %s", async (_name, startDate, endDate, filters) => {
    const expected = referenceIds(startDate, endDate, filters);

    await expect(model.count(startDate, endDate, filters)).resolves.toBe(expected.length);

    const paged: string[] = [];
    for (let offset = 0; offset <= expected.length; offset += 2) {
      const page = await model.list(2, offset, startDate, endDate, filters);
      paged.push(...page.map((tx) => tx.id));
    }
    expect(paged).toEqual(expected);
  });
});
