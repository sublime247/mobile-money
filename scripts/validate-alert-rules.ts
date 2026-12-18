/**
 * CLI entry point for `npm run validate:alerts`.
 * Exits non-zero when any Prometheus rule file under monitoring/ is invalid.
 */

import { join } from "node:path";
import { validateRuleFiles } from "../src/utils/alertRules.js";

const monitoringDir = join(process.cwd(), "monitoring");
const results = validateRuleFiles(monitoringDir);
const failures = results.filter(({ ok }) => !ok);

if (results.length === 0) {
  console.error(`No Prometheus rule files found under ${monitoringDir}`);
  process.exit(1);
}

for (const { file, errors } of failures) {
  console.error(`${file}:`);
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} rule file(s) failed validation`);
  process.exit(1);
}

console.log(`Validated ${results.length} Prometheus rule file(s) in ${monitoringDir}`);
