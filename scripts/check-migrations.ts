#!/usr/bin/env tsx
/**
 * Zero-downtime migration linter (#2661).
 *
 * Two checks run on every up-migration it inspects:
 *
 *   1. Down-migration pairing: `migrations/<name>.sql` must have a sibling
 *      `migrations/<name>.down.sql`, or declare `-- no-down-migration` (an
 *      optional reason may follow: `-- no-down-migration: <reason>`).
 *
 *   2. Locking DDL: statements that take long ACCESS EXCLUSIVE locks or rewrite
 *      tables on a live Postgres database are rejected (see RULES below).
 *      An intentional exception is allowed with an inline pragma:
 *
 *        -- allow-lock: <reason>
 *
 *      placed on any line of the offending statement or on the comment lines
 *      directly above it. The reason is required; an empty pragma does not
 *      suppress anything.
 *
 * Usage:
 *   tsx scripts/check-migrations.ts [file1.sql file2.sql ...]
 *       Lint the given files (CI passes the files changed in a pull request).
 *
 *   tsx scripts/check-migrations.ts
 *       Lint the migrations that are new relative to MIGRATIONS_BASE_REF
 *       (default: origin/main), plus untracked ones. Down-migration pairing is
 *       checked for every migration in migrations/.
 *
 *   tsx scripts/check-migrations.ts --all
 *       Lint every migration in migrations/, including legacy ones that
 *       predate this check.
 */

import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";

// ── Rules ─────────────────────────────────────────────────────────────────────

export interface Rule {
  id: string;
  description: string;
  /** Receives one statement, comments and string literals blanked, whitespace collapsed. */
  test: (statement: string) => boolean;
  guidance: string;
}

