import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { request as requestHttps } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
const { checkService, manageService } = await import(process.env.WORKSPACE_FIXTURE_SERVICE_MODULE ?? "./bin/service.mjs");

// Exercise the installed package under a temporary service manager. No host unit is touched.
const execute = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "workspace-service-"));
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = String(probe.address().port);
await new Promise(resolve => probe.close(resolve));
// The address the installer gives people: localhost, where passkeys work (FR1).
const address = "http://localhost:" + port;
const definition = join(root, "units", "open-workspace.service");
const data = join(root, "service data");
let child;
let consoleOutput = "";
let cookie, lanCookie, authority;
const lanIp = process.env.WORKSPACE_FIXTURE_SERVICE_LAN_IP;
const settings = join(root, "service.env");
let exit;
async function shutdown() {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await exit;
  child = undefined;
}
async function boot() {
  await shutdown();
  const unit = await readFile(definition, "utf8");
  assert.match(unit, /^WantedBy=multi-user.target$/mu);
  const line = unit.split("\n").find(value => value.startsWith("ExecStart="));
  // The fixture paths only contain ordinary spaces and require quoted argument boundaries.
  const [command, ...args] = Array.from(line.matchAll(/"([^"]*)"/gu), found => found[1]);

  child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  consoleOutput = "";
  child.stdout.on("data", part => { consoleOutput = (consoleOutput + part).slice(-10000); });
  child.stderr.on("data", chunk => process.stderr.write(chunk));
  exit = once(child, "exit");
  // Service managers report the start request accepted before the application has become ready.
  // checkService independently polls the staged API and checks the manager PID.

}
const actions = [];
const host = {
  platform: "linux", directory: join(root, "releases"), definition, user: "workspace",
  async run(command, args) {
    if (command !== "systemctl") return execute(command, args);
    if (args[0] === "show") return { stdout: String(child?.pid ?? 0) };
    actions.push(args[0]);
    if (args[0] === "restart") await boot();
    else if (args[0] === "disable") await shutdown();
    else assert.ok(["daemon-reload", "enable"].includes(args[0]));
  },
};
async function lanRequest(path, { method = "GET", body, sessionCookie } = {}) {
  const response = await new Promise((resolve, reject) => {
    const request = requestHttps({ hostname: lanIp, port, path, method, ca: authority, agent: false, signal: AbortSignal.timeout(5000),
      headers: { origin: "https://" + lanIp + ":" + port, ...(sessionCookie && { cookie: sessionCookie }), ...(body && { "content-type": "application/json" }) },
    }, resolve);
    request.on("error", reject);
    request.end(body && JSON.stringify(body));
  });
  const fingerprint = response.socket.getPeerCertificate().fingerprint256;
  assert.equal(response.statusCode, 200);
  let text = "";
  for await (const chunk of response) text += chunk;
  return { body: JSON.parse(text), cookies: response.headers["set-cookie"] ?? [], fingerprint };
}
async function invoke(name, body) {
  if (lanCookie) return (await lanRequest("/workspace-api/capabilities/" + name, { method: "POST", body, sessionCookie: lanCookie })).body;
  const response = await fetch(address + "/workspace-api/capabilities/" + name, {
    method: "POST", headers: { "content-type": "application/json", origin: address, cookie }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  return response.json();
}
async function runningVersion(release) {
  const manifest = JSON.parse(await readFile(join(release, "node_modules/@universpace/ows/package.json"), "utf8"));
  const skills = await invoke("workspace.skills.list", {});
  assert.equal(skills.find(skill => skill.name === "core")?.version, manifest.version);
  return manifest.version;
}
async function principal(sessionCookie) {
  if (lanCookie) return (await lanRequest("/workspace-api/session", { sessionCookie })).body.principal;
  const response = await fetch(address + "/workspace-api/session", { headers: sessionCookie ? { cookie: sessionCookie } : {} });
  assert.equal(response.status, 200);
  return (await response.json()).principal;
}
async function lanSession() {
  const { body, fingerprint } = await lanRequest("/workspace-api/session", { sessionCookie: lanCookie });
  return { user: body.principal?.user.id, fingerprint };
}

try {
  const spec = process.argv[2] ? resolve(process.argv[2]) : "@universpace/ows@latest";
  const previous = process.env.WORKSPACE_FIXTURE_SERVICE_PREVIOUS;
  await writeFile(settings, "WORKSPACE_SERVICE_LAN_HTTPS=false\n", { mode: 0o600 });
  await manageService("install", { package: previous ?? spec, port, data, envFile: settings }, host);
  assert.deepEqual(actions, ["daemon-reload", "enable", "restart"]);
  const notice = /Set up the workspace: (http:\/\/[^\s]+)/u.exec(consoleOutput);
  assert.ok(notice, "The new service must print its set-up link.");
  const link = new URL(notice[1]);
  assert.equal(link.origin, address);
  // The set-up as a script does it (FR1): the link once, the administrator, the password.
  const begun = await fetch(address + "/workspace-api/setup/begin", { method: "POST", headers: { origin: address, "content-type": "application/json" },
    body: JSON.stringify({ token: link.hash.replace(/^#\/setup\//u, "") }) });
  assert.equal(begun.status, 200);
  cookie = begun.headers.getSetCookie().map(value => value.split(";")[0]).find(value => value.startsWith("ow_session="));
  assert.ok(cookie);
  await invoke("identity.setup.administrator", { name: "Service administrator", email: "admin@example.com", organization: "Installed service" });
  const chosen = await fetch(address + "/workspace-api/account/password", { method: "PUT", headers: { origin: address, "content-type": "application/json", cookie },
    body: JSON.stringify({ password: "service lantern orchard river" }) });
  assert.equal(chosen.status, 200);
  const owner = await principal(cookie);
  assert.equal(owner?.workspace?.role, "owner");
  assert.ok(owner.user.id);
  const first = await readlink(join(host.directory, "current"));
  const file = await invoke("drive.folder.create", { name: "Installed service restart" });
  const locale = "zh-CN";
  const packEntry = { source: "Move to trash", text: "移入归档回收站" };
  const pack = await invoke("localization.catalog.publish", {
    locale, expectedVersion: 0, entries: { "drive.moveToTrash": { ...packEntry, reviewed: true } },
  });
  assert.equal(pack.reviewed, 1);
  const chosenFormats = { uiLocale: locale, formatLocale: "de-DE", timeZone: "Asia/Tokyo" };
  const initial = await invoke("localization.preferences.get", {});
  const changes = Object.fromEntries(Object.entries(chosenFormats).map(([field, value]) =>
    [field, { value, expectedVersion: initial.preferences[field].version }]));
  const applied = await invoke("localization.preferences.update", { changes });
  assert.match(applied.context.catalogRevision, /^pack:zh-CN:1:/u);
  const key = await readFile(join(data, "secret.key"));
  async function checkData() {
    assert.equal((await principal(lanCookie ?? cookie))?.user.id, owner.user.id);
    assert.equal(await principal(), null);
    assert.ok((await invoke("drive.file.list", {})).some(saved => saved.id === file.id && saved.name === file.name));
    assert.deepEqual(await readFile(join(data, "secret.key")), key);
    const { context, preferences } = await invoke("localization.preferences.get", {});
    for (const [field, value] of Object.entries(chosenFormats)) {
      assert.equal(context[field], value);
      assert.equal(preferences[field].own, value);
      assert.equal(preferences[field].version, applied.preferences[field].version);
    }
    assert.equal(context.catalogRevision, applied.context.catalogRevision);
    const texts = await invoke("localization.catalog.texts", { locale, version: pack.version });
    assert.equal(texts.hash, pack.hash);
    assert.deepEqual(texts.entries["drive.moveToTrash"], packEntry);
  }
  await shutdown();
  await boot();
  await checkService(host, data, first);
  await checkData();
  let originalLeaf;
  if (lanIp) {
    const cli = join(first, "node_modules/@universpace/ows/bin/open-workspace.mjs");
    await execute(process.execPath, [cli, "https", "init", "--ip", lanIp, "--data", data]);
    authority = await readFile(join(data, "lan-https/root.pem"));
    await assert.rejects(lanSession(), { code: "ECONNREFUSED" });
    await writeFile(settings, "WORKSPACE_SERVICE_LAN_HTTPS=true\n");
    await boot();
    await checkService(host, data, first);
    assert.equal((await lanRequest("/workspace-api/session", { sessionCookie: cookie })).body.principal, null);
    const signedIn = await lanRequest("/workspace-api/account/sign-in/password", { method: "POST",
      body: { email: "admin@example.com", password: "service lantern orchard river" } });
    lanCookie = signedIn.cookies.map(value => value.split(";")[0]).find(value => value.startsWith("__Host-ow_session="));
    assert.ok(lanCookie);
    const active = await lanSession();
    assert.equal(active.user, owner.user.id);
    originalLeaf = active.fingerprint;
    await execute(process.execPath, [cli, "https", "renew", "--data", data]);
    if (!previous) { await boot(); await checkService(host, data, first); }
  }
  let working = first;
  if (previous) {
    const oldVersion = await runningVersion(first);
    await manageService("upgrade", { package: spec }, host);
    working = await readlink(join(host.directory, "current"));
    assert.notEqual(working, first);
    const newVersion = await runningVersion(working);
    assert.notEqual(newVersion, oldVersion);
    await checkData();
    console.log("Staged service upgraded from " + oldVersion + " to " + newVersion + " and retained its signed-in session, file and secret key.");
  }
  // A replacement whose manager accepted the restart but whose process exits before /ready.
  let renewed;
  if (lanIp) {
    renewed = await lanSession();
    assert.equal(renewed.user, owner.user.id);
    assert.notEqual(renewed.fingerprint, originalLeaf);
  }
  const broken = join(root, "bad-release");
  await mkdir(join(broken, "bin"), { recursive: true });
  await writeFile(join(broken, "package.json"), JSON.stringify({ name: "@universpace/ows", version: "0.1.1", type: "module", bin: { ows: "bin/open-workspace.mjs", openworkspace: "bin/open-workspace.mjs" } }));
  await writeFile(join(broken, "bin/open-workspace.mjs"), "#!/usr/bin/env node\nsetTimeout(() => process.exit(1), 50);\n", { mode: 0o755 });
  host.check = (runner, data, release) => checkService({ ...runner, startTimeout: release === working ? 60000 : 1500 }, data, release);
  await assert.rejects(manageService("upgrade", { package: broken }, host), /did not report ready/u);
  assert.equal(await readlink(join(host.directory, "current")), working);
  if (previous) await runningVersion(working);
  await checkData();
  if (lanIp) {
    assert.deepEqual(await lanSession(), renewed);
    lanCookie = undefined;
    await writeFile(settings, "WORKSPACE_SERVICE_LAN_HTTPS=false\n");
    await boot();
    await checkService(host, data, working);
    await assert.rejects(lanSession(), { code: "ECONNREFUSED" });
    await checkData();
    console.log("The service's LAN HTTPS opt-in, renewal, upgrade, rollback and opt-out passed without changing system trust.");
  }
  console.log("The staged service kept the signed-in session, file, selected language, format, time zone and published pack after restart and failed-upgrade rollback (GAT-32).");
} finally {
  await shutdown();
  await rm(root, { recursive: true, force: true });
}
