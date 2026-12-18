/**
 * Validation of Prometheus alerting rule files under `monitoring/`.
 *
 * Rule files are plain YAML, so a syntactically valid file can still ship
 * alerts that are missing `for`, use an unknown severity, or have no
 * actionable documentation. This module is shared by the unit test in
 * `tests/monitoring/alertRules.test.ts` and the `validate:alerts` script so
 * both enforce exactly the same schema.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { z } from "zod";

export const VALID_SEVERITIES = ["critical", "warning", "info"] as const;

const annotationsSchema = z
  .object({
    summary: z.string().min(1).optional(),
    runbook_url: z.string().min(1).optional(),
  })
  .passthrough()
  .refine(
    (annotations) => Boolean(annotations.summary || annotations.runbook_url),
    {
      message:
        "alerts need a non-empty annotations.summary or annotations.runbook_url",
      // Empty path keeps the issue at `annotations` when nested in a rule.
      path: [],
    },
  );

export const alertSchema = z
  .object({
    alert: z.string().min(1),
    expr: z.string().min(1),
    for: z.union([z.string().min(1), z.number().nonnegative()]),
    labels: z
      .object({
        severity: z.enum(VALID_SEVERITIES),
      })
      .passthrough(),
    annotations: annotationsSchema,
  })
  .passthrough();

const recordingRuleSchema = z
  .object({
    record: z.string().min(1),
    expr: z.string().min(1),
  })
  .passthrough();

export const ruleSchema = z.union([alertSchema, recordingRuleSchema]);

export const ruleFileSchema = z.object({
  groups: z
    .array(
      z
        .object({
          name: z.string().min(1),
          rules: z.array(ruleSchema).min(1),
        })
        .passthrough(),
    )
    .min(1),
});

export interface RuleFileValidation {
  file: string;
  ok: boolean;
  errors: string[];
}

function formatIssue(issue: z.ZodIssue): string {
  const path = issue.path.join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

/** Validate a single Prometheus rule file. */
export function validateRuleFile(filePath: string): RuleFileValidation {
  let document: unknown;
  try {
    document = load(readFileSync(filePath, "utf8"));
  } catch (error) {
    return {
      file: filePath,
      ok: false,
      errors: [
        `invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  // Ignore unrelated YAML in monitoring/ (for example Grafana provisioning).
  if (
    !document ||
    typeof document !== "object" ||
    !Array.isArray((document as { groups?: unknown }).groups)
  ) {
    return { file: filePath, ok: true, errors: [] };
  }

  const result = ruleFileSchema.safeParse(document);
  if (result.success) {
    return { file: filePath, ok: true, errors: [] };
  }
  return {
    file: filePath,
    ok: false,
    errors: result.error.issues.map(formatIssue),
  };
}

/**
 * Validate every YAML file under `dir` that contains Prometheus `groups`.
 * Recurses into subdirectories so new rule files are picked up automatically.
 */
export function validateRuleFiles(dir: string): RuleFileValidation[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (/\.ya?ml$/i.test(entry.name)) {
        files.push(fullPath);
      }
    }
  };
  walk(dir);
  return files.sort().map(validateRuleFile);
}
