import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { buildService } from "../apps/server/build-service.mjs";
import { mediaServiceClient } from "../modules/rtc/server/media-client.ts";
import { recorderClient } from "../modules/recording/server/recorder-client.ts";

async function installedService(t, kind, environment, verify) {
  const prefix = await mkdtemp(join(tmpdir(), "workspace-" + kind + "-install-"));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const dist = join(prefix, "dist");
  await buildService(kind, dist);
  const windows = process.platform === "win32";
  // On Windows the npm command is a batch file. Run its bundled JavaScript with Node and keep arguments separate.
  const npmProgram = windows ? process.execPath : "npm";
  const npmCli = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
  const registry = kind === "recorder" ? ["--cache", join(prefix, "npm-cache"), "--offline"] : ["--prefer-offline"];
  const npm = (...args) => execFileSync(npmProgram, [...npmCli, ...args, ...registry], { cwd: prefix, encoding: "utf8" });
  const [tarball] = JSON.parse(npm("pack", dist, "--ignore-scripts", "--json"));
  npm("install", "--prefix", prefix, "--no-audit", "--no-fund", join(prefix, tarball.filename));
  const pkg = join(prefix, "node_modules", "@open-workspace", kind + "-service");
  const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
  assert.equal(manifest.name, "@open-workspace/" + kind + "-service");
  const command = "open-workspace-" + kind;
  const bin = join(prefix, "node_modules", ".bin", command);
  await access(bin + (windows ? ".cmd" : ""));

  const secret = randomBytes(32).toString("hex");
  const child = spawn(windows ? process.execPath : bin, windows ? [join(pkg, manifest.bin[command])] : [], {
    cwd: prefix, env: { ...process.env, HOST: "127.0.0.1", PORT: "0", ...environment(secret, prefix) },
    stdio: ["ignore", "pipe", "inherit"], signal: t.signal,
  });
  const exited = once(child, "exit");
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, "line"), exited.then(([code]) => { throw new Error("The installed " + kind + " exited with " + code); })]);
    const port = /listens on port (\d+)/.exec(line)?.[1];
    assert.ok(port, "the installed service announced its listening port");
    await verify({ url: "http://127.0.0.1:" + port, secret, timeoutMs: 5000 });
  } finally {
    child.kill();
    await exited;
  }
}

test("the optional recorder installs offline and answers the workspace outside its checkout", { timeout: 60_000 }, async t => {
  await installedService(t, "recorder", (secret, prefix) => ({
    WORKSPACE_RECORDING_SECRET: secret, WORKSPACE_RECORDING_DIRECTORY: join(prefix, "sessions"),
  }), async settings => {
    const recorder = recorderClient(settings);
    const input = { recordingId: "installation", operationId: "open", workspace: "test", mode: "audio" };
    await recorder.call("session.open", input);
    assert.equal((await recorder.call("session.get", { recordingId: input.recordingId })).state, "open");
  });
});

test("the installed media service opens and closes a room on a native worker", {
  timeout: 180_000, skip: !process.env.MEDIASOUP_WORKER_BIN && "run with the optional media worker installed",
}, async t => {
  await installedService(t, "media", secret => ({
    WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_WORKERS: "1", WORKSPACE_RTC_LISTEN_IP: "127.0.0.1", WORKSPACE_RTC_PORTS: "40000-40199",
  }), async settings => {
    const media = mediaServiceClient(settings);
    const room = { callId: "installation", epoch: 1 };
    const opened = await media.call("room.create", { ...room, workspace: "test", operationId: "open" });
    assert.ok(opened.routerRtpCapabilities.codecs.some(codec => codec.mimeType === "audio/opus"));
    assert.deepEqual(await media.call("room.close", { ...room, operationId: "close" }), { closed: true });
  });
});
