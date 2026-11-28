import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { buildRecorder } from "../apps/server/build-recorder.mjs";
import { recorderClient } from "../modules/recording/server/recorder-client.ts";

test("the optional recorder installs offline and answers the workspace outside its checkout", { timeout: 60_000 }, async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), "workspace-recorder-install-"));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const dist = join(prefix, "dist");
  await buildRecorder(dist);
  const windows = process.platform === "win32";
  // On Windows the npm command is a batch file. Run its bundled JavaScript with Node and keep arguments separate.
  const npmProgram = windows ? process.execPath : "npm";
  const npmCli = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
  const npm = (...args) => execFileSync(npmProgram, [...npmCli, ...args, "--cache", join(prefix, "npm-cache"), "--offline"], { cwd: prefix, encoding: "utf8" });
  const [tarball] = JSON.parse(npm("pack", dist, "--ignore-scripts", "--json"));
  npm("install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", join(prefix, tarball.filename));
  const pkg = join(prefix, "node_modules", "@open-workspace", "recorder-service");
  const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
  assert.equal(manifest.name, "@open-workspace/recorder-service");
  const bin = join(prefix, "node_modules", ".bin", "open-workspace-recorder");
  await access(bin + (windows ? ".cmd" : ""));

  const secret = randomBytes(32).toString("hex");
  const child = spawn(windows ? process.execPath : bin, windows ? [join(pkg, manifest.bin["open-workspace-recorder"])] : [], {
    cwd: prefix, env: { ...process.env, HOST: "127.0.0.1", PORT: "0", WORKSPACE_RECORDING_SECRET: secret, WORKSPACE_RECORDING_DIRECTORY: join(prefix, "sessions") },
    stdio: ["ignore", "pipe", "inherit"], signal: t.signal,
  });
  const exited = once(child, "exit");
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, "line"), exited.then(([code]) => { throw new Error("The installed recorder exited with " + code); })]);
    const port = /listens on port (\d+)/.exec(line)?.[1];
    assert.ok(port, "the recorder announced its listening port");
    const recorder = recorderClient({ url: "http://127.0.0.1:" + port, secret, timeoutMs: 5000 });
    const input = { recordingId: "installation", operationId: "open", workspace: "test", mode: "audio" };
    await recorder.call("session.open", input);
    assert.equal((await recorder.call("session.get", { recordingId: input.recordingId })).state, "open");
  } finally {
    child.kill();
    await exited;
  }
});
