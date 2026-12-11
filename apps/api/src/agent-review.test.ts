import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { authorizationDetailType, type AuthorizationDetail, type GrantItem } from "@open-workspace/core/grant";
import { knowledgePdf } from "./knowledge-pdf.testing.ts";
import type { KnowledgePassage, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { PASSAGE_SOURCES, PDF_PASSAGES, type PassageSources } from "@open-workspace/server-core/knowledge";
import type { DocumentReviewSetting, DocumentWorktree, WorktreePreview } from "@open-workspace/core/office-review";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { COLLABORATION_STORAGE, type CollaborationStorage } from "@open-workspace/office-server/storage";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import type { ServerModule, Token } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

/*
 * "Agent changes need review" (AP5; AGP-050 to AGP-053, AGP-AT-04), through HTTP and MCP on both databases, on the
 * Univer SDK's own Worktree service: nothing stands in for it here.
 *
 * One thing is reached beside the server's ways in. A collaboration session sends its changesets over a WebSocket,
 * which these tests do not open; what such a session's changeset meets is the main documents' port, so a module made
 * for the test hands that port over (`probe`), and the test submits to it with a delegation as a session would.
 */

function scenario(kind: "sqlite" | "postgres", title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  test(`${title} (${kind})`, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "agent-review-"));
    const variables: Record<string, string> = { WORKSPACE_DATABASE: kind, WORKSPACE_DATA: directory, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
    let postgres: TestPostgres | undefined;
    try {
      if (kind === "postgres") {
        postgres = await startTestPostgres();
        variables.WORKSPACE_DATABASE_URL = await postgres.database();
      }
      await exercise(context, variables);
    } finally {
      context.after(async () => {
        try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
      });
    }
  });
}

/** Hands the test the main documents' port, as the collaboration service gives it to the other modules. */
function probe() {
  const held: { main?: Collaboration; storage?: CollaborationStorage; passages?: PassageSources; pdf?: typeof PDF_PASSAGES extends Token<infer T> ? T : never } = {};
  const module: ServerModule = {
    manifest: { id: "probe", version: "0.0.1", platform: 1, requires: [COLLABORATION], optional: [PASSAGE_SOURCES, PDF_PASSAGES, COLLABORATION_STORAGE] },
    start(_context, services) { held.main = services.get(COLLABORATION); held.storage = services.find(COLLABORATION_STORAGE); held.passages = services.find(PASSAGE_SOURCES); held.pdf = services.find(PDF_PASSAGES); return {}; },
  };
  return { module, held };
}

