/**
 * k6 Load Test Scenario: 500 RPS Quote & Transaction Status Bursts
 *
 * Drives an open-model (constant/ramping arrival rate) mix of:
 *
 *   1. Quote discovery  — GET /api/sep38/prices       (60% of RPS)
 *   2. Status polling   — GET /api/transactions/:id   (40% of RPS)
 *
 * Profile: ramp to the target, hold, burst to BURST_FACTOR x the target, recover.
 *
 * SLO thresholds (the run exits non-zero when breached):
 *   - http_req_failed            rate  < 1%
 *   - http_req_duration          p(95) < 250ms
 *   - the same limits per endpoint, so a fast one cannot mask a slow one
 *
 * Execution:
 *   k6 run benchmarks/k6-quote-load.js
 *   k6 run -e BASE_URL=http://localhost:3000 -e RPS=500 benchmarks/k6-quote-load.js
 *
 * Environment:
 *   BASE_URL         Target host (default http://localhost:3000; TARGET_URL also works)
 *   RPS              Sustained requests per second (default 500)
 *   DURATION         Length of the steady phase (default 60s)
 *   BURST_FACTOR     Burst peak as a multiple of RPS (default 1.5)
 *   TRANSACTION_IDS  Comma-separated IDs to poll. Without it random UUIDs are
 *                    used, so the lookups miss and 404 is the expected answer.
 *   RESULTS_DIR      Where the summary JSON is written (default benchmarks/results)
 *
 * Output: <RESULTS_DIR>/load-test-quote-<timestamp>.json, which
 * benchmarks/generate-html-report.js turns into an HTML report.
 */

