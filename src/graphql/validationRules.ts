import depthLimit from "graphql-depth-limit";
import {
  createComplexityRule,
  simpleEstimator,
  fieldExtensionsEstimator,
} from "graphql-query-complexity";

function limitFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Max selection depth per operation (env GRAPHQL_MAX_DEPTH, default 5). */
export const graphqlMaxDepth = () => limitFromEnv("GRAPHQL_MAX_DEPTH", 5);
/** Max complexity points per operation (env GRAPHQL_MAX_COMPLEXITY, default 500). */
export const graphqlMaxComplexity = () =>
  limitFromEnv("GRAPHQL_MAX_COMPLEXITY", 500);

/**
 * Depth and complexity rules. Apollo runs `validationRules` on every parsed
 * document, including one looked up by an APQ hash (and it only registers a
 * new hash after the query passes validation), so a query that exceeds these
 * limits is rejected no matter how it reaches the server.
 */
export function createGraphqlValidationRules() {
  return [
    depthLimit(graphqlMaxDepth()),
    createComplexityRule({
      maximumComplexity: graphqlMaxComplexity(),
      estimators: [
        fieldExtensionsEstimator(),
        simpleEstimator({ defaultComplexity: 1 }),
      ],
    }),
  ];
}
