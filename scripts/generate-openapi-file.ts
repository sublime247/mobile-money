/**
 * OpenAPI generator and drift check.
 *
 *   npm run openapi:generate   Regenerate openapi.json and docs/openapi.json
 *                              from the Zod route schemas.
 *   npm run openapi:check      Fail (exit 1) when the committed spec differs
 *                              from the one generated in memory, printing the
 *                              exact paths that drifted (issue #2668), then
 *                              check Express routes against documented paths.
 *
 * Check flags: --spec <file> compares one file instead of both committed
 * specs; --spec-only skips the Express route scan.
 */
import * as fs from "fs";
import * as path from "path";
import yaml from "js-yaml";
import { generateOpenAPIDocument } from "../src/openapi/generator";

export interface RouteDefinition {
  path: string;
  method: string;
}

export interface DriftCheckResult {
  isValid: boolean;
  discoveredRoutes: RouteDefinition[];
  documentedRoutes: RouteDefinition[];
  missingInOpenApi: RouteDefinition[];
  undocumentedCount: number;
}

/**
 * Normalizes an Express route path to OpenAPI 3.1 path template format.
 * Converts `:param` into `{param}` and removes trailing slashes and regex syntax.
 */
export function normalizePathToOpenApi(routePath: string): string {
  let clean = routePath
    .replace(/\\/g, "")
    .replace(/\/\?(\$|(?=\/|$))/g, "")
    .replace(/[\^\$]/g, "")
    .replace(/\/\+/g, "/")
    .replace(/\/+/g, "/");

  // Replace Express params :paramName with OpenAPI {paramName}
  clean = clean.replace(/:([a-zA-Z0-9_]+)/g, "{$1}");

  // Strip trailing slash unless root
  if (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }

  return clean.startsWith("/") ? clean : "/" + clean;
}

/**
 * Recursively inspects Express app router layers to extract registered route paths and HTTP methods.
 */
