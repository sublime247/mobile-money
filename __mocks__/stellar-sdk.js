// Lightweight CJS stub for @stellar/stellar-sdk in Pact/webhook contract tests
// that only transitively import src/config/stellar.ts via src/monitoring/metrics.ts.
module.exports = {
  Networks: {
    TESTNET: "Test SDF Network ; September 2015",
    PUBLIC: "Public Global Stellar Network ; September 2015",
  },
  Horizon: {
    Server: class Server {
      constructor(url) {
        this.serverURL = url;
      }
      loadAccount() {
        return Promise.resolve({ balances: [], sequenceNumber: () => "0" });
      }
      ledgers() {
        return { limit: () => ({ order: () => ({ call: () => Promise.resolve({ records: [] }) }) }) };
      }
    },
  },
  Asset: {
    native: () => ({ code: "XLM", isNative: () => true }),
  },
  Keypair: {
    fromPublicKey: (publicKey) => ({ publicKey: () => publicKey }),
    fromSecret: () => ({ publicKey: () => "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" }),
    random: () => ({
      publicKey: () => "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      secret: () => "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422",
    }),
  },
  StrKey: {
    isValidEd25519PublicKey: () => true,
  },
  BASE_FEE: "100",
};
