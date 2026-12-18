import fs from "fs";
import os from "os";
import path from "path";
import {
  findMissingDownMigrations,
  hasNoDownPragma,
  lintSql,
  run,
} from "../check-migrations";

const ruleIds = (sql: string) => lintSql(sql).violations.map((v) => v.rule.id);

describe("check-migrations: locking DDL rules", () => {
  it("passes zero-downtime-safe migrations", () => {
    const sql = `
      CREATE TABLE IF NOT EXISTS payouts (
        id UUID PRIMARY KEY,
        status VARCHAR(20) NOT NULL
      );
      ALTER TABLE transactions ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS note TEXT;
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tx_status ON transactions(status);
      CREATE UNIQUE INDEX CONCURRENTLY idx_tx_ref ON transactions(reference);
      DROP INDEX CONCURRENTLY IF EXISTS idx_old;
    `;
    expect(lintSql(sql).violations).toEqual([]);
  });

  it("rejects CREATE INDEX without CONCURRENTLY", () => {
    expect(ruleIds("CREATE INDEX idx_a ON t(a);")).toEqual(["NO_CONCURRENT_INDEX"]);
    expect(ruleIds("CREATE UNIQUE INDEX IF NOT EXISTS idx_a ON t(a);")).toEqual([
      "NO_CONCURRENT_INDEX",
    ]);
  });

  it("rejects ADD COLUMN ... NOT NULL without a default, in any clause order", () => {
    expect(ruleIds("ALTER TABLE users ADD COLUMN tier TEXT NOT NULL;")).toEqual([
      "ADD_COLUMN_NOT_NULL_NO_DEFAULT",
    ]);
    expect(
      ruleIds(`ALTER TABLE users
                 ADD COLUMN a TEXT DEFAULT 'x' NOT NULL,
                 ADD COLUMN b INTEGER NOT NULL;`),
    ).toEqual(["ADD_COLUMN_NOT_NULL_NO_DEFAULT"]);
  });

  it("accepts DEFAULT before or after NOT NULL and ignores ADD CONSTRAINT", () => {
    expect(ruleIds("ALTER TABLE u ADD COLUMN a INT DEFAULT 0 NOT NULL;")).toEqual([]);
    expect(ruleIds("ALTER TABLE u ADD COLUMN a NUMERIC(10, 2) NOT NULL DEFAULT 0;")).toEqual([]);
    expect(
      ruleIds("ALTER TABLE u ADD CONSTRAINT ck CHECK (a IS NOT NULL) NOT VALID;"),
    ).toEqual([]);
  });

  it("flags the other exclusive-lock statements", () => {
    expect(ruleIds("ALTER TABLE u DROP COLUMN legacy;")).toEqual(["DROP_COLUMN"]);
    expect(ruleIds("ALTER TABLE u ALTER COLUMN a TYPE BIGINT;")).toEqual(["ALTER_COLUMN_TYPE"]);
    expect(ruleIds("ALTER TABLE u ALTER COLUMN a SET NOT NULL;")).toEqual(["SET_NOT_NULL"]);
    expect(ruleIds("VACUUM FULL transactions;")).toEqual(["VACUUM_FULL"]);
    expect(ruleIds("CLUSTER transactions USING idx_tx;")).toEqual(["CLUSTER"]);
    expect(ruleIds("DROP TABLE old_things;")).toEqual(["DROP_TABLE"]);
    expect(ruleIds("DROP INDEX idx_old;")).toEqual(["DROP_INDEX_NO_CONCURRENT"]);
    expect(ruleIds("TRUNCATE TABLE audit_logs;")).toEqual(["TRUNCATE"]);
  });

  it("does not match DDL inside comments or string literals", () => {
    const sql = `
      -- CREATE INDEX idx_commented ON t(a);
      /* DROP TABLE users; */
      COMMENT ON TABLE t IS 'CREATE INDEX idx_in_string ON t(a); TRUNCATE t';
    `;
    expect(lintSql(sql).violations).toEqual([]);
  });

  it("lints DDL inside DO blocks", () => {
    const sql = `
      DO $$
      BEGIN
        CREATE INDEX idx_in_do ON t(a);
      END
      $$;
    `;
    expect(ruleIds(sql)).toEqual(["NO_CONCURRENT_INDEX"]);
  });

  it("reports the line where a multi-line statement starts", () => {
    const sql = "SELECT 1;\n\nCREATE INDEX\n  idx_a\n  ON t(a);\n";
    expect(lintSql(sql).violations[0].line).toBe(3);
  });
});

