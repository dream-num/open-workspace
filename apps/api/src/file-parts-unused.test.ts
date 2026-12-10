import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { filePartOperations, filePartsRemovedEvent, type FilePart, type FilePartsCleaned } from "@open-workspace/core/file-parts";
import { draftOperations, type FileView } from "@open-workspace/core/files";
import type { PersonalStorageSummary } from "@open-workspace/core/storage-quota";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { openBlobStores } from "@open-workspace/connector-storage";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { UNUSED_PARTS_SWEEP, type UnusedPartsSweep } from "@open-workspace/drive-server/unused-parts";
import { DOCUMENTS, type Documents } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The parts a file's content no longer uses (OD2, the owner's decision of 2026-12-10 on issue #1287) through the
 * composed server, over HTTP and as MCP tools, on SQLite and PostgreSQL: a save says which parts its content uses,
 * a part nothing names is marked and removed after the period of grace, and one capability removes them at once.
 * The rules themselves, with a clock that is set, are in modules/drive/server/unused-parts.test.ts.
 */

type Engine = "sqlite" | "postgres";
const DAY = 24 * 60 * 60 * 1000;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const REMOVED = filePartsRemovedEvent.type;

async function on(context: TestContext, engine: Engine, settings: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  // A module that saves content through the documents port, as Office does, and the worker's pass with a set time.
  let documents!: Documents;
  let sweeper!: UnusedPartsSweep;
  const editor: ServerModule = {
    manifest: { id: "partseditor", version: "1.0.0", platform: 1, requires: [DOCUMENTS, UNUSED_PARTS_SWEEP] },
    start(_host, services) { documents = services.get(DOCUMENTS); sweeper = services.get(UNUSED_PARTS_SWEEP); return {}; },
  };
  const server = await accountsServer(context, { ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}), ...settings }, [...installed, editor]);
  const add = async (file: string, who: Headers, bytes: Buffer) => {
    const response = await server.server.app.inject({
      method: "POST", url: `${routes.fileParts(file)}?type=image%2Fpng`, payload: bytes,
      headers: { host: "127.0.0.1:4999", ...who, "content-type": "application/octet-stream" },
    });
    assert.ok([200, 201].includes(response.statusCode), response.body);
    return response.json() as FilePart;
  };
  const read = async (file: string, name: string, who: Headers) =>
    server.server.app.inject({ method: "GET", url: routes.filePart(file, name), headers: { host: "127.0.0.1:4999", ...who } });
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body };
    if (result.isError) return { refused: true, body: result.structuredContent ?? result.content?.[0]?.text };
    const text = result.content[0].text as string;
    try { return { refused: false, body: JSON.parse(text) }; } catch { return { refused: false, body: text }; }
  };
  const file = async (who: Headers, name: string) => {
    const made = await server.call("POST", routes.files, { kind: "doc", name, parentId: null }, who);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body as FileView;
  };
  /** The page's save: content, and with `parts` the names of the parts that content uses. */
  const save = async (id: string, who: Headers, text: string, parts?: string[]) => {
    const saved = await server.call("PUT", routes.fileContent(id), { content: { text }, preview: text, ...(parts ? { parts } : {}) }, who);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    return saved.body as FileView;
  };
  const list = async (id: string, who: Headers) => {
    const listed = await server.capability(filePartOperations.list, { id }, who);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    return listed.body as FilePart[];
  };
  const names = async (id: string, who: Headers) => (await list(id, who)).map((part) => part.name).sort();
  const share = async (id: string, user: string, role: "viewer" | "editor", who: Headers) =>
    assert.equal((await server.capability("drive.access.grant", { id, subject: { kind: "user", id: user }, role }, who)).status, 200);
  const published = async (type: string) => (await server.database.work.outbox.list({ workspace: "default", type, limit: 100 })).map((event) => event.data as Record<string, unknown>);
  const stored = async () => {
    let count = 0;
    for await (const _object of openBlobStores(server.config.storage, server.config.data).stores.area("blobs").list()) count += 1;
    return count;
  };
  const used = async (who: Headers) => {
    const summary = await server.capability("drive.storage.summary", {}, who);
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    return (summary.body as PersonalStorageSummary).byApp.drive;
  };
  /** The worker's pass, as it would run this many days from now. */
  const sweepIn = (days: number) => sweeper.sweep(Date.now() + days * DAY);
  return { ...server, add, read, tool, file, save, list, names, share, published, stored, used, sweepIn, documents: () => documents };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`OD2-AT-01 and OD2-AT-02 on ${where}: a part no longer named after a save is gone after the period and the quota falls; named again within the period, it stays`, async (context) => {
    const { add, file, list, names, person, published, read, save, stored, sweepIn, used } = await on(context, engine);
    const ada = await person("ada", "member");
    const plan = await file(ada, "Plan");
    const [kept, dropped, undone] = [randomBytes(3000), randomBytes(5000), randomBytes(700)];
    const [keptName, droppedName, undoneName] = [sha256(kept), sha256(dropped), sha256(undone)];
    for (const bytes of [kept, dropped, undone]) await add(plan.id, ada, bytes);

    // The content says which parts it uses: none is marked while all are named.
    await save(plan.id, ada, "three pictures", [keptName, droppedName, undoneName]);
    assert.ok((await list(plan.id, ada)).every((part) => part.unusedSince === undefined));
    const before = await used(ada);

    // Two pictures are taken out and the content saved: they are marked, still there, and still counted.
    await save(plan.id, ada, "one picture", [keptName]);
    const marked = Object.fromEntries((await list(plan.id, ada)).map((part) => [part.name, part.unusedSince]));
    assert.equal(marked[keptName], undefined);
    assert.equal(typeof marked[droppedName], "number");
    assert.equal(typeof marked[undoneName], "number");
    assert.equal(await used(ada), before + Buffer.byteLength(JSON.stringify({ text: "one picture" })) - Buffer.byteLength(JSON.stringify({ text: "three pictures" })));
    assert.equal((await read(plan.id, droppedName, ada)).statusCode, 200);

    // Undone within the period: the save that names the part again takes the mark away.
    await save(plan.id, ada, "two pictures", [keptName, undoneName]);
    assert.equal((await list(plan.id, ada)).find((part) => part.name === undoneName)?.unusedSince, undefined);

    // Before the period has passed nothing goes.
    assert.deepEqual(await sweepIn(29), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual(await names(plan.id, ada), [keptName, droppedName, undoneName].sort());
    const counted = await used(ada);

    // After it the unused part is gone, with its bytes, and leaves the storage; the parts in use stay.
    assert.deepEqual(await sweepIn(31), { files: 1, parts: 1, bytes: 5000 });
    assert.deepEqual(await names(plan.id, ada), [keptName, undoneName].sort());
    assert.equal((await read(plan.id, droppedName, ada)).statusCode, 404);
    assert.deepEqual((await read(plan.id, undoneName, ada)).rawPayload, undone);
    assert.equal(await used(ada), counted - 5000);
    assert.equal(await stored(), 2, "the removed part's bytes left the store of bytes");
    assert.deepEqual(await published(REMOVED), [{ id: plan.id, kind: "doc", reason: "expired", names: [droppedName], bytes: 5000 }]);
    // A pass again finds nothing to do.
    assert.deepEqual(await sweepIn(400), { files: 0, parts: 0, bytes: 0 });
  });

  test(`OD2-AT-03 on ${where}: a part named only by an older kept version stays, is there after that version is restored, and goes once the version is no longer kept`, async (context) => {
    const { add, documents, file, list, names, person, read, save, sweepIn } = await on(context, engine);
    const ada = await person("ada", "member");
    const caller = { workspace: "default", user: "ada" };
    const report = await file(ada, "Report");
    const [first, second] = [randomBytes(1200), randomBytes(800)];
    const [firstName, secondName] = [sha256(first), sha256(second)];
    await add(report.id, ada, first);
    await add(report.id, ada, second);

    // A module that keeps its own history saves through the port and says so, as Office will.
    const one = await documents().save(caller, report.id, { snapshot: { v: 1 }, preview: "v1", parts: { names: [firstName], earlierVersions: "kept" } }, report.createdAt);
    const two = await documents().save(caller, report.id, { snapshot: { v: 2 }, preview: "v2", parts: { names: [secondName], earlierVersions: "kept" } }, one.savedAt!);
    // The first picture is named only by the older version: it is in use, and no pass removes it, however late.
    assert.ok((await list(report.id, ada)).every((part) => part.unusedSince === undefined));
    assert.deepEqual(await sweepIn(1000), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual(await names(report.id, ada), [firstName, secondName].sort());

    // The page's save cannot give up what the module keeps: it names nothing, and nothing becomes unused.
    const paged = await save(report.id, ada, "typed over", []);
    assert.ok((await list(report.id, ada)).every((part) => part.unusedSince === undefined));

    // The older version is restored: its content is saved again, naming its part, which is still there.
    const restored = await documents().save(caller, report.id, { snapshot: { v: 1 }, preview: "v1", parts: { names: [firstName], earlierVersions: "kept" } }, paged.savedAt!);
    assert.deepEqual((await read(report.id, firstName, ada)).rawPayload, first);
    assert.deepEqual(await sweepIn(1000), { files: 0, parts: 0, bytes: 0 });

    // The module prunes its history up to the restored version: what only the pruned versions named is unused now.
    await documents().releasePartVersions!("default", report.id, restored.savedAt!);
    const after = Object.fromEntries((await list(report.id, ada)).map((part) => [part.name, part.unusedSince]));
    assert.equal(after[firstName], undefined);
    assert.equal(typeof after[secondName], "number");
    assert.ok(two.savedAt! < restored.savedAt!);
    assert.deepEqual(await sweepIn(29), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual(await sweepIn(31), { files: 1, parts: 1, bytes: 800 });
    assert.deepEqual(await names(report.id, ada), [firstName]);

    // A list that is none refuses the save whole.
    await assert.rejects(documents().save(caller, report.id, { snapshot: { v: 3 }, preview: "v3", parts: { names: ["a/b"] } }, restored.savedAt!), /part names/);
    assert.equal((await documents().read(caller, report.id)).revision, restored.savedAt);
  });

  test(`OD2-AT-04 on ${where}: a copy made within the period has the part, and loses it after a period of its own`, async (context) => {
    const { add, capability, file, list, names, person, read, save, sweepIn } = await on(context, engine);
    const ada = await person("ada", "member");
    const plan = await file(ada, "Plan");
    const [kept, dropped] = [randomBytes(900), randomBytes(1100)];
    const [keptName, droppedName] = [sha256(kept), sha256(dropped)];
    await add(plan.id, ada, kept);
    await add(plan.id, ada, dropped);
    await save(plan.id, ada, "both", [keptName, droppedName]);
    await save(plan.id, ada, "one", [keptName]);

    const copied = await capability("drive.file.copy", { id: plan.id, name: "Plan (copy)" }, ada);
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    const copy = copied.body as FileView;
    // The copy owns both parts, bytes and all; what its content does not use is unused in it from the copy on.
    assert.deepEqual(await names(copy.id, ada), [keptName, droppedName].sort());
    assert.deepEqual((await read(copy.id, droppedName, ada)).rawPayload, dropped);
    const marks = Object.fromEntries((await list(copy.id, ada)).map((part) => [part.name, part.unusedSince]));
    assert.equal(marks[keptName], undefined);
    assert.equal(typeof marks[droppedName], "number");

    // Undone in the copy within the period, the part stays in the copy while the original loses it.
    await save(copy.id, ada, "both again", [keptName, droppedName]);
    assert.deepEqual(await sweepIn(31), { files: 1, parts: 1, bytes: 1100 });
    assert.deepEqual(await names(plan.id, ada), [keptName]);
    assert.deepEqual(await names(copy.id, ada), [keptName, droppedName].sort());
    assert.deepEqual((await read(copy.id, droppedName, ada)).rawPayload, dropped);
  });

  test(`OD2-AT-05 on ${where}: a file that never declared its parts loses nothing, a save that says nothing changes nothing, and a part on its way in is not swept early`, async (context) => {
    const { add, call, capability, file, list, names, person, save, sweepIn, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const old = await file(ada, "Old document");
    const [one, two] = [randomBytes(400), randomBytes(600)];
    await add(old.id, ada, one);
    // Saved as today's editors save, without a word of parts: never judged, never cleaned, by the pass or at once.
    await save(old.id, ada, "nothing said");
    assert.ok((await list(old.id, ada)).every((part) => part.unusedSince === undefined));
    assert.deepEqual(await sweepIn(1000), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual((await capability(filePartOperations.clean, { id: old.id }, ada)).body, { id: old.id, removed: [], bytes: 0 });
    assert.deepEqual(await names(old.id, ada), [sha256(one)]);

    // A file that declares: a part its content stopped using is marked.
    const plan = await file(ada, "Plan");
    await add(plan.id, ada, one);
    await add(plan.id, ada, two);
    await save(plan.id, ada, "both", [sha256(one), sha256(two)]);
    await save(plan.id, ada, "one", [sha256(one)]);
    // Then something saves it without saying which parts the content uses. What was declared stays as it was, and
    // since Drive cannot know what this content names, nothing is removed until a save says so again.
    await save(plan.id, ada, "saved by an editor of before");
    assert.equal(typeof (await list(plan.id, ada)).find((part) => part.name === sha256(two))?.unusedSince, "number");
    assert.deepEqual(await sweepIn(1000), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual((await tool(filePartOperations.clean, { id: plan.id }, ada)).body, { id: plan.id, removed: [], bytes: 0 });
    assert.deepEqual(await names(plan.id, ada), [sha256(one), sha256(two)].sort());

    // A picture on its way into a document: added, not yet named by a save. It is unused from the moment it was
    // added, so the pass leaves it for the whole period, and cleaning at once leaves it too.
    const draft = await file(ada, "Draft");
    await save(draft.id, ada, "empty", []);
    const arriving = await add(draft.id, ada, two);
    assert.equal(typeof arriving.unusedSince, "number");
    assert.deepEqual(await sweepIn(29), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual((await capability(filePartOperations.clean, { id: draft.id }, ada)).body, { id: draft.id, removed: [], bytes: 0 });
    // The save that names it arrives: it is in use.
    await save(draft.id, ada, "with the picture", [sha256(two)]);
    assert.equal((await list(draft.id, ada))[0].unusedSince, undefined);
    assert.deepEqual(await sweepIn(1000), { files: 0, parts: 0, bytes: 0 });

    // What is no list of part names refuses the save, which keeps nothing.
    const refused = await call("PUT", routes.fileContent(draft.id), { content: { text: "x" }, preview: "x", parts: ["../etc"] }, ada);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal((await list(draft.id, ada))[0].unusedSince, undefined);
  });

  test(`OD2-AT-06 on ${where}: the file's owner removes its unused parts at once over HTTP and MCP, never a part in use, and nobody else does`, async (context) => {
    const { add, call, capability, file, names, person, published, save, share, stored, tool, used } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const lee = await person("lee", "member");
    const mallory = await person("mallory", "member");
    const plan = await file(ada, "Plan");
    const [kept, first, second] = [randomBytes(900), randomBytes(2100), randomBytes(1300)];
    const [keptName, firstName, secondName] = [sha256(kept), sha256(first), sha256(second)];
    for (const bytes of [kept, first, second]) await add(plan.id, ada, bytes);
    await save(plan.id, ada, "all", [keptName, firstName, secondName]);
    await save(plan.id, ada, "one fewer", [keptName, secondName]);
    await share(plan.id, "grace", "editor", ada);
    await share(plan.id, "lee", "viewer", ada);

    // An editor, a reader and a stranger remove nothing, over HTTP or MCP.
    for (const who of [grace, lee, mallory]) {
      assert.ok([403, 404].includes((await capability(filePartOperations.clean, { id: plan.id }, who)).status));
      assert.equal((await tool(filePartOperations.clean, { id: plan.id }, who)).refused, true);
    }
    assert.equal((await capability(filePartOperations.clean, { id: plan.id }, {})).status, 401);
    assert.deepEqual(await names(plan.id, ada), [keptName, firstName, secondName].sort());

    // The owner, over HTTP: the unused part goes at once and leaves the storage; the parts in use stay.
    const before = await used(ada);
    const cleaned = await capability(filePartOperations.clean, { id: plan.id }, ada);
    assert.equal(cleaned.status, 200, JSON.stringify(cleaned.body));
    const answer = cleaned.body as FilePartsCleaned;
    assert.deepEqual({ id: answer.id, bytes: answer.bytes, names: answer.removed.map((part) => part.name) }, { id: plan.id, bytes: 2100, names: [firstName] });
    assert.deepEqual(await names(plan.id, ada), [keptName, secondName].sort());
    assert.equal(await used(ada), before - 2100);
    assert.equal(await stored(), 2);

    // And over MCP, after another picture was taken out; a second call finds nothing left to remove.
    await save(plan.id, ada, "one", [keptName]);
    const overMcp = await tool(filePartOperations.clean, { id: plan.id }, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual((overMcp.body as FilePartsCleaned).removed.map((part) => part.name), [secondName]);
    assert.deepEqual((await tool(filePartOperations.clean, { id: plan.id }, ada)).body, { id: plan.id, removed: [], bytes: 0 });
    assert.deepEqual(await names(plan.id, ada), [keptName]);
    // One event for each removal, whatever order the outbox lists them in.
    assert.deepEqual((await published(REMOVED)).sort((left, right) => Number(right.bytes) - Number(left.bytes)), [
      { id: plan.id, kind: "doc", reason: "cleaned", names: [firstName], bytes: 2100 },
      { id: plan.id, kind: "doc", reason: "cleaned", names: [secondName], bytes: 1300 },
    ]);

    // A file in Trash is refused, and keeps what it has for when it is restored.
    await save(plan.id, ada, "none", []);
    assert.equal((await capability("drive.file.trash", { id: plan.id }, ada)).status, 200);
    assert.equal((await capability(filePartOperations.clean, { id: plan.id }, ada)).status, 409);
    assert.equal(await stored(), 1);

    // In a shared drive the file's managers clean it; a content manager, who may not delete for good, does not.
    const assets = (await capability(teamDriveOperations.create.id, { name: "Assets" }, ada)).body as TeamDrive;
    for (const [user, role] of [["grace", "manager"], ["lee", "contentManager"]]) {
      assert.equal((await capability(teamDriveOperations.addMember.id, { id: assets.id, userId: user, role }, ada)).status, 200);
    }
    const made = await call("POST", routes.files, { kind: "doc", name: "Poster", parentId: assets.id }, ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const poster = made.body as FileView;
    const [shown, hidden] = [randomBytes(400), randomBytes(500)];
    await add(poster.id, ada, shown);
    await add(poster.id, ada, hidden);
    await save(poster.id, ada, "both", [sha256(shown), sha256(hidden)]);
    await save(poster.id, ada, "one", [sha256(shown)]);
    assert.ok([403, 404].includes((await capability(filePartOperations.clean, { id: poster.id }, lee)).status));
    assert.equal((await tool(filePartOperations.clean, { id: poster.id }, lee)).refused, true);
    const byManager = await capability(filePartOperations.clean, { id: poster.id }, grace);
    assert.equal(byManager.status, 200, JSON.stringify(byManager.body));
    assert.deepEqual((byManager.body as FilePartsCleaned).removed.map((part) => part.name), [sha256(hidden)]);
    assert.deepEqual(await names(poster.id, grace), [sha256(shown)]);
  });

  test(`OD2 on ${where}: a part a person's kept draft may name stays while the draft is kept, and the draft kept as a copy has it`, async (context) => {
    const { add, capability, file, names, person, read, save, share, sweepIn } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const plan = await file(ada, "Plan");
    const [kept, dropped] = [randomBytes(900), randomBytes(1100)];
    const [keptName, droppedName] = [sha256(kept), sha256(dropped)];
    await add(plan.id, ada, kept);
    await add(plan.id, ada, dropped);
    const both = await save(plan.id, ada, "both", [keptName, droppedName]);
    await share(plan.id, "grace", "editor", ada);

    // Grace's save meets a conflict, and the page keeps her content, which shows both pictures, as her draft.
    const keptDraft = await capability(draftOperations.keep, { id: plan.id, content: { text: "both, as Grace changed it" }, preview: "both", base: both.savedAt }, grace);
    assert.equal(keptDraft.status, 200, JSON.stringify(keptDraft.body));
    // Ada takes one picture out. Drive cannot know what Grace's draft names: the file loses nothing while it is kept.
    await save(plan.id, ada, "one", [keptName]);
    assert.deepEqual(await sweepIn(31), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual((await capability(filePartOperations.clean, { id: plan.id }, ada)).body, { id: plan.id, removed: [], bytes: 0 });
    assert.deepEqual(await names(plan.id, ada), [keptName, droppedName].sort());

    // Grace keeps her draft as a copy: it owns both pictures, bytes and all.
    const copied = await capability(draftOperations.copy, { id: plan.id }, grace);
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    const copy = copied.body as FileView;
    assert.deepEqual(await names(copy.id, grace), [keptName, droppedName].sort());
    assert.deepEqual((await read(copy.id, droppedName, grace)).rawPayload, dropped);

    // The draft is gone: the part Ada's content left unused goes from the original, and the copy keeps its own.
    assert.deepEqual(await sweepIn(31), { files: 1, parts: 1, bytes: 1100 });
    assert.deepEqual(await names(plan.id, ada), [keptName]);
    assert.deepEqual((await read(copy.id, droppedName, grace)).rawPayload, dropped);
  });

  test(`OD2 on ${where}: content written without a word of parts, keeping the file's revision, makes what its content declared unknown`, async (context) => {
    const { add, call, capability, file, names, person, save, server, sweepIn } = await on(context, engine);
    const ada = await person("ada", "member");
    const ways = {
      // The route that stores the content of a file moved in from the browser; the entry keeps its dates.
      "an imported snapshot": async (id: string) => (await call("PUT", routes.importedSnapshot(id), { text: "may name both again" }, ada)).status,
      // Bytes put into an editor's file, as one waiting to convert an Office file takes them; its revision stays.
      "bytes put into a document": async (id: string) => (await server.app.inject({
        method: "PUT", url: routes.fileBytes(id), payload: randomBytes(64), headers: { host: "127.0.0.1:4999", ...ada, "content-type": "application/octet-stream" },
      })).statusCode,
    };
    for (const [way, write] of Object.entries(ways)) {
      const plan = await file(ada, way);
      const [kept, dropped] = [randomBytes(700), randomBytes(800)];
      const [keptName, droppedName] = [sha256(kept), sha256(dropped)];
      await add(plan.id, ada, kept);
      await add(plan.id, ada, dropped);
      await save(plan.id, ada, "both", [keptName, droppedName]);
      await save(plan.id, ada, "one", [keptName]);
      const written = await write(plan.id);
      assert.ok([200, 204].includes(written), `${way}: ${written}`);
      // What the content now names is not known: nothing goes, by the pass or at once.
      assert.deepEqual(await sweepIn(31), { files: 0, parts: 0, bytes: 0 }, way);
      assert.deepEqual((await capability(filePartOperations.clean, { id: plan.id }, ada)).body, { id: plan.id, removed: [], bytes: 0 }, way);
      assert.deepEqual(await names(plan.id, ada), [keptName, droppedName].sort(), way);
      // The next save that says so is believed, and what it leaves unused is unused from that save.
      await save(plan.id, ada, "one again", [keptName]);
      assert.deepEqual(await sweepIn(29), { files: 0, parts: 0, bytes: 0 }, way);
      assert.deepEqual(await sweepIn(31), { files: 1, parts: 1, bytes: 800 }, way);
      assert.deepEqual(await names(plan.id, ada), [keptName], way);
    }
  });

  test(`OD2 on ${where}: a limit on parts lowered below what a document owns stops no save that names the parts it owns`, async (context) => {
    const { add, call, capability, documents, file, list, person, save, share } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const admin = await person("root", "admin");
    const plan = await file(ada, "Plan");
    const pictures = [randomBytes(300), randomBytes(400), randomBytes(500)];
    const owned = pictures.map(sha256);
    for (const bytes of pictures) await add(plan.id, ada, bytes);
    await save(plan.id, ada, "three", owned);
    await share(plan.id, "grace", "editor", ada);

    // An administrator lowers the most parts of one file below the three the document owns.
    const lowered = await capability("admin.setting.change", { key: "files.maxPartsPerFile", value: 2, expectedVersion: 0 }, admin);
    assert.equal(lowered.status, 200, JSON.stringify(lowered.body));
    // Saves that name the parts it owns go on: the owner's, an editor's, and a module's through the documents port.
    await save(plan.id, ada, "three again", owned);
    const saved = await save(plan.id, grace, "three, by Grace", owned);
    await documents().save({ workspace: "default", user: "ada" }, plan.id, { snapshot: { text: "three, by a module" }, preview: "three", parts: { names: owned } }, saved.savedAt!);
    assert.ok((await list(plan.id, ada)).every((part) => part.unusedSince === undefined));
    // The limit still holds for more: a list longer than both the limit and what the file owns is refused whole.
    const more = await call("PUT", routes.fileContent(plan.id), { content: { text: "four" }, preview: "four", parts: [...owned, "a".repeat(64)] }, ada);
    assert.equal(more.status, 400, JSON.stringify(more.body));
    assert.match(JSON.stringify(more.body), /too_many_parts/);
  });

  test(`OD2-AT-07 on ${where}: the period of grace is the deployment's setting, and an organization's administrators change it`, async (context) => {
    const { add, capability, file, names, person, save, sweepIn } = await on(context, engine, { WORKSPACE_FILES_UNUSED_PART_DAYS: "7" });
    const ada = await person("ada", "member");
    const plan = await file(ada, "Plan");
    const picture = randomBytes(500);
    await add(plan.id, ada, picture);
    await save(plan.id, ada, "with", [sha256(picture)]);
    await save(plan.id, ada, "without", []);
    assert.deepEqual(await sweepIn(6), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual(await sweepIn(8), { files: 1, parts: 1, bytes: 500 });
    assert.deepEqual(await names(plan.id, ada), []);

    // In Admin the organization keeps unused parts longer than the deployment does.
    const admin = await person("root", "admin");
    const changed = await capability("admin.setting.change", { key: "files.unusedPartDays", value: 10, expectedVersion: 0 }, admin);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const poster = await file(ada, "Poster");
    const another = randomBytes(600);
    await add(poster.id, ada, another);
    await save(poster.id, ada, "with", [sha256(another)]);
    await save(poster.id, ada, "without", []);
    assert.deepEqual(await sweepIn(8), { files: 0, parts: 0, bytes: 0 });
    assert.deepEqual(await sweepIn(11), { files: 1, parts: 1, bytes: 600 });
  });
}