/** Split on commas that are not inside parentheses. */
function splitTopLevel(sql: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(sql.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(sql.slice(start));
  return parts;
}

const ADD_COLUMN_CLAUSE =
  /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b)[\w"]+\s[\s\S]*$/i;

function addsNotNullColumnWithoutDefault(statement: string): boolean {
  if (!/\bALTER\s+TABLE\b/i.test(statement)) return false;
  return splitTopLevel(statement).some((clause) => {
    const match = ADD_COLUMN_CLAUSE.exec(clause);
    if (!match) return false;
    const definition = match[0];
    return (
      /\bNOT\s+NULL\b/i.test(definition) &&
      !/\bDEFAULT\b/i.test(definition) &&
      !/\bGENERATED\b/i.test(definition)
    );
  });
}

export const RULES: Rule[] = [
  {
    id: "NO_CONCURRENT_INDEX",
    description: "CREATE INDEX without CONCURRENTLY blocks writes to the table",
    test: (s) => /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY\b)/i.test(s),
    guidance:
      "Use CREATE INDEX CONCURRENTLY. It cannot run inside a transaction block, so keep it in its own migration.",
  },
  {
    id: "ADD_COLUMN_NOT_NULL_NO_DEFAULT",
    description:
      "ALTER TABLE ... ADD COLUMN ... NOT NULL without DEFAULT fails on non-empty tables or forces a rewrite",
    test: addsNotNullColumnWithoutDefault,
    guidance:
      "Give the column a constant DEFAULT, or add it nullable, back-fill in batches, then enforce NOT NULL via a NOT VALID CHECK constraint.",
  },
  {
    id: "DROP_COLUMN",
    description: "ALTER TABLE ... DROP COLUMN takes an ACCESS EXCLUSIVE lock",
    test: (s) => /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+COLUMN\b/i.test(s),
    guidance:
      "Stop reading the column in application code first, deploy, then drop it in a later migration.",
  },
  {
    id: "ALTER_COLUMN_TYPE",
    description:
      "ALTER TABLE ... ALTER COLUMN ... TYPE rewrites the table unless the cast is binary-compatible",
    test: (s) =>
      /\bALTER\s+TABLE\b[\s\S]*\bALTER\s+(?:COLUMN\s+)?[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(s),
    guidance:
      "Add a new column with the desired type, migrate data in batches, switch the application over, then drop the old column.",
  },
  {
    id: "SET_NOT_NULL",
    description:
      "ALTER TABLE ... ALTER COLUMN ... SET NOT NULL scans the whole table under an exclusive lock",
    test: (s) =>
      /\bALTER\s+TABLE\b[\s\S]*\bALTER\s+(?:COLUMN\s+)?[\w"]+\s+SET\s+NOT\s+NULL\b/i.test(s),
    guidance:
      "Add a CHECK (col IS NOT NULL) NOT VALID constraint, VALIDATE CONSTRAINT in a separate step, then SET NOT NULL (Postgres 12+ skips the scan).",
  },
  {
    id: "VACUUM_FULL",
    description: "VACUUM FULL takes an ACCESS EXCLUSIVE lock",
    test: (s) => /\bVACUUM\s+(?:\([^)]*\bFULL\b[^)]*\)|FULL\b)/i.test(s),
    guidance: "Never put VACUUM FULL in a migration. Run it manually during a maintenance window.",
  },
  {
    id: "CLUSTER",
    description: "CLUSTER takes an ACCESS EXCLUSIVE lock",
    test: (s) => /(?:^|\s)CLUSTER(?:\s+VERBOSE)?(?:\s+[\w".]+(?:\s+USING\s+[\w".]+)?)?\s*$/i.test(s),
    guidance: "Never put CLUSTER in a migration. Run it manually during a maintenance window.",
  },
  {
    id: "DROP_TABLE",
    description: "DROP TABLE takes an ACCESS EXCLUSIVE lock and is irreversible",
    test: (s) => /\bDROP\s+TABLE\b/i.test(s),
    guidance:
      "Make sure no deployed code references the table. Consider renaming it first and dropping it in a later release.",
  },
  {
    id: "DROP_INDEX_NO_CONCURRENT",
    description: "DROP INDEX without CONCURRENTLY blocks access to the table",
    test: (s) => /\bDROP\s+INDEX\b(?!\s+CONCURRENTLY\b)/i.test(s),
    guidance: "Use DROP INDEX CONCURRENTLY, in its own migration.",
  },
  {
    id: "TRUNCATE",
    description: "TRUNCATE takes an ACCESS EXCLUSIVE lock",
    test: (s) => /\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?[\w".]+/i.test(s),
    guidance: "Delete rows in batches with DELETE ... WHERE instead.",
  },
];

// ── Pragmas ───────────────────────────────────────────────────────────────────

const ALLOW_LOCK_PRAGMA = /^--\s*allow-lock\s*:(.*)$/i;
const NO_DOWN_PRAGMA = /^--\s*no-down-migration\b/i;

interface LineComment {
  line: number;
  text: string;
}

// ── SQL scanning ──────────────────────────────────────────────────────────────

interface ScannedSql {
  /** Same length as the input: comments and string-literal contents are spaces, newlines kept. */
  masked: string;
  comments: LineComment[];
}

/**
 * Blank out comments and string literals so rules never match inside them,
 * keeping every character offset (and so every line number) stable.
 * Dollar-quote delimiters are blanked but their bodies are kept: DO blocks run
 * their DDL during the migration, so it is linted like any other statement.
 */
export function scanSql(sql: string): ScannedSql {
  const out = sql.split("");
  const comments: LineComment[] = [];
  let line = 1;
  let i = 0;

  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };
  const countLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (sql[k] === "\n") line++;
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      let end = sql.indexOf("\n", i);
      if (end === -1) end = sql.length;
      comments.push({ line, text: sql.slice(i, end).trim() });
      blank(i, end);
      i = end;
      continue;
    }

    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      blank(i, j);
      countLines(i, j);
      i = j;
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      blank(i + 1, j);
      countLines(i, j + 1);
      i = j + 1;
      continue;
    }

    if (ch === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag && !/[\w$]/.test(sql[i - 1] ?? "")) {
        blank(i, i + tag[0].length);
        i += tag[0].length;
        continue;
      }
    }

    if (ch === "\n") line++;
    i++;
  }

  return { masked: out.join(""), comments };
}

