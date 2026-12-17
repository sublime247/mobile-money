import { describe, it, expect, beforeAll, afterAll, beforeEach } from "@jest/globals";
import type { Server } from "http";
import {
  resetHorizonChaos,
  startHorizonMockServer,
  stopHorizonMockServer,
} from "../../src/mocks/horizonMockServer";

describe("Horizon mock server failure scenarios", () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    ({ server, url } = await startHorizonMockServer(0));
  });

  afterAll(async () => {
    await stopHorizonMockServer(server);
    expect(server.listening).toBe(false);
  });

  beforeEach(() => resetHorizonChaos());

  const submit = (headers: Record<string, string> = {}, query = "") =>
    fetch(`${url}/transactions${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ tx: "AAAA" }),
    });

  it("returns account, fee_stats and submission JSON", async () => {
    const account = await (await fetch(`${url}/accounts/GTEST`)).json();
    expect(account.account_id).toBe("GTEST");

    const fees = await (await fetch(`${url}/fee_stats`)).json();
    expect(fees.last_ledger_base_fee).toBe("100");

    const submitted = await (await submit()).json();
    expect(submitted.successful).toBe(true);
  });

  it("injects tx_bad_seq through a header", async () => {
    const res = await submit({ "x-mock-fault": "tx_bad_seq" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.extras.result_codes.transaction).toBe("tx_bad_seq");
  });

  it("injects op_underfunded through a query flag", async () => {
    const res = await submit({}, "?fault=op_underfunded");
    const body = await res.json();
    expect(body.extras.result_codes.operations).toEqual(["op_underfunded"]);
  });

  it("injects a 429 with Retry-After", async () => {
    const res = await fetch(`${url}/fee_stats?fault=429`);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
  });
});
