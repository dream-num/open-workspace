// Chat's homeserver for the end-to-end tests (playwright.config.ts). Tuwunel runs apart from the workspace and is never
// part of its install (decisions 0016 and 0039): this fetches the pinned release, Tuwunel 2.0.0 as the M1.0
// verification measured it, built for this machine's system and processor (Tuwunel publishes Linux builds for x86-64
// and ARM64, none for macOS or Windows), from GitHub into .data/cache/tuwunel, which git ignores, checks it against the
// SHA-256 GitHub publishes for the asset, and starts it with a configuration of the tests' own: JWT logins with the
// tests' key, registration closed, federation off, listening on this machine only. Where it cannot be fetched or run
// here, the Matrix stand-in (matrix-homeserver.mjs) takes its place, and says so.
//
// Settings: PORT (3013), MATRIX_JWT_KEY, MATRIX_DATA (a folder of its own), and WORKSPACE_TEST_MATRIX=tuwunel or
// stand-in to choose instead of trying in that order.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { createHomeserver } from "./matrix-homeserver.mjs";

const RELEASE = { repository: "matrix-construct/tuwunel", tag: "v2.0.0-assets" };
/** The release's build for each system and processor it has one for, by process.platform and process.arch. */
const ASSETS = {
  "linux x64": /-release-(?:default|all)-x86_64-v1-linux-gnu-tuwunel\.zst$/,
  "linux arm64": /-release-(?:default|all)-aarch64-v8-linux-gnu-tuwunel\.zst$/,
};
const port = Number(process.env.PORT ?? 3013);
const key = process.env.MATRIX_JWT_KEY ?? "only-for-tests-chat-key";
const data = resolve(process.env.MATRIX_DATA ?? ".data/test-matrix");
const cache = resolve(".data/cache/tuwunel");
const choice = process.env.WORKSPACE_TEST_MATRIX;
const issuer = "open-workspace";
const audience = "open-workspace-chat";

/** The pinned release's binary in the cache, fetched and checked when it is not there yet. */
async function tuwunel() {
  const pattern = ASSETS[`${process.platform} ${process.arch}`];
  if (!pattern) throw new Error(`Tuwunel publishes no build for ${process.platform} ${process.arch}.`);
  const binary = join(cache, RELEASE.tag, `tuwunel-${process.platform}-${process.arch}`);
  if (existsSync(binary)) return binary;
  mkdirSync(join(cache, RELEASE.tag), { recursive: true });
  const release = await fetch(`https://api.github.com/repos/${RELEASE.repository}/releases/tags/${RELEASE.tag}`, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(10_000) });
  if (!release.ok) throw new Error(`GitHub answered ${release.status} for the release ${RELEASE.tag}.`);
  const asset = (await release.json()).assets?.find((entry) => pattern.test(entry.name));
  if (!asset?.digest?.startsWith("sha256:")) throw new Error(`The release has no build for ${process.platform} ${process.arch} with a published digest.`);
  const compressed = join(cache, RELEASE.tag, asset.name);
  const download = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(600_000) });
  if (!download.ok || !download.body) throw new Error(`GitHub answered ${download.status} for ${asset.name}.`);
  await pipeline(Readable.fromWeb(download.body), createWriteStream(`${compressed}.part`));
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(`${compressed}.part`)) digest.update(chunk);
  if (`sha256:${digest.digest("hex")}` !== asset.digest) throw new Error(`${asset.name} does not match the digest GitHub publishes for it.`);
  renameSync(`${compressed}.part`, compressed);
  await pipeline(createReadStream(compressed), zlib.createZstdDecompress(), createWriteStream(`${binary}.part`));
  chmodSync(`${binary}.part`, 0o755);
  renameSync(`${binary}.part`, binary);
  return binary;
}

async function answers(url, within, gone = () => false) {
  const until = Date.now() + within;
  while (Date.now() < until && !gone()) {
    try { if ((await fetch(`${url}/_matrix/client/versions`, { signal: AbortSignal.timeout(1000) })).ok) return true; } catch { /* not yet */ }
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

async function startTuwunel() {
  const binary = await tuwunel();
  const home = join(data, "tuwunel");
  mkdirSync(home, { recursive: true });
  const config = join(home, "tuwunel.toml");
  writeFileSync(config, `[global]
server_name = "chat.test"
database_path = "${join(home, "database").replaceAll("\\", "/")}"

[global.http.listen]
address = ["127.0.0.1"]
port = ${port}

[global.federation]
enable = false

[global.registration]
enable = false

[global.jwt]
enable = true
key = "${key}"
issuer = ["${issuer}"]
audience = ["${audience}"]
require_exp = true
`, { mode: 0o600 });
  const child = spawn(binary, ["--config", config], { cwd: home, stdio: ["ignore", "inherit", "inherit"] });
  let exited = false;
  child.once("exit", () => { exited = true; });
  // A Tuwunel that stops as it starts leaves the place to the stand-in, as one that cannot be fetched does.
  if (!await answers(`http://127.0.0.1:${port}`, 60_000, () => exited)) {
    if (!exited) child.kill("SIGKILL");
    throw new Error(exited ? "Tuwunel stopped as it started." : "Tuwunel did not answer within a minute.");
  }
  const stop = () => child.kill("SIGTERM");
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  child.once("exit", (code) => process.exit(code ?? 0));
  console.log(`Tuwunel ${RELEASE.tag} on http://127.0.0.1:${port}`);
}

async function startStandIn(reason) {
  if (reason) console.log(`Tuwunel cannot run here (${reason}); the Matrix stand-in takes its place.`);
  mkdirSync(data, { recursive: true });
  const homeserver = createHomeserver({ serverName: "chat.test", jwtKey: key, jwtIssuer: issuer, jwtAudience: audience, data: join(data, "stand-in.json") });
  console.log(`Matrix stand-in on http://127.0.0.1:${await homeserver.listen(port)}`);
  const stop = async () => { await homeserver.close(); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (choice === "stand-in") await startStandIn();
else {
  try {
    await startTuwunel();
  } catch (error) {
    if (choice === "tuwunel") throw error;
    await startStandIn(error instanceof Error ? error.message : String(error));
  }
}