describe("check-migrations: allow-lock pragma", () => {
  it("bypasses a violation when placed above the statement", () => {
    const sql = `
      -- allow-lock: table is created in this same migration and is empty
      CREATE INDEX idx_new ON brand_new_table(a);
    `;
    const res = lintSql(sql);
    expect(res.violations).toEqual([]);
    expect(res.allowed).toEqual([
      expect.objectContaining({
        ruleIds: ["NO_CONCURRENT_INDEX"],
        reason: "table is created in this same migration and is empty",
      }),
    ]);
  });

  it("bypasses a violation when placed inline on the statement", () => {
    const sql = "ALTER TABLE u ADD COLUMN a INT NOT NULL; -- allow-lock: u is empty in every env\n";
    expect(lintSql(sql).violations).toEqual([]);
  });

  it("only covers the statement it annotates", () => {
    const sql = `
      CREATE INDEX idx_a ON t(a); -- allow-lock: small lookup table
      CREATE INDEX idx_b ON t(b);
    `;
    const res = lintSql(sql);
    expect(res.allowed).toHaveLength(1);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0].text).toContain("idx_b");
  });

  it("requires a reason", () => {
    const sql = "-- allow-lock:\nCREATE INDEX idx_a ON t(a);";
    expect(ruleIds(sql)).toEqual(["NO_CONCURRENT_INDEX"]);
  });
});

describe("check-migrations: down-migration pairing", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-migrations-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, sql: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, sql);
    return file;
  };

  it("accepts a migration with a matching .down.sql", () => {
    const up = write("20261217_add_x.sql", "ALTER TABLE t ADD COLUMN x TEXT;");
    write("20261217_add_x.down.sql", "ALTER TABLE t DROP COLUMN x;");
    expect(findMissingDownMigrations([up])).toEqual([]);
  });

  it("accepts an explicit no-down-migration pragma", () => {
    const sql = "-- no-down-migration: data backfill, nothing to undo\nUPDATE t SET x = 1;";
    expect(hasNoDownPragma(sql)).toBe(true);
    const up = write("20261217_backfill.sql", sql);
    expect(findMissingDownMigrations([up])).toEqual([]);
  });

  it("reports a migration with neither", () => {
    const up = write("20261217_add_y.sql", "ALTER TABLE t ADD COLUMN y TEXT;");
    expect(findMissingDownMigrations([up])).toEqual([up]);
  });

  it("run() fails for unpaired or dangerous files and passes clean ones", () => {
    const quiet = { cwd: dir, migrationsDir: dir, log: () => {}, error: () => {} };

    const unpaired = write("20261217_a.sql", "ALTER TABLE t ADD COLUMN a TEXT;");
    expect(run([unpaired], quiet)).toBe(1);

    write("20261217_a.down.sql", "ALTER TABLE t DROP COLUMN a;");
    expect(run([unpaired], quiet)).toBe(0);

    const risky = write("20261217_b.sql", "CREATE INDEX idx_b ON t(b);");
    write("20261217_b.down.sql", "DROP INDEX CONCURRENTLY idx_b;");
    expect(run([risky], quiet)).toBe(1);

    fs.writeFileSync(risky, "-- allow-lock: t has under 100 rows\nCREATE INDEX idx_b ON t(b);");
    expect(run([risky], quiet)).toBe(0);
  });

  it("run() --all lints every migration in the directory", () => {
    const quiet = { cwd: dir, migrationsDir: dir, log: () => {}, error: () => {} };
    write("001_ok.sql", "CREATE INDEX CONCURRENTLY idx_ok ON t(a);");
    write("001_ok.down.sql", "DROP INDEX CONCURRENTLY idx_ok;");
    expect(run(["--all"], quiet)).toBe(0);
    write("002_bad.sql", "CREATE INDEX idx_bad ON t(a);");
    write("002_bad.down.sql", "DROP INDEX CONCURRENTLY idx_bad;");
    expect(run(["--all"], quiet)).toBe(1);
  });
});
