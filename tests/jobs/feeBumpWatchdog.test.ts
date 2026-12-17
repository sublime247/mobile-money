import * as StellarSdk from "@stellar/stellar-sdk";
import { runFeeBumpWatchdogOnce } from "../../src/stellar/feeBumpWatchdog";

jest.mock("../../src/config/stellar", () => ({
  getStellarServer: jest.fn(),
  getNetworkPassphrase: jest.fn(() => "Test SDF Network ; September 2015"),
  getFeeBumpConfig: jest.fn(() => ({ maxFeePerTransaction: 100_000 })),
}));
jest.mock("../../src/config/database", () => ({ pool: { query: jest.fn() } }));
jest.mock("../../src/models/transaction", () => ({
  TransactionModel: jest.fn(),
}));
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const NOW = Date.parse("2026-01-01T00:10:00.000Z");

function stuckTransaction() {
  const source = StellarSdk.Keypair.random();
  const transaction = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: "100", networkPassphrase: StellarSdk.Networks.TESTNET },
  )
    .addOperation(
      StellarSdk.Operation.payment({
        destination: StellarSdk.Keypair.random().publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "1",
      }),
    )
    .setTimeout(30)
    .build();
  return {
    id: "stuck",
    hash: "stuck-hash",
    envelope: transaction.toEnvelope().toXDR("base64"),
    submittedAt: new Date(NOW - 60_000).toISOString(),
  };
}

describe("fee bump confirmation race", () => {
  it("does not submit when the original confirms while the bump is built", async () => {
    const submit = jest.fn();
    const result = await runFeeBumpWatchdogOnce({
      now: () => NOW,
      loadPending: async () => [stuckTransaction()],
      getLedgerClosedAt: async () => NOW,
      isConfirmed: jest
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true),
      bumpFee: jest.fn(() => ({ envelope: "bumped" }) as any),
      submit,
    });

    expect(result.confirmed).toBe(1);
    expect(submit).not.toHaveBeenCalled();
  });
});
