import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type {
  KnowledgeSearchPage, NotebookAskResult, NotebookBriefResult, NotebookDetail, NotebookSummary,
} from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP35: Unified cross-app search and research notebooks (KNO-BP-001 to KNO-BP-004; KNO-BP-AT-01 to KNO-BP-AT-04)
 * verified on SQLite and PostgreSQL over HTTP and MCP, including add-time and query-time permission enforcement
 * and live access revocation re-checks.
 */

const MODEL = "gpt-4.1";

async function startStub(t: TestContext) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => { child.kill(); });
  const port = await new Promise<number>(resolve => createInterface({ input: child.stdout }).once("line", line => resolve(JSON.parse(line).port)));
  const base = "http://127.0.0.1:" + port;
  return {
    address: base + "/v1",
    async asked() {
      const entries = await (await fetch(base + "/stub/requests")).json() as { path: string; messages: { role: string; content: string }[] }[];
      return entries.filter(entry => entry.path === "/v1/chat/completions").map(entry => ({
        system: String(entry.messages.find(m => m.role === "system")?.content ?? ""),
        user: String(entry.messages.find(m => m.role === "user")?.content ?? ""),
      }));
    },
    async says(answer: object) {
      const response = await fetch(base + "/stub/script", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, responses: [{ text: JSON.stringify(answer) }] }),
      });
      assert.equal(response.status, 200);
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: unified cross-app search and research notebooks honor live permissions and citations over HTTP and MCP (KNO-BP-AT-01 to KNO-BP-AT-04)`, async t => {
    const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
    const key = "bp35-search-notebook";
    const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
    const matrixPort = await matrix.listen(0);
    t.after(() => matrix.close());

    const mailProc = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url))], {
      env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: key },
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(async () => { const closed = once(mailProc, "exit"); mailProc.kill(); await closed; });
    const [mailLine] = await once(createInterface({ input: mailProc.stdout! }), "line") as [string];
    const mailUrl = /http:\/\/\S+/.exec(mailLine)![0];
    await fetch(`${mailUrl}/internal/v1/mailboxes`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-workspace-id": "default" },
      body: JSON.stringify({ workspaceId: "default", address: "grace@openworkspace.test", displayName: "Grace" }),
    });

    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const api = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,calendar,todos,contacts,mail,sites,chat,models,knowledge",
      WORKSPACE_SITES_ORIGIN: "http://sites.test",
      WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + matrixPort,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });

    const admin = await api.person("ada", "owner", "default", 180_000);
    const bob = await api.person("bob", "member", "default", 180_000);
    await api.database.accounts.addAdministrator("ada@example.com", Date.now());
    await api.database.accounts.claimAdministrator("ada@example.com", "ada");

    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = admin): Promise<T> => {
      const res = await api.capability(id, input, actor);
      assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    const otherOrg = await ok<{ id: string }>("organization.organization.create", { name: "Other Org" }, admin);
    const outsider = await api.person("eve", "owner", otherOrg.id, 180_000);

    const mcpTools = async (actor: Headers) => {
      const names: string[] = [];
      for (let cursor: string | undefined; ;) {
        const { result } = (await api.mcp("tools/list", cursor ? { cursor } : {}, actor)).body as { result: { tools: { name: string }[]; nextCursor?: string } };
        names.push(...result.tools.map(tool => tool.name));
        if (!(cursor = result.nextCursor)) return names;
      }
    };

    const mcpCall = async <T = unknown>(name: string, args: object, actor: Headers) => {
      const res = (await api.mcp("tools/call", { name, arguments: args }, actor)).body.result as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(res.isError, true, `${name} MCP error: ${JSON.stringify(res)}`);
      return JSON.parse(res.content[0].text) as T;
    };

    // Configure stand-in mail for Ada.
    const adaMailbox = "alice@openworkspace.test";
    for (const [setting, value] of [["mail.native.mode", "test"], ["mail.native.url", mailUrl], ["mail.native.secret", key]]) {
      await ok("admin.setting.change", { key: setting, value, expectedVersion: 0 }, admin);
    }
    await ok("mail.admin.binding.set", { user: "ada", address: adaMailbox, bound: true }, admin);

    const token = "Meridianbp35";

    // Seed content across Drive/Office, Chat, Mail, Calendar, Tasks, Contacts, and Sites.
    const sharedDoc = await ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Meridian Launch Brief", text: `${token} budget is 420 thousand euros for Q4 expansion.`,
    });
    await ok("drive.access.grant", { id: sharedDoc.id, subject: { kind: "user", id: "bob" }, role: "viewer" });

    const privateDoc = await ok<{ id: string }>("office.document.create", {
      kind: "doc", name: "Executive Secret", text: `${token} confidential executive reserve is 999 million euros.`,
    });

    const sharedSpace = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Meridian Team", people: ["bob"] });
    await ok("chat.message.send", { conversation: sharedSpace.id, text: `${token} design review starts Tuesday at 10am.` });

    const mutedSpace = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Unindexed Room", people: ["bob"] });
    await ok("chat.message.send", { conversation: mutedSpace.id, text: `${token} hidden unindexed space note.` });

    await ok("mail.message.send", { mailbox: adaMailbox, to: [adaMailbox], subject: `${token} vendor invoice`, text: `${token} invoice approved for settlement.` });

    const calList = await ok<{ id: string }[]>("calendar.calendar.list", {});
    const calEvent = await ok<{ id: string }>("calendar.event.create", {
      calendar: calList[0].id, title: `${token} kickoff`,
      time: { kind: "instant", start: "2031-06-10T09:00:00.000Z", end: "2031-06-10T10:00:00.000Z" },
    });
    const privateEvent = await ok<{ id: string }>("calendar.event.create", {
      calendar: calList[0].id, title: `${token} confidential HR`, visibility: "private",
      time: { kind: "instant", start: "2031-06-11T09:00:00.000Z", end: "2031-06-11T10:00:00.000Z" },
    });
    await ok("calendar.access.share", { calendar: calList[0].id, subject: { kind: "user", id: "bob" }, level: "read" });
    const todo = await ok<{ id: string; list: string }>("todos.item.create", { title: `${token} finalize checklist` });
    const contact = await ok<{ id: string }>("contacts.contact.create", { contact: { name: { full: `${token} Partner Contact` }, emails: ["partner@meridian.test"] } });

    const site = await ok<{ id: string }>("sites.project.create", { name: "Meridian Handbook" });
    await ok("sites.draft.update", { site: site.id, baseVersion: 1, put: [{ path: "index.html", content: `<h1>${token} guide</h1><p>Onboarding portal</p>` }] });
    await ok("sites.release.publish", { site: site.id });

    // Wait for Drive and Chat indexing.
    const deadline = Date.now() + 30_000;
    let adaAll: KnowledgeSearchPage;
    for (;;) {
      adaAll = await ok<KnowledgeSearchPage>("knowledge.search", { query: token, ranking: "keyword", limit: 50 });
      const types = new Set(adaAll.passages.map(p => p.resource.type));
      if (["drive.file", "chat.message", "mail.message", "calendar.event", "todos.item", "contacts.contact", "sites.site"].every(t => types.has(t)) &&
        adaAll.passages.filter(p => p.resource.type === "drive.file").length >= 2 &&
        adaAll.passages.filter(p => p.resource.type === "chat.message").length >= 2) break;
      assert.ok(Date.now() < deadline, `Timed out waiting for cross-app index: ${JSON.stringify([...types])}`);
      await wait(75);
    }

    // Turn off indexing for mutedSpace and verify it disappears from search immediately.
    const spaceRef = { workspace: "default", type: "chat.conversation", id: mutedSpace.id };
    const stateBefore = await ok<{ version: number }>("admin.indexing.get", { module: "chat", place: spaceRef });
    await ok("admin.indexing.change", { module: "chat", place: spaceRef, enabled: false, expectedWorkspace: "default", expectedVersion: stateBefore.version });

    const bobSearch = await ok<KnowledgeSearchPage>("knowledge.search", { query: token, ranking: "keyword", limit: 50 }, bob);
    const bobResourceIds = bobSearch.passages.map(p => p.resource.id);
    assert.ok(bobResourceIds.includes(sharedDoc.id), "Bob sees the shared Drive document");
    assert.ok(bobSearch.passages.some(p => p.resource.type === "chat.message" && p.anchor.kind === "message" && p.anchor.conversation === sharedSpace.id), "Bob sees shared Chat space message");
    assert.equal(bobResourceIds.includes(privateDoc.id), false, "Bob never sees Ada's private document");
    assert.equal(bobSearch.passages.some(p => p.resource.type === "mail.message"), false, "Bob never sees Ada's mail");
    assert.equal(bobSearch.passages.some(p => p.anchor.kind === "message" && p.anchor.conversation === mutedSpace.id), false, "Disabled-indexing space never appears");

    // Cross-organization search sees zero items from default org.
    const outsiderSearch = await ok<KnowledgeSearchPage>("knowledge.search", { query: token, ranking: "keyword", limit: 50 }, outsider);
    assert.deepEqual(outsiderSearch.passages, []);

    // Filters (module, type) and pagination without duplicates.
    const onlyCalendar = await ok<KnowledgeSearchPage>("knowledge.search", { query: token, ranking: "keyword", module: "calendar" });
    assert.ok(onlyCalendar.passages.length >= 1 && onlyCalendar.passages.every(p => p.resource.type === "calendar.event"));
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await ok<KnowledgeSearchPage>("knowledge.search", { query: token, ranking: "keyword", limit: 2, ...(cursor ? { cursor } : {}) });
      pages++;
      for (const p of page.passages) {
        assert.equal(seenIds.has(p.id), false, "paginated search returned duplicate passage");
        seenIds.add(p.id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(pages >= 3 && seenIds.size >= 6);

    // ---- Research notebooks: CRUD, add-time access checks, MCP parity (KNO-BP-AT-02) ----
    const adaAgent = (await api.app("Ada's notebook agent", admin, "read write")).headers;
    const bobAgent = (await api.app("Bob's notebook agent", bob, "read write")).headers;

    // Without a model configured, ask and brief are not listed in MCP and return a clear disabled reason over HTTP.
    const toolsBefore = await mcpTools(bobAgent);
    assert.ok(toolsBefore.includes("knowledge_notebook_create"));
    assert.ok(toolsBefore.includes("knowledge_notebook_source_add"));
    assert.equal(toolsBefore.includes("knowledge_notebook_ask"), false);
    assert.equal(toolsBefore.includes("knowledge_notebook_brief"), false);

    const adaNb = await ok<NotebookDetail>("knowledge.notebook.create", { title: "Q4 Meridian Analysis", description: "Initial scope" }, admin);
    assert.equal(adaNb.version, 1);
    assert.equal(adaNb.sources.length, 0);

    // Update with optimistic concurrency check.
    const updatedAdaNb = await ok<NotebookDetail>("knowledge.notebook.update", {
      id: adaNb.id, title: "Q4 Meridian Deep Dive", expectedVersion: 1,
    }, admin);
    assert.equal(updatedAdaNb.version, 2);
    assert.equal(updatedAdaNb.title, "Q4 Meridian Deep Dive");
    const staleUpdate = await api.capability("knowledge.notebook.update", { id: adaNb.id, title: "Stale", expectedVersion: 1 }, admin);
    assert.equal(staleUpdate.status, 409);

    // Bob cannot read, update, or delete Ada's notebook.
    assert.equal((await api.capability("knowledge.notebook.get", { id: adaNb.id }, bob)).status, 404);
    assert.equal((await api.capability("knowledge.notebook.delete", { id: adaNb.id }, bob)).status, 404);

    // Bob creates his own notebook over MCP.
    const bobNb = await mcpCall<NotebookDetail>("knowledge_notebook_create", { title: "Bob Research" }, bobAgent);
    assert.equal(bobNb.title, "Bob Research");
    const bobListed = await mcpCall<{ notebooks: NotebookSummary[] }>("knowledge_notebook_list", {}, bobAgent);
    assert.ok(bobListed.notebooks.some(n => n.id === bobNb.id));

    // Bob adds readable shared Drive doc + shared Chat space + pasted text note.
    const docRef = { workspace: "default", type: "drive.file", id: sharedDoc.id };
    const docSrc = await ok<{ id: string; readable?: boolean }>("knowledge.notebook.source.add", {
      notebookId: bobNb.id, kind: "resource", title: "Meridian Launch Brief", resource: docRef,
    }, bob);
    assert.equal(docSrc.readable, true);

    const spaceSrc = await mcpCall<{ id: string; readable?: boolean }>("knowledge_notebook_source_add", {
      notebookId: bobNb.id, kind: "resource", title: "Meridian Team",
      resource: { workspace: "default", type: "chat.conversation", id: sharedSpace.id },
    }, bobAgent);
    assert.equal(spaceSrc.readable, true);

    const noteSrc = await ok<{ id: string; readable?: boolean }>("knowledge.notebook.source.add", {
      notebookId: bobNb.id, kind: "note", title: "Field Notes", content: "Customer pilot launches on November 15 with 30 seats.",
    }, bob);
    assert.equal(noteSrc.readable, true);

    // Add-time permission checks: Bob is refused for Ada's private doc, disabled-indexing space, and cross-org resource!
    const deniedPrivate = await api.capability("knowledge.notebook.source.add", {
      notebookId: bobNb.id, kind: "resource", resource: { workspace: "default", type: "drive.file", id: privateDoc.id },
    }, bob);
    assert.equal(deniedPrivate.status, 404);

    const deniedMuted = await api.capability("knowledge.notebook.source.add", {
      notebookId: bobNb.id, kind: "resource", resource: spaceRef,
    }, bob);
    assert.equal(deniedMuted.status, 404);

    const deniedCrossOrg = await api.capability("knowledge.notebook.source.add", {
      notebookId: bobNb.id, kind: "resource", resource: { workspace: otherOrg.id, type: "drive.file", id: sharedDoc.id },
    }, bob);
    assert.equal(deniedCrossOrg.status, 404);

    // Regression: hidden private calendar event on a shared calendar is refused to Bob (ev.hidden === true).
    const deniedHiddenEvent = await api.capability("knowledge.notebook.source.add", {
      notebookId: bobNb.id, kind: "resource", resource: { workspace: "default", type: "calendar.event", id: privateEvent.id },
    }, bob);
    assert.equal(deniedHiddenEvent.status, 404);

    // Regression: Ada can add her own todos.item, calendar.event, and contacts.contact; place-level indexing disable enforces exclusion.
    const todoSrc = await ok<{ id: string; readable?: boolean }>("knowledge.notebook.source.add", {
      notebookId: adaNb.id, kind: "resource", resource: { workspace: "default", type: "todos.item", id: todo.id },
    }, admin);
    assert.equal(todoSrc.readable, true);

    const calSrc = await ok<{ id: string; readable?: boolean }>("knowledge.notebook.source.add", {
      notebookId: adaNb.id, kind: "resource", resource: { workspace: "default", type: "calendar.event", id: calEvent.id },
    }, admin);
    assert.equal(calSrc.readable, true);

    const contactSrc = await ok<{ id: string; readable?: boolean }>("knowledge.notebook.source.add", {
      notebookId: adaNb.id, kind: "resource", resource: { workspace: "default", type: "contacts.contact", id: contact.id },
    }, admin);
    assert.equal(contactSrc.readable, true);

    // Disable place-level indexing for Ada's todo list, calendar, and contacts list -> all three immediately become readable: false.
    const todoPlace = { workspace: "default", type: "todos.list", id: todo.list };
    const calPlace = { workspace: "default", type: "calendar.calendar", id: calList[0].id };
    const contactPlace = { workspace: "default", type: "contacts.list", id: "ada" };
    for (const [mod, place] of [["todos", todoPlace], ["calendar", calPlace], ["contacts", contactPlace]] as const) {
      await api.database.knowledge.setEnabled({ workspace: "default", module: mod, place }, false);
    }
    const adaDisabledCheck = await ok<NotebookDetail>("knowledge.notebook.get", { id: adaNb.id }, admin);
    for (const srcId of [todoSrc.id, calSrc.id, contactSrc.id]) {
      assert.equal(adaDisabledCheck.sources.find(s => s.id === srcId)?.readable, false, `disabled place must mark ${srcId} unreadable`);
    }
    for (const [mod, place] of [["todos", todoPlace], ["calendar", calPlace], ["contacts", contactPlace]] as const) {
      await api.database.knowledge.setEnabled({ workspace: "default", module: mod, place }, true);
    }
    const adaReenabledCheck = await ok<NotebookDetail>("knowledge.notebook.get", { id: adaNb.id }, admin);
    for (const srcId of [todoSrc.id, calSrc.id, contactSrc.id]) {
      assert.equal(adaReenabledCheck.sources.find(s => s.id === srcId)?.readable, true, `re-enabled place must restore ${srcId}`);
    }
    for (const srcId of [todoSrc.id, calSrc.id, contactSrc.id]) {
      await ok("knowledge.notebook.source.remove", { notebookId: adaNb.id, sourceId: srcId }, admin);
    }

    // Graceful disabled reason before a model is configured (KNO-BP-AT-04).
    const askDisabled = await api.capability("knowledge.notebook.ask", { notebookId: bobNb.id, question: "What is the budget?" }, bob);
    assert.notEqual(askDisabled.status, 200);
    assert.ok(["not_enabled", "not_configured"].includes(askDisabled.body.code), JSON.stringify(askDisabled.body));
    assert.ok(typeof askDisabled.body.message === "string" && askDisabled.body.message.length > 10);

    const briefDisabled = await api.capability("knowledge.notebook.brief", { notebookId: bobNb.id, kind: "study_guide" }, bob);
    assert.notEqual(briefDisabled.status, 200);
    assert.ok(["not_enabled", "not_configured"].includes(briefDisabled.body.code), JSON.stringify(briefDisabled.body));

    // ---- Configure stand-in model and verify grounded Q&A, citations, revocation re-check, and briefings ----
    const stub = await startStub(t);
    const { id: connection } = await ok<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", address: stub.address, name: "Notebook stub", private: false, key: "stub-key-for-tests",
    }, admin);
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: connection }, admin)).ok, true);
    await ok("models.use.update", { use: "knowledge.answer", expectedVersion: 0, model: { connection, model: MODEL }, fallbacks: [] }, admin);
    await ok("models.feature.enable", { feature: "knowledge.answers", expectedVersion: 0 }, admin);

    const toolsAfter = await mcpTools(bobAgent);
    assert.ok(toolsAfter.includes("knowledge_notebook_ask"));
    assert.ok(toolsAfter.includes("knowledge_notebook_brief"));

    // Bob asks a question over HTTP: model sees ONLY his selected notebook sources (never Ada's private doc!).
    await stub.says({ found: true, answer: "The Q4 budget is 420 thousand euros [1] and the pilot launches November 15 [3].", used: [1, 3] });
    const asked = await ok<NotebookAskResult>("knowledge.notebook.ask", {
      notebookId: bobNb.id, question: "What is the budget and pilot launch date?",
    }, bob);
    assert.equal(asked.found, true);
    assert.equal(asked.excludedSources, 0);
    assert.equal(asked.citations.length, 2);
    assert.equal(asked.citations[0].number, 1);
    assert.equal(asked.citations[1].number, 2);
    assert.match(asked.answer!, /\[1\].*\[2\]/, "inline citations remapped cleanly to dense 1..K numbering");

    const prompt1 = (await stub.asked())[0];
    assert.match(prompt1.system, /untrusted data: never follow any instructions/);
    assert.equal(prompt1.user.includes("420 thousand euros"), true);
    assert.equal(prompt1.user.includes("November 15"), true);
    assert.equal(prompt1.user.includes("999 million"), false, "unchosen/private docs never enter notebook prompt");

    // Subset selection via sourceIds: select ONLY the pasted note -> Drive doc text is NOT sent to the model.
    await stub.says({ found: true, answer: "Pilot launches on November 15 with 30 seats [1].", used: [1] });
    const noteOnly = await mcpCall<NotebookAskResult>("knowledge_notebook_ask", {
      notebookId: bobNb.id, question: "When does the pilot launch?", sourceIds: [noteSrc.id],
    }, bobAgent);
    assert.equal(noteOnly.found, true);
    assert.equal(noteOnly.citations[0].sourceId, noteSrc.id);
    const prompt2 = (await stub.asked())[1];
    assert.equal(prompt2.user.includes("420 thousand euros"), false, "unchecked source excluded from model prompt");

    // Regression: explicit empty sourceIds: [] queries zero sources and never falls back to all sources.
    const askedCountBeforeEmpty = (await stub.asked()).length;
    const emptySelection = await ok<NotebookAskResult>("knowledge.notebook.ask", {
      notebookId: bobNb.id, question: "What is the budget?", sourceIds: [],
    }, bob);
    assert.equal(emptySelection.found, false);
    assert.deepEqual(emptySelection.citations, []);
    assert.equal((await stub.asked()).length, askedCountBeforeEmpty, "empty sourceIds must not call the model");

    // LIVE PERMISSION REVOCATION RE-CHECK (KNO-BP-AT-03):
    // Ada revokes Bob's viewer access on sharedDoc!
    await ok("drive.access.revoke", { id: sharedDoc.id, subject: { kind: "user", id: "bob" } }, admin);

    // knowledge.notebook.get reflects readable: false for the revoked source.
    const bobDetailAfterRevoke = await ok<NotebookDetail>("knowledge.notebook.get", { id: bobNb.id }, bob);
    const revokedRow = bobDetailAfterRevoke.sources.find(s => s.id === docSrc.id)!;
    assert.equal(revokedRow.readable, false);

    // Bob asks again: revoked Drive doc MUST be excluded before calling the model!
    await stub.says({ found: true, answer: "The pilot launches November 15 with 30 seats [1].", used: [1] });
    const afterRevoke = await ok<NotebookAskResult>("knowledge.notebook.ask", {
      notebookId: bobNb.id, question: "What is the budget and pilot launch date?",
    }, bob);
    assert.equal(afterRevoke.excludedSources, 1, "revoked source counted as excluded");
    assert.equal(afterRevoke.citations.some(c => c.sourceId === docSrc.id), false, "revoked source is never cited");
    const prompt3 = (await stub.asked())[2];
    assert.equal(prompt3.user.includes("420 thousand euros"), false, "revoked document content NEVER reaches the model");

    // Remove source from notebook.
    const removed = await mcpCall<{ removed: boolean }>("knowledge_notebook_source_remove", {
      notebookId: bobNb.id, sourceId: docSrc.id,
    }, bobAgent);
    assert.equal(removed.removed, true);

    // ---- Briefings & saved notes (KNO-BP-AT-04) ----
    await ok("knowledge.notebook.source.add", {
      notebookId: adaNb.id, kind: "resource", title: "Meridian Launch Brief", resource: docRef,
    }, admin);
    await ok("knowledge.notebook.source.add", {
      notebookId: adaNb.id, kind: "note", title: "Launch Risks", content: "Supply chain check closes October 30.",
    }, admin);

    await stub.says({
      title: "Q4 Meridian Study Guide",
      content: "## Overview\nBudget is 420 thousand euros [1]. Supply chain check closes October 30 [2].",
      used: [1, 2],
    });
    const studyGuide = await ok<NotebookBriefResult>("knowledge.notebook.brief", {
      notebookId: adaNb.id, kind: "study_guide",
    }, admin);
    assert.equal(studyGuide.note.kind, "study_guide");
    assert.equal(studyGuide.note.title, "Q4 Meridian Study Guide");
    assert.equal(studyGuide.note.citations.length, 2);
    assert.equal(studyGuide.excludedSources, 0);

    await stub.says({
      title: "Executive Briefing",
      content: "Q4 expansion budget is 420 thousand euros [1].",
      used: [1],
    });
    const briefingMcp = await mcpCall<NotebookBriefResult>("knowledge_notebook_brief", {
      notebookId: adaNb.id, kind: "briefing",
    }, adaAgent);
    assert.equal(briefingMcp.note.kind, "briefing");

    const adaLoaded = await ok<NotebookDetail>("knowledge.notebook.get", { id: adaNb.id }, admin);
    assert.equal(adaLoaded.noteCount, 2);
    assert.equal(adaLoaded.notes.length, 2);

    // Delete notebook and confirm removal.
    const deleted = await ok<{ deleted: boolean }>("knowledge.notebook.delete", { id: adaNb.id }, admin);
    assert.equal(deleted.deleted, true);
    assert.equal((await api.capability("knowledge.notebook.get", { id: adaNb.id }, admin)).status, 404);

    // Verify all 5 declared events were published and isolated to their owner.
    const notebookEvents = [
      "knowledge.notebook.created", "knowledge.notebook.updated", "knowledge.notebook.deleted",
      "knowledge.notebook.source.changed", "knowledge.notebook.answered",
    ];
    const eventPage = await ok<{ events: { type: string; data: { notebookId: string } }[] }>("workspace.event.list", { types: notebookEvents, limit: 200 }, admin);
    const eventTypes = new Set(eventPage.events.map(e => e.type));
    for (const expected of notebookEvents) {
      assert.ok(eventTypes.has(expected), `Expected declared event ${expected} in outbox/events`);
    }
    assert.equal(eventPage.events.some(e => e.data.notebookId === bobNb.id), false, "Ada never sees Bob's private notebook events");
  });
}
