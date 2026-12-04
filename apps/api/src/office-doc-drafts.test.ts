import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { DocumentWorktree } from "@open-workspace/core/office-review";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A document drafted from instructions, sources and an optional sample document's style, then placed into a doc or
 * smartdoc as one revision-checked change (BP19; GEN-005, GEN-006, GEN-011, GEN-012, GEN-014), over HTTP and MCP on
 * SQLite and PostgreSQL. The model is the stand-in of tests/support; no real provider is called.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const answers = (...values: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: values.map((value) => ({ text: JSON.stringify(value) })) }),
});
interface Asked { path: string; messages: { role: string; content: unknown }[] }
const asked = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/chat/completions");
const said = (request: Asked, role: string) => request.messages.filter((message) => message.role === role).map((message) => String(message.content)).join("\n");

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "office-doc-drafts-"));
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
}

async function workspace(context: TestContext, variables: Record<string, string>) {
  const server = await accountsServer(context, variables);
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "admin", "default", 600_000), bob = await server.person("bob", "member", "default", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, who: Headers = ada) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const readDoc = async (id: string, who: Headers = ada) => {
    const body = await ok("office.doc.read", { id }, who);
    return typeof body === "string" && body.startsWith("\"") ? JSON.parse(body) as string : String(body);
  };
  const tool = async (id: string, input: object, who: Headers = ada) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  const revision = async (id: string) => (await server.call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).body.revision as number;
  const call = (method: "GET" | "POST", url: string, payload?: object) => server.call(method, url, payload, ada);
  const enable = async () => {
    const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).id as string;
    await ok("models.connection.test", { id: connection });
    const feature = ((await ok("models.feature.list", {})).features as { id: string; version: number }[]).find((entry) => entry.id === "office.generation")!;
    await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: "office.draft", model: { connection, model: "gpt-4.1" } }] });
  };
  return { server, ada, bob, ok, readDoc, tool, revision, call, enable };
}

