import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { NotificationPage } from "@open-workspace/core/notification";
import { officeMentionAnchorOf, officeMentionInstruction, type OfficeMentions } from "@open-workspace/core/office-mention";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Mentions in the text of Office documents (MN2, decision 0094, points 4 and 6), through the server as it is put
 * together, on both databases. A mention is written as the page writes it, a FIELD whose instruction names the person,
 * in a changeset submitted to the collaboration service; the server reads what was committed, compares it with the
 * revision before and publishes office.mention.created and office.mention.removed, which the notifications module
 * holds for the organization's delay (MN1). The package's scenarios, by name: a committed mention is told once; a later
 * commit that keeps it tells nobody again; removing it publishes its removal; a person who is no member, or who may not
 * read the document, is not told; a field forced into a formula is refused, from a session and from a program's tool;
 * programs read each mention with the person's id and current name over HTTP and MCP.
 */

const MODULES = "files,drive,organization,authorization,admin,localization,notifications,office,exchange,testmentions";

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 40_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
/** Longer than the delay and the worker's passes after it: what is not told by then is not told. */
const pastTheDelay = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 2500));

/**
 * "@" and a name as a field, the way the page writes a mention: picked in the document `pickedIn` names, with the
 * mention's own id, which a pasted copy keeps under a range id of its own.
 */
function field(person: string, name: string, rangeId: string, pickedIn: string, mentionId = rangeId) {
  const dataStream = `\u001f@${name}\u001e`;
  return {
    dataStream,
    customRanges: [{ rangeType: 1, rangeId, startIndex: 0, endIndex: dataStream.length - 1, wholeEntity: false,
      properties: { fieldType: "APP_MENTION", instruction: officeMentionInstruction(person), sourceKind: "complex", pickedIn, mentionId } }],
  };
}
/** A change of a document's body: text-x actions, as the editor sends them. */
const bodyEdit = (unitId: string, actions: object[]) => ({ id: "doc.mutation.rich-text-editing", params: { unitId, actions: ["body", { et: "text-x", e: actions }], textRanges: null } });

async function workspace(context: TestContext, database: "sqlite" | "postgres", delaySeconds: number, workerInterval = "50") {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let collaboration!: Collaboration;
  const probe: ServerModule = {
    manifest: { id: "testmentions", version: "1.0.0", platform: 1, requires: [COLLABORATION] },
    start(_host, services) { collaboration = services.get(COLLABORATION); return {}; },
  };
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: workerInterval, WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, probe]);
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T>(id: string, input: object, headers: Headers): Promise<{ isError?: boolean; value: T }> => {
    const result = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers)).body.result as { isError?: boolean; content: { text: string }[] };
    const text = result.content[0].text;
    // A text output comes as it is, anything else as JSON.
    const value = (() => { try { return JSON.parse(text); } catch { return text; } })();
    return { ...(result.isError ? { isError: true } : {}), value: (result.isError ? text : value) as T };
  };
  const hedy = await server.person("hedy", "owner");
  const ada = await server.person("ada", "member");
  const bob = await server.person("bob", "member");
  const carol = await server.person("carol", "member");
  await ok("admin.setting.change", { key: "notifications.mention.delaySeconds", value: delaySeconds, expectedVersion: 0 }, hedy);
  const asAda: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "ada", kind: "person" }, channel: "page", scopes: ["read", "write"], requestId: "ada-session" };
  const caller = { workspace: "default", user: "ada", context: asAda };
  /**
   * A person's change to a document, as an editor's session of theirs submits it: Ada's unless named, each from a
   * session of its own, so that nothing is told apart by the session it came from.
   */
  const submit = async (file: string, mutations: { id: string; params: object }[], who = "ada", channel: ExecutionContext["channel"] = "page") => {
    const as = { workspace: "default", user: who, context: { ...asAda, actor: { id: who, name: who, kind: "person" as const }, channel, requestId: randomUUID() } };
    const { revision } = await collaboration.read(as, file);
    return collaboration.submit(as, file, mutations, revision);
  };
  const events = async (type: string) => (await server.database.work.outbox.list({ workspace: "default", type, limit: 100 }))
    .map((event) => event.data as { mention: { id: string; anchor: { kind: string; id: string }; resource: { id: string } }; author?: { id: string }; readable?: boolean; order?: number }).reverse();
  const list = (who: Headers) => ok<NotificationPage>("notifications.notification.list", {}, who);
  const pending = async (who: Headers) => (await ok<{ mentions: unknown[] }>("notifications.mention.pending", {}, who)).mentions.length;
  return { ...server, ok, tool, hedy, ada, bob, carol, submit, events, list, pending, collaboration: () => collaboration, caller };
}

