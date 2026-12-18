/**
 * Pact Consumer Contract Tests — SEP-24 interactive deposit / withdraw
 *
 * Defines what a Stellar wallet (consumer) relies on from the bridge's SEP-24
 * transfer server (provider):
 *   - POST /sep24/transactions/deposit/interactive
 *   - POST /sep24/transactions/withdraw/interactive
 *   - GET  /sep24/transaction
 *
 * The generated pact is replayed against the real router in
 * tests/contracts/sep24.provider.verify.ts.
 */
import path from "path";
import { PactV3, MatchersV3 } from "@pact-foundation/pact";
import axios from "axios";

const { like, regex, string, number } = MatchersV3;

const provider = new PactV3({
  consumer: "StellarWallet",
  provider: "Sep24TransferServer",
  dir: path.resolve(__dirname, "../../pacts"),
  logLevel: "warn",
});

const ACCOUNT = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const TRANSACTION_ID = "b7c2f1e4-8a3d-4c55-9f21-0d6a3e7b1a90";
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const ISO8601_UTC = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$";
const DECIMAL_STRING = "^\\d+(\\.\\d+)?$";
const HTTPS_URL = "^https://.+$";
const SEP24_STATUS =
  "^(incomplete|pending_[a-z_]+|completed|refunded|expired|no_market|too_small|too_large|error|failed)$";

const JSON_REQUEST = { "Content-Type": "application/json" };
const JSON_RESPONSE = { "Content-Type": "application/json; charset=utf-8" };
/** The provider test swaps this placeholder for a freshly signed token. */
const AUTHORIZATION = "Bearer sep10-jwt";
const authorized = {
  Authorization: regex("^Bearer \\S+$", AUTHORIZATION),
};

const interactiveResponse = (kind: "deposit" | "withdraw") => ({
  type: string("interactive_customer_info_needed"),
  url: regex(HTTPS_URL, `https://wallet.mobilemoney.com/${kind}?token=abc`),
  id: regex(UUID, TRANSACTION_ID),
});

const anyStatus = { validateStatus: () => true };

