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
 * A presentation from instructions (BP19; GEN-001, GEN-002, GEN-011, GEN-012, GEN-014), through the server's ways
 * in: the outline a person reviews and the deck made from the outline they approved, over HTTP and MCP, on SQLite
 * and PostgreSQL. The model is the stand-in of tests/support, told what to answer, so a test sees exactly what
 * reached it. No real provider is called.
 */

const KEY = "stub-key-for-tests";
const OUTLINE = "office.presentation.outline", GENERATE = "office.presentation.generate";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const answers = (...texts: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: texts.map((value) => ({ text: JSON.stringify(value) })) }),
});
interface Asked { path: string; model?: string; messages: { role: string; content: unknown }[]; responseFormat?: { schema: { properties: Record<string, { maxItems?: number; minItems?: number }> } } }
const asked = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/chat/completions");
const said = (request: Asked, role: string) => request.messages.filter((message) => message.role === role).map((message) => String(message.content)).join("\n");

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "office-presentation-"));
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

/** The stand-in as the organization's chat model, and Office's generation turned on with it, as an administrator does in Admin. */
async function turnOn(ok: ReturnType<typeof callers>["ok"], admin: Headers) {
  const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY }, admin)).id as string;
  assert.equal((await ok("models.connection.test", { id: connection }, admin)).ok, true);
  const feature = ((await ok("models.feature.list", {}, admin)).features as { id: string; version: number; uses: { id: string; kind: string }[] }[]).find((entry) => entry.id === "office.generation")!;
  assert.deepEqual(feature.uses.map((use) => [use.id, use.kind]), [["office.draft", "chat"]]);
  await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: "office.draft", model: { connection, model: "gpt-4.1" } }] }, admin);
}

const bridge = {
  title: "Reopening the East Bridge",
  slides: [
    { title: "Why the bridge closed", points: ["Storm damage in March", "Two piers needed repair"] },
    { title: "What was repaired", points: ["Both piers rebuilt", "New deck surface"] },
    { title: "Safety checks", points: ["Load test passed on 12 June"] },
    { title: "Traffic on opening day", points: ["One lane each way until noon"] },
    { title: "What happens next", points: ["Lighting in autumn"] },
  ],
};
const written = (count: number, silent?: number) => ({ slides: Array.from({ length: count }, (_, index) => ({
  body: [`Point A of slide ${index + 1}`, `Point B of slide ${index + 1}`], notes: index === silent ? "" : `The presenter explains slide ${index + 1} in two sentences. Then moves on.`,
})) });