for (const database of ["sqlite", "postgres"] as const) {
test(database + ": a mention committed in a document's text is told once to a member who may read it, and its removal is published; nobody else is told", async (context) => {
  const { ok, tool, app, ada, bob, carol, submit, events, list, database: stored } = await workspace(context, database, 1);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Launch plan" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

  // Ada writes "Ask @bob, @carol and @zed" at the start of the body: bob may read the document, carol is a member who may
  // not, zed belongs to no organization here.
  await submit(doc.id, [bodyEdit(doc.id, [
    { t: "i", body: { dataStream: "Ask " }, len: 4 },
    { t: "i", body: field("bob", "bob", "r-bob", doc.id), len: 6 },
    { t: "i", body: { dataStream: ", " }, len: 2 },
    { t: "i", body: field("carol", "carol", "r-carol", doc.id), len: 8 },
    { t: "i", body: { dataStream: " and " }, len: 5 },
    { t: "i", body: field("zed", "zed", "r-zed", doc.id), len: 6 },
  ])]);
  // Published for the members named, carol included: whether they may read the document is not told to its other
  // readers, and is asked when the delay ends. zed belongs to no organization here and is named nowhere.
  const published = await until(() => events("office.mention.created"), (found) => found.length >= 2);
  assert.deepEqual(published.map((event) => event.mention.id).sort(), ["bob", "carol"]);
  assert.deepEqual(published.find((event) => event.mention.id === "bob"), {
    mention: { kind: "person", id: "bob", resource: { workspace: "default", type: "drive.file", id: doc.id }, anchor: { kind: "text", id: `${doc.id}/r-bob` } },
    author: { id: "ada", kind: "person" }, readable: true, order: published.find((event) => event.mention.id === "bob")!.order,
  });
  // Told after the delay, once, with the document's link.
  const told = await until(() => list(bob), (page) => page.notifications.length === 1);
  assert.deepEqual([told.notifications[0].title, told.notifications[0].category, told.notifications[0].app, told.notifications[0].link], ["ada mentioned you", "mention", "office", `/#/file/${doc.id}?mentionId=r-bob`]);

  // A later commit that keeps the mention, typing elsewhere and then deleting a letter, tells nobody again.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: { dataStream: "Hi. " }, len: 4 }])]);
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 1 }])]);
  await pastTheDelay(1);
  assert.equal((await events("office.mention.created")).length, 2, "each mention is published once");
  assert.equal((await list(bob)).notifications.length, 1);
  // Carol, who may not read the document, and zed, who is no member, were told nothing (the owner, 2026-12-11).
  assert.deepEqual((await list(carol)).notifications, []);

  // Programs read each mention with the person's id and name, over HTTP and over MCP.
  const program = await app("Ada's assistant", ada);
  const listed = await ok<OfficeMentions>("office.mention.list", { id: doc.id }, ada);
  assert.deepEqual(listed.mentions.map((mention) => [mention.person, mention.place, mention.segment, mention.anchor.id]), [
    [{ id: "bob", name: "bob" }, "text", "body", `${doc.id}/r-bob`],
    [{ id: "carol", name: "carol" }, "text", "body", `${doc.id}/r-carol`],
    [{ id: "zed", name: "zed" }, "text", "body", `${doc.id}/r-zed`],
  ]);
  assert.deepEqual((await tool<OfficeMentions>("office.mention.list", { id: doc.id }, program.headers)).value.mentions, listed.mentions);
  // A renamed person reads right (PAT-05): the text shows the name the directory has now.
  await stored.accounts.putUser({ id: "bob", name: "Robert", email: "bob@example.com" }, Date.now(), true);
  // A text answer comes over HTTP as a JSON string.
  assert.equal(JSON.parse(await ok<string>("office.doc.read", { id: doc.id }, ada)), "i. Ask @Robert, @carol and @zed");
  assert.ok(String((await tool<string>("office.doc.read", { id: doc.id }, program.headers)).value).includes("i. Ask @Robert, @carol and @zed"));
  assert.equal((await ok<OfficeMentions>("office.mention.list", { id: doc.id }, ada)).mentions[0].person.name, "Robert");

  // Taking the mention out ("i. Ask " is 7 characters before it) publishes its removal, for that person and anchor.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "r", len: 7 }, { t: "d", len: 6 }])]);
  const [removed] = await until(() => events("office.mention.removed"), (found) => found.length >= 1);
  assert.deepEqual({ ...removed, order: 0 }, {
    mention: { kind: "person", id: "bob", resource: { workspace: "default", type: "drive.file", id: doc.id }, anchor: { kind: "text", id: `${doc.id}/r-bob` } },
    reason: "removed", order: 0,
  });
  assert.ok((removed as { order?: number }).order! > (published[0] as { order?: number }).order!, "a removal's order is its revision, after the mention's");
});