scenario("GEN-AT-06: Ada drafts a document from instructions and a source, and inserts headings and paragraphs on her click as one change", async (context, variables) => {
  const { server, ada, bob, ok, readDoc, tool, revision, call, enable } = await workspace(context, variables);
  // Off until an administrator turns the feature on.
  const off = await server.capability("office.doc.draft", { instructions: "Write a brief." }, ada);
  assert.equal(off.status, 403);
  assert.match(off.body.message, /Generated presentations is turned off for your organization/);
  await enable();

  const source = (await ok("office.document.create", { kind: "doc", name: "Inspection notes", text: "# Inspection\nLoad test passed on 12 June.\nTwo piers rebuilt." })).id as string;
  const secret = (await ok("office.document.create", { kind: "doc", name: "Private HR", text: "Confidential pay scale." }, bob)).id as string;
  const docId = (await ok("office.document.create", { kind: "doc", name: "East Bridge brief" })).id as string;
  const smartId = (await ok("office.document.create", { kind: "smartdoc", name: "East Bridge smart brief", text: "Existing opening note." })).id as string;
  const at = await revision(docId);

  // Unreadable source is refused by id without leaking its name, and no model is called.
  const deniedSource = await tool("office.doc.draft", { id: docId, instructions: "Brief", sources: [secret], expectedRevision: at });
  assert.equal(deniedSource.refused, true);
  assert.match(JSON.stringify(deniedSource.output), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(deniedSource.output), /Private HR/);
  assert.equal((await asked()).length, 0);

  // Draft from instructions + readable source + style: proposal returned, target document unchanged.
  const proposal = {
    blocks: [
      { kind: "heading", level: 1, text: "East Bridge Reopening" },
      { kind: "paragraph", text: "The bridge passed its load test on 12 June." },
      { kind: "heading", level: 2, text: "Completed Work" },
      { kind: "paragraph", text: "Two piers were rebuilt within budget." },
    ],
  };
  await answers(proposal);
  const drafted = await ok("office.doc.draft", {
    id: docId, instructions: "Write a town council brief on reopening the East Bridge.", style: "Concise and formal",
    sources: [source], expectedRevision: at,
  });
  assert.deepEqual(drafted.draft.blocks, proposal.blocks);
  assert.equal(drafted.draft.text, "# East Bridge Reopening\nThe bridge passed its load test on 12 June.\n## Completed Work\nTwo piers were rebuilt within budget.");
  assert.deepEqual(drafted.sources, [{ id: source, name: "Inspection notes", kind: "doc" }]);
  const [asking] = await asked();
  assert.match(said(asking, "user"), /<style>\nConcise and formal\n<\/style>/);
  assert.match(said(asking, "user"), /Load test passed on 12 June\./);
  // Target doc is still empty before placement.
  assert.match(await readDoc(docId), /is empty/);

  // Place into the doc over MCP at expectedRevision: one revision, exact headings and paragraphs.
  const placed = await tool("office.doc.place", { id: docId, blocks: drafted.draft.blocks, mode: "insert", expectedRevision: at });
  assert.equal(placed.refused, false, JSON.stringify(placed.output));
  assert.equal(placed.output.blocks, 4);
  assert.equal(await readDoc(docId), drafted.draft.text);
  const next = await revision(docId);
  assert.equal(next, at + 1, "placed as one change");

  // Insert into a non-empty doc (append when beforeParagraph is omitted) as one change.
  const appended = await ok("office.doc.place", {
    id: docId,
    blocks: [{ kind: "heading", level: 2, text: "Next Steps" }, { kind: "paragraph", text: "Open traffic Friday at 08:00." }],
    mode: "insert", expectedRevision: next,
  });
  const expectedAfterAppend = `${drafted.draft.text}\n## Next Steps\nOpen traffic Friday at 08:00.`;
  assert.equal(appended.text, expectedAfterAppend);
  assert.equal(await readDoc(docId), expectedAfterAppend);
  const afterAppendRev = await revision(docId);
  assert.equal(afterAppendRev, next + 1);

  // Stale expectedRevision is refused on both place and draft without changing the doc or calling a model.
  const callsBefore = (await asked()).length;
  const stalePlace = await tool("office.doc.place", { id: docId, blocks: drafted.draft.blocks, mode: "insert", expectedRevision: at });
  assert.equal(stalePlace.refused, true);
  assert.match(JSON.stringify(stalePlace.output), /revision changed/);
  const staleDraft = await tool("office.doc.draft", { id: docId, instructions: "Update it.", expectedRevision: at });
  assert.equal(staleDraft.refused, true);
  assert.match(JSON.stringify(staleDraft.output), /revision changed/);
  assert.equal((await asked()).length, callsBefore);

  // Replace mode on a smartdoc at its saved revision works as one change too.
  const smartRev = await revision(smartId);
  const replaced = await ok("office.doc.place", { id: smartId, blocks: proposal.blocks, mode: "replace", expectedRevision: smartRev });
  assert.equal(replaced.text, drafted.draft.text);
  assert.equal(await revision(smartId), smartRev + 1);

  // Viewer cannot place; protected doc is refused on both draft and place naming the protection, with no model call.
  await ok("drive.access.grant", { id: docId, subject: { kind: "user", id: "bob" }, role: "viewer" });
  const viewerPlace = await tool("office.doc.place", { id: docId, blocks: proposal.blocks, mode: "replace", expectedRevision: afterAppendRev }, bob);
  assert.equal(viewerPlace.refused, true);
  assert.equal(await readDoc(docId), expectedAfterAppend);

  const vault = (await call("POST", "/workspace-api/files", { kind: "folder", name: "Vault", parentId: null })).body.id as string;
  const locked = (await ok("office.document.create", { kind: "doc", name: "Board memo", folder: vault, text: "Confidential salaries." })).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: vault }, reverifyHours: 1, approvers: "administrators" });
  const beforeProtected = (await asked()).length;
  const guardedDraft = await tool("office.doc.draft", { id: locked, instructions: "Draft a memo." });
  assert.equal(guardedDraft.refused, true);
  assert.match(JSON.stringify(guardedDraft.output), /Board memo is protected/);
  const guardedSource = await tool("office.doc.draft", { id: docId, instructions: "Use memo.", sources: [locked] });
  assert.equal(guardedSource.refused, true);
  assert.match(JSON.stringify(guardedSource.output), /Board memo is protected/);
  const guardedPlace = await tool("office.doc.place", { id: locked, blocks: proposal.blocks, mode: "replace", expectedRevision: 0 });
  assert.equal(guardedPlace.refused, true);
  assert.match(JSON.stringify(guardedPlace.output), /Board memo is protected: it changes only from an approved browser/);
  assert.equal((await asked()).length, beforeProtected);

  // Declared event and model usage are recorded.
  const events = await ok("admin.event.list", { type: "office.document.changed", limit: 50 }) as { subject: string; data: { capability: string; revision: number } }[];
  assert.ok(events.some((event) => event.subject === docId && event.data.capability === "office.doc.place" && event.data.revision === next));
  const usage = await ok("models.usage.list", { use: "office.draft" }) as { operation: string; outcome: string }[];
  assert.equal(usage.filter((entry) => entry.outcome === "done").length, 1);
});

