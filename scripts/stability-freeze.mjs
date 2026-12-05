// Freezes both the database migration baseline and the public API/capability/event contract baseline
// on v1.0 release cutover day (BP45; owner release date tracked in #1153).
//
// Usage:
//   pnpm stability:freeze -- --release 1.0.0
//   node --experimental-strip-types scripts/stability-freeze.mjs --release 1.0.0
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const argv = process.argv.slice(2);
let release;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--release") {
    const value = argv[++i];
    if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
      throw new Error("--release requires a non-empty version string");
    }
    release = value.trim();
  } else if (argv[i] === "--") {
    continue;
  } else {
    throw new Error(`Unknown argument: ${argv[i]}`);
  }
}
if (!release) {
  release = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
}

const migrationsScript = join(root, "scripts", "migrations.mjs");
const contractsScript = join(root, "scripts", "contract-compat.mjs");

execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", migrationsScript, "--freeze", "--release", release], { stdio: "inherit" });
execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", contractsScript, "--write-baseline", "--freeze", "--release", release], { stdio: "inherit" });

console.log(`\nStability baselines frozen for release ${release}. Next: update the compatibility rule in AGENTS.md (see docs/guides/stability.md) and run pnpm verify.`);
