import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { SignalingLive } from "@open-workspace/core/call-agent";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { homeserver, MATRIX_KEY } from "./chat-space-agent.testing.ts";
import { mediaStandIn, signalingClient } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * AX8 — Capabilities and events of the hosting and managing agent (AGH-045, AGH-046; AGF-001 to AGF-005;
 * HAT-23, HAT-24; issue #1040).
 *
 * Verifies end-to-end across HTTP, MCP, CLI (`apps/cli`), and Flows (`modules/automation`) on BOTH SQLite and
 * PostgreSQL:
 * - HAT-23: Complete catalog, schema, channel & leftOut audit across all MA1-MA11, CA1-CA7, and AX1-AX7
 *   capabilities; flat MCP schemas (no top-level oneOf/anyOf/allOf); hard exclusion of signaling/media and
 *   remote mic/camera-on capabilities; live poll creation over MCP seen by call participants; full lifecycle
 *   coverage over HTTP, MCP, CLI, and Flows.
 * - HAT-24: Complete declared event audit across all agent-host modules; Flow triggered by `meet.poll.closed`
 *   posting the closed poll's result to a Chat space as its owner; HTTP in-person appointment with CLI
 *   `leftOut.cli` exit-9 enforcement and CLI live state reads (`meet agent get`, `chat agent get`); hard
 *   exclusion of Meet reaction/caption/pointer events from the business bus; strict runtime privacy
 *   invariants on anonymous poll/survey envelopes (`actorid: "system"`, zero voter/answer leakage) and
 *   `audience: "actor"` private events (`meet.translation.changed`, `meet.attendee.notes.ready`).
 */

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
const CHANNELS = ["http", "mcp", "cli", "automation"] as const;
const MODEL_STUB_KEY = "ax8-model-stub-key";

let modelStub: { url: string; close(): Promise<void> };
before(async () => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href) as {
    startModelStub(opts: { key: string }): Promise<{ port: number; close(): Promise<void> }>;
  };
  const started = await startModelStub({ key: MODEL_STUB_KEY });
  modelStub = { url: `http://127.0.0.1:${started.port}/v1`, close: () => started.close() };
});
after(async () => { await modelStub.close(); });

const EXPECTED_AGENT_HOST_CAPABILITIES = [
  // AX1 Delegation
  "identity.delegation.list", "identity.delegation.revoke",
  // AX3 Place Memory
  "copilot.place.memory.list", "copilot.place.memory.get", "copilot.place.memory.add",
  "copilot.place.memory.update", "copilot.place.memory.forget", "copilot.place.memory.clear",
  // AX4 Role Skills
  "copilot.skill.publish", "copilot.skill.roles",
  // AX6 Controls
  "copilot.policy.get", "copilot.policy.update", "copilot.policy.explain",
  "identity.activity.list", "identity.activity.undo",
  // MA1-MA3, MA5-MA6, MA8, MA10, AX5 Meet Agent & Hearing/Captions/Speaking/Answers/Floor/Attending
  "meet.agent.appoint", "meet.agent.get", "meet.agent.update", "meet.agent.hold", "meet.agent.resume",
  "meet.agent.stop", "meet.agent.floor", "meet.agent.instruct", "meet.agent.ask", "meet.agent.say",
  "meet.listening.set", "meet.captions.set", "meet.captions.list",
  "meet.sources.list", "meet.openquestion.add",
  "meet.attendee.agent.set", "meet.attendee.notes.get", "meet.attendee.notes.list",
  // MA4 Presentation & Narration
  "meet.present.start", "meet.present.view", "meet.present.stop", "meet.present.get", "meet.present.narrate",
  // MA5 Agenda & Hands
  "meet.agenda.get", "meet.agenda.update", "meet.agenda.advance", "meet.agenda.park", "meet.agenda.decide", "meet.hand.next",
  // MA7 Interaction
  "meet.poll.create", "meet.poll.vote", "meet.poll.close", "meet.poll.get",
  "meet.question.submit", "meet.question.list", "meet.question.vote", "meet.question.answer", "meet.question.hide",
  "meet.reaction.send", "meet.reaction.set", "meet.reaction.summary",
  "meet.breakout.create", "meet.breakout.assign", "meet.breakout.open", "meet.breakout.broadcast",
  "meet.breakout.help", "meet.breakout.close", "meet.breakout.get",
  // MA9 After the Meeting
  "meet.minutes.post", "meet.minutes.status", "meet.followup.list", "meet.followup.check", "meet.followup.mute",
  // MA11 Live Translation
  "meet.translation.get", "meet.translation.set", "meet.translation.captions", "meet.translation.interpret",
  // CA1-CA2 Space Agent & Public Answers
  "chat.agent.appoint", "chat.agent.get", "chat.agent.update", "chat.agent.mode.set", "chat.agent.stop",
  "chat.agent.answer", "chat.agent.feedback", "chat.thread.resolve", "chat.faq.list", "chat.faq.update",
  // CA3 Managing the Group
  "chat.message.pin", "chat.message.unpin", "chat.pin.list", "chat.join.request", "chat.join.admit",
  "chat.agent.welcome", "chat.flag.list", "chat.flag.resolve", "chat.inactive.list", "chat.inactive.scan", "chat.inactive.decide",
  // CA4 To-dos
  "chat.todos.board", "chat.todos.preferences.set", "chat.agent.todos.propose", "chat.agent.todos.remind", "chat.agent.todos.weekly",
  // CA5 Summaries
  "chat.agent.catchup", "chat.digest.get", "chat.digest.set", "chat.digest.subscribe",
  "chat.agent.digest", "chat.agent.conclude", "chat.agent.decision",
  // CA6 Arranging Meetings
  "chat.meeting.propose", "chat.meeting.vote", "chat.meeting.confirm", "chat.meeting.get", "chat.meeting.list", "chat.meeting.minutes.post",
  // CA7 Asynchronous Work
  "chat.poll.create", "chat.poll.vote", "chat.poll.close", "chat.poll.get", "chat.poll.list", "chat.poll.remind",
  "chat.survey.create", "chat.survey.answer", "chat.survey.close", "chat.survey.get", "chat.survey.list",
  "chat.standup.set", "chat.standup.get", "chat.standup.submit", "chat.standup.run", "chat.standup.compile",
] as const;

