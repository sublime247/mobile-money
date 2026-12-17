import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const SCRIPT = path.resolve(__dirname, "../../scripts/pre-flight.sh");

const DESTRUCTIVE = "003_drop_legacy";

// Stand-ins for the client binaries. Each one is driven by FAKE_* variables, so
// the tests need neither a database, Redis nor network access.
const FAKE_PSQL = `#!/usr/bin/env bash
[[ "$FAKE_DB_DOWN" == "1" ]] && exit 2
case "\${!#}" in
  "SELECT 1") echo 1 ;;
  *to_regclass*) echo "\${FAKE_LEDGER:-t}" ;;
  *"FROM schema_migrations"*)
    [[ "$FAKE_LEDGER_UNREADABLE" == "1" ]] && exit 1
    printf '%s\\n' $FAKE_APPLIED ;;
  *) echo "unexpected SQL: \${!#}" >&2; exit 9 ;;
esac
`;

const FAKE_REDIS = `#!/usr/bin/env bash
case "$*" in
  *PING) echo "\${FAKE_REDIS_PING-PONG}" ;;
  *"INFO memory")
    printf 'used_memory:%s\\r\\nmaxmemory:%s\\r\\ntotal_system_memory:%s\\r\\n' \\
      "\${FAKE_REDIS_USED-100}" "\${FAKE_REDIS_MAX-1000}" "\${FAKE_REDIS_SYSTEM-1000}" ;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
[[ " $FAKE_HORIZON_DOWN " == *" \${!#} "* ]] && exit 22
exit 0
`;

