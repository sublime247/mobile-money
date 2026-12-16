import { describe, it, expect } from "@jest/globals";
import fs from "fs";
import path from "path";
import { auditTrivyIgnore } from "../../scripts/security-scan";

const today = new Date("2026-06-01T00:00:00Z");

describe("auditTrivyIgnore", () => {
  it("accepts the committed .trivyignore", () => {
    const content = fs.readFileSync(
      path.resolve(__dirname, "../../.trivyignore"),
      "utf-8",
    );
    expect(auditTrivyIgnore(content)).toEqual([]);
  });

  it("accepts a documented entry that is in date", () => {
    const content = "# Unreachable code path.\nCVE-2023-12345 exp:2026-12-31\n";
    expect(auditTrivyIgnore(content, today)).toEqual([]);
  });

  it("flags undocumented, undated and expired entries", () => {
    const content = [
      "CVE-2023-0001 exp:2026-12-31",
      "",
      "# Accepted for now.",
      "CVE-2023-0002",
      "# Accepted for now.",
      "CVE-2023-0003 exp:2026-01-01",
    ].join("\n");

    expect(auditTrivyIgnore(content, today)).toEqual([
      "CVE-2023-0001: missing justification comment",
      "CVE-2023-0002: missing exp:YYYY-MM-DD review date",
      "CVE-2023-0003: expired on 2026-01-01",
    ]);
  });
});
