/**
 * OpenAPI docs + contract drift tests.
 *
 * Run: npx tsx --test tests/openapi-docs.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("OpenAPI 3.1 YAML specification exists and conforms to schema requirements", () => {
  const openApiPath = path.resolve(__dirname, "../docs/openapi.yaml");
  assert.ok(fs.existsSync(openApiPath), "docs/openapi.yaml must exist");

  const yamlContent = fs.readFileSync(openApiPath, "utf-8");
  assert.ok(
    yamlContent.includes("openapi: 3.1.0"),
    "Spec must be OpenAPI 3.1.0",
  );
  assert.ok(
    yamlContent.includes("title: Mobile Money Stellar Bridge API"),
    "Title must be set",
  );
  assert.ok(
    yamlContent.includes("/api/auth/sep10/challenge"),
    "Must document SEP-10 challenge",
  );
  assert.ok(
    yamlContent.includes("/api/auth/sep10/token"),
    "Must document SEP-10 token exchange",
  );
  assert.ok(
    yamlContent.includes("/sep12/customer"),
    "Must document SEP-12 KYC",
  );
  assert.ok(
    yamlContent.includes("/sep24/transactions/deposit/interactive"),
    "Must document SEP-24 deposits",
  );
  assert.ok(
    yamlContent.includes("/sep38/quote"),
    "Must document SEP-38 quotes",
  );
  assert.ok(
    yamlContent.includes("BearerAuth:"),
    "Must document BearerAuth security scheme",
  );

  // Validate sandbox server URL using exact URL object parsing to satisfy CodeQL URL sanitization
  const allUrls = yamlContent
    .split("\n")
    .filter((line) => line.trim().startsWith("- url:"))
    .map((line) => line.replace(/^.*- url:\s*/, "").trim());

  const hasSandbox = allUrls.some((rawUrl) => {
    try {
      const u = new URL(rawUrl);
      return u.hostname === "sandbox.bridge.stellarwave.io";
    } catch {
      return false;
    }
  });
  assert.equal(hasSandbox, true, "Must document Try it Out sandbox server");
});

test("Swagger UI docs route and sandbox mode are configured in Express app", () => {
  const docsRoutePath = path.resolve(__dirname, "../src/routes/docs.ts");
  const appPath = path.resolve(__dirname, "../src/app.ts");
  const indexPath = path.resolve(__dirname, "../src/index.ts");

  assert.ok(fs.existsSync(docsRoutePath), "src/routes/docs.ts must exist");
  assert.ok(fs.existsSync(appPath), "src/app.ts must exist");

  const docsContent = fs.readFileSync(docsRoutePath, "utf-8");
  assert.ok(docsContent.includes("swaggerUi"), "Must use swaggerUi");
  assert.ok(
    docsContent.includes("docsRateLimiter"),
    "Must use rate limiting on docs routes",
  );
  assert.ok(docsContent.includes("/openapi.yaml"), "Must expose /openapi.yaml");
  assert.ok(docsContent.includes("/openapi.json"), "Must expose /openapi.json");
  assert.ok(
    docsContent.includes("/sandbox/"),
    "Must support sandbox mode mock responses",
  );
  assert.ok(
    docsContent.includes("tryItOutEnabled: true"),
    "Must enable tryItOut mode",
  );

  const indexContent = fs.readFileSync(indexPath, "utf-8");
  assert.ok(
    indexContent.includes('app.use("/api/docs", docsRouter)'),
    "index.ts must mount /api/docs",
  );

  const appContent = fs.readFileSync(appPath, "utf-8");
  assert.ok(
    appContent.includes('app.use("/api/docs", docsRouter)'),
    "app.ts must serve /api/docs",
  );
});

// ---------------------------------------------------------------------------
// Contract drift check: committed openapi.json vs Zod schemas (issue #2668)
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(__dirname, "..");
const generatorScript = path.join(repoRoot, "scripts/generate-openapi-file.ts");
// Run with the tsx loader so the TypeScript generator can be imported:
//   npx tsx --test tests/openapi-docs.test.mjs
const drift = await import("../scripts/generate-openapi-file.ts");
const { generateOpenAPIDocument } = await import("../src/openapi/generator.ts");

/** Fresh generated spec, round-tripped like the file on disk. */
const generateSpec = () =>
  JSON.parse(JSON.stringify(generateOpenAPIDocument()));