interface Statement {
  startLine: number;
  endLine: number;
  sql: string;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let k = 0; k < offset; k++) if (text[k] === "\n") line++;
  return line;
}

export function splitStatements(masked: string): Statement[] {
  const statements: Statement[] = [];
  let start = 0;
  for (let i = 0; i <= masked.length; i++) {
    if (i === masked.length || masked[i] === ";") {
      const chunk = masked.slice(start, i);
      const lead = chunk.search(/\S/);
      if (lead !== -1) {
        const trimmedEnd = start + chunk.replace(/\s+$/, "").length;
        statements.push({
          startLine: lineAt(masked, start + lead),
          endLine: lineAt(masked, trimmedEnd),
          sql: chunk.replace(/\s+/g, " ").trim(),
        });
      }
      start = i + 1;
    }
  }
  return statements;
}

// ── Linting ───────────────────────────────────────────────────────────────────

export interface Violation {
  file: string;
  line: number;
  rule: Rule;
  text: string;
}

export interface AllowedLock {
  file: string;
  line: number;
  ruleIds: string[];
  reason: string;
}

export interface LintResult {
  violations: Violation[];
  allowed: AllowedLock[];
}

function excerpt(sql: string): string {
  return sql.length > 160 ? `${sql.slice(0, 157)}...` : sql;
}

export function lintSql(sql: string, file = "<inline>"): LintResult {
  const { masked, comments } = scanSql(sql);
  const statements = splitStatements(masked);
  const pragmas = comments
    .map((c) => ({ line: c.line, match: ALLOW_LOCK_PRAGMA.exec(c.text) }))
    .filter((p) => p.match)
    .map((p) => ({ line: p.line, reason: p.match![1].trim() }));

  const result: LintResult = { violations: [], allowed: [] };
  let previousEnd = 0;

  for (const statement of statements) {
    const hits = RULES.filter((rule) => rule.test(statement.sql));
    if (hits.length > 0) {
      const pragma = pragmas.find(
        (p) =>
          p.reason.length > 0 &&
          p.line > previousEnd &&
          p.line <= statement.endLine,
      );
      if (pragma) {
        result.allowed.push({
          file,
          line: statement.startLine,
          ruleIds: hits.map((r) => r.id),
          reason: pragma.reason,
        });
      } else {
        for (const rule of hits) {
          result.violations.push({
            file,
            line: statement.startLine,
            rule,
            text: excerpt(statement.sql),
          });
        }
      }
    }
    previousEnd = statement.endLine;
  }

  return result;
}

export function hasNoDownPragma(sql: string): boolean {
  return scanSql(sql).comments.some((c) => NO_DOWN_PRAGMA.test(c.text));
}

export function downPathFor(upPath: string): string {
  return upPath.replace(/\.sql$/i, ".down.sql");
}

export function isUpMigration(file: string): boolean {
  return /\.sql$/i.test(file) && !/\.down\.sql$/i.test(file);
}

/** Up-migrations that have neither a .down.sql sibling nor a no-down-migration pragma. */
export function findMissingDownMigrations(upFiles: string[]): string[] {
  return upFiles.filter(
    (file) =>
      !fs.existsSync(downPathFor(file)) &&
      !hasNoDownPragma(fs.readFileSync(file, "utf-8")),
  );
}

// ── File discovery ────────────────────────────────────────────────────────────

export const MIGRATIONS_DIR = path.resolve(__dirname, "..", "migrations");