scenario("GEN-AT-07: with a sample document the proposal keeps the sample's headings in order, leaves the sample unchanged, and refuses unreadable or protected samples", async (context, variables) => {
  const { bob, ok, readDoc, tool, revision, call, enable } = await workspace(context, variables);
  await enable();

  const sampleText = "# Quarterly Brief\nExecutive summary in crisp prose.\n## Key Wins\nDelivered on time.\n## Open Risks\nWeather delays.";
  const sampleId = (await ok("office.document.create", { kind: "doc", name: "Standard quarterly brief", text: sampleText })).id as string;
  const sampleRevBefore = await revision(sampleId);
  const sheetId = (await ok("office.document.create", { kind: "sheet", name: "Budget sheet", rows: [["Item", "Cost"]] })).id as string;

  // Without read access to the sample, Bob's request is refused by id without leaking the sample's name and no model is called.
  const deniedSample = await tool("office.doc.draft", { instructions: "Draft Q3 brief.", sample: sampleId }, bob);
  assert.equal(deniedSample.refused, true);
  assert.match(JSON.stringify(deniedSample.output), new RegExp(sampleId));
  assert.doesNotMatch(JSON.stringify(deniedSample.output), /Standard quarterly brief/);
  assert.equal((await asked()).length, 0);

  // A non-document sample (spreadsheet) is refused before calling any model.
  const wrongKind = await tool("office.doc.draft", { instructions: "Draft Q3 brief.", sample: sheetId });
  assert.equal(wrongKind.refused, true);
  assert.match(JSON.stringify(wrongKind.output), /sample document is a document or a smart document/);
  assert.equal((await asked()).length, 0);

  // A protected sample is refused naming protection, with no model call.
  const vault = (await call("POST", "/workspace-api/files", { kind: "folder", name: "Legal", parentId: null })).body.id as string;
  const protectedSample = (await ok("office.document.create", { kind: "doc", name: "Protected template", folder: vault, text: "# Clause\nSecret." })).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: vault }, reverifyHours: 1, approvers: "administrators" });
  const deniedProtected = await tool("office.doc.draft", { instructions: "Draft agreement.", sample: protectedSample });
  assert.equal(deniedProtected.refused, true);
  assert.match(JSON.stringify(deniedProtected.output), /Protected template is protected/);
  assert.equal((await asked()).length, 0);

  // With a readable sample, the model sees the sample's headings and bounded text, and the proposal keeps the sample's headings in exact order.
  await answers({
    blocks: [
      { kind: "heading", level: 1, text: "Quarterly Brief" },
      { kind: "paragraph", text: "East Bridge operations resumed smoothly in Q3." },
      { kind: "heading", level: 2, text: "Key Wins" },
      { kind: "paragraph", text: "All load tests completed two days ahead of schedule." },
      { kind: "heading", level: 2, text: "Open Risks" },
      { kind: "paragraph", text: "Autumn storms may delay exterior painting." },
    ],
  });
  const drafted = await tool("office.doc.draft", { instructions: "Write the Q3 East Bridge brief.", sample: sampleId });
  assert.equal(drafted.refused, false, JSON.stringify(drafted.output));
  const [asking] = await asked();
  assert.match(said(asking, "user"), /<sample-headings-[0-9a-f]+>\n\["# Quarterly Brief","## Key Wins","## Open Risks"\]\n<\/sample-headings-[0-9a-f]+>/);
  assert.match(said(asking, "user"), /Executive summary in crisp prose\./);
  assert.deepEqual(
    drafted.output.draft.blocks.filter((b: { kind: string }) => b.kind === "heading"),
    [
      { kind: "heading", level: 1, text: "Quarterly Brief" },
      { kind: "heading", level: 2, text: "Key Wins" },
      { kind: "heading", level: 2, text: "Open Risks" },
    ],
  );
  assert.deepEqual(drafted.output.sample.headings, [
    { level: 1, text: "Quarterly Brief" },
    { level: 2, text: "Key Wins" },
    { level: 2, text: "Open Risks" },
  ]);
  // The sample document itself was changed by nothing.
  assert.equal(await readDoc(sampleId), sampleText);
  assert.equal(await revision(sampleId), sampleRevBefore);
});

scenario("GEN-011 / AP5: in a document whose agent changes need review, an agent's placed draft goes to its worktree and leaves the main document unchanged", async (context, variables) => {
  const { server, ada, ok, readDoc, tool, revision } = await workspace(context, variables);
  const docId = (await ok("office.document.create", { kind: "doc", name: "Council brief", text: "# Original\nKeep this." })).id as string;
  const rev = await revision(docId);
  await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 });
  await ok("office.review.update", { id: docId, expectedVersion: 0, enabled: true });
  const assistant = await server.app("Docs assistant", ada);

  const placed = await tool("office.doc.place", {
    id: docId,
    blocks: [{ kind: "heading", level: 2, text: "Proposed Section" }, { kind: "paragraph", text: "Drafted by agent." }],
    mode: "insert", expectedRevision: rev,
  }, assistant.headers);
  assert.equal(placed.refused, false, JSON.stringify(placed.output));
  // Main document is untouched for Ada; the agent's change is held in its worktree.
  assert.equal(await readDoc(docId), "# Original\nKeep this.");
  const worktrees = await ok("office.worktree.list", { id: docId }) as DocumentWorktree[];
  assert.equal(worktrees.length, 1);
  assert.match(await readDoc(docId, assistant.headers), /## Proposed Section\nDrafted by agent\./);
});

