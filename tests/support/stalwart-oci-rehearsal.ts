import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const repository = "ghcr.io/stalwartlabs/stalwart";
const release = "v1.2.0";
const indexDigest = "sha256:79ea09d25baad7e074d8df53db474571c5dc62621298e35e09e9cfd764333ed8";
const linuxAmd64 = "sha256:92f69d506e419e3d81e63383101e9e583bd8bb6893288d18ff641810196c890b";
const image = repository + "@" + linuxAmd64;
const postgres = "postgres@sha256:d755a91aff87574a57060f86ecc0d55f83ccb51ceec6ec6f904c1210d018d998"; // 16-bookworm, linux/amd64
const id = randomBytes(8).toString("hex");
const databaseServer = "ows-pg-" + id;
const mailServer = "ows-mail-" + id;
const config = "ows-mail-config-" + id;
const root = mkdtempSync(join(tmpdir(), "ows-mail-container-"));
const secret = () => randomBytes(32).toString("hex");
const pgAdminPassword = secret(), mailDatabasePassword = secret(), workspaceDatabasePassword = secret();
const adminPassword = secret(), mailboxPassword = secret();
const mailbox = "reader@workspace.test";
const base = "http://127.0.0.1:18193";
const core = "urn:ietf:params:jmap:core", mail = "urn:ietf:params:jmap:mail";
const subject = "Private container receipt", body = "Saved in the disposable PostgreSQL mailbox.";
const raw = ["From: sender@workspace.test", "To: " + mailbox, "Subject: " + subject,
  "Message-ID: <" + id + "@workspace.test>", "Content-Type: text/plain; charset=utf-8", "", body, ""].join("\r\n");

function execute(args: string[], input?: string) {
  return spawnSync("docker", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });
}

function docker(args: string[], input?: string) {
  const result = execute(args, input);
  // Provisioning input can contain credentials. Never include subprocess diagnostics or input in errors.
  assert.equal(result.status, 0, "Docker " + args[0] + " must succeed");
  return result.stdout.trimEnd();
}

function pgAs(user: string, password: string, database: string, sql: string) {
  // The shell consumes only the credential line. psql reads the remaining SQL directly from its stdin.
  return execute(["exec", "-i", databaseServer, "sh", "-c",
    'IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -wXAtq -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$1" -d "$2"',
    "pg-session", user, database], password + "\n" + sql + "\n");
}

function query(user: string, password: string, database: string, sql: string) {
  const result = pgAs(user, password, database, sql);
  assert.equal(result.status, 0, "The authorized PostgreSQL connection and query succeed");
  return result.stdout.trim();
}

async function startPostgres() {
  const env = join(root, "database.env");
  writeFileSync(env, "POSTGRES_USER=bootstrap\nPOSTGRES_DB=postgres\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256\nPOSTGRES_PASSWORD=" + pgAdminPassword + "\n", { mode: 0o600 });
  docker(["run", "-d", "--platform", "linux/amd64", "--network", "none", "--name", databaseServer, "--env-file", env, postgres]);
  const end = Date.now() + 40_000;
  while (Date.now() < end) {
    if (pgAs("bootstrap", pgAdminPassword, "postgres", "SELECT 1").status === 0) break;
    await wait(500);
  }
  assert.equal(docker(["inspect", "-f", "{{.HostConfig.NetworkMode}}", databaseServer]), "none");
  query("bootstrap", pgAdminPassword, "postgres", [
    "CREATE ROLE mail_service LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '" + mailDatabasePassword + "';",
    "CREATE ROLE workspace_service LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '" + workspaceDatabasePassword + "';",
    "CREATE DATABASE mail_store OWNER mail_service;", "CREATE DATABASE workspace_store OWNER workspace_service;",
    "REVOKE ALL ON DATABASE mail_store, workspace_store, postgres, template1 FROM PUBLIC;",
  ].join("\n"));

  for (const [user, password, database, neighbor] of [
    ["mail_service", mailDatabasePassword, "mail_store", "workspace_store"],
    ["workspace_service", workspaceDatabasePassword, "workspace_store", "mail_store"],
  ]) {
    assert.equal(query(user, password, database, "SELECT current_user || '/' || current_database()"), user + "/" + database);
    assert.equal(query(user, password, database,
      "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = current_user"), "f");
    assert.equal(query(user, password, database,
      "SELECT datname FROM pg_database WHERE datallowconn AND has_database_privilege(current_user, oid, 'CONNECT') ORDER BY datname"), database);
    const denied = pgAs(user, password, neighbor, "SELECT 1");
    assert.notEqual(denied.status, 0);
    assert.ok(denied.stderr.includes('permission denied for database "' + neighbor + '"'), "The adjacent database explicitly denies this service login");
  }
  console.log("Independent non-superuser service logins can each connect only to their own database; both real adjacent connections were denied.");
}

