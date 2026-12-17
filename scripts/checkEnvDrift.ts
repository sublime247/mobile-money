/**
 * Fails when a variable in src/config/env.ts is not documented in .env.example,
 * or when an example file holds something that looks like a real secret.
 *
 * Usage: npx tsx scripts/checkEnvDrift.ts
 */
import fs from "fs";
import path from "path";

const SCHEMA_KEY = /^ {2}([A-Z][A-Z0-9_]*):\s*(?:str|bool|num|port|url|host|email|json)\(/gm;
// Commented-out assignments count: they document an optional setting.
const ASSIGNMENT = /^[ \t]*#?[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=(.*)$/gm;

const REAL_SECRETS: RegExp[] = [
  /\bS[A-Z2-7]{55}\b/, // Stellar secret seed
  /\bsk_live_[A-Za-z0-9]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export function schemaKeys(source: string): string[] {
  return Array.from(source.matchAll(SCHEMA_KEY), (match) => match[1]);
}

export function declaredEntries(content: string): Array<[string, string]> {
  return Array.from(content.matchAll(ASSIGNMENT), (match) => [
    match[1],
    match[2].trim(),
  ]);
}

export function findDrift(
  schema: string,
  example: string,
  configExample: string,
): { missing: string[]; secrets: string[] } {
  const documented = new Set(declaredEntries(example).map(([key]) => key));
  const secrets = [
    ...declaredEntries(example),
    ...declaredEntries(configExample),
  ]
    .filter(([, value]) => REAL_SECRETS.some((pattern) => pattern.test(value)))
    .map(([key]) => key);

  return {
    missing: schemaKeys(schema).filter((key) => !documented.has(key)),
    secrets,
  };
}

export function checkRepository(root: string) {
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf-8");
  return findDrift(
    read("src/config/env.ts"),
    read(".env.example"),
    read(".env.config.example"),
  );
}

if (require.main === module) {
  const { missing, secrets } = checkRepository(process.cwd());

  if (missing.length > 0) {
    console.error(`Missing from .env.example: ${missing.join(", ")}`);
  }
  if (secrets.length > 0) {
    // Names only: the value must not reach the CI log.
    console.error(`Looks like a real secret: ${secrets.join(", ")}`);
  }
  if (missing.length > 0 || secrets.length > 0) process.exit(1);

  console.log("Environment examples match src/config/env.ts");
}
