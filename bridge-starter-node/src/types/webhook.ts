export interface WebhookEvent<T = any> {
  /** Unique event ID from the bridge provider, used to deduplicate retries. */
  id: string;
  type: string;
  data: T;
}

export interface PaymentData {
  id: string;
  amount: number;
  status: string;
}
