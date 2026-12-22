import { jsonFormat } from "../../src/utils/logger";

/**
 * #2687: verifies that production JSON log output stays valid single-line
 * NDJSON for ELK/Filebeat ingestion, with the required schema fields
 * present on every line.
 *
 * Note: the issue's acceptance criteria name the required field
 * `timestamp`; the logger's actual wire field is `time` (see
 * `src/utils/logger.ts`'s `jsonFormat`, already consumed by the ELK
 * pipeline's Logstash template). Renaming the field would be a breaking
 * change to the existing index mapping, so these tests validate the real
 * field name instead of renaming production output to match the issue text.
 */
function emitLine(info: Record<string, unknown>): string {
  const transformed = jsonFormat.transform(info as never);
  return (transformed as unknown as Record<symbol, string>)[
    Symbol.for("message")
  ];
}

describe("JSON log schema (#2687)", () => {
  it("is a single line of valid JSON with the required ELK fields", () => {
    const line = emitLine({ level: "info", message: "payout dispatched" });

    expect(line.includes("\n")).toBe(false);

    const parsed = JSON.parse(line);
    expect(typeof parsed.time).toBe("string");
    expect(typeof parsed.level).toBe("string");
    expect(typeof parsed.service).toBe("string");
    expect(parsed.service.length).toBeGreaterThan(0);
    expect(parsed.msg).toBe("payout dispatched");
  });

  it("keeps a multi-line error stack trace from breaking single-line NDJSON framing", () => {
    const err = new Error("provider outage");
    err.stack = "Error: provider outage\n    at a (x.ts:1:1)\n    at b (y.ts:2:2)";

    const line = emitLine({ level: "error", message: "sync failed", err });

    expect(line.includes("\n")).toBe(false);

    const parsed = JSON.parse(line);
    expect(parsed.err.stack).toContain("provider outage");
    expect(parsed.err.stack).toContain("\n");
  });

  it("keeps a multi-line message string from breaking single-line NDJSON framing", () => {
    const line = emitLine({
      level: "warn",
      message: "first line\nsecond line\nthird line",
    });

    expect(line.includes("\n")).toBe(false);
    expect(JSON.parse(line).msg).toBe("first line\nsecond line\nthird line");
  });

  it("produces independently parseable lines when multiple log entries are newline-joined", () => {
    const stream = [
      emitLine({ level: "info", message: "request started" }),
      emitLine({
        level: "error",
        message: "request failed",
        err: new Error("boom"),
      }),
      emitLine({ level: "info", message: "request completed" }),
    ].join("\n");

    const lines = stream.split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("uppercases the level field", () => {
    const line = emitLine({ level: "debug", message: "trace detail" });
    expect(JSON.parse(line).level).toBe("DEBUG");
  });
});
