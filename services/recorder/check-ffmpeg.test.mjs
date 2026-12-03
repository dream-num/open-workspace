import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("./check-ffmpeg.mjs", import.meta.url));
test("the recorder image requires both identified tools and readable, permitted configurations", { skip: process.platform === "win32" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "recorder-build-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = () => spawnSync(process.execPath, [check], { encoding: "utf8", env: { PATH: directory } });
  const tool = (name, configuration, status = 0) => writeFile(join(directory, name), `#!/bin/sh
if [ "$1" = -version ]; then echo "${name} version 1.0"; exit 0; fi
echo "configuration: ${configuration}"; exit ${status}
`, { mode: 0o755 });
  await tool("ffmpeg", "--enable-libopus");
  assert.notEqual(run().status, 0, "an archive without ffprobe must fail");
  await tool("ffprobe", "--enable-libopus");
  assert.equal(run().status, 0);
  for (const flag of ["--enable-gpl", "--enable-nonfree"]) {
    for (const name of ["ffmpeg", "ffprobe"]) {
      await tool(name, flag);
      const refused = run();
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, new RegExp(name));
      await tool(name, "--enable-libopus");
    }
  }
  await tool("ffmpeg", "--enable-libopus", 1);
  assert.notEqual(run().status, 0, "a failed buildconf must fail even if it printed a permitted configuration");
});
