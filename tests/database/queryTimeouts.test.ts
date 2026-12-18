import { describe, expect, it, jest, beforeEach } from "@jest/globals";

const mockPoolConnect = jest.fn();
const mockClientQuery = jest.fn();
const mockClientRelease = jest.fn();

jest.mock("../../src/config/database", () => ({
  pool: {
    connect: (...args: unknown[]) => mockPoolConnect(...args),
  },
}));

describe("queryWithTimeoutGuard", () => {
  let queryWithTimeoutGuard: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Reset module cache to get fresh import
    jest.resetModules();
    const dbModule = await import("../../src/config/database");
    queryWithTimeoutGuard = dbModule.queryWithTimeoutGuard;
  });

  it("sets statement_timeout and lock_timeout before executing query", async () => {
    const mockClient = {
      query: mockClientQuery,
      release: mockClientRelease,
    };
    mockPoolConnect.mockResolvedValueOnce(mockClient);
    mockClientQuery.mockResolvedValueOnce({ rows: [] });
    mockClientQuery.mockResolvedValueOnce({ rows: [] });
    mockClientQuery.mockResolvedValueOnce({ rows: [] });

    await queryWithTimeoutGuard("SELECT 1");

    expect(mockClientQuery).toHaveBeenCalledTimes(3);
    expect(mockClientQuery).toHaveBeenNthCalledWith(
      1,
      "SET LOCAL statement_timeout = $1",
      [10000],
    );
    expect(mockClientQuery).toHaveBeenNthCalledWith(
      2,
      "SET LOCAL lock_timeout = $1",
      [2000],
    );
    expect(mockClientQuery).toHaveBeenNthCalledWith(3, "SELECT 1", undefined);
  });

  it("accepts custom timeout values", async () => {
    const mockClient = {
      query: mockClientQuery,
      release: mockClientRelease,
    };
    mockPoolConnect.mockResolvedValueOnce(mockClient);
    mockClientQuery.mockResolvedValue({ rows: [] });

    await queryWithTimeoutGuard("SELECT 1", undefined, {
      statementTimeoutMs: 5000,
      lockTimeoutMs: 1000,
    });

    expect(mockClientQuery).toHaveBeenNthCalledWith(
      1,
      "SET LOCAL statement_timeout = $1",
      [5000],
    );
    expect(mockClientQuery).toHaveBeenNthCalledWith(
      2,
      "SET LOCAL lock_timeout = $1",
      [1000],
    );
  });

  it("passes query parameters correctly", async () => {
    const mockClient = {
      query: mockClientQuery,
      release: mockClientRelease,
    };
    mockPoolConnect.mockResolvedValueOnce(mockClient);
    mockClientQuery.mockResolvedValue({ rows: [] });

    await queryWithTimeoutGuard("SELECT * FROM users WHERE id = $1", ["123"]);

    expect(mockClientQuery).toHaveBeenNthCalledWith(
      3,
      "SELECT * FROM users WHERE id = $1",
      ["123"],
    );
  });

  it("releases client even when query fails", async () => {
    const mockClient = {
      query: mockClientQuery,
      release: mockClientRelease,
    };
    mockPoolConnect.mockResolvedValueOnce(mockClient);
    mockClientQuery.mockRejectedValueOnce(new Error("Query failed"));

    await expect(queryWithTimeoutGuard("SELECT 1")).rejects.toThrow(
      "Query failed",
    );

    expect(mockClientRelease).toHaveBeenCalled();
  });

  it("releases client even when SET LOCAL fails", async () => {
    const mockClient = {
      query: mockClientQuery,
      release: mockClientRelease,
    };
    mockPoolConnect.mockResolvedValueOnce(mockClient);
    mockClientQuery.mockRejectedValueOnce(new Error("SET LOCAL failed"));

    await expect(queryWithTimeoutGuard("SELECT 1")).rejects.toThrow(
      "SET LOCAL failed",
    );

    expect(mockClientRelease).toHaveBeenCalled();
  });

  it("returns query result on success", async () => {
    const mockResult = { rows: [{ id: 1, name: "test" }] };
    const mockClient = {
      query: mockClientQuery,
      release: mockClientRelease,
    };
    mockPoolConnect.mockResolvedValueOnce(mockClient);
    mockClientQuery.mockResolvedValue({ rows: [] });
    mockClientQuery.mockResolvedValue({ rows: [] });
    mockClientQuery.mockResolvedValueOnce(mockResult);

    const result = await queryWithTimeoutGuard("SELECT * FROM users");

    expect(result).toEqual(mockResult);
    expect(mockClientRelease).toHaveBeenCalled();
  });
});