test(database + ": a mention held and removed before the delay ends tells nobody; a field forced into a formula is refused, and a cell's mention is read by programs", async (context) => {
  // Long enough for a program to read the mention before it is taken out again.
  const { ok, tool, app, ada, bob, submit, events, list, collaboration, caller, capability } = await workspace(context, database, 30);
  const program = await app("Ada's assistant", ada);
  const sheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Budget", rows: [["Owner"]] }, ada);
  await ok("drive.access.grant", { id: sheet.id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
  const { sheets: [first] } = await ok<{ sheets: { id: string }[] }>("office.range.list", { id: sheet.id }, ada);
  const cell = (body: object | null) => ({ id: "sheet.mutation.set-range-values", params: { unitId: sheet.id, subUnitId: first.id,
    cellValue: { 1: { 0: body === null ? null : { p: { id: "__INTERNAL_EDITOR__DOCS_NORMAL", documentStyle: {}, body } } } } } });
  const text = field("bob", "bob", "r-cell", sheet.id);
  await submit(sheet.id, [cell({ dataStream: `Ask ${text.dataStream}\r\n`, paragraphs: [{ startIndex: 10 }],
    customRanges: text.customRanges.map((range) => ({ ...range, startIndex: 4, endIndex: 9 })) })]);
  await until(() => events("office.mention.created"), (found) => found.length === 1);
  assert.deepEqual((await events("office.mention.created"))[0].mention.anchor, { kind: "cell", id: `${sheet.id}/r-cell` });

  // Programs read the cell's text and who it mentions, where they read null before.
  const read = await ok<{ values: unknown[][]; mentions?: Record<string, { id: string; name: string }[]> }>("office.sheet.read", { id: sheet.id }, ada);
  assert.deepEqual([read.values, read.mentions], [[["Owner"], ["Ask @bob"]], { A2: [{ id: "bob", name: "bob" }] }]);
  assert.deepEqual((await tool<typeof read>("office.sheet.read", { id: sheet.id }, program.headers)).value.mentions, read.mentions);
  assert.deepEqual((await ok<OfficeMentions>("office.mention.list", { id: sheet.id }, ada)).mentions.map((mention) => [mention.place, mention.sheetId, mention.cell]), [["cell", first.id, "A2"]]);

  // Emptied before the delay ends: its removal is published and Bob is never told.
  await submit(sheet.id, [cell(null)]);
  await until(() => events("office.mention.removed"), (found) => found.length === 1);
  await pastTheDelay(30);
  assert.deepEqual((await list(bob)).notifications, []);

  // A field forced into a formula is refused where the change is submitted, as a session sends it...
  const { revision } = await collaboration().read(caller, sheet.id);
  await assert.rejects(collaboration().submit(caller, sheet.id, [{ id: "sheet.mutation.set-range-values", params: { unitId: sheet.id, subUnitId: first.id,
    cellValue: { 2: { 0: { f: "=1+\u001f@bob\u001e" } } } } }], revision), (error: Error & { code?: string }) => error.code === "invalid_input" && /formula/.test(error.message));
  // ...and as a program's tool writes it, over HTTP and over MCP.
  const forced = { id: sheet.id, cell: "A3", rows: [["=1+\u001f@bob\u001e"]] };
  const refused = await capability("office.sheet.write", forced, ada);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal((await tool("office.sheet.write", forced, program.headers)).isError, true);
  assert.deepEqual((await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet.id }, ada)).values, [["Owner"]]);
  assert.equal((await events("office.mention.created")).length, 1);
});

test(database + ": a mention taken out right after it was written tells nobody, whichever delivery reaches the outbox first", async (context) => {
  // The worker at its default interval, so that the two commits' deliveries are handed out in one pass.
  const { ok, ada, bob, submit, events, list } = await workspace(context, database, 20, "1000");
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Quick slips" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  // Twenty slips of the hand: Bob picked, and taken out again by the next commit.
  for (let slip = 0; slip < 20; slip += 1) {
    await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", `r-${slip}`, doc.id), len: 6 }])]);
    await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 6 }])]);
  }
  await until(() => events("office.mention.removed"), (found) => found.length === 20, 90_000);
  await until(() => events("office.mention.created"), (found) => found.length === 20, 90_000);
  await pastTheDelay(20);
  assert.deepEqual((await list(bob)).notifications.filter((entry) => entry.app === "office"), [], "nobody is told of a mention that is not there");
});

