import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
  const args = executable ? [executable, "start", "--yes"] : ["--yes", "@universpace/ows", "start", "--yes"];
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
      const health = response?.ok && await response.json();
      if (health?.ready) {
        assert.ok(health.search, "Knowledge reports the local search backend.");
        if (health.search.state === "catching_up") { await wait(200); continue; }
        assert.equal(health.search.state, "active", "The platform binding must load without a local Rust installation.");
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

const checkChat = process.env.WORKSPACE_TEST_INSTALLED_CHAT === "1";
let chatAddress, chatRoom, chatMessage;
async function addChat(chatPort) {
  const args = ["add", "chat", "--data", data, "--port", String(chatPort)];
  if (process.env.WORKSPACE_TEST_TUWUNEL_ARCHIVE) args.push("--archive", process.env.WORKSPACE_TEST_TUWUNEL_ARCHIVE);
  await promisify(execFile)(executable ? process.execPath : "npx", executable ? [executable, ...args] : ["--yes", "@universpace/ows", ...args], { cwd: data, env: process.env });
}
const modelPackage = process.env.WORKSPACE_TEST_INSTALLED_LLM;
let modelAddress, modelKey, modelNode;
async function addModels(assets) {
  return promisify(execFile)(process.execPath,
    [executable, "add", "llm", "--data", data, "--port", new URL(modelAddress).port, "--package", modelPackage, "--assets", assets], { cwd: data });
}
async function model(path, body) {
  return fetch(modelAddress + "/v1/" + path, { method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + modelKey, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }) });
}
async function prepareModels() {
  const assets = process.env.WORKSPACE_TEST_LLM_ASSETS;
  assert.ok(executable && assets, "Set the installed server path and the two local GGUF weights.");
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
  const modelPort = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  modelAddress = "http://127.0.0.1:" + modelPort;
  // A failed offline selection leaves the host unenrolled and can be retried.
  await assert.rejects(addModels(data), error => /supported GGUF model/.test(error.stderr));
  const corrupted = await mkdtemp(join(data, "invalid-model-"));
  await writeFile(join(corrupted, "qwen2.5-0.5b-instruct-q4_k_m.gguf"), "invalid model");
  await assert.rejects(addModels(corrupted), error => /Incorrect model file size/.test(error.stderr));
  assert.deepEqual(await readdir(join(data, "services", "llm", "releases")), []);
  await assert.rejects(stat(join(data, "services", "llm", "cluster", "node.json")), { code: "ENOENT" });
  for (let attempt = 0; attempt < 2; attempt++) assert.match((await addModels(assets)).stdout, /installed and enrolled/);
  const partial = await mkdtemp(join(data, "embedding-only-"));
  const embedder = "nomic-embed-text-v1.5.Q4_K_M.gguf";
  await copyFile(join(assets, embedder), join(partial, embedder));
  await assert.rejects(addModels(partial), error => /installed llm for this version differs/.test(error.stderr));
}

