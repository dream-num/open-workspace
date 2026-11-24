import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const executable = process.argv[2] && resolve(process.argv[2]);
const data = await mkdtemp(join(tmpdir(), "workspace-install-"));
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const address = "http://127.0.0.1:" + port;

let sessionCookie;
/** The running server's output, shown when a check after its start fails. */
let serverLog = "";
const redacted = text => text.replace(/#[A-Za-z0-9_-]{43}/gu, "#[redacted]");

async function start(recover = false) {
  const command = executable ? process.execPath : "npx";
  const args = executable ? [executable] : ["--yes", "@open-workspace/server"];
  if (recover) args.push("start", "--login-link");
  const child = spawn(command, args, {
    cwd: data, env: { ...process.env, WORKSPACE_DATA: data, PORT: String(port), ...(recover && { WORKSPACE_AUTH: "local" }) },
    detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const pipe of [child.stdout, child.stderr]) pipe.on("data", part => { log = (log + part).slice(-16000); serverLog = log; });
  const ended = new Promise(resolve => child.once("exit", resolve));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") child.kill(); else process.kill(-child.pid, "SIGTERM");
    }
    await ended;
  };
  try {
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      if (child.exitCode !== null || child.signalCode) throw new Error("Installed server exited: " + log.replace(/#[A-Za-z0-9_-]{43}/gu, "#[redacted]"));
      const response = await fetch(address + "/workspace-api/health/ready").catch(() => undefined);
      if (response?.ok && (await response.json()).ready) {
        if (sessionCookie && !recover) return stop;
        const match = (recover ? /Local administrator sign-in: (http:\/\/[^\s]+)/u : /Set up the first administrator: (http:\/\/[^\s]+)/u).exec(log);
        if (match) {
          const link = new URL(match[1]);
          assert.equal(link.origin, address);
          const token = link.hash.slice(1);
          async function redeem() {
            return fetch(address + link.pathname, { method: "POST", headers: { origin: address, "content-type": "application/json" }, body: JSON.stringify({ token }) });
          }
          const accepted = await redeem();
          assert.equal(accepted.status, 204);
          sessionCookie = accepted.headers.get("set-cookie")?.split(";")[0];
          assert.ok(sessionCookie);
          assert.equal((await redeem()).status, 410);
          return stop;
        }
      }
      await wait(200);
    }
    throw new Error("Installed server did not become ready: " + log.replace(/#[A-Za-z0-9_-]{43}/gu, "#[redacted]"));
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
