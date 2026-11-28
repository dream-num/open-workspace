import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const executable = process.argv[2] && resolve(process.argv[2]);
const data = await mkdtemp(join(tmpdir(), "workspace-install-"));
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
// The address the installer gives people: localhost, where passkeys work (FR1).
const address = "http://localhost:" + port;

let sessionCookie;
/** The running server's output, shown when a check after its start fails. */
let serverLog = "";
const redacted = text => text.replace(/#(\/setup\/)?[A-Za-z0-9_-]{43}/gu, "#[redacted]");

const PASSWORD = "installed lantern orchard river";
/** The first start's set-up, as a script does it (FR1, SUT-11): the link once, the administrator, the password. */
async function setUp(log) {
  const match = /Set up the workspace: (http:\/\/[^\s]+)/u.exec(log);
  if (!match) return false;
  const link = new URL(match[1]);
  assert.equal(link.origin, address);
  const token = link.hash.replace(/^#\/setup\//u, "");
  const begin = () => fetch(address + "/workspace-api/setup/begin", { method: "POST", headers: { origin: address, "content-type": "application/json" }, body: JSON.stringify({ token }) });
  const accepted = await begin();
  assert.equal(accepted.status, 200);
  sessionCookie = accepted.headers.getSetCookie().map(value => value.split(";")[0]).find(value => value.startsWith("ow_session="));
  assert.ok(sessionCookie);
  assert.equal((await begin()).status, 404);
  await invoke("identity.setup.administrator", { name: "Installation administrator", email: "admin@example.com", organization: "Installed" });
  const chosen = await fetch(address + "/workspace-api/account/password", { method: "PUT", headers: { origin: address, "content-type": "application/json", cookie: sessionCookie }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(chosen.status, 200);
  return true;
}
/** Signing in from a new browser, with the account the set-up made. */
async function signIn() {
  const answer = await fetch(address + "/workspace-api/account/sign-in/password", { method: "POST", headers: { origin: address, "content-type": "application/json" }, body: JSON.stringify({ email: "admin@example.com", password: PASSWORD }) });
  assert.equal(answer.status, 200);
  sessionCookie = answer.headers.getSetCookie().map(value => value.split(";")[0]).find(value => value.startsWith("ow_session="));
  assert.ok(sessionCookie);
}

async function start(fresh = false) {
  const command = executable ? process.execPath : "npx";
  // A script answers the installer's choices with a flag: every built feature, nothing asked.
  const args = executable ? [executable, "start", "--yes"] : ["--yes", "@open-workspace/server", "start", "--yes"];
  const child = spawn(command, args, {
    cwd: data, env: { ...process.env, WORKSPACE_DATA: data, PORT: String(port) },
    detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const pipe of [child.stdout, child.stderr]) pipe.on("data", part => { log = (log + part).slice(-16000); serverLog = log; });
  // npm can exit before its server. The server inherits these pipes, so their closure also observes its exit.
  let finished = false;
  const closed = new Promise(resolve => child.once("close", () => { finished = true; resolve(); }));
  const stop = async () => {
    if (finished) return;
    if (process.platform === "win32") {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } else if (child.pid) {
      try { process.kill(-child.pid, "SIGTERM"); }
      catch (err) { if (err.code !== "ESRCH") throw err; }
    }
    let timer;
    try {
      await Promise.race([closed, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("The installed server did not finish stopping.")), 30_000);
      })]);
    } finally { clearTimeout(timer); }
  };
  try {
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      if (child.exitCode !== null || child.signalCode) throw new Error("Installed server exited: " + redacted(log));
      const response = await fetch(address + "/workspace-api/health/ready").catch(() => undefined);
      if (response?.ok && (await response.json()).ready) {
        if (sessionCookie) return stop;
        if (fresh) { await signIn(); return stop; }
        if (await setUp(log)) return stop;
      }
      await wait(200);
    }
    throw new Error("Installed server did not become ready: " + redacted(log));
  } catch (error) { await stop(); throw error; }
}

async function invoke(name, body) {
  const response = await fetch(address + "/workspace-api/capabilities/" + name, {
    method: "POST", headers: { "content-type": "application/json", origin: address, cookie: sessionCookie }, body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.status, 200, JSON.stringify(json));
  return json;
}

let stop;
try {
  // A fresh OIDC installation can name one administrator using just the installed package.
  const bootstrap = join(data, "oidc-bootstrap");
  const admin = (email) => promisify(execFile)(executable ? process.execPath : "npx",
    [...(executable ? [executable] : ["--yes", "@open-workspace/server"]), "admin", "first", email, "--data", bootstrap], {
      cwd: data, env: { ...process.env, WORKSPACE_AUTH: "oidc", WORKSPACE_DATABASE: "sqlite", WORKSPACE_DATABASE_URL: "" },
    });
  assert.match((await admin("first@example.com")).stdout, /verified by the provider/);
  await assert.rejects(admin("second@example.com"), error => /has an administrator already/.test(error.stderr));

  stop = await start();
  for (const entry of ["", "picker", "editor"]) {
    const page = await fetch(address + (entry ? "/embed/" + entry + "/" : "/"));
    assert.equal(page.status, 200);
    const html = await page.text();
    if (entry) assert.ok(html.includes('data-entry="' + entry + '"'), "Missing embedded " + entry + " page");
    const script = /<script\b[^>]*\bsrc=["']([^"']+\.js)["']/u.exec(html)?.[1];
    assert.ok(script, "The page must reference its built browser application.");
    const asset = await fetch(new URL(script, page.url));
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), /javascript/u);
    assert.ok((await asset.arrayBuffer()).byteLength > 0);
  }
  const file = await invoke("drive.folder.create", { name: "Installation acceptance" });
  const document = await invoke("office.document.create", { kind: "smartdoc", name: "Installed SDK", text: "# Installation proof" });
  assert.match(await invoke("office.doc.read", { id: document.id }), /Installation proof/u);
  const keyPath = join(data, "secret.key");
  const key = await readFile(keyPath);
  assert.equal(Buffer.from(key.toString().trim(), "base64").length, 32);
  if (process.platform !== "win32") assert.equal((await stat(keyPath)).mode & 0o077, 0);
  await stop();
  stop = await start();
  const saved = (await invoke("drive.file.list", {})).find(entry => entry.id === file.id);
  assert.equal(saved?.name, file.name);
  assert.deepEqual(await readFile(keyPath), key);
  await stop();
  // A new browser signs in with the account the set-up made, and finds what was kept.
  sessionCookie = undefined;
  stop = await start(true);
  assert.ok((await invoke("drive.file.list", {})).some(entry => entry.id === file.id));
  console.log("Node " + process.version + " installed server, page assets, Drive persistence and secret-key reuse passed.");
} catch (error) {
  // A check that fails once the server runs says no more than the request; what the server wrote says why.
  console.error("The installed server wrote:\n" + redacted(serverLog));
  throw error;
} finally {
  if (stop) await stop();
  await rm(data, { recursive: true, force: true });
}
