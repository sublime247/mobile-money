import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import {
  alertSchema,
  ruleFileSchema,
  validateRuleFile,
  validateRuleFiles,
} from "../../src/utils/alertRules";

const monitoring = join(__dirname, "../../monitoring");

const validAlert = {
  alert: "ExampleAlert",
  expr: "up == 0",
  for: "1m",
  labels: { severity: "warning", team: "platform" },
  annotations: {
    summary: "Example is down",
    runbook_url: "https://runbooks.internal/example",
  },
};

describe("Prometheus alert rule validation", () => {
  it("accepts every Prometheus rule file shipped in monitoring/", () => {
    const results = validateRuleFiles(monitoring);

    expect(results.length).toBeGreaterThan(0);
    expect(results.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        join(monitoring, "alerts.yml"),
        join(monitoring, "prometheus-rules.yml"),
      ]),
    );
    for (const result of results) {
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it("every alert in the shipped rule files has the required fields and actionable annotations", () => {
    for (const { file } of validateRuleFiles(monitoring)) {
      const document = load(readFileSync(file, "utf8"));
      if (!document || typeof document !== "object") continue;
      if (!Array.isArray((document as { groups?: unknown }).groups)) continue;

      const result = ruleFileSchema.safeParse(document);
      expect(result.success).toBe(true);
      if (!result.success) continue;

      for (const group of result.data.groups) {
        for (const rule of group.rules) {
          if (!("alert" in rule)) continue;
          expect(rule.alert).toBeTruthy();
          expect(rule.expr).toBeTruthy();
          expect(rule.for).toBeTruthy();
          expect(["critical", "warning", "info"]).toContain(
            rule.labels.severity,
          );
          expect(
            rule.annotations.summary || rule.annotations.runbook_url,
          ).toBeTruthy();
        }
      }
    }
  });

  it.each([
    ["a missing for clause", { ...validAlert, for: undefined }, "for"],
    ["an empty expression", { ...validAlert, expr: "" }, "expr"],
    [
      "an unknown severity",
      { ...validAlert, labels: { severity: "urgent" } },
      "labels.severity",
    ],
    [
      "no summary and no runbook URL",
      {
        ...validAlert,
        annotations: { description: "not actionable on its own" },
      },
      "annotations",
    ],
  ])("rejects an alert with %s", (_label, alert, expectedPath) => {
    const result = alertSchema.safeParse(alert);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.map(({ path }) => path.join(".")),
      ).toContain(expectedPath);
    }
  });

  it("allows recording rules without alert-only fields", () => {
    const result = ruleFileSchema.safeParse({
      groups: [
        {
          name: "recording",
          rules: [{ record: "job:errors:rate5m", expr: "rate(errors[5m])" }],
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("reports parse errors with the file path", () => {
    const result = validateRuleFile(join(__dirname, "does-not-exist.yml"));
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/invalid YAML/);
  });
});
