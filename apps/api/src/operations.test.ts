import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { after, test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import type { PersonAccessExplanation, RestoreReport } from "@open-workspace/core/operations";
import { backUp, restore } from "@open-workspace/database/operations";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { verifySet } from "@open-workspace/server-core/operations/backup";
import { createJournal, directoryTarget, JOURNAL_FILE, journalKey } from "@open-workspace/server-core/operations/journal";
import { accountsServer, suiteDirectories, type Headers } from "./testing.ts";

/*
 * Operations the customer's IT runs alone (EN3), through the server as it is put together, on SQLite and PostgreSQL.
 *
 * EAT-06: a share taken back after the last backup, then that backup restored. After the restore the share stays
 *         revoked, every session asks to sign in, nothing changes and no delivery goes out until an administrator
 *         releases the hold; then the delivery that waited goes out.
 * ENT-042: the revocation and the audit record of its call are in the journal outside the machine, as they happen.
 * ENT-045: why a person can or cannot open, change, download or share a file, over HTTP and, where the organization
 *          opened administration to apps, over MCP.
 */

type Engine = "sqlite" | "postgres";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = randomBytes(32).toString("base64");
const passphrase = "the customer's own key, kept apart";

const temporary = suiteDirectories("workspace-operations-");

/** A receiver of outside deliveries on this machine, which WORKSPACE_TESTING lets the server reach. */
async function receiver(context: TestContext) {
  const received: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => { received.push(body); response.writeHead(204).end(); });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => { server.closeAllConnections(); server.close(); });
  return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook` };
}

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// One PostgreSQL for the file, stopped after every server of every test has closed: stopping it drops its databases.
let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
after(async () => { await postgres?.stop(); });
async function database(_context: TestContext, engine: Engine): Promise<Record<string, string>> {
  if (engine === "sqlite") return {};
  postgres ??= await startTestPostgres();
  return { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() };
}

async function upload(server: Awaited<ReturnType<typeof accountsServer>>, who: Headers, name: string, text: string) {
  const made = await server.call("POST", routes.files, { kind: "upload", name, parentId: null, mediaType: "text/plain", size: Buffer.byteLength(text) }, who);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await server.call("PUT", routes.fileBytes(made.body.id), text, { ...who, "content-type": "application/octet-stream" })).status, 200);
  return made.body as FileView;
}

/** Whether this machine's pg_dump can copy the database at `url`: it must be of the server's version or newer. */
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

/** A session for someone the database already holds, as signing in leaves it. */
async function signIn(server: Awaited<ReturnType<typeof accountsServer>>, user: string) {
  const token = randomBytes(16).toString("hex");
  const now = Date.now();
  await server.database.accounts.putSession(hash(token), user, now, now + 60_000);
  return { cookie: `ow_session=${token}`, origin: "http://127.0.0.1:4999" };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`EAT-06 on ${where}: a share taken back after the backup stays taken back, every session ends, nothing goes out until the hold is released`, async (context) => {
    const source = await database(context, engine);
    if (source.WORKSPACE_DATABASE_URL && !await dumpable(source.WORKSPACE_DATABASE_URL)) {
      context.skip("pg_dump of the server's version or newer is not installed here");
      return;
    }
    const journalDirectory = temporary("journal-");
    const hook = await receiver(context);
    const before = await accountsServer(context, {
      ...source, WORKSPACE_JOURNAL: journalDirectory, WORKSPACE_SECRET_KEY: secret, WORKSPACE_TESTING: "1",
    });
    const ada = await before.person("ada", "member");
    const grace = await before.person("grace", "member");
    const hedy = await before.person("hedy", "admin");
    await before.database.accounts.addAdministrator("hedy@example.com", Date.now());
    await before.database.accounts.claimAdministrator("hedy@example.com", "hedy");
    const adas = await before.app("Ada's sync", ada);
    // Sending events outside is asked about first when an app does it (AGP-031): Ada confirms, and the same call runs.
    const subscribing = { address: hook.url, types: ["files.file.created"] };
    assert.equal(await before.confirm((await before.capability("workspace.subscription.create", subscribing, adas.headers)).body, ada), true);
    assert.equal((await before.capability("workspace.subscription.create", subscribing, adas.headers)).status, 200);
    const budget = await upload(before, ada, "Budget 2027.txt", "Budget: 42");
    assert.equal((await before.capability("drive.access.grant", { id: budget.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    assert.equal((await before.call("GET", routes.fileContent(budget.id), undefined, grace)).status, 200);

    // The backup, taken while the server runs. The file's event waits in the outbox, the worker being off here.
    const key = journalKey(Buffer.from(secret, "base64"));
    const set = join(temporary("sets-"), "set");
    const manifest = await backUp({ config: before.config, to: set, passphrase, journal: { target: journalDirectory, last: createJournal({ target: directoryTarget(journalDirectory), key }).last } });
    assert.deepEqual((await verifySet(set, passphrase)).problems, []);

    // After it, Ada takes the share back: the journal outside the machine has it, and the audit record of the call.
    assert.equal((await before.capability("drive.access.revoke", { id: budget.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
    const lines = await until(() => existsSync(join(journalDirectory, JOURNAL_FILE)) ? readFileSync(join(journalDirectory, JOURNAL_FILE), "utf8").trim().split("\n") : [], (found) => found.length >= 2);
    assert.deepEqual(lines.map((line) => JSON.parse(line).kind), ["revocation", "audit"]);
    assert.equal(JSON.parse(lines[1]!).audit.capability, "drive.access.revoke");
    const checked = await before.capability("workspace.journal.check", {}, hedy);
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.deepEqual([checked.body.entries, checked.body.problems], [2, []]);

    // Restored into a separate environment, held.
    const data = temporary("restored-");
    const target = await database(context, engine);
    const report = await restore({
      from: set, passphrase, target: { database: engine, directory: data, ...(target.WORKSPACE_DATABASE_URL ? { url: target.WORKSPACE_DATABASE_URL } : {}) },
      journal: { lines, key, source: journalDirectory }, secretKey: Buffer.from(secret, "base64"),
    });
    assert.equal(report.backup.id, manifest.id);
    assert.deepEqual(report.applied.map((step) => step.type), ["authorization.access.changed", "audit"]);
    const restored = await accountsServer(context, {
      ...target, WORKSPACE_DATA: data, WORKSPACE_SECRET_KEY: secret, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    });
    assert.ok((await restored.server.notes()).some((note) => note.includes("restored from a backup and is held")));

    // Every session asks to sign in again: Grace's, Ada's and the administrator's alike.
    for (const who of [grace, ada, hedy]) {
      assert.equal((await restored.call("GET", routes.session, undefined, who)).body.principal, null);
      assert.equal((await restored.capability("drive.file.search", { query: "Budget" }, who)).status, 401);
    }
    // Held, only the deployment's administrators get in, and they change nothing but the hold.
    const graceAgain = await signIn(restored, "grace");
    assert.equal((await restored.call("GET", routes.session, undefined, graceAgain)).body.principal, null);
    const hedyAgain = await signIn(restored, "hedy");
    const held = await restored.capability("workspace.restore.get", {}, hedyAgain);
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal((held.body as RestoreReport).state, "held");
    assert.deepEqual((held.body as RestoreReport).applied[0]!.summary, `Took user grace's access to drive.file ${budget.id} away again.`);
    const refused = await restored.capability("drive.access.grant", { id: budget.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, hedyAgain);
    assert.equal(refused.body.code, "unavailable", JSON.stringify(refused.body));
    // Not a tool for apps: the deployment's operations are its administrators'.
    const overMcp = await restored.mcp("tools/call", { name: "workspace_restore_get", arguments: {} }, hedyAgain);
    assert.notEqual(overMcp.body?.result?.isError ?? true, false);

    // The share taken back after the backup is taken back here too; nothing has been delivered.
    assert.deepEqual((await restored.database.access.grants("default", "drive.file", [budget.id])).filter((grant) => grant.subject.kind === "user" && grant.subject.id === "grace"), []);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.deepEqual(hook.received, []);

    // Released: the waiting delivery goes out, Grace signs in, and the file stays closed to her.
    const released = await restored.capability("workspace.restore.release", { id: report.id }, hedyAgain);
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.equal((released.body as RestoreReport).releasedBy, "hedy");
    await until(() => hook.received.length, (count) => count >= 1);
    assert.equal(JSON.parse(hook.received[0]!).type, "files.file.created");
    assert.notEqual((await restored.call("GET", routes.session, undefined, graceAgain)).body.principal, null);
    assert.notEqual((await restored.call("GET", routes.fileContent(budget.id), undefined, graceAgain)).status, 200);
    const events = await restored.capability("admin.event.list", { type: "workspace.restore.released", limit: 5 }, hedyAgain);
    assert.equal(events.status, 200, JSON.stringify(events.body));
  });

  test(`ENT-045 on ${where}: why a person can or cannot open, change, download or share a file, over HTTP and MCP`, async (context) => {
    const server = await accountsServer(context, await database(context, engine));
    const { capability, person, mcp, app } = server;
    const ada = await person("ada", "admin");
    const grace = await person("grace", "member");
    await person("lin", "member");
    const budget = await upload(server, ada, "Budget 2027.txt", "Budget: 42");
    assert.equal((await capability("drive.access.grant", { id: budget.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);

    const explain = async (user: string) => {
      const answer = await capability("admin.access.explain", { user, file: budget.id }, ada);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body as PersonAccessExplanation;
    };
    const graces = await explain("grace");
    assert.deepEqual([graces.person.member, graces.role], [true, "viewer"]);
    assert.deepEqual(Object.fromEntries(Object.entries(graces.actions).map(([action, answer]) => [action, answer.allowed])), { open: true, change: false, download: true, share: false });
    assert.ok(graces.actions.change.reasons.some((reason) => reason.kind === "role" && reason.allows === false));
    assert.ok(graces.actions.share.reasons.some((reason) => reason.kind === "setting" && reason.setting === "collaborators.invite"));
    assert.ok(graces.settings.some((setting) => setting.key === "take_out"));

    const lins = await explain("lin");
    assert.equal(lins.role, null);
    assert.deepEqual(Object.values(lins.actions).map((answer) => answer.allowed), [false, false, false, false]);

    // Taken back: she can no longer open it, and the revocation is one of the reasons Admin shows.
    assert.equal((await capability("drive.access.revoke", { id: budget.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
    const revoked = await explain("grace");
    assert.equal(revoked.actions.open.allowed, false);
    assert.deepEqual(revoked.revocations.map((reason) => reason.message), ["Access of grace taken away by ada."]);

    // Suspended: not a member, nothing open.
    assert.equal((await capability("organization.member.update", { userId: "lin", state: "suspended" }, ada)).status, 200);
    assert.deepEqual((await explain("lin")).actions.open.reasons[0], { kind: "membership", allows: false, message: "Not an active member of the organization: never joined, suspended or removed. Nothing of it is open to them." });

    // Only the organization's administrators ask; an unknown file is not found.
    assert.equal((await capability("admin.access.explain", { user: "ada", file: budget.id }, grace)).status, 403);
    assert.equal((await capability("admin.access.explain", { user: "grace", file: "nothing" }, ada)).status, 404);

    // Over MCP, where the organization opened administration to apps.
    const administrator = await app("Ada's administration client", ada, "read write administer");
    const call = () => mcp("tools/call", { name: "admin_access_explain", arguments: { user: "grace", file: budget.id } }, administrator.headers);
    assert.equal((await call()).body.result?.isError ?? true, true);
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
    const overMcp = (await call()).body.result;
    assert.equal(overMcp.isError ?? false, false, overMcp.content?.[0]?.text);
    assert.equal((JSON.parse(overMcp.content[0].text) as PersonAccessExplanation).actions.open.allowed, false);
  });
}

test("the encrypted SQLite CLI backup restores native Office revisions, comments, drafts and attachments together", async context => {
  const root = temporary("native-office-");
  const settings = { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,exchange,office",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_SECRET_KEY: secret };
  const source = await accountsServer(context, { ...settings, WORKSPACE_DATA: temporary("original-") });
  const owner = await source.person("ada", "owner");
  await source.database.accounts.addAdministrator("ada@example.com", Date.now());
  await source.database.accounts.claimAdministrator("ada@example.com", "ada");

  const made = await source.call("POST", routes.files, { kind: "sheet", name: "Shipment", parentId: null }, owner);
  assert.equal(made.status, 201);
  const unitID = made.body.id as string;
  const content = { id: unitID, sheetOrder: ["s1"], sheets: { s1: { id: "s1", name: "Stock", cellData: { 0: { 0: { v: "SKU" } } } } } };
  assert.equal((await source.call("PUT", routes.fileContent(unitID), { content, preview: "SKU" }, owner)).status, 200);
  const write = (value: number) => source.capability("office.sheet.write", { id: unitID, cell: "B2", rows: [[value]] }, owner);
  assert.equal((await write(24)).status, 200);
  const worktreeID = "shipment-draft";
  const ctx = { userID: "ada", memberID: "review", customData: {}, request: { unitID, threadIDs: ["question"] } };
  const store = await source.database.collaboration();
  const head = await store.database.getUnit(ctx, unitID);
  assert.ok(head && head.headRevision > 1);
  await store.comments.createRoot({ unitID, threadID: "question", authorUserID: "ada", content: "Confirm the quantity", mentions: [] }, ctx);
  assert.equal((await store.worktrees.createWorktree(ctx, { record: { worktreeID, sid: "ada", status: "draft" }, units: [{
    worktreeID, unitID, type: head.type, source: "trunk", baselineTrunkRevision: head.headRevision, draftHeadRevision: head.headRevision,
    creatorID: "ada", createdAt: Date.now(), metadata: {},
  }] })).status, "created");

  const form = new FormData();
  const bytes = Buffer.from([0, 1, 2, 128, 255]);
  form.set("file", new Blob([bytes]), "receipt.bin");
  const address = await source.server.app.listen({ host: "127.0.0.1", port: 0 });
  const upload = await fetch(address + "/universer-api/stream/file/upload?source=1&assign=ada", { method: "POST", headers: { ...owner, connection: "close" }, body: form });
  assert.equal(upload.status, 200);
  const { FileId: fileID } = await upload.json() as { FileId: string };
  assert.ok(fileID);
  async function nativeState(app: typeof source) {
    const current = await app.database.collaboration();
    const unit = await current.database.getUnit(ctx, unitID);
    assert.ok(unit);
    const snapshot = await current.database.getSnapshot(ctx, unitID);
    const blocks = [];
    for (const sheet of Object.values(snapshot?.workbook?.blockMeta ?? {})) {
      for (const id of sheet.blocks) blocks.push(await current.database.getSheetBlock(ctx, unitID, id));
    }
    return { unit, snapshot, blocks, changes: await current.database.getChangesets(ctx, unitID, { from: 1 }),
      history: await current.history.listRecords(ctx, unitID, { throughRevision: unit.headRevision, length: 20 }),
      comments: await current.comments.listThreads(ctx.request, ctx), worktree: await current.worktrees.getWorktree(ctx, worktreeID),
      file: await current.files.get(fileID, { ...ctx, request: { fileID } }) };
  }
  const before = await nativeState(source);
  assert.ok(before.snapshot && before.blocks.length && before.blocks.every(block => block?.data.length));
  assert.ok(before.changes?.length && before.history.records.length);
  assert.ok(before.comments.length && before.worktree?.units.length && before.file?.size === bytes.length);
  const keyFile = join(root, "backup.key"), set = join(root, "backup");
  writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
  const cli = (data: string, args: string[]) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url)), ...args, "--key-file", keyFile,
  ], { env: { SystemRoot: process.env.SystemRoot, ...settings, WORKSPACE_DATABASE: "sqlite", WORKSPACE_STORAGE: "local", WORKSPACE_DATA: data },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  assert.equal(cli(source.data, ["backup", "--to", set]).encrypted, true);
  assert.equal(cli(source.data, ["backup", "verify", set]).opened, true);
  assert.equal((await write(99)).status, 200);

  const target = temporary("restored-");
  const report = cli(target, ["restore", set, "--apart", "--address", "https://recovery.example.com"]) as RestoreReport;
  assert.equal(report.state, "held");
  const restored = await accountsServer(context, { ...settings, WORKSPACE_DATA: target });
  assert.deepEqual(await nativeState(restored), before);
  const signedIn = await signIn(restored, "ada");
  assert.equal((await restored.capability("workspace.restore.release", { id: report.id }, signedIn)).status, 200);
  assert.deepEqual((await restored.capability("office.sheet.read", { id: unitID, range: "A1:B2" }, signedIn)).body.values, [["SKU", null], [null, 24]]);
  assert.deepEqual((await source.capability("office.sheet.read", { id: unitID, range: "B2" }, owner)).body.values, [[99]]);
  const recoveredAddress = await restored.server.app.listen({ host: "127.0.0.1", port: 0 });
  const download = await fetch(recoveredAddress + "/universer-api/file/" + fileID + "/download", { headers: { ...signedIn, connection: "close" } });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
});
