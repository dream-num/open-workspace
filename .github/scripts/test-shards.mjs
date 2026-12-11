import { globSync, writeFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import times from "./test-times.json" with { type: "json" };

// Seconds from successful Playwright cases on #1347 and #1354, and mean unit file times
// from the first two full runs of #1360 (files averaging at least 20s). Shared helpers make
// case titles ambiguous. Inventory always comes from the checkout.
function seconds(file) {
  if (times[file]) return times[file];
  if (file.startsWith("tests/")) return 9;
  return file.startsWith("apps/api/src/") ? 15 : 2;
}

// Start expensive files first, including within a unit shard. Keep each file's hooks and tests together.
export function split(files, count, reserved = [], estimate = seconds) {
  const shards = Array.from({ length: count }, (_, index) => ({ load: reserved[index] ?? 0, files: [] }));
  for (const file of files.toSorted().sort((a, b) => estimate(b) - estimate(a))) {
    const next = shards.reduce((a, b) => a.load <= b.load ? a : b);
    next.files.push(file);
    next.load += estimate(file);
  }
  return shards;
}

const drills = new Set([
  "apps/api/src/backup-restore-drill.test.ts",
  "apps/api/src/upgrade-drill.test.ts",
  "apps/api/src/univer-compat.test.ts",
]);

export function discover(suite) {
  const patterns = suite === "unit"
    ? ["{platform,modules,protocols,connectors,apps}/**/*.test.ts", "{platform,apps}/**/__tests__/*.spec.ts", "scripts/*.test.mjs", "scripts/__tests__/*.spec.mjs"]
    : ["tests/**/*.@(spec|test).?(c|m)[jt]s?(x)"];
  return globSync(patterns, { exclude: ["**/node_modules/**"] })
    .map(file => file.replaceAll(sep, "/")).filter(file => !drills.has(file));
}

if (import.meta.main) {
  const [suite, index, count, option] = process.argv.slice(2);
  if (!["unit", "browser"].includes(suite)) throw new Error("Unknown suite");
  // #1354 spent 53s and 31s on the database drills and 66s and 185s on covers and media.
  // Use that run's three file workers for every partition. Local CPU counts must never change membership.
  const reserved = suite === "unit" ? [53 * 3, 31 * 3] : [66, 185];
  const shard = split(discover(suite), Number(count), reserved)[index - 1];
  if (!shard?.files.length) throw new Error("No test files for this shard");
  if (suite === "browser") {
    // Playwright's --test-list matches exact paths relative to testDir, not positional regexes.
    writeFileSync(option, shard.files.map(file => file.slice("tests/".length)).join("\n") + "\n");
  } else {
    // The Node CLI sorts file arguments by path. The runner API preserves the supplied order.
    const tests = run({ files: shard.files, concurrency: Number(option) });
    tests.on("test:summary", result => {
      if (!result.success) process.exitCode = 1;
      if (result.file) console.log("File duration (ms)", relative(process.cwd(), result.file), result.duration_ms);
    });
    tests.compose(spec).pipe(process.stdout);
  }
}
