// callback bodies per provider, see docs/PACT_CONTRACT_TESTING.md before editing

const orange = (status: string, extra: Record<string, unknown> = {}) => ({
  reference: "ORANGE-1700000000000",
  status,
  transactionId: "OM-123",
  amount: "100",
  currency: "XAF",
  ...extra,
});

const mtn = (status: string) => ({
  externalId: "MTN-1700000000000",
  amount: "100",
  currency: "EUR",
  payer: { partyIdType: "MSISDN", partyId: "46733123450" },
  status,
});

const airtel = (status: string) => ({
  transaction_id: "AIRTEL-1700000000000",
  event_type: `transaction.${status}`,
  status,
});

const success = orange("SUCCESSFUL");
const mtnSuccess = mtn("SUCCESSFUL");
const airtelSuccess = airtel("completed");

export const orangeWebhooks = {
  success,
  failed: orange("FAILED", { failureReason: "Insufficient funds" }),
  pending: orange("PENDING"),
  duplicate: { ...success },
};

export const mtnWebhooks = {
  success: mtnSuccess,
  failed: mtn("FAILED"),
  pending: mtn("PENDING"),
  duplicate: { ...mtnSuccess },
};

export const airtelWebhooks = {
  success: airtelSuccess,
  failed: airtel("failed"),
  pending: airtel("pending"),
  duplicate: { ...airtelSuccess },
};
