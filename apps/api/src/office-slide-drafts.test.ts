import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * One slide drafted and put in, and reworded text as bullets or below the original (BP19; GEN-003, GEN-004, GEN-011,
 * GEN-014), over HTTP and MCP on SQLite and PostgreSQL. The model is the stand-in of tests/support, told what to
 * answer. No real provider is called.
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
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "office-slide-drafts-"));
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
  const tool = async (id: string, input: object, who: Headers = ada) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  /** The presentation's saved revision, as the editor's collaboration session opens it. */
  const revision = async (id: string) => (await server.call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).body.revision as number;
  /** The saved snapshot once it holds what is expected. */
  const snapshot = async (id: string, holds: (content: any) => boolean) => {
    for (let tries = 0; tries < 100; tries++) {
      const { body } = await server.call("GET", `/workspace-api/files/${id}/content`, undefined, ada);
      if (body && typeof body === "object" && holds(body)) return body;
      await wait(50);
    }
    return assert.fail("Drive did not receive the presentation's revision");
  };
  const call = (method: "GET" | "POST", url: string, payload?: object) => server.call(method, url, payload, ada);
  return { server, ada, bob, ok, tool, revision, snapshot, call };
}

const titles = (deck: { slides: { elements: { role?: string; text?: string }[] }[] }) =>
  deck.slides.map((slide) => slide.elements.find((element) => /title/i.test(element.role ?? ""))?.text);