export function scanExpressRoutes(app: any, prefix = ""): RouteDefinition[] {
  const routes: RouteDefinition[] = [];
  const stack = app?._router?.stack || app?.stack || [];

  for (const layer of stack) {
    if (layer.route) {
      const rawPath = (prefix + (layer.route.path === "/" ? "" : layer.route.path)) || "/";
      const normalizedPath = normalizePathToOpenApi(rawPath);
      const methods = Object.keys(layer.route.methods || {});

      for (const m of methods) {
        routes.push({
          method: m.toUpperCase(),
          path: normalizedPath,
        });
      }
    } else if (layer.name === "router" && layer.handle?.stack) {
      let routerPrefix = "";
      if (layer.regexp) {
        const source = layer.regexp.source || "";
        const cleaned = source
          .replace(/^\^/, "")
          .replace(/\\\/\?\(\?=\\\/\|\$\)/g, "")
          .replace(/\/\?\(\?=\/\|\$\)/g, "")
          .replace(/\(\?=\\\/\|\$\)/g, "")
          .replace(/\\\//g, "/")
          .replace(/\/\?$/, "")
          .replace(/[\^\$]/g, "")
          .replace(/\(\?:\(\[\^\\\/]\+\?\)\)/g, "{param}");

        routerPrefix = cleaned;
      }

      const combinedPrefix = (prefix + (routerPrefix.startsWith("/") ? "" : "/") + routerPrefix).replace(/\/+/g, "/");
      const subRoutes = scanExpressRoutes(layer.handle, combinedPrefix === "/" ? "" : combinedPrefix);
      routes.push(...subRoutes);
    }
  }

  // Deduplicate routes by method + path
  const seen = new Set<string>();
  const uniqueRoutes: RouteDefinition[] = [];
  for (const r of routes) {
    const key = `${r.method}:${r.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueRoutes.push(r);
    }
  }

  return uniqueRoutes;
}

/**
 * Compares discovered Express application routes against OpenAPI 3.1 path definitions.
 * Fails validation if an endpoint exists in code but is missing from OpenAPI spec.
 */
export function checkOpenApiDrift(
  app: any,
  specOrPath?: Record<string, any> | string,
  options: {
    allowedMissingPatterns?: RegExp[];
    targetPrefixes?: string[];
  } = {},
): DriftCheckResult {
  let spec: Record<string, any>;

  if (typeof specOrPath === "string") {
    const content = fs.readFileSync(specOrPath, "utf-8");
    spec = specOrPath.endsWith(".yaml") || specOrPath.endsWith(".yml")
      ? (yaml.load(content) as Record<string, any>)
      : JSON.parse(content);
  } else if (specOrPath && typeof specOrPath === "object") {
    spec = specOrPath;
  } else {
    // Generate fresh from registry or load existing
    const defaultJsonPath = path.resolve(__dirname, "../openapi.json");
    const defaultYamlPath = path.resolve(__dirname, "../docs/openapi.yaml");

    if (fs.existsSync(defaultJsonPath)) {
      spec = JSON.parse(fs.readFileSync(defaultJsonPath, "utf-8"));
    } else if (fs.existsSync(defaultYamlPath)) {
      spec = yaml.load(fs.readFileSync(defaultYamlPath, "utf-8")) as Record<string, any>;
    } else {
      spec = generateOpenAPIDocument() as Record<string, any>;
    }
  }

  const specPaths = spec.paths || {};
  const documentedRoutes: RouteDefinition[] = [];

  for (const [openApiPath, pathItem] of Object.entries(specPaths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of ["get", "post", "put", "delete", "patch", "options", "head"]) {
      if ((pathItem as any)[method]) {
        documentedRoutes.push({
          method: method.toUpperCase(),
          path: normalizePathToOpenApi(openApiPath),
        });
      }
    }
  }

  const discovered = scanExpressRoutes(app);

  const defaultIgnored = [
    /^\/api\/docs/, // Swagger UI internal routes
    /^\/admin\/queues/, // Bull-board queue dashboard
    /^\/graphql/, // GraphQL has its own schema
    /^\/\*/, // Wildcard fallback
    /^\/health/, // Health check probe
    /^\/favicon\.ico/,
  ];

  const ignoredPatterns = [
    ...defaultIgnored,
    ...(options.allowedMissingPatterns || []),
  ];

  const missingInOpenApi: RouteDefinition[] = [];

  for (const route of discovered) {
    if (options.targetPrefixes && options.targetPrefixes.length > 0) {
      const matchesTarget = options.targetPrefixes.some((prefix) =>
        route.path.startsWith(prefix),
      );
      if (!matchesTarget) continue;
    }

    if (ignoredPatterns.some((pattern) => pattern.test(route.path))) {
      continue;
    }

    const isDocumented = documentedRoutes.some(
      (doc) => doc.method === route.method && doc.path === route.path,
    );

    if (!isDocumented) {
      missingInOpenApi.push(route);
    }
  }

  return {
    isValid: missingInOpenApi.length === 0,
    discoveredRoutes: discovered,
    documentedRoutes,
    missingInOpenApi,
    undocumentedCount: missingInOpenApi.length,
  };
}

// ============================================================================
// Committed spec vs Zod schemas drift check (issue #2668)
// ============================================================================

export const ROOT_SPEC_PATH = path.resolve(__dirname, "../openapi.json");
export const DOCS_SPEC_PATH = path.resolve(__dirname, "../docs/openapi.json");

export interface SpecDifference {
  /** Location of the drift, e.g. `paths["/api/v1/fees"].get.responses["200"]`. */
  path: string;
  /**
   * Relative to the committed file: `added` exists only in the spec generated
   * from the Zod schemas, `removed` only in the committed file.
   */
  kind: "added" | "removed" | "changed";
  committed?: unknown;
  generated?: unknown;
}

export interface SpecDriftResult {
  specPath: string;
  inSync: boolean;
  differences: SpecDifference[];
}

/**
 * Text `npm run openapi:generate` writes. The drift check compares parsed
 * JSON rather than bytes, because lint-staged runs Prettier on committed
 * JSON files.
 */
export function serializeOpenApiDocument(doc: unknown): string {
  return JSON.stringify(doc, null, 2) + "\n";
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Formats path segments as a readable accessor: `a.b["/x/{id}"][0]`. */
export function formatSpecPath(segments: Array<string | number>): string {
  if (segments.length === 0) return "(root)";
  return segments
    .map((seg, i) => {
      if (typeof seg === "number") return `[${seg}]`;
      if (IDENTIFIER.test(seg)) return i === 0 ? seg : `.${seg}`;
      return `[${JSON.stringify(seg)}]`;
    })
    .join("");
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/**
 * Structural diff between the committed spec and a freshly generated one.
 * Object keys are compared without regard to order and reported in sorted
 * order, so the output is deterministic.
 */
export function diffOpenApiSpecs(
  committed: unknown,
  generated: unknown,
  segments: Array<string | number> = [],
  out: SpecDifference[] = [],
): SpecDifference[] {
  const committedKind = kindOf(committed);
  const generatedKind = kindOf(generated);

  if (committedKind !== generatedKind) {
    out.push({ path: formatSpecPath(segments), kind: "changed", committed, generated });
    return out;
  }

  if (committedKind === "array") {
    const a = committed as unknown[];
    const b = generated as unknown[];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const next = [...segments, i];
      if (i >= a.length) {
        out.push({ path: formatSpecPath(next), kind: "added", generated: b[i] });
      } else if (i >= b.length) {
        out.push({ path: formatSpecPath(next), kind: "removed", committed: a[i] });
      } else {
        diffOpenApiSpecs(a[i], b[i], next, out);
      }
    }
    return out;
  }

  if (committedKind === "object") {
    const a = committed as Record<string, unknown>;
    const b = generated as Record<string, unknown>;
    const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
    for (const key of keys) {
      const next = [...segments, key];
      const inA = Object.prototype.hasOwnProperty.call(a, key);
      const inB = Object.prototype.hasOwnProperty.call(b, key);
      if (!inA) {
        out.push({ path: formatSpecPath(next), kind: "added", generated: b[key] });
      } else if (!inB) {
        out.push({ path: formatSpecPath(next), kind: "removed", committed: a[key] });
      } else {
        diffOpenApiSpecs(a[key], b[key], next, out);
      }
    }
    return out;
  }

  if (committed !== generated) {
    out.push({ path: formatSpecPath(segments), kind: "changed", committed, generated });
  }
  return out;
}

/**
 * Compares a committed spec file with the document generated in memory from
 * the Zod route schemas.
 */
export function checkSpecDrift(
  specPath: string,
  generated: unknown = generateOpenAPIDocument(),
): SpecDriftResult {
  if (!fs.existsSync(specPath)) {
    return {
      specPath,
      inSync: false,
      differences: [{ path: "(root)", kind: "added", generated }],
    };
  }

  // Round-trip through JSON so `undefined` values in the generated document
  // compare the same way they are written to disk.
  const normalizedGenerated = JSON.parse(serializeOpenApiDocument(generated));
  const committed = JSON.parse(fs.readFileSync(specPath, "utf-8"));
  const differences = diffOpenApiSpecs(committed, normalizedGenerated);

  return { specPath, inSync: differences.length === 0, differences };
}

function preview(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return "undefined";
  return json.length > 80 ? `${json.slice(0, 77)}...` : json;
}

/** Human-readable report of spec drift, one line per difference. */
export function formatSpecDriftReport(
  result: SpecDriftResult,
  maxLines = 50,
): string {
  const rel = path.relative(process.cwd(), result.specPath) || result.specPath;
  if (result.inSync) return `✅ ${rel} matches the Zod route schemas.`;

  const lines = [`❌ ${rel} is out of date with the Zod route schemas.`];
  for (const d of result.differences.slice(0, maxLines)) {
    if (d.kind === "added") {
      lines.push(`  + ${d.path}: ${preview(d.generated)} (in schemas, missing from spec)`);
    } else if (d.kind === "removed") {
      lines.push(`  - ${d.path}: ${preview(d.committed)} (in spec, no longer in schemas)`);
    } else {
      lines.push(`  ~ ${d.path}: ${preview(d.committed)} → ${preview(d.generated)}`);
    }
  }
  if (result.differences.length > maxLines) {
    lines.push(`  ... and ${result.differences.length - maxLines} more difference(s)`);
  }
  lines.push("  Run `npm run openapi:generate` and commit the result.");
  return lines.join("\n");
}

function argValue(flag: string): string | undefined {
  const inline = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/**
 * Main execution function
 */
export async function main() {
  const isCheckMode = process.argv.includes("--check");

  if (isCheckMode) {
    // 1. Committed spec files vs the spec generated in memory from Zod.
    console.log("🔍 Comparing committed OpenAPI spec with Zod route schemas...");
    const generatedDoc = generateOpenAPIDocument();
    const customSpec = argValue("--spec");
    const specPaths = customSpec
      ? [path.resolve(process.cwd(), customSpec)]
      : [ROOT_SPEC_PATH, DOCS_SPEC_PATH];

    let specDrift = false;
    for (const specPath of specPaths) {
      const result = checkSpecDrift(specPath, generatedDoc);
      const report = formatSpecDriftReport(result);
      if (result.inSync) {
        console.log(report);
      } else {
        specDrift = true;
        console.error(report);
      }
    }
    if (specDrift) {
      process.exit(1);
    }

    if (process.argv.includes("--spec-only")) {
      process.exit(0);
    }

    // 2. Express routes vs documented paths.
    console.log("🔍 Scanning Express routes and checking OpenAPI drift...");

    // Bootstrap test env to safely load app
    process.env.NODE_ENV = process.env.NODE_ENV || "test";
    process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@localhost:5432/test";
    process.env.REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-at-least-32-chars-long";
    process.env.STELLAR_ISSUER_SECRET =
      process.env.STELLAR_ISSUER_SECRET || "SDUHELR2QJTQH24GZKNCT5NBWJ2FCGMPRGKED5Y4REUZK4XCM73JMM4V";
    process.env.KEY_VAULT_MASTER_SECRET =
      process.env.KEY_VAULT_MASTER_SECRET || "test-key-vault-master-secret-32-chars-long";

    const { default: app } = await import("../src/app");
    const doc = generateOpenAPIDocument();
    const result = checkOpenApiDrift(app, doc, {
      allowedMissingPatterns: [
        /^\/api\/admin/,
        /^\/api\/v1\/admin/,
        /^\/api\/compliance/,
        /^\/api\/v1\/compliance/,
        /^\/api\/disputes/,
        /^\/api\/v1\/disputes/,
        /^\/api\/developer/,
        /^\/api\/merchant/,
        /^\/api\/gdpr/,
        /^\/api\/auth/,
        /^\/oauth/,
        /^\/ready/,
        /^\/metrics/,
        /^\/mock/,
        /^\/\.well-known/,
        /^\/$/,
        /^\/api\/live-rates/,
        /^\/api\/rates/,
        /^\/api\/fees/,
        /^\/api\/users/,
        /^\/api\/fee-strategies/,
        /^\/api\/cross-chain/,
        /^\/api\/stellar/,
        /^\/api\/reconciliation/,
        /^\/api\/exchange-rate-buffers/,
        /^\/api\/settings/,
        /^\/api\/statements/,
        /^\/api\/monitoring/,
        /^\/api\/stats/,
        /^\/api\/v1\/stats/,
        /^\/api\/mtn/,
        /^\/api\/mpesa/,
        /^\/api\/orange/,
        /^\/api\/wave/,
        /^\/api\/vodacom/,
        /^\/api\/airtel/,
        /^\/api\/moov/,
        /^\/api\/tigo/,
        /^\/api\/africell/,
        /^\/sep/,
        /^\/api\/transactions/,
        /^\/api\/v1\/transactions\/export/,
        /^\/api\/v1\/transactions\/aml/,
        /^\/api\/v1\/transactions\/batch-status/,
        /^\/api\/v1\/transactions\/search/,
        /^\/api\/v1\/transactions\/.*\/dispute/,
        /^\/api\/v1\/transactions\/bulk/,
        /^\/api\/reports/,
        /^\/api\/v1\/reports/,
        /^\/api\/kyc/,
        /^\/pay/,
        /^\/api\/payment-links/,
        /^\/api\/webhooks/,
        /^\/api\/multisig/,
      ],
    });

    if (!result.isValid) {
      console.error("\n❌ OpenAPI specification drift detected!");
      console.error(`Found ${result.undocumentedCount} undocumented endpoint(s) in code:`);
      for (const m of result.missingInOpenApi) {
        console.error(`  - ${m.method} ${m.path}`);
      }
      process.exit(1);
    }

    console.log(`\n✅ OpenAPI spec is in sync! Verified ${result.documentedRoutes.length} documented endpoints with zero drift.`);
    process.exit(0);
  }

  // Generation mode
  console.log("Generating OpenAPI specifications...");
  const doc = generateOpenAPIDocument();

  const rootJsonDest = ROOT_SPEC_PATH;
  const docsJsonDest = DOCS_SPEC_PATH;

  fs.writeFileSync(rootJsonDest, serializeOpenApiDocument(doc));
  fs.writeFileSync(docsJsonDest, serializeOpenApiDocument(doc));

  console.log("✅ Generated openapi.json at", rootJsonDest);
  console.log("✅ Generated docs/openapi.json at", docsJsonDest);
}

// Run when executed directly
if (require.main === module || (typeof process !== "undefined" && process.argv[1]?.endsWith("generate-openapi-file.ts"))) {
  main().catch((err) => {
    console.error("OpenAPI script error:", err);
    process.exit(1);
  });
}
