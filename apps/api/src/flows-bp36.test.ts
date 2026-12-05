import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createTimeService, epochMilliseconds, fixedClock, flowDslVersion, type FlowDocument, type FlowRunView, type FlowView,
} from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

interface FlowExportView { id: string; name: string; revision: number; format: "yaml" | "json"; mediaType: string; content: string; definition: FlowDocument }
interface FlowImportResult { flow: FlowView; findings: { severity: string; code: string; message: string; fix: string; pointer?: string }[] }
interface ScheduledActionView {
  id: string; name: string; prompt: string; tools: string[]; enabled: boolean; cron?: string; timeZone?: string;
  next?: { occurrence: string; at: string }; lastRun?: { id: string; state: string; at: number }; draftRevision: number;
}
interface ScheduledActionList { actions: ScheduledActionView[]; activeCount: number; limit: number; availability: { state: string; reason?: string } }

/*
 * BP36 Flows parity (FLW-BP-001, FLW-BP-002; FLW-BP-AT-01, FLW-BP-AT-02) over HTTP and MCP on BOTH SQLite and
 * PostgreSQL:
 *
 * - Studio workflow authoring limits (branchesPerFlow, nesting depth, stepsPerRun), Open Workflow DSL 1.0 YAML/JSON
 *   export and import (refusing unsupported calls/tasks naming every fault), and zoned schedule activation.
 * - Scheduled assistant actions (copilot.schedule.list / copilot.schedule.create): graceful disabled state without a
 *   model, injectable clock firing across a DST boundary in America/New_York, MCP draft-only invariant (FLW-042),
 *   organization agent policy enforcement (decision 0042), per-person active scheduled actions limit
 *   (automation.activeScheduledActionsPerPerson), pause/resume/delete, and run history visibility.
 */

const KEY = "stub-key-for-tests";
const NEW_YORK = "America/New_York";
const MODULES = "files,drive,office,admin,organization,authorization,localization,calendar,todos,models,modelsfixture,automation,flowsfixture,copilot,bp36clock";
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
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }),
  });

const answer = (value: object, closing = "Done.") => [{ toolCalls: [{ name: "give_answer", arguments: value }] }, { text: closing }];

function branchNode(name: string, inner: Record<string, unknown>[] = []): Record<string, unknown> {
  return {
    [name]: {
      do: [
        { [`${name}Condition`]: { switch: [{ [`${name}Yes`]: { when: "${ true }", then: `${name}Yes` } }, { [`${name}No`]: { then: `${name}No` } }] } },
        { [`${name}Yes`]: { do: inner, then: "exit", metadata: { label: "Yes" } } },
        { [`${name}No`]: { do: [], metadata: { label: "Otherwise" } } },
      ],
    },
  };
}

