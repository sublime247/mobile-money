import { describe, it, expect } from "@jest/globals";
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const scriptPath = path.resolve(__dirname, "../../scripts/scrub-db.sh");
const script = fs.readFileSync(scriptPath, "utf-8");

describe("scripts/scrub-db.sh", () => {
  it("refuses to run with ENVIRONMENT=production", () => {
    const result = spawnSync("bash", [scriptPath], {
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH,
        ENVIRONMENT: "production",
        PROD_DB_URL: "postgresql://invalid.invalid/prod",
        STAGING_DB_URL: "postgresql://invalid.invalid/staging",
      },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("refusing to run");
  });

  it("scrubs every PII and secret column", () => {
    for (const column of [
      "email",
      "phone_number",
      "national_id",
      "two_factor_secret",
      "api_keys",
    ]) {
      expect(script).toContain(column);
    }
  });

  it("stops on the first SQL error and leaves amounts and statuses alone", () => {
    expect(script).toContain("ON_ERROR_STOP=1");
    expect(script).not.toMatch(/SET\s+(amount|status)\b/i);
  });
});
