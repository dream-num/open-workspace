import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { AgentState, MayAppoint } from "@open-workspace/core/call-agent";
import { CALL_AGENT_BOUNDS, CALL_ROLE_ACTS } from "@open-workspace/core/call-agent";
import type { CallSnapshot, JoinAnswer, ParticipantView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mediaStandIn } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * The host appoints their agent (MA1, second step; docs/requirements-agent-host.md: HAT-25 and HAT-28 as far as the
 * server goes, HAT-01 and HAT-02 as Meet sees them; AGH-002 to AGH-004, AGH-102, AGH-103, AGH-105, AGH-175, AGH-302),
 * on both databases, over HTTP and MCP, against Identity's AX1 keeper of agent delegations. The media service is the
 * stand-in of rtc-media.testing.ts. No audio flows.
 */

interface Appointment { delegation?: AgentDelegation; participant?: ParticipantView; state?: AgentState; waiting?: boolean; settings?: Record<string, unknown>; appoint?: MayAppoint }
type Answer = { status: number; body: any };

async function workspace(t: TestContext, engine: "sqlite" | "postgres", options: { media?: boolean } = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44001 }, webRtcServer: true });
  let accounts!: AgentAccounts, registry!: CapabilityRegistry, delegations!: AgentDelegations;
  const probe: ServerModule = {
    manifest: { id: "meetagentprobe", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [AGENT_ACCOUNTS, CAPABILITIES, AGENT_DELEGATIONS] },
    start(_ctx, services) {
      accounts = services.get(AGENT_ACCOUNTS); registry = services.get(CAPABILITIES); delegations = services.get(AGENT_DELEGATIONS);
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-meet-agent-tests", WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,meetagentprobe",
    WORKSPACE_WORKER: "embedded", WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    ...(options.media !== false && { WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, probe]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const who: Record<string, Headers> = { olga: await app.person("olga", "owner") };
  for (const id of ["ada", "bob", "cho", "dan"]) who[id] = await app.person(id, "member");
  // Ada and Bob have a Workspace Agent each; Dan never opened his.
  const mochi = await accounts.open("default", { id: "ada", name: "ada" }, "Mochi");
  const pixel = await accounts.open("default", { id: "bob", name: "bob" }, "Pixel");
  const http = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const answer = await app.capability(id, input, who[as]);
    assert.equal(answer.status, 200, `${id} as ${as}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result && !body.result.isError, `${id} as ${as}: ${JSON.stringify(body)}`);
    return JSON.parse(body.result.content[0].text) as T;
  };
  /** A refusal over HTTP and over MCP, which must agree. */
  async function refused(id: string, input: object, as: string, status: number, says?: RegExp) {
    const answer: Answer = await app.capability(id, input, who[as]);
    assert.equal(answer.status, status, `${id} as ${as}: ${JSON.stringify(answer.body)}`);
    if (says) assert.match(JSON.stringify(answer.body), says);
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result?.isError || body.error, `${id} over MCP as ${as} was not refused: ${JSON.stringify(body)}`);
  }
  async function meeting(host: string, input: Record<string, unknown> = {}) {
    const made = await http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "Monday review", cohosts: ["bob"], invitees: ["cho"], ...input }, host);
    return made.meeting;
  }
  const join = async (code: string, as: string) => (await http<{ join: JoinAnswer }>("meet.session.join", { code, clientKind: "page" }, as)).join;
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }
  /** The events of a type, in the order they were published: the outbox lists the newest first. */
  const events = async (type: string) => ((await app.database.work.outbox.list({ workspace: "default", type, limit: 200 })) as unknown as { data: Record<string, any> }[]).reverse();
  const agentsIn = async (call: string, as: string) => (await http<CallSnapshot>("rtc.call.get", { call }, as)).participants.filter((each) => each.kind === "agent" && each.admission === "admitted");
  const acting = (person: string, agent: { id: string; label: string }): ExecutionContext => ({ workspace: "default", actor: { id: person, name: person, kind: "person", agent: { id: agent.id, name: agent.label } },
    scopes: ["read", "write"], channel: "automation", requestId: randomUUID() });
  const standingDelegations = () => app.database.apps.delegations!.standing(undefined, 100);
  return { app, media, delegations, standingDelegations, who, http, tool, refused, meeting, join, eventually, events, agentsIn, acting, mochi, pixel, registry: () => registry };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-25: the host appoints before the meeting, the call starts, and the agent is in it as "Mochi · ada's agent", a co-host marked as an agent`, async (t) => {
    const ws = await workspace(t, engine);
    const { id, code } = await ws.meeting("ada");
    // Before anyone appointed: the host may, and nobody else is offered it (AGH-002, AGH-102).
    assert.deepEqual((await ws.http<Appointment>("meet.agent.get", { meeting: id }, "ada")).appoint, { allowed: true });
    for (const [person, reason] of [["bob", "not_host"], ["cho", "not_host"]] as const) {
      assert.equal((await ws.tool<Appointment>("meet.agent.get", { meeting: id }, person)).appoint?.reason, reason);
      // HAT-01: Bob, a co-host, tries to appoint his agent, and is refused.
      await ws.refused("meet.agent.appoint", { meeting: id }, person, 403, /host/);
    }
    await ws.refused("meet.agent.get", { meeting: id }, "dan", 404);

    // Ada appoints over MCP. Nothing joins anything yet: the appointment waits for the meeting's next call.
    const waiting = await ws.tool<Appointment>("meet.agent.appoint", { meeting: id }, "ada");
    assert.deepEqual({ waiting: waiting.waiting, delegation: waiting.delegation }, { waiting: true, delegation: undefined });
    assert.equal((await ws.http<Appointment>("meet.agent.get", { meeting: id }, "bob")).waiting, true);
    assert.equal((await ws.standingDelegations()).length, 0);

    // Bob is the first to arrive and opens the call: the appointment is made in Ada's name all the same.
    const bob = await ws.join(code, "bob");
    const call = bob.call.id;
    const there = await ws.eventually(() => ws.http<Appointment>("meet.agent.get", { call }, "bob"), (answer) => answer.participant?.endpoints[0]?.state === "connected", "the agent is in the call, held by a worker");
    assert.deepEqual({ by: there.delegation!.appointedBy, source: there.delegation!.source, role: there.delegation!.role, place: there.delegation!.place, agent: there.delegation!.agent },
      { by: "ada", source: "policy", role: "host", place: { type: "rtc.call", id: call }, agent: { kind: "personal", id: ws.mochi.id, name: "Mochi", person: "ada" } });
    assert.ok(there.delegation!.expiresAt! <= Date.now() + 24 * 3_600_000 + 1000 && there.delegation!.expiresAt! > Date.now() + 23 * 3_600_000, "it ends after 24 hours at the latest (AGH-003)");
    // What it does without asking, asks about and never does starts as the role's offer says.
    for (const act of CALL_ROLE_ACTS.host) assert.ok(there.delegation![act.starts].includes(act.capability), `${act.capability} starts as ${act.starts}`);
    assert.deepEqual({ kind: there.participant!.kind, role: there.participant!.role, name: there.participant!.user.name, of: there.participant!.agent?.of, hosting: there.participant!.agent?.hosting, state: there.state, waiting: there.waiting },
      { kind: "agent", role: "cohost", name: "Mochi · ada's agent", of: "ada", hosting: true, state: "idle", waiting: false });
    // rtc.call.get gives the kind agent, over HTTP and MCP, and no video or audio track exists.
    const snapshot = await ws.tool<CallSnapshot>("rtc.call.get", { call }, "bob");
    assert.deepEqual(snapshot.participants.filter((each) => each.kind === "agent").map((each) => [each.id, each.user.id, each.endpoints.map((endpoint) => endpoint.clientKind)]), [[there.participant!.id, ws.mochi.id, ["agent"]]]);
    assert.deepEqual(ws.media.objects(call).filter((entry) => entry.endpointId === there.participant!.endpoints[0].id), []);
    const appointed = (await ws.events("meet.agent.appointed")).filter((event) => event.data.call === call);
    assert.deepEqual(appointed.map((event) => ({ delegation: event.data.delegation, account: event.data.account, by: event.data.by })), [{ delegation: there.delegation!.id, account: ws.mochi.id, by: "ada" }]);

    // Everyone in the call reads who hosts; what the host chose is the hosts' to read.
    await ws.join(code, "cho");
    const forCho = await ws.http<Appointment>("meet.agent.get", { call }, "cho");
    assert.deepEqual({ delegation: forCho.delegation?.id, settings: forCho.settings, reason: forCho.appoint?.reason }, { delegation: there.delegation!.id, settings: undefined, reason: "not_host" });

    // Mochi has no role in Ada's other meetings (HAT-01), and Bob's agent is refused while Ada's hosts (AGH-025).
    const other = await ws.meeting("ada");
    const elsewhere = (await ws.join(other.code, "ada")).call.id;
    await wait(300);
    assert.deepEqual(await ws.agentsIn(elsewhere, "ada"), []);
    assert.equal((await ws.http<Appointment>("meet.agent.get", { call: elsewhere }, "ada")).delegation, undefined);
    await ws.refused("meet.agent.appoint", { call }, "bob", 403);
    assert.deepEqual((await ws.agentsIn(call, "bob")).map((each) => each.user.id), [ws.mochi.id]);
  });

  test(`${engine}: hold, resume, change and stop: who may each, what programs are told, and that an agent does none of it for itself`, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const call = (await ws.join(code, "ada")).call.id;
    await ws.join(code, "bob");
    await ws.join(code, "cho");
    // In the call, from the host's controls. Appointing again answers the appointment in force.
    const first = await ws.http<Appointment>("meet.agent.appoint", { call, notes: true }, "ada");
    assert.deepEqual({ source: first.delegation!.source, waiting: first.waiting, settings: first.settings }, { source: "consent", waiting: false, settings: { series: false, notes: true } });
    assert.equal((await ws.tool<Appointment>("meet.agent.appoint", { call }, "ada")).delegation!.id, first.delegation!.id);
    assert.equal((await ws.events("meet.agent.appointed")).length, 1);
    const id = first.delegation!.id;

    // Change: only the appointer, at the revision read, within what the role may be given (AGH-171).
    const lists = { free: [...first.delegation!.free, "rtc.participant.remove"], ask: first.delegation!.ask.filter((each) => each !== "rtc.participant.remove"), never: first.delegation!.never };
    await ws.refused("meet.agent.update", { call, revision: 1, lists }, "bob", 403);
    await ws.refused("meet.agent.update", { call, revision: 7, lists }, "ada", 409);
    await ws.refused("meet.agent.update", { call, revision: 1, lists: { ...lists, free: [...lists.free, "meet.meeting.update"], never: lists.never.filter((each) => each !== "meet.meeting.update") } }, "ada", 400, /at most never/);
    const changed = await ws.tool<Appointment>("meet.agent.update", { call, revision: 1, lists, quiet: true, language: "en" }, "ada");
    assert.deepEqual({ revision: changed.delegation!.revision, removes: changed.delegation!.free.includes("rtc.participant.remove"), settings: changed.settings },
      { revision: 2, removes: true, settings: { series: false, notes: true, language: "en", quiet: true } });
    assert.deepEqual((await ws.events("meet.agent.updated")).map((event) => event.data), [{ call, delegation: id, account: ws.mochi.id, revision: 2 }]);

    // Hold: any co-host takes over; a participant does not. Resume: the appointer alone (AGH-175).
    await ws.refused("meet.agent.hold", { call }, "cho", 403);
    assert.deepEqual(await ws.tool("meet.agent.hold", { call }, "bob"), { state: "held" });
    assert.deepEqual(await ws.http("meet.agent.hold", { call }, "ada"), { state: "held" });
    assert.equal((await ws.http<Appointment>("meet.agent.get", { call }, "cho")).state, "held");
    await ws.refused("meet.agent.resume", { call }, "bob", 403);
    assert.deepEqual(await ws.http("meet.agent.resume", { call }, "ada"), { state: "idle" });
    assert.deepEqual((await ws.events("meet.agent.held")).map((event) => event.data), [
      { call, delegation: id, account: ws.mochi.id, by: "bob", held: true }, { call, delegation: id, account: ws.mochi.id, by: "ada", held: false }]);

    // No agent appoints, widens its lists or lifts its hold, whoever it acts for (AGH-013): refused by Meet itself.
    const agent = ws.acting("ada", ws.mochi);
    await ws.http("meet.agent.hold", { call }, "ada");
    for (const [capability, input] of [["meet.agent.appoint", { call }], ["meet.agent.update", { call, revision: 2, lists }], ["meet.agent.resume", { call }]] as const) {
      await assert.rejects(ws.registry().execute(capability, input, agent), (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden", capability);
    }
    assert.equal((await ws.http<Appointment>("meet.agent.get", { call }, "ada")).state, "held", "still held");

    // An app acting for Ada with plain read and write scopes does none of it: these are Ada's acts in person (CA1's review).
    const helper = await ws.app.app("Helper", ws.who.ada, "read write");
    for (const [capability, input] of [["meet.agent.appoint", { call }], ["meet.agent.update", { call, revision: 2, lists }], ["meet.agent.hold", { call }],
      ["meet.agent.resume", { call }], ["meet.agent.stop", { call }]] as const) {
      const answer = await ws.app.capability(capability, input, helper.headers);
      assert.equal(answer.status, 403, `${capability}: ${JSON.stringify(answer.body)}`);
      assert.match(JSON.stringify(answer.body), /in person/, capability);
    }
    const asApp = await ws.app.capability("meet.agent.get", { call }, helper.headers);
    assert.equal(asApp.body.appoint.reason, "not_in_person");
    assert.equal((await ws.http<Appointment>("meet.agent.get", { call }, "ada")).state, "held", "the app changed nothing");

    // Stop: a participant may not; a co-host may. It lands in the request: the agent has left, and its endpoint is closed.
    await ws.refused("meet.agent.stop", { call }, "cho", 403);
    const asked = Date.now(), before = ws.media.count("endpoint.close");
    const stopped = await ws.tool<Appointment>("meet.agent.stop", { call }, "bob");
    assert.ok(Date.now() - asked < CALL_AGENT_BOUNDS.stopSeconds * 1000, "within five seconds (AGH-302)");
    assert.deepEqual({ id: stopped.delegation!.id, ended: stopped.delegation!.ended, by: stopped.delegation!.endedBy }, { id, ended: "stopped", by: "bob" });
    assert.deepEqual(await ws.agentsIn(call, "ada"), []);
    assert.equal(ws.media.count("endpoint.close"), before + 1);
    const after = await ws.http<Appointment>("meet.agent.get", { call }, "ada");
    assert.deepEqual({ delegation: after.delegation, participant: after.participant, appoint: after.appoint }, { delegation: undefined, participant: undefined, appoint: { allowed: true } });
    assert.deepEqual((await ws.events("meet.agent.stopped")).map((event) => event.data), [{ call, delegation: id, account: ws.mochi.id, by: "bob", reason: "stopped" }]);
    await ws.refused("meet.agent.stop", { call }, "ada", 404);
    await ws.refused("meet.agent.hold", { call }, "ada", 404);

    // An administrator who is not in the call stops it too, and so does a revocation made elsewhere, as My agents will.
    const second = await ws.http<Appointment>("meet.agent.appoint", { call }, "ada");
    assert.notEqual(second.delegation!.id, id, "an appointment of its own");
    assert.equal((await ws.http<Appointment>("meet.agent.stop", { call }, "olga")).delegation!.endedBy, "olga");
    assert.deepEqual(await ws.agentsIn(call, "ada"), []);
    const third = await ws.http<Appointment>("meet.agent.appoint", { call }, "ada");
    const revoked = Date.now();
    await ws.delegations.end({ workspace: "default", actor: { id: "ada", name: "ada", kind: "person" }, scopes: [], channel: "page", requestId: randomUUID() }, third.delegation!.id, "stopped");
    await ws.eventually(() => ws.agentsIn(call, "ada"), (agents) => agents.length === 0, "the agent left once its appointment was revoked", 5000);
    assert.ok(Date.now() - revoked < CALL_AGENT_BOUNDS.stopSeconds * 1000);
    await ws.eventually(() => ws.events("meet.agent.stopped"), (events) => events.length === 3, "everyone is told of each end once");
  });

  test(`${engine}: HAT-02: the appointment ends with its call, a late act finds none, and a series' next occurrence gets one of its own`, async (t) => {
    const ws = await workspace(t, engine);
    const weekly = await ws.meeting("ada", { start: Date.now() + 3_600_000, end: Date.now() + 7_200_000, recurrence: "FREQ=WEEKLY" });
    await ws.refused("meet.agent.appoint", { meeting: (await ws.meeting("ada")).id, series: true }, "ada", 400, /repeats/);
    assert.deepEqual((await ws.http<Appointment>("meet.agent.appoint", { meeting: weekly.id, series: true }, "ada")).settings, { series: true });
    const first = (await ws.join(weekly.code, "ada")).call.id;
    const one = await ws.eventually(() => ws.http<Appointment>("meet.agent.get", { call: first }, "ada"), (answer) => answer.delegation !== undefined, "the first occurrence's appointment");
    // The call ends: so does the appointment, for that reason, and the agent is gone with it.
    await ws.http("rtc.call.end", { call: first }, "ada");
    const ended = await ws.eventually(() => ws.events("meet.agent.stopped"), (events) => events.length === 1, "the appointment ended with the call");
    assert.deepEqual(ended[0].data, { call: first, delegation: one.delegation!.id, account: ws.mochi.id, reason: "place_ended" });
    assert.equal((await ws.delegations.get("default", one.delegation!.id))?.ended, "place_ended");
    await ws.refused("meet.agent.hold", { call: first }, "ada", 404);
    await ws.refused("meet.agent.appoint", { call: first }, "ada", 409, /ended/);
    // The series still waits, and the meeting held again gets an appointment of its own.
    assert.equal((await ws.http<Appointment>("meet.agent.get", { meeting: weekly.id }, "ada")).waiting, true);
    const second = (await ws.join(weekly.code, "ada")).call.id;
    assert.notEqual(second, first);
    const two = await ws.eventually(() => ws.http<Appointment>("meet.agent.get", { call: second }, "ada"), (answer) => answer.delegation !== undefined, "the second occurrence's appointment");
    assert.notEqual(two.delegation!.id, one.delegation!.id);
    assert.deepEqual(two.delegation!.place, { type: "rtc.call", id: second });
    // Stopping by call stops only this occurrence; the recurring series still waits until stopped by meeting.
    await ws.http("meet.agent.stop", { call: second }, "ada");
    const stillWaiting = await ws.http<Appointment>("meet.agent.get", { meeting: weekly.id }, "ada");
    assert.deepEqual({ waiting: stillWaiting.waiting, delegation: stillWaiting.delegation }, { waiting: true, delegation: undefined });
    await ws.http("meet.agent.stop", { meeting: weekly.id }, "ada");
    const quiet = await ws.http<Appointment>("meet.agent.get", { meeting: weekly.id }, "ada");
    assert.deepEqual({ waiting: quiet.waiting, delegation: quiet.delegation }, { waiting: false, delegation: undefined });
    // A waiting appointment is taken back by naming the meeting.
    const single = await ws.meeting("ada");
    await ws.http("meet.agent.appoint", { meeting: single.id }, "ada");
    await ws.refused("meet.agent.stop", { meeting: single.id }, "bob", 403);
    assert.deepEqual(await ws.tool("meet.agent.stop", { meeting: single.id }, "ada"), { waiting: false });
    const call = (await ws.join(single.code, "ada")).call.id;
    await wait(500);
    assert.deepEqual(await ws.agentsIn(call, "ada"), [], "nothing was appointed to the call that followed");
  });

  test(`${engine}: HAT-28: appointing is refused with its reason where the organization forbids it, the host has no agent, or hearing is asked for (AGH-105)`, async (t) => {
    const ws = await workspace(t, engine);
    const { id, code } = await ws.meeting("ada");
    const call = (await ws.join(code, "ada")).call.id;
    // Naming neither a call nor a meeting is refused at runtime (schemas omit top-level anyOf for MCP clients).
    for (const capability of ["meet.agent.appoint", "meet.agent.get", "meet.agent.stop"]) {
      await ws.refused(capability, {}, "ada", 400, /Name a call or a meeting/);
    }
    // Hearing is MA2's: it is not taken and quietly dropped.
    await ws.refused("meet.agent.appoint", { call, hear: true }, "ada", 503, /call voice service/);
    // Dan hosts a meeting and never opened his agent.
    const dans = await ws.meeting("dan", { cohosts: [], invitees: [] });
    assert.equal((await ws.http<Appointment>("meet.agent.get", { meeting: dans.id }, "dan")).appoint?.reason, "no_agent");
    await ws.refused("meet.agent.appoint", { meeting: dans.id }, "dan", 409, /no Workspace Agent/);
    // The organization turns hosting agents off: the host is told so, before and at appointing, and nothing is made.
    await ws.http("admin.setting.change", { key: "meet.agentHosting", value: false, expectedVersion: 0 }, "olga");
    const off = await ws.http<Appointment>("meet.agent.get", { call }, "ada");
    assert.deepEqual({ allowed: off.appoint?.allowed, reason: off.appoint?.reason }, { allowed: false, reason: "organization" });
    assert.match(off.appoint!.message!, /organization does not let agents host/);
    await ws.refused("meet.agent.appoint", { call }, "ada", 403, /organization does not let agents host/);
    await ws.refused("meet.agent.appoint", { meeting: id }, "ada", 403);
    assert.equal((await ws.standingDelegations()).length, 0);
    assert.deepEqual(await ws.agentsIn(call, "ada"), []);
  });

  test(`${engine}: HAT-28: a deployment without a media service shows appointing disabled with the reason, and appoints nobody (AGH-105)`, async (t) => {
    const ws = await workspace(t, engine, { media: false });
    const { id, code } = await ws.meeting("ada");
    const before = await ws.tool<Appointment>("meet.agent.get", { meeting: id }, "ada");
    assert.deepEqual({ allowed: before.appoint?.allowed, reason: before.appoint?.reason }, { allowed: false, reason: "no_media" });
    assert.match(before.appoint!.message!, /no media service/);
    await ws.refused("meet.agent.appoint", { meeting: id }, "ada", 503, /no media service/);
    const call = (await ws.join(code, "ada")).call.id;
    await ws.refused("meet.agent.appoint", { call }, "ada", 503, /no media service/);
    assert.equal((await ws.standingDelegations()).length, 0, "no appointment was kept for an agent that cannot join");
    assert.deepEqual(await ws.agentsIn(call, "ada"), []);
  });
}