test(database + ": a person is told only of a mention newly picked for them: a paste, a move, a restore, a copied document or sheet tells nobody", async (context) => {
  const { ok, ada, bob, submit, events, list, collaboration, caller } = await workspace(context, database, 1);
  const office = async (who = bob) => (await list(who)).notifications.filter((entry) => entry.app === "office" && entry.category === "mention");
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Picked once" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  const created = async (file: string) => (await events("office.mention.created")).filter((event) => event.mention.resource.id === file);

  // Picked: told once.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-one", doc.id), len: 6 }])]);
  await until(() => office(), (found) => found.length === 1);
  // Pasted again within the document: the same range id, the same mention.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "r", len: 6 }, { t: "i", body: field("bob", "bob", "r-one-pasted", doc.id, "r-one"), len: 6 }])]);
  // Pasted from another document: picked there, not here.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-elsewhere", "another-document"), len: 6 }])]);
  // Both copies of r1 taken out, then put back, as a Redo or a version restore does, after Bob was told: not told again.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 18 }])]);
  await until(() => events("office.mention.removed"), (found) => found.some((event) => event.mention.anchor.id === `${doc.id}/r-one`));
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-one", doc.id), len: 6 }])]);
  // A copy of the document carries the mention, and its first commit tells nobody either.
  const copy = await ok<{ id: string }>("drive.file.copy", { id: doc.id }, ada);
  await submit(copy.id, [bodyEdit(copy.id, [{ t: "i", body: field("bob", "bob", "r-one-in-copy", doc.id, "r-one"), len: 6 }])]);
  await submit(copy.id, [bodyEdit(copy.id, [{ t: "d", len: 6 }])]);

  // A workbook whose second sheet is a duplicate of the first.
  const sheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Owners", rows: [["Owner"]] }, ada);
  await ok("drive.access.grant", { id: sheet.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  const { sheets: [first] } = await ok<{ sheets: { id: string }[] }>("office.range.list", { id: sheet.id }, ada);
  const owner = field("bob", "bob", "r-cell", sheet.id);
  await submit(sheet.id, [{ id: "sheet.mutation.set-range-values", params: { unitId: sheet.id, subUnitId: first.id, cellValue: { 1: { 0: { p: { id: "d", documentStyle: {},
    body: { dataStream: `${owner.dataStream}\r\n`, paragraphs: [{ startIndex: 6 }], customRanges: owner.customRanges } } } } } } }]);
  await until(() => office(), (found) => found.length === 2);
  const { snapshot } = await collaboration().read(caller, sheet.id) as { snapshot: { sheets: Record<string, Record<string, unknown>> } };
  await submit(sheet.id, [{ id: "sheet.mutation.insert-sheet", params: { unitId: sheet.id, index: 1, isCopy: true, sheet: { ...snapshot.sheets[first.id], id: "copy-1", name: "Owners (copy)" } } }]);

  await pastTheDelay(1);
  // Published when picked and, within the longest delay, when put back; the paste, the copies and the field from elsewhere published nothing.
  assert.deepEqual([...new Set((await created(doc.id)).map((event) => event.mention.anchor.id))], [`${doc.id}/r-one`]);
  assert.deepEqual(await created(copy.id), []);
  assert.deepEqual((await created(sheet.id)).map((event) => event.mention.anchor.id), [`${sheet.id}/r-cell`]);
  assert.equal((await office()).length, 2, "Bob was told once of each mention picked for him");
});

test(database + ": a mention newly picked, taken out and put back within the delay, as a cut and paste or Undo and Redo does, is held again and told once", async (context) => {
  const { ok, ada, bob, submit, events, list } = await workspace(context, database, 30);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Cut and paste" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  const pending = async () => (await ok<{ mentions: unknown[] }>("notifications.mention.pending", {}, ada)).mentions.length;
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-cut", doc.id), len: 6 }])]);
  await until(pending, (count) => count === 1);
  // Cut: the hold is dropped, and Ada's notice has nothing to show.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 6 }])]);
  await until(pending, (count) => count === 0);
  // Pasted back, with a range id of its own and the mention's id: held again, and Ada's notice shows it again.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-pasted", doc.id, "r-cut"), len: 6 }])]);
  await until(pending, (count) => count === 1);
  await until(() => list(bob), (page) => page.notifications.filter((entry) => entry.app === "office").length === 1, 60_000);
  await pastTheDelay(3);
  assert.equal(await pending(), 0);
  assert.equal((await list(bob)).notifications.filter((entry) => entry.app === "office").length, 1, "told once");
  assert.equal((await events("office.mention.created")).length, 2);
});

test(database + ": a mention taken out is never told, whoever takes it out and whomever they may find in the directory", async (context) => {
  const { ok, hedy, bob, submit, events, list } = await workspace(context, database, 20);
  // Bob is hidden from the directory: Hedy, who administers it, may find him; Ada may not.
  await ok("organization.directory.profile.update", { userId: "bob", hiddenFromDirectory: true }, hedy);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Hidden" }, hedy);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "ada" }, role: "editor" }, hedy);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, hedy);
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-hidden", doc.id), len: 6 }])], "hedy");
  await until(() => events("office.mention.created"), (found) => found.length === 1);
  // Ada deletes it within the delay: its removal is published, and Bob is not told.
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 6 }])]);
  await until(() => events("office.mention.removed"), (found) => found.length === 1);
  await pastTheDelay(20);
  assert.deepEqual((await list(bob)).notifications.filter((entry) => entry.app === "office"), []);
});

test(database + ": a field written without saying where it was picked is a program's mention and told; from an editor's session it is what an import or a paste brought, and tells nobody", async (context) => {
  const { ok, ada, bob, submit, events, list } = await workspace(context, database, 1);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Written by a program" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  const unsaid = (rangeId: string) => {
    const written = field("bob", "bob", rangeId, doc.id);
    for (const range of written.customRanges) {
      const properties = range.properties as Record<string, unknown>;
      delete properties.pickedIn;
      delete properties.mentionId;
    }
    return [bodyEdit(doc.id, [{ t: "i", body: written, len: 6 }])];
  };
  await submit(doc.id, unsaid("r-imported"));
  await submit(doc.id, unsaid("r-program"), "ada", "http");
  await until(() => list(bob), (page) => page.notifications.filter((entry) => entry.app === "office").length === 1);
  await pastTheDelay(1);
  assert.deepEqual((await events("office.mention.created")).map((event) => event.mention.anchor.id), [`${doc.id}/r-program`]);
  assert.equal((await list(bob)).notifications.filter((entry) => entry.app === "office").length, 1);
});

