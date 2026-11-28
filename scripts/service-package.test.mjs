import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig } from "../platform/server-core/src/config.ts";
import { readNodeFile } from "../platform/server-core/src/cluster/node-file.ts";
import { enrollLocalRecorder, localRecorderMembership, runCluster } from "../apps/api/src/cluster-cli.ts";
import { installRecorder, startLocalRecorder } from "../apps/server/bin/recorder.mjs";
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
  return { archive: join(prefix, tarball.filename), prefix, manifest };
}

test("the optional recorder installs offline and answers the workspace outside its checkout", { timeout: 60_000 }, async t => {
  const { prefix, archive, manifest } = await installedService(t, "recorder", (secret, prefix) => ({
    WORKSPACE_RECORDING_SECRET: secret, WORKSPACE_RECORDING_DIRECTORY: join(prefix, "sessions"),
  }), async settings => {
    const recorder = recorderClient(settings);
    const input = { recordingId: "installation", operationId: "open", workspace: "test", mode: "audio" };
    await recorder.call("session.open", input);
    assert.equal((await recorder.call("session.get", { recordingId: input.recordingId })).state, "open");
  });
  const data = join(prefix, "personal workspace");
  const directory = join(data, "services", "recorder");
  await assert.rejects(installRecorder(data, archive, "0.0.0-wrong"), /for version/);
  const [one, two] = await Promise.all([installRecorder(data, archive, manifest.version), installRecorder(data, archive, manifest.version)]);
  assert.equal(one, two);
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const env = { WORKSPACE_DATA: data, PATH: process.env.PATH };
  const config = readConfig(env);
  await enrollLocalRecorder(config, directory, port);
  const launch = async () => startLocalRecorder({ data, version: manifest.version, env, membership: await localRecorderMembership(config, directory), heartbeatMs: 50 });
  const other = createServer().listen(port, "127.0.0.1");
  await once(other, "listening");
  try {
    await assert.rejects(launch(), /exited before opening its port/);
    assert.equal(other.listening, true);
    assert.equal(env.WORKSPACE_RECORDING_URL, undefined);
  } finally { await new Promise(resolve => other.close(resolve)); }
  const first = await launch();
  const client = recorderClient({ url: env.WORKSPACE_RECORDING_URL, secret: env.WORKSPACE_RECORDING_SECRET, timeoutMs: 5000 });
  const session = { recordingId: "supervised", workspace: "test", operationId: "installed", mode: "audio" };
  try {
    await client.call("session.open", session);
    assert.equal((await client.call("session.get", { recordingId: session.recordingId })).state, "open");
    await client.call("session.stop", { recordingId: session.recordingId, operationId: "stop" });
  } finally { first.stop(); await first.stopped; }
  const second = await launch();
  try {
    const next = { ...session, recordingId: "after-restart", operationId: "next" };
    await client.call("session.open", next);
    assert.equal((await client.call("session.get", { recordingId: next.recordingId })).state, "open");
    const node = readNodeFile(directory);
    assert.equal(await runCluster(["node", "remove", node.node], env, { out() {}, err() {}, fetch }), 0);
    await Promise.race([second.stopped, delay(5000, undefined, { ref: false }).then(() => assert.fail("The revoked local recorder is still running"))]);
    await assert.rejects(client.call("session.get", { recordingId: session.recordingId }));
  } finally { second.stop(); await second.stopped; }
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
