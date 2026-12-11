import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { verifySet } from "@open-workspace/server-core/operations/backup";
import { createJournal, directoryTarget, journalKey } from "@open-workspace/server-core/operations/journal";
import { restoreRepositoryContract } from "@open-workspace/server-core/operations/testing";
import { backUp, restore } from "./operations.ts";
import { openWorkspaceDatabase, type DatabaseKind } from "./open.ts";
import { openPostgres, type PostgresDatabase } from "./postgres/database.ts";
import { postgresRestores } from "./postgres/operations.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { sqliteRestores } from "./sqlite/operations.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";
import { openTestDatabase } from "./testing/sqlite.ts";

/*
 * Backups and restores on both databases (EN3; ENT-041, ENT-043, ENT-044): the store of restores keeps its contract, a
 * set is taken while the database is open, and a restore of it invalidates every session and every browser's approval
 * and bound credential, applies again the share taken back after the backup, and is recorded held.
 */

const directories: string[] = [];
const temporary = (name: string) => {
  const directory = mkdtempSync(join(tmpdir(), `workspace-${name}-`));
  directories.push(directory);
  return directory;
};
let server: TestPostgres;
const opened: PostgresDatabase[] = [];
before(async () => { server = await startTestPostgres(); });
after(async () => {
  for (const database of opened) await database.close();
  await server?.stop();
  for (const directory of directories) removeTestDirectory(directory);
});

restoreRepositoryContract("sqlite", () => sqliteRestores(openTestDatabase("workspace-restores-")));
restoreRepositoryContract("postgres", async () => {
  const database = await openPostgres(await server.database(), workspaceMigrations);
  opened.push(database);
  return postgresRestores(database);
});

