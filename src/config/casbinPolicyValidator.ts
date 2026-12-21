import fs from "fs";
import path from "path";

export type PolicyRuleType = "p" | "g";

export interface ParsedPolicyRule {
  line: number;
  type: PolicyRuleType;
  fields: string[];
}

export interface PolicyValidationError {
  line: number;
  code:
    | "INVALID_RULE_TYPE"
    | "INVALID_ARITY"
    | "EMPTY_FIELD"
    | "INVALID_EFFECT"
    | "INVALID_ACTION_REGEX"
    | "CONFLICTING_RULE"
    | "ORPHAN_ROLE"
    | "ROLE_CYCLE"
    | "FILE_NOT_FOUND";
  message: string;
}

export interface PolicyValidationStats {
  policyRules: number;
  groupingRules: number;
  roles: string[];
  resources: string[];
}

export interface PolicyValidationResult {
  valid: boolean;
  errors: PolicyValidationError[];
  warnings: string[];
  rules: ParsedPolicyRule[];
  stats: PolicyValidationStats;
}

export interface ValidatePolicyOptions {
  /**
   * Optional allowlist of known role names (e.g. from the DB `roles` table).
   * When provided and `strictOrphanRoles` is true, any role referenced in a
   * `p` or `g` rule that is not present in `knownRoles` fails validation.
   */
  knownRoles?: Iterable<string>;
  strictOrphanRoles?: boolean;
}

export interface RouteRbacReference {
  file?: string;
  line: number;
  resource: string;
  action: string;
  source: string;
}

export interface RouteReferenceValidationResult {
  valid: boolean;
  checkedFiles: number;
  checkedReferences: number;
  undefinedReferences: RouteRbacReference[];
}

/**
 * Error thrown when a Casbin policy file fails syntax, role-reference, or
 * conflict validation before being applied to the live enforcer.
 */
export class CasbinPolicyValidationError extends Error {
  readonly code = "CASBIN_POLICY_INVALID";
  readonly validation: PolicyValidationResult;

  constructor(message: string, validation: PolicyValidationResult) {
    super(message);
    this.name = "CasbinPolicyValidationError";
    this.validation = validation;
  }
}

export const DEFAULT_KNOWN_ROLES: readonly string[] = [
  "admin",
  "super-admin",
  "user",
  "viewer",
  "auditor",
  "compliance_officer",
  "compliance_manager",
];

function splitCsvLine(line: string): string[] {
  return line.split(",").map((part) => part.trim());
}

function hasCycle(
  node: string,
  graph: Map<string, Set<string>>,
  visiting: Set<string>,
  visited: Set<string>,
): boolean {
  if (visiting.has(node)) return true;
  if (visited.has(node)) return false;

  visiting.add(node);
  const parents = graph.get(node);
  if (parents) {
    for (const parent of parents) {
      if (hasCycle(parent, graph, visiting, visited)) {
        return true;
      }
    }
  }
  visiting.delete(node);
  visited.add(node);
  return false;
}

/**
 * Validates raw `casbin_policy.csv` content for:
 *  - Rule type and CSV arity (`p, sub, obj, act[, eft]` or `g, child, parent`)
 *  - Empty fields and valid policy effect (`allow` | `deny`)
 *  - Valid regular expressions in action patterns (matching `casbin_model.conf`)
 *  - Conflicting `allow` / `deny` rules for the same `(sub, obj, act)`
 *  - Duplicate identical rules (reported as warnings)
 *  - Orphan role references in `g` rules and optional `knownRoles` checks
 *  - Cycles in role inheritance (`g` rules)
 */
