import { runNode } from "./run-node.ts";

// CI partitions the same suite, with three database drills scheduled separately.
export const unitTestPatterns = [
  "{platform,modules,protocols,connectors,interfaces,apps}/**/*.test.ts",
  "{platform,modules,protocols,connectors,interfaces,apps}/**/__tests__/*.spec.ts",
  "scripts/*.test.mjs",
  "scripts/__tests__/*.spec.mjs",
];

if (import.meta.main) {
  runNode("--experimental-strip-types", "--test", ...process.argv.slice(2), ...unitTestPatterns);
}
