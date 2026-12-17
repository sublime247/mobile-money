import type { Registry } from "prom-client";

/**
 * Label names whose values grow with users or traffic. Each distinct value is a
 * new time series, so one of these can run Prometheus out of memory. Matching
 * ignores case and underscores.
 */
export const UNBOUNDED_LABELS = [
  "user_id",
  "transaction_id",
  "tx_hash",
  "ip",
  "ip_address",
  "msisdn",
  "phone",
  "phone_number",
  "email",
  "reference_id",
  "request_id",
  "correlation_id",
] as const;

const normalize = (label: string) => label.toLowerCase().replace(/_/g, "");
const banned = new Set(UNBOUNDED_LABELS.map(normalize));

export function assertBoundedLabels(
  metricName: string,
  labelNames: readonly string[] = [],
): void {
  const unbounded = labelNames.filter((label) => banned.has(normalize(label)));
  if (unbounded.length > 0) {
    throw new Error(
      `Metric "${metricName}" uses unbounded label(s): ${unbounded.join(", ")}. ` +
        "See docs/PAYMENT_OBSERVABILITY.md.",
    );
  }
}

/** Checks every later registration on `registry`. Off in production. */
export function installCardinalityGuard(
  registry: Pick<Registry, "registerMetric">,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
  if (nodeEnv === "production" || typeof registry.registerMetric !== "function") {
    return;
  }

  const registerMetric = registry.registerMetric.bind(registry);
  registry.registerMetric = ((metric: unknown) => {
    const { name, labelNames } = metric as {
      name: string;
      labelNames?: string[];
    };
    assertBoundedLabels(name, labelNames);
    registerMetric(metric as Parameters<typeof registerMetric>[0]);
  }) as Registry["registerMetric"];
}