describe("scripts/pre-flight.sh", () => {
  let dir: string;
  let env: Record<string, string>;

  const addMigration = (name: string, sql: string) =>
    fs.writeFileSync(path.join(dir, "migrations", name), sql);

  const run = (overrides: Record<string, string> = {}, args: string[] = []) => {
    const result = spawnSync("bash", [SCRIPT, ...args], {
      env: { ...env, ...overrides } as unknown as NodeJS.ProcessEnv,
      encoding: "utf-8",
    });
    return { code: result.status, output: result.stdout + result.stderr };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-"));
    fs.mkdirSync(path.join(dir, "migrations"));
    addMigration("001_init.sql", "CREATE TABLE users (id INT);");
    addMigration(
      "002_add_email.sql",
      "ALTER TABLE users ADD COLUMN email TEXT;",
    );
    addMigration(
      "002_add_email.down.sql",
      "ALTER TABLE users DROP COLUMN email;",
    );

    const bin = (name: string, body: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, body, { mode: 0o755 });
      return file;
    };

    // Not inherited from process.env, which may hold real credentials
    env = {
      PATH: process.env.PATH ?? "",
      PSQL_BIN: bin("psql", FAKE_PSQL),
      REDIS_CLI_BIN: bin("redis-cli", FAKE_REDIS),
      CURL_BIN: bin("curl", FAKE_CURL),
      PREFLIGHT_MIGRATIONS_DIR: path.join(dir, "migrations"),
      PREFLIGHT_MIN_DISK_MB: "0",
      FAKE_APPLIED: "001_init 002_add_email",
      DATABASE_URL: "postgresql://app:s3cr3t-db@db.internal:5432/app",
      REDIS_URL: "redis://redis.internal:6379",
      STELLAR_NETWORK: "PUBLIC",
      STELLAR_HORIZON_URL: "https://horizon.stellar.org",
      STELLAR_ISSUER_SECRET: "SBQWY3DNPFWGSZJAMFZWIZLGOJSXG5DVOJSXG5A",
      JWT_SECRET: "b7f1c2d9e8a34f56",
      DB_ENCRYPTION_KEY: "4c1e9b7a6d2f8035",
      PII_MASTER_KEY: "90ab3e7d5c6f1824",
    };
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("exits 0 when every check passes", () => {
    const { code, output } = run();

    expect(output).toContain("Pre-flight passed");
    expect(output).toContain("No pending migrations");
    expect(code).toBe(0);
  });

  it("exits 2 for an unknown option or an invalid setting", () => {
    expect(run({}, ["--nope"]).code).toBe(2);
    expect(run({ PREFLIGHT_MIN_DISK_MB: "lots" }).code).toBe(2);
  });

  it("reports every failure in one run", () => {
    const { code, output } = run({
      JWT_SECRET: "",
      FAKE_DB_DOWN: "1",
      FAKE_REDIS_PING: "",
    });

    expect(code).toBe(1);
    expect(output).toContain("failed with 3 problem(s)");
  });

  describe("environment variables", () => {
    it.each(["", "   "])("fails when a required variable is %j", (value) => {
      const { code, output } = run({ STELLAR_ISSUER_SECRET: value });

      expect(code).toBe(1);
      expect(output).toContain("STELLAR_ISSUER_SECRET is not set");
    });

    it.each([
      "changeme",
      "CHANGE_ME_IN_PRODUCTION",
      "your-secret-key",
      "replace-with-real-value",
      "<jwt-secret>",
      "SXXXXXXXX",
      "SXXX...",
    ])("fails on the placeholder %j", (value) => {
      const { code, output } = run({ JWT_SECRET: value });

      expect(code).toBe(1);
      expect(output).toContain("JWT_SECRET still has a placeholder value");
    });

    it("never prints variable values", () => {
      const { output } = run({
        JWT_SECRET: "changeme-s3cr3t-jwt",
        FAKE_DB_DOWN: "1",
      });

      expect(output).not.toContain("s3cr3t");
    });

    it("uses PREFLIGHT_REQUIRED_VARS when it is set", () => {
      const { code, output } = run({
        PREFLIGHT_REQUIRED_VARS: "MTN_API_KEY",
        JWT_SECRET: "",
      });

      expect(code).toBe(1);
      expect(output).toContain("MTN_API_KEY is not set");
      expect(output).not.toContain("JWT_SECRET");
    });
  });

  it("fails when disk space is below the minimum", () => {
    const { code, output } = run({ PREFLIGHT_MIN_DISK_MB: "999999999" });

    expect(code).toBe(1);
    expect(output).toContain("MB free on");
  });

  describe("database", () => {
    it("fails when PostgreSQL is unreachable", () => {
      const { code, output } = run({ FAKE_DB_DOWN: "1" });

      expect(code).toBe(1);
      expect(output).toContain("Cannot connect to PostgreSQL");
    });

    it("fails when applied migrations cannot be read", () => {
      const { code, output } = run({ FAKE_LEDGER_UNREADABLE: "1" });

      expect(code).toBe(1);
      expect(output).toContain("Could not read applied migrations");
    });

    it("fails when the PostgreSQL client is missing", () => {
      const { code, output } = run({ PSQL_BIN: path.join(dir, "missing") });

      expect(code).toBe(1);
      expect(output).toContain("not found");
    });

    it("allows pending migrations that are not destructive", () => {
      const { code, output } = run({ FAKE_APPLIED: "001_init" });

      expect(output).toContain("Pending: 002_add_email");
      expect(code).toBe(0);
    });

    it("treats every migration as pending on a new database", () => {
      const { code, output } = run({ FAKE_LEDGER: "f" });

      expect(output).toContain("2 pending migration(s)");
      expect(code).toBe(0);
    });

    it("accepts ledgers that hold only the migration number", () => {
      const { code, output } = run({ FAKE_APPLIED: "001 002" });

      expect(output).toContain("No pending migrations");
      expect(code).toBe(0);
    });

    it.each([
      ["DROP TABLE", "DROP TABLE legacy;"],
      ["DROP COLUMN", "ALTER TABLE users DROP COLUMN email;"],
      ["TRUNCATE", "truncate legacy;"],
      ["DELETE", "DELETE FROM legacy;"],
      ["a type change", "ALTER TABLE users ALTER COLUMN id TYPE BIGINT;"],
      ["a statement split over lines", "DROP\n  TABLE legacy;"],
    ])("blocks a pending migration with %s", (_name, sql) => {
      addMigration(`${DESTRUCTIVE}.sql`, sql);
      const { code, output } = run();

      expect(code).toBe(1);
      expect(output).toContain(
        `Pending destructive migration is not approved: ${DESTRUCTIVE}`,
      );
      expect(output).toContain(`PREFLIGHT_APPROVED_MIGRATIONS=${DESTRUCTIVE}`);
    });

    it("ignores destructive SQL in comments and ON DELETE clauses", () => {
      addMigration(
        `${DESTRUCTIVE}.sql`,
        "-- DROP TABLE a;\n/* TRUNCATE\n b; */\nCREATE TABLE c (id INT REFERENCES users ON DELETE CASCADE);",
      );

      expect(run().code).toBe(0);
    });

    it("passes a destructive migration once it is approved by name", () => {
      addMigration(`${DESTRUCTIVE}.sql`, "DROP TABLE legacy;");

      for (const approval of [DESTRUCTIVE, `other, ${DESTRUCTIVE}.sql`]) {
        expect(run({ PREFLIGHT_APPROVED_MIGRATIONS: approval }).code).toBe(0);
      }
      // Approval covers the exact migration, not a prefix of its name
      expect(run({ PREFLIGHT_APPROVED_MIGRATIONS: "003" }).code).toBe(1);
    });

    it("does not block on a destructive migration that was already applied", () => {
      addMigration(`${DESTRUCTIVE}.sql`, "DROP TABLE legacy;");

      expect(
        run({ FAKE_APPLIED: `001_init 002_add_email ${DESTRUCTIVE}` }).code,
      ).toBe(0);
    });
  });

  describe("Redis", () => {
    it.each(["", "LOADING Redis is loading the dataset in memory"])(
      "fails when PING answers %j",
      (reply) => {
        const { code, output } = run({ FAKE_REDIS_PING: reply });

        expect(code).toBe(1);
        expect(output).toContain("did not answer PING with PONG");
      },
    );

    it("fails when memory use reaches the limit", () => {
      const { code, output } = run({ FAKE_REDIS_USED: "800" });

      expect(code).toBe(1);
      expect(output).toContain("Redis memory is 80% used");
      expect(
        run({ FAKE_REDIS_USED: "800", PREFLIGHT_REDIS_MAX_MEMORY_PCT: "90" })
          .code,
      ).toBe(0);
    });

    it("measures against system memory when maxmemory is not set", () => {
      const { code, output } = run({
        FAKE_REDIS_MAX: "0",
        FAKE_REDIS_USED: "950",
      });

      expect(code).toBe(1);
      expect(output).toContain("95% used");
    });

    it("fails when memory use cannot be read", () => {
      const { code, output } = run({ FAKE_REDIS_USED: "" });

      expect(code).toBe(1);
      expect(output).toContain("Could not read Redis memory usage");
    });
  });

  describe("Horizon", () => {
    const A = "https://a.example.com";
    const B = "https://b.example.com";

    it("fails when no node is reachable", () => {
      const { code, output } = run({
        STELLAR_HORIZON_URL: `${A},${B}`,
        FAKE_HORIZON_DOWN: `${A} ${B}`,
      });

      expect(code).toBe(1);
      expect(output).toContain("No Horizon node is reachable");
    });

    it("passes when one of several nodes is reachable", () => {
      const { code, output } = run({
        STELLAR_HORIZON_URL: `${A}, ${B}`,
        FAKE_HORIZON_DOWN: A,
      });

      expect(output).toContain(`Unreachable: ${A}`);
      expect(code).toBe(0);
    });
  });
});
