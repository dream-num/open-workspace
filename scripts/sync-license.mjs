#!/usr/bin/env node
// Copies the Univer development licenses that the public dream-num/univer-workspace
// repository ships for local use into .env.local: the browser runtime license for the
// editors, and the server license pair that lifts the export quota of `pnpm server`.
// They are valid for localhost and 127.0.0.1 and rotate every 90 days; run this again
// after a rotation. .env.local is git-ignored, and only the VITE_ variable reaches the browser.
//
// Usage: node scripts/sync-license.mjs [--from <path or URL of the web license.ts>]
//          [--server-from <path or URL of the server license.ts>] [--out <file>]
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const REPOSITORY = "https://github.com/dream-num/univer-workspace";
const LICENSE_PATH = "apps/workspace/web/src/features/editor/features/license.ts";
const SERVER_LICENSE_PATH = "apps/workspace/server/src/integrations/univer/license.ts";
const RAW = "https://raw.githubusercontent.com/dream-num/univer-workspace/main";
const DEFAULT_SOURCE = `${RAW}/${LICENSE_PATH}`;
const run = promisify(execFile);
const MARKER = "# Univer license:";

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

// Node's fetch does not use the system or environment proxy, so a network that needs one times out.
// curl honors the proxy environment variables and git honors its own proxy settings; try each in turn.
async function download(location, path = LICENSE_PATH) {
  const attempts = [
    ["fetch", async () => {
      const response = await fetch(location, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    }],
    ["curl", async () => (await run("curl", ["-fsSL", "--max-time", "30", location])).stdout],
    ["git", async () => {
      const directory = await mkdtemp(join(tmpdir(), "univer-license-"));
      try {
        await run("git", ["clone", "--quiet", "--depth", "1", "--filter=blob:none", "--sparse", REPOSITORY, directory]);
        return await readFile(join(directory, path), "utf8").catch(async () => {
          await run("git", ["-C", directory, "sparse-checkout", "set", "--no-cone", path]);
          return readFile(join(directory, path), "utf8");
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }],
  ];
  const failures = [];
  for (const [name, attempt] of attempts) {
    try {
      return await attempt();
    } catch (error) {
      failures.push(`${name}: ${error.cause?.code ?? error.code ?? error.message}`);
    }
  }
  throw new Error(`Could not download the license module (${failures.join("; ")}). ` +
    "Check the network or proxy, or pass --from <path to license.ts>.");
}

async function read(location, path) {
  return /^https?:\/\//.test(location) ? download(location, path) : readFile(location, "utf8");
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
const lines = existing.split("\n").filter((line) => line.trim() && !line.startsWith(MARKER)
  && !/^(VITE_UNIVER_LICENSE|UNIVER_LICENSE|UNIVER_LICENSE_KEY)=/.test(line));
lines.push(`${MARKER} synced from dream-num/univer-workspace${expires ? `, expires ${expires}` : ""}${domains ? `, domains ${domains}` : ""}`);
lines.push(`VITE_UNIVER_LICENSE="${license}"`);

// The server pair is optional: without it the exchange SDK runs on its free tier of ten exports a month.
let server = "";
try {
  const module = await read(option("--server-from") ?? `${RAW}/${SERVER_LICENSE_PATH}`, SERVER_LICENSE_PATH);
  const serverLicense = module.match(/export const UNIVER_LICENSE\s*=\s*"([^"]+)"/)?.[1];
  const serverKey = module.match(/export const UNIVER_LICENSE_KEY\s*=\s*"([^"]+)"/)?.[1];
  if (!serverLicense || !serverKey) throw new Error("the module has no UNIVER_LICENSE and UNIVER_LICENSE_KEY pair");
  lines.push(`UNIVER_LICENSE="${serverLicense}"`, `UNIVER_LICENSE_KEY="${serverKey}"`);
  server = " The server license pair was written too; restart `pnpm server` to apply it.";
} catch (error) {
  server = ` The server license was not written (${error.message}); exports stay on the free tier.`;
}
await writeFile(target, `${lines.join("\n")}\n`);

console.log(`Wrote the Univer development license to ${target}` +
  `${expires ? ` (expires ${expires}` : " ("}${domains ? `, domains ${domains}` : ""}). Restart the dev server to apply it.${server}`);
