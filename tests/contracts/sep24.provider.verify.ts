/**
 * Pact Provider Verification — SEP-24 transfer server
 *
 * Replays pacts/StellarWallet-Sep24TransferServer.json against the real
 * sep24Router. Persistence is replaced by in-memory fakes, so no database is
 * needed and every provider state starts (and ends) empty.
 *
 * Pacts are build artifacts of `npm run test:pact`, so this runs as a second
 * step through `npm run test:pact:verify` and is named to stay out of the
 * consumer run's testMatch.
 */
const mockTransactions = new Map<string, unknown>();

jest.mock("../../src/models/transaction", () => ({
  ...jest.requireActual("../../src/models/transaction"),
  TransactionModel: jest.fn(() => ({
    findById: async (id: string) => mockTransactions.get(id) ?? null,
  })),
}));

import { existsSync } from "fs";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import path from "path";
import express from "express";
import jwt from "jsonwebtoken";
import { Verifier } from "@pact-foundation/pact";
import { errorHandler } from "../../src/middleware/errorHandler";
import sep24Router, {
  resetSep24State,
  setSep24TransactionStore,
} from "../../src/stellar/sep24";

const PACT_FILE = path.resolve(
  __dirname,
  "../../pacts/StellarWallet-Sep24TransferServer.json",
);
const TRANSACTION_ID = "b7c2f1e4-8a3d-4c55-9f21-0d6a3e7b1a90";

const reset = async () => {
  mockTransactions.clear();
  resetSep24State();
};

describe("Pact Verification — SEP-24 transfer server", () => {
  let server: Server | undefined;

  beforeAll(async () => {
    if (!existsSync(PACT_FILE)) {
      throw new Error(`${PACT_FILE} not found — run "npm run test:pact" first`);
    }
    setSep24TransactionStore({ save: async () => undefined });

    const app = express();
    app.use(express.json());
    app.use("/sep24", sep24Router);
    app.use(errorHandler);
    const listener = createServer(app);
    server = listener;
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
  });

  afterAll(async () => {
    await new Promise((resolve) =>
      server ? server.close(resolve) : resolve(0),
    );
  });

  it("honours every interaction wallets rely on", async () => {
    const token = jwt.sign(
      { sub: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" },
      process.env.JWT_SECRET as string,
      { algorithm: "HS256", expiresIn: "5m" },
    );
    const statefully = (setup?: () => void) => ({
      setup: async () => {
        await reset();
        setup?.();
      },
      teardown: reset,
    });

    await new Verifier({
      provider: "Sep24TransferServer",
      providerBaseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
      pactUrls: [PACT_FILE],
      logLevel: "warn",
      // Swap the recorded placeholder for a valid token; requests recorded
      // without credentials stay anonymous.
      requestFilter: (req, _res, next) => {
        if (req.headers.authorization) {
          req.headers.authorization = `Bearer ${token}`;
        }
        next();
      },
      stateHandlers: {
        "USDC deposits are enabled": statefully(),
        "USDC withdrawals are enabled": statefully(),
        "no transactions exist": statefully(),
        [`a completed deposit ${TRANSACTION_ID} exists`]: statefully(() => {
          mockTransactions.set(TRANSACTION_ID, {
            id: TRANSACTION_ID,
            type: "deposit",
            status: "completed",
            amount: "100",
            createdAt: new Date("2026-01-01T00:00:00Z"),
            updatedAt: new Date("2026-01-01T00:05:00Z"),
          });
        }),
      },
    }).verifyProvider();

    expect(mockTransactions.size).toBe(0);
  }, 60_000);
});