scenario("GEN-AT-04: a slide is drafted new or as a change of the selected one, shown before anything changes, and put in on a click at the saved revision", async (context, variables) => {
  const { bob, ok, tool, revision, call } = await workspace(context, variables);
  const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).id as string;
  await ok("models.connection.test", { id: connection });
  const feature = ((await ok("models.feature.list", {})).features as { id: string; version: number }[]).find((entry) => entry.id === "office.generation")!;
  await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: "office.draft", model: { connection, model: "gpt-4.1" } }] });
  const { id } = await ok("office.document.create", { kind: "slide", name: "Council briefing", slides: [
    { title: "Agenda", body: "Bridge\nBudget", notes: "Welcome everyone." },
    { title: "The bridge", body: "Closed in March", notes: "Storm damage." },
  ] });
  const read = async () => ok("office.slide.read", { id });
  const before = await read();
  const [agenda, bridge] = before.slides as { id: string }[];
  const at = await revision(id);

  // A new slide: drafted and shown; the presentation is as it was.
  const costs = { layout: "title_and_body", title: "Costs so far", body: ["Within budget", "Two piers rebuilt"], notes: "We spent less than planned. The piers took most of it." };
  await answers(costs);
  const drafted = await ok("office.slide.draft", { id, instructions: "A slide on the costs so far, as two bullets.", expectedRevision: at });
  assert.deepEqual(drafted.slide, { ...costs, body: "Within budget\nTwo piers rebuilt" });
  const [asking] = await asked();
  assert.match(said(asking, "system"), /You draft one new slide/);
  assert.match(said(asking, "user"), /<presentation name="Council briefing">\n1\. Agenda\n2\. The bridge\n<\/presentation>/);
  assert.doesNotMatch(said(asking, "user"), /Storm damage|<selected_slide>/, "a new slide is given the titles alone");
  assert.deepEqual(await read(), before);

  // Insert, over MCP: after the selected slide, as one change.
  const inserted = await tool("office.slide.place", { id, slide: drafted.slide, mode: "insert", slideId: agenda.id, expectedRevision: at });
  assert.equal(inserted.refused, false, JSON.stringify(inserted.output));
  const afterInsert = await read();
  assert.deepEqual(titles(afterInsert), ["Agenda", "Costs so far", "The bridge"]);
  assert.equal(afterInsert.slides[1].notes, costs.notes);
  assert.equal(inserted.output.id, afterInsert.slides[1].id);
  const next = await revision(id);
  assert.equal(next, at + 1, "one change");
  // The revision the draft was made at is gone: placing it again is refused, and the presentation stays.
  const stale = await tool("office.slide.place", { id, slide: drafted.slide, mode: "insert", slideId: agenda.id, expectedRevision: at });
  assert.equal(stale.refused, true);
  assert.deepEqual(await read(), afterInsert);

  // A change of the selected slide: the model sees that slide in full, and Replace puts the draft in its place.
  const changed = { layout: "title_and_body", title: "The bridge reopens", body: ["Closed in March", "Open again on Friday"], notes: "It reopens on Friday after the load test." };
  await answers(changed);
  const change = await ok("office.slide.draft", { id, instructions: "Say that it reopens on Friday.", slideId: bridge.id, expectedRevision: next });
  assert.equal(change.slideId, bridge.id);
  const changing = (await asked())[1];
  assert.match(said(changing, "system"), /You change one slide/);
  assert.match(said(changing, "user"), /3\. The bridge  <- the selected slide/);
  assert.match(said(changing, "user"), /<selected_slide>\nTitle: The bridge\n[^]*Closed in March[^]*Speaker notes: Storm damage\./);
  const replaced = await ok("office.slide.place", { id, slide: change.slide, mode: "replace", slideId: bridge.id, expectedRevision: next });
  const afterReplace = await read();
  assert.deepEqual(titles(afterReplace), ["Agenda", "Costs so far", "The bridge reopens"]);
  assert.ok(!afterReplace.slides.some((slide: { id: string }) => slide.id === bridge.id), "the replaced slide is gone");
  assert.deepEqual([replaced.number, afterReplace.slides[2].notes], [3, changed.notes]);
  assert.equal(await revision(id), next + 1);

  // A draft for a revision that is gone is refused before a model is asked.
  const calls = (await asked()).length;
  const old = await tool("office.slide.draft", { id, instructions: "Anything.", expectedRevision: at });
  assert.equal(old.refused, true);
  assert.match(JSON.stringify(old.output), /revision changed/);
  // Bob does not see the presentation; shared to read, he may draft but not put a slide in.
  assert.equal((await tool("office.slide.draft", { id, instructions: "Anything." }, bob)).refused, true);
  assert.equal((await asked()).length, calls);
  await ok("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  await answers(costs);
  assert.equal((await tool("office.slide.draft", { id, instructions: "A slide on costs." }, bob)).refused, false);
  const refused = await tool("office.slide.place", { id, slide: drafted.slide, mode: "insert", expectedRevision: next + 1 }, bob);
  assert.equal(refused.refused, true);
  assert.deepEqual(titles(await read()), ["Agenda", "Costs so far", "The bridge reopens"]);
  // A protected presentation's text never reaches a model (decision 0044): a draft in it is refused, and no model is asked.
  const vault = (await call("POST", "/workspace-api/files", { kind: "folder", name: "Vault", parentId: null })).body.id as string;
  const locked = (await ok("office.document.create", { kind: "slide", name: "Board pack", folder: vault, slides: [{ title: "Salaries" }] })).id as string;
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: vault }, reverifyHours: 1, approvers: "administrators" });
  const before4 = (await asked()).length;
  const guarded = await tool("office.slide.draft", { id: locked, instructions: "A slide on costs." });
  assert.equal(guarded.refused, true);
  assert.match(JSON.stringify(guarded.output), /Board pack is protected/);
  assert.equal((await asked()).length, before4);
  // A program adding to it is told the protection, not a missing role, whether it drafted with a model or not.
  for (const id of ["office.slide.place", "office.presentation.generate"]) {
    const input = id === "office.slide.place" ? { id: locked, slide: { title: "Costs" }, mode: "insert", expectedRevision: 0 } : { id: locked, outline: { title: "T", slides: [{ title: "Costs", points: [] }] } };
    const refused = await tool(id, input);
    assert.equal(refused.refused, true, id);
    assert.match(JSON.stringify(refused.output), /Board pack is protected: it changes only from an approved browser/, id);
  }
  assert.equal((await asked()).length, before4);
  const usage = await ok("models.usage.list", { use: "office.draft" }) as { operation: string; outcome: string }[];
  assert.equal(usage.filter((entry) => entry.outcome === "done").length, 3);
});

