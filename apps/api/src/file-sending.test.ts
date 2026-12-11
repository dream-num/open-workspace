import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MEET_REPOSITORY, type MeetRepository } from "@open-workspace/meet-server/repository";
import { routes } from "@open-workspace/core/api";
import { fileSendingOperations, fileSentEvent, type FileAccessCheck, type FileSentRecord } from "@open-workspace/core/file-sending";
import type { FileView } from "@open-workspace/core/files";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { workspaceMigrations } from "@open-workspace/database/schema";
import { openDatabase } from "@open-workspace/database/sqlite/database";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { callerOf, DOCUMENTS, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { PAGE, accountsServer, kindGrant, type Headers } from "./testing.ts";

/*
 * Sending files from any app (OD3, decision 0093) through the composed server, over HTTP and as MCP tools, on SQLite
 * and PostgreSQL: Drive's upload folders `App/Place` by the documents port, where a file was sent recorded by the port
 * and read by its sender and by whoever may read the place, and the check of who cannot open files before they are sent.
 */

type Engine = "sqlite" | "postgres";

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  // A module that asks for the documents port, as Chat, Mail and Copilot do.
  let documents!: Documents;
  let meet!: MeetRepository;
  const sender: ServerModule = {
    manifest: { id: "sender", version: "1.0.0", platform: 1, requires: [DOCUMENTS, MEET_REPOSITORY] },
    start(_host, services) { documents = services.get(DOCUMENTS); meet = services.get(MEET_REPOSITORY); return {}; },
  };
  const server = await accountsServer(context, pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}, [...installed, sender]);
  if (pg) context.after(() => pg.stop());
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
  /** The caller the port is called as, from a signed-in person's headers. */
  const as = (user: string): Caller => callerOf({ workspace: "default", role: "member", actor: { id: user, name: user, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `od3-${user}` });
  return { ...server, tool, file, list, as, documents: () => documents, meet: () => meet };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`OD4-AT-03 on ${where}: calendar and decision attachments are recorded, and an abandoned sending rolls back`, async (context) => {
    const { as, capability, meet, documents, file, person, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const plan = await file(ada, "Roadmap");
    const meeting = await capability("calendar.event.create", {
      title: "Roadmap review", time: { kind: "instant", start: "2030-12-20T10:00:00Z", end: "2030-12-20T11:00:00Z" },
      attachments: [{ type: "drive.file", id: plan.id }],
    }, ada);
    assert.equal(meeting.status, 200, JSON.stringify(meeting.body));
    const decision = await capability("decisions.decision.create", { question: "Approve the roadmap?", ownerId: "ada", deciderIds: ["ada"] }, ada);
    assert.equal(decision.status, 200, JSON.stringify(decision.body));
    const material = await tool("decisions.material.attach", { decisionId: decision.body.id, kind: "document", title: "Roadmap", sourceResourceType: "drive.file", sourceResourceId: plan.id }, ada);
    assert.equal(material.refused, false, JSON.stringify(material.body));
    const seen = await capability(fileSendingOperations.sentList, { id: plan.id }, ada);
    assert.deepEqual(seen.body.map((row: { app: string }) => row.app).sort(), ["calendar", "decisions"]);
    const record = await documents().prepareSent!(as("ada"), [plan.id], { app: "meet", place: "call", resource: "meet.session" });
    await assert.rejects(meet().atomically(async () => {
      await record();
      throw new Error("cancel the message");
    }), /cancel the message/);
    const after = await capability(fileSendingOperations.sentList, { id: plan.id }, ada);
    assert.deepEqual(after.body, seen.body);
  });

  test(`OD3-AT-03 on ${where}: uploads from an app go to App/Place in the uploader's Drive, made once, found when renamed or moved, and made again when it is no longer there to use`, async (context) => {
    const { as, call, capability, documents, list, person } = await on(context, engine);
    const ada = await person("ada", "member");
    const port = documents();
    const place = { app: "chat", place: "c1", appName: "Chat", placeName: "Launch" };
    const folderFor = async (over: Partial<typeof place> = {}) => (await port.uploadFolder!(as("ada"), { ...place, ...over })).folder;
    const folders = async () => (await list(ada)).filter((file) => file.kind === "folder" && !file.trashedAt);
    const named = async (id: string) => (await folders()).find((file) => file.id === id)!;
    const change = async (id: string, to: object) => {
      const answer = await call("PATCH", routes.file(id), to, ada);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    };
    // Calls at once answer the same folder, and only one of each is made.
    const answers = await Promise.all(Array.from({ length: 6 }, () => folderFor()));
    assert.equal(new Set(answers).size, 1);
    assert.deepEqual((await folders()).map((file) => file.name).sort(), ["Chat", "Launch"]);
    const launch = await named(answers[0]);
    const chat = launch.parentId!;
    assert.deepEqual([(await named(chat)).name, (await named(chat)).parentId, launch.owner.me], ["Chat", null, true]);
    // Another place of the same app goes beside it; another app gets its own folder, and an address is a place.
    assert.equal((await named(await folderFor({ place: "c2", placeName: "Grace, Lee" }))).parentId, chat);
    const mail = await named(await folderFor({ app: "mail", place: "o'ada@example.com", appName: "Mail", placeName: "o'ada@example.com" }));
    assert.equal(mail.name, "o'ada@example.com");
    assert.notEqual(mail.parentId, chat);

    // Found by app and place: renamed, and moved into a folder of her own, it is still the folder.
    await change(launch.id, { name: "Renamed" });
    const projects = (await call("POST", routes.files, { kind: "folder", name: "Projects", parentId: null }, ada)).body.id as string;
    await change(launch.id, { parentId: projects });
    assert.equal(await folderFor(), launch.id);
    // With the app's folder in Trash, the one that was moved away from it still serves, and no second "Chat" is made.
    await change(chat, { trashedAt: Date.now() });
    assert.equal(await folderFor(), launch.id);
    assert.equal((await folders()).filter((file) => file.name === "Chat").length, 0);
    // In Trash, it is made again, in an app's folder made again.
    await change(launch.id, { trashedAt: Date.now() });
    const second = await named(await folderFor());
    assert.notEqual(second.id, launch.id);
    assert.equal(second.name, "Launch");
    assert.notEqual(second.parentId, chat);
    assert.equal((await named(second.parentId!)).name, "Chat");
    // Deleted for good, it is made again; two uploads at once make one.
    await change(second.id, { trashedAt: Date.now() });
    const gone = await call("DELETE", routes.file(second.id), undefined, ada);
    assert.ok(gone.status < 300, JSON.stringify(gone.body));
    const [third, other] = await Promise.all([folderFor(), folderFor()]);
    assert.equal(third, other);
    assert.equal((await named(third)).parentId, second.parentId);

    // Moved into a shared drive, the folder is the drive's: an upload from Chat does not land among its members.
    const drive = await capability("drive.drive.create", { name: "Marketing" }, ada);
    assert.equal(drive.status, 200, JSON.stringify(drive.body));
    await change(third, { parentId: drive.body.id });
    const own = await folderFor();
    assert.notEqual(own, third);
    assert.equal((await named(own)).driveId, undefined);
    assert.equal((await named(third)).driveId, drive.body.id);

    // A place that is not one is refused before anything is made.
    const before = (await folders()).length;
    await assert.rejects(folderFor({ place: "a b" }), /place/);
    await assert.rejects(folderFor({ app: "Chat" }), /app/);
    assert.equal((await folders()).length, before);
  });

  test(`OD3-AT-04 on ${where}: Chat's upload folders made before stay where they are with their files, and uploads go on into them, over HTTP and MCP`, async (context) => {
    const directory = mkdtempSync(join(tmpdir(), "workspace-od3-"));
    context.after(() => removeTestDirectory(directory));
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) context.after(() => pg.stop());
    const url = await pg?.database();
    // What a workspace held before migration 840: a conversation, Chat's two folders, renamed and moved since, and a file.
    const entry = (id: string, name: string, kind: string, parent: string | null) => `INSERT INTO files (workspace_id, id, owner, kind, name, parent_id, created_at, modified_at)
      VALUES ('default', '${id}', 'ada', '${kind}', '${name}', ${parent ? `'${parent}'` : "NULL"}, 1000, 1000)`;
    const seed = [
      `INSERT INTO chat_conversations (workspace_id, id, kind, name, allows_guests, discoverable, settings, created_by, created_at, changed_at, last_position, last_activity_at, version)
        VALUES ('default', 'room', 'space', 'Launch', 0, 0, '{"membersMayAdd":true,"everyone":"members"}', 'ada', 1000, 1000, 0, 1000, 1)`,
      `INSERT INTO chat_members (workspace_id, conversation_id, user_id, role, state, first_position, history, added_at, notify, muted, starred, changed_at)
        VALUES ('default', 'room', 'ada', 'owner', 'active', 0, '{"mode":"all"}', 1000, 'all', 0, 0, 1000)`,
      entry("projects", "Projects", "folder", null), entry("chat-top", "Chat files", "folder", null),
      entry("chat-room", "Launch of the year", "folder", "projects"), entry("brief", "Brief", "doc", "chat-room"),
      "INSERT INTO chat_upload_folders (workspace_id, user_id, conversation_id, folder_id) VALUES ('default', 'ada', '', 'chat-top')",
      "INSERT INTO chat_upload_folders (workspace_id, user_id, conversation_id, folder_id) VALUES ('default', 'ada', 'room', 'chat-room')",
    ];
    const old = workspaceMigrations.filter((step) => step.id < 840);
    if (url) {
      const before = await openPostgres(url, old);
      try { for (const statement of seed) await before.pool.query(statement); } finally { await before.close(); }
    } else {
      const before = openDatabase(directory, old);
      try { for (const statement of seed) before.exec(statement); } finally { before.close(); }
    }

    const { capability, person, mcp, call } = await accountsServer(context, {
      WORKSPACE_DATA: directory, ...(url ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url } : {}),
    }, installed);
    const ada = await person("ada", "member");
    const list = async () => (await call("GET", routes.files, undefined, ada)).body as FileView[];
    const kept = async () => (await list()).map((file) => [file.id, file.name, file.parentId]).sort((one, two) => String(one[0]).localeCompare(String(two[0])));
    const before = [["brief", "Brief", "chat-room"], ["chat-room", "Launch of the year", "projects"], ["chat-top", "Chat files", null], ["projects", "Projects", null]];
    assert.deepEqual(await kept(), before);
    const prepared = await capability("chat.upload.prepare", { conversation: "room" }, ada);
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    assert.equal(prepared.body.folder, "chat-room");
    const overMcp = (await mcp("tools/call", { name: "chat_upload_prepare", arguments: { conversation: "room" } }, ada)).body.result;
    assert.equal(JSON.parse(overMcp.content[0].text).folder, "chat-room");
    assert.deepEqual(await kept(), before, "nothing was made, renamed or moved");
    // A new conversation goes beside, in the folder Chat had.
    const space = await capability("chat.conversation.create", { kind: "space", name: "Second", people: [] }, ada);
    assert.equal(space.status, 200, JSON.stringify(space.body));
    const second = (await capability("chat.upload.prepare", { conversation: space.body.id }, ada)).body.folder as string;
    assert.equal((await list()).find((file) => file.id === second)?.parentId, "chat-top");
  });

  test(`OD3-AT-06 on ${where}: where a file was sent is recorded by the app and read by its sender and whoever may read the place, over HTTP and MCP`, async (context) => {
    const { app, as, capability, documents, file, person, tool, database } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const lee = await person("lee", "member");
    const ok = async <T>(id: string, input: object, who: Headers) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const plan = await file(ada, "Plan");
    const secret = await file(grace, "Secret");
    // Two conversations of Ada's, one with Grace and one with Lee only, and her mailbox.
    const shared = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Launch", people: ["grace"] }, ada);
    const other = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Who leaves", people: ["lee"] }, ada);
    const port = documents();
    const chat = (place: { id: string }, name?: string) => ({ app: "chat", place: place.id, resource: "chat.conversation", ...(name ? { name } : {}) });
    await port.sent!(as("ada"), [plan.id, plan.id], chat(shared, "Launch"));
    await port.sent!(as("ada"), [plan.id], chat(other, "Who leaves"));
    await port.sent!(as("ada"), [plan.id], { app: "mail", place: "ada@example.com", resource: "mail.mailbox", name: "ada@example.com" });
    await port.sent!(as("ada"), [plan.id], { app: "copilot", place: "session-1", resource: "copilot.session" });
    await port.sent!(as("ada"), [plan.id], chat(shared, "Launch day"));
    // A file the sender cannot read records nothing.
    await port.sent!(as("ada"), [secret.id], chat(shared));
    const records = await ok<FileSentRecord[]>(fileSendingOperations.sentList, { id: plan.id }, ada);
    const seen = (entries: FileSentRecord[]) => entries.map((entry) => [entry.app, entry.place, entry.name, entry.by.id, entry.times]);
    assert.deepEqual(Object.fromEntries(records.map((entry) => [entry.place, [entry.app, entry.name, entry.by.id, entry.times]])), {
      [shared.id]: ["chat", "Launch day", "ada", 2],
      "session-1": ["copilot", undefined, "ada", 1],
      "ada@example.com": ["mail", "ada@example.com", "ada", 1],
      [other.id]: ["chat", "Who leaves", "ada", 1],
    });
    assert.equal(records.length, 4);
    assert.ok(records.every((entry, index) => entry.firstAt <= entry.lastAt && (!index || records[index - 1].lastAt >= entry.lastAt)));
    const overMcp = await tool(fileSendingOperations.sentList, { id: plan.id }, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual(overMcp.body, records);

    // Someone who may not read the file is told there is no such file, over HTTP and MCP.
    assert.equal((await capability(fileSendingOperations.sentList, { id: plan.id }, grace)).status, 404);
    assert.equal((await tool(fileSendingOperations.sentList, { id: plan.id }, grace)).refused, true);
    assert.deepEqual(await ok(fileSendingOperations.sentList, { id: secret.id }, grace), []);
    // Sharing the file shares no conversation: each reads the records of the places they may read, and no word of the rest.
    for (const user of ["grace", "lee", "mei"]) await ok("drive.access.grant", { id: plan.id, subject: { kind: "user", id: user }, role: "editor" }, user === "mei" ? (await person("mei", "member"), ada) : ada);
    assert.deepEqual(seen(await ok(fileSendingOperations.sentList, { id: plan.id }, grace)), [["chat", shared.id, "Launch day", "ada", 2]]);
    assert.deepEqual(seen((await tool(fileSendingOperations.sentList, { id: plan.id }, grace)).body), [["chat", shared.id, "Launch day", "ada", 2]]);
    assert.deepEqual(seen(await ok(fileSendingOperations.sentList, { id: plan.id }, lee)), [["chat", other.id, "Who leaves", "ada", 1]]);
    const mei = await person("mei", "member");
    assert.deepEqual(await ok(fileSendingOperations.sentList, { id: plan.id }, mei), []);
    // The source filter has the same reader-specific visibility over HTTP and MCP.
    const search = (await ok("drive.file.search", { q: "source:chat" }, ada)) as { files: { id: string }[] };
    assert.ok(search.files.some((file) => file.id === plan.id));
    const hidden = (await tool("drive.file.search", { source: "chat" }, mei)).body as { files: { id: string }[] };
    assert.ok(!hidden.files.some((file) => file.id === plan.id));
    assert.deepEqual((await tool(fileSendingOperations.sentList, { id: plan.id }, mei)).body, []);
    // An administrator of the organization reads no more than anyone else here.
    const owner = await person("olga", "owner");
    await ok("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "olga" }, role: "viewer" }, ada);
    assert.deepEqual(await ok(fileSendingOperations.sentList, { id: plan.id }, owner), []);

    // Each sending is told, to the sender alone: the place, never its name or the content.
    const told = await database.work.outbox.list({ workspace: "default", type: fileSentEvent.type, limit: 100 });
    assert.deepEqual(told.map((event) => event.data).reverse(), [
      ["chat", shared.id], ["chat", other.id], ["mail", "ada@example.com"], ["copilot", "session-1"], ["chat", shared.id],
    ].map(([app, place]) => ({ id: plan.id, kind: "doc", app, place })));
    const events = async (who: Headers) => (await ok<{ events: unknown[] }>("workspace.event.list", { types: [fileSentEvent.type], limit: 20 }, who)).events.length;
    assert.equal(await events(ada), 5);
    assert.equal(await events(grace), 0);
    // A place that is not one, or not a resource, is refused.
    await assert.rejects(port.sent!(as("ada"), [plan.id], { app: "chat", place: "", resource: "chat.conversation" }), /place/);
    await assert.rejects(port.sent!(as("ada"), [plan.id], { app: "chat", place: "c1", resource: "conversation" }), /resource/);

    // An app Ada connected reads the records of the places it was given, beside the file: her own sendings count no
    // more than anyone's. A space and a direct conversation here; a mailbox she reads is in mail-tracking.test.ts.
    const note = await file(ada, "Note");
    const direct = await ok<{ id: string }>("chat.conversation.create", { kind: "direct", people: ["lee"] }, ada);
    for (const each of [chat(shared, "Launch"), chat(direct, "Lee"), { app: "mail", place: "ada@example.com", resource: "mail.mailbox", name: "ada@example.com" }]) await port.sent!(as("ada"), [note.id], each);
    const placesFor = async (...items: Parameters<typeof kindGrant>[]) => {
      const { headers } = await app(`Files ${items.length} ${JSON.stringify(items.at(-1))}`, ada, { items: [kindGrant("drive.file", "read"), ...items.map((item) => kindGrant(...item))] });
      const found = await ok<FileSentRecord[]>(fileSendingOperations.sentList, { id: note.id }, headers);
      const asTool = await tool(fileSendingOperations.sentList, { id: note.id }, headers);
      assert.deepEqual([asTool.refused, asTool.body], [false, found], JSON.stringify(asTool.body));
      return { headers, places: found.map((entry) => entry.place).sort() };
    };
    const filesOnly = await placesFor();
    assert.deepEqual(filesOnly.places, []);
    assert.notEqual((await capability("workspace.event.list", { types: [fileSentEvent.type], limit: 20 }, filesOnly.headers)).status, 200, "what happens is a grant of its own");
    assert.deepEqual((await placesFor(["chat.conversation", "read"])).places, [shared.id, direct.id].sort());
    assert.deepEqual((await placesFor(["chat.conversation", "mark_read"])).places, [], "another act on the place is not reading it");
    const { headers: oneRoom } = await app("One space", ada, { scope: "read", items: [kindGrant("drive.file", "read"), { ...kindGrant("chat.conversation", "read"), resource: { kind: "chat.conversation", id: shared.id } }] });
    assert.deepEqual((await ok<FileSentRecord[]>(fileSendingOperations.sentList, { id: note.id }, oneRoom)).map((entry) => entry.place), [shared.id]);
    // An app given everything reads what its person may read, and no more.
    const { headers: wide } = await app("Everything", ada);
    const all = await ok<FileSentRecord[]>(fileSendingOperations.sentList, { id: note.id }, wide);
    assert.deepEqual(all.filter((entry) => entry.app === "chat").map((entry) => entry.place).sort(), [shared.id, direct.id].sort());
    assert.equal((await ok<FileSentRecord[]>(fileSendingOperations.sentList, { id: note.id }, ada)).length, 3);
  });

  test(`OD3-AT-06 on ${where}: a Drive link typed into a message, or put into it by an edit, is recorded as sent like an attached file, over HTTP and MCP`, async (context) => {
    const { capability, file, person, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    await person("grace", "member");
    const [plan, notes, later] = [await file(ada, "Plan"), await file(ada, "Notes"), await file(ada, "Later")];
    const link = (id: string) => `${PAGE}/#/file/${id}`;
    const ok = async <T>(id: string, input: object) => {
      const answer = await capability(id, input, ada);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const times = async (id: string) => (await ok<FileSentRecord[]>(fileSendingOperations.sentList, { id })).map((entry) => [entry.app, entry.place, entry.times]);
    const room = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Links", people: ["grace"] })).id;
    const sent = await ok<{ id: string }>("chat.message.send", { conversation: room, text: `See ${link(plan.id)} and again ${link(plan.id)}.` });
    assert.deepEqual(await times(plan.id), [["chat", room, 1]]);
    // Attached and linked in one message it is sent once.
    const overMcp = await tool("chat.message.send", { conversation: room, text: link(notes.id), files: [notes.id] }, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual(await times(notes.id), [["chat", room, 1]]);
    // An edit records the link it adds, and not again the one that was there.
    await ok("chat.message.edit", { conversation: room, message: sent.id, text: `See ${link(plan.id)} and ${link(later.id)}.` });
    assert.deepEqual([await times(plan.id), await times(later.id)], [[["chat", room, 1]], [["chat", room, 1]]]);
  });

  test(`OD3-AT-07 on ${where}: Drive says who cannot open each file and which roles the sender may give, over HTTP and MCP`, async (context) => {
    const { call, capability, file, person, tool } = await on(context, engine);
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
    // Whether a group opens it is not told to someone who may not see who has access: it is said to be unknown.
    const closed = await file(ada, "Closed");
    assert.equal((await capability("drive.access.grant", { id: closed.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    assert.equal((await capability("drive.access.settings.update", { id: closed.id, key: "collaborators.view", value: "editor", expectedVersion: 0 }, ada)).status, 200);
    const unseen = (await capability(fileSendingOperations.accessCheck, { files: [closed.id], recipients: [{ kind: "user", id: "lee" }, { kind: "group", id: "team" }] }, grace)).body as FileAccessCheck;
    assert.deepEqual(unseen.files[0].cannotOpen.map((entry) => [entry.id, entry.unknown]), [["lee", undefined], ["team", true]]);
    // A group no one made opens nothing, so it is listed like one without a grant.
    const noGroup = (await capability(fileSendingOperations.accessCheck, { files: [notes.id], recipients: [{ kind: "group", id: "no-such-group" }] }, ada)).body as FileAccessCheck;
    assert.deepEqual(noGroup.files[0].cannotOpen.map((entry) => [entry.id, entry.unknown]), [["no-such-group", undefined]]);
    // Someone outside the organization is named, and not offered: a share here would not reach them.
    const strangers = (await capability(fileSendingOperations.accessCheck, { files: [notes.id], recipients: [{ kind: "user", id: "nobody" }, { kind: "user", id: "lee" }] }, ada)).body as FileAccessCheck;
    assert.deepEqual(strangers.files[0].cannotOpen.map((entry) => [entry.id, entry.shareable]), [["nobody", false], ["lee", true]]);
    // A shared drive that keeps its files to its members offers to share with nobody else.
    const drive = (await capability("drive.drive.create", { name: "Board" }, ada)).body as { id: string };
    const minutes = await file(ada, "Minutes");
    assert.equal((await call("PATCH", routes.file(minutes.id), { parentId: drive.id }, ada)).status, 200);
    const version = (await capability("drive.drive.get", { id: drive.id }, ada)).body.settingsVersion as number;
    assert.equal((await capability("drive.drive.update", { id: drive.id, settings: { allowNonMembers: false }, expectedVersion: version }, ada)).status, 200);
    const kept = (await capability(fileSendingOperations.accessCheck, { files: [minutes.id], recipients: [{ kind: "user", id: "lee" }] }, ada)).body as FileAccessCheck;
    assert.deepEqual(kept.files[0].cannotOpen.map((entry) => [entry.id, entry.shareable]), [["lee", false]]);
    assert.notEqual((await capability("drive.access.grant", { id: minutes.id, subject: { kind: "user", id: "lee" }, role: "viewer" }, ada)).status, 200);
    // Chat's check of a conversation, which it keeps itself, names the same roles: none above the sender's own.
    assert.equal((await capability("drive.access.settings.update", { id: notes.id, key: "collaborators.invite", value: "viewer", expectedVersion: 0 }, ada)).status, 200);
    const room = (await capability("chat.conversation.create", { kind: "space", name: "Notes", people: ["lee"] }, grace)).body as { id: string };
    const inChat = await capability("chat.file.check", { conversation: room.id, files: [notes.id] }, grace);
    assert.equal(inChat.status, 200, JSON.stringify(inChat.body));
    const [found] = inChat.body.files as { canShare: boolean; grantable?: string[]; cannotOpen: { id: string }[] }[];
    assert.deepEqual([found.cannotOpen.map((member) => member.id), found.canShare, found.grantable], [["lee"], true, ["viewer"]]);
    assert.deepEqual((await tool("chat.file.check", { conversation: room.id, files: [notes.id] }, grace)).body, inChat.body);
    assert.notEqual((await capability("chat.file.grant", { conversation: room.id, files: [notes.id], to: "members", role: "editor" }, grace)).status, 200);
    assert.equal((await capability("chat.file.grant", { conversation: room.id, files: [notes.id], to: "members", role: "viewer" }, grace)).status, 200);
    assert.equal((await capability(fileSendingOperations.accessCheck, { files: [plan.id], recipients: [{ kind: "user", id: "lee" }] }, await person("mei", "member"))).status, 200, "everyone in the organization may open it now");
    // To a guest the check names nobody: the directory is closed to them.
    const gus = await person("gus", "guest");
    assert.equal((await capability("drive.access.grant", { id: notes.id, subject: { kind: "user", id: "gus" }, role: "viewer" }, ada)).status, 200);
    const toGuest = await capability(fileSendingOperations.accessCheck, { files: [notes.id], recipients: [{ kind: "user", id: "mei" }, { kind: "user", id: "nobody" }] }, gus);
    assert.equal(toGuest.status, 200, JSON.stringify(toGuest.body));
    assert.ok((toGuest.body as FileAccessCheck).files[0].cannotOpen.every((entry) => entry.name === undefined));
    const hidden = await file(grace, "Hidden");
    assert.equal((await capability(fileSendingOperations.accessCheck, { files: [hidden.id], recipients: [{ kind: "user", id: "lee" }] }, ada)).status, 404);
    assert.equal((await tool(fileSendingOperations.accessCheck, { files: [hidden.id], recipients: [{ kind: "user", id: "lee" }] }, ada)).refused, true);
  });
}