scenario("placeDocBlocks preserves trailing paragraph styles on replace/empty and honors explicit beforeParagraph on insert", async (context, variables) => {
  const { server, ada, ok, readDoc, tool, revision, call } = await workspace(context, variables);

  // (a) Replacing a heading-only doc with a draft ending in a normal paragraph must NOT inherit HEADING_1.
  const headingDoc = (await ok("office.document.create", { kind: "doc", name: "Heading only", text: "# Old Heading Only" })).id as string;
  assert.equal(await readDoc(headingDoc), "# Old Heading Only");
  const headingRev = await revision(headingDoc);
  const replacedNormal = await ok("office.doc.place", {
    id: headingDoc,
    blocks: [{ kind: "heading", level: 2, text: "New Section" }, { kind: "paragraph", text: "Plain trailing paragraph." }],
    mode: "replace", expectedRevision: headingRev,
  });
  assert.equal(replacedNormal.text, "## New Section\nPlain trailing paragraph.");
  assert.equal(await readDoc(headingDoc), "## New Section\nPlain trailing paragraph.");

  // (b) Placing a draft ending in a heading into an empty doc and via replace preserves the trailing heading style.
  const emptyDoc = (await ok("office.document.create", { kind: "doc", name: "Trailing heading" })).id as string;
  const emptyRev = await revision(emptyDoc);
  const trailingBlocks = [
    { kind: "heading", level: 1, text: "Title" },
    { kind: "paragraph", text: "Opening line." },
    { kind: "heading", level: 2, text: "Trailing Heading" },
  ];
  const filled = await ok("office.doc.place", { id: emptyDoc, blocks: trailingBlocks, mode: "insert", expectedRevision: emptyRev });
  assert.equal(filled.text, "# Title\nOpening line.\n## Trailing Heading");
  assert.equal(await readDoc(emptyDoc), "# Title\nOpening line.\n## Trailing Heading");
  const replacedHeading = await ok("office.doc.place", {
    id: headingDoc, blocks: trailingBlocks, mode: "replace", expectedRevision: await revision(headingDoc),
  });
  assert.equal(replacedHeading.text, "# Title\nOpening line.\n## Trailing Heading");
  assert.equal(await readDoc(headingDoc), "# Title\nOpening line.\n## Trailing Heading");

  // (c) mode: "insert" with explicit beforeParagraph inserts before that paragraph, and an unknown paragraph returns precondition_failed.
  const seeded = (await ok("office.document.create", { kind: "doc", name: "Anchor test", text: "# Intro\nFirst paragraph.\nSecond paragraph." })).id as string;
  const seededRev = await revision(seeded);
  const snapshot = (await call("GET", `/workspace-api/files/${seeded}/content`)).body as { body?: { paragraphs?: { paragraphId?: string; startIndex: number }[] } };
  const paragraphs = [...(snapshot.body?.paragraphs ?? [])].sort((a, b) => a.startIndex - b.startIndex);
  const secondId = paragraphs[2]?.paragraphId;
  assert.ok(secondId, "second paragraph has a native paragraphId");

  const badAnchor = await server.capability("office.doc.place", {
    id: seeded,
    blocks: [{ kind: "paragraph", text: "Should not insert." }],
    mode: "insert", expectedRevision: seededRev, beforeParagraph: "no-such-paragraph",
  }, ada);
  assert.equal(badAnchor.status, 412, JSON.stringify(badAnchor.body));
  assert.equal(await readDoc(seeded), "# Intro\nFirst paragraph.\nSecond paragraph.");

  const insertedBefore = await tool("office.doc.place", {
    id: seeded,
    blocks: [{ kind: "heading", level: 2, text: "Middle Heading" }, { kind: "paragraph", text: "Inserted middle paragraph." }],
    mode: "insert", expectedRevision: seededRev, beforeParagraph: secondId,
  });
  assert.equal(insertedBefore.refused, false, JSON.stringify(insertedBefore.output));
  const expectedInserted = "# Intro\nFirst paragraph.\n## Middle Heading\nInserted middle paragraph.\nSecond paragraph.";
  assert.equal(insertedBefore.output.text, expectedInserted);
  assert.equal(await readDoc(seeded), expectedInserted);
  assert.equal(await revision(seeded), seededRev + 1);
});
