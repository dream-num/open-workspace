#!/usr/bin/env node
// Refreshes the Univer runtime development license that comes with this repository. It is the one the
// public dream-num/univer-workspace repository ships, and dream-num allows this project to carry it too
// (docs/decisions/0007-development-license.md). It comes as two generated files, which are committed:
//   platform/core/src/license.ts        the browser runtime license, for the editors and the server's own Univer
//   platform/server-core/src/license.ts   the pair the server-side SDKs verify, which lifts the export quota
// The license is valid for localhost and 127.0.0.1 and rotates every 90 days. After a rotation, run this
// and commit the two files. Any other address needs licenses of its own, set in .env.local (README.md).
//
// Usage: node scripts/sync-license.mjs [--from <path or URL of the web license.ts>]
//          [--server-from <path or URL of the server license.ts>]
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
const run = promisify(execFile);
const here = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

// Node's fetch does not use the system or environment proxy, so a network that needs one times out.
// curl honors the proxy environment variables and git honors its own proxy settings; try each in turn.
async function download(location, path) {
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
  throw new Error(`Could not download ${path} (${failures.join("; ")}). ` +
    "Check the network or proxy, or pass --from and --server-from with the paths of the two license.ts files.");
}

const read = (location, path) => /^https?:\/\//.test(location) ? download(location, path) : readFile(location, "utf8");

// <id>-<version>-<payload>-<signature>-<timestamp>, and a key in base64. A file that holds anything else is
// not written, so a page that answered with an error can never become the license.
const LICENSE = /^\d+-\d+-[A-Za-z0-9+/=]+-[A-Za-z0-9+/=]+-\d+$/;
const KEY = /^[A-Za-z0-9+/=]+$/;

function parse(text, from, needsKey) {
  const constant = (name) => text.match(new RegExp(`export const ${name}\\s*=\\s*"([^"]+)"`))?.[1];
  const license = constant("UNIVER_LICENSE");
  const key = constant("UNIVER_LICENSE_KEY");
  if (!license || !LICENSE.test(license)) throw new Error(`${from} holds no UNIVER_LICENSE in the form of a Univer license.`);
  if (needsKey && (!key || !KEY.test(key))) throw new Error(`${from} holds no UNIVER_LICENSE_KEY.`);
  return {
    license, key,
    issued: text.match(/Issued ([0-9T:Z-]+)/)?.[1],
    expires: text.match(/expires ([0-9T:Z-]+)/)?.[1],
    domains: text.match(/Authorized domains: (.+?)\.\s*$/m)?.[1],
  };
}

function module(subject, { license, key, issued, expires, domains }) {
  const lines = [
    "// Written by `pnpm license:sync`; do not edit by hand.",
    "/**",
    ` * ${subject}`,
    " * It comes with the repository by permission of dream-num, as it does with univer-workspace",
    " * (docs/decisions/0007-development-license.md). It is not the license of this repository's source.",
    issued || expires ? ` * ${[issued && `Issued ${issued}`, expires && `expires ${expires}`].filter(Boolean).join("; ")}. It rotates every 90 days.` : undefined,
    domains ? ` * Authorized domains: ${domains}.` : undefined,
    " */",
    "export const UNIVER_LICENSE =",
    `  "${license}";`,
    ...(key ? ["export const UNIVER_LICENSE_KEY =", `  "${key}";`] : []),
  ];
  return `${lines.filter((line) => line !== undefined).join("\n")}\n`;
}

const webSource = option("--from") ?? `${RAW}/${LICENSE_PATH}`;
const serverSource = option("--server-from") ?? `${RAW}/${SERVER_LICENSE_PATH}`;
// Both are read before either is written, so the two files are always from the same rotation.
const web = parse(await read(webSource, LICENSE_PATH), webSource, false);
const server = parse(await read(serverSource, SERVER_LICENSE_PATH), serverSource, true);
await writeFile(here("platform/core/src/license.ts"), module("The Univer runtime development license for the editors in a browser.", { ...web, key: undefined }));
await writeFile(here("platform/server-core/src/license.ts"), module("The Univer development license pair that the server-side Collaboration and Exchange SDKs verify.", server));

// This script used to write the license into .env.local. Left there, those lines would go on overriding
// the license in the repository after it has rotated, so they are taken out. Everything else stays.
const MARKER = "# Univer license:";
let moved = "";
try {
  const local = await readFile(here(".env.local"), "utf8");
  if (local.split("\n").some((line) => line.startsWith(MARKER))) {
    const kept = local.split("\n").filter((line) => !line.startsWith(MARKER) && !/^(VITE_UNIVER_LICENSE|UNIVER_LICENSE|UNIVER_LICENSE_KEY)=/.test(line));
    await writeFile(here(".env.local"), `${kept.join("\n").trimEnd()}\n`);
    moved = " The copy an earlier version of this script wrote to .env.local was removed; restart the dev server.";
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

console.log("Wrote the Univer development license to platform/core/src/license.ts and platform/server-core/src/license.ts" +
  ` (${[web.expires && `expires ${web.expires}`, web.domains && `domains ${web.domains}`].filter(Boolean).join(", ") || "no dates given"}).` +
  ` Commit both files.${moved}`);
