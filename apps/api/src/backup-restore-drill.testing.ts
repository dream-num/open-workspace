import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deserialize, serialize } from "node:v8";
import Database from "libsql";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import type { RestoreReport } from "@open-workspace/core/operations";
import { JOURNAL_FILE } from "@open-workspace/server-core/operations/journal";
import { accountsServer, type Headers } from "./testing.ts";

const execFileAsync = promisify(execFile);
const cliMain = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

const [, , stage, work] = process.argv;
const baseEnv: Record<string, string> = JSON.parse(readFileSync(0, "utf8"));
const dataDir = baseEnv.WORKSPACE_DATA;
const mailDir = baseEnv.WORKSPACE_MAIL_BACKUP_DIR;
const journalDir = baseEnv.WORKSPACE_JOURNAL;
const mailArchiveDbPath = join(mailDir, "stalwart-archive.sqlite3");
const backupDir = join(work, "backup-set");
const keyFile = join(work, "backup.key");
const evidence = join(work, "before-wipe.bin");

async function runCli(args: string[], env: Record<string, string>, expectCode = 0): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", cliMain, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SystemRoot: process.env.SystemRoot,
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
        ...env,
      },
      encoding: "utf8",
    });
    assert.equal(0, expectCode, `Expected exit code ${expectCode}, got 0.\nstdout: ${stdout}\nstderr: ${stderr}`);
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    const code = typeof err.code === "number" ? err.code : 1;
    assert.equal(code, expectCode, `CLI exited with ${code} (expected ${expectCode}).\nstdout: ${err.stdout ?? ""}\nstderr: ${err.stderr ?? ""}`);
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code };
  }
}

