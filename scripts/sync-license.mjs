#!/usr/bin/env node
// Copies the Univer browser runtime development license that the public
// dream-num/univer-workspace repository ships for local use into .env.local.
// The license is valid for localhost and 127.0.0.1 and rotates every 90 days;
// run this again after a rotation. .env.local is git-ignored.
//
// Usage: node scripts/sync-license.mjs [--from <path or URL of license.ts>] [--out <file>]
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE =
  "https://raw.githubusercontent.com/dream-num/univer-workspace/main/apps/workspace/web/src/features/editor/features/license.ts";
const MARKER = "# Univer license:";

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function read(location) {
  if (!/^https?:\/\//.test(location)) return readFile(location, "utf8");
  const response = await fetch(location);
  if (!response.ok) throw new Error(`Could not download the license module: HTTP ${response.status}`);
  return response.text();
}

const source = option("--from") ?? DEFAULT_SOURCE;
const target = option("--out") ?? fileURLToPath(new URL("../.env.local", import.meta.url));

const text = await read(source);
const license = text.match(/export const UNIVER_LICENSE\s*=\s*"([^"]+)"/)?.[1];
if (!license) throw new Error("The license module has no UNIVER_LICENSE constant.");
const expires = text.match(/expires ([0-9T:Z-]+)/)?.[1];
const domains = text.match(/Authorized domains: (.+?)\.\s*$/m)?.[1];

let existing = "";
try {
  existing = await readFile(target, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
// Keep every other variable; replace only the license and its note.
const lines = existing.split("\n").filter((line) =>
  line.trim() && !line.startsWith("VITE_UNIVER_LICENSE=") && !line.startsWith(MARKER));
lines.push(`${MARKER} synced from dream-num/univer-workspace${expires ? `, expires ${expires}` : ""}${domains ? `, domains ${domains}` : ""}`);
lines.push(`VITE_UNIVER_LICENSE="${license}"`);
await writeFile(target, `${lines.join("\n")}\n`);

console.log(`Wrote the Univer development license to ${target}` +
  `${expires ? ` (expires ${expires}` : " ("}${domains ? `, domains ${domains}` : ""}). Restart the dev server to apply it.`);