scenario("GEN-AT-05: reviewed wording turns a text box's paragraphs into bullets, and a second version goes below the original, which keeps its words", async (context, variables) => {
  const { ok, tool, revision, snapshot } = await workspace(context, variables);
  const { id } = await ok("office.document.create", { kind: "slide", name: "Operations", slides: [
    { layout: "title_and_body", title: "Opening", body: "The gates open on Monday morning\nPlease meet at the front entrance" },
  ] });
  const page = (await ok("office.slide.read", { id })).slides[0] as { id: string; elements: { id: string; type: string; role?: string; text?: string; top: number; height: number; left: number; width: number }[] };
  const box = page.elements.find((element) => element.role === "body")!;
  const at = await revision(id);
  const read = { id, slideId: page.id, element: box.id, expectedRevision: at };
  const original = await ok("office.slide.read", read);
  assert.deepEqual(original, [["The gates open on Monday morning"], ["Please meet at the front entrance"]]);
  const bullets = [["Gates open Monday"], ["Meet at the front"]];

  // A second version below the original, as bullets, over MCP: the original keeps its words and its place.
  const below = await tool("office.slide.change", { id, slide: page.id, change: "set_text", element: box.id, paragraphs: bullets, expectedRevision: at, bullets: true, placement: "below" });
  assert.equal(below.refused, false, JSON.stringify(below.output));
  assert.deepEqual(below.output.paragraphs, bullets);
  const added = below.output.element as string;
  const slide = (await ok("office.slide.read", { id })).slides[0] as typeof page;
  const kept = slide.elements.find((element) => element.id === box.id)!;
  const copy = slide.elements.find((element) => element.id === added)!;
  assert.equal(kept.text, "The gates open on Monday morning\nPlease meet at the front entrance");
  assert.deepEqual([kept.left, kept.top, kept.width, kept.height], [box.left, box.top, box.width, box.height]);
  assert.equal(copy.text, "Gates open Monday\nMeet at the front");
  assert.equal(copy.type, "text");
  assert.ok(copy.top > box.top, "the second version is below the original");
  const saved = await snapshot(id, (content) => Boolean(content.slides?.[page.id]?.elements?.[added]));
  const paragraphs = saved.slides[page.id].elements[added].textData.body.paragraphs as { bullet?: { listType: string; listId: string; nestingLevel: number } }[];
  assert.equal(paragraphs.length, 2);
  assert.ok(paragraphs.every((paragraph) => paragraph.bullet?.listType === "BULLET_LIST" && paragraph.bullet.nestingLevel === 0));
  assert.equal(new Set(paragraphs.map((paragraph) => paragraph.bullet!.listId)).size, 1, "one list");

  // In place, as bullets, over HTTP, at the revision after: the box's own paragraphs become bullets.
  const next = await revision(id);
  assert.equal(next, at + 1);
  assert.deepEqual(await ok("office.slide.change", { id, slide: page.id, change: "set_text", element: box.id, paragraphs: bullets, expectedRevision: next, bullets: true }), bullets);
  const replaced = await snapshot(id, (content) => {
    const element = content.slides?.[page.id]?.elements?.[box.id];
    const data = element?.placeholder?.textConfig?.textData ?? element?.textData;
    return Boolean(data?.body?.paragraphs?.every((paragraph: { bullet?: unknown }) => paragraph.bullet));
  });
  const element = replaced.slides[page.id].elements[box.id];
  assert.equal((element.placeholder?.textConfig?.textData ?? element.textData).body.dataStream, "Gates open Monday\rMeet at the front\r\n");
  // The options belong to reviewed paragraphs, and a stale revision changes nothing.
  assert.equal((await tool("office.slide.change", { id, slide: page.id, change: "set_title", text: "X", bullets: true })).refused, true);
  assert.equal((await tool("office.slide.change", { id, slide: page.id, change: "set_text", element: box.id, paragraphs: bullets, expectedRevision: at, placement: "below" })).refused, true);
  assert.equal((await ok("office.slide.read", { id })).slides[0].elements.length, slide.elements.length);
});
