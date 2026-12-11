import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { fileSendingOperations, fileSentEvent, type FileAccessCheck, type FileSentRecord } from "@open-workspace/core/file-sending";
import type { FileView } from "@open-workspace/core/files";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { callerOf, DOCUMENTS, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Sending files from any app (OD3, decision 0093) through the composed server, over HTTP and as MCP tools, on SQLite
 * and PostgreSQL: Drive's upload folders `App/Place` by the documents port, where a file was sent recorded by the port
 * and read by whoever may read the file, and the check of who cannot open files before they are sent.
 */

type Engine = "sqlite" | "postgres";

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  // A module that asks for the documents port, as Chat, Mail and Copilot do.
  let documents!: Documents;
  const sender: ServerModule = {
    manifest: { id: "sender", version: "1.0.0", platform: 1, requires: [DOCUMENTS] },
    start(_host, services) { documents = services.get(DOCUMENTS); return {}; },
  };
  const server = await accountsServer(context, pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}, [...installed, sender]);
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body };
    if (result.isError) return { refused: true, body: result.structuredContent ?? result.content?.[0]?.text };
    const text = result.content[0].text as string;
    try { return { refused: false, body: JSON.parse(text) }; } catch { return { refused: false, body: text }; }
  };
  const file = async (who: Headers, name: string, kind = "doc", parentId: string | null = null) => {
    const made = await server.call("POST", routes.files, { kind, name, parentId }, who);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body as FileView;
  };
  const list = async (who: Headers) => (await server.call("GET", routes.files, undefined, who)).body as FileView[];
  const published = async (type: string) => (await server.database.work.outbox.list({ workspace: "default", type, limit: 100 })).map((event) => event.data as Record<string, unknown>);
  /** The caller the port is called as, from a signed-in person's headers. */
  const as = (user: string): Caller => callerOf({ workspace: "default", role: "member", actor: { id: user, name: user, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `od3-${user}` });
  return { ...server, tool, file, list, published, as, documents: () => documents };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`OD3-AT-03 on ${where}: uploads from an app go to App/Place in the uploader's Drive, made once and again when trashed`, async (context) => {
    const { as, call, documents, list, person } = await on(context, engine);
    const ada = await person("ada", "member");
    const port = documents();
    assert.ok(port.uploadFolder);
    const place = { app: "chat", place: "c1", appName: "Chat", placeName: "Launch" };
    // Calls at once answer the same folders, and only one of each is made.
    const answers = await Promise.all(Array.from({ length: 6 }, () => port.uploadFolder!(as("ada"), place)));
    assert.ok(answers.every((answer) => answer.folder === answers[0].folder && answer.appFolder === answers[0].appFolder));
    const folders = () => list(ada).then((files) => files.filter((file) => file.kind === "folder" && !file.trashedAt));
    const made = await folders();
    assert.deepEqual(made.map((file) => file.name).sort(), ["Chat", "Launch"]);
    const launch = made.find((file) => file.id === answers[0].folder)!;
    assert.equal(launch.parentId, answers[0].appFolder);
    assert.equal(launch.owner.me, true);
    // Another place of the same app goes beside it; another app gets its own folder.
    const second = await port.uploadFolder!(as("ada"), { ...place, place: "c2", placeName: "Grace, Lee" });
    assert.equal(second.appFolder, answers[0].appFolder);
    const mail = await port.uploadFolder!(as("ada"), { app: "mail", place: "ada@example.com", appName: "Mail", placeName: "ada@example.com" });
    assert.notEqual(mail.appFolder, answers[0].appFolder);
    // Found by app and place, not by name: renamed, it is still the folder.
    assert.equal((await call("PATCH", routes.file(launch.id), { name: "Renamed" }, ada)).status, 200);
    assert.equal((await port.uploadFolder!(as("ada"), place)).folder, launch.id);
    // In Trash, it is made again beside the first.
    assert.equal((await call("PATCH", routes.file(launch.id), { trashedAt: Date.now() }, ada)).status, 200);
    const again = await port.uploadFolder!(as("ada"), place);
    assert.notEqual(again.folder, launch.id);
    assert.equal(again.appFolder, answers[0].appFolder);
    // A place that is not one is refused before anything is made.
    await assert.rejects(port.uploadFolder!(as("ada"), { ...place, place: "a/b" }), /place/);
    await assert.rejects(port.uploadFolder!(as("ada"), { ...place, app: "Chat" }), /app/);
  });

  test(`OD3-AT-06 on ${where}: where a file was sent is recorded by the app, read by whoever may read the file over HTTP and MCP, and told`, async (context) => {
    const { as, capability, documents, file, person, published, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const plan = await file(ada, "Plan");
    const secret = await file(grace, "Secret");
    const port = documents();
    await port.sent!(as("ada"), [plan.id, plan.id], { app: "chat", place: "c1", name: "Launch" });
    await port.sent!(as("ada"), [plan.id], { app: "mail", place: "ada@example.com", name: "Budget for Q3" });
    await port.sent!(as("ada"), [plan.id], { app: "chat", place: "c1", name: "Launch day" });
    // A file the sender cannot read records nothing.
    await port.sent!(as("ada"), [secret.id], { app: "chat", place: "c1" });
    const read = await capability(fileSendingOperations.sentList, { id: plan.id }, ada);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const records = read.body as FileSentRecord[];
    assert.deepEqual(records.map((entry) => [entry.app, entry.place, entry.name, entry.by.id, entry.times]), [
      ["chat", "c1", "Launch day", "ada", 2], ["mail", "ada@example.com", "Budget for Q3", "ada", 1],
    ]);
    assert.ok(records[0].firstAt <= records[0].lastAt);
    const overMcp = await tool(fileSendingOperations.sentList, { id: plan.id }, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual(overMcp.body, records);
    // Someone who may not read the file is told there is no such file, over HTTP and MCP.
    assert.equal((await capability(fileSendingOperations.sentList, { id: plan.id }, grace)).status, 404);
    assert.equal((await tool(fileSendingOperations.sentList, { id: plan.id }, grace)).refused, true);
    assert.deepEqual(await capability(fileSendingOperations.sentList, { id: secret.id }, grace).then((answer) => answer.body), []);
    // Shared, they read it.
    assert.equal((await capability("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    assert.equal(((await capability(fileSendingOperations.sentList, { id: plan.id }, grace)).body as FileSentRecord[]).length, 2);
    // Each sending is told, naming the place, never the content.
    assert.deepEqual(await published(fileSentEvent.type), [
      { id: plan.id, kind: "doc", app: "chat", place: "c1" }, { id: plan.id, kind: "doc", app: "mail", place: "ada@example.com" }, { id: plan.id, kind: "doc", app: "chat", place: "c1" },
    ]);
    // An app's place that is not one is refused.
    await assert.rejects(port.sent!(as("ada"), [plan.id], { app: "chat", place: "" }), /place/);
  });

  test(`OD3-AT-07 on ${where}: Drive says who cannot open each file and which roles the sender may give, over HTTP and MCP`, async (context) => {
    const { capability, file, person, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    await person("lee", "member");
    const plan = await file(ada, "Plan");
    const notes = await file(ada, "Notes");
    assert.equal((await capability("drive.access.grant", { id: notes.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    const input = { files: [plan.id, notes.id], recipients: [{ kind: "user", id: "grace" }, { kind: "user", id: "lee" }, { kind: "user", id: "ada" }, { kind: "group", id: "team" }] };
    const answer = await capability(fileSendingOperations.accessCheck, input, ada);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const check = answer.body as FileAccessCheck;
    const lacking = (id: string) => check.files.find((entry) => entry.file.id === id)!.cannotOpen.map((entry) => `${entry.kind}:${entry.id}`).sort();
    // The sender is never among those who cannot open; a group without a grant cannot.
    assert.deepEqual(lacking(plan.id), ["group:team", "user:grace", "user:lee"]);
    assert.deepEqual(lacking(notes.id), ["group:team", "user:lee"]);
    assert.deepEqual(check.files.map((entry) => [entry.file.name, entry.canShare, entry.grantable]), [["Plan", true, ["viewer", "commenter", "editor"]], ["Notes", true, ["viewer", "commenter", "editor"]]]);
    assert.equal(check.external, undefined);
    const overMcp = await tool(fileSendingOperations.accessCheck, input, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual(overMcp.body, check);
    // Everyone in the organization lets the group in.
    assert.equal((await capability("drive.access.grant", { id: plan.id, subject: { kind: "members" }, role: "viewer" }, ada)).status, 200);
    const after = (await capability(fileSendingOperations.accessCheck, { files: [plan.id], recipients: [{ kind: "group", id: "team" }, { kind: "user", id: "lee" }] }, ada)).body as FileAccessCheck;
    assert.deepEqual(after.files[0].cannotOpen, []);
    // A viewer may give no more than viewer; a file the caller cannot open is refused.
    const asViewer = (await capability(fileSendingOperations.accessCheck, { files: [notes.id], recipients: [{ kind: "user", id: "lee" }] }, grace)).body as FileAccessCheck;
    assert.ok(asViewer.files[0].grantable!.every((role) => role === "viewer"));
    assert.equal((await capability(fileSendingOperations.accessCheck, { files: [plan.id], recipients: [{ kind: "user", id: "lee" }] }, await person("mei", "member"))).status, 200, "everyone in the organization may open it now");
    const hidden = await file(grace, "Hidden");
    assert.equal((await capability(fileSendingOperations.accessCheck, { files: [hidden.id], recipients: [{ kind: "user", id: "lee" }] }, ada)).status, 404);
    assert.equal((await tool(fileSendingOperations.accessCheck, { files: [hidden.id], recipients: [{ kind: "user", id: "lee" }] }, ada)).refused, true);
  });
}