test(database + ": a mention taken out by one member and put back by another within the delay is still its author's, held again and told once; put back after the delay, by anyone or by restoring a version, it tells nobody again", async (context) => {
  const { ok, hedy, ada, bob, carol, submit, events, list, collaboration, caller } = await workspace(context, database, 30);
  const office = async () => (await list(bob)).notifications.filter((entry) => entry.app === "office");
  const pending = async (who: Headers) => (await ok<{ mentions: { person: { id: string } }[] }>("notifications.mention.pending", {}, who)).mentions.length;
  // Hidden from the directory: Hedy, who administers it, may find Bob; Ada and Carol may not.
  await ok("organization.directory.profile.update", { userId: "bob", hiddenFromDirectory: true }, hedy);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Two members" }, hedy);
  for (const id of ["ada", "carol"]) await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id }, role: "editor" }, hedy);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, hedy);
  const put = (rangeId: string) => [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", rangeId, doc.id, "r-two"), len: 6 }])];
  const cut = [bodyEdit(doc.id, [{ t: "d", len: 6 }])];
  await submit(doc.id, put("r-two"), "hedy");
  await until(() => pending(hedy), (count) => count === 1);
  const { revision: held } = await collaboration().read(caller, doc.id);
  await submit(doc.id, cut, "ada");
  await until(() => pending(hedy), (count) => count === 0);
  await submit(doc.id, put("r-two-pasted"), "carol");
  await until(() => pending(hedy), (count) => count === 1);
  assert.deepEqual([await pending(ada), await pending(carol)], [0, 0], "whoever moves it does not become its author");
  const [first, back] = await events("office.mention.created") as { author?: { id: string }; putBackAfter?: number }[];
  assert.deepEqual([first.author?.id, first.putBackAfter, back.author?.id, typeof back.putBackAfter], ["hedy", undefined, "hedy", "number"]);
  await until(office, (found) => found.length === 1, 60_000);

  // After the delay: cut and pasted by Ada, then taken out and brought back as a version, as the editor's history does.
  await submit(doc.id, cut, "ada");
  await submit(doc.id, put("r-two-again"), "ada");
  await submit(doc.id, cut, "carol");
  await submit(doc.id, [{ id: "univer.mutation.revert-version", params: { unitId: doc.id, revision: held } }], "carol");
  assert.deepEqual((await ok<OfficeMentions>("office.mention.list", { id: doc.id }, hedy)).mentions.map((mention) => mention.person.id), ["bob"], "the version is back");
  await pastTheDelay(3);
  assert.equal((await events("office.mention.created")).length, 2, "after the longest delay there is nothing to hold");
  assert.deepEqual([await pending(hedy), await pending(ada), await pending(carol)], [0, 0, 0], "held for nobody");
  assert.equal((await office()).length, 1, "told once, however it comes back");
});

