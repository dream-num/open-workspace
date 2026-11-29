import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const registry = "ghcr.io/stalwartlabs/stalwart";
const index = "sha256:79ea09d25baad7e074d8df53db474571c5dc62621298e35e09e9cfd764333ed8";
const platform = "sha256:92f69d506e419e3d81e63383101e9e583bd8bb6893288d18ff641810196c890b";
const image = registry + "@" + platform;
const suffix = randomBytes(6).toString("hex");
const pg = "private-db-" + suffix, container = "private-mail-" + suffix;
const root = mkdtempSync(join(tmpdir(), "ows-oci-"));
const conf = join(root, "config");
mkdirSync(conf);
const adminSecret = randomBytes(32).toString("hex"), password = randomBytes(32).toString("hex");
const pgSecret = randomBytes(32).toString("hex");
const address = "reader@workspace.test";
const base = "http://127.0.0.1:18193";
const raw = "From: sender@workspace.test\r\nTo: reader@workspace.test\r\nSubject: Private container receipt\r\nMessage-ID: <" + suffix
  + "@workspace.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSaved in the disposable PostgreSQL mailbox.\r\n";
const core = "urn:ietf:params:jmap:core", mail = "urn:ietf:params:jmap:mail";
const run = (bin, args, input) => execFileSync(bin, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120000 });
const docker = (...args) => run("docker", args);
function stop(name) { const a = spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" }); return a.status; }
function call(path, { method = "GET", who = address, secret = password, content, type = "application/json" } = {}, redirects = 0) {
  const url = new URL(path, base);
  assert.equal(url.origin, base);
  const opts = [
    "url=" + JSON.stringify(url.href), "request=" + method,
    "header=" + JSON.stringify("Authorization: Basic " + Buffer.from(who + ":" + secret).toString("base64")),
    "header=" + JSON.stringify("Content-Type: " + type),
  ];
  if (content !== undefined) opts.push("data-binary=" + JSON.stringify(content));
  const out = run("docker", ["exec", "-i", container, "curl", "-sS", "--max-time", "3", "-K", "-", "-w", "\\n%{redirect_url}\\n%{http_code}"], opts.join("\n") + "\n");
  const end = out.lastIndexOf("\n");
  const location = out.lastIndexOf("\n", end - 1);
  const status = Number(out.slice(end + 1));
  if (method === "GET" && [301,302,307,308].includes(status)) {
    assert.ok(redirects < 2);
    const next = new URL(out.slice(location + 1, end), url);
    assert.equal(next.origin, base, "JMAP discovery remains on the private listener");
    return call(next, { method, who, secret, content, type }, redirects + 1);
  }
  return { status, body: out.slice(0, location) };
}
function jmap(calls, admin = false) {
  const res = call("/jmap/", { method: "POST", ...(admin && { who: "admin", secret: adminSecret }),
    content: JSON.stringify({ using: [core, admin ? "urn:stalwart:jmap" : mail], methodCalls: calls }) });
  assert.equal(res.status, 200);
  const { methodResponses } = JSON.parse(res.body);
  for (const [i, expected] of calls.entries()) {
    assert.equal(methodResponses[i][0], expected[0], "the named JMAP request succeeded");
    assert.equal(methodResponses[i][2], expected[2]);
  }
  return methodResponses.map(item => item[1]);
}
async function ready() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (docker("inspect", "-f", "{{.State.Running}}", container).trim() !== "true") throw new Error("Stalwart exited before authenticated JMAP was ready");
    try { const [r] = jmap([["x:Domain/get", { ids: null, properties: ["name"] }, "ready"]], true); if (Array.isArray(r.list)) return; } catch {}
    await wait(500);
  }
  throw new Error("Stalwart did not return an authenticated domain list within 60s");
}
async function start(recovery) {
  docker("run", "-d", "--name", container, "--network", "container:" + pg, "--mount", "type=bind,src=" + conf + ",dst=/etc/stalwart,readonly",
    "--env-file", join(root, "mail.env"), ...(recovery ? ["-e", "STALWART_RECOVERY_MODE=true", "-e", "STALWART_RECOVERY_MODE_BIND=127.0.0.1", "-e", "STALWART_RECOVERY_MODE_PORT=18193"] : []), image);
  await ready();
}
function proveMessage(accountId, id) {
  const [r] = jmap([["Email/get", { accountId, ids: [id], properties: ["id", "subject", "messageId", "bodyValues"], fetchTextBodyValues: true }, "proof"]]);
  assert.equal(r.list.length, 1);
  assert.equal(r.list[0].id, id);
  assert.equal(r.list[0].subject, "Private container receipt");
  assert.deepEqual(r.list[0].messageId, [suffix + "@workspace.test"]);
  assert.ok(Object.values(r.list[0].bodyValues).some(part => part.value.includes("Saved in the disposable PostgreSQL mailbox.")));
}
function session() {
  const response = call("/.well-known/jmap");
  assert.equal(response.status, 200);
  return JSON.parse(response.body);
}
try {
  const manifest = docker("buildx", "imagetools", "inspect", "--raw", registry + ":v1.2.0");
  const hash = "sha256:" + createHash("sha256").update(manifest).digest("hex");
  assert.equal(hash, index, "the official version tag still names the verified image index");
  assert.equal(JSON.parse(manifest).manifests.find(x => x.platform.os === "linux" && x.platform.architecture === "amd64").digest, platform);
  docker("pull", "--platform", "linux/amd64", image);
  console.log("Official Stalwart v1.2.0 manifest", index, "linux/amd64", platform);
  docker("pull", "postgres:16-bookworm");
  writeFileSync(join(root,"pg.env"), "POSTGRES_USER=fixture\nPOSTGRES_DB=provider\nPOSTGRES_PASSWORD=" + pgSecret + "\n", { mode: 0o600 });
  writeFileSync(join(root,"mail.env"), "STALWART_RECOVERY_ADMIN=admin:" + adminSecret + "\nSTALWART_HOSTNAME=localhost\nSTALWART_PUBLIC_URL=" + base + "\n", { mode: 0o600 });
  writeFileSync(join(conf,"password"), pgSecret, { mode: 0o400 });
  writeFileSync(join(conf,"config.json"), JSON.stringify({ "@type":"PostgreSql", host:"127.0.0.1", port:5432, database:"provider", authUsername:"fixture",
    authSecret: { "@type":"File", filePath:"/etc/stalwart/password" }, useTls:false }), { mode: 0o400 });
  const uid = docker("run","--rm","--network","none","--entrypoint","id",image,"-u").trim();
  assert.equal(uid, "2000");
  run("sudo",["chown","-R",uid + ":" + uid,conf]);
  docker("run","-d","--name",pg,"--network","none","--env-file",join(root,"pg.env"),"postgres:16-bookworm");
  const limit = Date.now() + 40000;
  while (Date.now() < limit) {
    if (spawnSync("docker",["exec",pg,"pg_isready","-h","127.0.0.1","-U","fixture","-d","provider"],{stdio:"ignore"}).status===0) break;
    await wait(500);
  }
  assert.equal(docker("inspect","-f","{{.HostConfig.NetworkMode}}",pg).trim(),"none");
  await start(true);
  const [listeners] = jmap([["x:NetworkListener/get",{ids:null},"listeners"]],true);
  const [listen] = jmap([["x:NetworkListener/set",{destroy:listeners.list.map(i=>i.id),create:{private:{name:"private",protocol:"http",bind:{"127.0.0.1:18193":true}}}},"listen"]],true);
  assert.ok(listen.created?.private);
  jmap([["x:MtaStageRcpt/set",{update:{singleton:{allowRelaying:{match:{},else:"false"}}}},"relay"]],true);
  const [domain] = jmap([["x:Domain/set",{create:{inside:{name:"workspace.test"}}},"domain"]],true);
  assert.ok(domain.created?.inside);
  const [created] = jmap([["x:Account/set",{create:{reader:{"@type":"User",name:"reader",domainId:domain.created.inside.id,credentials:{0:{"@type":"Password",secret:password}}}}},"user"]],true);
  assert.ok(created.created?.reader);
  docker("stop","--time","10",container); assert.equal(stop(container),0);
  await start(false);
  const s = session(), accountId = s.primaryAccounts[mail];
  const [folders] = jmap([["Mailbox/get",{accountId, ids:null,properties:["id","role"]},"folders"]]);
  const inbox = folders.list.find(entry=>entry.role==="inbox")?.id; assert.ok(inbox);
  const upload = call(s.uploadUrl.replace("{accountId}",accountId),{ method:"POST",type:"message/rfc822",content:raw });
  assert.ok([200, 201].includes(upload.status), "the private upload returns a successful JMAP blob response");
  const { accountId: owner, blobId, size } = JSON.parse(upload.body);
  assert.equal(owner, accountId);
  assert.equal(size, Buffer.byteLength(raw));
  assert.equal(typeof blobId, "string");
  assert.ok(blobId.length > 0);
  const [imported] = jmap([["Email/import",{accountId,emails:{first:{blobId,mailboxIds:{[inbox]:true}}}},"ingest"]]);
  const id=imported.created?.first?.id;
  assert.ok(id, "the uploaded RFC message was imported into the private Inbox: " + (imported.notCreated?.first?.type ?? "missing result"));
  proveMessage(accountId,id);
  console.log("The initial normal server authenticated the personal JMAP account and read back its exact imported message, header and body.");
  assert.equal(docker("port",container).trim(),"");
  const containerId = docker("inspect","-f","{{.Id}}",container).trim();
  docker("stop","--time","10",container); assert.equal(stop(container),0);
  await start(false);
  assert.notEqual(docker("inspect","-f","{{.Id}}",container).trim(),containerId);
  const recovered=session(); assert.equal(recovered.primaryAccounts[mail],accountId); proveMessage(accountId,id);
  assert.equal(call("/.well-known/jmap",{secret:randomBytes(28).toString("hex")}).status,401);
  const sql=docker("exec",pg,"psql","-U","fixture","-d","provider","-Atc","select count(*) from pg_tables where schemaname='public'").trim(); assert.ok(Number(sql)>0);
  console.log("Private authenticated JMAP reached the replacement Stalwart container, recovered the exact Inbox message ID, text and Message-ID, and refused an invalid credential. No port was published. PostgreSQL 16 held",sql,"application tables.");
} finally {
  stop(container); stop(pg);
  run("sudo",["rm","-rf","--",conf]);
  rmSync(root,{recursive:true,force:true});
}
