import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/*
 * The call voice service's image ships the Opus addon that @discordjs/opus 0.11.0's install step fetched for the
 * image's platform from the project's releases. That binary is code nobody here built, so the image accepts only one
 * whose SHA-256 is recorded below, or the one a build names itself (`OPUS_SHA256`); anything else stops the build, as
 * the recorder's image stops for an FFmpeg nobody chose (services/recorder/Dockerfile).
 *
 * The digests are of `opus.node` in the release's archives for Node 22 (ABI 127) on Debian bookworm (glibc 2.36),
 * the image's base, read on 2026-12-04.
 */
export const KNOWN = {
  "node-v127-napi-v3-linux-x64-glibc-2.36": "c111f712fc82d338d31684301c10728d0cd5ab1a046e5db5732ef8a1089b2eb2",
  "node-v127-napi-v3-linux-arm64-glibc-2.36": "a25bd4d9a115ec38185a558a1853334becd6b17e5b5421fb1b42c041d13a566d",
};

/** The problem with the installed addon, or `undefined` when it is a binary whose digest is known or given. */
export function opusProblem(folder, given = "") {
  const prebuild = join(folder, "node_modules", "@discordjs", "opus", "prebuild");
  const builds = existsSync(prebuild) ? readdirSync(prebuild).filter((name) => existsSync(join(prebuild, name, "opus.node"))) : [];
  if (builds.length !== 1) return `Expected one prebuilt Opus addon, found ${builds.length}: the install compiled it or fetched none.`;
  const [build] = builds;
  const digest = createHash("sha256").update(readFileSync(join(prebuild, build, "opus.node"))).digest("hex");
  const expected = given.trim().toLowerCase() || KNOWN[build];
  if (!expected) return `No SHA-256 is recorded for the Opus addon ${build}: give OPUS_SHA256 after checking the binary.`;
  return digest === expected ? undefined : `The Opus addon ${build} has the SHA-256 ${digest}, not ${expected}.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = opusProblem(fileURLToPath(new URL(".", import.meta.url)), process.env.OPUS_SHA256 ?? "");
  if (problem) { console.error(problem); process.exit(1); }
  console.log("The Opus addon is the binary recorded for this platform.");
}
