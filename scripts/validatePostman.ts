/**
 * Validates the Postman collections under postman/ (#2696):
 *   - every JSON file parses cleanly,
 *   - every {{variable}} a request references is defined somewhere a
 *     Postman run would resolve it from: the collection's own `variable`
 *     array, or the shared `mobile_money.postman_environment.json`.
 *
 * Run directly (`npx ts-node scripts/validatePostman.ts`) or imported by
 * tests/scripts/postmanValidation.test.ts.
 */
import fs from "fs";
import path from "path";

export interface PostmanValidationIssue {
  file: string;
  message: string;
}

export interface PostmanValidationResult {
  ok: boolean;
  issues: PostmanValidationIssue[];
  checkedFiles: string[];
}

const VARIABLE_PATTERN = /{{\s*([a-zA-Z0-9_.-]+)\s*}}/g;

/** Postman's own built-in dynamic variables (e.g. $guid) are never "missing". */
function isDynamicVariable(name: string): boolean {
  return name.startsWith("$");
}

function collectTemplateVariables(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(VARIABLE_PATTERN)) {
      const name = match[1];
      if (!isDynamicVariable(name)) into.add(name);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTemplateVariables(item, into);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectTemplateVariables(v, into);
    }
  }
}

function readJson(filePath: string): { data: unknown; error?: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    return { data: undefined, error: `Could not read file: ${String(err)}` };
  }
  try {
    return { data: JSON.parse(raw) };
  } catch (err) {
    return {
      data: undefined,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface ValidatePostmanOptions {
  postmanDir?: string;
  environmentFile?: string;
}

/**
 * Validate every `*.postman_collection.json` / bridge-style collection file
 * in `postmanDir` plus the shared environment file. Never throws; every
 * problem is collected into `issues`.
 */
export function validatePostmanCollections(
  options: ValidatePostmanOptions = {},
): PostmanValidationResult {
  const postmanDir =
    options.postmanDir ?? path.resolve(__dirname, "..", "postman");
  const environmentFile =
    options.environmentFile ??
    path.join(postmanDir, "mobile_money.postman_environment.json");

  const issues: PostmanValidationIssue[] = [];
  const checkedFiles: string[] = [];

  const { data: envData, error: envError } = readJson(environmentFile);
  if (envError) {
    issues.push({ file: environmentFile, message: envError });
  }
  checkedFiles.push(environmentFile);

  const envDefined = new Set<string>();
  if (envData && typeof envData === "object") {
    const values = (envData as { values?: { key: string; enabled?: boolean }[] })
      .values;
    if (Array.isArray(values)) {
      for (const v of values) {
        if (v.enabled !== false) envDefined.add(v.key);
      }
    }
  }

  const entries = fs.existsSync(postmanDir)
    ? fs.readdirSync(postmanDir, { withFileTypes: true })
    : [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    if (path.join(postmanDir, entry.name) === environmentFile) continue;

    const filePath = path.join(postmanDir, entry.name);
    checkedFiles.push(filePath);

    const { data, error } = readJson(filePath);
    if (error) {
      issues.push({ file: filePath, message: error });
      continue;
    }
    if (!data || typeof data !== "object" || !("info" in data)) {
      // Not a Postman collection (e.g. a bruno config file); skip silently.
      continue;
    }

    const collectionDefined = new Set<string>();
    const variables = (data as { variable?: { key: string }[] }).variable;
    if (Array.isArray(variables)) {
      for (const v of variables) collectionDefined.add(v.key);
    }

    const used = new Set<string>();
    collectTemplateVariables(data, used);

    const missing = [...used].filter(
      (name) => !collectionDefined.has(name) && !envDefined.has(name),
    );

    for (const name of missing.sort()) {
      issues.push({
        file: filePath,
        message: `References undefined variable "{{${name}}}" (not in this collection's own variable array or in ${path.basename(environmentFile)}).`,
      });
    }
  }

  return { ok: issues.length === 0, issues, checkedFiles };
}

function printResult(result: PostmanValidationResult): void {
  for (const file of result.checkedFiles) {
    console.log(`checked: ${path.relative(process.cwd(), file)}`);
  }
  if (result.ok) {
    console.log("\nAll Postman collections parse cleanly with no broken variables.");
    return;
  }
  console.log("\nProblems found:");
  for (const issue of result.issues) {
    console.log(`  [${path.relative(process.cwd(), issue.file)}] ${issue.message}`);
  }
}

if (require.main === module) {
  const result = validatePostmanCollections();
  printResult(result);
  process.exit(result.ok ? 0 : 1);
}
