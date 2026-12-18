export const en = {
  checkout: {
    title: "Mobile Money Checkout",
    subtitle: "Fast, secure West & Central Africa mobile money transfer",
    amountLabel: "Amount",
    phoneLabel: "Mobile Money Phone Number",
    providerLabel: "Select Provider",
    corridorLabel: "Payment Corridor",
    feeLabel: "Network Fee",
    totalLabel: "Total Payable",
    confirmButton: "Confirm Payment",
    cancelButton: "Cancel",
    processing: "Waiting for mobile money confirmation on your phone...",
    success: "Payment confirmed! Funds are being settled.",
    retryButton: "Try Again",
  },
  kyc: {
    promptTitle: "Identity Verification Required",
    promptSubtitle:
      "Complete KYC verification to unlock higher CEMAC/WAEMU corridor limits.",
    idDocumentLabel: "National ID Card or Passport",
    selfiePrompt: "Take a clear selfie matching your identity document",
    tierUpgradeRequired:
      "This transfer exceeds your current tier limit. Please upgrade your KYC tier.",
    pendingReview: "Your documents are currently under compliance review.",
    verified: "Your identity has been verified.",
    rejected:
      "Verification could not be completed. Please resubmit clear documents.",
    submitButton: "Submit Verification",
  },
  errors: {
    MTN_CM_TIMEOUT:
      "MTN Mobile Money Cameroon did not respond in time. Please dial *126# or try again.",
    MTN_CM_INSUFFICIENT_FUNDS:
      "Insufficient MTN Mobile Money Cameroon balance to complete this transfer.",
    MTN_CM_INVALID_NUMBER:
      "Invalid MTN Cameroon phone number. Expected format: +237 67x / 68x / 650-654.",
    MTN_CM_USSD_REJECTED:
      "MTN MoMo Cameroon USSD approval was cancelled or timed out.",
    ORANGE_CM_TIMEOUT:
      "Orange Money Cameroon request timed out. Please confirm via #150# and retry.",
    ORANGE_CM_INSUFFICIENT_FUNDS:
      "Insufficient Orange Money Cameroon balance for this transaction.",
    ORANGE_CM_INVALID_PIN:
      "Orange Money Cameroon secret code verification failed.",
    ORANGE_SN_TIMEOUT:
      "Orange Money Senegal did not respond in time. Please check #144# and try again.",
    ORANGE_SN_INSUFFICIENT_FUNDS:
      "Insufficient Orange Money Senegal (XOF) balance for this transaction.",
    ORANGE_SN_OTP_EXPIRED:
      "Your Orange Money Senegal OTP code has expired. Generate a new code via #144#391#.",
    ORANGE_SN_LIMIT_EXCEEDED:
      "Orange Money Senegal transaction limit exceeded for your account tier.",
    DEFAULT: "An unexpected error occurred. Please try again.",
  },
} as const;

export type FrontendLocaleSchema = typeof en;