function prepareConfig() {
  const uid = docker(["run", "--rm", "--network", "none", "--entrypoint", "id", image, "-u"]);
  assert.equal(uid, "2000");
  docker(["volume", "create", config]);
  const pg = { "@type": "PostgreSql", host: "127.0.0.1", port: 5432, database: "mail_store", authUsername: "mail_service",
    authSecret: { "@type": "File", filePath: "/etc/stalwart/password" }, useTls: false };
  // Only configuration crosses to a replacement container; its anonymous data volumes are always removed.
  for (const [name, value] of [["password", mailDatabasePassword], ["config.json", JSON.stringify(pg)]]) {
    docker(["run", "--rm", "-i", "--network", "none", "--user", "0", "--entrypoint", "sh",
      "--mount", "type=volume,src=" + config + ",dst=/etc/stalwart", image, "-c",
      'umask 077; cat > "/etc/stalwart/$1" && chown "$2:$2" "/etc/stalwart/$1" && chmod 0400 "/etc/stalwart/$1"',
      "private-config", name, uid], value);
  }
  writeFileSync(join(root, "mail.env"), "STALWART_RECOVERY_ADMIN=admin:" + adminPassword + "\nSTALWART_HOSTNAME=localhost\nSTALWART_PUBLIC_URL=" + base + "\n", { mode: 0o600 });
}

type Request = { method?: string; who?: string; password?: string; content?: string; type?: string };
function request(path: string | URL, options: Request = {}, redirects = 0): { status: number; body: string } {
  const { method = "GET", who = mailbox, password = mailboxPassword, content, type = "application/json" } = options;
  const url = new URL(path, base);
  assert.equal(url.origin, base);
  const settings = [
    "url=" + JSON.stringify(url.href), "request=" + method,
    "header=" + JSON.stringify("Authorization: Basic " + Buffer.from(who + ":" + password).toString("base64")),
    "header=" + JSON.stringify("Content-Type: " + type),
  ];
  if (content !== undefined) settings.push("data-binary=" + JSON.stringify(content));
  const output = docker(["exec", "-i", mailServer, "curl", "-sS", "--max-time", "3", "-K", "-", "-w", "\\n%{redirect_url}\\n%{http_code}"], settings.join("\n") + "\n");
  const end = output.lastIndexOf("\n"), location = output.lastIndexOf("\n", end - 1);
  const status = Number(output.slice(end + 1));
  if (method === "GET" && [301, 302, 307, 308].includes(status)) {
    assert.ok(redirects < 2);
    return request(new URL(output.slice(location + 1, end), url), options, redirects + 1);
  }
  return { status, body: output.slice(0, location) };
}

function jmap(method: string, args: object, admin = false) {
  const response = request("/jmap/", { method: "POST", ...(admin && { who: "admin", password: adminPassword }),
    content: JSON.stringify({ using: [core, admin ? "urn:stalwart:jmap" : mail], methodCalls: [[method, args, "proof"]] }) });
  assert.equal(response.status, 200);
  const { methodResponses } = JSON.parse(response.body);
  assert.equal(methodResponses.length, 1);
  const [[name, value, tag]] = methodResponses;
  assert.equal(name, method);
  assert.equal(tag, "proof");
  return value;
}

async function startStalwart(recovery = false) {
  const mode = recovery ? ["-e", "STALWART_RECOVERY_MODE=true", "-e", "STALWART_RECOVERY_MODE_BIND=127.0.0.1", "-e", "STALWART_RECOVERY_MODE_PORT=18193"] : [];
  docker(["run", "-d", "--platform", "linux/amd64", "--name", mailServer, "--network", "container:" + databaseServer,
    "--mount", "type=volume,src=" + config + ",dst=/etc/stalwart,readonly", "--env-file", join(root, "mail.env"), ...mode, image]);
  assert.equal(docker(["port", mailServer]), "");
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    assert.equal(docker(["inspect", "-f", "{{.State.Running}}", mailServer]), "true", "The native provider remains running");
    try {
      if (Array.isArray(jmap("x:Domain/get", { ids: null, properties: ["name"] }, true).list)) return;
    } catch { /* The private listener or authenticated provider database can still be opening. */ }
    await wait(500);
  }
  throw new Error("Stalwart did not return an authenticated domain list within 60s");
}

function removeStalwart() {
  docker(["stop", "--time", "10", mailServer]);
  docker(["rm", "-v", mailServer]);
}