async function startWorld(t: TestContext, engine: "sqlite" | "postgres", startIso: string) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const clock = fixedClock(startIso);
  const nowMs = () => epochMilliseconds(clock.now());
  let tasks!: Tasks;
  const clockModule: ServerModule = {
    manifest: { id: "bp36clock", version: "0.0.0", platform: PLATFORM_API, testing: true, provides: [TIME], requires: [TASKS] },
    start(_context, services) {
      tasks = services.get(TASKS);
      services.provide(TIME, createTimeService({ clock }));
      return {};
    },
  };
  const server = await accountsServer(
    t,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_MODULES: MODULES,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    [...installed, clockModule],
    { clock: nowMs, taskClock: nowMs },
  );
  if (pg) t.after(() => pg.stop());

  const { capability, database, mcp } = server;
  await database.accounts.addAdministrator("ada@example.com", nowMs());
  const ada = await server.person("ada", "owner");
  await database.accounts.claimAdministrator("ada@example.com", "ada");

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers = ada): Promise<T> => {
    const result = await capability(id, input, who);
    assert.equal(result.status, 200, `${id}: ${JSON.stringify(result.body)}`);
    return result.body as T;
  };
  const tool = async <T = Record<string, unknown>>(name: string, args: object, headers: Headers = ada) => {
    const result = (await mcp("tools/call", { name, arguments: args }, headers)).body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined) { try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; } }
    return { value: value as T, isError: Boolean(result.isError), text: result.content[0].text };
  };
  const setOrgSetting = async (key: string, value: unknown) => {
    const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const version = list.find((entry) => entry.key === key)?.own?.version ?? 0;
    await ok("admin.setting.change", { key, expectedVersion: version, value }, ada);
  };
  const until = async <T>(read: () => Promise<T>, check: (value: T) => boolean, what: string, tries = 200): Promise<T> => {
    for (let attempt = 0; attempt < tries; attempt++) {
      await tasks.tick();
      const value = await read();
      if (check(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`never: ${what}`);
  };
  const connectModel = async () => {
    const made = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "BP36 Stand-in", address: stub.url, key: KEY }, ada);
    await ok("models.connection.test", { id: made.id }, ada);
    await ok("models.default.set", { kind: "chat", model: { connection: made.id, model: "gpt-4.1" } }, ada);
    await ok("models.default.set", { kind: "fast", model: { connection: made.id, model: "gpt-4.1-mini" } }, ada);
    await turnOnWithDefaults((id, input) => capability(id, input, ada), ["copilot.assistant", "copilot.agentWork", "automation.aiSteps", "automation.flowDrafts"]);
    return made.id;
  };
  return { server, clock, ok, tool, capability, setOrgSetting, until, connectModel, ada };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: FLW-BP-001 Studio workflow limits, Open Workflow YAML/JSON export & import over HTTP and MCP`, async (t) => {
    const at = await startWorld(t, engine, "2026-03-06T12:00:00.000Z");

    // 1. Create a valid zoned scheduled flow and export it as Open Workflow DSL 1.0 YAML (HTTP) and JSON (MCP).
    const definition: FlowDocument = {
      document: {
        dsl: flowDslVersion,
        namespace: "default",
        name: "weekday-check",
        version: "1.0.0",
        title: "Weekday check",
        metadata: { schedule: { timeZone: NEW_YORK, dst: { skipped: "shiftForward", repeated: "later" }, expired: "keep" } },
      },
      schedule: { cron: "0 9 * * 1-5" },
      do: [
        { listMessages: { call: "flowsfixture.chat.message.list:1@default", with: { space: "finance" }, export: { as: "${ $context + { listMessages: . } }" } } },
      ],
    };
    const created = await at.ok<FlowView>("automation.flow.create", { name: "Weekday check", definition });
    const exportedYaml = await at.ok<FlowExportView>("automation.flow.export", { id: created.id, format: "yaml" });
    assert.equal(exportedYaml.format, "yaml");
    assert.equal(exportedYaml.mediaType, "application/yaml");
    assert.match(exportedYaml.content, /dsl:\s*["']?1\.0\.0["']?/);
    assert.match(exportedYaml.content, /cron:\s*["']?0 9 \* \* 1-5["']?/);
    assert.match(exportedYaml.content, /America\/New_York/);

    const exportedJsonMcp = await at.tool<FlowExportView>("automation_flow_export", { id: created.id, format: "json" });
    assert.equal(exportedJsonMcp.isError, false, exportedJsonMcp.text);
    assert.equal(exportedJsonMcp.value.format, "json");
    assert.equal(exportedJsonMcp.value.mediaType, "application/json");
    assert.equal(JSON.parse(exportedJsonMcp.value.content).schedule.cron, "0 9 * * 1-5");

    // 2. Import the exported YAML back via MCP into a new inactive draft flow and verify the declared event.
    const importedMcp = await at.tool<FlowImportResult>("automation_flow_import", { content: exportedYaml.content, name: "Imported weekday check" });
    assert.equal(importedMcp.isError, false, importedMcp.text);
    assert.equal(importedMcp.value.flow.enabled, false);
    assert.equal(importedMcp.value.flow.name, "Imported weekday check");
    assert.deepEqual(importedMcp.value.findings.filter((f) => f.severity === "error"), []);
    const importedEvents = await at.ok<{ events: { type: string; subject?: string }[] }>("workspace.event.list", { types: ["automation.flow.imported"], limit: 20 });
    assert.ok(importedEvents.events.some((event) => event.subject === importedMcp.value.flow.id));

    // 3. Importing a document with an unknown capability is refused cleanly, naming the task at fault.
    const badYaml = [
      "document:",
      "  dsl: '1.0.0'",
      "  namespace: default",
      "  name: bad-import",
      "  version: '1.0.0'",
      "do:",
      "  - bogusStep:",
      "      call: nonexistent.capability.run:1@default",
      "      with: {}",
    ].join("\n");
    const badHttp = await at.capability("automation.flow.import", { content: badYaml, format: "yaml" }, at.ada);
    assert.equal(badHttp.status, 400);
    assert.match(String(badHttp.body.message), /nonexistent\.capability\.run/);
    assert.match(String(badHttp.body.message), /\/do\/0\/bogusStep\/call/);
    const badMcp = await at.tool("automation_flow_import", { content: badYaml, format: "yaml" });
    assert.equal(badMcp.isError, true);
    assert.match(badMcp.text, /nonexistent\.capability\.run/);

    // 3b. Import hardening: non-string header fields, prototype pollution keys, excessive raw depth, malformed expression, unknown listen event.
    const nonStringTitle = await at.capability("automation.flow.import", {
      content: JSON.stringify({ document: { dsl: "1.0.0", namespace: "default", name: "num-title", version: "1.0.0", title: 123 }, do: [] }),
      format: "json",
    }, at.ada);
    assert.equal(nonStringTitle.status, 400);
    assert.match(String(nonStringTitle.body.message), /document\.title must be a string/i);

    const protoKey = await at.capability("automation.flow.import", {
      content: '{"__proto__":{"polluted":true},"document":{"dsl":"1.0.0","namespace":"default","name":"p","version":"1.0.0"},"do":[]}',
      format: "json",
    }, at.ada);
    assert.equal(protoKey.status, 400);
    assert.match(String(protoKey.body.message), /forbidden property name \(__proto__\)/i);

    let deepObj: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 35; i++) deepObj = { nested: deepObj };
    const tooDeepRaw = await at.capability("automation.flow.import", {
      content: JSON.stringify({ document: { dsl: "1.0.0", namespace: "default", name: "raw-deep", version: "1.0.0", metadata: deepObj }, do: [] }),
      format: "json",
    }, at.ada);
    assert.equal(tooDeepRaw.status, 400);
    assert.match(String(tooDeepRaw.body.message), /maximum nesting depth of 32/i);

    const badExpr = await at.capability("automation.flow.import", {
      content: JSON.stringify({
        document: { dsl: "1.0.0", namespace: "default", name: "bad-expr", version: "1.0.0" },
        do: [{ check: { set: { x: "${ 1 + }" } } }],
      }),
      format: "json",
    }, at.ada);
    assert.equal(badExpr.status, 400);
    assert.match(String(badExpr.body.message), /cannot be imported/i);

    const badListen = await at.capability("automation.flow.import", {
      content: JSON.stringify({
        document: { dsl: "1.0.0", namespace: "default", name: "bad-listen", version: "1.0.0" },
        do: [{ waitFor: { listen: { to: { one: { with: { type: "nonexistent.event.happened" } } } } } }],
      }),
      format: "json",
    }, at.ada);
    assert.equal(badListen.status, 400);
    assert.match(String(badListen.body.message), /nonexistent\.event\.happened/);

    // 3c. Cross-user isolation: another member cannot export Ada's private flow.
    const grace = await at.server.person("grace", "member");
    const graceExport = await at.capability("automation.flow.export", { id: created.id, format: "yaml" }, grace);
    assert.ok([403, 404].includes(graceExport.status), `${graceExport.status}: ${JSON.stringify(graceExport.body)}`);

    // 4. Enforce Studio-equivalent branch & nesting limits cleanly with clear messages.
    await at.setOrgSetting("automation.branchesPerFlow", 2);
    const tooManyBranches: FlowDocument = {
      document: { dsl: flowDslVersion, namespace: "default", name: "many-branches", version: "1.0.0", title: "Many branches" },
      do: [branchNode("b1"), branchNode("b2"), branchNode("b3")] as FlowDocument["do"],
    };
    const branchFlow = await at.ok<FlowView>("automation.flow.create", { definition: tooManyBranches });
    const branchCheck = await at.ok<{ findings: { severity: string; code: string; message: string }[] }>("automation.flow.verify", { id: branchFlow.id, revision: branchFlow.draftRevision });
    assert.ok(branchCheck.findings.some((f) => f.severity === "error" && f.code === "too_many_branches"));
    const turnOnBlocked = await at.capability("automation.flow.turnon", { id: branchFlow.id, revision: branchFlow.draftRevision }, at.ada);
    assert.equal(turnOnBlocked.status, 412);
    assert.match(String(turnOnBlocked.body.message), /3 branches; your organization allows 2/);

    // Nesting 9 levels deep exceeds max depth (8).
    await at.setOrgSetting("automation.branchesPerFlow", 20);
    let nested: Record<string, unknown>[] = [];
    for (let level = 9; level >= 1; level--) nested = [branchNode(`nest${level}`, nested)];
    const deepFlow = await at.ok<FlowView>("automation.flow.create", {
      definition: { document: { dsl: flowDslVersion, namespace: "default", name: "deep", version: "1.0.0", title: "Deep" }, do: nested as FlowDocument["do"] },
    });
    const deepCheck = await at.ok<{ findings: { severity: string; code: string; message: string }[] }>("automation.flow.verify", { id: deepFlow.id, revision: deepFlow.draftRevision });
    assert.ok(deepCheck.findings.some((f) => f.severity === "error" && f.code === "nesting_too_deep"));
  });

  test(`${engine}: FLW-BP-002 Scheduled assistant actions via injectable clock, DST, agent policy, 10-action limit, HTTP and MCP`, async (t) => {
    const at = await startWorld(t, engine, "2026-03-06T12:00:00.000Z");

    // 1. Without a configured model, copilot.schedule.list reports unavailable and copilot.schedule.create refuses cleanly.
    const beforeModel = await at.ok<ScheduledActionList>("copilot.schedule.list", {});
    assert.notEqual(beforeModel.availability.state, "ready");
    assert.equal(beforeModel.limit, 10);
    const noModelCreate = await at.capability("copilot.schedule.create", { name: "Morning", prompt: "Summarize today", cron: "0 9 * * *" }, at.ada);
    assert.ok([403, 412, 503].includes(noModelCreate.status), `${noModelCreate.status}: ${JSON.stringify(noModelCreate.body)}`);
    assert.ok(noModelCreate.body.code === "not_enabled" || noModelCreate.body.code === "not_configured", JSON.stringify(noModelCreate.body));

    // 2. Connect stand-in model and turn on Copilot + Flows AI features.
    await at.connectModel();
    await at.ok("office.document.create", { kind: "doc", name: "Roadmap Q1", text: "Ship Flows parity" });

    // 3. MCP cannot activate a scheduled assistant action directly (FLW-042), only save an inactive draft.
    const mcpActivateRefused = await at.tool("copilot_schedule_create", {
      name: "MCP active attempt", prompt: "List my files", cron: "0 9 * * *", timeZone: NEW_YORK, enabled: true,
    });
    assert.equal(mcpActivateRefused.isError, true);
    assert.match(mcpActivateRefused.text, /enabled: false/i);

    const mcpDraft = await at.tool<ScheduledActionView>("copilot_schedule_create", {
      name: "MCP draft briefing", prompt: "List my Drive files", cron: "0 10 * * 1-5", timeZone: NEW_YORK, tools: ["drive.file.list"], enabled: false,
    });
    assert.equal(mcpDraft.isError, false, mcpDraft.text);
    assert.equal(mcpDraft.value.enabled, false);
    assert.equal(mcpDraft.value.timeZone, NEW_YORK);

    // 4. Create an active scheduled assistant action over HTTP in America/New_York across the March 8 DST jump.
    const morning = await at.ok<ScheduledActionView>("copilot.schedule.create", {
      name: "Morning briefing",
      prompt: "Summarize my Drive files and give two action items.",
      cron: "0 9 * * *",
      timeZone: NEW_YORK,
      dst: { skipped: "shiftForward", repeated: "earlier" },
      expired: "cancel",
      tools: ["drive.file.list"],
      enabled: true,
    });
    assert.equal(morning.enabled, true);
    assert.deepEqual(morning.next, { occurrence: "2026-03-06T09:00:00", at: "2026-03-06T14:00:00.000Z" });

    const listedMcp = await at.tool<ScheduledActionList>("copilot_schedule_list", {});
    assert.equal(listedMcp.isError, false, listedMcp.text);
    assert.equal(listedMcp.value.activeCount, 1);
    assert.equal(listedMcp.value.limit, 10);
    assert.equal(listedMcp.value.availability.state, "ready");
    assert.ok(listedMcp.value.actions.some((entry) => entry.id === morning.id && entry.enabled));

    // Cross-user isolation: another member cannot see Ada's personal scheduled assistant actions.
    const grace = await at.server.person("grace", "member");
    const graceScheduleList = await at.ok<ScheduledActionList>("copilot.schedule.list", {}, grace);
    assert.equal(graceScheduleList.actions.length, 0);
    assert.equal(graceScheduleList.activeCount, 0);

    // 5. Advance injectable clock to 09:00 EST (14:00Z) on March 6: scheduled assistant action fires and records output!
    await script(answer({ summary: "Roadmap Q1 is ready for review.", items: ["Review BP36", "Check schedule"] }));
    at.clock.set("2026-03-06T14:00:00.000Z");

    const runs1 = await at.until(
      () => at.ok<{ id: string; state: string; event?: string }[]>("automation.run.list", { format: "document", flow: morning.id }),
      (list) => list.length >= 1 && list[0].state === "done",
      "first scheduled assistant run done",
    );
    assert.equal(runs1.length, 1);
    assert.equal(runs1[0].state, "done");
    assert.equal(runs1[0].event, "schedule:2026-03-06T09:00:00");
    const detail1 = await at.ok<FlowRunView>("automation.run.get", { id: runs1[0].id });
    assert.deepEqual((detail1.steps[0].outputValue as { answer?: unknown })?.answer, {
      summary: "Roadmap Q1 is ready for review.",
      items: ["Review BP36", "Check schedule"],
    });

    // Advance across DST spring-forward (March 7 09:00 EST = 14:00Z, March 8 09:00 EDT = 13:00Z).
    await script(answer({ summary: "Saturday briefing", items: ["Rest"] }));
    at.clock.set("2026-03-07T14:00:00.000Z");
    await at.until(
      () => at.ok<{ id: string; state: string }[]>("automation.run.list", { format: "document", flow: morning.id }),
      (list) => list.length >= 2 && list.every((run) => run.state === "done"),
      "Saturday scheduled assistant run done",
    );
    const afterSat = await at.ok<FlowView>("automation.flow.get", { id: morning.id });
    assert.deepEqual(afterSat.schedule?.next, { occurrence: "2026-03-08T09:00:00", at: "2026-03-08T13:00:00.000Z" });

    await script(answer({ summary: "Sunday DST briefing", items: ["Verify DST"] }));
    at.clock.set("2026-03-08T13:00:00.000Z");
    const runs3 = await at.until(
      () => at.ok<{ id: string; state: string; event?: string }[]>("automation.run.list", { format: "document", flow: morning.id }),
      (list) => list.length >= 3 && list.every((run) => run.state === "done"),
      "Sunday DST scheduled assistant run done",
    );
    assert.equal(runs3.length, 3);
    assert.ok(runs3.every((run) => run.state === "done"));

    // 6. Enforce per-person active scheduled actions limit (configure to 2 for deterministic test).
    await at.setOrgSetting("automation.activeScheduledActionsPerPerson", 2);
    const second = await at.ok<ScheduledActionView>("copilot.schedule.create", {
      name: "Weekly check-in", prompt: "Draft weekly check-in", cron: "0 17 * * 5", timeZone: NEW_YORK, enabled: true,
    });
    assert.equal(second.enabled, true);

    const thirdRefused = await at.capability("copilot.schedule.create", {
      name: "Third action", prompt: "Should hit limit", cron: "0 8 * * *", timeZone: NEW_YORK, enabled: true,
    }, at.ada);
    assert.equal(thirdRefused.status, 412);
    assert.match(String(thirdRefused.body.message), /already have 2 active scheduled assistant actions/);

    // Pausing one frees a slot so the third can activate; deleting removes it cleanly.
    await at.ok("automation.flow.turnoff", { id: second.id });
    const thirdOk = await at.ok<ScheduledActionView>("copilot.schedule.create", {
      name: "Third action", prompt: "Now within limit", cron: "0 8 * * *", timeZone: NEW_YORK, enabled: true,
    });
    assert.equal(thirdOk.enabled, true);
    await at.ok("automation.flow.delete", { id: second.id });
    await at.ok("automation.flow.delete", { id: thirdOk.id });
    await at.ok("automation.flow.delete", { id: mcpDraft.value.id });

    // 7. Enforce org agent policy (decision 0042 / AP2): forbidding Drive blocks creation with drive.file.list,
    //    and turning off copilot.agentProactive blocks activating new scheduled actions and stops scheduled runs.
    await at.setOrgSetting("copilot.agentAppDrive", "off");
    const policyRefused = await at.capability("copilot.schedule.create", {
      name: "Forbidden drive action", prompt: "List drive", cron: "0 9 * * *", timeZone: NEW_YORK, tools: ["drive.file.list"], enabled: true,
    }, at.ada);
    assert.equal(policyRefused.status, 403);
    assert.match(String(policyRefused.body.message), /Agent policy forbids drive\.file\.list/i);
    await at.setOrgSetting("copilot.agentAppDrive", "change");

    await at.setOrgSetting("copilot.agentProactive", false);
    const proactiveRefused = await at.capability("copilot.schedule.create", {
      name: "Proactive off action", prompt: "Summary", cron: "0 9 * * *", timeZone: NEW_YORK, enabled: true,
    }, at.ada);
    assert.equal(proactiveRefused.body.code, "not_enabled", JSON.stringify(proactiveRefused.body));
    assert.match(String(proactiveRefused.body.message), /copilot\.agentProactive/);

    // Next scheduled firing of the existing active flow while proactive is off fails cleanly without calling the model.
    at.clock.set("2026-03-09T13:00:00.000Z");
    const runsAfterPolicy = await at.until(
      () => at.ok<{ id: string; state: string; error?: { code: string; message: string } }[]>("automation.run.list", { format: "document", flow: morning.id }),
      (list) => list.length >= 4 && list[0].state === "failed",
      "scheduled run failed when copilot.agentProactive is off",
    );
    assert.equal(runsAfterPolicy[0].state, "failed");
    assert.match(runsAfterPolicy[0].error?.message ?? "", /Proactive mode is off/i);

    // Pause and delete the remaining flow cleanly.
    await at.ok("automation.flow.turnoff", { id: morning.id });
    const paused = await at.ok<FlowView>("automation.flow.get", { id: morning.id });
    assert.equal(paused.enabled, false);
    await at.ok("automation.flow.delete", { id: morning.id });
    const changedEvents = await at.ok<{ events: { type: string; subject?: string; data?: { id?: string; action?: string } }[] }>("workspace.event.list", { types: ["copilot.schedule.changed"], limit: 20 });
    assert.ok(changedEvents.events.some((event) => event.data?.id === morning.id && event.data?.action === "enabled"));
  });
}