export function listUpMigrations(dir = MIGRATIONS_DIR): string[] {
  return fs
    .readdirSync(dir)
    .filter(isUpMigration)
    .sort()
    .map((f) => path.join(dir, f));
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Up-migrations added since the merge-base with `baseRef`, plus untracked ones.
 * Returns null when git or the base ref is unavailable.
 */
export function findNewMigrations(baseRef: string, dir = MIGRATIONS_DIR): string[] | null {
  const repoRoot = path.resolve(dir, "..");
  const rel = path.relative(repoRoot, dir) || ".";
  try {
    const mergeBase = git(["merge-base", "HEAD", baseRef], repoRoot).trim();
    const added = git(
      ["diff", "--name-only", "--diff-filter=A", mergeBase, "--", rel],
      repoRoot,
    );
    const untracked = git(
      ["ls-files", "--others", "--exclude-standard", "--", rel],
      repoRoot,
    );
    return Array.from(
      new Set(
        `${added}\n${untracked}`
          .split("\n")
          .map((f) => f.trim())
          .filter((f) => f && path.dirname(path.join(repoRoot, f)) === dir)
          .filter(isUpMigration)
          .map((f) => path.join(repoRoot, f)),
      ),
    ).sort();
  } catch {
    return null;
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────

export interface CliOptions {
  cwd?: string;
  migrationsDir?: string;
  baseRef?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export function run(args: string[], options: CliOptions = {}): number {
  const cwd = options.cwd ?? process.cwd();
  const dir = options.migrationsDir ?? MIGRATIONS_DIR;
  const log = options.log ?? ((m: string) => console.log(m));
  const error = options.error ?? ((m: string) => console.error(m));
  const rel = (f: string) => path.relative(cwd, f) || f;

  const lintAll = args.includes("--all");
  const explicit = args.filter((a) => !a.startsWith("--")).map((f) => path.resolve(cwd, f));

  let toLint: string[];
  let toPair: string[];

  if (explicit.length > 0) {
    const missing = explicit.filter((f) => !fs.existsSync(f));
    for (const f of missing) log(`  SKIP  ${rel(f)} (not found)`);
    toLint = explicit.filter((f) => fs.existsSync(f) && isUpMigration(f));
    toPair = toLint;
  } else {
    toPair = listUpMigrations(dir);
    if (lintAll) {
      toLint = toPair;
    } else {
      const baseRef = options.baseRef ?? process.env.MIGRATIONS_BASE_REF ?? "origin/main";
      const found = findNewMigrations(baseRef, dir);
      if (found === null) {
        log(`Could not diff against ${baseRef}; set MIGRATIONS_BASE_REF or pass files explicitly.`);
      }
      toLint = found ?? [];
    }
  }

  log(
    `Checking ${toPair.length} migration(s) for down-migration pairing and ${toLint.length} for locking DDL...\n`,
  );

  const missingDown = findMissingDownMigrations(toPair);
  const violations: Violation[] = [];
  const allowed: AllowedLock[] = [];
  for (const file of toLint) {
    const res = lintSql(fs.readFileSync(file, "utf-8"), rel(file));
    violations.push(...res.violations);
    allowed.push(...res.allowed);
  }

  for (const a of allowed) {
    log(`  ALLOW ${a.file}:${a.line} [${a.ruleIds.join(", ")}] allow-lock: ${a.reason}`);
  }

  if (missingDown.length === 0 && violations.length === 0) {
    log("✅  Migrations are paired with down-migrations and free of unapproved locking DDL.");
    return 0;
  }

  for (const file of missingDown) {
    error(`  File : ${rel(file)}`);
    error(`  Rule : [MISSING_DOWN_MIGRATION] no ${path.basename(downPathFor(file))} found`);
    error("  Fix  : Add the rollback file, or declare `-- no-down-migration: <reason>` in the migration.");
    error("");
  }

  for (const v of violations) {
    error(`  File : ${v.file}:${v.line}`);
    error(`  Rule : [${v.rule.id}] ${v.rule.description}`);
    error(`  SQL  : ${v.text}`);
    error(`  Fix  : ${v.rule.guidance}`);
    error("        If the lock is intentional, add `-- allow-lock: <reason>` above the statement.");
    error("");
  }

  error(`❌  ${missingDown.length + violations.length} migration issue(s) found.`);
  return 1;
}

if (require.main === module) {
  process.exit(run(process.argv.slice(2)));
}