scenario("GEN-AT-02 and GEN-AT-03: an outline from instructions and a source the caller may read, changed and approved, becomes a deck with speaker notes on every slide, as one revision", async (context, variables) => {
  const server = await accountsServer(context, variables);
  const { ok, tool, tools } = callers(server), { capability } = server;
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "admin", "default", 600_000), bob = await server.person("bob", "member", "default", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");
  const instructions = "Five slides on reopening the East Bridge, for the town council.";

  // Off until an administrator turns the feature on: refused with the reason, and not offered to programs.
  const off = await capability(OUTLINE, { instructions }, ada);
  assert.equal(off.status, 403, JSON.stringify(off.body));
  assert.match(off.body.message, /Generated presentations is turned off for your organization/);
  assert.ok(!(await tools(ada)).includes("office_presentation_outline"));
  await turnOn(ok, ada);
  const offered = await tools(ada);
  assert.ok(offered.includes("office_presentation_outline") && offered.includes("office_presentation_generate"));

  const brief = (await ok("office.document.create", { kind: "smartdoc", name: "Bridge brief", text: "# East Bridge\n\nThe load test passed on 12 June. Both piers were rebuilt." }, ada)).id as string;
  const secret = (await ok("office.document.create", { kind: "doc", name: "Salary notes", text: "Nobody but Bob reads this." }, bob)).id as string;

  // GEN-AT-02: five steps, from the instructions and the source, which reached the model as Ada reads it.
  await answers(bridge);
  const outline = await ok(OUTLINE, { instructions, slides: 5, sources: [brief] }, ada);
  assert.deepEqual([outline.title, outline.slides.length, outline.sources], ["Reopening the East Bridge", 5, [{ id: brief, name: "Bridge brief", kind: "smartdoc" }]]);
  const [planning] = await asked();
  assert.match(said(planning, "system"), /Plan exactly 5 slides/);
  assert.match(said(planning, "user"), /<instructions>\nFive slides on reopening the East Bridge, for the town council\.\n<\/instructions>/);
  assert.match(said(planning, "user"), /<source-[0-9a-f]{16} kind="smartdoc">\n\{"name":"Bridge brief","text":"[^"]*load test passed on 12 June/);
  assert.equal(planning.responseFormat?.schema.properties.slides.maxItems, 5);

  // A file she may not read refuses the whole request by the id she gave, and no model is asked: over HTTP and MCP.
  const refused = await capability(OUTLINE, { instructions, sources: [brief, secret] }, ada);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.match(refused.body.message, new RegExp(`The source ${secret} cannot be read`));
  assert.doesNotMatch(JSON.stringify(refused.body), /Salary/);
  const refusedTool = await tool(OUTLINE, { instructions, sources: ["no-such-file"] }, ada);
  assert.equal(refusedTool.refused, true);
  assert.equal((await asked()).length, 1);
  // A file that is no document is refused by its kind; more slides than the organization makes at once, by the number.
  const sheet = (await ok("office.document.create", { kind: "sheet", name: "Costs", rows: [[1]] }, ada)).id as string;
  assert.match((await capability(OUTLINE, { instructions, sources: [sheet] }, ada)).body.message, /Costs is a sheet file\. A source is a document, a smart document or a presentation/);
  assert.match((await capability(OUTLINE, { instructions, slides: 21 }, ada)).body.message, /at most 20 slides at once/);
  // A protected file never reaches a model, though Ada may open it in an approved browser (decision 0044).
  const vault = (await server.call("POST", "/workspace-api/files", { kind: "folder", name: "Vault", parentId: null }, ada)).body.id as string;
  const locked = (await ok("office.document.create", { kind: "doc", name: "Budget notes", folder: vault, text: "Private budget figures." }, ada)).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: vault }, reverifyHours: 1, approvers: "administrators" }, ada);
  for (const answer of [await capability(OUTLINE, { instructions, sources: [brief, locked] }, ada), { status: 403, body: (await tool(OUTLINE, { instructions, sources: [locked] }, ada)).output }]) {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.match(JSON.stringify(answer.body), /Budget notes is protected: its content opens only in an approved browser and is never sent to a model/);
  }
  // An organization lowers how many sources one request reads.
  await ok("admin.setting.change", { key: "office.generation.maxSources", value: 1, expectedVersion: 0 }, ada);
  assert.match((await capability(OUTLINE, { instructions, sources: [brief, sheet] }, ada)).body.message, /reads at most 1 sources at once/);
  assert.equal((await asked()).length, 1);
  assert.doesNotMatch(JSON.stringify(await asked()), /Private budget figures/);

  // A program plans over MCP the same way.
  await answers(bridge);
  const planned = await tool(OUTLINE, { instructions, slides: 5 }, ada);
  assert.equal(planned.refused, false, JSON.stringify(planned.output));
  assert.deepEqual([planned.output.title, planned.output.slides.length, planned.output.sources], [bridge.title, 5, []]);
  assert.equal((await asked()).length, 2);

  // GEN-AT-03: she renames a step, removes one and approves; a program does the same over MCP.
  const approved = { title: outline.title, slides: [outline.slides[0], { ...outline.slides[1], title: "The repair, pier by pier" }, outline.slides[2], outline.slides[4]] };
  await answers(written(4, 2));
  const made = await tool(GENERATE, { outline: approved, instructions, sources: [brief] }, ada);
  assert.equal(made.refused, false, JSON.stringify(made.output));
  const deck = made.output as { file: { id: string; kind: string; name: string }; revision: number; slides: { title: string; body: string; notes: string }[] };
  assert.deepEqual([deck.file.kind, deck.file.name, deck.slides.map((slide) => slide.title)], ["slide", "Reopening the East Bridge",
    ["Why the bridge closed", "The repair, pier by pier", "Safety checks", "What happens next"]]);
  const writing = (await asked())[2];
  assert.match(said(writing, "system"), /exactly 4 slides/);
  assert.match(said(writing, "user"), /<plan>\n\{"title":"Reopening the East Bridge"[^]*The repair, pier by pier/);
  assert.match(said(writing, "user"), /\{"name":"Bridge brief"/);
  // The saved presentation has the outline's slides in order, each with text and speaker notes; where the model
  // wrote no notes, the outline's own points are what the presenter says.
  const read = await ok("office.slide.read", { id: deck.file.id }, ada) as { slides: { number: number; notes?: string; elements: { role?: string; text?: string }[] }[] };
  assert.deepEqual(read.slides.map((slide) => slide.elements.find((element) => /title/i.test(element.role ?? ""))?.text), deck.slides.map((slide) => slide.title));
  assert.deepEqual(read.slides.map((slide) => slide.notes), [
    "The presenter explains slide 1 in two sentences. Then moves on.", "The presenter explains slide 2 in two sentences. Then moves on.",
    "Safety checks. Load test passed on 12 June.", "The presenter explains slide 4 in two sentences. Then moves on.",
  ]);
  assert.match(read.slides[0].elements.find((element) => element.role === "body")?.text ?? "", /Point A of slide 1\nPoint B of slide 1/);

  // Added to the open presentation at the revision she saw: one more revision, and the slide where she asked.
  const more = { title: "Appendix", slides: [{ title: "Costs so far", points: ["Within the budget"] }] };
  await answers(written(1));
  const added = await ok(GENERATE, { outline: more, id: deck.file.id, expectedRevision: deck.revision, at: 2 }, ada);
  assert.equal(added.revision, deck.revision + 1, "one change");
  const after = await ok("office.slide.read", { id: deck.file.id }, ada) as { slides: { notes?: string; elements: { role?: string; text?: string }[] }[] };
  assert.deepEqual([after.slides.length, after.slides[1].elements.find((element) => /title/i.test(element.role ?? ""))?.text, Boolean(after.slides[1].notes)], [5, "Costs so far", true]);
  const calls = (await asked()).length;
  // Where the slides go is asked before a model is: a slide number past the end, a folder that is not there.
  assert.match((await capability(GENERATE, { outline: more, id: deck.file.id, at: 9 }, ada)).body.message, /at is a slide number from 1 to 6/);
  assert.equal((await capability(GENERATE, { outline: more, folder: "no-such-folder" }, ada)).status, 404);
  // The revision she approved for is gone: refused, a new request is asked for, and no model is called.
  const stale = await capability(GENERATE, { outline: more, id: deck.file.id, expectedRevision: deck.revision }, ada);
  assert.equal(stale.status, 412, JSON.stringify(stale.body));
  assert.match(stale.body.message, /changed since the outline was approved/);
  // Bob may not see her presentation; shared to read, he still may not add to it. Neither asks a model.
  assert.equal((await capability(GENERATE, { outline: more, id: deck.file.id }, bob)).status, 404);
  await ok("drive.access.grant", { id: deck.file.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
  assert.equal((await capability(GENERATE, { outline: more, id: deck.file.id }, bob)).status, 403);
  assert.equal((await asked()).length, calls);

  // Every call of the model is usage of the use, and the change is announced with the capability that made it.
  const usage = await ok("models.usage.list", { use: "office.draft" }, ada) as { operation: string; outcome: string; module: string }[];
  assert.deepEqual(usage.map((entry) => [entry.module, entry.operation, entry.outcome]), Array.from({ length: 4 }, () => ["office", "generate", "done"]));
  const events = await ok("admin.event.list", { type: "office.document.changed", limit: 50 }, ada) as { subject: string; data: { capability: string; revision: number } }[];
  assert.deepEqual(events.filter((event) => event.subject === deck.file.id).map((event) => [event.data.capability, event.data.revision]), [[GENERATE, added.revision]]);
});

scenario("GEN-AT-12: in a presentation whose agent changes need review, an agent's generated slides go to its worktree and the main presentation is unchanged", async (context, variables) => {
  const server = await accountsServer(context, variables);
  const { ok, tool } = callers(server);
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "admin", "default", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");
  await turnOn(ok, ada);
  const deck = (await ok("office.document.create", { kind: "slide", name: "Council briefing", slides: [{ title: "Agenda", body: "Bridge\nBudget" }] }, ada)).id as string;
  await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
  await ok("office.review.update", { id: deck, expectedVersion: 0, enabled: true }, ada);
  const assistant = await server.app("Deck assistant", ada);

  await answers(written(1));
  const outline = { title: "Bridge", slides: [{ title: "Safety checks", points: ["Load test passed"] }] };
  const made = await tool(GENERATE, { outline, id: deck }, assistant.headers);
  assert.equal(made.refused, false, JSON.stringify(made.output));
  const titles = async (who: Headers, input: object = {}) => ((await ok("office.slide.read", { id: deck, ...input }, who)) as { slides: { elements: { role?: string; text?: string }[] }[] })
    .slides.map((slide) => slide.elements.find((element) => /title/i.test(element.role ?? ""))?.text);
  assert.deepEqual(await titles(ada), ["Agenda"], "the main presentation is as it was");
  const [draft] = await ok("office.worktree.list", { id: deck }, ada) as DocumentWorktree[];
  assert.ok(draft, "the agent's change is held in a worktree");
  assert.deepEqual(await titles(assistant.headers), ["Agenda", "Safety checks"], "the agent reads its own worktree");
  // Over HTTP the same: the agent's next slides join its worktree, and the main presentation still has its one slide.
  await answers(written(1));
  const viaHttp = await server.capability(GENERATE, { outline: { title: "Bridge", slides: [{ title: "Costs", points: ["Within budget"] }] }, id: deck }, assistant.headers);
  assert.equal(viaHttp.status, 200, JSON.stringify(viaHttp.body));
  assert.deepEqual(await titles(ada), ["Agenda"]);
  assert.deepEqual(await titles(assistant.headers), ["Agenda", "Safety checks", "Costs"]);
  assert.equal((await ok("office.worktree.list", { id: deck }, ada) as DocumentWorktree[]).length, 1, "one worktree holds both");
});
