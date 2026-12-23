import fs from 'fs';
import path from 'path';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const repoRoot = path.resolve(__dirname, '../..');
const monitoringDir = path.join(repoRoot, 'monitoring');
const dashboardsDir = path.join(monitoringDir, 'dashboards');
const metricsFiles = [
  path.join(repoRoot, 'src/monitoring/metrics.ts'),
  path.join(repoRoot, 'src/utils/metrics.ts'),
];
const rulesFile = path.join(monitoringDir, 'prometheus-rules.yml');

function readJson(filePath: string): JsonValue {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as JsonValue;
}

function listDashboardFiles(): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(monitoringDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      files.push(path.join(monitoringDir, entry.name));
    }
  }
  if (fs.existsSync(dashboardsDir)) {
    for (const entry of fs.readdirSync(dashboardsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        files.push(path.join(dashboardsDir, entry.name));
      }
    }
  }
  return files.sort();
}

function collectPanels(value: JsonValue, panels: Array<Record<string, JsonValue>> = []): Array<Record<string, JsonValue>> {
  if (Array.isArray(value)) {
    for (const item of value) collectPanels(item, panels);
    return panels;
  }
  if (!value || typeof value !== 'object') return panels;
  const record = value as Record<string, JsonValue>;
  if (typeof record.id === 'number' && typeof record.type === 'string') {
    panels.push(record);
  }
  for (const child of Object.values(record)) collectPanels(child, panels);
  return panels;
}

function collectStringsByKey(value: JsonValue, key: string, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectStringsByKey(item, key, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  const record = value as Record<string, JsonValue>;
  for (const [k, v] of Object.entries(record)) {
    if (k === key && typeof v === 'string') out.push(v);
    collectStringsByKey(v, key, out);
  }
  return out;
}

function collectDatasources(value: JsonValue, out: JsonValue[] = []): JsonValue[] {
  if (Array.isArray(value)) {
    for (const item of value) collectDatasources(item, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  const record = value as Record<string, JsonValue>;
  for (const [k, v] of Object.entries(record)) {
    if (k === 'datasource') out.push(v);
    collectDatasources(v, out);
  }
  return out;
}

function isValidDatasourcePlaceholder(value: JsonValue): boolean {
  if (value === null) return true;
  if (typeof value === 'string') return value.length > 0;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, JsonValue>;
  if (record.uid === undefined && record.type === undefined) return false;
  if (record.uid !== undefined && typeof record.uid !== 'string') return false;
  if (record.type !== undefined && typeof record.type !== 'string') return false;
  if (typeof record.uid === 'string' && record.uid.length === 0) return false;
  if (typeof record.type === 'string' && record.type.length === 0) return false;
  return true;
}

function extractMetricNamesFromExpr(expr: string): string[] {
  const names = new Set<string>();
  const metricRe = /\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b(?=\s*(?:\{|\[|\())/g;
  for (const match of expr.matchAll(metricRe)) {
    names.add(match[1]);
  }
  return [...names];
}

function parseDefinedMetrics(): Set<string> {
  const names = new Set<string>();
  for (const file of metricsFiles) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/name:\s*["'`]([a-zA-Z_:][a-zA-Z0-9_:]*)["'`]/g)) {
      names.add(match[1]);
    }
  }
  return names;
}

function parseRecordingRules(): Set<string> {
  const names = new Set<string>();
  if (!fs.existsSync(rulesFile)) return names;
  const source = fs.readFileSync(rulesFile, 'utf8');
  for (const match of source.matchAll(/^\s*-\s*record:\s*([a-zA-Z_:][a-zA-Z0-9_:]*)\s*$/gm)) {
    names.add(match[1]);
  }
  return names;
}

const PROMQL_KEYWORDS = new Set([
  'sum', 'rate', 'increase', 'histogram_quantile', 'by', 'le', 'on', 'or', 'and', 'unless',
  'avg', 'min', 'max', 'count', 'count_values', 'topk', 'bottomk', 'quantile', 'stddev',
  'stdvar', 'sum_over_time', 'avg_over_time', 'min_over_time', 'max_over_time', 'count_over_time',
  'last_over_time', 'present_over_time', 'changes', 'resets', 'deriv', 'predict_linear', 'delta',
  'idelta', 'irate', 'label_replace', 'label_join', 'vector', 'scalar', 'time', 'clamp_max',
  'clamp_min', 'abs', 'ceil', 'floor', 'round', 'sort', 'sort_desc', 'group_left', 'group_right',
  'offset', 'bool', 'ignoring', 'without',
]);

// Exporter-provided metrics documented in monitoring/README.md (not registered in TS).
const EXTERNAL_EXPORTER_METRICS = new Set([
  'mobile_money_provider_float_balance',
  'mobile_money_provider_float_debits_total',
]);

describe('Grafana dashboards', () => {
  const dashboardFiles = listDashboardFiles();
  const definedMetrics = parseDefinedMetrics();
  const recordingRules = parseRecordingRules();
  const knownMetrics = new Set([...definedMetrics, ...recordingRules, ...EXTERNAL_EXPORTER_METRICS]);

  it('discovers dashboard JSON files in monitoring/', () => {
    expect(dashboardFiles.length).toBeGreaterThan(0);
  });

  for (const file of dashboardFiles) {
    const relative = path.relative(repoRoot, file);

    describe(relative, () => {
      const dashboard = readJson(file);
      const panels = collectPanels(dashboard);

      it('parses as valid JSON object', () => {
        expect(dashboard).not.toBeNull();
        expect(typeof dashboard).toBe('object');
        expect(Array.isArray(dashboard)).toBe(false);
      });

      it('has no duplicate panel IDs', () => {
        const ids = panels.map((panel) => panel.id as number);
        const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
        expect(duplicates).toEqual([]);
      });

      it('uses valid datasource placeholders', () => {
        const datasources = collectDatasources(dashboard);
        expect(datasources.length).toBeGreaterThan(0);
        for (const datasource of datasources) {
          expect(isValidDatasourcePlaceholder(datasource)).toBe(true);
        }
      });

      it('references known Prometheus metric names', () => {
        const exprs = collectStringsByKey(dashboard, 'expr');
        const referenced = new Set<string>();
        for (const expr of exprs) {
          for (const metric of extractMetricNamesFromExpr(expr)) {
            if (PROMQL_KEYWORDS.has(metric)) continue;
            referenced.add(metric);
          }
        }

        const isKnown = (metric: string): boolean => {
          if (knownMetrics.has(metric)) return true;
          const base = metric.replace(/_(bucket|sum|count)$/, '');
          return knownMetrics.has(base);
        };
        const unknown = [...referenced].filter((metric) => !isKnown(metric)).sort();
        expect(unknown).toEqual([]);
      });

      it('has non-empty PromQL targets for data panels', () => {
        const dataPanels = panels.filter((panel) => panel.type !== 'row');
        expect(dataPanels.length).toBeGreaterThan(0);
        for (const panel of dataPanels) {
          const exprs = collectStringsByKey(panel as unknown as JsonValue, 'expr')
            .map((expr) => expr.trim())
            .filter((expr) => expr.length > 0);
          expect(exprs.length).toBeGreaterThan(0);
        }
      });
    });
  }
});
