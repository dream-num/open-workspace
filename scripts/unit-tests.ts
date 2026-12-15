import { runNode } from "./run-node.ts";

// CI partitions the same suite, with three database drills scheduled separately.
export const unitTestPatterns = [
  "{platform,modules,protocols,connectors,interfaces,apps}/**/*.test.ts",
  "{platform,modules,protocols,connectors,interfaces,apps}/**/__tests__/*.spec.ts",
  "scripts/*.test.mjs",
  "scripts/__tests__/*.spec.mjs",
];

if (import.meta.main) {
  const concurrency = process.env.WORKSPACE_TEST_CONCURRENCY;
  runNode("--experimental-strip-types", "--test", ...(concurrency ? [`--test-concurrency=${concurrency}`] : []), ...process.argv.slice(2), ...unitTestPatterns);
}