describe("SEP-24 Interactive Transfer Contract", () => {
  describe("POST /sep24/transactions/deposit/interactive", () => {
    const path = "/sep24/transactions/deposit/interactive";
    const body = { asset_code: "USDC", amount: "100", account: ACCOUNT };

    it("starts an interactive deposit", async () => {
      await provider
        .given("USDC deposits are enabled")
        .uponReceiving("an authenticated request to start a deposit")
        .withRequest({
          method: "POST",
          path,
          headers: { ...JSON_REQUEST, ...authorized },
          body,
        })
        .willRespondWith({
          status: 200,
          headers: JSON_RESPONSE,
          body: {
            ...interactiveResponse("deposit"),
            fee_preview: {
              fee_fixed: number(0),
              fee_percent: number(0),
              fee_amount: number(0),
              net_amount: number(100),
            },
          },
        })
        .executeTest(async (mockServer) => {
          const res = await axios.post(`${mockServer.url}${path}`, body, {
            headers: { ...JSON_REQUEST, Authorization: AUTHORIZATION },
          });
          expect(res.status).toBe(200);
          expect(res.data.type).toBe("interactive_customer_info_needed");
          expect(new URL(res.data.url).protocol).toBe("https:");
          expect(res.data.id).toMatch(new RegExp(UUID));
        });
    });

    it("rejects a deposit without a SEP-10 token", async () => {
      await provider
        .given("USDC deposits are enabled")
        .uponReceiving("a request to start a deposit without authentication")
        .withRequest({ method: "POST", path, headers: JSON_REQUEST, body })
        .willRespondWith({
          status: 401,
          headers: JSON_RESPONSE,
          body: { error: like("Missing SEP-10 bearer token") },
        })
        .executeTest(async (mockServer) => {
          const res = await axios.post(`${mockServer.url}${path}`, body, {
            headers: JSON_REQUEST,
            ...anyStatus,
          });
          expect(res.status).toBe(401);
          expect(typeof res.data.error).toBe("string");
        });
    });

    it("rejects an asset the anchor does not support", async () => {
      const unsupported = { ...body, asset_code: "DOGE" };
      await provider
        .given("USDC deposits are enabled")
        .uponReceiving("a request to deposit an unsupported asset")
        .withRequest({
          method: "POST",
          path,
          headers: { ...JSON_REQUEST, ...authorized },
          body: unsupported,
        })
        .willRespondWith({
          status: 400,
          headers: JSON_RESPONSE,
          body: { error: like("Asset DOGE is not available for deposit") },
        })
        .executeTest(async (mockServer) => {
          const res = await axios.post(
            `${mockServer.url}${path}`,
            unsupported,
            {
              headers: { ...JSON_REQUEST, Authorization: AUTHORIZATION },
              ...anyStatus,
            },
          );
          expect(res.status).toBe(400);
        });
    });
  });

  describe("POST /sep24/transactions/withdraw/interactive", () => {
    const path = "/sep24/transactions/withdraw/interactive";
    const body = { asset_code: "USDC", amount: "50", account: ACCOUNT };

    it("starts an interactive withdrawal", async () => {
      await provider
        .given("USDC withdrawals are enabled")
        .uponReceiving("an authenticated request to start a withdrawal")
        .withRequest({
          method: "POST",
          path,
          headers: { ...JSON_REQUEST, ...authorized },
          body,
        })
        .willRespondWith({
          status: 200,
          headers: JSON_RESPONSE,
          body: interactiveResponse("withdraw"),
        })
        .executeTest(async (mockServer) => {
          const res = await axios.post(`${mockServer.url}${path}`, body, {
            headers: { ...JSON_REQUEST, Authorization: AUTHORIZATION },
          });
          expect(res.status).toBe(200);
          expect(res.data.type).toBe("interactive_customer_info_needed");
        });
    });

    it("rejects a withdrawal without a SEP-10 token", async () => {
      await provider
        .given("USDC withdrawals are enabled")
        .uponReceiving("a request to start a withdrawal without authentication")
        .withRequest({ method: "POST", path, headers: JSON_REQUEST, body })
        .willRespondWith({
          status: 401,
          headers: JSON_RESPONSE,
          body: { error: like("Missing SEP-10 bearer token") },
        })
        .executeTest(async (mockServer) => {
          const res = await axios.post(`${mockServer.url}${path}`, body, {
            headers: JSON_REQUEST,
            ...anyStatus,
          });
          expect(res.status).toBe(401);
        });
    });
  });

  describe("GET /sep24/transaction", () => {
    const path = "/sep24/transaction";

    it("returns the status of a known transaction", async () => {
      await provider
        .given(`a completed deposit ${TRANSACTION_ID} exists`)
        .uponReceiving("a status request for a completed deposit")
        .withRequest({
          method: "GET",
          path,
          query: { id: TRANSACTION_ID },
          headers: authorized,
        })
        .willRespondWith({
          status: 200,
          headers: JSON_RESPONSE,
          body: {
            transaction: {
              id: string(TRANSACTION_ID),
              kind: regex("^(deposit|withdrawal)$", "deposit"),
              status: regex(SEP24_STATUS, "completed"),
              amount_in: regex(DECIMAL_STRING, "100"),
              amount_out: regex(DECIMAL_STRING, "100"),
              started_at: regex(ISO8601_UTC, "2026-01-01T00:00:00.000Z"),
              completed_at: regex(ISO8601_UTC, "2026-01-01T00:05:00.000Z"),
              more_info_url: regex(
                HTTPS_URL,
                `https://api.mobilemoney.com/tx/${TRANSACTION_ID}`,
              ),
            },
          },
        })
        .executeTest(async (mockServer) => {
          const res = await axios.get(`${mockServer.url}${path}`, {
            params: { id: TRANSACTION_ID },
            headers: { Authorization: AUTHORIZATION },
          });
          expect(res.status).toBe(200);
          expect(res.data.transaction.id).toBe(TRANSACTION_ID);
          expect(res.data.transaction.status).toMatch(new RegExp(SEP24_STATUS));
        });
    });

    it("returns 404 for an unknown transaction", async () => {
      await provider
        .given("no transactions exist")
        .uponReceiving("a status request for an unknown transaction")
        .withRequest({
          method: "GET",
          path,
          query: { id: UNKNOWN_ID },
          headers: authorized,
        })
        .willRespondWith({
          status: 404,
          headers: JSON_RESPONSE,
          body: { error: like("Not found") },
        })
        .executeTest(async (mockServer) => {
          const res = await axios.get(`${mockServer.url}${path}`, {
            params: { id: UNKNOWN_ID },
            headers: { Authorization: AUTHORIZATION },
            ...anyStatus,
          });
          expect(res.status).toBe(404);
          expect(typeof res.data.error).toBe("string");
        });
    });
  });
});