function provision() {
  const listeners = jmap("x:NetworkListener/get", { ids: null }, true).list as { id: string }[];
  const listen = jmap("x:NetworkListener/set", { destroy: listeners.map(item => item.id),
    create: { private: { name: "private", protocol: "http", bind: { "127.0.0.1:18193": true } } } }, true);
  assert.ok(listen.created?.private);
  const policy = jmap("x:MtaStageRcpt/set", { update: { singleton: { allowRelaying: { match: {}, else: "false" } } } }, true);
  assert.ok(Object.hasOwn(policy.updated ?? {}, "singleton"));
  const domain = jmap("x:Domain/set", { create: { inside: { name: "workspace.test" } } }, true).created?.inside;
  assert.ok(domain?.id);
  const account = jmap("x:Account/set", { create: { reader: { "@type": "User", name: "reader", domainId: domain.id,
    credentials: { 0: { "@type": "Password", secret: mailboxPassword } } } } }, true);
  assert.ok(account.created?.reader);
}

function inbox() {
  const discovery = request("/.well-known/jmap");
  assert.equal(discovery.status, 200);
  const session = JSON.parse(discovery.body);
  const accountId: string = session.primaryAccounts[mail];
  const list = jmap("Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }).list as { id: string; role: string }[];
  const inboxId = list.find(item => item.role === "inbox")?.id;
  assert.ok(accountId && inboxId);
  return { accountId, inboxId, uploadUrl: (session.uploadUrl as string).replace("{accountId}", accountId) };
}

function verifyMessage(accountId: string, inboxId: string, messageId: string) {
  const { list } = jmap("Email/get", { accountId, ids: [messageId], properties: ["id", "mailboxIds", "subject", "messageId", "bodyValues"], fetchTextBodyValues: true });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, messageId);
  assert.deepEqual(list[0].mailboxIds, { [inboxId]: true });
  assert.equal(list[0].subject, subject);
  assert.deepEqual(list[0].messageId, [id + "@workspace.test"]);
  assert.ok(Object.values(list[0].bodyValues as Record<string, { value: string }>).some(part => part.value.trimEnd() === body));
}

try {
  const manifest = docker(["buildx", "imagetools", "inspect", "--raw", repository + ":" + release]);
  assert.equal("sha256:" + createHash("sha256").update(manifest).digest("hex"), indexDigest, "The official release tag still has its pinned image index");
  const entries = JSON.parse(manifest).manifests as { digest: string; platform: { os: string; architecture: string } }[];
  assert.equal(entries.find(entry => entry.platform.os === "linux" && entry.platform.architecture === "amd64")?.digest, linuxAmd64);
  docker(["pull", "--platform", "linux/amd64", image]);
  docker(["pull", "--platform", "linux/amd64", postgres]);
  console.log("Official Stalwart", release, "index", indexDigest, "linux/amd64", linuxAmd64);
  await startPostgres();
  prepareConfig();
  await startStalwart(true);
  provision();
  removeStalwart();

  await startStalwart();
  const first = inbox();
  const upload = request(first.uploadUrl, { method: "POST", type: "message/rfc822", content: raw });
  assert.ok([200, 201].includes(upload.status));
  const { accountId, blobId, size } = JSON.parse(upload.body);
  assert.equal(accountId, first.accountId);
  assert.equal(size, Buffer.byteLength(raw));
  assert.ok(typeof blobId === "string" && blobId.length > 0);
  const imported = jmap("Email/import", { accountId, emails: { first: { blobId, mailboxIds: { [first.inboxId]: true } } } });
  const messageId = imported.created?.first?.id;
  assert.ok(messageId, "The uploaded message was imported into the private Inbox");
  verifyMessage(accountId, first.inboxId, messageId);
  const original = docker(["inspect", "-f", "{{.Id}}", mailServer]);
  removeStalwart();

  await startStalwart();
  assert.notEqual(docker(["inspect", "-f", "{{.Id}}", mailServer]), original);
  const restored = inbox();
  assert.equal(restored.accountId, accountId);
  assert.equal(restored.inboxId, first.inboxId);
  verifyMessage(restored.accountId, restored.inboxId, messageId);
  assert.equal(request("/.well-known/jmap", { password: secret() }).status, 401);
  const countTables = "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'";
  const tables = Number(query("mail_service", mailDatabasePassword, "mail_store", countTables));
  assert.ok(tables > 0);
  assert.equal(query("workspace_service", workspaceDatabasePassword, "workspace_store", countTables), "0");
  console.log("A replacement Stalwart reused its PostgreSQL-only mailbox and returned the exact Inbox, message ID, subject, Message-ID and text. Incorrect mailbox credentials were refused. No ports were published.", tables, "mail tables and zero workspace tables.");
} finally {
  for (const name of [mailServer, databaseServer]) execute(["rm", "-f", "-v", name]);
  execute(["volume", "rm", config]);
  rmSync(root, { recursive: true, force: true });
}
