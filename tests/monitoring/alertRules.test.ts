import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

type RuleDoc = {
  groups?: Array<{
    name?: unknown;
    rules?: Array<Record<string, unknown>>;
  }>;
};

const repoRoot = path.resolve(__dirname, '../..');
const monitoringDir = path.join(repoRoot, 'monitoring');
const ruleFiles = ['alerts.yml', 'prometheus-rules.yml'].map((name) => path.join(monitoringDir, name));

const VALID_SEVERITIES = new Set(['critical', 'warning', 'info']);

function loadRuleDoc(filePath: string): RuleDoc {
  const raw = fs.readFileSync(filePath, 'utf8');
  return yaml.load(raw) as RuleDoc;
}

function collectAlertRules(doc: RuleDoc): Array<Record<string, unknown>> {
  const alerts: Array<Record<string, unknown>> = [];
  for (const group of doc.groups ?? []) {
    for (const rule of group.rules ?? []) {
      if (typeof rule.alert === 'string') {
        alerts.push(rule);
      }
    }
  }
  return alerts;
}

describe('monitoring/*.yml alert rules', () => {
  for (const filePath of ruleFiles) {
    const fileName = path.basename(filePath);

    test(`${fileName} parses as valid YAML with a groups array`, () => {
      expect(fs.existsSync(filePath)).toBe(true);
      const doc = loadRuleDoc(filePath);
      expect(Array.isArray(doc.groups)).toBe(true);
      expect(doc.groups!.length).toBeGreaterThan(0);
    });

    test(`${fileName} every alert rule has alert, expr, for, and labels.severity`, () => {
      const doc = loadRuleDoc(filePath);
      const alerts = collectAlertRules(doc);
      expect(alerts.length).toBeGreaterThan(0);

      for (const rule of alerts) {
        expect(typeof rule.alert).toBe('string');
        expect(typeof rule.expr).toBe('string');
        expect((rule.expr as string).trim().length).toBeGreaterThan(0);
        expect(typeof rule.for).toBe('string');

        const labels = rule.labels as Record<string, unknown> | undefined;
        expect(labels).toBeDefined();
        expect(typeof labels?.severity).toBe('string');
      }
    });

    test(`${fileName} every alert has a runbook_url or an actionable summary`, () => {
      const doc = loadRuleDoc(filePath);
      const alerts = collectAlertRules(doc);

      for (const rule of alerts) {
        const annotations = (rule.annotations ?? {}) as Record<string, unknown>;
        const runbookUrl = annotations.runbook_url;
        const summary = annotations.summary;

        const hasRunbookUrl = typeof runbookUrl === 'string' && runbookUrl.trim().length > 0;
        const hasActionableSummary = typeof summary === 'string' && summary.trim().length >= 20;

        expect(hasRunbookUrl || hasActionableSummary).toBe(true);
      }
    });

    test(`${fileName} every alert severity is critical, warning, or info`, () => {
      const doc = loadRuleDoc(filePath);
      const alerts = collectAlertRules(doc);

      for (const rule of alerts) {
        const labels = rule.labels as Record<string, unknown> | undefined;
        const severity = labels?.severity;
        expect(typeof severity).toBe('string');
        expect(VALID_SEVERITIES.has(severity as string)).toBe(true);
      }
    });
  }
});
