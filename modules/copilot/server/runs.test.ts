import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { TaskView } from "@open-workspace/core/task";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ProfileInEffect, RunEvent } from "@open-workspace/copilot-contracts";
import { defaultAgentPolicy } from "@open-workspace/server-core/agents";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { createRegistry, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { memoryIdempotency } from "@open-workspace/server-core/idempotency";
import type { AgentProvider, AgentRun } from "./agent.ts";
import { copilotCapabilities } from "./capabilities.ts";
import type { Contexts } from "./context.ts";
import { createReadAloud } from "./speech.ts";
import { memoryCopilot } from "./memory.ts";
import type { Profiles } from "./profile.ts";
import { createAgents } from "./workspace-agent.ts";
import { createPolicy, policySettings } from "./policy.ts";
import { createRuns } from "./runs.ts";
import { serverSkills } from "@open-workspace/server-core/server-skills";
import { createTimeService, fixedClock } from "@open-workspace/intl/time";

/*
 * Runs with a provider of the test's own: what is kept, what a stopped process leaves, a run that cannot start, and
 * the events a page follows (COP-12).
 */

const ada: ExecutionContext = { workspace: "default", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1" };
const grace: ExecutionContext = { ...ada, actor: { id: "grace", name: "Grace", kind: "person" } };
const item = { source: "default" as const };
const profile: ProfileInEffect = {
  version: "p1", items: { name: item, language: item, style: { value: "balanced", source: "default" }, instructions: item },
  organization: { protocol: 1, scope: "organization", version: "0", owner: "default" }, person: { protocol: 1, scope: "person", version: "0", owner: "ada" },
};
const registry = (entries: Partial<CatalogEntry>[] = []) => ({
  agentDecision: defaultAgentPolicy.decide, catalog: async () => entries as CatalogEntry[], execute: async () => ({ ok: true }), register() {}, definitions: () => [],
}) as unknown as CapabilityRegistry;
const contexts = { resolve: async () => { throw new Error("not used"); }, revisionOf: async () => undefined } as unknown as Contexts;
const profiles = { inEffect: async () => profile } as unknown as Profiles;

function scripted(answer: (hooks: Parameters<AgentProvider["start"]>[2]) => Promise<{ answer: string; state: "done" | "failed" | "cancelled"; error?: string }>, fail = false): AgentProvider {
  return {
    id: "test", supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
    start(_task, _tools, hooks): AgentRun {
      if (fail) throw new Error("The provider could not start.");
      let abort = () => {};
      const stopped = new Promise<{ answer: string; state: "cancelled" }>((resolve) => { abort = () => resolve({ answer: "", state: "cancelled" }); });
      return { steer() {}, abort: () => abort(), done: Promise.race([answer(hooks), stopped]) };
    },
  };
}
const settings = async () => ({ maxTurns: 10, retentionDays: 548 });

test("a run says what it does in numbered events, is kept, and is its person's alone", async () => {
  const repository = memoryCopilot();
  const runs = createRuns({
    repository, registry: registry(), contexts, profiles, settings,
    provider: scripted(async (hooks) => {
      hooks.event({ type: "text.delta", message: "m1", delta: "Hello " });
      hooks.event({ type: "text.delta", message: "m1", delta: "Ada." });
      hooks.event({ type: "text.done", message: "m1", text: "Hello Ada." });
      return { answer: "Hello Ada.", state: "done" };
    }),
  });
  const started = await runs.start({ prompt: "Hi" }, ada);
  const seen: RunEvent[] = [];
  for await (const event of runs.follow(started.id, 0, ada, new AbortController().signal)) seen.push(event);
  assert.deepEqual(seen.map((event) => [event.seq, event.type]), [[1, "run.started"], [2, "text.delta"], [3, "text.delta"], [4, "text.done"], [5, "run.finished"]]);
  const kept = await repository.run("default", started.id);
  assert.deepEqual([kept?.state, kept?.answer, kept?.profileVersion, kept?.provider], ["done", "Hello Ada.", "p1", "test"]);
  assert.deepEqual((await runs.events(started.id, 3, ada)).events.map((event) => event.type), ["text.done", "run.finished"]);
  await assert.rejects(runs.read(started.id, grace), /no such run/);
  assert.deepEqual(await runs.sessions(grace, 10), []);
  // The conversation can be named by a caller that has none by that name, as an AG-UI thread is.
  const named = await runs.start({ prompt: "Again", session: "thread-0001" }, ada);
  assert.equal(named.session, "thread-0001");
  await assert.rejects(runs.start({ prompt: "Mine?", session: "thread-0001" }, grace), /no such conversation/);
  await assert.rejects(runs.start({ prompt: "Bad", session: "a b" }, ada), /8 to 100 letters/);
  runs.close();
});

test("a spoken prompt runs as a typed one and is kept as spoken; a typed one is left unmarked; speaking during a run steers it (VOI-020, VOI-021)", async () => {
  const repository = memoryCopilot();
  const steered: string[] = [];
  const tasks: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const runs = createRuns({
    repository, registry: registry(), contexts, profiles, settings,
    events: { publish: async (_context: ExecutionContext, type: string, data: Record<string, unknown>) => { published.push({ type, data }); } } as never,
    provider: {
      id: "test", supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
      start(task): AgentRun {
        tasks.push(task.prompt);
        return { steer: (text) => { steered.push(text); }, abort() {}, done: held.then(() => ({ answer: "Done.", state: "done" as const })) };
      },
    },
  });
  const said = await runs.start({ prompt: "  Sum column B  ", input: "voice" }, ada);
  assert.deepEqual([said.prompt, said.input, said.state], ["Sum column B", "voice", "running"]);
  assert.deepEqual(tasks, ["Sum column B"], "the provider is given the words, as for a typed prompt");
  assert.equal((await repository.run("default", said.id))?.input, "voice");
  assert.deepEqual(published.map(({ type, data }) => [type, data.input]), [["copilot.run.started", "voice"]]);

  // Speaking while it works: taken in at the next step, the run neither stopped nor started again.
  const during = await runs.steer(said.id, " Use column C ", ada, "voice");
  assert.deepEqual([during.id, during.state], [said.id, "running"]);
  await runs.steer(said.id, "And round it.", ada);
  assert.deepEqual(steered, ["Use column C", "And round it."]);
  const events = (await runs.events(said.id, 0, ada)).events;
  assert.deepEqual(events.map((event) => event.type === "run.started" || event.type === "steered" ? [event.type, event.input] : [event.type]),
    [["run.started", "voice"], ["steered", "voice"], ["steered", undefined]]);
  release();
  for await (const _event of runs.follow(said.id, 0, ada, new AbortController().signal)) { /* until it ends */ }
  assert.deepEqual((await runs.session(said.session, ada)).turns.map((turn) => [turn.state, turn.input]), [["done", "voice"]]);

  for (const input of [undefined, "text"] as const) {
    const typed = await runs.start({ prompt: "Typed", ...(input ? { input } : {}) }, ada);
    assert.equal("input" in typed, false, "a typed prompt carries no mark");
    assert.equal("input" in (await repository.run("default", typed.id))!, false);
    assert.equal("input" in (await runs.events(typed.id, 0, ada)).events[0], false);
    assert.equal("input" in published.at(-1)!.data, false);
  }
  runs.close();
});

test("a run that cannot start ends as failed with the reason", async () => {
  const repository = memoryCopilot();
  const broken = createRuns({ repository, registry: registry(), contexts, profiles, settings, provider: scripted(async () => ({ answer: "", state: "done" }), true) });
  const failed = await broken.start({ prompt: "Hi" }, ada);
  assert.equal((await broken.read(failed.id, ada)).state, "failed");
  assert.equal((await broken.read(failed.id, ada)).error, "The provider could not start.");

  broken.close();
});

test("startup preserves a worker's live mention, reconciles a cancelled task, and keeps the worker's answer readable only with source access", async () => {
  const repository = memoryCopilot();
  const config = memoryConfig();
  const configuration = createConfiguration({ definitions: policySettings, repository: config, secrets: sealedSecrets(config, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const agents = createAgents({ repository, configuration, policy: createPolicy(configuration, () => "none") });
  const mention = { task: "read-notes-task", connector: "notes", prompt: "Read the notes", operations: ["read"] };
  const allowed = { channels: ["mcp"] as CatalogEntry["channels"], availability: { state: "ready" as const } };
  const catalog = registry([{ id: "automation.connection.operations", ...allowed }, { id: "automation.connection.read", ...allowed, effect: "none" }]);
  let readable = true;
  catalog.execute = async (id, input, context) => {
    if (id === mentionTaskCapabilities.get) return { id: (input as { id: string }).id, state: "running", ...(readable && { author: context.actor.id }) };
    if (id === "automation.connector.list") return { connectors: [{ id: "notes", kind: "mcp", enabled: true, places: ["chat"] }] };
    if (id === "automation.connection.operations") return [{ connector: "notes", connectorName: "Notes", connection: "mine", kind: "personal", operation: "read", reads: true }];
    assert.equal(id, "automation.connection.read");
    return { text: "Minutes" };
  };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const queueRow: TaskView = { id: mention.task, workspace: ada.workspace, actor: ada.actor, kind: "automation.mentiontask.run", queue: "automation",
    state: "running", priority: "interactive", attempts: 1, maxAttempts: 3, createdAt: 1 };
  const cancelled = { ...queueRow, id: "cancelled-task", state: "cancelled" as const, endedAt: 2 };
  const options = { repository, contexts, profiles, settings, registry: catalog, agents, taskModel: async () => ({ state: "ready" as const }),
    tasks: { get: async (id: string) => id === mention.task ? queueRow : id === cancelled.id ? cancelled : undefined } };
  const worker = createRuns({ ...options, provider: {
    ...scripted(async () => ({ answer: "", state: "done" })),
    start(_task, tools, hooks) {
      return { steer() {}, abort: release, done: (async () => {
        await held;
        const tool = tools[0];
        assert.equal((await hooks.before({ id: "read", tool, input: {} })).allow, true);
        const read = await tool.execute("read", {}, AbortSignal.timeout(5000));
        assert.equal(read.isError, false);
        return { state: "done" as const, answer: read.text };
      })() };
    },
  } });
  const running = await worker.start({ prompt: mention.prompt }, ada, mention);
  const kept = (await repository.run(ada.workspace, running.id))!;
  const session = (await repository.session(ada.workspace, kept.session))!;
  const abandoned = { ...session, id: "mention-cancelled" };
  await repository.putSession(abandoned);
  await repository.putRun({ ...kept, session: abandoned.id, id: cancelled.id });
  const api = createRuns({ ...options, provider: scripted(async () => assert.fail("Recovery and replay must not start a provider")) });
  assert.equal(await api.recover(), 1);
  assert.equal((await repository.run(ada.workspace, cancelled.id))?.state, "cancelled");
  assert.equal((await api.read(mention.task, ada)).state, "running");
  const stream = worker.follow(mention.task, 0, ada, AbortSignal.timeout(5000))[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, "run.started");
  release();
  for await (const event of worker.follow(mention.task, 0, ada, AbortSignal.timeout(5000))) if (event.type === "run.finished") break;
  const replayed = await api.start({ prompt: mention.prompt }, ada, mention);
  assert.equal(replayed.answer, JSON.stringify({ text: "Minutes" }));
  assert.equal(replayed.state, "done");
  const unused = async () => assert.fail("Reading a saved result must not call a model");
  const models = { available: async () => ({ state: "ready" as const }), generate: unused, embed: unused, translate: unused, speak: unused, transcribe: unused, streamTranscribe: unused };
  const commands = createRegistry({ idempotency: memoryIdempotency() });
  commands.register(copilotCapabilities({ runs: api, contexts, profiles, models, readAloud: createReadAloud({ runs: api, models, configuration }) }));
  const cancel = () => commands.execute("copilot.run.cancel", { id: mention.task }, { ...ada, idempotencyKey: "cancel-read-notes" });
  assert.deepEqual(await cancel(), await api.read(mention.task, ada));
  assert.deepEqual(await cancel(), await api.read(mention.task, ada));
  const voice = createReadAloud({ runs: api, configuration, models: { ...models, speak: async () => {
    readable = false;
    return { bytes: Uint8Array.of(1), characters: 5, mediaType: "audio/mpeg", complete: true };
  } } });
  await assert.rejects(voice.speak(mention.task, ada), /no longer have access/);
  await assert.rejects(cancel(), /no longer have access/);
  const denied = { ...mention, task: "denied-task" };
  await assert.rejects(api.start({ prompt: denied.prompt }, ada, denied), /no longer have access/);
  assert.equal(await repository.run(ada.workspace, denied.task), undefined);
  await assert.rejects(stream.next(), /no longer have access/);
  await assert.rejects(api.read(mention.task, ada), /no longer have access/);
  await assert.rejects(api.events(mention.task, 0, ada), /no longer have access/);
  await assert.rejects(api.session(kept.session, ada), /no longer have access/);
  assert.deepEqual(await api.sessions(ada, 10), []);
  await repository.putSession({ ...session, id: "conversation-before-mentions", title: "Earlier conversation", updatedAt: 1 });
  assert.deepEqual((await api.sessions(ada, 1)).map(entry => entry.title), ["Earlier conversation"]);
  worker.close();
  api.close();
});

test("a page that stops following stops nothing; cancelling does, and declines the question the run waits on", async () => {
  const repository = memoryCopilot();
  let asked: Promise<unknown> | undefined;
  const tool = { name: "drive_file_trash", capability: "drive.file.trash", description: "Moves a file to Trash.", input: { type: "object" as const }, effect: "destructive" as const, execute: async () => ({ text: "{}", isError: false }) };
  const runs = createRuns({
    repository, contexts, profiles, settings,
    registry: registry([{ id: "drive.file.trash", module: "drive", channels: ["mcp"], availability: { state: "ready" }, effect: "destructive", kind: "command", description: tool.description, input: tool.input }]),
    provider: scripted(async (hooks) => {
      hooks.event({ type: "tool.started", call: "c1", tool, input: { id: "f1" } });
      asked = hooks.before({ id: "c1", tool, input: { id: "f1" } });
      const answer = await asked as { allow: boolean; reason?: string };
      hooks.event({ type: "tool.ended", call: "c1", tool, isError: !answer.allow, text: answer.reason ?? "{}" });
      return { answer: "", state: "done" };
    }),
  });
  const started = await runs.start({ prompt: "Trash it" }, ada);
  const page = new AbortController();
  const following = (async () => { for await (const event of runs.follow(started.id, 0, ada, page.signal)) if (event.type === "ask") page.abort(); })();
  await following;
  assert.equal((await runs.read(started.id, ada)).state, "waiting", "the page went away and the run still waits");
  const stopped = await runs.cancel(started.id, ada);
  assert.equal(stopped.state, "cancelled");
  assert.deepEqual(await asked, { allow: false, outcome: "declined", reason: "The run was stopped." });
  assert.equal((await repository.run("default", started.id))?.steps[0].outcome, "declined");
});

test("confirming a change validates the current target revision and a failed read keeps its earlier revision", async () => {
  let revision = 4;
  const ref = { workspace: ada.workspace, type: "drive.file", id: "budget" };
  const surface = { schemaVersion: 1 as const, workspaceId: ada.workspace, moduleId: "office", contextId: "budget-view", surfaceId: "sheet", providerId: "office.sheet", resources: [ref], capturedAt: Date.now() };
  const tool = { name: "archive", capability: "fixture.archive", description: "Archives the resource.", effect: "destructive" as const, input: { type: "object" as const }, execute: async () => ({ text: "", isError: false }) };
  const read = { ...tool, name: "read", capability: "fixture.read", effect: "none" as const };
  const args = { id: ref.id };
  const results: string[] = [];
  const runs = createRuns({
    repository: memoryCopilot(), registry: registry(), profiles, settings,
    contexts: {
      resolve: async () => ({ ...surface, sight: "content", resources: [{ ref, revision, may: { read: true, edit: true } }], refused: [], contentRefs: [], note: "" }),
      revisionOf: async () => revision,
    },
    provider: scripted(async (hooks) => {
      const answer = await hooks.before({ id: "confirm", tool, input: args });
      results.push(answer.allow ? "allowed" : answer.outcome);
      const call = { id: "read", tool: read, input: args };
      assert.equal((await hooks.before(call)).allow, true);
      await hooks.after(call, { isError: true, text: "The read failed." });
      const next = await hooks.before({ id: "retry", tool, input: args });
      results.push(next.allow ? "allowed" : next.outcome);
      return { answer: "", state: "done" };
    }),
  });
  const run = await runs.start({ prompt: "Archive the sheet.", context: surface }, ada);
  for await (const event of runs.follow(run.id, 0, ada, new AbortController().signal)) {
    if (event.type === "ask") {
      revision++;
      await runs.answer(run.id, event.ask.id, true, ada);
    }
  }
  assert.deepEqual(results, ["conflict", "conflict"]);
});

test("a delegated tool uses its current grant role and scopes", async () => {
  let observed: ExecutionContext | undefined;
  const scoped = registry([{ id: "fixture.read", module: "fixture", channels: ["mcp"], effect: "none", availability: { state: "ready" } }]);
  scoped.execute = async (_id, _input, context) => { observed = context; return {}; };
  const via = { grant: "grant", client: "client", name: "Writing companion" };
  const provider: AgentProvider = {
    ...scripted(async () => ({ state: "done", answer: "" })),
    start(_task, tools, hooks) {
      const done = (async () => {
        const tool = tools[0];
        const gate = await hooks.before({ id: "read", tool, input: {} });
        if (gate.allow) await tool.execute("read", {}, new AbortController().signal);
        return { state: "done" as const, answer: "" };
      })();
      return { done, steer() {}, abort() {} };
    },
  };
  const runs = createRuns({ repository: memoryCopilot(), contexts, profiles, settings, registry: scoped, provider,
    delegation: async () => ({ kind: "person", user: ada.actor, scopes: ["read"], via, workspace: { id: ada.workspace, name: "Home", role: "member" } }),
  });
  const context: ExecutionContext = { ...ada, role: "owner", scopes: ["read", "write"], delegation: via };
  const run = await runs.start({ prompt: "Read the draft." }, context);
  for await (const event of runs.follow(run.id, 0, context, new AbortController().signal)) if (event.type === "run.finished") break;
  assert.equal(observed?.role, "member");
  assert.deepEqual(observed?.scopes, ["read"]);
  assert.equal(observed?.delegation?.grant, via.grant);
});

test("past the most tools a request takes, a tool the person named by a word of it is not the one cut", async () => {
  const entry = (id: string, module: string): Partial<CatalogEntry> => ({
    id, module, description: "Does something.", input: { type: "object" }, effect: "none", channels: ["mcp"], availability: { state: "ready" },
  });
  // 140 tools of other modules come first in the catalog, and the one asked for comes last.
  const entries = [...Array.from({ length: 140 }, (_, index) => entry(`other${index}.thing.list`, `other${index}`)), entry("fixture.text.summarize", "fixture")];
  const offered: string[][] = [];
  const runs = createRuns({
    repository: memoryCopilot(), registry: registry(entries), contexts, profiles, settings,
    provider: {
      ...scripted(async () => ({ answer: "Done.", state: "done" })),
      start(task, tools, hooks) { offered.push(tools.map((tool) => tool.capability)); return scripted(async () => ({ answer: "Done.", state: "done" })).start(task, tools, hooks); },
    },
  });
  for (const prompt of ["Summarize the notes with the summary service.", "List my things."]) {
    const started = await runs.start({ prompt }, ada);
    for await (const _event of runs.follow(started.id, 0, ada, new AbortController().signal)) { /* to its end */ }
  }
  assert.equal(offered[0].length, 128);
  assert.ok(offered[0].includes("fixture.text.summarize"), "a word of its name was asked for");
  assert.ok(!offered[1].includes("fixture.text.summarize"), "nothing named it, and it is past the limit");
  runs.close();
});

test("a run reads its prompt's times in a frame fixed at its start; an ambiguous one holds every change until the person says which (G8, GAT-28)", async () => {
  // Sunday 29 November 2026, noon in New York; Ada's weeks start on Sunday.
  const clock = fixedClock("2026-11-29T17:00:00Z");
  const time = createTimeService({ clock });
  const ny: ExecutionContext = {
    ...ada, localization: {
      schemaVersion: 1, uiLocale: "en-US", formatLocale: "en-US", timeZone: "America/New_York", calendar: "gregory", numberingSystem: "latn", hourCycle: "h12",
      firstDayOfWeek: 7, minimalDaysInFirstWeek: 1, direction: "ltr", configRevision: "3", catalogRevision: "bundled",
    },
  };
  const invite = { name: "invite", capability: "fixture.invite", description: "Sends an invitation.", effect: "write" as const, input: { type: "object" as const }, execute: async () => ({ text: "", isError: false }) };
  const look = { ...invite, name: "look", capability: "fixture.look", effect: "none" as const };
  const outcomes: string[] = [];
  const systems: string[] = [];
  let release = () => {};
  const steered = new Promise<void>((resolve) => { release = resolve; });
  const repository = memoryCopilot();
  const runs = createRuns({
    repository, registry: registry(), contexts, profiles, settings, time,
    provider: {
      id: "test", supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
      start(task, _tools, hooks): AgentRun {
        systems.push(task.system);
        const done = (async () => {
          const before = await hooks.before({ id: "c1", tool: invite, input: { day: "2026-11-30" } });
          outcomes.push(before.allow ? "allowed" : `${before.outcome}: ${before.reason}`);
          outcomes.push((await hooks.before({ id: "c2", tool: look, input: {} })).allow ? "read allowed" : "read refused");
          // A change that names no day decides nothing about what the person meant.
          outcomes.push((await hooks.before({ id: "c2b", tool: invite, input: { note: "Agenda attached" } })).allow ? "undated allowed" : "undated refused");
          await steered;
          const after = await hooks.before({ id: "c3", tool: invite, input: { day: "2026-12-07" } });
          outcomes.push(after.allow ? "allowed" : `${after.outcome}`);
          return { answer: "Invited.", state: "done" as const };
        })();
        return { steer() {}, abort() {}, done };
      },
    },
  });
  const run = await runs.start({ prompt: "Invite the team next Monday at 10:00." }, ny);
  assert.deepEqual([run.time?.frame.timeZone, run.time?.frame.week.firstDay, run.time?.frame.today, run.time?.mentions.map((entry) => [entry.text, entry.state])],
    ["America/New_York", 7, "2026-11-29", [["next Monday at 10:00", "ambiguous"]]]);
  assert.match(systems[0], /"next Monday at 10:00" is ambiguous/);
  assert.match(systems[0], /Weeks start on Sunday/);
  // A day later the person answers; the run still reads its prompt as it was said on Sunday.
  clock.advance(24 * 60 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await runs.steer(run.id, "The one on December 7.", ny);
  release();
  for await (const _event of runs.follow(run.id, 0, ny, new AbortController().signal)) { /* until it ends */ }
  assert.match(outcomes[0], /^refused: Nothing that changes anything runs until the person says what they meant by "next Monday at 10:00"/);
  assert.deepEqual(outcomes.slice(1), ["read allowed", "undated allowed", "allowed"]);
  const kept = await repository.run("default", run.id);
  assert.deepEqual([kept?.time?.frame.today, kept?.time?.mentions[0].state, kept?.time?.mentions[0].value],
    ["2026-11-29", "clarified", { kind: "dateTime", local: "2026-12-07T10:00:00", timeZone: "America/New_York", instant: "2026-12-07T15:00:00.000Z" }]);

  // A task names its own zone and language for itself; the person's settings stay as they are. It is Monday evening in
  // New York and already Tuesday in Tokyo, so tomorrow there is Wednesday.
  const named = await runs.start({ prompt: "What is on tomorrow?", session: run.session, timeZone: "Asia/Tokyo", language: "de-DE" }, ny);
  assert.deepEqual([named.time?.frame.timeZone, named.time?.frame.sources, named.time?.mentions[0].value],
    ["Asia/Tokyo", { timeZone: "task", week: "settings", language: "task" }, { kind: "date", date: "2026-12-02" }]);
  assert.match(systems.at(-1)!, /Answer in the language de-DE: this task asked for it\./);
  runs.close();
});

test("an administrator's agent is offered the runbooks for administration and reads one that fits; a member's is never told of them (X9)", async () => {
  // The server's registry with the skills its parts add, as the server makes it.
  const skills = serverSkills("1.0.0");
  skills.add("mcp", new URL("../../../protocols/mcp/skills/", import.meta.url));
  skills.add("slack", new URL("../../../connectors/slack/skills/", import.meta.url));
  skills.add("models", new URL("../../models/skills/", import.meta.url));
  const systems: string[] = [];
  const runs = createRuns({
    repository: memoryCopilot(), registry: registry(), contexts, profiles, settings, serverSkills: skills,
    provider: { ...scripted(async () => ({ answer: "Done.", state: "done" })), start(task, tools, hooks) { systems.push(task.system); return scripted(async () => ({ answer: "Done.", state: "done" })).start(task, tools, hooks); } },
  });
  const finish = async (run: { id: string }, as: ExecutionContext) => { for await (const _event of runs.follow(run.id, 0, as, new AbortController().signal)) { /* until it ends */ } };
  const owner: ExecutionContext = { ...grace, role: "owner" };

  await finish(await runs.start({ prompt: "Help me set up Slack for the company" }, owner), owner);
  const administering = systems.pop()!;
  assert.match(administering, /<server-skills>\n- admin-models: [^\n]+\n- admin-slack: Setting up Slack[^\n]+\n- admin-voice: [^\n]+\n- core: [\s\S]*<\/server-skills>/);
  // Its line fits what was asked, so it is given in full, with the capabilities named as the run's tools.
  assert.match(administering, /<server-skill name="admin-slack">[\s\S]*Never ask for a secret[\s\S]*`identity_platform_installation_create`[\s\S]*<\/server-skill>/);
  assert.doesNotMatch(administering, /<server-skill name="admin-models">/);
  // Named with @, a runbook is read in full though no word of it was asked.
  await finish(await runs.start({ prompt: "Follow @admin-models please" }, owner), owner);
  assert.match(systems.pop()!, /<server-skill name="admin-models">/);

  await finish(await runs.start({ prompt: "Help me set up Slack for the company, @admin-slack" }, ada), ada);
  const member = systems.pop()!;
  assert.match(member, /- core: /);
  assert.doesNotMatch(member, /admin-slack|admin-models|identity_platform_installation/);
  runs.close();
});

test("a mention whose speaker the platform does not prove asks before each change and each read that leaves, and nothing else (section 11 items 27, 28)", async () => {
  const config = memoryConfig();
  const configuration = createConfiguration({ definitions: policySettings, repository: config, secrets: sealedSecrets(config, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const tool = (capability: string, effect: "none" | "write", openWorld = false) => ({
    name: capability.replaceAll(".", "_"), capability, description: capability + ".", input: { type: "object" as const }, effect, ...(openWorld && { openWorld }),
    execute: async () => ({ text: "{}", isError: false }),
  });
  const read = tool("drive.file.list", "none"), outside = tool("automation.connection.read", "none", true);
  const write = tool("drive.file.share", "write"), forbidden = tool("drive.file.forbidden", "write");
  const asked: { capability: string; input: unknown }[] = [];
  async function run(mention: Parameters<ReturnType<typeof createRuns>["start"]>[2]) {
    const repository = memoryCopilot();
    const decisions: Record<string, unknown> = {};
    const runs = createRuns({
      repository, contexts, profiles, settings, agents: createAgents({ repository, configuration, policy: createPolicy(configuration, () => "none") }),
      taskModel: async () => ({ state: "ready" }),
      registry: {
        // Ada's own rules allow all of these but the one a rule forbids.
        agentDecision: async (_context: ExecutionContext, { id }: { id: string }) => id === forbidden.capability
          ? { decision: "forbidden", rule: { key: "test", level: "organization" }, because: "A rule forbids it." }
          : { decision: "allowed", rule: { key: "test", level: "default" }, because: "" },
        catalog: async () => [], execute: async (id: string, input: { id?: string }) => id === mentionTaskCapabilities.get ? { id: input.id, author: "ada", state: "running" } : { ok: true },
        register() {}, definitions: () => [],
      } as unknown as CapabilityRegistry,
      provider: scripted(async (hooks) => {
        for (const [call, each, input] of [["c1", read, { folder: "f" }], ["c2", outside, { operation: "lookup" }], ["c3", write, { id: "f1", email: "chen@example.com" }], ["c4", forbidden, {}]] as const) {
          decisions[each.capability] = await hooks.before({ id: call, tool: each, input });
        }
        return { answer: "Done.", state: "done" };
      }),
    });
    const started = await runs.start({ prompt: "Share the plan" }, ada, mention);
    for await (const event of runs.follow(started.id, 0, ada, AbortSignal.timeout(5000))) {
      if (event.type !== "ask") continue;
      asked.push({ capability: event.ask.capability, input: event.ask.input });
      await runs.answer(started.id, event.ask.id, true, ada);
    }
    runs.close();
    return decisions;
  }
  const confirming = await run({ task: "t-unsigned", prompt: "Share the plan", tools: "own", confirmChanges: true });
  // A read inside the workspace is not asked; a read that leaves it and a change are, with what they would be done with.
  assert.deepEqual(asked, [{ capability: outside.capability, input: { operation: "lookup" } }, { capability: write.capability, input: { id: "f1", email: "chen@example.com" } }]);
  assert.deepEqual([confirming[read.capability], confirming[outside.capability], confirming[write.capability]], [{ allow: true }, { allow: true }, { allow: true }]);
  // A rule that forbids still forbids: it is not turned into a question.
  assert.deepEqual(confirming[forbidden.capability], { allow: false, outcome: "refused", reason: "A rule forbids it." });
  // The same person's own run without the flag, from a platform that signs who spoke, asks nothing her rules allow.
  asked.length = 0;
  const signed = await run({ task: "t-signed", prompt: "Share the plan", tools: "own" });
  assert.deepEqual(asked, []);
  assert.deepEqual([signed[read.capability], signed[outside.capability], signed[write.capability]], [{ allow: true }, { allow: true }, { allow: true }]);
});