/** Whether this machine's pg_dump can copy the test server: it must be of the server's version or newer. */
async function dumpable(url: string) {
  try {
    const tool = Number(/(\d+)/.exec(execFileSync("pg_dump", ["--version"], { encoding: "utf8" }).replace(/^\D+/, ""))?.[1]);
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    const version = Number((await client.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10_000;
    await client.end();
    return tool >= Math.floor(version);
  } catch {
    return false;
  }
}

for (const kind of ["sqlite", "postgres"] as const) {
  test(`${kind}: a backup taken while the database is open, restored held, with the share taken back after it gone again`, async (t) => {
    const source = { data: temporary("source"), url: kind === "postgres" ? await server.database() : undefined };
    const target = { data: temporary("target"), url: kind === "postgres" ? await server.database() : undefined };
    if (kind === "postgres" && !await dumpable(source.url!)) {
      t.skip("pg_dump of the server's version or newer is not installed here");
      return;
    }
    const journalDirectory = temporary("journal");
    const config = readConfig({
      WORKSPACE_DATA: source.data, WORKSPACE_DATABASE: kind, ...(source.url ? { WORKSPACE_DATABASE_URL: source.url } : {}), WORKSPACE_JOURNAL: journalDirectory,
    });
    const database = await openWorkspaceDatabase(kind as DatabaseKind, { directory: source.data, ...(source.url ? { url: source.url } : {}) });
    const now = Date.now();
    await database.accounts.putUser({ id: "ada", name: "Ada", email: "ada@example.com" }, now, true);
    await database.accounts.putUser({ id: "grace", name: "Grace", email: "grace@example.com" }, now, true);
    for (const user of ["ada", "grace"]) await database.organization.putMember("default", user, "member", "active", "test", now);
    await database.access.putGrant("default", { type: "drive.file", resource: "budget", subject: { kind: "user", id: "grace" }, role: "viewer", grantedBy: "ada", grantedAt: now });
    await database.accounts.putSession("a-session", "grace", now, now + 60_000);
    // Grace's browser, approved for a protected place, with a credential bound to its key (EN2).
    const browsers = database.accounts.browsers!;
    await browsers.putKey({ id: "grace-laptop", user: "grace", jwk: "{}", hardware: false, name: "Chrome", system: "Linux", createdAt: now, verifiedAt: now });
    await browsers.putApproval({ id: "approval-1", workspace: "default", user: "grace", key: "grace-laptop", place: { type: "drive.file", id: "finance" }, state: "approved", requestedAt: now, decidedBy: "ada", decidedAt: now, expiresAt: now + 86_400_000 });
    assert.equal(await browsers.claim("credential-hash", "dbsc-credential", now + 300_000, now, "grace-laptop"), true);
    // Ada's agent hosts one call and attends another (AX1): the first appointment is stopped after the backup.
    const appointment = (id: string, call: string) => ({ id, workspace: "default", place: { type: "rtc.call" as const, id: call }, role: "host" as const, agent: { kind: "personal" as const, id: "agent-ada", name: "Mochi", person: "ada" },
      appointedBy: "ada", free: [], ask: [], never: [], source: "consent" as const, startsAt: now, expiresAt: now + 86_400_000, revision: 1 });
    for (const [id, call] of [["hosting", "call-1"], ["standing", "call-2"]]) assert.equal(await database.apps.delegations!.add(appointment(id, call), now), true);
    mkdirSync(join(source.data, "blobs"), { recursive: true });
    writeFileSync(join(source.data, "blobs", "budget"), "Budget: 42");
    const key = journalKey(Buffer.alloc(32, 1));
    const journal = createJournal({ target: directoryTarget(journalDirectory), key });
    // An entry from before the backup: the backup holds what it did.
    journal.observe(envelope("authorization.access.changed", { type: "drive.file", resource: "old", subject: { kind: "user", id: "grace" }, removed: true }, "before"));
    await journal.flush();

    const set = join(temporary("sets"), "set");
    mkdirSync(join(config.data, "search-index", "v1"), { recursive: true });
    writeFileSync(join(config.data, "search-index", "v1", "segment"), "derived terms");
    const passphrase = "the customer's key, kept apart";
    const manifest = await backUp({ config, to: set, passphrase, journal: { target: journalDirectory, last: journal.last } });
    assert.equal(manifest.journal?.last?.seq, 1);
    assert.deepEqual((await verifySet(set, passphrase)).problems, []);
    assert.ok(manifest.parts.some((part) => part.path === "data/blobs/budget"));
    assert.ok(!manifest.parts.some(part => part.path.startsWith("data/search-index/")));
    assert.ok(manifest.parts.some((part) => part.role === "secret-key"));

    // After the backup: the share is taken back, and the journal keeps it.
    await database.access.removeGrant("default", "drive.file", "budget", { kind: "user", id: "grace" });
    journal.observe(envelope("authorization.access.changed", { type: "drive.file", resource: "budget", subject: { kind: "user", id: "grace" }, removed: true }, "after"));
    journal.audited({ id: "audit-after", workspace: "default", at: Date.now(), actor: { id: "ada", name: "Ada", kind: "person" }, channel: "http", capability: "drive.access.revoke", outcome: "done", requestId: "after" });
    journal.observe(envelope("authorization.access.changed", { type: "drive.file", resource: "not-in-backup", subject: { kind: "user", id: "grace" }, removed: true }, "later"));
    await database.apps.delegations!.end("hosting", { at: Date.now(), reason: "stopped", by: "ada" });
    journal.observe(envelope("identity.delegation.ended", { delegation: "hosting", place: { type: "rtc.call", id: "call-1" }, role: "host", agent: "agent-ada", reason: "stopped", by: "ada", revoked: true }, "stopped"));
    await journal.flush();
    await database.close();

    const report = await restore({
      from: set, passphrase, target: { database: kind, directory: target.data, ...(target.url ? { url: target.url } : {}) },
      journal: { lines: readFileSync(join(journalDirectory, "journal.jsonl"), "utf8").trim().split("\n"), key, source: journalDirectory },
      apart: { address: "https://drill.example.com" },
    });
    assert.equal(report.state, "held");
    assert.deepEqual(report.apart, { address: "https://drill.example.com" });
    assert.equal(report.journal.read, 4);
    assert.deepEqual(report.journal.problems, []);
    assert.deepEqual(report.applied.map((step) => step.type), ["authorization.access.changed", "audit", "identity.delegation.ended"]);
    assert.deepEqual(report.passedOver.map((step) => [step.type, step.seq]), [["authorization.access.changed", 4]]);
    assert.equal(report.invalidated.sessions, 1);
    assert.deepEqual([report.invalidated.browserApprovals, report.invalidated.browserCredentials], [1, 1]);
    assert.equal(readFileSync(join(target.data, "blobs", "budget"), "utf8"), "Budget: 42");
    assert.ok(existsSync(join(target.data, "secret.key")));

    const restored = await openWorkspaceDatabase(kind, { directory: target.data, ...(target.url ? { url: target.url } : {}) });
    try {
      assert.deepEqual(await restored.access.grants("default", "drive.file", ["budget"]), []);
      // The appointment stopped after the backup is ended again; the one that stood stands.
      const hosting = await restored.apps.delegations!.get("hosting");
      assert.deepEqual([hosting?.ended, hosting?.endedBy, (await restored.apps.delegations!.get("standing"))?.endedAt], ["stopped", "ada", undefined]);
      assert.equal(await restored.accounts.session("a-session", Date.now()), undefined);
      // The browser keeps its key, but asks for approval again; what was bound to its key is gone.
      assert.deepEqual((await restored.accounts.browsers!.approvals({ key: "grace-laptop" })).map((approval) => [approval.state, approval.decidedBy]), [["revoked", "restore"]]);
      assert.equal(await restored.accounts.browsers!.find("credential-hash", "dbsc-credential", Date.now()), undefined);
      assert.equal((await restored.accounts.browsers!.key("grace-laptop"))?.revokedAt, undefined);
      assert.equal((await restored.operations.restores.latest())?.id, report.id);
      assert.deepEqual((await restored.work.audit.list({ workspace: "default", limit: 10 })).map((record) => record.id), ["audit-after"]);
    } finally {
      await restored.close();
    }
    // Into a place that is not empty, a restore refuses.
    await assert.rejects(restore({ from: set, passphrase, target: { database: kind, directory: target.data, ...(target.url ? { url: target.url } : {}) } }), /not empty/);
  });
}

test("restore refuses crafted traversal paths in manifest without writing outside target roots", async () => {
  const source = temporary("traversal-src");
  const target = temporary("traversal-dst");
  const mailDst = temporary("traversal-mail");
  const set = join(temporary("traversal-set"), "set");
  const secret = Buffer.alloc(32, 9);
  const config = readConfig({ WORKSPACE_DATA: source, WORKSPACE_DATABASE: "sqlite", WORKSPACE_SECRET_KEY: secret.toString("base64") });
  const db = await openWorkspaceDatabase("sqlite", { directory: source });
  await db.close();
  const manifest = await backUp({ config, to: set });

  for (const evilPart of [
    { path: "mail-archive/../escaped.txt", role: "mail", bytes: 4, sha256: "0".repeat(64) },
    { path: "data/../escaped.txt", role: "originals", bytes: 4, sha256: "0".repeat(64) },
  ]) {
    const evilSet = join(temporary("traversal-evil"), "set");
    mkdirSync(evilSet, { recursive: true });
    writeFileSync(join(evilSet, "manifest.json"), JSON.stringify({ ...manifest, parts: [...manifest.parts, evilPart] }));
    writeFileSync(join(evilSet, "escaped.txt"), "evil");
    mkdirSync(join(evilSet, "database"), { recursive: true });
    writeFileSync(join(evilSet, "database", "workspace.sqlite"), readFileSync(join(set, "database", "workspace.sqlite")));
    const dst = join(target, evilPart.role);
    const mail = join(mailDst, evilPart.role);
    await assert.rejects(
      restore({ from: evilSet, target: { database: "sqlite", directory: dst }, secretKey: secret, mailArchiveDir: mail }),
      /unsafe path traversal/,
    );
    assert.equal(existsSync(join(target, "escaped.txt")), false);
    assert.equal(existsSync(join(mailDst, "escaped.txt")), false);
  }
});

function envelope(type: string, data: Record<string, unknown>, request: string) {
  return {
    specversion: "1.0" as const, id: `event-${request}`, source: "/workspaces/default/modules/authorization", type, subject: String(data.resource), time: new Date().toISOString(),
    datacontenttype: "application/json" as const, data, typeversion: 1, workspace: "default", module: "authorization", actorid: "ada", actorkind: "person", requestid: request, correlationid: request,
  };
}
