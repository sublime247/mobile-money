import { Counter, Registry } from "prom-client";
import { installCardinalityGuard } from "../../src/monitoring/cardinalityGuard";

function counter(labelNames: string[], nodeEnv = "test") {
  const registry = new Registry();
  installCardinalityGuard(registry, nodeEnv);
  return () =>
    new Counter({
      name: "guarded_total",
      help: "guarded",
      labelNames,
      registers: [registry],
    });
}

describe("metric label cardinality guard", () => {
  it("accepts bounded labels", () => {
    expect(counter(["provider", "status"])).not.toThrow();
  });

  it.each(["userId", "user_id", "txHash", "ip", "msisdn"])(
    "rejects the unbounded label %s",
    (label) => {
      expect(counter(["provider", label])).toThrow(/unbounded label/);
    },
  );

  it("does not throw in production", () => {
    expect(counter(["userId"], "production")).not.toThrow();
  });
});
