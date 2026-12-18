import { createWorkerDrain } from "../../src/utils/gracefulShutdown";

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { warn: jest.fn() },
}));

function fakeWorker(close: () => Promise<void>) {
  const order: string[] = [];
  return {
    order,
    pause: jest.fn(async () => {
      order.push("pause");
    }),
    close: jest.fn(() => {
      order.push("close");
      return close();
    }),
  };
}

describe("createWorkerDrain", () => {
  it("stops fetching before waiting for active jobs", async () => {
    const worker = fakeWorker(async () => undefined);
    await expect(createWorkerDrain([worker], 1_000).drain()).resolves.toBe(true);
    expect(worker.pause).toHaveBeenCalledWith(true);
    expect(worker.order).toEqual(["pause", "close"]);
  });

  it("gives up after the timeout when a job never finishes", async () => {
    const worker = fakeWorker(() => new Promise<void>(() => undefined));
    await expect(createWorkerDrain([worker], 10).drain()).resolves.toBe(false);
  });
});