type Server = Awaited<ReturnType<typeof accountsServer>>;
function callers({ capability, mcp }: Server) {
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (id: string, input: object, who: Headers) => {
    const answer = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  const tools = async (who: Headers) => {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, who)).body as { result: { tools: { name: string }[]; nextCursor?: string } };
      found.push(...result.tools.map((entry) => entry.name));
      cursor = result.nextCursor;
    } while (cursor);
    return found;
  };
  return { ok, tool, tools };
}
/** The SDK's own routes on the server's HTTP port, and a session in a worktree as the editors' client opens one. */
async function sdkRoutes(server: Server, context: TestContext) {
  await server.server.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (server.server.app.server.address() as AddressInfo).port;
  const raw = (method: string, path: string, who: Headers, payload?: object) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method, path, headers: { host: "127.0.0.1:4999", ...(payload ? { "content-type": "application/json" } : {}), ...who } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => { let body: unknown = text; try { body = JSON.parse(text); } catch { /* Not JSON. */ } resolve({ status: response.statusCode ?? 0, body }); });
    });
    sent.on("error", reject);
    sent.end(payload ? JSON.stringify(payload) : undefined);
  });
  /** A session in the worktree at `root`: its ticket, the WebSocket, HELLO, then JOIN of the document. */
  async function joins(who: Headers, root: string, unit: string) {
    const asked = await raw("GET", `/universer-api/user/session-ticket?unitID=${unit}`, who);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const sessionTicket = (asked.body?.ticket ?? asked.body?.sessionTicket ?? asked.body?.data?.ticket) as string;
    const socket = new WebSocket(`ws://127.0.0.1:${port}${root}/comb/connect?unitID=${unit}&sessionTicket=${encodeURIComponent(sessionTicket)}`, { headers: who } as never);
    const received: any[] = [];
    socket.onmessage = (message) => { received.push(JSON.parse(String(message.data))); };
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The worktree session did not open.")); });
    context.after(() => socket.close());
    const until = async (what: string, found: () => boolean) => {
      const end = Date.now() + 5_000;
      while (!found()) {
        if (Date.now() > end) assert.fail(`${what} not received: ${JSON.stringify(received)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    socket.send(JSON.stringify({ cmd: 1, routeKey: "" }));
    await until("HELLO", () => received.some((message) => message.cmd === 1));
    socket.send(JSON.stringify({ cmd: 2, routeKey: unit, joinReq: { rooms: [{ roomID: unit, args: "" }] } }));
    await until("an answer to JOIN", () => received.some((message) => message.cmd === 2) || socket.readyState === WebSocket.CLOSED);
    const joined = received.find((message) => message.cmd === 2);
    // The service answers a JOIN with code 1 when it took it, and with its error's code and reason when it did not.
    return { received, until, joined, admitted: joined?.code === 1 };
  }
  return { port, raw, joins };
}

const json = (who: Headers) => ({ ...who, "content-type": "application/json" });
const OFFERED = "features.worktree.enabled";

/** A service account of the organization, signed in with its secret. */
async function serviceAccount({ call }: Server, ok: ReturnType<typeof callers>["ok"], admin: Headers, name: string) {
  const issued = await ok("identity.serviceaccount.create", { name, purpose: "Keeps the prices of the quotes up to date", responsible: "ada" }, admin);
  const signedIn = await call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "client_credentials", client_id: issued.account.id, client_secret: issued.credential.secret }).toString(),
    { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  return { id: issued.account.id as string, headers: { authorization: `Bearer ${signedIn.body.access_token}` } as Headers };
}

/** How each kind of document is written to and read, by the tools a program has for it. */
const kinds: Record<string, { write(id: string, text: string): [string, object]; read: string }> = {
  // Each text has a cell of its own, by its first letter, so that no change overwrites another.
  sheet: { write: (id, text) => ["office.sheet.write", { id, cell: `A${text.charCodeAt(0) - 64}`, rows: [[text]] }], read: "office.sheet.read" },
  doc: { write: (id, text) => ["office.doc.write", { id, text }], read: "office.doc.read" },
  smartdoc: { write: (id, text) => ["office.doc.write", { id, text }], read: "office.doc.read" },
  slide: { write: (id, text) => ["office.slide.add", { id, slides: [{ title: text, body: "Agenda" }] }], read: "office.slide.read" },
  base: { write: (id, text) => ["office.base.write", { id, records: [{ values: { Name: text } }] }], read: "office.base.read" },
  board: { write: (id, text) => ["office.board.add", { id, items: [{ type: "sticky", text }] }], read: "office.board.read" },
};

for (const kind of ["sqlite", "postgres"] as const) {
  scenario(kind, "Office reads only the edited native block of an eight-thousand-cell workbook", async (context, variables) => {
    const { module, held } = probe();
    const server = await accountsServer(context, { ...variables, WORKSPACE_WORKER: "off" }, [...installed, module]);
    const ada = await server.person("ada", "admin");
    const file = (await server.call("POST", "/workspace-api/files", { kind: "sheet", name: "Item catalogue", parentId: null }, json(ada))).body.id;
    const sheet = "items";
    const db = held.storage!.database, provider = held.passages!.canonical!("sheet")!, main = held.main!;
    const actor: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, channel: "page", scopes: ["read", "write"], requestId: "large-native-book" };
    const caller = { workspace: actor.workspace, user: actor.actor.id, context: actor }, resource = { workspace: actor.workspace, type: "drive.file", id: file };
    const sheetOrder = [sheet, "south", "east", "west"];
    const opened = await main.open(caller, file, { id: file, name: "Item catalogue", appVersion: "", locale: "enUS", sheetOrder, styles: {},
      sheets: Object.fromEntries(sheetOrder.map(id => [id, { id, name: id, rowCount: 2048, columnCount: 1,
        cellData: Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [i, { 0: { v: i + 1, t: 2 } }])) }])) });
    const before = String(opened.revision);
    const complete = await provider.read(resource, before);
    assert.equal(complete.length, 8192);
    const snapshot = await db.getSnapshot({ userID: "workspace", request: {}, customData: {} }, file, { revision: opened.revision });
    const all = Object.values(snapshot?.workbook?.blockMeta ?? {}).flatMap(meta => meta.blocks);
    assert.ok(all.length >= 4, "The native fixture must span at least four stored blocks");
    const row = 1333, column = 0;
    const revision = await main.submit(caller, file, [{ id: "sheet.mutation.set-range-values", params: { unitId: file, subUnitId: sheet, cellValue: { [row]: { [column]: { v: 99321, t: 2 } } } } }], opened.revision);
    const read = context.mock.method(db, "getSheetBlock");
    const delta = await provider.changes!(resource, before, String(revision));
    assert.deepEqual(delta?.passages.map(p => [p.text, p.anchor]), [["99321", { kind: "cell", sheetId: sheet, row, column, quote: { exact: "99321" } }]]);
    assert.equal(delta?.keys.length, 2);
    const loaded = read.mock.calls.map(c => c.arguments[2]);
    assert.equal(loaded.length, 1, "Only one native block should be read for this cell");
    assert.ok(all.includes(loaded[0]));
    context.diagnostic("Updated 1/8192 cells and read 1/" + all.length + " native blocks.");
  });

  scenario(kind, "Office indexes only anchored SDK comment threads and invalidates edits and withdrawals", async (context, variables) => {
    const { module, held } = probe();
    const server = await accountsServer(context, variables, [...installed, module]);
    const { ok } = callers(server), { raw } = await sdkRoutes(server, context);
    const ada = await server.person("ada", "admin"), other = await server.person("bob", "member");
    const file = (await ok("office.document.create", { kind: "sheet", name: "Comment source", rows: [["Reviewed"]] }, ada)).id;
    const sheet = (await ok("office.range.list", { id: file }, ada)).sheets[0].id;
    await ok("office.sheet.write", { id: file, sheet: "Other", cell: "A1", rows: [["Visible worksheet"]] }, ada);
    const origin: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, channel: "page", scopes: ["read", "write"], requestId: "native-comment" };
    const caller = { workspace: "default", user: "ada", context: origin }, resource = { workspace: "default", id: file, type: "drive.file" };
    const main = held.main!, provider = held.passages!.canonical!("sheet")!;
    const opened = await main.open(caller, file);
    const native = async (action: string, body: object) => {
      const r = await raw("POST", "/universer-api/comment/unit/" + file + "/" + action, ada, { unitId: file, memberId: "editor-session", mention: [], ...body });
      assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body;
    };
    const content = (text: string) => JSON.stringify({ dataStream: text });
    const root = (await native("add", { content: content("Original forecast") })).comment;
    await native("add", { content: content("Unanchored draft comment") });
    const threadId = root.threadId, replyId = root.replies[0].replyId;
    assert.equal((await provider.revisions("default", [file])).get(file), String(opened.revision));
    await main.submit(caller, file, [{ id: "thread-comment.mutation.add-comment", params: { unitId: file, subUnitId: sheet, sync: true,
      comment: { id: replyId, threadId, ref: "A1", personId: "ada", dT: "2026-01-01T12:00:00Z", unitId: file, subUnitId: sheet, text: { dataStream: "Original forecast" } } } }], opened.revision);
    const current = async () => (await provider.revisions("default", [file])).get(file)!;
    const before = await current();
    const initial = (await provider.read(resource, before)).filter(p => p.field === "comment");
    assert.deepEqual(initial.map(p => [p.text, p.anchor]), [["Original forecast", { kind: "comment", subUnitId: sheet, threadId, commentId: replyId, quote: { exact: "Original forecast" } }]]);
    await native("edit", { threadId, replyId, content: content("NovemberTarget") });
    const after = await current();
    assert.notEqual(after, before);
    await assert.rejects(provider.read(resource, before));
    const end = Date.now() + 20_000;
    let hit: KnowledgePassage | undefined;
    while (!(hit = (await ok("knowledge.search", { query: "NovemberTarget", field: "comment" }, ada)).passages[0])) {
      assert.ok(Date.now() < end, "Edited comment was not reindexed"); await new Promise(resolve => setTimeout(resolve, 90));
    }
    assert.notEqual((await server.capability("knowledge.passage.get", { id: hit.id }, other)).status, 200);
    const reply = (await native("reply", { threadId, content: content("Reviewed in thread") })).reply;
    assert.deepEqual((await provider.read(resource, await current())).filter(p => p.field === "comment").map(p => p.text).sort(), ["NovemberTarget", "Reviewed in thread"]);
    const currentHits = async () => (await ok("knowledge.search", { query: "Reviewed in thread", field: "comment" }, ada) as KnowledgeSearchPage).passages;
    await context.waitFor(async () => assert.ok((await currentHits()).some(p => p.text === "Reviewed in thread"), "The authorized reply should be in the workspace index."), { timeout: 20_000 });
    const replyHit = (await currentHits()).find(p => p.text === "Reviewed in thread")!;
    const open = (id: string) => server.capability("knowledge.passage.get", { id }, ada);
    assert.equal((await open(replyHit.id)).status, 200);
    async function change(id: string, params: object) {
      const { revision } = await main.open(caller, file);
      await main.submit(caller, file, [{ id, params: { unitId: file, subUnitId: sheet, ...params } }], revision);
    }
    await change("sheet.mutation.set-worksheet-hidden", { hidden: 1 });
    assert.deepEqual((await provider.read(resource, await current())).filter(p => p.field === "comment"), []);
    assert.deepEqual(await currentHits(), []);
    for (const entry of [hit, replyHit]) assert.notEqual((await open(entry.id)).status, 200);
    await change("sheet.mutation.set-worksheet-hidden", { hidden: 0 });
    const shown = (await provider.read(resource, await current())).filter(p => p.field === "comment");
    assert.deepEqual(shown.map(p => p.text).sort(), ["NovemberTarget", "Reviewed in thread"]);
    await context.waitFor(async () => assert.ok((await currentHits()).some(p => p.text === "Reviewed in thread"), "Unhiding the sheet should restore its indexed comment."), { timeout: 20_000 });
    await change("sheet.mutation.remove-sheet", {});
    assert.deepEqual((await provider.read(resource, await current())).filter(p => p.field === "comment"), []);
    assert.deepEqual(await currentHits(), []);
    assert.notEqual((await open(replyHit.id)).status, 200);
    await native("delete", { threadId, replyId: reply.replyId });
    await native("delete", { threadId });
    assert.equal((await provider.read(resource, await current())).filter(p => p.field === "comment").length, 0);
    assert.notEqual((await server.capability("knowledge.passage.get", { id: hit.id }, ada)).status, 200);
  });

  scenario(kind, "Office reads live SDK comment roots and replies only for visible presentation and board pages", async (context, variables) => {
    const { module, held } = probe();
    const server = await accountsServer(context, variables, [...installed, module]), { ok } = callers(server);
    const { raw } = await sdkRoutes(server, context), owner = await server.person("ada", "admin");
    const { LocaleType } = await import("@univerjs/core");
    const { getSlidesEmptySnapshot } = await import("@univerjs-pro/slides");
    const { getBoardsEmptySnapshot } = await import("@univerjs-pro/boards");
    const { serializeThreadCommentAnchor, ThreadCommentAnchorKind } = await import("@univerjs/thread-comment");
    const actor: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, channel: "page", scopes: ["read", "write"], requestId: "page-comments" };
    const caller = { workspace: actor.workspace, user: actor.actor.id, context: actor };
    for (const product of ["slide", "board"] as const) {
      const file = (await server.call("POST", "/workspace-api/files", { kind: product, name: "Comments", parentId: null }, json(owner))).body.id;
      const data = product === "slide" ? getSlidesEmptySnapshot(file, LocaleType.EN_US, "Comments") : getBoardsEmptySnapshot(file, "Comments");
      const template = data.slides![data.slideOrder![0]];
      const pages = { shown: { ...template, id: "shown" }, hidden: { ...template, id: "hidden", visible: false } };
      const order = ["shown", "hidden"], roots: Record<string, object[]> = {};
      const native = async (action: string, payload: object) => {
        const result = await raw("POST", "/universer-api/comment/unit/" + file + "/" + action, owner, { unitId: file, memberId: "page-reader", mention: [], ...payload });
        assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body;
      };
      for (const subUnitId of [...order, "deleted"]) {
        const text = subUnitId + " root", content = JSON.stringify({ dataStream: text });
        const { comment } = await native("add", { content });
        await native("reply", { threadId: comment.threadId, content: JSON.stringify({ dataStream: subUnitId + " reply" }) });
        const ref = serializeThreadCommentAnchor({ kind: product === "slide" ? ThreadCommentAnchorKind.SLIDE_POSITION : ThreadCommentAnchorKind.BOARD_POSITION, x: 1, y: 1, pageId: subUnitId });
        roots[subUnitId] = [{ id: comment.replies[0].replyId, threadId: comment.threadId, ref, personId: "ada", dT: new Date(0).toISOString(), unitId: file, subUnitId, text: { dataStream: text } }];
      }
      await held.main!.open(caller, file, { ...data, slideOrder: order, slides: pages, activeSlideId: "shown",
        ...(product === "board" && { pageOrder: order, pages, activePageId: "shown" }),
        resources: [{ name: product.toUpperCase() + "_UNIVER_THREAD_COMMENT_PLUGIN", data: JSON.stringify(roots) }] });
      const projection = held.passages!.canonical!(product)!;
      const revision = (await projection.revisions("default", [file])).get(file)!;
      const passages = await projection.read({ workspace: "default", type: "drive.file", id: file }, revision);
      assert.deepEqual(passages.filter(p => p.field === "comment").map(p => p.text).sort(), ["shown reply", "shown root"], product);
    }
  });

  scenario(kind, "PDF sources expose physical page text and image-only OCR candidates through the installed exchange", async (context, variables) => {
    const { module, held } = probe();
    await accountsServer(context, variables, [...installed, module]);
    assert.ok(held.pdf);
    const normal = await held.pdf.read(knowledgePdf());
    assert.deepEqual(normal.passages.map(({ anchor, text }) => [anchor, text]), [[{ kind: "page", page: 1 }, "January report"], [{ kind: "page", page: 2 }, "February contract"]]);
    assert.deepEqual([normal.pageCount, normal.ocrPages, normal.redacted], [3, [3], undefined]);
    const redacted = await held.pdf.read(knowledgePdf(true));
    assert.deepEqual(redacted.passages.map(({ text }) => text), ["January report"]);
    assert.deepEqual([redacted.pageCount, redacted.ocrPages, redacted.redacted], [3, [], true]);
  });

  scenario(kind, "Office delivers committed sheet regions and keeps draft revisions separate until merge", async (context, variables) => {
    const { module, held } = probe();
    const server = await accountsServer(context, variables, [...installed, module]);
    const { ok, tool } = callers(server);
    const ada = await server.person("ada", "admin");
    const assistant = await server.app("Sheet assistant", ada);
    const file = (await ok("office.document.create", { kind: "sheet", name: "Updates", rows: [[5]] }, ada)).id as string;
    const canonical = held.passages?.canonical?.("sheet");
    assert.ok(canonical);
    const resource = { workspace: "default", type: "drive.file", id: file };
    const query = async (word: string) => ((await ok("knowledge.search", { query: word }, ada) as KnowledgeSearchPage).passages).filter(p => p.resource.id === file);
    async function indexed(word: string): Promise<KnowledgePassage[]> {
      const deadline = Date.now() + 20_000;
      for (;;) { const results = await query(word); if (results.length) return results;
        assert.ok(Date.now() < deadline, "Did not index native text: " + word); await new Promise(resolve => setTimeout(resolve, 80)); }
    }
    const listed = await ok("office.range.list", { id: file }, ada);
    const sheet = listed.sheets[0].id as string;
    const owner: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" },
      channel: "page", scopes: ["read", "write"], requestId: "browser-change", correlationId: "same-chain", causationId: "prior-step" };
    const caller = { workspace: owner.workspace, user: owner.actor.id, context: owner };
    const main = held.main!;
    const cell = (row: number, col: number, v: number) => ({ id: "sheet.mutation.set-range-values",
      params: { unitId: file, subUnitId: sheet, cellValue: { [row]: { [col]: { v, t: 2 } } } } });
    const rect = (row: number, col: number) => ({ startRow: row, endRow: row, startColumn: col, endColumn: col });
    const edited = "office.sheet.range.edited", changed = "office.sheet.range.changed", updated = "office.worktree.updated";
    type Delivered = { subject: string; correlationid: string; causationid: string; data: { id: string; revision: number; [key: string]: unknown } };
    const events = async (type: string, subject = file) => (await ok("admin.event.list", { type, limit: 100 }, ada) as Delivered[]).filter((e) => e.subject === subject);
    async function delivered(type: string, revision?: number, subject = file) {
      const deadline = Date.now() + 30_000;
      while (true) {
        const found = (await events(type, subject)).filter((e) => revision === undefined || e.data.revision === revision);
        if (found.length) { assert.equal(found.length, 1); return found[0]; }
        assert.ok(Date.now() < deadline, `Missing ${type} at revision ${revision}`);
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
    }

    // Two writes in one browser changeset can leave the business value where it started.
    const opened = await main.open(caller, file);
    const unchanged = await main.submit(caller, file, [cell(0, 0, 7), cell(0, 0, 5)], opened.revision, { submissionId: "same-revision" });
    const touched = await delivered(edited, unchanged);
    assert.deepEqual(touched.data, { id: file, revision: unchanged, sheetId: sheet, ranges: [rect(0, 0)], namedRangeIds: [] });
    assert.deepEqual([touched.correlationid, touched.causationid], ["same-chain", "prior-step"]);
    assert.equal((await events(changed)).filter((e) => e.data.revision === unchanged).length, 0);

    // A duplicate submission and a sparse paste must yield one event with the two exact regions.
    const beforePatch = await canonical.read(resource, String(unchanged));
    assert.ok(beforePatch.some(p => p.text === "5"));
    const cells = [cell(1, 1, 12), cell(3, 2, 25)];
    const sparse = await main.submit(caller, file, cells, unchanged, { submissionId: "sparse" });
    assert.equal(await main.submit(caller, file, cells, unchanged, { submissionId: "sparse" }), sparse);
    assert.deepEqual((await delivered(changed, sparse)).data.ranges, [rect(1, 1), rect(3, 2)]);
    const delta = await canonical.changes!(resource, String(unchanged), String(sparse));
    assert.deepEqual(delta?.passages.map(p => p.text), ["12", "25"]);
    assert.equal(delta?.keys.length, 4);
    assert.equal(await canonical.changes!(resource, String(sparse), String(sparse + 2)), undefined);
    const [one] = await indexed("25");
    assert.deepEqual(one.anchor, { kind: "cell", sheetId: sheet, row: 3, column: 2, quote: { exact: "25" } });

    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
    await ok("office.review.update", { id: file, expectedVersion: 0, enabled: true }, ada);
    assert.equal((await tool("office.sheet.write", { id: file, cell: "C7", rows: [["Draft value"]] }, assistant.headers)).refused, false);
    const [draft] = await ok("office.worktree.list", { id: file }, ada) as DocumentWorktree[];
    const branch = await delivered(updated);
    const draftHit = await tool("office.worktree.search", { id: file, worktree: draft.id, query: "Draft value" }, assistant.headers);
    assert.equal(draftHit.refused, false, JSON.stringify(draftHit));
    assert.deepEqual(draftHit.output.passages.map((p: { text: string }) => p.text), ["Draft value"]);
    const { port } = await sdkRoutes(server, context);
    const cliDirectory = join(variables.WORKSPACE_DATA, "test-terminal"), cliServer = "http://127.0.0.1:" + port;
    await mkdir(join(cliDirectory, "open-workspace"), { recursive: true });
    await writeFile(join(cliDirectory, "open-workspace", "cli.json"), JSON.stringify({ server: cliServer, clientId: assistant.client,
      accessToken: assistant.tokens.access_token, refreshToken: assistant.tokens.refresh_token, expiresAt: Date.now() + 60_000, scope: "read write" }), { mode: 0o600 });
    const terminal = await promisify(execFile)(process.execPath, ["--no-warnings", "--experimental-strip-types", "apps/cli/src/main.ts", "call",
      "office.worktree.search", JSON.stringify({ id: file, worktree: draft.id, query: "Draft value" })], { env: { ...process.env, XDG_CONFIG_HOME: cliDirectory, WORKSPACE_SERVER: cliServer } });
    assert.deepEqual(JSON.parse(terminal.stdout).passages, draftHit.output.passages);
    assert.equal((await tool("office.worktree.search", { id: file, worktree: draft.id, query: "Draft value" }, (await server.app("Another agent", ada)).headers)).refused, true);
    assert.deepEqual(await query("Draft value"), []);
    assert.equal((await canonical.revisions("default", [file])).get(file), String(sparse));
    assert.deepEqual(branch.data, { id: draft.id, file, revision: branch.data.revision });
    assert.equal((await events(edited)).filter((e) => e.data.revision > sparse).length, 0);
    await ok("office.sheet.reshape", { id: file, change: "insert_rows", at: 1, count: 1 }, ada);
    assert.equal((await tool("office.worktree.submit", { id: file, worktree: draft.id }, assistant.headers)).refused, false);
    await ok("office.worktree.merge", { id: file, worktree: draft.id }, ada);
    const merged = (await main.open(caller, file)).revision;
    assert.deepEqual((await delivered(changed, merged)).data.ranges, [rect(7, 2)]);
    assert.deepEqual((await delivered(edited, merged)).data.ranges, [rect(7, 2)]);
    await delivered("office.document.committed", merged);
    assert.deepEqual((await indexed("Draft value")).map(p => p.anchor), [{ kind: "cell", sheetId: sheet, row: 7, column: 2, quote: { exact: "Draft value" } }]);
    assert.equal(await canonical.changes!(resource, String(sparse), String(merged)), undefined);
    assert.notEqual((await server.capability("knowledge.passage.get", { id: one.id }, await server.person("other", "member"))).status, 200);

    const chartAt = await main.submit(caller, file, [{ id: "sheet.mutation.insert-chart", params:
      { unitId: file, subUnitId: sheet, chartId: "line", chartType: 2, range: rect(0, 0) } }], merged);
    assert.deepEqual((await delivered("office.sheet.chart.added", chartAt)).data, { id: file, revision: chartAt, sheetId: sheet, chartId: "line" });
    const doc = (await ok("office.document.create", { kind: "doc", name: "Body" }, ada)).id;
    await ok("office.doc.write", { id: doc, text: "Keep the body private." }, ada);
    const docAt = (await main.open(caller, doc)).revision;
    assert.deepEqual((await delivered("office.doc.content.edited", docAt, doc)).data, { id: doc, revision: docAt });
    const slides = (await ok("office.document.create", { kind: "slide", name: "Pages" }, ada)).id;
    const page = await ok("office.slide.add", { id: slides, slides: [{ title: "A new page" }] }, ada);
    const pageAt = (await main.open(caller, slides)).revision;
    assert.deepEqual((await delivered("office.slide.page.added", pageAt, slides)).data, { id: slides, revision: pageAt, pageId: page.slides[0].id });
  });

  scenario(kind, "AGP-050: the setting is offered by the organization, per kind of document, and never for a PDF", async (context, variables) => {
    const server = await accountsServer(context, variables);
    const { call, capability, person, app } = server;
    const { ok, tool, tools } = callers(server);
    const ada = await person("ada", "admin");
    const assistant = await app("Ada's assistant", ada);
    const made = async (fileKind: string) => (await call("POST", "/workspace-api/files", { kind: fileKind, name: `A ${fileKind}`, parentId: null }, json(ada))).body.id as string;
    const sheet = await made("sheet");

    // Until the organization offers worktrees, the setting says so, and no worktree tool is found or runs (WT-02).
    const before = await ok("office.review.get", { id: sheet }, ada) as DocumentReviewSetting;
    assert.deepEqual([before.enabled, before.version, before.canChange, before.limit?.code, before.unattributed], [false, 0, true, "not_offered", undefined]);
    assert.deepEqual((await tools(assistant.headers)).filter((name) => name.startsWith("office_worktree")), []);
    const closed = await capability("office.worktree.list", { id: sheet }, ada);
    assert.deepEqual([closed.status, closed.body.code], [403, "not_enabled"]);
    const refused = await capability("office.review.update", { id: sheet, expectedVersion: 0, enabled: true }, ada);
    assert.deepEqual([refused.status, refused.body.code, refused.body.detail?.limit], [403, "not_enabled", "not_offered"]);

    // An administrator offers them: every kind the editors make can have the setting, and a PDF cannot.
    assert.equal((await capability("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada)).status, 200);
    for (const fileKind of Object.keys(kinds)) {
      const setting = await ok("office.review.get", { id: fileKind === "sheet" ? sheet : await made(fileKind) }, ada) as DocumentReviewSetting;
      assert.deepEqual([setting.kind, setting.enabled, setting.limit], [fileKind, false, undefined]);
    }
    const pdf = await made("pdf");
    const unbranched = await ok("office.review.get", { id: pdf }, ada) as DocumentReviewSetting;
    assert.deepEqual([unbranched.limit?.code, /does not branch PDF/.test(unbranched.limit!.reason)], ["kind", true]);
    const on = await capability("office.review.update", { id: pdf, expectedVersion: 0, enabled: true }, ada);
    assert.deepEqual([on.body.code, on.body.detail?.limit], ["unsupported", "kind"]);
    // The same answer through MCP, where the worktrees' tools are now found.
    const read = await tool("office.review.get", { id: pdf }, assistant.headers);
    assert.deepEqual([read.refused, read.output.limit?.code], [false, "kind"]);
    assert.deepEqual((await tools(assistant.headers)).filter((name) => name.startsWith("office_worktree")).sort(), [
      "office_worktree_discard", "office_worktree_get", "office_worktree_list", "office_worktree_merge", "office_worktree_open", "office_worktree_preview",
      "office_worktree_review", "office_worktree_search", "office_worktree_submit",
    ]);
    assert.deepEqual(await ok("office.worktree.list", { id: sheet }, ada), []);
    // Under Part N (BP60 revising AP5), autonomous/outside apps default to pending (worktree) once worktrees are offered.
    const heldByDefault = await tool("office.sheet.write", { id: sheet, rows: [["Held", 50]] }, assistant.headers);
    assert.equal(heldByDefault.refused, false, JSON.stringify(heldByDefault.output));
    assert.equal((await ok("office.worktree.list", { id: sheet }, ada) as DocumentWorktree[]).length, 1);
    assert.deepEqual((await ok("office.sheet.read", { id: sheet }, ada)).values, []);
    // Owner Decision A1: outside apps stay permanently held in worktrees even when `copilot.pendingChanges.autonomous` is set to "direct",
    // while the person acting directly writes straight to main when the document's strict setting is off.
    await ok("admin.setting.change", { key: "copilot.pendingChanges.autonomous", value: "direct", expectedVersion: 0 }, ada);
    const stillHeld = await tool("office.sheet.write", { id: sheet, rows: [["HeldAgain", 75]] }, assistant.headers);
    assert.equal(stillHeld.refused, false, JSON.stringify(stillHeld.output));
    assert.deepEqual((await ok("office.sheet.read", { id: sheet }, ada)).values, [], "outside app remains held in its worktree under Owner Decision A1");
    assert.deepEqual((await tool("office.sheet.read", { id: sheet }, assistant.headers)).output.values, [["HeldAgain", 75]]);
    await ok("office.sheet.write", { id: sheet, rows: [["Desk", 100]] }, ada);
    assert.deepEqual((await ok("office.sheet.read", { id: sheet }, ada)).values, [["Desk", 100]]);
  });

  scenario(kind, "AGP-AT-04: the owner turns the setting on, agents write worktrees, people merge, and the record says who", async (context, variables) => {
    const { module, held } = probe();
    const server = await accountsServer(context, variables, [...installed, module]);
    const { call, capability, person, app } = server;
    const { ok, tool } = callers(server);
    const ada = await person("ada", "admin");
    const grace = await person("grace", "member");
    const bob = await person("bob", "member");
    const vera = await person("vera", "member");
    const assistant = await app("Ada's assistant", ada);
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
    // Isolate the per-document strict setting (AGP-050) from the Part N autonomous-pending default tested in pending-changes-bp60.test.ts.
    await ok("admin.setting.change", { key: "copilot.pendingChanges.autonomous", value: "direct", expectedVersion: 0 }, ada);
    const pricing = await serviceAccount(server, ok, ada, "Pricing");

    const quote = (await ok("office.document.create", { kind: "sheet", name: "Quote", rows: [["Item", "Price"], ["Desk", 100]] }, ada)).id as string;
    for (const id of ["grace", "bob", pricing.id]) await ok("drive.access.grant", { id: quote, subject: { kind: "user", id }, role: "editor" }, ada);
    await ok("drive.access.grant", { id: quote, subject: { kind: "user", id: "vera" }, role: "viewer" }, ada);
    const write = (text: string, cell: string): [string, object] => ["office.sheet.write", { id: quote, cell, rows: [[text]] }];
    const content = async (who: Headers) => JSON.stringify((await ok("office.sheet.read", { id: quote }, who)).values);
    const listed = async (who: Headers) => await ok("office.worktree.list", { id: quote }, who) as DocumentWorktree[];

    // The setting: off by default; edit access and an agent never change it; the owner does (AGP-050).
    const off = await ok("office.review.get", { id: quote }, grace) as DocumentReviewSetting;
    assert.deepEqual([off.enabled, off.limit, off.canChange], [false, undefined, false]);
    assert.equal((await capability("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, bob)).status, 403, "edit access does not include it");
    assert.equal((await capability("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, assistant.headers)).status, 403, "nor does an agent acting for the owner");
    assert.equal((await tool("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, assistant.headers)).refused, true);
    assert.equal((await capability("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, pricing.headers)).status, 403);
    assert.equal((await capability("office.worktree.open", { id: quote }, ada)).status, 400, "a person's direct edits are never held while it is off");
    const on = await ok("office.review.update", { id: quote, expectedVersion: 0, enabled: true, reviewers: ["grace"] }, ada) as DocumentReviewSetting;
    assert.deepEqual([on.enabled, on.reviewers, on.version, on.updatedBy], [true, ["grace"], 1, "ada"]);
    const eli = await person("eli", "member");
    const reviewedShare = await capability("office.mention.create", { id: quote, cell: "C1", person: "eli", share: "viewer" }, assistant.headers);
    assert.equal(reviewedShare.status, 412, JSON.stringify(reviewedShare.body));
    const privateRead = await capability("office.mention.list", { id: quote }, eli);
    assert.ok([403, 404].includes(privateRead.status), JSON.stringify(privateRead.body));

    // An outside agent acting for the owner, over MCP: its change is kept, and is not in the main document (AGP-051).
    const first = await tool(...write("Lamp 40", "A3"), assistant.headers);
    assert.equal(first.refused, false, JSON.stringify(first.output));
    assert.match(JSON.stringify(first.output), /Lamp 40/, "the agent is answered from its worktree");
    assert.doesNotMatch(await content(ada), /Lamp/);
    const [mine] = await listed(assistant.headers);
    assert.deepEqual([mine.state, mine.written.by.id, mine.written.by.app?.name, mine.canSubmit, mine.canMerge], ["written", "ada", "Ada's assistant", true, false]);
    // It keeps writing to the same worktree, and reads its own changes there, which nobody else's reading shows (AGP-052).
    assert.equal((await tool(...write("Shelf 60", "A4"), assistant.headers)).refused, false);
    assert.deepEqual((await listed(ada)).map((entry) => entry.id), [mine.id]);
    assert.match(JSON.stringify((await tool("office.sheet.read", { id: quote }, assistant.headers)).output), /Lamp 40.*Shelf 60/);
    assert.equal((await tool("office.worktree.open", { id: quote }, assistant.headers)).output.id, mine.id);
    assert.equal((await capability("office.worktree.open", { id: quote }, ada)).status, 400, "a person's changes are the main document's");
    // A service account over HTTP: a worktree of its own.
    await ok(...write("Rug 80", "A6"), pricing.headers);
    const all = await listed(ada);
    assert.deepEqual(all.map((entry) => [entry.written.by.kind, entry.state]).sort(), [["person", "written"], ["service", "written"]]);
    const theirs = all.find((entry) => entry.written.by.kind === "service")!;
    assert.doesNotMatch(await content(ada), /Lamp|Shelf|Rug/);
    assert.doesNotMatch(JSON.stringify((await ok("office.sheet.read", { id: quote }, pricing.headers)).values), /Lamp/, "one agent does not read another's worktree");

    // The same holds below the tools: a changeset to the main document under a delegation, which is what a
    // collaboration session opened by an app sends, is refused; and Drive keeps no snapshot an agent saves (AGP-053).
    const asApp: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "session",
      delegation: { client: assistant.client, name: "Ada's assistant", grant: "session" } };
    const { revision } = await held.main!.open({ workspace: "default", user: "ada" }, quote);
    await assert.rejects(held.main!.submit({ workspace: "default", user: "ada", context: asApp }, quote, [{ id: "sheet.mutation.set-range-values", params: { unitId: quote } }], revision),
      /agent changes be reviewed/);
    const saved = await call("PUT", `/workspace-api/files/${quote}/content`, { content: { id: quote }, preview: "Lamp" }, json(assistant.headers));
    assert.deepEqual([saved.status, saved.body.detail?.review], [403, "required"]);

    // An app is granted writing a worktree apart from editing (AGP-025): one granted only to edit cannot write here now.
    const editor = await app("Edits only", ada, { items: [kindGrant("drive.file", "read", "edit")] });
    const edits = await capability(...write("Vase 9", "A10"), editor.headers);
    assert.deepEqual([edits.status, edits.body.detail?.act], [403, "write_worktree"], JSON.stringify(edits.body));
    const brancher = await app("Writes worktrees", ada, { items: [kindGrant("drive.file", "read", "write_worktree")] });
    const branched = await capability(...write("Vase 9", "A10"), brancher.headers);
    assert.equal(branched.status, 200, JSON.stringify(branched.body));
    assert.doesNotMatch(await content(ada), /Vase/);
    assert.equal((await capability(...write("Vase 9", "A10"), editor.headers)).status, 403);

    // People with edit access keep editing the main document.
    await ok(...write("Chair 70", "A5"), bob);
    assert.match(await content(ada), /Chair 70/);

    // The agent submits, and never reviews or merges, its own or another's; nor does a service account (AGP-052).
    assert.equal((await capability("office.worktree.preview", { id: quote, worktree: mine.id }, ada)).status, 409, "a worktree being written is not evaluated");
    const submitted = await tool("office.worktree.submit", { id: quote, worktree: mine.id }, assistant.headers);
    assert.deepEqual([submitted.refused, submitted.output.state, submitted.output.submitted?.by.app?.name], [false, "submitted", "Ada's assistant"]);
    assert.equal((await tool(...write("Late 1", "A7"), assistant.headers)).refused, false, "a later change opens a new worktree");
    assert.equal((await listed(ada)).length, 4);
    for (const agent of [assistant.headers, pricing.headers]) {
      assert.equal((await capability("office.worktree.merge", { id: quote, worktree: mine.id }, agent)).status, 403);
      assert.equal((await capability("office.worktree.review", { id: quote, worktree: mine.id, decision: "approved" }, agent)).status, 403);
    }
    assert.equal((await tool("office.worktree.merge", { id: quote, worktree: mine.id }, assistant.headers)).refused, true);
    // Edit access alone does not merge; a worktree that was not submitted is not merged by anyone.
    assert.equal((await capability("office.worktree.merge", { id: quote, worktree: mine.id }, bob)).status, 403);
    assert.equal((await capability("office.worktree.merge", { id: quote, worktree: theirs.id }, ada)).status, 409);
    assert.doesNotMatch(await content(ada), /Lamp/);

    // The reviewer sees that it fits a document that moved on, and merges at the revision looked at: now the main
    // document shows the agent's change beside what people wrote meanwhile.
    const preview = await ok("office.worktree.preview", { id: quote, worktree: mine.id }, grace) as WorktreePreview;
    assert.deepEqual([preview.status, preview.behind, preview.revision > revision], ["fits", true, true]);
    // What merging would make holds the agent's unmerged change, so it is shown to those who may review or merge the
    // worktree and to its own agent, not to every reader (the owner, 2026-11-28): a reviewer reads it over HTTP and
    // MCP; an editor who is not a reviewer and a viewer are refused it on both, and still see whether it fits.
    const result = await ok("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, grace) as WorktreePreview;
    assert.match(JSON.stringify(result.content), /Lamp 40.*Chair 70|Chair 70.*Lamp 40/s);
    const overMcp = await tool("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, grace);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.output).slice(0, 300));
    assert.match(JSON.stringify(overMcp.output.content), /Lamp 40/);
    for (const reader of [bob, vera]) {
      const refused = await capability("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, reader);
      assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"], JSON.stringify(refused.body).slice(0, 300));
      assert.doesNotMatch(JSON.stringify(refused.body), /Lamp/);
      const refusedOverMcp = await tool("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, reader);
      assert.equal(refusedOverMcp.refused, true);
      assert.match(JSON.stringify(refusedOverMcp.output), /reviewers its setting names/);
      assert.doesNotMatch(JSON.stringify(refusedOverMcp.output), /Lamp/);
      const status = await ok("office.worktree.preview", { id: quote, worktree: mine.id }, reader) as WorktreePreview;
      assert.deepEqual([status.status, status.behind, status.content], ["fits", true, undefined], "whether it fits is not its content");
    }
    // The agent still reads its own worktree's result, and another agent does not.
    const ownResult = await tool("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, assistant.headers);
    assert.equal(ownResult.refused, false, JSON.stringify(ownResult.output).slice(0, 300));
    assert.match(JSON.stringify(ownResult.output.content), /Lamp 40/);
    assert.equal((await capability("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, pricing.headers)).status, 403);
    // Each is told whether it may look, so that the page offers the review only to them.
    const previews = async (who: Headers) => (await listed(who)).find((entry) => entry.id === mine.id)!.canPreview;
    assert.deepEqual([await previews(ada), await previews(grace), await previews(bob), await previews(vera), await previews(assistant.headers), await previews(pricing.headers)],
      [true, true, false, false, true, false]);
    const stale = await capability("office.worktree.merge", { id: quote, worktree: mine.id, expectedRevision: revision }, grace);
    assert.equal(stale.status, 409, "the document moved since that revision");
    const merged = await ok("office.worktree.merge", { id: quote, worktree: mine.id, expectedRevision: preview.revision }, grace) as DocumentWorktree;
    assert.deepEqual([merged.state, merged.written.by.app?.name, merged.submitted?.by.id, merged.reviewed?.by.id, merged.reviewed?.decision, merged.merged?.by.id, merged.merged!.revision > preview.revision],
      ["merged", "Ada's assistant", "ada", "grace", "approved", "grace", true]);
    const after = await content(ada);
    assert.match(after, /Lamp 40/);
    assert.match(after, /Shelf 60/);
    assert.match(after, /Chair 70/);
    assert.doesNotMatch(after, /Rug|Late/);
    assert.equal((await capability("office.worktree.merge", { id: quote, worktree: mine.id }, grace)).status, 409, "merged once");
    assert.equal((await ok("office.worktree.preview", { id: quote, worktree: mine.id }, grace) as WorktreePreview).status, "merged");

    // The record ties the worktree's steps together by its id (AGP-053).
    const audit = (await ok("admin.audit.list", { resource: mine.id }, ada) as AuditRecord[]).map((entry) => [entry.capability, entry.actor.id, entry.delegation?.name, entry.operation?.parent?.id]).reverse();
    assert.deepEqual(audit, [
      ["office.worktree.created", "ada", "Ada's assistant", quote], ["office.worktree.submitted", "ada", "Ada's assistant", quote], ["office.worktree.merged", "grace", undefined, quote],
    ]);
    const events = (await ok("admin.event.list", { type: "office.worktree.merged" }, ada) as { data: { id: string; file: string } }[]).filter((event) => event.data.file === quote);
    assert.deepEqual(events.map((event) => event.data.id), [mine.id]);

    // A reviewer asks the service account for changes, which gives its worktree back to write on.
    await ok("office.worktree.submit", { id: quote, worktree: theirs.id }, pricing.headers);
    assert.equal((await capability(...write("Mat 20", "A9"), pricing.headers)).status, 200, "a submitted worktree is frozen: the change opens another");
    const back = await ok("office.worktree.review", { id: quote, worktree: theirs.id, decision: "changes_requested", note: "Rugs are not sold." }, grace) as DocumentWorktree;
    assert.deepEqual([back.state, back.reviewed?.decision, back.reviewed?.note], ["written", "changes_requested", "Rugs are not sold."]);

    // Turning the setting off keeps the worktrees and merges none (AGP-052); under Owner Decision A1 a service account's
    // change still lands in its worktree while worktrees are offered, whereas a person writes directly to the main document.
    const turnedOff = await ok("office.review.update", { id: quote, expectedVersion: 1, enabled: false }, ada) as DocumentReviewSetting;
    assert.deepEqual([turnedOff.enabled, turnedOff.version], [false, 2]);
    assert.deepEqual((await listed(ada)).map((entry) => entry.state).sort(), ["merged", "written", "written", "written", "written"]);
    assert.doesNotMatch(await content(ada), /Rug|Late|Mat/);
    await ok(...write("HeldService 5", "A8"), pricing.headers);
    assert.doesNotMatch(await content(ada), /HeldService 5/);
    assert.match(await content(pricing.headers), /HeldService 5/);
    await ok(...write("Direct 5", "A8"), ada);
    assert.match(await content(ada), /Direct 5/);
    const gone = await ok("office.worktree.discard", { id: quote, worktree: theirs.id }, grace) as DocumentWorktree;
    assert.deepEqual([gone.state, gone.discarded?.by.id], ["discarded", "grace"]);
    assert.equal((await capability("office.worktree.submit", { id: quote, worktree: theirs.id }, pricing.headers)).status, 409, "what is discarded is over");
  });

  scenario(kind, "AGP-050: where the organization stops offering worktrees, an agent's change to a reviewed document is refused, and its worktree waits", async (context, variables) => {
    const { module, held } = probe();
    const server = await accountsServer(context, variables, [...installed, module]);
    const { call, capability, person, app } = server;
    const { ok, tool } = callers(server);
    const ada = await person("ada", "admin");
    const assistant = await app("Ada's assistant", ada);
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
    const quote = (await ok("office.document.create", { kind: "sheet", name: "Quote", rows: [["Item", "Price"], ["Desk", 100]] }, ada)).id as string;
    await ok("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, ada);
    const write = (text: string, cell: string): [string, object] => ["office.sheet.write", { id: quote, cell, rows: [[text]] }];
    const content = async () => JSON.stringify((await ok("office.sheet.read", { id: quote }, ada)).values);
    assert.equal((await tool(...write("Lamp 40", "A3"), assistant.headers)).refused, false);
    const [kept] = await ok("office.worktree.list", { id: quote }, ada) as DocumentWorktree[];

    // An administrator stops offering worktrees: nothing an agent writes to the document is kept, in a worktree or in it.
    await ok("admin.setting.change", { key: OFFERED, value: false, expectedVersion: 1 }, ada);
    const reason = /does not offer worktrees; turn it on or turn off review for the document/;
    const overMcp = await tool(...write("Shelf 60", "A4"), assistant.headers);
    assert.equal(overMcp.refused, true);
    assert.match(JSON.stringify(overMcp.output), reason);
    const overHttp = await capability(...write("Shelf 60", "A4"), assistant.headers);
    assert.deepEqual([overHttp.status, overHttp.body.code, overHttp.body.detail?.resolution], [403, "not_enabled", "not_enabled"], JSON.stringify(overHttp.body));
    assert.match(overHttp.body.message, reason);
    const saved = await call("PUT", `/workspace-api/files/${quote}/content`, { content: { id: quote }, preview: "Shelf" }, json(assistant.headers));
    // Drive answers not_enabled with its own status for it, 503.
    assert.deepEqual([saved.status, saved.body.code], [503, "not_enabled"], JSON.stringify(saved.body));
    assert.match(saved.body.message, reason);
    // A collaboration session opened with a delegation is refused with the same reason.
    const asApp: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "session",
      delegation: { client: assistant.client, name: "Ada's assistant", grant: "session" } };
    const { revision } = await held.main!.open({ workspace: "default", user: "ada" }, quote);
    await assert.rejects(held.main!.submit({ workspace: "default", user: "ada", context: asApp }, quote, [{ id: "sheet.mutation.set-range-values", params: { unitId: quote } }], revision), reason);
    // The agent still reads the document, the main one; the owner still edits it.
    const read = await tool("office.sheet.read", { id: quote }, assistant.headers);
    assert.equal(read.refused, false, JSON.stringify(read.output));
    assert.doesNotMatch(JSON.stringify(read.output), /Lamp|Shelf/);
    await ok(...write("Chair 70", "A5"), ada);
    assert.match(await content(), /Chair 70/);
    assert.doesNotMatch(await content(), /Lamp|Shelf/);

    // Offered again, the worktree made before is there for review, as it was, and the agent goes on writing to it.
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 2 }, ada);
    const again = await ok("office.worktree.list", { id: quote }, ada) as DocumentWorktree[];
    assert.deepEqual(again.map((entry) => [entry.id, entry.state]), [[kept.id, "written"]]);
    assert.equal((await tool(...write("Shelf 60", "A4"), assistant.headers)).refused, false);
    assert.deepEqual((await ok("office.worktree.list", { id: quote }, ada) as DocumentWorktree[]).map((entry) => entry.id), [kept.id]);
    assert.doesNotMatch(await content(), /Lamp|Shelf/);
  });

  scenario(kind, "AGP-051, AGP-053: a person joins an agent's worktree in a session, and the Worktree endpoint keeps the workspace's rules", async (context, variables) => {
    const server = await accountsServer(context, variables);
    const { person, app } = server;
    const { ok, tool } = callers(server);
    const ada = await person("ada", "admin");
    const carol = await person("carol", "member");
    const assistant = await app("Ada's assistant", ada);
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
    const quote = (await ok("office.document.create", { kind: "sheet", name: "Quote", rows: [["Item", "Price"], ["Desk", 100]] }, ada)).id as string;
    await ok("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, ada);
    // The agent's session is answered its worktree before it edits, as office.worktree.open says, and the page where a
    // browser agent works in it with its token (AGP-053).
    const mine = (await tool("office.worktree.open", { id: quote }, assistant.headers)).output as DocumentWorktree;
    assert.deepEqual([mine.state, mine.page], ["written", `#/file/${quote}/agent`]);

    // The SDK's routes are on the HTTP server itself.
    const { raw, joins } = await sdkRoutes(server, context);
    const root = `/universer-api/worktrees/${mine.id}`;

    // Who may read the document sees the worktree's state; a member it was not shared with does not.
    const read = await raw("GET", root, ada);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.match(JSON.stringify(read.body), /"draft"/);
    assert.equal((await raw("GET", root, assistant.headers)).status, 200);
    const stranger = await raw("GET", root, carol);
    assert.notEqual(stranger.status, 200, JSON.stringify(stranger.body));
    // An editor that only shows the document, as the reviewer's preview of a merge, is held as a viewer's: it looks,
    // copies and prints, and neither edits nor comments, whatever its person may do in the document (AGP-052).
    const asking = { requests: [{ unitID: quote, objectID: quote, actions: [0, 1, 5, 6] }] };
    const actions = (answer: { body: any }) => (answer.body.objectActions[0].actions as { allowed: boolean }[]).map((entry) => entry.allowed);
    assert.deepEqual(actions(await raw("POST", "/universer-api/authz/-/object/-/batch_allowed", ada, asking)), [true, true, true, true]);
    assert.deepEqual(actions(await raw("POST", "/universer-api/authz/view/-/object/-/batch_allowed", ada, asking)), [true, false, false, true]);
    const one = await raw("POST", `/universer-api/authz/view/1/object/${quote}/allowed`, ada, { unitID: quote, objectID: quote, actions: [0, 1] });
    assert.deepEqual((one.body.actions as { allowed: boolean }[]).map((entry) => entry.allowed), [true, false]);
    assert.deepEqual(actions(await raw("POST", "/universer-api/authz/view/-/object/-/batch_allowed", carol, asking)), [false, false, false, false], "and nothing for who may not read it");
    // Nobody makes, submits, merges or discards a worktree there: those are the workspace's capabilities.
    for (const [path, payload] of [["/universer-api/worktrees", { worktreeID: "elsewhere", units: [quote] }], [`${root}/ready`, {}], [`${root}/merge`, {}], [`${root}/discard`, {}]] as const) {
      const refused = await raw("POST", path, ada, payload);
      assert.notEqual(refused.status, 200, `${path}: ${JSON.stringify(refused.body)}`);
      assert.match(JSON.stringify(refused.body), /through the workspace's capabilities/, path);
    }
    assert.equal(((await ok("office.worktree.get", { id: quote, worktree: mine.id }, ada)) as DocumentWorktree).state, "written", "and nothing changed its state");

    const session = (who: Headers) => joins(who, root, quote);
    // The owner joins the agent's worktree and hears what the agent writes there as it is committed (AGP-051).
    const joined = await session(ada);
    assert.ok(joined.admitted, JSON.stringify(joined.joined));
    assert.equal((await tool("office.sheet.write", { id: quote, cell: "A3", rows: [["Lamp 40"]] }, assistant.headers)).refused, false);
    await joined.until("the agent's change in the worktree's session", () => joined.received.some((message) => message.cmd === 6 && message.collaMsg?.newCsEvent?.cs));
    assert.doesNotMatch(JSON.stringify((await ok("office.sheet.read", { id: quote }, ada)).values), /Lamp/, "which is still not in the main document");
    // A session opened with the app's token joins its own worktree: that is where a delegated session writes (AGP-053).
    const delegated = await session(assistant.headers);
    assert.ok(delegated.admitted, JSON.stringify(delegated.joined));
    // Someone the document was not shared with is not let into the room.
    const outside = await session(carol);
    assert.equal(outside.admitted, false, JSON.stringify(outside.received));

    // route, which answers the result's snapshot to those who may review or merge it, and to nobody else (AGP-052).
    // route, which answers the result's snapshot to who may read the document, and to nobody else (AGP-052).
    assert.equal((await tool("office.worktree.submit", { id: quote, worktree: mine.id }, assistant.headers)).refused, false);
    await ok("office.sheet.write", { id: quote, cell: "A5", rows: [["Chair 70"]] }, ada);
    const evaluated = await raw("GET", `${root}/units/${quote}/merge-preview`, ada);
    assert.equal(evaluated.status, 200, JSON.stringify(evaluated.body).slice(0, 500));
    assert.deepEqual([evaluated.body.evaluation.status, evaluated.body.evaluation.preview.snapshot.unitID], ["preview", quote]);
    assert.notEqual((await raw("GET", `${root}/units/${quote}/merge-preview`, carol)).status, 200);
    // Only those who may review or merge the worktree are answered there, not every reader (the owner, 2026-11-28): an
    // editor who is not a reviewer is refused, and answered once the document's setting names them.
    const bob = await person("bob", "member");
    await ok("drive.access.grant", { id: quote, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
    const hidden = await raw("GET", `${root}/units/${quote}/merge-preview`, bob);
    assert.deepEqual([hidden.status, hidden.body.code], [403, "forbidden"], JSON.stringify(hidden.body).slice(0, 300));
    assert.doesNotMatch(JSON.stringify(hidden.body), /Lamp|Chair/);
    await ok("office.review.update", { id: quote, expectedVersion: 1, reviewers: ["bob"] }, ada);
    const named = await raw("GET", `${root}/units/${quote}/merge-preview`, bob);
    assert.deepEqual([named.status, named.body.evaluation?.status], [200, "preview"], JSON.stringify(named.body).slice(0, 300));
    // The agent that wrote it is answered its own worktree's result there too.
    const own = await raw("GET", `${root}/units/${quote}/merge-preview`, assistant.headers);
    assert.deepEqual([own.status, own.body.evaluation?.status], [200, "preview"], JSON.stringify(own.body).slice(0, 300));
  });

  scenario(kind, "AGP-051: reading or joining an agent's worktree needs edit access to the document, or a reviewer's place (the owner, 2026-11-28)", async (context, variables) => {
    const server = await accountsServer(context, variables);
    const { person, app } = server;
    const { ok, tool } = callers(server);
    const ada = await person("ada", "admin");
    const bob = await person("bob", "member");
    const vera = await person("vera", "member");
    const dan = await person("dan", "member");
    const assistant = await app("Ada's assistant", ada);
    const other = await app("Everything", ada);
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
    const quote = (await ok("office.document.create", { kind: "sheet", name: "Quote", rows: [["Item", "Price"], ["Desk", 100]] }, ada)).id as string;
    // Bob may edit the quote; Vera and Dan may only read it, and Dan is a reviewer its setting names.
    await ok("drive.access.grant", { id: quote, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
    for (const id of ["vera", "dan"]) await ok("drive.access.grant", { id: quote, subject: { kind: "user", id }, role: "viewer" }, ada);
    await ok("office.review.update", { id: quote, expectedVersion: 0, enabled: true, reviewers: ["dan"] }, ada);
    assert.equal((await tool("office.sheet.write", { id: quote, cell: "A3", rows: [["Lamp 40"]] }, assistant.headers)).refused, false);
    const [mine] = await ok("office.worktree.list", { id: quote }, ada) as DocumentWorktree[];
    const people: [string, Headers, boolean][] = [
      ["the owner", ada, true], ["an editor", bob, true], ["a reader", vera, false], ["a reviewer who only reads", dan, true],
      ["the agent that wrote it", assistant.headers, true], ["another agent", other.headers, false],
    ];

    // Each is told whether they may read what it holds, over HTTP and MCP; every reader sees that it exists and its state.
    for (const [who, headers, reads] of people) {
      const read = await ok("office.worktree.get", { id: quote, worktree: mine.id }, headers) as DocumentWorktree;
      assert.deepEqual([read.state, read.canRead], ["written", reads], who);
      const listed = await tool("office.worktree.list", { id: quote }, headers);
      assert.deepEqual([listed.refused, listed.output[0]?.canRead], [false, reads], `${who} over MCP`);
    }

    // The worktree's own routes: its content and its room for those, its state for every reader of the document.
    const { raw, joins } = await sdkRoutes(server, context);
    const root = `/universer-api/worktrees/${mine.id}`;
    const snapshot = `${root}/snapshot/2/unit/${quote}/rev/0`;
    for (const [who, headers, reads] of people) {
      const content = await raw("GET", snapshot, headers);
      if (reads) assert.equal(content.status, 200, `${who}: ${JSON.stringify(content.body).slice(0, 300)}`);
      else {
        assert.notEqual(content.status, 200, `${who}: ${JSON.stringify(content.body).slice(0, 300)}`);
        assert.doesNotMatch(JSON.stringify(content.body), /Lamp|Desk/, who);
      }
      const joined = await joins(headers, root, quote);
      assert.equal(joined.admitted, reads, `${who}: ${JSON.stringify(joined.received).slice(0, 300)}`);
    }
    const refused = await raw("GET", snapshot, vera);
    assert.match(JSON.stringify(refused.body), /requires edit access to its document, or being one of its reviewers/);
    assert.equal((await raw("GET", root, vera)).status, 200, "a reader sees the worktree's state");
    assert.notEqual((await raw("GET", root, other.headers)).status, 200, "another agent does not");

    // Submitted, the reviewer who only reads sees what merging would make, as item 25 says; the reader does not.
    assert.equal((await tool("office.worktree.submit", { id: quote, worktree: mine.id }, assistant.headers)).refused, false);
    const reviewed = await ok("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, dan) as WorktreePreview;
    assert.match(JSON.stringify(reviewed.content), /Lamp 40/);
    const hidden = await tool("office.worktree.preview", { id: quote, worktree: mine.id, content: true }, vera);
    assert.equal(hidden.refused, true);
    assert.doesNotMatch(JSON.stringify(hidden.output), /Lamp/);
    assert.equal((await raw("GET", `${root}/units/${quote}/merge-preview`, dan)).status, 200);
    assert.notEqual((await raw("GET", `${root}/units/${quote}/merge-preview`, vera)).status, 200);

    // Given edit access, the reader reads the worktree and joins its room at once.
    await ok("drive.access.grant", { id: quote, subject: { kind: "user", id: "vera" }, role: "editor" }, ada);
    assert.equal((await raw("GET", snapshot, vera)).status, 200);
    assert.equal((await joins(vera, root, quote)).admitted, true);
  });

  scenario(kind, "AGP-070, AGP-071: an app's session on the collaboration routes is decided by its grant at each call, and reaches only its own worktree", async (context, variables) => {
    const server = await accountsServer(context, variables);
    const { person, app } = server;
    const { ok, tool } = callers(server);
    const ada = await person("ada", "admin");
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
    const quote = (await ok("office.document.create", { kind: "sheet", name: "Quote", rows: [["Item", "Price"], ["Desk", 100]] }, ada)).id as string;
    const plain = (await ok("office.document.create", { kind: "sheet", name: "Plan", rows: [["Step"]] }, ada)).id as string;
    await ok("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, ada);
    // Written once, so that the plan has a unit and versions on the collaboration service.
    await ok("office.sheet.write", { id: plain, cell: "A2", rows: [["Draft"]] }, ada);
    const item = (id: string, ...actions: string[]): AuthorizationDetail => ({ type: authorizationDetailType, actions, resource: { kind: "drive.file", id } });
    // One app is given reading and writing worktrees of the quote, and nothing of the plan; another is given everything.
    const writer = await app("Quote writer", ada, { items: [item(quote, "read"), item(quote, "write_worktree")] });
    const other = await app("Everything", ada);
    const mine = (await tool("office.worktree.open", { id: quote }, writer.headers)).output as DocumentWorktree;
    const theirs = (await tool("office.worktree.open", { id: quote }, other.headers)).output as DocumentWorktree;
    assert.notEqual(mine.id, theirs.id);

    await server.server.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (server.server.app.server.address() as AddressInfo).port;
    const status = (path: string, who: Headers) => new Promise<number>((resolve, reject) => {
      const sent = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers: { host: "127.0.0.1:4999", ...who } }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode ?? 0)); });
      sent.on("error", reject);
      sent.end();
    });
    const worktree = (id: string) => `/universer-api/worktrees/${id}`;
    const versions = (id: string) => `/universer-api/history/${encodeURIComponent(id)}/creators`;

    // The main collaboration routes with an app's token: the app reaches a file by its item, not by its person's access.
    assert.equal(await status(versions(plain), ada), 200, "the person reads the plan's versions");
    assert.notEqual(await status(versions(plain), writer.headers), 200, "an app given nothing of the plan does not");
    assert.equal(await status(versions(plain), other.headers), 200);
    assert.equal(await status(versions(quote), writer.headers), 200, "nor the quote's beyond its item");

    // The Worktree routes: each agent its own worktree, and a person who may edit the document any.
    assert.equal(await status(worktree(mine.id), writer.headers), 200);
    assert.notEqual(await status(worktree(theirs.id), writer.headers), 200, "not another agent's worktree");
    assert.notEqual(await status(worktree(mine.id), other.headers), 200);
    assert.equal(await status(worktree(theirs.id), ada), 200);

    // The person takes back the app's reading of the quote: its next call is refused, though its worktree is open.
    const items = await ok("identity.app.grant.list", { app: writer.client }, ada) as GrantItem[];
    const reading = items.find((entry) => entry.acts.includes("read") && entry.resource.id === quote)!;
    assert.deepEqual(await ok("identity.app.grant.revoke", { id: reading.id }, ada), { revoked: true });
    assert.notEqual(await status(worktree(mine.id), writer.headers), 200);
    assert.notEqual(await status(versions(quote), writer.headers), 200);
    assert.equal(await status(worktree(mine.id), ada), 200, "the worktree is still the person's to review");
  });

  for (const fileKind of Object.keys(kinds)) {
    scenario(kind, `AGP-AT-04 for a ${fileKind}: an agent's change is in its worktree, not in the document, until a person merges it`, async (context, variables) => {
      const server = await accountsServer(context, variables);
      const { call, person, app } = server;
      const { ok, tool } = callers(server);
      const ada = await person("ada", "admin");
      const assistant = await app("Ada's assistant", ada);
      await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);
      const pricing = await serviceAccount(server, ok, ada, "Pricing");
      const { write, read } = kinds[fileKind];
      const file = (await call("POST", "/workspace-api/files", { kind: fileKind, name: "Quote", parentId: null }, json(ada))).body.id as string;
      await ok("drive.access.grant", { id: file, subject: { kind: "user", id: pricing.id }, role: "editor" }, ada);
      const content = async () => JSON.stringify(await ok(read, { id: file }, ada));
      // What a person wrote before, so that the document is not empty when it is branched.
      await ok(...write(file, "Desk 100"), ada);
      await ok("office.review.update", { id: file, expectedVersion: 0, enabled: true }, ada);

      // An outside agent over MCP, merged by its person over HTTP, after the person went on editing the document.
      const written = await tool(...write(file, "Lamp 40"), assistant.headers);
      assert.equal(written.refused, false, JSON.stringify(written.output));
      assert.match(JSON.stringify((await tool(read, { id: file }, assistant.headers)).output), /Lamp 40/, "the agent reads its change in its worktree");
      assert.doesNotMatch(await content(), /Lamp/);
      await ok(...write(file, "Chair 70"), ada);
      const [mine] = await ok("office.worktree.list", { id: file }, ada) as DocumentWorktree[];
      if (fileKind === "base" || fileKind === "board") {
        const branch = await tool("office.worktree.search", { id: file, worktree: mine.id, query: "Lamp" }, assistant.headers);
        assert.equal(branch.refused, false, JSON.stringify(branch.output));
        assert.deepEqual(branch.output.passages.map((p: KnowledgePassage) => p.anchor.kind), [fileKind === "base" ? "baseRecord" : "boardElement"]);
        const main = await ok("knowledge.search", { query: "Lamp" }, ada) as KnowledgeSearchPage;
        assert.ok(!main.passages.some(p => p.resource.id === file));
      }
      assert.deepEqual([mine.state, mine.written.by.app?.name], ["written", "Ada's assistant"]);
      assert.equal((await tool("office.worktree.submit", { id: file, worktree: mine.id }, assistant.headers)).output.state, "submitted");
      assert.equal((await tool("office.worktree.merge", { id: file, worktree: mine.id }, assistant.headers)).refused, true, "an agent does not merge its own");
      assert.doesNotMatch(await content(), /Lamp/);
      // The reviewer reads the document as merging would leave it before merging: the SDK's preview, over the main
      // document that moved since, with the agent's lamp beside the person's chair (AGP-052).
      // An agent reads the result of its own worktree, never another agent's (AGP-051), over HTTP and MCP.
      const own = await tool("office.worktree.preview", { id: file, worktree: mine.id, content: true }, assistant.headers);
      assert.equal(own.refused, false, JSON.stringify(own.output).slice(0, 300));
      assert.match(JSON.stringify(own.output.content), /Lamp 40/);
      const other = await server.capability("office.worktree.preview", { id: file, worktree: mine.id, content: true }, pricing.headers);
      assert.deepEqual([other.status, other.body.code], [403, "forbidden"], JSON.stringify(other.body).slice(0, 300));
      assert.doesNotMatch(JSON.stringify(other.body), /Lamp/);
      assert.equal((await server.capability("office.worktree.preview", { id: file, worktree: mine.id }, pricing.headers)).status, 200, "whether it fits is not its content");
      const looked = await ok("office.worktree.preview", { id: file, worktree: mine.id, content: true }, ada) as WorktreePreview;
      assert.deepEqual([looked.status, looked.behind], ["fits", true]);
      for (const text of ["Desk 100", "Lamp 40", "Chair 70"]) assert.match(JSON.stringify(looked.content), new RegExp(text), `${text} in the preview`);
      assert.equal((await ok("office.worktree.preview", { id: file, worktree: mine.id }, ada) as WorktreePreview).content, undefined, "only when asked");
      assert.doesNotMatch(await content(), /Lamp/, "looking changes nothing");
      assert.equal((await ok("office.worktree.merge", { id: file, worktree: mine.id, expectedRevision: looked.revision }, ada) as DocumentWorktree).state, "merged");
      const after = await content();
      for (const text of ["Desk 100", "Lamp 40", "Chair 70"]) assert.match(after, new RegExp(text), `${text} after the merge`);
      if (fileKind === "base" || fileKind === "board") {
        const end = Date.now() + 15_000;
        for (;;) {
          const { passages } = (await ok("knowledge.search", { query: "Lamp" }, ada)) as KnowledgeSearchPage;
          const hits = passages.filter(p => p.resource.id === file);
          if (hits.length) { assert.deepEqual(hits.map(p => p.anchor.kind), [fileKind === "base" ? "baseRecord" : "boardElement"]); break; }
          assert.ok(Date.now() < end, "Merged text should be searchable in the main " + fileKind);
          await new Promise(resolve => setTimeout(resolve, 80));
        }
      }

      // A service account over HTTP, merged by a person over MCP.
      await ok(...write(file, "Rug 80"), pricing.headers);
      assert.doesNotMatch(await content(), /Rug/);
      const theirs = (await ok("office.worktree.list", { id: file }, ada) as DocumentWorktree[]).find((entry) => entry.written.by.kind === "service")!;
      await ok("office.worktree.submit", { id: file, worktree: theirs.id }, pricing.headers);
      // Nothing moved since it was made: the result is the frozen draft, over MCP too.
      const elsewhere = await tool("office.worktree.preview", { id: file, worktree: theirs.id, content: true }, assistant.headers);
      assert.equal(elsewhere.refused, true, "one agent does not read another's draft over MCP either");
      assert.doesNotMatch(JSON.stringify(elsewhere.output), /Rug/);
      const unmoved = await tool("office.worktree.preview", { id: file, worktree: theirs.id, content: true }, ada);
      assert.deepEqual([unmoved.refused, unmoved.output.status, unmoved.output.behind], [false, "fits", false]);
      assert.match(JSON.stringify(unmoved.output.content), /Rug 80/);
      assert.equal((await ok("office.worktree.merge", { id: file, worktree: theirs.id }, pricing.headers).catch(() => "refused")), "refused");
      const merged = await tool("office.worktree.merge", { id: file, worktree: theirs.id }, ada);
      assert.deepEqual([merged.refused, merged.output.state, merged.output.merged?.by.id], [false, "merged", "ada"]);
      assert.match(await content(), /Rug 80/);
    });
  }
}