test(database + ": a mention is its author's who first wrote its id, and tells only as they wrote it; where that cannot be known it is nobody's and tells nobody", async (context) => {
  const { ok, hedy, ada, bob, carol, submit, events, list, pending } = await workspace(context, database, 20);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Whose mention" }, hedy);
  for (const id of ["ada", "carol"]) await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id }, role: "editor" }, hedy);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, hedy);
  const put = (mentionId: string, change: (properties: Record<string, unknown>) => void = () => undefined, rangeId = `range-${mentionId}`) => {
    const written = field("bob", "bob", rangeId, doc.id, mentionId);
    for (const range of written.customRanges) change(range.properties);
    return [bodyEdit(doc.id, [{ t: "i", body: written, len: 6 }])];
  };
  const words = (text: string) => [bodyEdit(doc.id, [{ t: "i", body: { dataStream: text }, len: text.length }])];
  const cut = [bodyEdit(doc.id, [{ t: "d", len: 6 }])];
  const quiet = (properties: Record<string, unknown>) => { properties.withoutNotifying = true; };
  const told = async (mentionId: string) => (await events("office.mention.created")).filter((event) => event.mention.anchor.id === `${doc.id}/${mentionId}`) as { author?: { id: string }; putBackAfter?: number }[];

  // Made without notifying, it tells nobody, whatever it says later and whoever writes it so or moves it.
  await submit(doc.id, put("m-quiet", quiet), "carol");
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 6 }, { t: "i", body: field("bob", "bob", "range-loud", doc.id, "m-quiet"), len: 6 }])], "carol");
  await submit(doc.id, cut, "ada");
  await submit(doc.id, put("m-quiet"), "ada");
  // Brought from another document, it was picked there.
  await submit(doc.id, put("m-brought", (properties) => { properties.pickedIn = "another-document"; }), "hedy");
  await submit(doc.id, cut, "carol");
  await submit(doc.id, put("m-brought"), "carol");
  // An id the history names as something else first, in somebody's words or as a part of every field.
  await submit(doc.id, words(JSON.stringify(field("bob", "bob", "range-words", doc.id, "m-words"))), "ada");
  await submit(doc.id, put("m-words"), "carol");
  await submit(doc.id, put("APP_MENTION"), "carol");
  // A field completed by a second change was written whole by nobody.
  await submit(doc.id, put("m-parts", (properties) => { delete properties.instruction; }), "carol");
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "r", len: 6, coverType: 0, body: { dataStream: "", customRanges: field("bob", "bob", "range-m-parts", doc.id, "m-parts").customRanges } }])], "carol");
  await submit(doc.id, cut, "ada");
  await submit(doc.id, put("m-parts"), "ada");
  // The id of one person's mention, for another person.
  await submit(doc.id, put("m-hers"), "hedy");
  await until(() => told("m-hers"), (found) => found.length === 1);
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("carol", "carol", "range-carol", doc.id, "m-hers"), len: 8 }])], "ada");
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "d", len: 14 }])], "ada");

  // Ada's mention, put back by Carol, is still Ada's; put back saying that it tells nobody, it tells nobody.
  await submit(doc.id, put("m-ada"), "ada");
  await until(() => pending(ada), (count) => count === 1);
  await submit(doc.id, cut, "carol");
  await submit(doc.id, put("m-ada", quiet), "carol");
  await submit(doc.id, cut, "carol");
  await submit(doc.id, put("m-ada", undefined, "range-again"), "carol");
  await until(() => told("m-ada"), (found) => found.length === 2);
  assert.deepEqual((await told("m-ada")).map((event) => [event.author?.id, typeof event.putBackAfter]), [["ada", "undefined"], ["ada", "number"]]);

  // A program's field that does not say where it was picked was told as Ada's; Carol puts it back from an editor, which
  // would tell nobody of such a field of its own: it is still Ada's.
  const unsaid = (rangeId: string) => put("m-program", (properties) => { delete properties.pickedIn; }, rangeId);
  await submit(doc.id, unsaid("r-program"), "ada", "http");
  await until(() => told("m-program"), (found) => found.length === 1);
  await submit(doc.id, cut, "carol");
  await submit(doc.id, unsaid("r-program-pasted"), "carol");
  await until(() => told("m-program"), (found) => found.length === 2);
  assert.deepEqual((await told("m-program")).map((event) => [event.author?.id, typeof event.putBackAfter]), [["ada", "undefined"], ["ada", "number"]]);

  await pastTheDelay(20);
  for (const id of ["m-quiet", "m-brought", "m-words", "APP_MENTION", "m-parts"]) assert.deepEqual(await told(id), [], id);
  assert.deepEqual((await events("office.mention.created")).map((event) => [event.mention.anchor.id.split("/")[1], event.mention.id, event.author?.id]),
    [["m-hers", "bob", "hedy"], ["m-ada", "bob", "ada"], ["m-ada", "bob", "ada"], ["m-program", "bob", "ada"], ["m-program", "bob", "ada"]]);
  assert.deepEqual((await list(carol)).notifications.filter((entry) => entry.app === "office" && entry.category === "mention"), []);
  assert.equal((await list(bob)).notifications.filter((entry) => entry.app === "office").length, 2, "Ada's two, each told once");
});

test(database + ": a text in a document's data is written whole: a change of some of its letters is refused, and the document keeps what it held", async (context) => {
  const { ok, ada, submit, collaboration, caller } = await workspace(context, database, 1);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Whole texts" }, ada);
  const style = (component: object) => [{ id: "doc.mutation.rich-text-editing", params: { unitId: doc.id, actions: ["documentStyle", "note", component], textRanges: null } }];
  await submit(doc.id, style({ i: "abc" }));
  for (const component of [{ es: [3, "def"] }, { et: "text-unicode", e: [3, "def"] }]) {
    await assert.rejects(submit(doc.id, style(component)), (error: Error & { code?: string }) => error.code === "invalid_input" && /written whole/.test(error.message));
  }
  await submit(doc.id, style({ r: "abc", i: "abcd" }));
  assert.match(JSON.stringify(await collaboration().read(caller, doc.id)), /"note":"abcd"/);
});

test(database + ": whoever only edits around a mention does not become its author", async (context) => {
  const { ok, hedy, submit, events } = await workspace(context, database, 2);
  const sheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Owners", rows: [["Owner"]] }, hedy);
  for (const [id, role] of [["ada", "editor"], ["carol", "editor"], ["bob", "viewer"]]) await ok("drive.access.grant", { id: sheet.id, subject: { kind: "user", id }, role }, hedy);
  const { sheets: [first] } = await ok<{ sheets: { id: string }[] }>("office.range.list", { id: sheet.id }, hedy);
  const cells = (cellValue: object) => [{ id: "sheet.mutation.set-range-values", params: { unitId: sheet.id, subUnitId: first.id, cellValue } }];
  const owner = (before = "", properties: object = {}) => {
    const written = field("bob", "bob", "r-owner", sheet.id), [range] = written.customRanges;
    return { 1: { 0: { p: { id: "d", documentStyle: {}, body: { dataStream: `${before}${written.dataStream}\r\n`, paragraphs: [{ startIndex: before.length + 6 }],
      customRanges: [{ ...range, startIndex: before.length, endIndex: before.length + 5, properties: { ...range.properties, ...properties } }] } } } } };
  };
  await submit(sheet.id, cells(owner()), "carol");
  // Ada writes a word before it: the cell is written whole, with the mention in it.
  const typed = await submit(sheet.id, cells(owner("Ask ")), "ada");
  await submit(sheet.id, cells({ 1: { 0: null } }), "carol");
  await submit(sheet.id, cells(owner("", { pickedAt: typed - 1 })), "carol");
  const found = await until(() => events("office.mention.created"), (all) => all.length === 2);
  assert.deepEqual(found.map((event) => event.author?.id), ["carol", "carol"]);
});

