import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import { copilotScenario } from "./copilot-testing.ts";
import { compose } from "./server.ts";
import { turnOnWithDefaults } from "./testing.ts";

/*
 * GAT-28 through the server's ways in (G8; GLB-051, GLB-052): Copilot reads "next Saturday" under the person's own time
 * zone and week rule, which it names; an outside assistant over MCP starts the task, which asks before it changes
 * anything because the words are read two ways; the task is taken up again later, and keeps the time it started with
 * while what the person may do is asked again then. The model is the stand-in of tests/support.
 */

const KEY = "stub-key-for-tests";
const root = fileURLToPath(new URL("../../../", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
interface Asked { path: string; messages: { role: string; content: unknown }[] }
const asked = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/chat/completions");

const MODULES = "files,drive,office,admin,organization,authorization,localization,models,modelsfixture,copilot";

async function localServer(context: TestContext, database: Record<string, string>) {
  const data = mkdtempSync(join(tmpdir(), "workspace-copilot-time-"));
  const server = await compose(readConfig({ ...database, WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: MODULES }));
  context.after(async () => { await server.close(); removeTestDirectory(data); });
  const capability = async (id: string, input: object = {}) => {
    const response = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.body.startsWith("{") || response.body.startsWith("[") ? response.json() : response.body };
  };
  const tool = async <T>(name: string, args: object): Promise<T> => {
    const answer = (await server.app.inject({
      method: "POST", url: "/workspace-api/mcp?toolsets=all", payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
    })).json() as { result?: { content?: { text: string }[]; isError?: boolean; structuredContent?: unknown }; error?: unknown };
    assert.ok(!answer.error && !answer.result?.isError, `${name}: ${JSON.stringify(answer)}`);
    return (answer.result!.structuredContent ?? JSON.parse(answer.result!.content![0].text)) as T;
  };
  return { capability, tool };
}

interface Mention { text: string; state: string; value?: { kind: string; date?: string; instant?: string }; candidates?: { value: { date?: string } }[]; question?: string }
interface Frame { timeZone: string; today: string; week: { firstDay: number }; sources: Record<string, string>; language: string; version: string; now: string }
interface Run { id: string; session: string; state: string; ask?: { id: string }; steps: { capability: string; outcome: string; reason?: string }[]; time?: { frame: Frame; mentions: Mention[] } }

async function until(server: { capability(id: string, input?: object): Promise<{ status: number; body: { run: Run } }> }, run: string, done: (view: Run) => boolean) {
  for (let tries = 0; tries < 400; tries++) {
    const read = await server.capability("copilot.run.read", { id: run });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    if (done(read.body.run)) return read.body.run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`run ${run} did not get there`);
}
const ended = (view: Run) => ["done", "failed", "cancelled"].includes(view.state);

/**
 * A day of the week the words "next <day>" are read two ways on today, under a week rule: with weeks from Sunday, the
 * coming Saturday is always in this week, except on a Saturday, when weeks from Monday make the coming Sunday so.
 */
function ambiguousToday() {
  const saturday = new Date().getUTCDay() === 6;
  return saturday ? { formatLocale: "de-DE", firstDay: 1, words: "next Sunday" } : { formatLocale: "en-US", firstDay: 7, words: "next Saturday" };
}

copilotScenario("Copilot reads next Saturday in the person's zone and week rule, an outside assistant's task asks before acting, and resumes later under current permissions (GAT-28)", async (context, db) => {
  const server = await localServer(context, db);
  const made = await server.capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  await server.capability("models.connection.test", { id: made.body.id });
  await server.capability("models.default.set", { kind: "chat", model: { connection: made.body.id, model: "gpt-4.1" } });
  await turnOnWithDefaults(server.capability);
  const { formatLocale, firstDay, words } = ambiguousToday();
  const set = await server.capability("localization.preferences.update", { changes: { formatLocale: { value: formatLocale, expectedVersion: 0 }, timeZone: { value: "UTC", expectedVersion: 0 } } });
  assert.equal(set.status, 200, JSON.stringify(set.body));

  // What a program asks: the frame is named whole, from the person's settings, and nothing is guessed.
  const read = await server.capability("copilot.time.resolve", { text: `Plan it for ${words}.` });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const frame = read.body.frame as Frame;
  assert.deepEqual([frame.timeZone, frame.week.firstDay, frame.sources], ["UTC", firstDay, { timeZone: "settings", week: "settings", language: "settings" }]);
  assert.match(frame.version, /tzdb /);
  const mention = (read.body.mentions as Mention[])[0];
  assert.deepEqual([mention.text, mention.state, mention.candidates?.length], [words, "ambiguous", 2]);
  // A task names its own frame; it holds for that answer only, and a date written out is never ambiguous.
  const named = await server.tool<{ frame: Frame; mentions: Mention[] }>("copilot_time_resolve", { text: "2026-12-07 at 9:00", timeZone: "Asia/Tokyo", firstDayOfWeek: 1 });
  assert.deepEqual([named.frame.timeZone, named.frame.sources.timeZone, named.mentions[0].state, named.mentions[0].value],
    ["Asia/Tokyo", "task", "resolved", { kind: "dateTime", local: "2026-12-07T09:00:00", timeZone: "Asia/Tokyo", instant: "2026-12-07T00:00:00.000Z" }]);
  assert.equal((await server.capability("localization.preferences.get")).body.context.timeZone, "UTC");
  assert.equal((await server.capability("copilot.time.resolve", { text: "x", timeZone: "Mars/Olympus" })).status, 400);

  // An outside assistant starts the task over MCP. The model tries to act at once: refused, and it asks instead.
  // The model guesses a day: its call carries the date, and is refused.
  await script([
    { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: `The review on ${mention.candidates![0].value.date}.` } }] },
    { text: "Which do you mean?" },
  ]);
  const first = await server.tool<Run>("copilot_run_start", { prompt: `Summarize the plan for the review ${words}.` });
  assert.deepEqual([first.time?.frame.timeZone, first.time?.frame.week.firstDay, first.time?.mentions[0].state], ["UTC", firstDay, "ambiguous"]);
  const held = await until(server, first.id, ended);
  assert.equal(held.steps[0].outcome, "refused");
  assert.match(held.steps[0].reason!, new RegExp(`Nothing that changes anything runs until the person says what they meant by "${words}"`));
  const system = String((await asked())[0].messages[0].content);
  assert.match(system, new RegExp(`"${words}" is ambiguous`));
  assert.match(system, /Give tools dates and times as typed values/);

  // The person answers in the next turn with the date; the task waits on their yes for a step that leaves the workspace.
  const chosen = mention.candidates![1].value.date!;
  await script([
    { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: `The review on ${chosen}.` } }] },
    { text: "Done." },
  ]);
  const second = await server.tool<Run>("copilot_run_start", { prompt: `I mean ${chosen}.`, session: first.session });
  assert.deepEqual(second.time?.mentions.map((entry) => [entry.state, entry.value?.date]), [["resolved", chosen]]);
  const waiting = await until(server, second.id, (view) => view.state === "waiting");
  // Meanwhile the person moves to another zone and the organization forbids steps that leave the workspace.
  await server.capability("localization.preferences.update", { changes: { timeZone: { value: "Asia/Tokyo", expectedVersion: 1 } } });
  assert.equal((await server.capability("admin.setting.change", { key: "copilot.agentExternalActions", value: "forbidden", expectedVersion: 0 })).status, 200);
  await server.capability("workspace.request.decide", { id: waiting.ask!.id, decision: "approve" });
  const resumed = await until(server, second.id, ended);
  // The old context never stands in for current permissions: the step is refused by the rule as it is now.
  assert.equal(resumed.steps[0].outcome, "refused");
  assert.match(resumed.steps[0].reason!, /copilot\.agentExternalActions/);
  // And the task still reads its own words as they were meant when it started.
  assert.deepEqual([resumed.time?.frame.timeZone, resumed.time?.mentions[0].value?.date], ["UTC", chosen]);
  const later = await server.capability("copilot.time.resolve", { text: "today" });
  assert.equal(later.body.frame.timeZone, "Asia/Tokyo");

  // A business calendar the caller cannot read is not used, and the task says so.
  assert.equal((await server.capability("copilot.run.start", { prompt: "In 3 working days.", businessCalendar: { id: "none-such" } })).status, 404);
});
