/**
 * Checks the parts of benchmarks/k6-quote-load.js that do not need k6: SLO
 * thresholds, environment overrides, pass/fail classification, and that its
 * summary renders through benchmarks/generate-html-report.js.
 */
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const mockGet = jest.fn();
const mockAdd = jest.fn();

jest.mock(
  "k6/http",
  () => ({
    __esModule: true,
    default: {
      get: mockGet,
      expectedStatuses: (...codes: number[]) => codes,
    },
  }),
  { virtual: true },
);
jest.mock(
  "k6",
  () => ({
    check: (res: unknown, checks: Record<string, (r: unknown) => boolean>) =>
      Object.values(checks).every((run) => run(res)),
  }),
  { virtual: true },
);
jest.mock(
  "k6/metrics",
  () => {
    class Metric {
      constructor(private readonly name: string) {}
      add(value: unknown) {
        mockAdd(this.name, value);
      }
    }
    return { Counter: Metric, Rate: Metric, Trend: Metric };
  },
  { virtual: true },
);

function load(env: Record<string, string> = {}) {
  (globalThis as Record<string, unknown>).__ENV = env;
  let script: any;
  jest.isolateModules(() => {
    script = require("../../benchmarks/k6-quote-load.js");
  });
  return script;
}

const response = (status: number, body: unknown = {}) => ({
  status,
  json: () => body,
  timings: { duration: 12 },
});

describe("benchmarks/k6-quote-load.js", () => {
  beforeEach(() => jest.clearAllMocks());
  afterAll(() => {
    delete (globalThis as Record<string, unknown>).__ENV;
  });

  it("pins the SLO thresholds", () => {
    expect(load().options.thresholds).toMatchObject({
      http_req_failed: ["rate<0.01"],
      http_req_duration: ["p(95)<250"],
    });
  });

  it("splits RPS across both endpoints, 500 by default", () => {
    const rate = (script: any) =>
      Object.values<any>(script.options.scenarios).reduce(
        (sum, scenario) => sum + scenario.stages[0].target,
        0,
      );
    expect(rate(load())).toBe(500);
    expect(rate(load({ RPS: "50" }))).toBe(50);
    expect(() => load({ RPS: "fast" })).toThrow(/RPS must be a positive/);
  });

  it("requests quotes from BASE_URL and flags unusable answers", () => {
    const script = load({ BASE_URL: "http://api.test/" });

    mockGet.mockReturnValue(response(200, { buy_assets: [] }));
    script.quoteScenario();
    expect(mockGet.mock.calls[0][0]).toMatch(
      /^http:\/\/api\.test\/api\/sep38\/prices\?sell_asset=iso4217%3A[A-Z]{3}&sell_amount=\d+$/,
    );
    expect(mockAdd).toHaveBeenCalledWith("quote_error_rate", false);

    mockGet.mockReturnValue(response(429));
    script.quoteScenario();
    expect(mockAdd).toHaveBeenCalledWith("quote_error_rate", true);
  });

  it("accepts 404 only when polling generated transaction IDs", () => {
    mockGet.mockReturnValue(response(404));

    load().statusScenario();
    expect(mockGet.mock.calls[0][1].responseCallback).toEqual([404]);
    expect(mockAdd).toHaveBeenCalledWith("status_error_rate", false);

    load({ TRANSACTION_IDS: "tx-1, " }).statusScenario();
    expect(mockGet.mock.calls[1][0]).toMatch(/\/api\/transactions\/tx-1$/);
    expect(mockGet.mock.calls[1][1].responseCallback).toEqual([200]);
    expect(mockAdd).toHaveBeenCalledWith("status_error_rate", true);
  });

  it("writes a summary the HTML report generator can render", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-load-"));
    try {
      const latency = { values: { "p(50)": 20, "p(95)": 90, "p(99)": 120 } };
      const output = load({ RESULTS_DIR: dir }).handleSummary({
        metrics: {
          http_reqs: { values: { count: 500, rate: 480 } },
          http_req_duration: {
            ...latency,
            thresholds: { "p(95)<250": { ok: true } },
          },
          http_req_failed: { values: { rate: 0 } },
          overall_error_rate: { values: { rate: 0 } },
          quote_latency_ms: latency,
          quote_requests_total: { values: { count: 300, rate: 288 } },
          quote_error_rate: { values: { rate: 0 } },
          status_latency_ms: latency,
          status_requests_total: { values: { count: 200, rate: 192 } },
          status_error_rate: { values: { rate: 0 } },
        },
      });
      expect(output.stdout).toContain("PASS");

      const file = Object.keys(output).find((key) => key !== "stdout")!;
      expect(path.basename(file)).toMatch(/^load-test-quote-.*\.json$/);
      fs.writeFileSync(file, output[file]);

      const html = path.join(dir, "report.html");
      for (const args of [
        [file, "--out", html],
        ["--out", html, file],
      ]) {
        execFileSync(process.execPath, [
          path.join(ROOT, "benchmarks/generate-html-report.js"),
          ...args,
        ]);
        const report = fs.readFileSync(html, "utf8");
        expect(report).toContain("✅ PASS");
        expect(report).toContain("GET /api/sep38/prices");
        expect(report).toContain("NOT RUN"); // customer lookup
        fs.unlinkSync(html);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
