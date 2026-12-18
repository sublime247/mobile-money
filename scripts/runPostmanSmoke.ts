/**
 * Postman smoke-test runner (#2696): runs the collections under postman/
 * via Newman against a running server, and validates every collection
 * before doing so.
 *
 * This runs against an already-running server (the real dev server by
 * default, at MOCK_SERVER_URL / --base-url, falling back to
 * postman/mobile_money.postman_environment.json's base_url). It does not
 * start the backend itself: the backend's own health/quotes/auth routes
 * live in src/ and need a real DB + Redis connection to boot, which is out
 * of scope for this DX script. Start the dev server (or point --base-url
 * at any environment that exposes those routes) before running this.
 *
 *   npx ts-node scripts/runPostmanSmoke.ts --base-url http://localhost:3000
 */
import path from "path";
import newman from "newman";
import { validatePostmanCollections } from "./validatePostman";

const POSTMAN_DIR = path.resolve(__dirname, "..", "postman");
const ENV_FILE = path.join(
  POSTMAN_DIR,
  "mobile_money.postman_environment.json",
);

const COLLECTIONS = [
  "mobile_money_core.postman_collection.json",
  "mobile-money-bridge.json",
  "AML_Audit_Dashboard.postman_collection.json",
];

function parseArgs(argv: string[]): { baseUrl: string } {
  const flagIndex = argv.indexOf("--base-url");
  const fromFlag = flagIndex !== -1 ? argv[flagIndex + 1] : undefined;
  const baseUrl =
    fromFlag ?? process.env.MOCK_SERVER_URL ?? "http://localhost:3000";
  return { baseUrl };
}

function runCollection(
  collectionFile: string,
  baseUrl: string,
): Promise<{ failures: number }> {
  return new Promise((resolve, reject) => {
    newman.run(
      {
        collection: path.join(POSTMAN_DIR, collectionFile),
        environment: ENV_FILE,
        envVar: [{ key: "base_url", value: baseUrl }],
        reporters: ["cli"],
      },
      (err, summary) => {
        if (err) return reject(err);
        resolve({ failures: summary.run.failures.length });
      },
    );
  });
}

async function main(): Promise<void> {
  const { baseUrl } = parseArgs(process.argv.slice(2));

  console.log("Validating Postman collections before running them...");
  const validation = validatePostmanCollections({
    postmanDir: POSTMAN_DIR,
    environmentFile: ENV_FILE,
  });
  if (!validation.ok) {
    console.error("Postman collection validation failed; aborting smoke run.");
    for (const issue of validation.issues) {
      console.error(`  [${issue.file}] ${issue.message}`);
    }
    process.exit(1);
  }
  console.log("Validation passed.\n");

  console.log(`Running smoke requests against ${baseUrl} ...`);
  let totalFailures = 0;
  for (const collectionFile of COLLECTIONS) {
    console.log(`\n--- ${collectionFile} ---`);
    const { failures } = await runCollection(collectionFile, baseUrl);
    totalFailures += failures;
  }

  if (totalFailures > 0) {
    console.error(`\n${totalFailures} request(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll smoke requests passed.");
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
