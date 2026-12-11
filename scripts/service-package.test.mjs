import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig } from "../platform/server-core/src/config.ts";
import { readNodeFile } from "../platform/server-core/src/cluster/node-file.ts";
import { removeTestDirectory } from "../platform/database/src/testing/directory.ts";
import { enrollLocalService, localServiceMembership, runCluster } from "../apps/api/src/cluster-cli.ts";
import { installLocalService, startLocalService } from "../apps/server/bin/local-service.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { buildService } from "../apps/server/build-service.mjs";
import { mediaServiceClient } from "../modules/rtc/server/media-client.ts";
import { recorderClient } from "../modules/recording/server/recorder-client.ts";

const windows = process.platform === "win32";
function runNpm(cwd, args) {
  // On Windows the npm command is a batch file. Invoke its JavaScript and preserve argument boundaries.
  const command = windows ? process.execPath : "npm";
  const cli = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
  return execFileSync(command, [...cli, ...args], { cwd, encoding: "utf8" });
}

async function installedService(t, kind, environment, verify, standalone = false) {
  const prefix = await mkdtemp(join(tmpdir(), "workspace-" + kind + "-install-"));
  t.after(() => removeTestDirectory(prefix));
  const dist = join(prefix, "dist");
  await buildService(kind, dist, standalone);
  const registry = kind === "recorder" || standalone ? ["--cache", join(prefix, "npm-cache"), "--offline"] : ["--prefer-offline"];
  const npm = (...args) => runNpm(prefix, [...args, ...registry]);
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
  await assert.rejects(installLocalService({ data, role: "recorder", archive, version: "0.0.0-wrong" }), /for version/);
  const install = () => installLocalService({ data, role: "recorder", archive, version: manifest.version });
  const [one, two] = await Promise.all([install(), install()]);
  assert.equal(one, two);
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const env = { WORKSPACE_DATA: data, PATH: process.env.PATH };
  const config = readConfig(env);
  await enrollLocalService(config, "recorder", port);
  const launch = async () => startLocalService({ data, role: "recorder", version: manifest.version, env, membership: await localServiceMembership(config, "recorder"), heartbeatMs: 50 });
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

test("the installed media package runs offline with its enrolled identity and stops on removal", {
  timeout: 90_000, skip: !process.env.MEDIASOUP_WORKER_BIN && "run with the optional media worker installed",
}, async t => {
  const firstPort = 23000 + Math.floor(Math.random() * 1000);
  const options = { WORKSPACE_RTC_WORKERS: "2", WORKSPACE_RTC_SINGLE_ROUTER_RECEIVERS: "1", WORKSPACE_RTC_LISTEN_IP: "127.0.0.1", WORKSPACE_RTC_PORTS: String(firstPort) };
  const { prefix, archive, manifest } = await installedService(t, "media", secret => ({ ...options, WORKSPACE_RTC_MEDIA_SECRET: secret }), async settings => {
    assert.ok((await mediaServiceClient(settings).call("node.describe", {})).nodeId);
  }, true);
  const data = join(prefix, "workspace data");
  const input = { data, role: "media", archive, version: manifest.version };
  await assert.rejects(installLocalService(input), /--worker/);
  await assert.rejects(installLocalService({ ...input, worker: archive }), /working mediasoup/);
  const worker = process.env.MEDIASOUP_WORKER_BIN;
  const entry = await installLocalService({ ...input, worker });
  assert.match(await readFile(join(dirname(entry), "third-party-licenses.txt"), "utf8"), /mediasoup [\d.]+: ISC/);
  assert.equal(await installLocalService({ ...input, worker }), entry);
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const env = { WORKSPACE_DATA: data, PATH: process.env.PATH, ...options };
  const config = readConfig(env);
  await enrollLocalService(config, "media", port);
  const membership = await localServiceMembership(config, "media");
  assert.ok(membership);
  const running = await startLocalService({ data, role: "media", version: manifest.version, env, membership, heartbeatMs: 50 });
  try {
    const settings = { url: env.WORKSPACE_RTC_MEDIA_URL, secret: env.WORKSPACE_RTC_MEDIA_SECRET, timeoutMs: 5000 };
    const media = mediaServiceClient(settings);
    const room = { callId: "local-installation", epoch: 1 };
    assert.equal((await media.call("node.describe", {})).nodeId, membership.file.node);
    assert.ok((await media.call("room.create", { ...room, workspace: "test", operationId: "open" })).routerRtpCapabilities.codecs.length);
    const listeners = await Promise.all(["a", "b"].map(endpointId => media.call("transport.create", { ...room, endpointId, direction: "recv", operationId: endpointId })));
    assert.deepEqual(listeners.map(t => t.iceCandidates[0].port).sort(), [firstPort, firstPort + 1]);
    assert.deepEqual(await media.call("room.close", { ...room, operationId: "close" }), { closed: true });
    assert.equal(await runCluster(["node", "remove", membership.file.node], env, { out() {}, err() {}, fetch }), 0);
    await Promise.race([running.stopped, delay(5000, undefined, { ref: false }).then(() => assert.fail("The revoked local media service is still running"))]);
    await assert.rejects(media.call("node.describe", {}));
  } finally { running.stop(); await running.stopped; }
});


test("the offline speech installer checks the addon before installing or enrolling a node", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-speech-install-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const output = join(data, "package");
  await buildService("speech", output);
  const manifest = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
  const [{ filename }] = JSON.parse(runNpm(data, ["pack", output, "--ignore-scripts", "--offline", "--json"]));
  const options = { data, role: "speech", version: manifest.version, archive: join(data, filename), assets: data };
  await writeFile(join(data, "sherpa-onnx-node-" + manifest.openWorkspace.speech.version + ".tgz"), "unexpected archive");
  await assert.rejects(installLocalService(options), /did not match the qualified release/);
  assert.deepEqual(await readdir(join(data, "services", "speech", "releases")), []);
  assert.equal(readNodeFile(join(data, "services", "speech")), undefined);
  if (process.env.WORKSPACE_TEST_SPEECH_ASSETS) {
    const qualified = { ...options, assets: process.env.WORKSPACE_TEST_SPEECH_ASSETS };
    const installed = await installLocalService(qualified);
    assert.equal(await installLocalService(qualified), installed);
    assert.deepEqual(await readdir(join(data, "services", "speech", "releases")), [manifest.version]);
  }
});
