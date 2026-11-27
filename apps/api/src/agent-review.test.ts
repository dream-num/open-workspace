import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IMutationInfo } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DocumentReviewSetting, DocumentWorktree } from "@open-workspace/core/office-review";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { COLLABORATION, type Collaboration } from "@open-workspace/office-server/collaboration";
import { WORKTREE_ENGINE, type WorktreeEngine } from "@open-workspace/office-server/review";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * "Agent changes need review" (AP5; AGP-050 to AGP-053, AGP-AT-04), through HTTP and MCP on both databases.
 *
 * The first scenario is the product as it is installed: the Univer SDK's Worktree packages are not among its
 * dependencies, so the setting is shown off with the reason for every kind of document, and nothing branches.
 *
 * The second runs AGP-AT-04's rules with a STAND-IN for the SDK's Worktree service, made for this test and shipped
 * nowhere: it records the changes a worktree was sent and, when a person merges, submits them to the main document
 * from the revision the worktree was made at, so the merge is the main collaboration service's own transformation and
 * permission check. It keeps no draft content: a worktree's reader sees the main document. It proves the workspace's
 * rules, who may turn the setting on, where an agent's change goes, who merges, what is recorded; it does not prove
 * the SDK's Worktree, which is tested when its packages are installed.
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

/** The stand-in described above, and the main documents' own port, for the check a collaboration session passes. */
function standIn() {
  const held: { main?: Collaboration } = {};
  const drafts = new Map<string, { unit: string; base: number; revision: number; mutations: IMutationInfo[]; state: "draft" | "ready" | "merged" | "discarded" }>();
  const draft = (worktree: string) => {
    const found = drafts.get(worktree);
    if (!found) throw new Error("The stand-in has no such worktree.");
    return found;
  };
  const module: ServerModule = {
    manifest: { id: "standin", version: "0.0.1", platform: 1, requires: [COLLABORATION], provides: [WORKTREE_ENGINE] },
    start(_context, services) {
      const main = held.main = services.get(COLLABORATION);
      const engine: WorktreeEngine = {
        async create(caller, at) {
          const { revision } = await main.open(caller, at.unit);
          drafts.set(at.worktree, { unit: at.unit, base: revision, revision, mutations: [], state: "draft" });
          return { baseRevision: revision, revision };
        },
        async read(caller, at) { return { snapshot: (await main.read(caller, at.unit)).snapshot, revision: draft(at.worktree).revision }; },
        async submit(_caller, at, mutations) {
          const kept = draft(at.worktree);
          assert.equal(kept.state, "draft", "only a draft takes changes");
          kept.mutations.push(...mutations);
          return ++kept.revision;
        },
        async ready(_caller, worktree) { draft(worktree).state = "ready"; },
        async reopen(_caller, worktree) { draft(worktree).state = "draft"; },
        async discard(_caller, worktree) { draft(worktree).state = "discarded"; },
        async merge(caller, at) {
          const kept = draft(at.worktree);
          assert.equal(kept.state, "ready", "only a submitted worktree is merged");
          if (!kept.mutations.length) return { status: "unchanged" };
          // As the merger, through the main service: its transformation, and its check of the merger's edit access.
          const revision = await main.submit(caller, kept.unit, kept.mutations, kept.base);
          kept.state = "merged";
          return { status: "merged", revision };
        },
      };
      services.provide(WORKTREE_ENGINE, engine);
      return {};
    },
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
const json = (who: Headers) => ({ ...who, "content-type": "application/json" });
const OFFERED = "features.worktree.enabled";

for (const kind of ["sqlite", "postgres"] as const) {
  scenario(kind, "AGP-050: as installed, the setting is off for every kind of document and says why", async (context, variables) => {
    const server = await accountsServer(context, variables);
    const { call, capability, person, app } = server;
    const { ok, tool, tools } = callers(server);
    const ada = await person("ada", "admin");
    const assistant = await app("Ada's assistant", ada);
    const made = async (fileKind: string) => (await call("POST", "/workspace-api/files", { kind: fileKind, name: `A ${fileKind}`, parentId: null }, json(ada))).body.id as string;
    const sheet = await made("sheet");

    // Until the organization offers worktrees, the setting says so, and no worktree tool is found or runs (WT-02).
    const before = await ok("office.review.get", { id: sheet }, ada) as DocumentReviewSetting;
    assert.deepEqual([before.enabled, before.version, before.canChange, before.limit?.code], [false, 0, true, "not_offered"]);
    assert.deepEqual((await tools(assistant.headers)).filter((name) => name.startsWith("office_worktree")), []);
    const closed = await capability("office.worktree.list", { id: sheet }, ada);
    assert.deepEqual([closed.status, closed.body.code], [403, "not_enabled"]);
    const refused = await capability("office.review.update", { id: sheet, expectedVersion: 0, enabled: true }, ada);
    assert.deepEqual([refused.status, refused.body.code, refused.body.detail?.limit], [403, "not_enabled", "not_offered"]);

    // An administrator offers them. The installed SDK still has no Worktree service, and does not branch a PDF.
    assert.equal((await capability("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada)).status, 200);
    for (const fileKind of ["sheet", "doc", "smartdoc", "slide", "base", "board"]) {
      const id = fileKind === "sheet" ? sheet : await made(fileKind);
      const setting = await ok("office.review.get", { id }, ada) as DocumentReviewSetting;
      assert.deepEqual([setting.kind, setting.enabled, setting.limit?.code], [fileKind, false, "service"]);
      assert.match(setting.limit!.reason, /worktree packages are not installed/);
    }
    const pdf = await ok("office.review.get", { id: await made("pdf") }, ada) as DocumentReviewSetting;
    assert.deepEqual([pdf.limit?.code, /does not branch PDF/.test(pdf.limit!.reason)], ["kind", true]);
    // Through MCP the same answer, and turning it on is refused with the reason rather than done in name only.
    const read = await tool("office.review.get", { id: sheet }, assistant.headers);
    assert.deepEqual([read.refused, read.output.limit?.code], [false, "service"]);
    const on = await capability("office.review.update", { id: sheet, expectedVersion: 0, enabled: true }, ada);
    assert.deepEqual([on.body.code, on.body.detail?.limit], ["unsupported", "service"]);
    assert.equal((await ok("office.review.get", { id: sheet }, ada) as DocumentReviewSetting).enabled, false);
    // What needs the service is not offered as a tool; the list of worktrees is, and is empty.
    const found = (await tools(assistant.headers)).filter((name) => name.startsWith("office_worktree"));
    assert.deepEqual(found.sort(), ["office_worktree_get", "office_worktree_list"]);
    assert.deepEqual(await ok("office.worktree.list", { id: sheet }, ada), []);
    // With the setting off, an agent that may edit edits the main document, as before (AGP-051).
    const written = await tool("office.sheet.write", { id: sheet, rows: [["Desk", 100]] }, assistant.headers);
    assert.equal(written.refused, false, JSON.stringify(written.output));
    assert.deepEqual((await ok("office.sheet.read", { id: sheet }, ada)).values, [["Desk", 100]]);
  });

  scenario(kind, "AGP-AT-04: with a stand-in for the Worktree service, agents write worktrees and a person merges", async (context, variables) => {
    const { module, held } = standIn();
    const server = await accountsServer(context, variables, [...installed, module]);
    const { call, capability, person, app } = server;
    const { ok, tool } = callers(server);
    const ada = await person("ada", "admin");
    const grace = await person("grace", "member");
    const bob = await person("bob", "member");
    const assistant = await app("Ada's assistant", ada);
    await ok("admin.setting.change", { key: OFFERED, value: true, expectedVersion: 0 }, ada);

    // A service account of the organization, which Ada lets edit the quote.
    const issued = await ok("identity.serviceaccount.create", { name: "Pricing", purpose: "Keeps the prices of the quotes up to date", responsible: "ada" }, ada);
    const signedIn = await call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "client_credentials", client_id: issued.account.id, client_secret: issued.credential.secret }).toString(),
      { "content-type": "application/x-www-form-urlencoded" });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const pricing: Headers = { authorization: `Bearer ${signedIn.body.access_token}` };

    for (const fileKind of ["sheet", "doc"] as const) {
      const quote = (await ok("office.document.create", fileKind === "sheet" ? { kind: "sheet", name: "Quote", rows: [["Item", "Price"], ["Desk", 100]] } : { kind: "doc", name: "Quote", text: "Desk: 100" }, ada)).id as string;
      for (const id of ["grace", "bob", issued.account.id]) await ok("drive.access.grant", { id: quote, subject: { kind: "user", id }, role: "editor" }, ada);
      /** One change to the quote, in the tool of its kind. */
      const write = (text: string, cell: string): [string, object] => fileKind === "sheet"
        ? ["office.sheet.write", { id: quote, cell, rows: [[text]] }]
        : ["office.doc.write", { id: quote, text }];
      const content = async (who: Headers) => fileKind === "sheet"
        ? JSON.stringify((await ok("office.sheet.read", { id: quote }, who)).values)
        : await ok("office.doc.read", { id: quote }, who) as string;
      const listed = async (who: Headers) => await ok("office.worktree.list", { id: quote }, who) as DocumentWorktree[];

      // The setting: off by default; edit access and an agent never change it; the owner does (AGP-050).
      const off = await ok("office.review.get", { id: quote }, grace) as DocumentReviewSetting;
      assert.deepEqual([off.enabled, off.limit, off.canChange], [false, undefined, false]);
      assert.equal((await capability("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, bob)).status, 403, "edit access does not include it");
      assert.equal((await capability("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, assistant.headers)).status, 403, "nor does an agent acting for the owner");
      assert.equal((await tool("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, assistant.headers)).refused, true);
      assert.equal((await capability("office.review.update", { id: quote, expectedVersion: 0, enabled: true }, pricing)).status, 403);
      const on = await ok("office.review.update", { id: quote, expectedVersion: 0, enabled: true, reviewers: ["grace"] }, ada) as DocumentReviewSetting;
      assert.deepEqual([on.enabled, on.reviewers, on.version, on.updatedBy], [true, ["grace"], 1, "ada"]);

      // An outside agent acting for the owner, over MCP: its change is kept, and is not in the main document (AGP-051).
      const first = await tool(...write("Lamp 40", "A3"), assistant.headers);
      assert.equal(first.refused, false, JSON.stringify(first.output));
      assert.doesNotMatch(await content(ada), /Lamp/);
      const [mine] = await listed(assistant.headers);
      assert.deepEqual([mine.state, mine.written.by.id, mine.written.by.app?.name, mine.canSubmit, mine.canMerge], ["written", "ada", "Ada's assistant", true, false]);
      // It keeps writing to the same worktree (AGP-052).
      assert.equal((await tool(...write("Shelf 60", "A4"), assistant.headers)).refused, false);
      assert.deepEqual((await listed(ada)).map((entry) => entry.id), [mine.id]);
      // A service account over HTTP: a worktree of its own.
      await ok(...write("Rug 80", "A6"), pricing);
      const all = await listed(ada);
      assert.deepEqual(all.map((entry) => [entry.written.by.kind, entry.state]).sort(), [["person", "written"], ["service", "written"]]);
      const theirs = all.find((entry) => entry.written.by.kind === "service")!;
      assert.doesNotMatch(await content(ada), /Lamp|Shelf|Rug/);

      // The same holds below the tools: a changeset to the main document under a delegation, which is what a
      // collaboration session opened by an app sends, is refused; and Drive keeps no snapshot an agent saves (AGP-053).
      const asApp: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "session",
        delegation: { client: assistant.client, name: "Ada's assistant", grant: "session" } };
      const { revision } = await held.main!.open({ workspace: "default", user: "ada" }, quote);
      await assert.rejects(held.main!.submit({ workspace: "default", user: "ada", context: asApp }, quote, [{ id: "sheet.mutation.set-range-values", params: { unitId: quote } }], revision),
        /agent changes be reviewed/);
      const saved = await call("PUT", `/workspace-api/files/${quote}/content`, { content: { id: quote }, preview: "Lamp" }, json(assistant.headers));
      assert.deepEqual([saved.status, saved.body.detail?.review], [403, "required"]);

      // People with edit access keep editing the main document.
      await ok(...write("Chair 70", "A5"), bob);
      assert.match(await content(ada), /Chair 70/);

      // The agent submits, and never reviews or merges, its own or another's; nor does a service account (AGP-052).
      const submitted = await tool("office.worktree.submit", { id: quote, worktree: mine.id }, assistant.headers);
      assert.deepEqual([submitted.refused, submitted.output.state, submitted.output.submitted?.by.app?.name], [false, "submitted", "Ada's assistant"]);
      assert.equal((await tool(...write("Late 1", "A7"), assistant.headers)).refused, false, "a later change opens a new worktree");
      assert.equal((await listed(ada)).length, 3);
      for (const agent of [assistant.headers, pricing]) {
        assert.equal((await capability("office.worktree.merge", { id: quote, worktree: mine.id }, agent)).status, 403);
        assert.equal((await capability("office.worktree.review", { id: quote, worktree: mine.id, decision: "approved" }, agent)).status, 403);
      }
      assert.equal((await tool("office.worktree.merge", { id: quote, worktree: mine.id }, assistant.headers)).refused, true);
      // Edit access alone does not merge; a worktree that was not submitted is not merged by anyone.
      assert.equal((await capability("office.worktree.merge", { id: quote, worktree: mine.id }, bob)).status, 403);
      assert.equal((await capability("office.worktree.merge", { id: quote, worktree: theirs.id }, ada)).status, 409);
      assert.doesNotMatch(await content(ada), /Lamp/);

      // A reviewer the owner named merges: now the main document shows the agent's change, beside what people wrote.
      const stale = await capability("office.worktree.merge", { id: quote, worktree: mine.id, expectedRevision: revision }, grace);
      assert.equal(stale.status, 409, "the document moved since that revision");
      const merged = await ok("office.worktree.merge", { id: quote, worktree: mine.id }, grace) as DocumentWorktree;
      assert.deepEqual([merged.state, merged.written.by.app?.name, merged.submitted?.by.id, merged.reviewed?.by.id, merged.reviewed?.decision, merged.merged?.by.id],
        ["merged", "Ada's assistant", "ada", "grace", "approved", "grace"]);
      const after = await content(ada);
      assert.match(after, /Lamp 40/);
      assert.match(after, /Shelf 60/);
      assert.match(after, /Chair 70/);
      assert.doesNotMatch(after, /Rug|Late/);
      assert.equal((await capability("office.worktree.merge", { id: quote, worktree: mine.id }, grace)).status, 409, "merged once");

      // The record ties the worktree's steps together by its id (AGP-053).
      const audit = (await ok("admin.audit.list", { resource: mine.id }, ada) as AuditRecord[]).map((entry) => [entry.capability, entry.actor.id, entry.delegation?.name, entry.operation?.parent?.id]).reverse();
      assert.deepEqual(audit, [
        ["office.worktree.created", "ada", "Ada's assistant", quote], ["office.worktree.submitted", "ada", "Ada's assistant", quote], ["office.worktree.merged", "grace", undefined, quote],
      ]);
      const events = (await ok("admin.event.list", { type: "office.worktree.merged" }, ada) as { data: { id: string; file: string } }[]).filter((event) => event.data.file === quote);
      assert.deepEqual(events.map((event) => event.data.id), [mine.id]);

      // A reviewer asks the service account for changes, which gives its worktree back; then it is discarded.
      await ok("office.worktree.submit", { id: quote, worktree: theirs.id }, pricing);
      const back = await ok("office.worktree.review", { id: quote, worktree: theirs.id, decision: "changes_requested", note: "Rugs are not sold." }, grace) as DocumentWorktree;
      assert.deepEqual([back.state, back.reviewed?.decision, back.reviewed?.note], ["written", "changes_requested", "Rugs are not sold."]);

      // Turning the setting off keeps the worktrees and merges none (AGP-052); an agent's next change is the main document's.
      const turnedOff = await ok("office.review.update", { id: quote, expectedVersion: 1, enabled: false }, ada) as DocumentReviewSetting;
      assert.deepEqual([turnedOff.enabled, turnedOff.version], [false, 2]);
      assert.deepEqual((await listed(ada)).map((entry) => entry.state).sort(), ["merged", "written", "written"]);
      assert.doesNotMatch(await content(ada), /Rug|Late/);
      await ok(...write("Direct 5", "A8"), pricing);
      assert.match(await content(ada), /Direct 5/);
      const gone = await ok("office.worktree.discard", { id: quote, worktree: theirs.id }, grace) as DocumentWorktree;
      assert.deepEqual([gone.state, gone.discarded?.by.id], ["discarded", "grace"]);
    }
  });
}
