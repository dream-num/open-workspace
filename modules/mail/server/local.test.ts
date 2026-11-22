import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandWords, platformKey, program, STALWART_RELEASE } from "./local.ts";

/*
 * Which release the local test runs (MAIL-011, MAT-01): the archive is chosen by the machine's platform and processor,
 * fetched once, and run only when its checksum is the expected one. Upstream is never reached here: the archive is
 * made by the test with the machine's own tar, so the unpacking is the one each platform's tar does.
 */

const folder = (context: { after(fn: () => void): void }) => {
  const made = mkdtempSync(join(tmpdir(), "mail-local-"));
  context.after(() => rmSync(made, { recursive: true, force: true }));
  return made;
};
const RELEASES = "https://releases.example/stalwart";

test("the words of the Stalwart command keep a quoted path with spaces whole", () => {
  assert.deepEqual(commandWords(`"/Users/ada/Application Support/node" '/srv/open workspace/standin.mjs' --quiet`),
    ["/Users/ada/Application Support/node", "/srv/open workspace/standin.mjs", "--quiet"]);
  assert.deepEqual(commandWords("node tests/support/stalwart-standin.mjs"), ["node", "tests/support/stalwart-standin.mjs"]);
});

test("macOS on Apple silicon comes first, and every platform the local test names has its own archive", () => {
  assert.equal(platformKey(), `${process.platform}-${process.arch}`);
  for (const key of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]) assert.match(STALWART_RELEASE.assets[key]?.file ?? "", /^stalwart-.+\.tar\.gz$/, key);
  assert.equal(STALWART_RELEASE.assets["darwin-arm64"].file, "stalwart-aarch64-apple-darwin.tar.gz");
});

test("without a checksum nothing is fetched, and a fetched archive that is not the expected one is not run", async (context) => {
  const asset = STALWART_RELEASE.assets[platformKey()];
  const asked: string[] = [];
  const fetched = async (address: string | URL | Request) => { asked.push(String(address)); return new Response("not the release"); };
  const options = { directory: folder(context), releases: RELEASES, fetch: fetched as typeof fetch };
  const release = { ...STALWART_RELEASE, assets: Object.fromEntries(Object.entries(STALWART_RELEASE.assets).map(([key, entry]) => [key, { ...entry, sha256: "" }])) };
  if (!asset) {
    await assert.rejects(program(options, release), { code: "unsupported" });
    return;
  }
  await assert.rejects(program(options, release), { code: "not_configured", message: new RegExp(asset.file.replace(/\./g, "\\.")) });
  assert.deepEqual(asked, []);
  await assert.rejects(program({ ...options, sha256: "0".repeat(64) }, release), { code: "precondition_failed" });
  assert.deepEqual(asked, [`${RELEASES}/v${STALWART_RELEASE.version}/${asset.file}`]);
});

test("the archive for this machine is unpacked with its own tar, run from the data directory, and fetched only once", async (context) => {
  const asset = STALWART_RELEASE.assets[platformKey()];
  if (!asset) return context.skip(`no archive for ${platformKey()}`);
  const made = folder(context);
  mkdirSync(join(made, "content"));
  writeFileSync(join(made, "content", "stalwart"), "#!/bin/sh\necho stalwart\n");
  const packed = spawnSync("tar", ["-czf", join(made, asset.file), "-C", join(made, "content"), "stalwart"]);
  assert.equal(packed.status, 0, String(packed.stderr));
  const bytes = readFileSync(join(made, asset.file));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const asked: string[] = [];
  const fetched = async (address: string | URL | Request) => { asked.push(String(address)); return new Response(new Uint8Array(bytes)); };
  const options = { directory: join(made, "data"), releases: `${RELEASES}/`, sha256, fetch: fetched as typeof fetch };
  const release = { ...STALWART_RELEASE, assets: { [platformKey()]: { file: asset.file, sha256: "" } } };
  const [binary] = await program(options, release);
  assert.equal(binary, join(made, "data", "release", STALWART_RELEASE.version, "stalwart"));
  assert.equal(spawnSync(binary, [], { encoding: "utf8" }).stdout.trim(), "stalwart");
  assert.deepEqual(await program(options, release), [binary]);
  assert.equal(asked.length, 1);
});
