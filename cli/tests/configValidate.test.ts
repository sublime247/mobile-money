/**
 * `momo-cli config validate` (#2693): pre-flight environment checker.
 */
import {
  formatValidationResult,
  maskSecret,
  validateConfig,
} from "../src/configValidate";

describe("validateConfig", () => {
  const VALID_ENV = {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:pass@prod-host:5432/db",
    REDIS_URL: "redis://prod-host:6379",
    STELLAR_ISSUER_SECRET: "SDNJSSOBC5ZOT65OH2U2KBA637777777777777777777777777777777",
    DB_ENCRYPTION_KEY: "a-real-32-char-production-key!!",
    PII_MASTER_KEY: "a-real-32-char-master-key-value!",
    STELLAR_NETWORK: "mainnet",
    STELLAR_HORIZON_URL: "https://horizon.stellar.org",
  };

  it("passes with no issues when every required key is set to a real production value", () => {
    const result = validateConfig({ env: VALID_ENV });
    expect(result.ok).toBe(true);
    expect(result.issues).toHaveLength(0);
    expect(result.checkedKeys).toContain("DATABASE_URL");
    expect(result.checkedKeys).toContain("STELLAR_ISSUER_SECRET");
  });

  it("flags every missing required key with an actionable fix hint", () => {
    const result = validateConfig({ env: { NODE_ENV: "development" } });
    expect(result.ok).toBe(false);

    const keys = result.issues.map((i) => i.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "DATABASE_URL",
        "REDIS_URL",
        "STELLAR_ISSUER_SECRET",
        "DB_ENCRYPTION_KEY",
        "PII_MASTER_KEY",
      ]),
    );
    for (const issue of result.issues) {
      expect(issue.severity).toBe("error");
      expect(issue.message).toMatch(/Set .* in your \.env file/);
    }
  });

  it("treats a blank/whitespace-only value the same as missing", () => {
    const result = validateConfig({
      env: { ...VALID_ENV, DATABASE_URL: "   " },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.key === "DATABASE_URL")).toBe(true);
  });

  it("errors when a development placeholder secret is used with NODE_ENV=production", () => {
    const result = validateConfig({
      env: {
        ...VALID_ENV,
        DB_ENCRYPTION_KEY: "development-encryption-key-32-chars-long",
      },
    });
    expect(result.ok).toBe(false);
    const issue = result.issues.find((i) => i.key === "DB_ENCRYPTION_KEY");
    expect(issue?.severity).toBe("error");
    expect(issue?.message).toMatch(/placeholder/);
  });

  it("does not flag a development placeholder secret outside production", () => {
    const result = validateConfig({
      env: {
        ...VALID_ENV,
        NODE_ENV: "development",
        DB_ENCRYPTION_KEY: "development-encryption-key-32-chars-long",
      },
    });
    expect(
      result.issues.some(
        (i) => i.key === "DB_ENCRYPTION_KEY" && /placeholder/.test(i.message),
      ),
    ).toBe(false);
  });

  it("warns when testnet keys are used with NODE_ENV=production", () => {
    const result = validateConfig({
      env: { ...VALID_ENV, STELLAR_NETWORK: "testnet" },
    });
    const issue = result.issues.find((i) => i.key === "STELLAR_NETWORK");
    expect(issue?.severity).toBe("warning");
    // Warnings alone must not fail the overall check.
    expect(result.ok).toBe(true);
  });

  it("warns when STELLAR_HORIZON_URL points at testnet even if STELLAR_NETWORK says mainnet", () => {
    const result = validateConfig({
      env: {
        ...VALID_ENV,
        STELLAR_HORIZON_URL: "https://horizon-testnet.stellar.org",
      },
    });
    expect(
      result.issues.some((i) => i.key === "STELLAR_NETWORK"),
    ).toBe(true);
  });

  it("warns on a short ADMIN_API_KEY in production but does not fail the overall check", () => {
    const result = validateConfig({
      env: { ...VALID_ENV, ADMIN_API_KEY: "short" },
    });
    const issue = result.issues.find((i) => i.key === "ADMIN_API_KEY");
    expect(issue?.severity).toBe("warning");
    expect(result.ok).toBe(true);
  });
});

describe("maskSecret", () => {
  it("masks a long secret to its first/last 4 characters", () => {
    expect(maskSecret("SDNJSSOBC5ZOT65OH2U2KBA6377777777777777")).toBe(
      "SDNJ…7777",
    );
  });

  it("returns [SET] for a short value instead of leaking it", () => {
    expect(maskSecret("short")).toBe("[SET]");
  });

  it("returns [EMPTY] for an empty string", () => {
    expect(maskSecret("")).toBe("[EMPTY]");
  });
});

describe("formatValidationResult", () => {
  it("never prints a raw secret value, only masked status lines", () => {
    const env = {
      DATABASE_URL: "postgresql://user:supersecretpassword@host/db",
      REDIS_URL: "redis://host:6379",
      STELLAR_ISSUER_SECRET: "SDNJSSOBC5ZOT65OH2U2KBA637777777777777777777777777777777",
      DB_ENCRYPTION_KEY: "a-real-32-char-production-key!!",
      PII_MASTER_KEY: "a-real-32-char-master-key-value!",
    };
    const result = validateConfig({ env: { ...env, NODE_ENV: "production" } });
    const output = formatValidationResult(result, env as NodeJS.ProcessEnv);

    expect(output).not.toContain("supersecretpassword");
    expect(output).toContain("DATABASE_URL");
  });

  it("prints 'All checks passed.' when there are no issues", () => {
    const env = {
      DATABASE_URL: "postgresql://user:pass@host/db",
      REDIS_URL: "redis://host:6379",
      STELLAR_ISSUER_SECRET: "SDNJSSOBC5ZOT65OH2U2KBA637777777777777777777777777777777",
      DB_ENCRYPTION_KEY: "a-real-32-char-production-key!!",
      PII_MASTER_KEY: "a-real-32-char-master-key-value!",
      STELLAR_NETWORK: "mainnet",
      STELLAR_HORIZON_URL: "https://horizon.stellar.org",
    };
    const result = validateConfig({ env: { ...env, NODE_ENV: "production" } });
    const output = formatValidationResult(result, env as NodeJS.ProcessEnv);
    expect(output).toContain("All checks passed.");
  });
});
