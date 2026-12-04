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
 * AI monthly and daily allowances (BP19 step G; GEN-013, GEN-014, GEN-AT-11) over HTTP and MCP on SQLite and
 * PostgreSQL: organization settings with Google Workspace Business Plus defaults, per-person enforcement against
 * models usage records, tenant isolation, immediate admin updates, and reset when the injectable clock rolls over.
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
interface Asked { path: string; messages?: { role: string; content: unknown }[] }
const askedChats = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/chat/completions");
const askedImages = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/images/generations");

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${title}`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "bp19-allowances-"));
      const variables: Record<string, string> = {
        WORKSPACE_DATABASE: kind, WORKSPACE_DATA: directory, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      };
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

async function workspace(context: TestContext, variables: Record<string, string>, startAt: number) {
  let clock = startAt;
  const server = await accountsServer(context, variables, undefined, { clock: () => clock });
  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  await server.organization("other", "Other Org");
  const ada = await server.person("ada", "admin", "default", 600_000);
  const bob = await server.person("bob", "member", "default", 600_000);
  const clara = await server.person("clara", "admin", "other", 600_000);
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");

  const ok = async (id: string, input: object = {}, who: Headers = ada) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (id: string, input: object = {}, who: Headers = ada) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), text, structured: result.structuredContent, output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  const setSetting = async (key: string, value: unknown, who: Headers = ada) => {
    const listed = (await ok("admin.setting.list", { scope: "organization" }, who)) as { key: string; own?: { version: number } }[];
    const entry = listed.find((item) => item.key === key);
    return ok("admin.setting.change", { key, value, expectedVersion: entry?.own?.version ?? 0 }, who);
  };
  const enableModels = async () => {
    const connection = (await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).id as string;
    await ok("models.connection.test", { id: connection });
    for (const who of [ada, clara]) {
      const features = (await ok("models.feature.list", {}, who)).features as { id: string; version: number }[];
      const gen = features.find((entry) => entry.id === "office.generation")!;
      await ok("models.feature.enable", { feature: gen.id, expectedVersion: gen.version, uses: [{ use: "office.draft", model: { connection, model: "gpt-4.1" } }] }, who);
      const pics = features.find((entry) => entry.id === "modelsfixture.pictures")!;
      await ok("models.feature.enable", { feature: pics.id, expectedVersion: pics.version, uses: [{ use: "modelsfixture.picture", model: { connection, model: "gpt-image-1" } }] }, who);
    }
    return connection;
  };

  return {
    server, ada, bob, clara, ok, tool, setSetting, enableModels,
    setClock: (value: number) => { clock = value; },
  };
}

const sampleDraft = {
  blocks: [
    { kind: "heading", level: 1, text: "Quarterly Brief" },
    { kind: "paragraph", text: "Operations remained ahead of schedule." },
  ],
};

scenario("GEN-AT-11: with an allowance of one, the second style-imitation request of the month is refused with name, number and reset day over HTTP and MCP, scoped per person and organization, and resets next month", async (context, variables) => {
  const { server, ada, bob, clara, ok, tool, setSetting, enableModels, setClock } = await workspace(context, variables, Date.UTC(2026, 11, 15, 10, 0, 0));
  await enableModels();

  // Default Business Plus allowance is 30 per month, inspectable over HTTP and MCP.
  const initialHttp = (await ok("models.allowances.get", { allowance: "docStyleImitation" }, ada)).allowances[0];
  assert.deepEqual(initialHttp, {
    id: "docStyleImitation", setting: "models.allowance.docStyleImitation", name: "Imitate document formatting or writing style",
    period: "month", limit: 30, used: 0, remaining: 30,
    periodStart: Date.UTC(2026, 11, 1), resetsAt: Date.UTC(2027, 0, 1), resetDate: "2027-01-01",
  });
  const initialMcp = await tool("models.allowances.get", { allowance: "docStyleImitation" }, ada);
  assert.equal(initialMcp.refused, false);
  assert.deepEqual(initialMcp.output.allowances[0], initialHttp);

  // Admin lowers docStyleImitation allowance to 1 in the default org.
  await setSetting("models.allowance.docStyleImitation", 1, ada);
  assert.equal((await ok("models.allowances.get", { allowance: "docStyleImitation" }, ada)).allowances[0].limit, 1);
  // Tenant isolation: Clara's other org still has the default 30.
  assert.equal((await ok("models.allowances.get", { allowance: "docStyleImitation" }, clara)).allowances[0].limit, 30);

  const sampleId = (await ok("office.document.create", { kind: "doc", name: "Quarterly sample", text: "# Quarterly Brief\nCrisp summary." }, ada)).id as string;
  await ok("drive.access.grant", { id: sampleId, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

  // 1st style-imitation request by Ada succeeds and consumes her 1/month allowance.
  await answers(sampleDraft, sampleDraft, sampleDraft, sampleDraft, sampleDraft);
  const first = await ok("office.doc.draft", { instructions: "Draft Q4 brief", sample: sampleId }, ada);
  assert.equal(first.draft.blocks[0].text, "Quarterly Brief");
  assert.equal((await askedChats()).length, 1);
  assert.deepEqual((await ok("models.allowances.get", { allowance: "docStyleImitation" }, ada)).allowances[0], {
    id: "docStyleImitation", setting: "models.allowance.docStyleImitation", name: "Imitate document formatting or writing style",
    period: "month", limit: 1, used: 1, remaining: 0,
    periodStart: Date.UTC(2026, 11, 1), resetsAt: Date.UTC(2027, 0, 1), resetDate: "2027-01-01",
  });

  // 2nd style-imitation request by Ada over HTTP is refused with name, number and reset day, without calling the model.
  const secondHttp = await server.capability("office.doc.draft", { instructions: "Draft another brief", sample: sampleId }, ada);
  assert.equal(secondHttp.status, 429, JSON.stringify(secondHttp.body));
  assert.equal(secondHttp.body.code, "rate_limited");
  assert.match(secondHttp.body.message, /Imitate document formatting or writing style/);
  assert.match(secondHttp.body.message, /1 per month/);
  assert.match(secondHttp.body.message, /January 1, 2027/);
  assert.deepEqual(secondHttp.body.detail, {
    state: "allowance", allowance: "docStyleImitation", name: "Imitate document formatting or writing style",
    period: "month", limit: 1, used: 1, periodStart: Date.UTC(2026, 11, 1), resetsAt: Date.UTC(2027, 0, 1), resetDate: "2027-01-01", providerContacted: false,
  });
  assert.equal((await askedChats()).length, 1);

  // 2nd style-imitation request by Ada over MCP is refused with the exact same name, number and reset day.
  const secondMcp = await tool("office.doc.draft", { instructions: "Draft via MCP", sample: sampleId }, ada);
  assert.equal(secondMcp.refused, true);
  assert.match(secondMcp.text, /Imitate document formatting or writing style/);
  assert.match(secondMcp.text, /1 per month/);
  assert.match(secondMcp.text, /January 1, 2027/);
  assert.equal((await askedChats()).length, 1);

  // Plain document draft without a sample does not count against docStyleImitation and still succeeds.
  const plain = await ok("office.doc.draft", { instructions: "Draft a short note" }, ada);
  assert.ok(plain.draft.blocks.length >= 1);
  assert.equal((await askedChats()).length, 2);

  // Per-person isolation: Bob in the same organization still has his own allowance of 1.
  const bobFirst = await ok("office.doc.draft", { instructions: "Bob's Q4 brief", sample: sampleId }, bob);
  assert.equal(bobFirst.draft.blocks[0].text, "Quarterly Brief");
  const bobSecond = await server.capability("office.doc.draft", { instructions: "Bob's second brief", sample: sampleId }, bob);
  assert.equal(bobSecond.status, 429);
  assert.match(bobSecond.body.message, /Imitate document formatting or writing style/);

  // Admin changes the setting over MCP (after opening MCP administration): takes effect immediately for Ada!
  await setSetting("workspace.mcpAdministration", true, ada);
  const current = ((await ok("admin.setting.list", { scope: "organization" }, ada)) as { key: string; own?: { version: number } }[]).find((item) => item.key === "models.allowance.docStyleImitation")!;
  const raised = await tool("admin.setting.change", { key: "models.allowance.docStyleImitation", value: 2, expectedVersion: current.own?.version ?? 0 }, ada);
  assert.equal(raised.refused, false, raised.text);
  const adaSecondAllowed = await ok("office.doc.draft", { instructions: "Draft after limit raised", sample: sampleId }, ada);
  assert.equal(adaSecondAllowed.draft.blocks[0].text, "Quarterly Brief");
  assert.equal((await server.capability("office.doc.draft", { instructions: "Third in same month", sample: sampleId }, ada)).status, 429);

  // Advance the injectable clock past January 1, 2027: Ada's monthly allowance resets!
  setClock(Date.UTC(2027, 0, 1, 0, 5, 0));
  const janStatus = (await ok("models.allowances.get", { allowance: "docStyleImitation" }, ada)).allowances[0];
  assert.equal(janStatus.used, 0);
  assert.equal(janStatus.remaining, 2);
  assert.equal(janStatus.resetDate, "2027-02-01");
  await answers(sampleDraft);
  const janDraft = await tool("office.doc.draft", { instructions: "January brief", sample: sampleId }, ada);
  assert.equal(janDraft.refused, false, janDraft.text);
});

scenario("GEN-013: image generation monthly allowance and presentation generation daily allowance enforce independent periods and reset dates", async (context, variables) => {
  const { server, ada, ok, tool, setSetting, enableModels, setClock } = await workspace(context, variables, Date.UTC(2026, 11, 15, 14, 0, 0));
  await enableModels();

  await setSetting("models.allowance.imageGeneration", 1, ada);
  await setSetting("models.allowance.presentationGeneration", 1, ada);

  // Image generation: 1st succeeds, 2nd refused with monthly reset date January 1, 2027.
  const firstImg = await ok("modelsfixture.picture.draw", { prompt: "A quiet harbour at sunrise." }, ada);
  assert.equal(firstImg.mediaType, "image/png");
  assert.equal((await askedImages()).length, 1);

  const secondImgHttp = await server.capability("modelsfixture.picture.draw", { prompt: "A second harbour." }, ada);
  assert.equal(secondImgHttp.status, 429, JSON.stringify(secondImgHttp.body));
  assert.match(secondImgHttp.body.message, /Image generation/);
  assert.match(secondImgHttp.body.message, /1 per month/);
  assert.match(secondImgHttp.body.message, /January 1, 2027/);
  const secondImgMcp = await tool("modelsfixture.picture.draw", { prompt: "A third harbour." }, ada);
  assert.equal(secondImgMcp.refused, true);
  assert.match(secondImgMcp.text, /Image generation/);
  assert.equal((await askedImages()).length, 1);

  // Presentation generation: 1st succeeds, 2nd refused with daily reset date December 16, 2026.
  const deckResponse = { slides: [{ body: ["Bridge reopened"], notes: "Welcome everyone." }] };
  await answers(deckResponse, deckResponse);
  const outline = { title: "Bridge Update", slides: [{ title: "Overview", points: ["Bridge reopened"] }] };
  const firstDeck = await ok("office.presentation.generate", { outline }, ada);
  assert.equal(firstDeck.slides.length, 1);

  const secondDeckHttp = await server.capability("office.presentation.generate", { outline }, ada);
  assert.equal(secondDeckHttp.status, 429, JSON.stringify(secondDeckHttp.body));
  assert.match(secondDeckHttp.body.message, /Generate presentations/);
  assert.match(secondDeckHttp.body.message, /1 per day/);
  assert.match(secondDeckHttp.body.message, /December 16, 2026/);
  const secondDeckMcp = await tool("office.presentation.generate", { outline }, ada);
  assert.equal(secondDeckMcp.refused, true);
  assert.match(secondDeckMcp.text, /Generate presentations/);
  assert.match(secondDeckMcp.text, /December 16, 2026/);

  // Advance clock by 1 day (Dec 16): daily presentation allowance resets, monthly image allowance is still exhausted!
  setClock(Date.UTC(2026, 11, 16, 8, 0, 0));
  const nextDayDeck = await ok("office.presentation.generate", { outline }, ada);
  assert.equal(nextDayDeck.slides.length, 1);
  assert.equal((await server.capability("modelsfixture.picture.draw", { prompt: "Still December" }, ada)).status, 429);

  // Advance clock into January 1, 2027: monthly image allowance resets too!
  setClock(Date.UTC(2027, 0, 1, 0, 1, 0));
  const janImg = await ok("modelsfixture.picture.draw", { prompt: "January sunrise" }, ada);
  assert.equal(janImg.mediaType, "image/png");

  // Setting an allowance to 0 pauses it immediately.
  await setSetting("models.allowance.imageGeneration", 0, ada);
  const paused = await server.capability("modelsfixture.picture.draw", { prompt: "Paused" }, ada);
  assert.equal(paused.status, 429);
  assert.match(paused.body.message, /0 per month/);
});