test(database + ": a field that is no mention keeps no other from being told, listed or taken out", async (context) => {
  const { ok, hedy, ada, bob, carol, submit, events, list } = await workspace(context, database, 15);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Mixed fields" }, hedy);
  for (const [id, role] of [["ada", "editor"], ["carol", "editor"], ["bob", "viewer"]]) await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id }, role }, hedy);
  const office = async (who: Headers) => (await list(who)).notifications.filter((entry) => entry.app === "office");
  const put = (person: string, rangeId: string, mentionId = rangeId) => {
    const body = field(person, person, rangeId, doc.id, mentionId);
    return [bodyEdit(doc.id, [{ t: "i", body, len: body.dataStream.length }])];
  };
  await submit(doc.id, put("bob", "m-kept"), "ada");
  await until(() => events("office.mention.created"), (found) => found.length === 1);
  // Imported or pasted fields have a fresh editor range ID and keep their original mention metadata.
  for (const [index, id] of ["m\ud800", "x".repeat(4000), "a\u0007b"].entries()) {
    await submit(doc.id, put("bob", `legacy-field-${index}`, id), "carol");
  }
  // Written after them, a mention is told; the one held before them can still be taken out.
  await submit(doc.id, put("carol", "m-carol"), "ada");
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "r", len: 8 + 18 }, { t: "d", len: 6 }])], "ada");
  await until(() => events("office.mention.removed"), (found) => found.length === 1);
  await until(() => office(carol), (found) => found.length === 1);
  await pastTheDelay(3);
  assert.deepEqual(await office(bob), []);
  assert.deepEqual((await ok<OfficeMentions>("office.mention.list", { id: doc.id }, ada)).mentions.map((mention) => mention.anchor.id), [`${doc.id}/m-carol`]);
  assert.match(JSON.stringify(await ok("office.doc.read", { id: doc.id }, ada)), /@carol/);
});

test(database + ": restoring the version before a mention takes it out, and tells nobody of it", async (context) => {
  const { ok, ada, bob, submit, events, list, collaboration, caller } = await workspace(context, database, 20);
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Restored" }, ada);
  await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: { dataStream: "Plan" }, len: 4 }])]);
  const { revision } = await collaboration().read(caller, doc.id);
  await submit(doc.id, [bodyEdit(doc.id, [{ t: "i", body: field("bob", "bob", "r-restored", doc.id), len: 6 }])]);
  await until(() => events("office.mention.created"), (found) => found.length === 1);
  await submit(doc.id, [{ id: "univer.mutation.revert-version", params: { unitId: doc.id, revision } }]);
  await until(() => events("office.mention.removed"), (found) => found.length === 1);
  await pastTheDelay(20);
  assert.deepEqual((await list(bob)).notifications.filter((entry) => entry.app === "office"), []);
});