/** First component schema that has object properties to edit. */
function editableSchemaName(spec) {
  const name = Object.keys(spec.components.schemas)
    .sort()
    .find((n) => spec.components.schemas[n].properties);
  assert.ok(name, "spec must define at least one object schema");
  return name;
}

function writeTempSpec(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openapi-drift-"));
  const file = path.join(dir, "openapi.json");
  fs.writeFileSync(file, JSON.stringify(spec, null, 2) + "\n");
  return file;
}

test("OpenAPI spec is generated deterministically in memory", () => {
  assert.equal(
    drift.serializeOpenApiDocument(generateOpenAPIDocument()),
    drift.serializeOpenApiDocument(generateOpenAPIDocument()),
  );
});

test("committed openapi.json and docs/openapi.json match the Zod schemas", () => {
  const generated = generateOpenAPIDocument();
  for (const specPath of [drift.ROOT_SPEC_PATH, drift.DOCS_SPEC_PATH]) {
    const result = drift.checkSpecDrift(specPath, generated);
    assert.equal(result.inSync, true, drift.formatSpecDriftReport(result));
  }
});

test("drift check catches an unrecorded schema edit and reports exact paths", () => {
  const committed = generateSpec();
  const schemaName = editableSchemaName(committed);
  const specFile = writeTempSpec(committed);

  // Simulate a developer editing a Zod schema without regenerating the spec:
  // add a field, change a field's type, and drop a documented path.
  const edited = generateSpec();
  const schema = edited.components.schemas[schemaName];
  schema.properties.unrecordedField = { type: "string" };
  const [firstProp] = Object.keys(
    committed.components.schemas[schemaName].properties,
  ).sort();
  schema.properties[firstProp] = { type: "boolean" };
  const [droppedPath] = Object.keys(edited.paths).sort();
  delete edited.paths[droppedPath];

  const result = drift.checkSpecDrift(specFile, edited);

  assert.equal(result.inSync, false);
  const byPath = new Map(result.differences.map((d) => [d.path, d.kind]));
  assert.equal(
    byPath.get(`components.schemas.${schemaName}.properties.unrecordedField`),
    "added",
  );
  assert.ok(
    [...byPath.keys()].some((p) =>
      p.startsWith(`components.schemas.${schemaName}.properties.${firstProp}`),
    ),
    `expected a difference under ${schemaName}.properties.${firstProp}`,
  );
  assert.equal(byPath.get(`paths[${JSON.stringify(droppedPath)}]`), "removed");

  const report = drift.formatSpecDriftReport(result);
  assert.match(report, /out of date with the Zod route schemas/);
  assert.ok(
    report.includes(
      `components.schemas.${schemaName}.properties.unrecordedField`,
    ),
  );
});

test("drift check ignores key order and JSON formatting", () => {
  const spec = generateSpec();
  const reordered = Object.fromEntries(Object.entries(spec).reverse());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openapi-drift-"));
  const file = path.join(dir, "openapi.json");
  fs.writeFileSync(file, JSON.stringify(reordered));

  assert.equal(drift.checkSpecDrift(file, spec).inSync, true);
});

test("formatSpecPath quotes OpenAPI path keys", () => {
  assert.equal(
    drift.formatSpecPath([
      "paths",
      "/api/v1/fees/{id}",
      "get",
      "responses",
      "200",
    ]),
    'paths["/api/v1/fees/{id}"].get.responses["200"]',
  );
  assert.equal(drift.formatSpecPath(["tags", 0, "name"]), "tags[0].name");
});

test("npm run openapi:check script is exposed and fails on drift", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf-8"),
  );
  assert.equal(
    pkg.scripts["openapi:check"],
    "tsx scripts/generate-openapi-file.ts --check",
  );

  const committed = generateSpec();
  const schemaName = editableSchemaName(committed);
  delete committed.components.schemas[schemaName];
  const staleFile = writeTempSpec(committed);

  const run = spawnSync(
    process.execPath,
    [
      path.join(repoRoot, "node_modules/tsx/dist/cli.mjs"),
      generatorScript,
      "--check",
      "--spec-only",
      "--spec",
      staleFile,
    ],
    { cwd: repoRoot, encoding: "utf-8", timeout: 120_000 },
  );

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(
    run.stderr.includes(`+ components.schemas.${schemaName}:`),
    run.stderr,
  );
  assert.ok(run.stderr.includes("npm run openapi:generate"));
});
