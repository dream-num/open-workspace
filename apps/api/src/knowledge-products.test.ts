import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import type { KnowledgePassage, KnowledgeSearchInput, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": search opens current product originals with the caller’s grants and combines contract, Chat and Mail (KAT-01)", async t => {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "product-search-test";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  const mail = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: key }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => { const closed = once(mail, "exit"); mail.kill(); await closed; });
  const [line] = await once(createInterface({ input: mail.stdout! }), "line") as [string];
  const endpoint = /http:\/\/\S+/.exec(line)![0];
  await fetch(`${endpoint}/internal/v1/mailboxes`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-workspace-id": "default" },
    body: JSON.stringify({ workspaceId: "default", address: "grace@openworkspace.test", displayName: "Grace" }),
  });
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,calendar,todos,contacts,mail,sites,chat,knowledge",
    WORKSPACE_SITES_ORIGIN: "http://sites.test", WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await api.person("manager", "owner", "default", 180_000), ada = await api.person("ada", "member", "default", 180_000);
  const bob = await api.person("bob", "member", "default", 180_000);
  const ok = async (id: string, args: object, who: Headers = ada) => {
    const out = await api.capability(id, args, who);
    assert.equal(out.status, 200, id + " " + JSON.stringify(out.body)); return out.body;
  };
  const find = async (query: string, filters: Omit<KnowledgeSearchInput, "query"> = {}, who: Headers = ada) =>
    (await ok("knowledge.search", { query, ranking: "keyword", ...filters }, who) as KnowledgeSearchPage).passages;
  const indexed = async (query: string, filters: Omit<KnowledgeSearchInput, "query">, who: Headers = ada) => {
    let hits: KnowledgePassage[] = [];
    await t.waitFor(async () => {
      hits = await find(query, filters, who);
      assert.equal(hits.length, 1, "The indexed product and its original reader must not return duplicate passages.");
      assert.ok(!hits[0].id.startsWith("source."));
    }, { timeout: 20_000 });
    return hits[0];
  };
  const href = (hit: KnowledgePassage) => {
    assert.equal(hit.anchor.kind, "source");
    return hit.anchor.href;
  };
  const denied = async (hit: KnowledgePassage, who: Headers) => {
    const out = await api.capability("knowledge.passage.get", { id: hit.id }, who);
    assert.equal(out.status, 404, JSON.stringify(out.body));
  };
  const mailbox = "alice@openworkspace.test", word = "Acmerenewal";
  for (const [setting, value] of [["mail.native.mode", "test"], ["mail.native.url", endpoint], ["mail.native.secret", key]]) {
    await ok("admin.setting.change", { key: setting, value, expectedVersion: 0 }, admin);
  }
  await ok("mail.admin.binding.set", { user: "ada", address: mailbox, bound: true }, admin);
  await ok("mail.message.send", { mailbox, to: [mailbox], subject: "Current contract", text: "Details. ".repeat(50) + word + " pays on Friday." });
  const contract = await ok("office.document.create", { kind: "doc", name: "Signed contract", text: word + " pays on Friday." });
  await ok("drive.access.grant", { id: contract.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  const space = await ok("chat.conversation.create", { kind: "space", name: "Renewals", people: ["bob"] });
  const post = await ok("chat.message.send", { conversation: space.id, text: word + " renews on Friday." });
  const end = Date.now() + 20_000;
  let combined: KnowledgePassage[];
  for (;;) {
    combined = await find(word);
    if (["drive.file", "chat.message", "mail.message"].every(type => combined.some(p => p.resource.type === type))) break;
    assert.ok(Date.now() < end, JSON.stringify(combined)); await wait(50);
  }
  assert.ok(combined.some(p => p.resource.id === contract.id && p.anchor.kind === "paragraph"));
  assert.ok(combined.some(p => p.resource.id === post.id && p.anchor.kind === "message"));
  const letter = combined.find(p => p.resource.type === "mail.message")!;
  assert.equal(letter.anchor.kind, "mailPart");
  assert.equal(letter.anchor.mailboxId, mailbox);
  assert.ok(letter.anchor.messageId);
  assert.match(passageAnchorHref(letter.resource, letter.anchor, { revision: letter.revision }) ?? "", /^#\/mail\/message\/.+\?mailbox=alice%40openworkspace\.test/);
  assert.deepEqual(await ok("knowledge.passage.get", { id: letter.id }), letter);
  assert.ok((await find(word, { person: mailbox, from: letter.updatedAt, to: letter.updatedAt + 1 })).some(p => p.id === letter.id));
  assert.deepEqual(await find(word, { module: "mail", person: "unknown-person" }), []);
  assert.ok((await find(word, {}, bob)).some(p => p.resource.id === contract.id), "an unavailable or forbidden mailbox leaves other products searchable");
  await denied(letter, bob);
  const pageInputs = { query: word, ranking: "keyword", limit: 1 };
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: KnowledgeSearchPage = await ok("knowledge.search", { ...pageInputs, cursor });
    for (const hit of page.passages) { assert.ok(!seen.has(hit.id)); seen.add(hit.id); }
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual([...seen].sort(), combined.map(p => p.id).sort());
  // Measure a real signed-in HTTP request for this small mixed fixture, checking all returned IDs every time.
  const address = await api.server.app.listen({ host: "127.0.0.1", port: 0 });
  const elapsed: number[] = [];
  for (let i = 0; i < 8; i++) {
    const start = performance.now();
    const response = await fetch(address + "/workspace-api/capabilities/knowledge.search", { method: "POST",
      headers: { ...ada, "content-type": "application/json" }, body: JSON.stringify({ query: word, ranking: "keyword" }) });
    assert.equal(response.status, 200);
    const result = await response.json() as KnowledgeSearchPage;
    if (i > 0) elapsed.push(performance.now() - start);
    assert.deepEqual(result.passages.map(p => p.id).sort(), [...seen].sort());
  }
  elapsed.sort((a, b) => a - b);
  t.diagnostic("Contract, Chat and mailbox, 7 sequential warm HTTP reads. Median " + elapsed[3].toFixed(1) + " ms, maximum " + elapsed[6].toFixed(1) + " ms.");
  const program = await api.app("Read my sources", ada, "read");
  const tool = await api.mcp("tools/call", { name: "knowledge_search", arguments: { query: word, module: "mail", ranking: "keyword" } }, program.headers);
  assert.ok(!tool.body.result?.isError, JSON.stringify(tool.body));
  assert.ok((JSON.parse(tool.body.result.content[0].text) as KnowledgeSearchPage).passages.some(p => p.id === letter.id));
  const knowledgeGrants = [kindGrant("knowledge.source", "search"), kindGrant("models.use", "spend"), kindGrant("knowledge.passage", "read")];
  const restricted = await api.app("Knowledge without a personal source grant", ada, { scope: "read", items: knowledgeGrants });
  const narrow = await api.mcp("tools/call", { name: "knowledge_search", arguments: { query: word, module: "mail", ranking: "keyword" } }, restricted.headers);
  assert.ok(!narrow.body.result?.isError, JSON.stringify(narrow.body));
  assert.deepEqual(JSON.parse(narrow.body.result.content[0].text).passages, []);
  await denied(letter, restricted.headers);
  const filePassage = combined.find(hit => hit.resource.id === contract.id)!;
  const messagePassage = combined.find(hit => hit.resource.id === post.id)!;
  const onResource = (hit: KnowledgePassage) => ({ ...kindGrant(hit.resource.type, "read"), resource: { kind: hit.resource.type, id: hit.resource.id } });
  const sourceApp = await api.app("Read one file and message", ada, { scope: "read", items: [...knowledgeGrants, onResource(filePassage), onResource(messagePassage)] });
  for (const [module, hit] of [["drive", filePassage], ["chat", messagePassage]] as const) {
    assert.deepEqual(await find(word, { module }, restricted.headers), []);
    await denied(hit, restricted.headers);
    assert.ok((await find(word, { module }, sourceApp.headers)).some(entry => entry.id === hit.id));
    assert.deepEqual(await ok("knowledge.passage.get", { id: hit.id }, sourceApp.headers), hit);
  }
  const sibling = await ok("chat.message.send", { conversation: space.id, text: "Another " + word + " outside the approved message" });
  await t.waitFor(async () => assert.ok((await find("another", { module: "chat" })).some(entry => entry.resource.id === sibling.id)));
  assert.deepEqual(await find("another", { module: "chat" }, sourceApp.headers), []);
  const readOnce = (name: string, hits: KnowledgePassage[]) => {
    const items = [...knowledgeGrants, ...hits.map(onResource)];
    return api.app(name, ada, { scope: "read", items }, undefined, undefined,
      { selected: items.map((_, index) => ({ index, duration: index >= knowledgeGrants.length ? "once" : "P7D" })) });
  };
  const singleRead = await readOnce("Read this file once", [filePassage]);
  // The mixed-source search rechecks its indexed result. Both checks belong to the same read of this particular file.
  assert.ok((await find(word, {}, singleRead.headers)).some(entry => entry.id === filePassage.id));
  await denied(filePassage, singleRead.headers);
  assert.equal((await api.capability("drive.file.read", { id: contract.id }, singleRead.headers)).status, 403);
  const [siblingPassage] = await find("another", { module: "chat" });
  const separateReads = await readOnce("Read two messages once", [messagePassage, siblingPassage]);
  const [firstMessage] = await find(word, { module: "chat", limit: 1 }, separateReads.headers);
  const remaining = firstMessage.id === messagePassage.id ? siblingPassage : messagePassage;
  await denied(firstMessage, separateReads.headers);
  assert.deepEqual(await ok("knowledge.passage.get", { id: remaining.id }, separateReads.headers), remaining, "the page's lookahead did not spend this grant");
  await denied(remaining, separateReads.headers);
  await ok("workspace.module.turn", { module: "chat", on: false }, admin);
  for (const who of [ada, sourceApp.headers]) {
    assert.deepEqual(await find(word, { module: "chat" }, who), []);
    await denied(messagePassage, who);
    assert.deepEqual(await ok("knowledge.passage.get", { id: filePassage.id }, who), filePassage);
  }
  await ok("workspace.module.turn", { module: "chat", on: true }, admin);
  assert.deepEqual(await ok("knowledge.passage.get", { id: messagePassage.id }, sourceApp.headers), messagePassage);
  const team = await ok("drive.drive.create", { name: "Research" });
  await ok("drive.drive.member.add", { id: team.id, userId: "bob", role: "viewer" });
  const teamFile = await ok("office.document.create", { kind: "doc", folder: team.id, name: "Shared research notes", text: "Pinaceaereview is scheduled." });
  await t.waitFor(async () => assert.ok((await find("Pinaceaereview", { module: "drive" }, bob)).length));
  const [teamPassage] = await find("Pinaceaereview", { module: "drive" }, bob);
  const viewerApp = await api.app("Read the research notes", bob, { scope: "read", items: [...knowledgeGrants, onResource(teamPassage)] });
  assert.deepEqual(await ok("knowledge.passage.get", { id: teamPassage.id }, viewerApp.headers), teamPassage);
  await ok("drive.drive.update", { id: team.id, settings: { allowViewerCopies: false }, expectedVersion: 0 });
  assert.equal((await api.capability("drive.file.read", { id: teamFile.id }, viewerApp.headers)).status, 403);
  await denied(teamPassage, viewerApp.headers);
  assert.deepEqual(await ok("knowledge.passage.get", { id: teamPassage.id }, bob), teamPassage);
  const bobBox = "bob@openworkspace.test", blind = "grace@openworkspace.test";
  await ok("mail.admin.binding.set", { user: "bob", address: bobBox, bound: true }, admin);
  await ok("mail.message.send", { mailbox, to: [bobBox], bcc: [blind], subject: "Alderhandoff", text: "Review the renewal on Thursday." });
  assert.ok((await find("Alderhandoff", { module: "mail", person: blind })).length, "the Sent copy shows its own blind recipient");
  const inbox = await ok("mail.message.search", { mailbox: bobBox, folder: "inbox", text: "Alderhandoff" }, bob);
  const received = (await ok("mail.thread.get", { mailbox: bobBox, message: inbox.messages[0].id }, bob)).messages[0];
  assert.deepEqual(received.bcc, []);
  assert.ok((await find("Alderhandoff", { module: "mail" }, bob)).length);
  assert.deepEqual(await find("Alderhandoff", { module: "mail", person: blind }, bob), [], "the recipient cannot find a blind copy through Knowledge");
  const recipientBox = { workspace: "default", type: "mail.mailbox", id: bobBox };
  const [recipientHit] = await find("Alderhandoff", { place: recipientBox }, bob);
  assert.ok(recipientHit.id.startsWith("source."), "mail citations stay at their provider");
  const scope = { module: "mail", place: recipientBox, expectedWorkspace: "default" };
  const excluded = await ok("admin.indexing.change", { ...scope, enabled: false, expectedVersion: 0 }, admin);
  assert.deepEqual(await find("Alderhandoff", {}, bob), []);
  await denied(recipientHit, bob);
  const notebook = await ok("knowledge.notebook.create", { title: "Renewals" }, bob);
  const source = { notebookId: notebook.id, kind: "resource",
    resource: { ...recipientHit.resource, id: JSON.stringify([bobBox.toUpperCase(), inbox.messages[0].id]) } };
  assert.equal((await api.capability("knowledge.notebook.source.add", source, bob)).status, 404);
  assert.ok((await find("Alderhandoff", { module: "mail" })).length, "the sender's mailbox remains available");
  await ok("admin.indexing.change", { ...scope, enabled: true, expectedVersion: excluded.version }, admin);
  assert.equal((await ok("knowledge.notebook.source.add", source, bob)).readable, true);
  assert.deepEqual(await ok("knowledge.passage.get", { id: recipientHit.id }, bob), recipientHit);
  await ok("mail.message.move", { mailbox: bobBox, messages: [inbox.messages[0].id], to: "trash" }, bob);
  assert.deepEqual(await find("Alderhandoff", { module: "mail" }, bob), []);
  await denied(recipientHit, bob);
  const contact = await ok("contacts.contact.create", { contact: { name: { full: "Arbor contact" }, emails: ["bob@example.com"] } });
  const contactHit = await indexed("Arbor", { module: "contacts", person: "bob" });
  assert.equal(href(contactHit), "#/contacts/" + contact.id);
  assert.equal(contactHit.resource.id, contact.id);
  assert.equal((await find("Arbor", { from: contactHit.updatedAt, to: contactHit.updatedAt + 1 })).length, 1);
  await denied(contactHit, bob); await denied(contactHit, restricted.headers);
  assert.deepEqual(await find("Arbor", { module: "contacts" }, restricted.headers), []);
  const indexing = { module: "contacts", expectedWorkspace: "default" };
  const disabled = await ok("admin.indexing.change", { ...indexing, enabled: false, expectedVersion: 0 }, admin);
  assert.deepEqual(await find("Arbor", { module: "contacts" }), []);
  assert.equal(await api.database.knowledge.passage("default", contactHit.id), undefined);
  // Two CardDAV address books can contain the same client-selected UID.
  await api.database.contacts.save("default", "bob", { ...contact, name: { full: "Cypress contact" }, emails: [] });
  await ok("admin.indexing.change", { ...indexing, enabled: true, expectedVersion: disabled.version }, admin);
  assert.equal((await indexed("Arbor", { module: "contacts" })).id, contactHit.id);
  const otherBook = await indexed("Cypress", { module: "contacts" }, bob);
  assert.notEqual(otherBook.id, contactHit.id);
  await denied(otherBook, ada);
  await denied(contactHit, bob);
  assert.deepEqual(await find("Cypress", { module: "contacts" }), []);
  await ok("contacts.contact.delete", { id: contact.id, expectedVersion: contact.version });
  await denied(contactHit, ada);
  await t.waitFor(async () => assert.equal(await api.database.knowledge.passage("default", contactHit.id), undefined), { timeout: 20_000 });
  assert.equal((await find("Cypress", { module: "contacts" }, bob))[0]?.id, otherBook.id);
  const todo = await ok("todos.item.create", { title: "Arbor deliverable" });
  const task = await indexed("deliverable", { module: "todos", person: "ada" });
  assert.equal(task.anchor.kind, "task");
  assert.equal(task.anchor.taskId, todo.id);
  assert.equal(task.anchor.listId, todo.list);
  assert.match(passageAnchorHref(task.resource, task.anchor, { passageId: task.id }) ?? "", new RegExp("^#/calendar/tasks/item/" + todo.id + "\\?"));
  await denied(task, bob); await denied(task, restricted.headers);
  assert.deepEqual(await find("deliverable", { module: "todos" }, restricted.headers), []);
  const when = { kind: "instant", start: "2031-05-01T09:00:00.000Z", end: "2031-05-01T09:30:00.000Z" };
  const calendar = (await ok("calendar.calendar.list", {}))[0].id;
  const act = await ok("calendar.event.create", { calendar, title: "Larch review", time: when, recurrence: "FREQ=WEEKLY;COUNT=3" });
  const occurrence = "2031-05-15T09:00:00.000Z";
  await ok("calendar.event.update", { event: act.id, expectedVersion: act.version, scope: "this", recurrenceId: occurrence, attendees: ["bob"] });
  const [event] = await find("Larch", { module: "calendar", person: "bob" }, bob);
  assert.equal(event.resource.id, act.id);
  assert.equal(event.anchor.kind, "calendarEvent");
  assert.equal(event.anchor.calendarId, calendar);
  assert.equal(event.anchor.eventId, act.id);
  assert.equal(event.anchor.occurrence, occurrence);
  assert.equal((await find("Larch", { to: Date.parse(occurrence) }, bob)).length, 0);
  await ok("calendar.event.create", { calendar, title: "Private cedar session", time: when, visibility: "private" });
  await ok("calendar.access.share", { calendar, subject: { kind: "user", id: "bob" }, level: "freeBusy" });
  assert.deepEqual(await find("cedar", { module: "calendar" }, bob), []);
  await ok("calendar.access.share", { calendar, subject: { kind: "user", id: "bob" }, level: "read" });
  assert.deepEqual(await find("cedar", { module: "calendar" }, bob), []);
  const site = await ok("sites.project.create", { name: "Shared handbook" });
  await ok("sites.draft.update", { site: site.id, baseVersion: 1, put: [{ path: "terms/renewal.html", content: "<h1>Sequoia terms</h1><script>noInlineSecret</script>" }] });
  assert.deepEqual(await find("Sequoia", { module: "sites" }), []);
  await ok("sites.release.publish", { site: site.id });
  await ok("sites.access.grant", { site: site.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  const release = await indexed("Sequoia", { module: "sites" }, bob);
  assert.equal(href(release), "#/sites/view/" + site.id + "/terms/renewal.html");
  const siteScope = { module: "sites", place: release.resource };
  assert.equal((await api.capability("sites.project.get", { site: site.id }, restricted.headers)).status, 403);
  assert.deepEqual(await find("Sequoia", siteScope, restricted.headers), []);
  await denied(release, restricted.headers);
  const siteReader = await api.app("Read the published handbook", bob, { scope: "read", items: [...knowledgeGrants,
    { ...kindGrant("sites.site", "read"), resource: { kind: "sites.site", id: site.id } }] });
  assert.ok((await ok("sites.project.get", { site: site.id }, siteReader.headers)).published);
  const siteSearch = await api.mcp("tools/call", { name: "knowledge_search", arguments: { query: "Sequoia", ranking: "keyword", ...siteScope } }, siteReader.headers);
  assert.ok(!siteSearch.body.result?.isError, JSON.stringify(siteSearch.body));
  assert.deepEqual((JSON.parse(siteSearch.body.result.content[0].text) as KnowledgeSearchPage).passages.map(p => p.id), [release.id]);
  assert.equal((await ok("knowledge.passage.get", { id: release.id }, siteReader.headers)).text, "Sequoia terms");
  assert.deepEqual(await find("noInlineSecret", { module: "sites" }), []);
  await ok("sites.draft.update", { site: site.id, baseVersion: 2, put: [{ path: "terms/renewal.html", content: "<h1>Unreleased draft</h1>" }] });
  assert.equal((await ok("knowledge.passage.get", { id: release.id }, bob)).text, "Sequoia terms");
  await ok("sites.access.revoke", { site: site.id, subject: { kind: "user", id: "bob" } });
  await denied(release, bob);
  assert.equal((await api.capability("sites.project.get", { site: site.id }, siteReader.headers)).status, 404);
  assert.deepEqual(await find("Sequoia", siteScope, siteReader.headers), []);
  await denied(release, siteReader.headers);
  await ok("mail.admin.binding.set", { user: "ada", address: mailbox, bound: false }, admin);
  await denied(letter, ada);
  assert.deepEqual(await find(word, { module: "mail" }), []);
});