test(database + ": a program mentions a person through the document tools, over HTTP and MCP, in a document, a cell and a slide; one who cannot read the document is answered as such and is written only without notifying", async (context) => {
  const { ok, tool, app, capability, ada, bob, carol, events, list, database: stored } = await workspace(context, database, 3);
  const program = await app("Ada's assistant", ada);
  const office = async (who: Headers) => (await list(who)).notifications.filter((entry) => entry.app === "office");
  interface Created { id: string; mention: OfficeMentions["mentions"][number] }
  const share = (id: string) => ok("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Brief", text: "Please ask @Bob about it\nSecond line" }, ada);
  // Bob cannot open it yet: nothing is written, and the answer says why.
  const refused = await capability("office.mention.create", { id: doc.id, person: "bob", replace: "@Bob" }, ada);
  assert.deepEqual([refused.status, refused.body.code, (refused.body.detail as { reason?: string })?.reason], [412, "precondition_failed", "person_cannot_read"], JSON.stringify(refused.body));
  const refusedOverMcp = await tool<string>("office.mention.create", { id: doc.id, person: "bob", replace: "@Bob" }, program.headers);
  assert.equal(refusedOverMcp.isError, true);
  assert.match(String(refusedOverMcp.value), /cannot open this document/);
  assert.deepEqual((await ok<OfficeMentions>("office.mention.list", { id: doc.id }, ada)).mentions, []);
  const misplaced = await capability("office.mention.create", { id: doc.id, person: "bob", share: "viewer", replace: "missing text" }, ada);
  assert.equal(misplaced.status, 400);
  const stillPrivate = await capability("office.mention.list", { id: doc.id }, bob);
  assert.ok([403, 404].includes(stillPrivate.status), JSON.stringify(stillPrivate.body));

  // In place of the words a tool wrote, sharing the document with the role chosen by its author.
  const made = await ok<Created>("office.mention.create", { id: doc.id, person: "bob", replace: "@Bob", share: "viewer" }, ada);
  assert.equal((await ok<OfficeMentions>("office.mention.list", { id: doc.id }, bob)).mentions.length, 1);
  assert.deepEqual([made.mention.person, made.mention.place, made.mention.segment], [{ id: "bob", name: "bob" }, "text", "body"]);
  assert.equal(JSON.parse(await ok<string>("office.doc.read", { id: doc.id }, ada)), "Please ask @bob about it\nSecond line");
  // Someone who may not be told is written only on the caller's word, and is told nothing.
  const quiet = await tool<Created>("office.mention.create", { id: doc.id, person: "carol", text: "cc", withoutNotifying: true }, program.headers);
  assert.equal(quiet.isError, undefined, JSON.stringify(quiet.value));
  assert.equal(quiet.value.mention.withoutNotifying, true);
  assert.equal(JSON.parse(await ok<string>("office.doc.read", { id: doc.id }, ada)), "Please ask @bob about it\nSecond line cc @carol");
  assert.deepEqual((await tool<OfficeMentions>("office.mention.list", { id: doc.id }, program.headers)).value.mentions.map((mention) => [mention.person.id, mention.withoutNotifying]), [["bob", undefined], ["carol", true]]);

  // A cell keeps its words; a formula takes no mention.
  const sheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Owners", rows: [["Owner", "=1+2"]] }, ada);
  await share(sheet.id);
  const cell = await tool<Created>("office.mention.create", { id: sheet.id, person: "bob", cell: "A1" }, program.headers);
  assert.deepEqual([cell.isError, cell.value.mention.place, cell.value.mention.cell], [undefined, "cell", "A1"], JSON.stringify(cell.value));
  assert.deepEqual((await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet.id }, ada)).values, [["Owner @bob", 3]]);
  const formula = await capability("office.mention.create", { id: sheet.id, person: "bob", cell: "B1" }, ada);
  assert.equal(formula.status, 400, JSON.stringify(formula.body));
  assert.match(String(formula.body.message), /formula/);

  // A placeholder on a slide, by the ids office.slide.read gives.
  const deck = await ok<{ id: string }>("office.document.create", { kind: "slide", name: "Review", slides: [{ layout: "title_and_body", title: "Plan", body: "Ask @Bob today\nNext" }] }, ada);
  await share(deck.id);
  const { slides: [slide] } = await ok<{ slides: { id: string; elements: { id: string; role?: string }[] }[] }>("office.slide.read", { id: deck.id }, ada);
  const body = slide.elements.find((element) => element.role === "body")!;
  const shown = await tool<Created>("office.mention.create", { id: deck.id, person: "bob", pageId: slide.id, elementId: body.id, replace: "@Bob" }, program.headers);
  assert.deepEqual([shown.isError, shown.value.mention?.place, shown.value.mention?.pageId, shown.value.mention?.elementId], [undefined, "shape", slide.id, body.id], JSON.stringify(shown.value));
  assert.equal((await ok<{ slides: { elements: { id: string; text?: string }[] }[] }>("office.slide.read", { id: deck.id }, ada)).slides[0].elements.find((element) => element.id === body.id)?.text, "Ask @bob today\nNext");

  // A renamed person reads right on a slide too (PAT-05).
  await stored.accounts.putUser({ id: "bob", name: "Robert", email: "bob@example.com" }, Date.now(), true);
  assert.equal((await tool<{ slides: { elements: { id: string; text?: string }[] }[] }>("office.slide.read", { id: deck.id }, program.headers)).value.slides[0].elements.find((element) => element.id === body.id)?.text, "Ask @Robert today\nNext");

  // Someone nobody here knows is not found, and changes nothing.
  assert.equal((await capability("office.mention.create", { id: doc.id, person: "zed" }, ada)).status, 404);

  // Each of the three is held for Ada, who writes it herself or through her app, and Bob is told once of each.
  const told = await until(() => office(bob), (found) => found.length === 3, 30_000);
  const links = [made, cell.value, shown.value].map(({ mention }) => {
    const { unit, mentionId } = officeMentionAnchorOf(mention.anchor)!;
    return `/#/file/${unit}?${new URLSearchParams({ mentionId })}`;
  });
  assert.deepEqual(told.map((entry) => entry.link).sort(), links.sort());
  await pastTheDelay(3);
  assert.equal((await office(bob)).length, 3);
  assert.deepEqual(await office(carol), []);
  assert.deepEqual((await events("office.mention.created")).map((event) => event.mention.id), ["bob", "bob", "bob"]);

  // The slide's words without the mention: its removal is published, for a shape as for any text.
  await ok("office.slide.change", { id: deck.id, change: "set_body", slide: 1, text: "Nobody" }, ada);
  const removed = await until(() => events("office.mention.removed"), (found) => found.length === 1);
  assert.equal(removed[0].mention.anchor.kind, "shape");
});
}
