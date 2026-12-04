import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KNOWN, opusProblem } from "./check-opus.mjs";

/* The image's check of the prebuilt Opus addon (check-opus.mjs), on folders made to look installed. */

function installed(t, builds) {
  const folder = mkdtempSync(join(tmpdir(), "call-voice-opus-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const [name, bytes] of Object.entries(builds)) {
    const at = join(folder, "node_modules", "@discordjs", "opus", "prebuild", name);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "opus.node"), bytes);
  }
  return folder;
}
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("only a prebuilt addon whose digest is recorded or given passes", (t) => {
  assert.match(opusProblem(installed(t, {})), /found 0/, "an install that compiled or fetched nothing");
  assert.match(opusProblem(installed(t, { a: "one", b: "two" })), /found 2/);
  const unknown = installed(t, { "node-v999-napi-v3-linux-x64-glibc-2.99": "binary" });
  assert.match(opusProblem(unknown), /No SHA-256 is recorded/);
  assert.equal(opusProblem(unknown, sha("binary")), undefined, "a build may name the digest it checked");
  assert.match(opusProblem(unknown, sha("other")), /not /);
  const known = installed(t, { "node-v127-napi-v3-linux-x64-glibc-2.36": "not the release's binary" });
  assert.match(opusProblem(known), new RegExp(`not ${KNOWN["node-v127-napi-v3-linux-x64-glibc-2.36"]}`), "a recorded platform's binary must be the recorded one");
});