const EXPECTED_AGENT_HOST_EVENTS = [
  // AX1
  "identity.delegation.appointed", "identity.delegation.updated", "identity.delegation.ended",
  // AX3
  "copilot.place.memory.added", "copilot.place.memory.updated", "copilot.place.memory.forgotten", "copilot.place.memory.cleared",
  // AX4
  "copilot.skill.published", "copilot.skill.unpublished",
  // MA1-MA11 & AX5
  "meet.agent.appointed", "meet.agent.updated", "meet.agent.held", "meet.agent.stopped",
  "meet.agent.floor.changed", "meet.agent.acted", "meet.listening.changed",
  "meet.presentation.started", "meet.presentation.stopped", "meet.presentation.narrated",
  "meet.agenda.updated", "meet.agenda.advanced", "meet.agenda.parked", "meet.agenda.decided", "meet.hand.called",
  "meet.answer.posted", "meet.openquestion.noted",
  "meet.poll.opened", "meet.poll.voted", "meet.poll.closed",
  "meet.question.submitted", "meet.question.voted", "meet.question.answered", "meet.question.hidden",
  "meet.breakout.opened", "meet.breakout.closed", "meet.breakout.help", "meet.breakout.broadcast",
  "meet.attendee.agent.changed", "meet.attendee.notes.ready",
  "meet.translation.changed",
  "meet.minutes.held", "meet.minutes.posted",
  "meet.followup.reminded", "meet.followup.overdue", "meet.followup.stopped",
  // CA1-CA7
  "chat.agent.appointed", "chat.agent.updated", "chat.agent.mode.changed", "chat.agent.stopped", "chat.agent.limited",
  "chat.thread.resolved", "chat.faq.changed", "chat.agent.disputed",
  "chat.message.pinned", "chat.message.unpinned", "chat.agent.welcomed",
  "chat.agent.flagged", "chat.agent.flag.resolved", "chat.agent.inactive.proposed", "chat.agent.inactive.decided",
  "chat.todos.proposed", "chat.todos.reminded", "chat.todos.weekly.posted",
  "chat.digest.changed", "chat.digest.subscribed", "chat.digest.posted", "chat.decision.logged",
  "chat.meeting.proposed", "chat.meeting.voted", "chat.meeting.scheduled", "chat.meeting.reminded", "chat.meeting.started", "chat.meeting.minutes.posted",
  "chat.poll.opened", "chat.poll.voted", "chat.poll.closed",
  "chat.survey.opened", "chat.survey.answered", "chat.survey.closed",
  "chat.standup.configured", "chat.standup.started", "chat.standup.compiled",
] as const;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], env: Record<string, string>): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--experimental-strip-types", CLI_ENTRY, ...args], {
      env: { ...process.env, ...env },
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function makeCliConfig(
  t: TestContext,
  serverUrl: string,
  auth: { clientId: string; accessToken: string; refreshToken: string; scope: string },
) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-ax8-cli-"));
  t.after(() => removeTestDirectory(dir));
  const owDir = join(dir, "open-workspace");
  mkdirSync(owDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(owDir, "cli.json"), JSON.stringify({
    server: serverUrl,
    clientId: auth.clientId,
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    expiresAt: Date.now() + 3_600_000,
    scope: auth.scope,
  }), { mode: 0o600 });
  return { XDG_CONFIG_HOME: dir, WORKSPACE_SERVER: serverUrl };
}