export function validateCasbinPolicyContent(
  content: string,
  options: ValidatePolicyOptions = {},
): PolicyValidationResult {
  const errors: PolicyValidationError[] = [];
  const warnings: string[] = [];
  const rules: ParsedPolicyRule[] = [];

  const knownRolesSet = options.knownRoles
    ? new Set(Array.from(options.knownRoles, (r) => r.trim()).filter(Boolean))
    : null;
  const strictOrphanRoles = Boolean(options.strictOrphanRoles && knownRolesSet);

  const policyRoles = new Set<string>();
  const resources = new Set<string>();
  const effectByKey = new Map<string, { effect: string; line: number }>();
  const roleGraph = new Map<string, Set<string>>();
  const groupingRules: Array<{ line: number; child: string; parent: string }> =
    [];

  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNumber = idx + 1;
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const parts = splitCsvLine(trimmed);
    const ruleType = parts[0];
    const fields = parts.slice(1);

    if (ruleType !== "p" && ruleType !== "g") {
      errors.push({
        line: lineNumber,
        code: "INVALID_RULE_TYPE",
        message: `Line ${lineNumber}: unknown rule type "${ruleType}" (expected "p" or "g")`,
      });
      continue;
    }

    if (ruleType === "p") {
      if (fields.length < 3 || fields.length > 4) {
        errors.push({
          line: lineNumber,
          code: "INVALID_ARITY",
          message: `Line ${lineNumber}: policy rule "p" expects 3 or 4 fields (sub, obj, act[, eft]), got ${fields.length}`,
        });
        continue;
      }

      if (fields.some((f) => f.length === 0)) {
        errors.push({
          line: lineNumber,
          code: "EMPTY_FIELD",
          message: `Line ${lineNumber}: policy rule "p" contains an empty field`,
        });
        continue;
      }

      const [sub, obj, act, rawEffect] = fields;
      const effect = rawEffect ? rawEffect.toLowerCase() : "allow";
      if (effect !== "allow" && effect !== "deny") {
        errors.push({
          line: lineNumber,
          code: "INVALID_EFFECT",
          message: `Line ${lineNumber}: invalid policy effect "${rawEffect}" (expected "allow" or "deny")`,
        });
        continue;
      }

      if (act !== "*") {
        try {
          new RegExp(act);
        } catch (err) {
          errors.push({
            line: lineNumber,
            code: "INVALID_ACTION_REGEX",
            message: `Line ${lineNumber}: invalid action regex "${act}": ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
      }

      if (strictOrphanRoles && knownRolesSet && !knownRolesSet.has(sub)) {
        errors.push({
          line: lineNumber,
          code: "ORPHAN_ROLE",
          message: `Line ${lineNumber}: role "${sub}" is not defined in known roles`,
        });
      }

      const key = `${sub}\0${obj}\0${act}`;
      const existing = effectByKey.get(key);
      if (existing) {
        if (existing.effect !== effect) {
          errors.push({
            line: lineNumber,
            code: "CONFLICTING_RULE",
            message: `Line ${lineNumber}: conflicting "${effect}" rule for (${sub}, ${obj}, ${act}) conflicts with "${existing.effect}" on line ${existing.line}`,
          });
        } else {
          warnings.push(
            `Line ${lineNumber}: duplicate "${effect}" rule for (${sub}, ${obj}, ${act}) already defined on line ${existing.line}`,
          );
        }
      } else {
        effectByKey.set(key, { effect, line: lineNumber });
      }

      policyRoles.add(sub);
      resources.add(obj);
      rules.push({
        line: lineNumber,
        type: "p",
        fields: rawEffect ? [sub, obj, act, effect] : [sub, obj, act],
      });
      continue;
    }

    // ruleType === "g"
    if (fields.length !== 2) {
      errors.push({
        line: lineNumber,
        code: "INVALID_ARITY",
        message: `Line ${lineNumber}: grouping rule "g" expects 2 fields (child, parent), got ${fields.length}`,
      });
      continue;
    }

    if (fields.some((f) => f.length === 0)) {
      errors.push({
        line: lineNumber,
        code: "EMPTY_FIELD",
        message: `Line ${lineNumber}: grouping rule "g" contains an empty field`,
      });
      continue;
    }

    const [child, parent] = fields;
    if (child === parent) {
      errors.push({
        line: lineNumber,
        code: "ROLE_CYCLE",
        message: `Line ${lineNumber}: role "${child}" cannot inherit from itself`,
      });
      continue;
    }

    groupingRules.push({ line: lineNumber, child, parent });
    if (!roleGraph.has(child)) {
      roleGraph.set(child, new Set());
    }
    roleGraph.get(child)!.add(parent);
    rules.push({ line: lineNumber, type: "g", fields: [child, parent] });
  }

  // Verify grouping rule parent roles are referenced by at least one policy rule
  // (or exist in knownRoles), catching orphan role assignments.
  for (const gRule of groupingRules) {
    const parentInPolicies = policyRoles.has(gRule.parent);
    const parentKnown = knownRolesSet ? knownRolesSet.has(gRule.parent) : false;
    if (!parentInPolicies && !parentKnown) {
      errors.push({
        line: gRule.line,
        code: "ORPHAN_ROLE",
        message: `Line ${gRule.line}: grouping rule references orphan parent role "${gRule.parent}" with no policy rules`,
      });
    }
  }

  // Detect cycles in role inheritance graph.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  for (const node of roleGraph.keys()) {
    if (hasCycle(node, roleGraph, visiting, visited)) {
      errors.push({
        line: groupingRules.find((r) => r.child === node)?.line ?? 1,
        code: "ROLE_CYCLE",
        message: `Role inheritance cycle detected involving role "${node}"`,
      });
      break;
    }
  }

  const allRoles = new Set<string>(policyRoles);
  for (const gRule of groupingRules) {
    allRoles.add(gRule.child);
    allRoles.add(gRule.parent);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    rules,
    stats: {
      policyRules: rules.filter((r) => r.type === "p").length,
      groupingRules: groupingRules.length,
      roles: Array.from(allRoles).sort(),
      resources: Array.from(resources).sort(),
    },
  };
}

/**
 * Reads and validates a `casbin_policy.csv` file from disk.
 */
export function validateCasbinPolicyFile(
  policyPath: string,
  options: ValidatePolicyOptions = {},
): PolicyValidationResult {
  if (!fs.existsSync(policyPath)) {
    return {
      valid: false,
      errors: [
        {
          line: 0,
          code: "FILE_NOT_FOUND",
          message: `Casbin policy file not found: ${policyPath}`,
        },
      ],
      warnings: [],
      rules: [],
      stats: { policyRules: 0, groupingRules: 0, roles: [], resources: [] },
    };
  }

  const content = fs.readFileSync(policyPath, "utf-8");
  return validateCasbinPolicyContent(content, options);
}

/**
 * Validates a policy file and throws {@link CasbinPolicyValidationError} if invalid.
 */
export function assertValidCasbinPolicyFile(
  policyPath: string,
  options: ValidatePolicyOptions = {},
): PolicyValidationResult {
  const result = validateCasbinPolicyFile(policyPath, options);
  if (!result.valid) {
    const details = result.errors.map((e) => e.message).join("; ");
    throw new CasbinPolicyValidationError(
      `Invalid Casbin policy file "${policyPath}": ${details}`,
      result,
    );
  }
  return result;
}

function getLineNumber(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Extracts static RBAC resource/action references from a route source file.
 * Matches:
 *  - `authorizeObj("resource", "action")`
 *  - `requirePermission("resource:action")`
 *  - `requireAnyPermission(["resource:action", ...])`
 */
export function extractRouteRbacReferences(
  source: string,
): RouteRbacReference[] {
  const refs: RouteRbacReference[] = [];

  const authorizeObjRe =
    /\bauthorizeObj\(\s*["'`]([^"'`]+)["'`]\s*,\s*["'`]([^"'`]+)["'`]/g;
  for (const match of source.matchAll(authorizeObjRe)) {
    refs.push({
      line: getLineNumber(source, match.index ?? 0),
      resource: match[1].trim(),
      action: match[2].trim(),
      source: match[0],
    });
  }

  const requirePermissionRe = /\brequirePermission\(\s*["'`]([^"'`]+)["'`]/g;
  for (const match of source.matchAll(requirePermissionRe)) {
    const perm = match[1].trim();
    const colonIdx = perm.indexOf(":");
    const resource = colonIdx === -1 ? "*" : perm.slice(0, colonIdx);
    const action = colonIdx === -1 ? perm : perm.slice(colonIdx + 1);
    refs.push({
      line: getLineNumber(source, match.index ?? 0),
      resource,
      action,
      source: match[0],
    });
  }

  const requireAnyPermissionRe = /\brequireAnyPermission\(\s*\[([^\]]*)\]/g;
  for (const match of source.matchAll(requireAnyPermissionRe)) {
    const line = getLineNumber(source, match.index ?? 0);
    const itemRe = /["'`]([^"'`]+)["'`]/g;
    for (const itemMatch of match[1].matchAll(itemRe)) {
      const perm = itemMatch[1].trim();
      const colonIdx = perm.indexOf(":");
      const resource = colonIdx === -1 ? "*" : perm.slice(0, colonIdx);
      const action = colonIdx === -1 ? perm : perm.slice(colonIdx + 1);
      refs.push({
        line,
        resource,
        action,
        source: `requireAnyPermission("${perm}")`,
      });
    }
  }

  return refs;
}

function listRouteSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "tests") continue;
      results.push(...listRouteSourceFiles(fullPath));
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    if (
      entry.name.endsWith(".test.ts") ||
      entry.name.endsWith(".spec.ts") ||
      entry.name.endsWith("_example.ts")
    ) {
      continue;
    }
    results.push(fullPath);
  }

  return results.sort();
}

function policyMatchesReference(
  rules: ParsedPolicyRule[],
  resource: string,
  action: string,
): boolean {
  for (const rule of rules) {
    if (rule.type !== "p") continue;
    const [, obj, act, rawEffect] = rule.fields;
    const effect = rawEffect ?? "allow";
    if (effect !== "allow") continue;
    const objMatches = obj === "*" || obj === resource;
    if (!objMatches) continue;
    if (act === "*" || act === action) return true;
    try {
      if (new RegExp(`^(?:${act})$`).test(action)) return true;
    } catch {
      // Invalid regex is caught separately by validateCasbinPolicyContent.
    }
  }
  return false;
}

/**
 * Verifies every RBAC resource/action referenced in route files is defined by
 * at least one `allow` policy rule in `casbin_policy.csv`.
 */
export function validateRouteRbacReferences(
  routesDir: string,
  policyPath: string,
): RouteReferenceValidationResult {
  const validation = validateCasbinPolicyFile(policyPath);
  const files = listRouteSourceFiles(routesDir);
  const undefinedReferences: RouteRbacReference[] = [];
  let checkedReferences = 0;

  for (const file of files) {
    const source = fs.readFileSync(file, "utf-8");
    const refs = extractRouteRbacReferences(source);
    checkedReferences += refs.length;
    for (const ref of refs) {
      if (!policyMatchesReference(validation.rules, ref.resource, ref.action)) {
        undefinedReferences.push({
          ...ref,
          file: path.relative(process.cwd(), file),
        });
      }
    }
  }

  return {
    valid: undefinedReferences.length === 0,
    checkedFiles: files.length,
    checkedReferences,
    undefinedReferences,
  };
}

if (require.main === module) {
  const policyPath = path.resolve(__dirname, "casbin_policy.csv");
  const routesDir = path.resolve(__dirname, "../routes");

  const policyResult = validateCasbinPolicyFile(policyPath, {
    knownRoles: DEFAULT_KNOWN_ROLES,
    strictOrphanRoles: true,
  });

  if (policyResult.warnings.length > 0) {
    for (const warning of policyResult.warnings) {
      console.warn(`[casbin-lint] WARNING: ${warning}`);
    }
  }

  if (!policyResult.valid) {
    console.error("[casbin-lint] Policy validation failed:");
    for (const err of policyResult.errors) {
      console.error(`  - [${err.code}] ${err.message}`);
    }
    process.exit(1);
  }

  const routeResult = validateRouteRbacReferences(routesDir, policyPath);
  if (!routeResult.valid) {
    console.error("[casbin-lint] Undefined RBAC route references detected:");
    for (const ref of routeResult.undefinedReferences) {
      console.error(
        `  - ${ref.file}:${ref.line} references "${ref.resource}:${ref.action}" (${ref.source})`,
      );
    }
    process.exit(1);
  }

  console.log(
    `[casbin-lint] OK: ${policyResult.stats.policyRules} policy rules, ${policyResult.stats.roles.length} roles, ${routeResult.checkedReferences} route references verified across ${routeResult.checkedFiles} files.`,
  );
}