let stop;
try {
  // A fresh OIDC installation can name one administrator using just the installed package.
  const bootstrap = join(data, "oidc-bootstrap");
  const admin = (email) => promisify(execFile)(executable ? process.execPath : "npx",
    [...(executable ? [executable] : ["--yes", "@universpace/ows"]), "admin", "first", email, "--data", bootstrap], {
      cwd: data, env: { ...process.env, WORKSPACE_AUTH: "oidc", WORKSPACE_DATABASE: "sqlite", WORKSPACE_DATABASE_URL: "" },
    });
  assert.match((await admin("first@example.com")).stdout, /verified by the provider/);
  await assert.rejects(admin("second@example.com"), error => /has an administrator already/.test(error.stderr));

  if (checkChat) {
    const listen = createServer();
    await new Promise(resolve => listen.listen(0, "127.0.0.1", resolve));
    const chatPort = listen.address().port;
    await new Promise(resolve => listen.close(resolve));
    chatAddress = "http://127.0.0.1:" + chatPort;
    await addChat(chatPort);
    await addChat(chatPort);
  }
  if (modelPackage) await prepareModels();
  stop = await start();
  if (modelPackage) {
    const nodes = (await invoke("workspace.cluster.get", {})).nodes.filter(node => node.roles.includes("llm"));
    assert.equal(nodes.length, 1);
    assert.deepEqual(nodes[0].roles, ["llm"]);
    modelNode = nodes[0].id;
    assert.deepEqual(await invoke("models.connection.list", {}), []);
    assert.equal((await fetch(modelAddress + "/v1/models")).status, 401);
    const keyPath = join(data, "services", "llm", "provider.key");
    if (process.platform !== "win32") assert.equal((await stat(keyPath)).mode & 0o077, 0);
    modelKey = (await readFile(keyPath, "utf8")).trim();
    const connection = await invoke("models.connection.create", { preset: "self-hosted", address: modelAddress + "/v1", key: modelKey });
    assert.equal(connection.private, true);
    assert.ok(!JSON.stringify(connection).includes(modelKey));
    const tested = await invoke("models.connection.test", { id: connection.id });
    assert.deepEqual([tested.ok, tested.models], [true, 2]);
    const listing = await model("models");
    assert.ok(listing.ok);
    assert.deepEqual((await listing.json()).data.map(model => model.id).sort(), ["nomic-embed-text-v1.5", "qwen2.5-0.5b-instruct"]);
    const answer = await model("chat/completions", { model: "qwen2.5-0.5b-instruct", temperature: 0, max_tokens: 30,
      messages: [{ role: "user", content: "Write exactly this color word: purple." }] });
    assert.ok(answer.ok);
    assert.match((await answer.json()).choices[0].message.content, /purple/i);
    const request = await model("chat/completions", { model: "qwen2.5-0.5b-instruct", temperature: 0, max_tokens: 100,
      messages: [{ role: "user", content: "Call the lookup_weekday function to look up the weekday for date 2026-01-09. Use the tool." }],
      tools: [{ type: "function", function: { name: "lookup_weekday", description: "Lookup the weekday of a date; always use this tool to look up dates.",
        parameters: { type: "object", properties: { date: { type: "string", minLength: 1, maxLength: 16 } }, required: ["date"], additionalProperties: false } } }] });
    assert.equal(request.status, 200);
    const [proposal] = (await request.json()).choices[0].message.tool_calls;
    assert.equal(proposal.function.name, "lookup_weekday");
    assert.match(JSON.parse(proposal.function.arguments).date, /^.{1,16}$/u);
  }
  if (checkChat) {
    assert.equal((await fetch(chatAddress + "/_matrix/client/versions")).status, 200);
    const logins = await (await fetch(chatAddress + "/_matrix/client/v3/login")).json();
    assert.ok(logins.flows.some(({ type }) => type === "org.matrix.login.jwt"));
    chatRoom = (await invoke("chat.conversation.self", {})).id;
    chatMessage = await invoke("chat.message.send", { conversation: chatRoom, text: "A retained message in the private homeserver" });
    assert.equal(chatMessage.text, "A retained message in the private homeserver");
  }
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
  if (modelPackage) {
    const vector = await model("embeddings", { model: "nomic-embed-text-v1.5", input: ["search_query: a cedar tree"] });
    assert.ok(vector.ok);
    const values = (await vector.json()).data[0].embedding;
    assert.equal(values.length, 768);
    assert.ok(values.every(Number.isFinite));
    await invoke("workspace.cluster.node.remove", { id: modelNode });
    const end = Date.now() + 30_000;
    let listening = true;
    while (listening && Date.now() < end) {
      listening = await fetch(modelAddress + "/v1/models", { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
      if (listening) await wait(200);
    }
    assert.equal(listening, false, "The removed model service must stop accepting requests.");
  }
  if (checkChat) {
    const timeline = await invoke("chat.message.list", { conversation: chatRoom });
    assert.deepEqual(timeline.messages.filter(message => message.id === chatMessage.id).map(message => message.text), [chatMessage.text]);
    const nodes = (await invoke("workspace.cluster.get", {})).nodes.filter(node => node.roles.length === 1 && node.roles[0] === "chat");
    assert.equal(nodes.length, 1);
    await invoke("workspace.cluster.node.remove", { id: nodes[0].id });
    const end = Date.now() + 30_000;
    let listening = true;
    while (listening && Date.now() < end) {
      listening = await fetch(chatAddress + "/_matrix/client/versions", { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
      if (listening) await wait(200);
    }
    assert.equal(listening, false, "The removed Chat node must stop serving Matrix.");
    assert.ok((await invoke("drive.file.list", {})).some(entry => entry.id === file.id));
    console.log("Private Chat installation, signed-in send, retained message after restart and independent node removal passed.");
  }
  await stop();
  // A new browser signs in with the account the set-up made, and finds what was kept.
  sessionCookie = undefined;
  stop = await start(true);
  assert.ok((await invoke("drive.file.list", {})).some(entry => entry.id === file.id));
  if (modelPackage) {
    await assert.rejects(model("models"));
    await stop();
    await addModels(process.env.WORKSPACE_TEST_LLM_ASSETS);
    stop = await start();
    assert.equal((await model("models")).status, 401, "A replacement enrollment must refuse the revoked key.");
    modelKey = (await readFile(join(data, "services", "llm", "provider.key"), "utf8")).trim();
    assert.equal((await model("models")).status, 200);
    console.log("Private offline model install, administrator opt-in, real completion, embeddings after restart, revocation and key rotation passed.");
  }
  console.log("Node " + process.version + " installed server, page assets, Drive persistence and secret-key reuse passed.");
} catch (error) {
  // A check that fails once the server runs says no more than the request; what the server wrote says why.
  console.error("The installed server wrote:\n" + redacted(serverLog));
  throw error;
} finally {
  if (stop) await stop();
  await rm(data, { recursive: true, force: true });
}