async function until<T>(read: () => Promise<T | undefined | false>, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

async function setupAx8Environment(t: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const mediaSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret, {
    addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44300, last: 44320 }, webRtcServer: true,
  });
  const matrixUrl = await homeserver(t);

  const observedEvents: EventEnvelope[] = [];
  let declaredEvents: EventDefinition[] = [];
  const observer: ServerModule = {
    manifest: { id: "ax8observer", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS] },
    start(_ctx, services) {
      const bus = services.get(EVENTS);
      declaredEvents = bus.definitions();
      const stop = bus.listen((ev) => { observedEvents.push(ev); });
      return { close() { stop(); } };
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-for-ax8-tests-only",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_CHAT_MATRIX_URL: matrixUrl,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, observer]);

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const serverUrl = `http://127.0.0.1:${port}`;

  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  const [ada, bob, carol] = await Promise.all([
    app.person("ada", "owner"),
    app.person("bob", "member"),
    app.person("carol", "member"),
  ]);
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  // Create personal Workspace Agents for Ada (host/manager) and Carol (attending invitee).
  assert.ok(await app.database.accounts.putAgentAccount({
    workspace: "default", id: "agent-ada", person: "ada", name: "Mochi", createdAt: Date.now(), updatedAt: Date.now(),
  }));
  assert.ok(await app.database.accounts.putAgentAccount({
    workspace: "default", id: "agent-carol", person: "carol", name: "Pico", createdAt: Date.now(), updatedAt: Date.now(),
  }));

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await app.capability(id, input, who);
    assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  // Connect the stand-in model and turn on Answers from your workspace so space-agent appointment works end to end (AGH-034).
  const { id: connection } = await ok<{ id: string }>("models.connection.create", {
    preset: "openai-compatible", name: "AX8 Stub", address: modelStub.url, key: MODEL_STUB_KEY,
  }, ada);
  await ok("models.connection.test", { id: connection }, ada);
  const { features } = await ok<{ features: { id: string; version: number; uses: { id: string }[] }[] }>("models.feature.list", {}, ada);
  for (const featureId of ["knowledge.answers", "meet.captionTranslation"]) {
    const feat = features.find((f) => f.id === featureId);
    if (!feat) continue;
    await ok("models.feature.enable", {
      feature: feat.id,
      expectedVersion: feat.version,
      uses: feat.uses.map((u) => ({ use: u.id, model: { connection, model: "gpt-4.1-mini" } })),
    }, ada);
  }
  const mcp = async <T = Record<string, unknown>>(name: string, args: object, who: Headers): Promise<T> => {
    const res = await app.mcp("tools/call", { name, arguments: args }, who, "/workspace-api/mcp?toolsets=all");
    assert.equal(res.status, 200, `MCP ${name}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.result?.isError, undefined, `MCP ${name} error: ${JSON.stringify(res.body)}`);
    return JSON.parse(res.body.result.content[0].text) as T;
  };
  const listAllMcpTools = async (who: Headers) => {
    const tools: { name: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }[] = [];
    let cursor: string | undefined;
    do {
      const res = await app.mcp("tools/list", cursor ? { cursor } : {}, who, "/workspace-api/mcp?toolsets=all");
      assert.equal(res.status, 200, `MCP tools/list: ${JSON.stringify(res.body)}`);
      tools.push(...res.body.result.tools);
      cursor = res.body.result.nextCursor;
    } while (cursor);
    return tools;
  };

  return { app, port, serverUrl, ada, bob, carol, ok, mcp, listAllMcpTools, observedEvents, declaredEvents };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-23 — Complete agent-host capabilities, flat MCP schemas, exclusions, live MCP poll, and HTTP/MCP/CLI/Flows lifecycle (AGH-045)`, async (t) => {
    const env = await setupAx8Environment(t, engine);
    const { app, serverUrl, ada, bob, carol, ok, mcp, listAllMcpTools, observedEvents } = env;

    // 1. Audit full HTTP capability catalog, MCP tools/list, and Flows function catalog.
    const catalogRes = await app.call("GET", "/workspace-api/capabilities", undefined, ada);
    assert.equal(catalogRes.status, 200);
    const catalog = catalogRes.body as CatalogEntry[];
    const byId = new Map(catalog.map((entry) => [entry.id, entry]));

    // Every expected agent-host capability exists and either declares all 4 channels or gives a real leftOut reason.
    for (const id of EXPECTED_AGENT_HOST_CAPABILITIES) {
      const entry = byId.get(id);
      assert.ok(entry, `Expected agent-host capability ${id} is missing from the catalog`);
      for (const ch of CHANNELS) {
        if (!entry.channels.includes(ch)) {
          const reason = entry.leftOut?.[ch]?.trim() ?? "";
          assert.ok(reason.length >= 30, `${id} omits channel '${ch}' without a documented leftOut reason (>= 30 chars): ${JSON.stringify(entry.leftOut)}`);
        }
      }
    }

    // Hard exclusions (RTC section 6.1, RTC-010, RTC-012, VOI-042, AGH-026, AGH-113):
    for (const entry of catalog) {
      assert.ok(!entry.id.startsWith("rtc.signal."), `Signaling method ${entry.id} must NEVER be exposed as a capability`);
      assert.ok(!/\.(sdp|ice|unmute|mic\.on|camera\.on|track\.publish)\b/i.test(entry.id), `Prohibited media/device capability exposed: ${entry.id}`);
    }
    const restrictCap = byId.get("rtc.participant.restrict");
    assert.ok(restrictCap, "rtc.participant.restrict must exist");
    assert.match(restrictCap.description, /stops|never.*turned on/i, "rtc.participant.restrict must only stop media, never turn a device mic/cam on");

    const sayCap = byId.get("meet.agent.say")!;
    assert.equal(sayCap.channels.includes("mcp"), false, "meet.agent.say must NOT be offered over MCP (VOI-042)");
    assert.match(sayCap.leftOut?.mcp ?? "", /VOI-042|audio/i);
    assert.equal(sayCap.channels.includes("automation"), false, "meet.agent.say must NOT be offered to Flows");

    for (const capId of ["meet.captions.set", "meet.captions.list"] as const) {
      const cap = byId.get(capId)!;
      assert.deepEqual(cap.channels, ["http"], `${capId} must be HTTP-only (AGH-026, AGH-113)`);
      assert.ok((cap.leftOut?.mcp?.length ?? 0) >= 30 && (cap.leftOut?.cli?.length ?? 0) >= 30 && (cap.leftOut?.automation?.length ?? 0) >= 30);
    }

    // Flat MCP input schemas across ALL tools (no top-level oneOf/anyOf/allOf) & zero prohibited tools on MCP.
    const adaApp = await app.app("AX8 MCP Client", ada, "read write");
    const mcpTools = await listAllMcpTools(adaApp.headers);
    assert.ok(mcpTools.length > 50, "MCP tools/list should return paginated tools across all toolsets");
    const mcpToolNames = new Set(mcpTools.map((tool) => tool.name));
    for (const tool of mcpTools) {
      for (const keyword of ["oneOf", "anyOf", "allOf"]) {
        assert.equal(keyword in tool.inputSchema, false, `MCP tool ${tool.name} exposes prohibited top-level ${keyword}`);
      }
      assert.ok(!tool.name.startsWith("rtc_signal_"), `MCP must not expose signaling tool ${tool.name}`);
      assert.notEqual(tool.name, "meet_agent_say", "MCP must not expose meet_agent_say");
      assert.notEqual(tool.name, "meet_captions_set", "MCP must not expose meet_captions_set");
      assert.notEqual(tool.name, "meet_captions_list", "MCP must not expose meet_captions_list");
    }

    // B1: Verify MCP tools/list completeness against EXPECTED_AGENT_HOST_CAPABILITIES using toolName(id).
    assert.equal(new Set(EXPECTED_AGENT_HOST_CAPABILITIES).size, EXPECTED_AGENT_HOST_CAPABILITIES.length, "EXPECTED_AGENT_HOST_CAPABILITIES has no duplicates");
    for (const id of EXPECTED_AGENT_HOST_CAPABILITIES) {
      const entry = byId.get(id)!;
      const expectedTool = toolName(id);
      if (!entry.channels.includes("mcp")) {
        assert.equal(mcpToolNames.has(expectedTool), false, `Non-MCP capability ${id} (${expectedTool}) must not appear in MCP tools/list`);
      } else if (!entry.administrative && entry.availability.state === "ready") {
        assert.equal(mcpToolNames.has(expectedTool), true, `Ready MCP capability ${id} (${expectedTool}) missing from MCP tools/list`);
      }
    }

    // Flows function catalog includes every automation-channel agent-host capability.
    const flowFunctions = await ok<{ id: string; name: string }[]>("automation.function.list", {}, ada);
    const flowFnIds = new Set(flowFunctions.map((fn) => fn.id));
    for (const id of EXPECTED_AGENT_HOST_CAPABILITIES) {
      const entry = byId.get(id)!;
      if (entry.channels.includes("automation")) {
        assert.ok(flowFnIds.has(id), `Automation-channel capability ${id} missing from automation.function.list`);
      } else {
        assert.ok(!flowFnIds.has(id), `Non-automation capability ${id} must not appear in automation.function.list`);
      }
    }

    // 2. End-to-end lifecycle across HTTP, MCP, CLI, and Flows!
    const { meeting } = await ok<{ meeting: { id: string; code: string } }>(
      "meet.meeting.create",
      { access: "trusted", title: "AX8 Quarterly Review", invitees: ["bob", "carol"] },
      ada,
    );
    const adaJoin = (await ok<{ join: JoinAnswer }>("meet.session.join", { code: meeting.code, clientKind: "page" }, ada)).join;
    const bobJoin = (await ok<{ join: JoinAnswer }>("meet.session.join", { code: meeting.code, clientKind: "page" }, bob)).join;
    const callId = adaJoin.call.id;

    // Appoint hosting agent in person (HTTP), then verify identical state across HTTP, MCP, and CLI.
    const appointed = await ok<{ delegation: { id: string }; waiting: boolean }>("meet.agent.appoint", { call: callId }, ada);
    assert.equal(appointed.waiting, false);
    assert.ok(appointed.delegation.id);

    const oauthCliEnv = makeCliConfig(t, serverUrl, {
      clientId: adaApp.client,
      accessToken: adaApp.tokens.access_token,
      refreshToken: adaApp.tokens.refresh_token,
      scope: "read write",
    });

    const httpAgent = await ok<{ delegation?: { id: string } }>("meet.agent.get", { call: callId }, ada);
    const mcpAgent = await mcp<{ delegation?: { id: string } }>("meet_agent_get", { call: callId }, adaApp.headers);
    const cliAgentRes = await runCli(["meet", "agent", "get", "--call", callId], oauthCliEnv);
    assert.equal(cliAgentRes.code, 0, `CLI meet agent get failed: ${cliAgentRes.stderr}`);
    const cliAgent = JSON.parse(cliAgentRes.stdout) as { delegation?: { id: string } };
    assert.equal(httpAgent.delegation?.id, appointed.delegation.id);
    assert.equal(mcpAgent.delegation?.id, appointed.delegation.id);
    assert.equal(cliAgent.delegation?.id, appointed.delegation.id);

    // Verify channel gate enforcement (AGH-045, AX1): `meet.agent.appoint` omits `cli` in leftOut.cli,
    // so invoking it via CLI (`X-Workspace-Client: cli`) is refused at the pipeline channel gate with `unsupported` (exit 9).
    const cliAppAppoint = await runCli(["meet", "agent", "appoint", "--call", callId], oauthCliEnv);
    assert.equal(cliAppAppoint.code, 9, `CLI appoint must be refused with unsupported (exit 9), got ${cliAppAppoint.code}: ${cliAppAppoint.stderr}`);
    assert.match(cliAppAppoint.stderr, /not offered over cli|unsupported/i);

    // Verify identity.delegation.list: succeeds for the person themselves over HTTP & refuses OAuth-app tokens
    // (privacy rule: an app cannot inspect all of its person's agent appointments).
    const httpDelegations = await ok<{ appointments: { id: string }[] }>("identity.delegation.list", {}, ada);
    assert.ok(httpDelegations.appointments.some((d) => d.id === appointed.delegation.id), "HTTP person session lists active hosting delegation");
    const cliAppDelegations = await runCli(["identity", "delegation", "list"], oauthCliEnv);
    assert.equal(cliAppDelegations.code, 4, `OAuth-app CLI identity.delegation.list must be refused (exit 4): ${cliAppDelegations.stderr}`);

    // HAT-23 core scenario: create a poll over MCP -> verify it appears live in the call!
    const createdPoll = await mcp<{ poll: { id: string; question: string; options: { id: string; text: string }[] } }>(
      "meet_poll_create",
      { call: callId, question: "Approve Q4 roadmap?", options: ["Approve", "Revise"], showResults: true },
      adaApp.headers,
    );
    const pollId = createdPoll.poll.id;
    assert.equal(createdPoll.poll.question, "Approve Q4 roadmap?");

    // Live event observed & Bob sees the poll immediately in the running call.
    await until(
      async () => observedEvents.find((e) => e.type === "meet.poll.opened" && (e.data as { poll?: string }).poll === pollId),
      "meet.poll.opened live event",
    );
    const bobPolls = await ok<{ polls: { id: string; question: string }[] }>("meet.poll.get", { call: callId }, bob);
    assert.ok(bobPolls.polls.some((p) => p.id === pollId && p.question === "Approve Q4 roadmap?"), "poll created over MCP appears live to call participants");

    // Bob votes over HTTP; CLI reads the updated poll counts.
    await ok("meet.poll.vote", { call: callId, poll: pollId, options: [createdPoll.poll.options[0].id] }, bob);
    const cliPollRes = await runCli(["meet", "poll", "get", "--call", callId, "--poll", pollId], oauthCliEnv);
    assert.equal(cliPollRes.code, 0, `CLI meet poll get failed: ${cliPollRes.stderr}`);
    const cliPoll = JSON.parse(cliPollRes.stdout) as { poll?: { id: string; totalVotes: number } };
    assert.equal(cliPoll.poll?.id, pollId);
    assert.equal(cliPoll.poll?.totalVotes, 1);

    // Exercise Agenda (MA5), Q&A (MA7), Place Memory (AX3), Role Skills (AX4), and Attending Agent (MA10) across channels.
    await mcp("meet_agenda_update", {
      call: callId,
      goal: "Finalize Q4 targets",
      items: [{ title: "Roadmap review", minutes: 10 }, { title: "Budget sign-off", minutes: 10 }],
    }, adaApp.headers);
    const advanced = await mcp<{ agenda: { phase: string } }>("meet_agenda_advance", { call: callId, action: "open" }, adaApp.headers);
    assert.ok(advanced.agenda.phase && advanced.agenda.phase !== "not_started", `unexpected phase: ${advanced.agenda.phase}`);
    const cliParkRes = await runCli(["meet", "agenda", "park", "--call", callId, "--text", "Hiring timeline"], oauthCliEnv);
    assert.equal(cliParkRes.code, 0, `CLI meet agenda park failed: ${cliParkRes.stderr}`);

    const submittedQ = await ok<{ question: { id: string } }>("meet.question.submit", { call: callId, text: "When is code freeze?" }, bob);
    await mcp("meet_question_vote", { call: callId, question: submittedQ.question.id }, adaApp.headers);

    const addedMem = await ok<{ id: string }>("copilot.place.memory.add", {
      placeKind: "meeting_series",
      placeId: meeting.id,
      category: "decision",
      text: "Code freeze is every second Thursday.",
    }, ada);
    const cliMemRes = await runCli(["copilot", "place", "memory", "list", "--place-kind", "meeting_series", "--place-id", meeting.id], oauthCliEnv);
    assert.equal(cliMemRes.code, 0, `CLI copilot place memory list failed: ${cliMemRes.stderr}`);
    const cliMem = JSON.parse(cliMemRes.stdout) as { entries: { id: string }[] };
    assert.ok(cliMem.entries.some((e) => e.id === addedMem.id));

    const cliSkillsRes = await runCli(["copilot", "skill", "roles"], oauthCliEnv);
    assert.equal(cliSkillsRes.code, 0, `CLI copilot skill roles failed: ${cliSkillsRes.stderr}`);
    const cliSkills = JSON.parse(cliSkillsRes.stdout) as { roles: { role: string }[] };
    assert.ok(cliSkills.roles.some((r) => r.role === "host") && cliSkills.roles.some((r) => r.role === "spaceAgent"));

    // Absent invitee Carol configures her attending agent and lists her private notes.
    const carolAttend = await ok<{ attending: { enabled: boolean } }>("meet.attendee.agent.set", {
      meeting: meeting.id,
      enabled: true,
      update: "QA suite is green for Q4.",
    }, carol);
    assert.equal(carolAttend.attending.enabled, true);
    const carolNotes = await ok<{ notes: unknown[] }>("meet.attendee.notes.list", {}, carol);
    assert.ok(Array.isArray(carolNotes.notes));

    // Space poll & anonymous survey (CA7) + space agent state (CA1) over HTTP, MCP, and CLI.
    const space = await ok<{ id: string }>("chat.conversation.create", {
      kind: "space",
      name: "AX8 Launch Space",
      people: ["bob", "carol"],
    }, ada);
    await ok("chat.agent.appoint", { conversation: space.id }, ada);
    const cliSpaceAgentRes = await runCli(["chat", "agent", "get", "--conversation", space.id], oauthCliEnv);
    assert.equal(cliSpaceAgentRes.code, 0, `CLI chat agent get failed: ${cliSpaceAgentRes.stderr}`);
    assert.equal((JSON.parse(cliSpaceAgentRes.stdout) as { agent?: { mode: string } }).agent?.mode, "mentioned");

    const spacePoll = await mcp<{ poll: { id: string; options: { id: string }[] } }>("chat_poll_create", {
      conversation: space.id,
      question: "Launch slot?",
      options: ["Tuesday", "Wednesday"],
      anonymous: true,
    }, adaApp.headers);
    await ok("chat.poll.vote", { conversation: space.id, poll: spacePoll.poll.id, options: [0] }, bob);
    const spacePollVoted = await until(
      async () => observedEvents.find((e) => e.type === "chat.poll.voted" && (e.data as { poll?: string }).poll === spacePoll.poll.id),
      "anonymous chat.poll.voted envelope",
    );
    assert.equal(spacePollVoted.actorid, "system", "anonymous chat.poll.voted must mask voter as system");
    assert.equal(spacePollVoted.actorkind, "system", "anonymous chat.poll.voted must mask actorkind as system");
    assert.equal(JSON.stringify(spacePollVoted.data).includes("bob"), false, "anonymous chat.poll.voted must not leak voter id");

    const secretSurveyAnswer = "5 - ready for AX8!";
    const spaceSurvey = await mcp<{ survey: { id: string; questions: { id: string }[] } }>("chat_survey_create", {
      conversation: space.id,
      title: "Retrospective pulse",
      anonymous: true,
      questions: [{ prompt: "Confidence 1-5?", kind: "text" }],
    }, adaApp.headers);
    await ok("chat.survey.answer", {
      conversation: space.id,
      survey: spaceSurvey.survey.id,
      answers: [{ questionId: spaceSurvey.survey.questions[0].id, text: secretSurveyAnswer }],
    }, bob);
    const spaceSurveyAnswered = await until(
      async () => observedEvents.find((e) => e.type === "chat.survey.answered" && (e.data as { survey?: string }).survey === spaceSurvey.survey.id),
      "anonymous chat.survey.answered envelope",
    );
    assert.equal(spaceSurveyAnswered.actorid, "system", "anonymous chat.survey.answered must mask respondent as system");
    assert.equal(spaceSurveyAnswered.actorkind, "system", "anonymous chat.survey.answered must mask actorkind as system");
    assert.equal(JSON.stringify(spaceSurveyAnswered.data).includes("bob"), false, "anonymous chat.survey.answered must not leak respondent id");
    assert.equal(JSON.stringify(spaceSurveyAnswered.data).includes(secretSurveyAnswer), false, "anonymous chat.survey.answered must not leak answer text");

    const closedSurvey = await ok<{ survey: { state: string; responseCount: number } }>("chat.survey.close", {
      conversation: space.id,
      survey: spaceSurvey.survey.id,
    }, ada);
    assert.equal(closedSurvey.survey.state, "closed");
    assert.equal(closedSurvey.survey.responseCount, 1);

    // Ensure Bob's signaling session stays cleanly usable alongside MCP operations.
    const bobSig = await signalingClient(t, env.port, bob, { callId, endpointId: bobJoin.endpoint!, mediaEpoch: bobJoin.call.mediaEpoch });
    await bobSig.ok("session.open", { grant: bobJoin.grant! });
  });

  test(`${engine}: HAT-24 — Declared events, Flow posts closed poll result to space, CLI appoints & reads state, and privacy/exclusion invariants (AGH-046)`, async (t) => {
    const env = await setupAx8Environment(t, engine);
    const { app, port, serverUrl, ada, bob, carol, ok, observedEvents, declaredEvents } = env;

    // 1. Audit ALL declared agent-host events & Flows starters (AGH-046).
    assert.equal(new Set(EXPECTED_AGENT_HOST_EVENTS).size, EXPECTED_AGENT_HOST_EVENTS.length, "EXPECTED_AGENT_HOST_EVENTS has no duplicates");
    const eventByType = new Map(declaredEvents.map((def) => [def.type, def]));
    for (const type of EXPECTED_AGENT_HOST_EVENTS) {
      const def = eventByType.get(type);
      assert.ok(def, `Expected agent-host event ${type} is not declared`);
      assert.ok(def.description.trim().length >= 30, `Event ${type} needs a clear description`);
      assert.ok(def.data && typeof def.data === "object" && "properties" in def.data, `Event ${type} needs a data schema`);
    }

    // Hard exclusion of prohibited events from the business event bus (AGH-046, AGH-163):
    for (const def of declaredEvents) {
      assert.ok(!def.type.startsWith("meet.reaction."), `Prohibited Meet reaction business event declared: ${def.type}`);
      assert.ok(!def.type.startsWith("meet.caption."), `Prohibited Meet caption business event declared: ${def.type}`);
      assert.ok(!def.type.startsWith("meet.pointer."), `Prohibited Meet pointer business event declared: ${def.type}`);
      assert.ok(!def.type.startsWith("rtc.signal."), `Prohibited RTC signaling business event declared: ${def.type}`);
    }

    // Privacy metadata invariants on declared schemas:
    for (const privateType of ["meet.attendee.notes.ready", "meet.translation.changed"] as const) {
      const def = eventByType.get(privateType)!;
      assert.equal(def.audience, "actor", `${privateType} must have audience: "actor"`);
      assert.equal(def.flowSubjectRead, true, `${privateType} must require flowSubjectRead: true`);
    }
    const eventDataFields = (def: EventDefinition) =>
      Object.keys(((def.data as Record<string, unknown>).properties as Record<string, unknown> | undefined) ?? {});

    const narratedProps = eventDataFields(eventByType.get("meet.presentation.narrated")!);
    for (const forbiddenField of ["text", "script", "content", "audio", "transcript"]) {
      assert.equal(narratedProps.includes(forbiddenField), false, `meet.presentation.narrated must not leak ${forbiddenField}`);
    }
    for (const memType of ["copilot.place.memory.added", "copilot.place.memory.updated", "copilot.place.memory.forgotten", "copilot.place.memory.cleared"] as const) {
      const props = eventDataFields(eventByType.get(memType)!);
      for (const forbiddenField of ["text", "content", "note"]) {
        assert.equal(props.includes(forbiddenField), false, `${memType} must be content-free (no ${forbiddenField})`);
      }
    }
    for (const anonType of ["meet.poll.voted", "chat.poll.voted", "chat.survey.answered"] as const) {
      const props = eventDataFields(eventByType.get(anonType)!);
      for (const forbiddenField of ["voter", "voterId", "user", "respondent", "answers", "options"]) {
        assert.equal(props.includes(forbiddenField), false, `${anonType} must not leak ${forbiddenField}`);
      }
    }

    // Flows starter catalog exposes declared agent-host events.
    const starters = await ok<{ type: string }[]>("automation.starter.list", {}, ada);
    const starterTypes = new Set(starters.map((s) => s.type));
    for (const type of ["meet.poll.closed", "meet.agent.appointed", "chat.poll.closed", "chat.agent.appointed", "identity.delegation.appointed"]) {
      assert.ok(starterTypes.has(type), `Flow starter list must include ${type}`);
    }

    // 2. Setup a Chat space and a live Meet call.
    const space = await ok<{ id: string }>("chat.conversation.create", {
      kind: "space",
      name: "Poll Results Space",
      people: ["bob", "carol"],
    }, ada);
    const { meeting } = await ok<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      access: "trusted",
      title: "AX8 Flow & CLI Demo",
      invitees: ["bob", "carol"],
    }, ada);
    await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada);
    const bobJoin = (await ok<{ join: JoinAnswer }>("meet.session.join", { code: meeting.code, clientKind: "page" }, bob)).join;
    const callId = bobJoin.call.id;

    // 3. HAT-24 part 1: A Flow posts a closed poll's result to a Chat space, running as Ada!
    await ok("automation.flow.create", {
      name: "Post closed poll result to space",
      starter: { event: "meet.poll.closed" },
      step: {
        capability: "chat.message.send",
        input: {
          conversation: space.id,
          text: "Closed poll {{event.data.poll}} finished with {{event.data.totalVotes}} vote(s).",
        },
      },
    }, ada);

    const openedPoll = await ok<{ poll: { id: string; options: { id: string }[] } }>("meet.poll.create", {
      call: callId,
      question: "Adopt AX8 release?",
      options: ["Yes", "No"],
      anonymous: true,
    }, ada);
    await ok("meet.poll.vote", { call: callId, poll: openedPoll.poll.id, options: [openedPoll.poll.options[0].id] }, bob);
    const meetPollVoted = await until(
      async () => observedEvents.find((e) => e.type === "meet.poll.voted" && (e.data as { poll?: string }).poll === openedPoll.poll.id),
      "anonymous meet.poll.voted envelope",
    );
    assert.equal(meetPollVoted.actorid, "system", "anonymous meet.poll.voted must mask voter as system");
    assert.equal(meetPollVoted.actorkind, "system", "anonymous meet.poll.voted must mask actorkind as system");
    assert.equal(JSON.stringify(meetPollVoted.data).includes("bob"), false, "anonymous meet.poll.voted must not leak voter id");
    await ok("meet.poll.close", { call: callId, poll: openedPoll.poll.id }, ada);

    // Wait for the Flow to execute and post the closed poll summary into the Chat space as Ada.
    const expectedText = `Closed poll ${openedPoll.poll.id} finished with 1 vote(s).`;
    const postedByFlow = await until(async () => {
      const timeline = await ok<{ messages: { id: string; text: string; sender: { id: string } }[] }>(
        "chat.message.list",
        { conversation: space.id, limit: 20 },
        bob,
      );
      return timeline.messages.find((m) => m.text === expectedText);
    }, "Flow posting closed poll result to Chat space");
    assert.equal(postedByFlow.sender.id, "ada", "Flow must post the closed poll result as its owner Ada");

    // 4. HAT-24 part 2: Appoint hosting & managing agents in person (HTTP), verify CLI enforces `leftOut.cli`
    // (`unsupported`, exit 9) on appointment mutations, and reads live agent state & delegations via CLI as Ada!
    const adaApp = await app.app("AX8 CLI Client", ada, "read write");
    const oauthCliEnv = makeCliConfig(t, serverUrl, {
      clientId: adaApp.client,
      accessToken: adaApp.tokens.access_token,
      refreshToken: adaApp.tokens.refresh_token,
      scope: "read write",
    });

    const appointBlockedCli = await runCli(["meet", "agent", "appoint", "--call", callId], oauthCliEnv);
    assert.equal(appointBlockedCli.code, 9, `CLI meet agent appoint must enforce leftOut.cli with exit 9: ${appointBlockedCli.stderr}`);
    const spaceAppointBlockedCli = await runCli(["chat", "agent", "appoint", "--conversation", space.id], oauthCliEnv);
    assert.equal(spaceAppointBlockedCli.code, 9, `CLI chat agent appoint must enforce leftOut.cli with exit 9: ${spaceAppointBlockedCli.stderr}`);

    const appointedCall = await ok<{ delegation: { id: string; appointedBy: string }; waiting: boolean }>("meet.agent.appoint", { call: callId }, ada);
    assert.equal(appointedCall.waiting, false);
    assert.equal(appointedCall.delegation.appointedBy, "ada");
    await ok("chat.agent.appoint", { conversation: space.id }, ada);

    const stateCli = await runCli(["meet", "agent", "get", "--call", callId], oauthCliEnv);
    assert.equal(stateCli.code, 0, `CLI meet agent get failed: ${stateCli.stderr}`);
    const stateFromCli = JSON.parse(stateCli.stdout) as { delegation?: { id: string }; participant?: { kind: string } };
    assert.equal(stateFromCli.delegation?.id, appointedCall.delegation.id);
    assert.equal(stateFromCli.participant?.kind, "agent");

    const spaceStateCli = await runCli(["chat", "agent", "get", "--conversation", space.id], oauthCliEnv);
    assert.equal(spaceStateCli.code, 0, `CLI chat agent get failed: ${spaceStateCli.stderr}`);
    const spaceStateFromCli = JSON.parse(spaceStateCli.stdout) as { agent?: { mode: string; appointedBy: string } };
    assert.equal(spaceStateFromCli.agent?.mode, "mentioned");
    assert.equal(spaceStateFromCli.agent?.appointedBy, "ada");

    // Verify CLI --help renders cleanly for agent-host capabilities.
    const helpCli = await runCli(["meet", "agent", "get", "--help"], oauthCliEnv);
    assert.equal(helpCli.code, 0, `CLI --help failed: ${helpCli.stderr}`);
    assert.match(helpCli.stdout, /meet\.agent\.get/);

    // 5. Runtime privacy & exclusion checks on the live event bus:
    // 5a. Meet emoji reactions stay strictly off the business event bus while broadcasting over signaling.
    const bobSig = await signalingClient(t, port, bob, { callId, endpointId: bobJoin.endpoint!, mediaEpoch: bobJoin.call.mediaEpoch });
    await bobSig.ok("session.open", { grant: bobJoin.grant! });
    const liveMessages = () => (bobSig.received as unknown as SignalingLive[]).filter((m) => m.event === "live").flatMap((m) => m.messages);

    const beforeIdx = observedEvents.length;
    await ok("meet.reaction.send", { call: callId, emoji: "🎉" }, bob);
    await until(
      async () => liveMessages().find((item) => item.type === "reaction" && item.reaction.emoji === "🎉"),
      "ephemeral reaction on signaling",
    );
    await new Promise((r) => setTimeout(r, 100));
    const afterReactionEvents = observedEvents.slice(beforeIdx);
    assert.deepEqual(
      afterReactionEvents.filter((e) => e.type.startsWith("meet.reaction.") || JSON.stringify(e.data).includes("🎉")),
      [],
      `Emoji reactions must NEVER emit business events on the outbox: ${JSON.stringify(afterReactionEvents.map((e) => e.type))}`,
    );

    // 5b. Actor-private event (`meet.translation.changed`) is readable ONLY by its actor (Bob), NEVER by Ada or Carol!
    await ok("meet.translation.set", { call: callId, language: "zh-CN", interpretation: false }, bob);
    const bobEvents = await ok<{ events: { type: string; audience?: string; actorid?: string }[] }>(
      "workspace.event.list",
      { types: ["meet.translation.changed"], limit: 20 },
      bob,
    );
    assert.ok(bobEvents.events.length >= 1, "Bob sees his own actor-scoped meet.translation.changed event");
    assert.ok(bobEvents.events.every((e) => e.audience === "actor" && e.actorid === "bob"));

    const adaSeeBobPrivate = await ok<{ events: { type: string; actorid?: string }[] }>(
      "workspace.event.list",
      { types: ["meet.translation.changed"], limit: 20 },
      ada,
    );
    assert.equal(
      adaSeeBobPrivate.events.some((e) => e.actorid === "bob"),
      false,
      "Owner Ada must NOT see Bob's actor-private meet.translation.changed event",
    );

    const carolSeeBobPrivate = await ok<{ events: { type: string; actorid?: string }[] }>(
      "workspace.event.list",
      { types: ["meet.translation.changed"], limit: 20 },
      carol,
    );
    assert.equal(carolSeeBobPrivate.events.length, 0, "Carol must NOT see Bob's actor-private event");

    // 5c. Live anonymous Chat poll & survey envelopes mask respondent identity and leak zero answer text!
    const anonChatPoll = await ok<{ poll: { id: string } }>("chat.poll.create", {
      conversation: space.id,
      question: "Anonymous check-in?",
      options: ["Good", "Blocked"],
      anonymous: true,
    }, ada);
    await ok("chat.poll.vote", { conversation: space.id, poll: anonChatPoll.poll.id, options: [0] }, bob);
    const anonChatPollEvent = await until(
      async () => observedEvents.find((e) => e.type === "chat.poll.voted" && (e.data as { poll?: string }).poll === anonChatPoll.poll.id),
      "anonymous chat.poll.voted envelope in HAT-24",
    );
    assert.equal(anonChatPollEvent.actorid, "system", "anonymous chat.poll.voted actorid must be system");
    assert.equal(anonChatPollEvent.actorkind, "system", "anonymous chat.poll.voted actorkind must be system");
    assert.equal(JSON.stringify(anonChatPollEvent.data).includes("bob"), false, "anonymous chat.poll.voted must not leak voter");

    const confidentialAnswer = "Secret blocker note 42";
    const anonChatSurvey = await ok<{ survey: { id: string; questions: { id: string }[] } }>("chat.survey.create", {
      conversation: space.id,
      title: "Anonymous pulse",
      anonymous: true,
      questions: [{ prompt: "Any blockers?", kind: "text" }],
    }, ada);
    await ok("chat.survey.answer", {
      conversation: space.id,
      survey: anonChatSurvey.survey.id,
      answers: [{ questionId: anonChatSurvey.survey.questions[0].id, text: confidentialAnswer }],
    }, bob);
    const anonChatSurveyEvent = await until(
      async () => observedEvents.find((e) => e.type === "chat.survey.answered" && (e.data as { survey?: string }).survey === anonChatSurvey.survey.id),
      "anonymous chat.survey.answered envelope in HAT-24",
    );
    assert.equal(anonChatSurveyEvent.actorid, "system", "anonymous chat.survey.answered actorid must be system");
    assert.equal(anonChatSurveyEvent.actorkind, "system", "anonymous chat.survey.answered actorkind must be system");
    assert.equal(JSON.stringify(anonChatSurveyEvent.data).includes("bob"), false, "anonymous chat.survey.answered must not leak respondent");
    assert.equal(JSON.stringify(anonChatSurveyEvent.data).includes(confidentialAnswer), false, "anonymous chat.survey.answered must not leak answer text");

    // 5d. Live actor-private `meet.attendee.notes.ready`: Carol sends her attending agent, then joins in person
    // (handoff finalizes notes and emits `meet.attendee.notes.ready`). Only Carol sees it, with metadata only!
    const secretPreparedUpdate = "Confidential Carol QA update 99";
    await ok("meet.attendee.agent.set", {
      call: callId,
      enabled: true,
      update: secretPreparedUpdate,
    }, carol);
    await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, carol);
    const notesReadyLive = await until(
      async () => observedEvents.find((e) => e.type === "meet.attendee.notes.ready" && (e.data as { person?: string }).person === "carol"),
      "meet.attendee.notes.ready actor-scoped event",
    );
    assert.equal(notesReadyLive.audience, "actor");
    assert.equal(notesReadyLive.actorid, "carol");
    assert.equal(JSON.stringify(notesReadyLive.data).includes(secretPreparedUpdate), false, "meet.attendee.notes.ready must not leak prepared update or note text");
    assert.equal("summary" in (notesReadyLive.data as Record<string, unknown>), false, "meet.attendee.notes.ready must be metadata-only");
    assert.equal("items" in (notesReadyLive.data as Record<string, unknown>), false, "meet.attendee.notes.ready must be metadata-only");

    const carolNotesEvents = await ok<{ events: { type: string; audience?: string; actorid?: string; data: Record<string, unknown> }[] }>(
      "workspace.event.list",
      { types: ["meet.attendee.notes.ready"], limit: 20 },
      carol,
    );
    assert.ok(carolNotesEvents.events.length >= 1, "Carol sees her own actor-scoped meet.attendee.notes.ready event");
    assert.ok(carolNotesEvents.events.every((e) => e.audience === "actor" && e.actorid === "carol"));
    assert.equal(JSON.stringify(carolNotesEvents.events).includes(secretPreparedUpdate), false, "workspace.event.list must never leak Carol's private note content");

    const adaSeeCarolNotes = await ok<{ events: unknown[] }>("workspace.event.list", { types: ["meet.attendee.notes.ready"], limit: 20 }, ada);
    assert.equal(adaSeeCarolNotes.events.length, 0, "Owner Ada must NOT see Carol's actor-private meet.attendee.notes.ready event");
    const bobSeeCarolNotes = await ok<{ events: unknown[] }>("workspace.event.list", { types: ["meet.attendee.notes.ready"], limit: 20 }, bob);
    assert.equal(bobSeeCarolNotes.events.length, 0, "Member Bob must NOT see Carol's actor-private meet.attendee.notes.ready event");

    // 5e. Outbox contains our agent-host business events (`meet.poll.closed`, `meet.agent.appointed`, `identity.delegation.appointed`).
    const outboxEvents = await ok<{ events: { type: string }[] }>(
      "workspace.event.list",
      { types: ["meet.poll.closed", "meet.agent.appointed", "identity.delegation.appointed"], limit: 50 },
      ada,
    );
    const seenTypes = new Set(outboxEvents.events.map((e) => e.type));
    assert.ok(seenTypes.has("meet.poll.closed"), "meet.poll.closed recorded in outbox");
    assert.ok(seenTypes.has("meet.agent.appointed"), "meet.agent.appointed recorded in outbox");
    assert.ok(seenTypes.has("identity.delegation.appointed"), "identity.delegation.appointed recorded in outbox");
  });
}