async function until<T>(probe: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting after ${timeout} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function signIn(server: Awaited<ReturnType<typeof accountsServer>>, user: string): Promise<Headers> {
  const token = randomBytes(16).toString("hex");
  const now = Date.now();
  await server.database.accounts.putSession(sha256(token), user, now, now + 120_000);
  return { cookie: `ow_session=${token}`, origin: "http://127.0.0.1:4999" };
}

async function uploadFile(server: Awaited<ReturnType<typeof accountsServer>>, who: Headers, name: string, mediaType: string, content: Buffer) {
  const created = await server.call("POST", routes.files, { kind: "upload", name, parentId: null, mediaType, size: content.length }, who);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const put = await server.call("PUT", routes.fileBytes(created.body.id), content, { ...who, "content-type": "application/octet-stream" });
  assert.equal(put.status, 200);
  return created.body as FileView;
}

async function readFileHash(server: Awaited<ReturnType<typeof accountsServer>>, id: string, who: Headers): Promise<string> {
  const response = await server.server.app.inject({ method: "GET", url: routes.fileContent(id), headers: who });
  assert.equal(response.statusCode, 200, `Expected 200 reading ${id}, got ${response.statusCode}`);
  return sha256(response.rawPayload);
}

async function failingHealthServer(context: TestContext) {
  const server = createServer((_request, response) => {
    response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ready: false, reason: "simulated post-upgrade failure" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/workspace-api/health/ready`;
}

function readMailArchiveSqliteRows(dbPath: string): { id: string; subject: string; body_sha: string }[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare("SELECT id, subject, body_sha FROM archived_messages ORDER BY id").all() as { id: string; subject: string; body_sha: string }[];
  } finally {
    db.close();
  }
}

async function readOrganizationSetting(server: Awaited<ReturnType<typeof accountsServer>>, who: Headers, key: string): Promise<unknown> {
  const response = await server.capability("admin.setting.list", { scope: "organization" }, who);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const list = response.body as { key: string; effective: { value: unknown } }[];
  const found = list.find((item) => item.key === key);
  assert.ok(found, `Setting ${key} not found in admin.setting.list`);
  return found.effective.value;
}

async function backup(context: TestContext) {
  // Seed configured external Stalwart mail archive directory (SQLite mail store + raw EML + binary attachment).
  mkdirSync(join(mailDir, "messages"), { recursive: true });
  mkdirSync(join(mailDir, "attachments"), { recursive: true });
  const emlBytes = Buffer.from("From: ada@company.test\r\nTo: grace@company.test\r\nSubject: Q4 Budget\r\n\r\nAttached is the signed Q4 budget.\r\n");
  const attachmentBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x50, 0x34, 0x34, 0xff, 0x00, 0xfe]);
  writeFileSync(join(mailDir, "messages", "msg-001.eml"), emlBytes);
  writeFileSync(join(mailDir, "attachments", "budget-q4.bin"), attachmentBytes);

  const liveMailDb = new Database(mailArchiveDbPath);
  context.after(() => { try { liveMailDb.close(); } catch { /* already closed */ } });
  liveMailDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE archived_messages (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body_sha TEXT NOT NULL);");
  liveMailDb.prepare("INSERT INTO archived_messages (id, subject, body_sha) VALUES (?, ?, ?)").run("msg-001", "Q4 Budget", sha256(emlBytes));
  liveMailDb.prepare("INSERT INTO archived_messages (id, subject, body_sha) VALUES (?, ?, ?)").run("msg-002", "Board Pack", sha256(attachmentBytes));
  // Keep liveMailDb open during online backup to prove online VACUUM INTO consistency.

  // 1. Start running workspace and populate users, Drive blobs, mail DB records, and organization settings.
  const live = await accountsServer(context, baseEnv);
  const ada = await live.person("ada", "owner");
  const grace = await live.person("grace", "member");
  await live.person("lin", "member");
  await live.database.accounts.addAdministrator("ada@example.com", Date.now());
  await live.database.accounts.claimAdministrator("ada@example.com", "ada");

  const planBytes = Buffer.from("Open Workspace 2027 operational plan — byte-verified.");
  const confidentialBytes = Buffer.from([0x00, 0x11, 0x22, 0x33, 0x7f, 0x80, 0xfe, 0xff, ...Buffer.from("confidential-revoked-after-backup")]);
  const privateBytes = Buffer.from("Ada private engineering notes.");

  const planFile = await uploadFile(live, ada, "Plan-2027.txt", "text/plain", planBytes);
  const confidentialFile = await uploadFile(live, ada, "Confidential.bin", "application/octet-stream", confidentialBytes);
  const privateFile = await uploadFile(live, ada, "Private-Notes.txt", "text/plain", privateBytes);

  assert.equal((await live.capability("drive.access.grant", { id: planFile.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
  assert.equal((await live.capability("drive.access.grant", { id: confidentialFile.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);

  // Populate workspace mail metadata (bindings, shared mailbox, members, sends, deliveries).
  const seededAt = Date.now();
  await live.database.mail.putBinding({ workspace: "default", user: "ada", address: "ada@company.test", provider: "stalwart", state: "active", createdAt: seededAt });
  await live.database.mail.putBinding({ workspace: "default", user: "grace", address: "grace@company.test", provider: "stalwart", state: "active", createdAt: seededAt });
  await live.database.mail.addSharedMailbox({ workspace: "default", address: "support@company.test", name: "Support Desk", provider: "stalwart", createdBy: "ada", createdAt: seededAt });
  await live.database.mail.putMember({ workspace: "default", address: "support@company.test", user: "ada", read: true, sendAs: true, manage: true, updatedAt: seededAt });
  await live.database.mail.putMember({ workspace: "default", address: "support@company.test", user: "grace", read: true, sendAs: false, manage: false, updatedAt: seededAt });
  await live.database.mail.addSend({
    workspace: "default", id: "send-001", user: "ada", mailbox: "ada@company.test", from: "ada@company.test",
    messageId: "<msg-001@company.test>", kind: "new", fingerprint: "fp-msg-001", state: "submitted",
    outcome: {
      send: "send-001",
      messageId: "<msg-001@company.test>",
      submission: "prov-001",
      state: "submitted",
      recipients: [{ address: "grace@company.test", state: "accepted", status: "delivered" }],
    },
    createdAt: seededAt, updatedAt: seededAt,
  });
  await live.database.mail.putDelivery({
    workspace: "default", send: "send-001", recipient: "grace@company.test", status: "delivered",
    attempts: 1, firstAt: seededAt, updatedAt: seededAt,
  });
  await live.database.mail.putDelivery({
    workspace: "default", send: "send-001", recipient: "missing@company.test", status: "bounced",
    reason: "550 5.1.1 user unknown", attempts: 1, firstAt: seededAt, updatedAt: seededAt,
  });

  // Configure organization settings.
  assert.equal((await live.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await live.capability("admin.setting.change", { key: "workspace.brand.name", value: "Acme Drill Corp", expectedVersion: 0 }, ada)).status, 200);

  // Capture pre-wipe snapshot for byte-for-byte comparison after wipe & restore.
  const preWipeSnapshot = {
    users: (await live.database.organization.members("default"))
      .map((m) => ({ userId: m.userId, name: m.name, email: m.email, role: m.role, state: m.state }))
      .sort((a, b) => a.userId.localeCompare(b.userId)),
    hasUsers: {
      ada: await live.database.accounts.hasUser("ada"),
      grace: await live.database.accounts.hasUser("grace"),
      lin: await live.database.accounts.hasUser("lin"),
    },
    fileHashes: {
      plan: await readFileHash(live, planFile.id, ada),
      confidential: await readFileHash(live, confidentialFile.id, ada),
      privateNotes: await readFileHash(live, privateFile.id, ada),
    },
    mailBindings: (await live.database.mail.bindings("default")).map((b) => ({ user: b.user, address: b.address, provider: b.provider, state: b.state })),
    sharedMailboxes: (await live.database.mail.sharedMailboxes("default")).map((s) => ({ address: s.address, name: s.name, provider: s.provider })),
    sharedMembers: (await live.database.mail.members("default", "support@company.test"))
      .map((m) => ({ user: m.user, read: m.read, sendAs: m.sendAs, manage: m.manage }))
      .sort((a, b) => a.user.localeCompare(b.user)),
    mailSend: await live.database.mail.send("default", "send-001"),
    mailDeliveries: (await live.database.mail.deliveries("default", "send-001")).sort((a, b) => a.recipient.localeCompare(b.recipient)),
    mailArchiveHashes: {
      eml: sha256(emlBytes),
      attachment: sha256(attachmentBytes),
    },
    mailArchiveRows: readMailArchiveSqliteRows(mailArchiveDbPath),
    settings: {
      mcpAdministration: await readOrganizationSetting(live, ada, "workspace.mcpAdministration"),
      brandName: await readOrganizationSetting(live, ada, "workspace.brand.name"),
    },
  };
  assert.equal(preWipeSnapshot.fileHashes.plan, sha256(planBytes));
  assert.equal(preWipeSnapshot.fileHashes.confidential, sha256(confidentialBytes));
  assert.equal(preWipeSnapshot.fileHashes.privateNotes, sha256(privateBytes));

  // 2. Take an online encrypted backup WHILE the server and mail SQLite DB are running, then run `backup verify`.
  const backupRun = await runCli(["backup", "--to", backupDir, "--key-file", keyFile, "--mail-dir", mailDir], baseEnv);
  const backupSummary = JSON.parse(backupRun.stdout) as { id: string; encrypted: boolean; mailArchive: boolean; parts: number };
  assert.deepEqual([backupSummary.encrypted, backupSummary.mailArchive], [true, true]);
  assert.ok(backupSummary.parts >= 5);

  const verifyRun = await runCli(["backup", "verify", backupDir, "--key-file", keyFile], baseEnv);
  const verifySummary = JSON.parse(verifyRun.stdout) as { ok: boolean; encrypted: boolean; opened: boolean; problems: string[] };
  assert.deepEqual([verifySummary.ok, verifySummary.encrypted, verifySummary.opened, verifySummary.problems], [true, true, true, []]);

  // 3. Post-backup revocation (Grace loses access to Confidential.bin; external journal records it).
  assert.equal((await live.capability("drive.access.revoke", { id: confidentialFile.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
  const journalLines = await until(
    () => existsSync(join(journalDir, JOURNAL_FILE)) ? readFileSync(join(journalDir, JOURNAL_FILE), "utf8").trim().split("\n") : [],
    (lines) => lines.length >= 2,
  );
  assert.deepEqual(journalLines.map((line) => JSON.parse(line).kind), ["revocation", "audit"]);
  return { planFile, confidentialFile, privateFile, grace, preWipeSnapshot };
}

type BeforeWipe = Awaited<ReturnType<typeof backup>>;

async function restore(context: TestContext, { planFile, confidentialFile, privateFile, grace, preWipeSnapshot }: BeforeWipe) {
  // 5. Restore from the encrypted backup (replaying external revocations).
  const restoreRun = await runCli(["restore", backupDir, "--key-file", keyFile, "--mail-dir", mailDir], baseEnv);
  const restoreReport = JSON.parse(restoreRun.stdout) as RestoreReport;
  assert.equal(restoreReport.state, "held");
  assert.deepEqual(restoreReport.journal.problems, []);
  assert.deepEqual(restoreReport.applied.map((step) => step.type), ["authorization.access.changed", "audit"]);

  // Start workspace on restored state, verify hold & session invalidation, then release hold.
  const restored = await accountsServer(context, baseEnv);
  assert.equal((await restored.call("GET", routes.session, undefined, grace)).body.principal, null, "pre-wipe session is invalidated");
  const adaRestored = await signIn(restored, "ada");
  const graceRestored = await signIn(restored, "grace");
  assert.equal((await restored.call("GET", routes.session, undefined, graceRestored)).body.principal, null, "non-admin blocked while held");
  assert.equal((await restored.capability("workspace.restore.release", { id: restoreReport.id }, adaRestored)).status, 200);

  // 6. Compare every user, file hash, mail record/attachment, setting, and revocation byte-for-byte!
  const postRestoreSnapshot = {
    users: (await restored.database.organization.members("default"))
      .map((m) => ({ userId: m.userId, name: m.name, email: m.email, role: m.role, state: m.state }))
      .sort((a, b) => a.userId.localeCompare(b.userId)),
    hasUsers: {
      ada: await restored.database.accounts.hasUser("ada"),
      grace: await restored.database.accounts.hasUser("grace"),
      lin: await restored.database.accounts.hasUser("lin"),
    },
    fileHashes: {
      plan: await readFileHash(restored, planFile.id, adaRestored),
      confidential: await readFileHash(restored, confidentialFile.id, adaRestored),
      privateNotes: await readFileHash(restored, privateFile.id, adaRestored),
    },
    mailBindings: (await restored.database.mail.bindings("default")).map((b) => ({ user: b.user, address: b.address, provider: b.provider, state: b.state })),
    sharedMailboxes: (await restored.database.mail.sharedMailboxes("default")).map((s) => ({ address: s.address, name: s.name, provider: s.provider })),
    sharedMembers: (await restored.database.mail.members("default", "support@company.test"))
      .map((m) => ({ user: m.user, read: m.read, sendAs: m.sendAs, manage: m.manage }))
      .sort((a, b) => a.user.localeCompare(b.user)),
    mailSend: await restored.database.mail.send("default", "send-001"),
    mailDeliveries: (await restored.database.mail.deliveries("default", "send-001")).sort((a, b) => a.recipient.localeCompare(b.recipient)),
    mailArchiveHashes: {
      eml: sha256(readFileSync(join(mailDir, "messages", "msg-001.eml"))),
      attachment: sha256(readFileSync(join(mailDir, "attachments", "budget-q4.bin"))),
    },
    mailArchiveRows: readMailArchiveSqliteRows(mailArchiveDbPath),
    settings: {
      mcpAdministration: await readOrganizationSetting(restored, adaRestored, "workspace.mcpAdministration"),
      brandName: await readOrganizationSetting(restored, adaRestored, "workspace.brand.name"),
    },
  };
  assert.deepEqual(postRestoreSnapshot, preWipeSnapshot);

  // Revocation replay verified: Grace still reads Plan-2027.txt, cannot read Confidential.bin or Private-Notes.txt.
  assert.equal(await readFileHash(restored, planFile.id, graceRestored), preWipeSnapshot.fileHashes.plan);
  assert.notEqual((await restored.call("GET", routes.fileContent(confidentialFile.id), undefined, graceRestored)).status, 200);
  assert.notEqual((await restored.call("GET", routes.fileContent(privateFile.id), undefined, graceRestored)).status, 200);
}

async function upgrade(context: TestContext, { planFile, confidentialFile, privateFile, preWipeSnapshot }: BeforeWipe) {
  const upgradeBackupRoot = join(work, "upgrades");
  // 7. Exercise `ows upgrade` with a simulated DB + blob + mail mutation + failed post-upgrade health check -> automatic rollback!
  const badHealthUrl = await failingHealthServer(context);
  const corruptScript = join(work, "mutate-on-upgrade.mjs");
  writeFileSync(
    corruptScript,
    `import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const blobsDir = join(process.env.WORKSPACE_DATA, "blobs");
for (const entry of readdirSync(blobsDir)) writeFileSync(join(blobsDir, entry), "CORRUPTED-UPGRADE-BLOB");
writeFileSync(join(process.env.WORKSPACE_MAIL_BACKUP_DIR, "attachments", "budget-q4.bin"), "CORRUPTED-UPGRADE-MAIL");
if (process.env.WORKSPACE_DATABASE === "postgres") {
  const { default: pg } = await import(${JSON.stringify(import.meta.resolve("pg"))});
  const client = new pg.Client({ connectionString: process.env.WORKSPACE_DATABASE_URL });
  await client.connect();
  try {
    await client.query("UPDATE config_values SET value = '\\"CORRUPTED-CORP\\"' WHERE key = 'workspace.brand.name'");
  } finally {
    await client.end();
  }
} else {
  const { default: Database } = await import(${JSON.stringify(import.meta.resolve("libsql"))});
  const db = new Database(join(process.env.WORKSPACE_DATA, "workspace.sqlite"));
  try {
    db.prepare("UPDATE config_values SET value = ? WHERE key = ?").run('"CORRUPTED-CORP"', "workspace.brand.name");
  } finally {
    db.close();
  }
}
`,
  );

  const failedUpgrade = await runCli(
    [
      "upgrade",
      "--data", dataDir,
      "--backup-dir", upgradeBackupRoot,
      "--key-file", keyFile,
      "--mail-dir", mailDir,
      "--from-version", "1.0.0",
      "--to-version", "1.1.0",
      "--apply-command", `"${process.execPath}" "${corruptScript}"`,
      "--health-url", badHealthUrl,
      "--json",
    ],
    baseEnv,
    1,
  );
  const upgradeReport = JSON.parse(failedUpgrade.stdout) as {
    ok: boolean;
    status: string;
    error?: string;
    rollback?: { ok: boolean; restoreId?: string; verifiedRestoredFiles: number };
  };
  assert.equal(upgradeReport.ok, false);
  assert.equal(upgradeReport.status, "rolled_back", failedUpgrade.stdout);
  assert.equal(upgradeReport.error, "Post-upgrade health check failed: Health endpoint returned HTTP 503.");
  assert.equal(upgradeReport.rollback?.ok, true);
  assert.ok(upgradeReport.rollback?.restoreId);
  assert.ok((upgradeReport.rollback?.verifiedRestoredFiles ?? 0) >= 3);

  // Re-open workspace after automatic rollback and confirm every file hash, mail attachment, setting, and revocation is intact!
  const rolledBack = await accountsServer(context, baseEnv);
  const adaAfterRollback = await signIn(rolledBack, "ada");
  const graceAfterRollback = await signIn(rolledBack, "grace");
  assert.equal((await rolledBack.capability("workspace.restore.release", { id: upgradeReport.rollback!.restoreId! }, adaAfterRollback)).status, 200);

  assert.equal(await readFileHash(rolledBack, planFile.id, adaAfterRollback), preWipeSnapshot.fileHashes.plan);
  assert.equal(await readFileHash(rolledBack, confidentialFile.id, adaAfterRollback), preWipeSnapshot.fileHashes.confidential);
  assert.equal(await readFileHash(rolledBack, privateFile.id, adaAfterRollback), preWipeSnapshot.fileHashes.privateNotes);
  assert.equal(sha256(readFileSync(join(mailDir, "attachments", "budget-q4.bin"))), preWipeSnapshot.mailArchiveHashes.attachment);
  assert.deepEqual(readMailArchiveSqliteRows(mailArchiveDbPath), preWipeSnapshot.mailArchiveRows);
  assert.equal(await readOrganizationSetting(rolledBack, adaAfterRollback, "workspace.brand.name"), "Acme Drill Corp");
  assert.notEqual((await rolledBack.call("GET", routes.fileContent(confidentialFile.id), undefined, graceAfterRollback)).status, 200);
  assert.equal(await readFileHash(rolledBack, planFile.id, graceAfterRollback), preWipeSnapshot.fileHashes.plan);
}

test(`backup drill: ${stage}`, async context => {
  switch (stage) {
    case "backup":
      writeFileSync(evidence, serialize(await backup(context)), { mode: 0o600 });
      break;
    case "restore":
      await restore(context, deserialize(readFileSync(evidence)));
      break;
    case "upgrade":
      await upgrade(context, deserialize(readFileSync(evidence)));
      break;
    default:
      throw new Error("Unknown backup drill stage: " + stage);
  }
});