import http from "k6/http";
import { check } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const BASE_URL = (
  __ENV.BASE_URL ||
  __ENV.TARGET_URL ||
  "http://localhost:3000"
).replace(/\/+$/, "");
const RPS = positiveNumber("RPS", 500);
const BURST_FACTOR = positiveNumber("BURST_FACTOR", 1.5);
const DURATION = __ENV.DURATION || "60s";
const RESULTS_DIR = __ENV.RESULTS_DIR || "benchmarks/results";
const TRANSACTION_IDS = (__ENV.TRANSACTION_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

const QUOTE_SHARE = 0.6;
const STATUS_SHARE = 0.4;

function positiveNumber(name, fallback) {
  if (!__ENV[name]) return fallback;
  const value = Number(__ENV[name]);
  if (!(value > 0)) {
    throw new Error(`${name} must be a positive number, got "${__ENV[name]}"`);
  }
  return value;
}

// Metric names match load_test.js so generate-html-report.js reads both.
const quoteErrorRate = new Rate("quote_error_rate");
const quoteLatency = new Trend("quote_latency_ms", true);
const quoteCount = new Counter("quote_requests_total");
const statusErrorRate = new Rate("status_error_rate");
const statusLatency = new Trend("status_latency_ms", true);
const statusCount = new Counter("status_requests_total");
const overallErrorRate = new Rate("overall_error_rate");

function burstScenario(share, exec) {
  const target = Math.max(1, Math.round(RPS * share));
  const peak = Math.max(1, Math.round(target * BURST_FACTOR));
  return {
    executor: "ramping-arrival-rate",
    exec,
    startRate: Math.max(1, Math.round(target / 10)),
    timeUnit: "1s",
    // One VU sustains >= 4 req/s at the 250ms SLO; the rest is headroom.
    preAllocatedVUs: Math.max(5, Math.ceil(peak / 2)),
    maxVUs: Math.max(20, peak * 2),
    stages: [
      { target, duration: "10s" },
      { target, duration: DURATION },
      { target: peak, duration: "5s" },
      { target: peak, duration: "15s" },
      { target, duration: "5s" },
    ],
  };
}

export const options = {
  scenarios: {
    quote_burst: burstScenario(QUOTE_SHARE, "quoteScenario"),
    status_burst: burstScenario(STATUS_SHARE, "statusScenario"),
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<250"],
    quote_latency_ms: ["p(95)<250"],
    status_latency_ms: ["p(95)<250"],
    quote_error_rate: ["rate<0.01"],
    status_error_rate: ["rate<0.01"],
  },
  summaryTrendStats: [
    "min",
    "avg",
    "med",
    "p(50)",
    "p(90)",
    "p(95)",
    "p(99)",
    "max",
    "count",
  ],
};

const SELL_ASSETS = [
  "iso4217:USD",
  "iso4217:KES",
  "iso4217:NGN",
  "iso4217:GHS",
  "iso4217:XAF",
];
const SELL_AMOUNTS = [50, 100, 150, 200, 1000];

const pick = (items) => items[Math.floor(Math.random() * items.length)];

function randomUuid() {
  return "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );
}

function safeJson(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

export function quoteScenario() {
  const query = `sell_asset=${encodeURIComponent(pick(SELL_ASSETS))}&sell_amount=${pick(SELL_AMOUNTS)}`;
  const res = http.get(`${BASE_URL}/api/sep38/prices?${query}`, {
    headers: { Accept: "application/json" },
    tags: { name: "GET /api/sep38/prices" },
    timeout: "5s",
  });

  const ok = check(res, {
    "quote: status is 200": (r) => r.status === 200,
    "quote: returns buy_assets": (r) =>
      r.status === 200 && Array.isArray(safeJson(r)?.buy_assets),
  });
  quoteLatency.add(res.timings.duration);
  quoteCount.add(1);
  quoteErrorRate.add(!ok);
  overallErrorRate.add(!ok);
}

// Random IDs never exist, so 404 is the correct answer for them and must not
// count towards http_req_failed. Real IDs have to return 200.
const expectedStatus = TRANSACTION_IDS.length > 0 ? 200 : 404;
const statusCallback = http.expectedStatuses(expectedStatus);

export function statusScenario() {
  const id = TRANSACTION_IDS.length > 0 ? pick(TRANSACTION_IDS) : randomUuid();
  const res = http.get(
    `${BASE_URL}/api/transactions/${encodeURIComponent(id)}`,
    {
      headers: { Accept: "application/json" },
      // A fixed name keeps per-ID URLs from exploding metric cardinality.
      tags: { name: "GET /api/transactions/:id" },
      responseCallback: statusCallback,
      timeout: "5s",
    },
  );

  const ok = check(res, {
    [`status: status is ${expectedStatus}`]: (r) => r.status === expectedStatus,
  });
  statusLatency.add(res.timings.duration);
  statusCount.add(1);
  statusErrorRate.add(!ok);
  overallErrorRate.add(!ok);
}

export function handleSummary(data) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const file = `${RESULTS_DIR}/load-test-quote-${timestamp}.json`;
  const value = (metric, stat) => data.metrics[metric]?.values?.[stat] ?? 0;
  const breached = Object.entries(data.metrics).flatMap(([name, metric]) =>
    Object.entries(metric.thresholds || {})
      .filter(([, result]) => !result.ok)
      .map(([expression]) => `${name}: ${expression}`),
  );

  const lines = [
    "",
    `Target       ${BASE_URL} @ ${RPS} RPS (burst x${BURST_FACTOR})`,
    `Requests     ${value("http_reqs", "count")} (${value("http_reqs", "rate").toFixed(1)}/s average incl. ramps)`,
    `Failed       ${(value("http_req_failed", "rate") * 100).toFixed(2)}%`,
    `p95 all      ${value("http_req_duration", "p(95)").toFixed(2)} ms`,
    `p95 quotes   ${value("quote_latency_ms", "p(95)").toFixed(2)} ms`,
    `p95 status   ${value("status_latency_ms", "p(95)").toFixed(2)} ms`,
    `Dropped      ${value("dropped_iterations", "count")} iterations`,
    `Thresholds   ${breached.length === 0 ? "PASS" : `FAIL (${breached.join("; ")})`}`,
    `Summary JSON ${file}`,
    "",
  ];
  return { [file]: JSON.stringify(data, null, 2), stdout: lines.join("\n") };
}
