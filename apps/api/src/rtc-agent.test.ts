import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { CallSnapshot, JoinAnswer, ParticipantView } from "@open-workspace/core/call";
import { CALL_AGENT_BOUNDS, type SignalingLive } from "@open-workspace/core/call-agent";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CALL_AGENTS, CALL_VOICE_SESSIONS, type CallAgents, type CallVoiceSessions } from "@open-workspace/server-core/call-agents";
import { CALL_ATTENDANCE, CALLS, type CallAttendance, type Calls } from "@open-workspace/server-core/calls";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { KEPT_CONNECTIONS, type KeptConnections } from "@open-workspace/server-core/kept-connections";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mediaStandIn, signalingClient } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * The agent joins (MA1; docs/requirements-agent-host.md: HAT-25 to HAT-28 as far as calls go; AGH-100, AGH-103 to
 * AGH-105, AGH-302, AGH-305), on both databases, through the calls' port, over HTTP and MCP and on the signaling
 * channel. Meet's appointment stands on this in its own tests; here a fixture is the place's module: it keeps the
 * appointments, as AX1's keeper will, and asks RTC for the agent's place. The media service is the stand-in of
 * rtc-media.testing.ts, which holds an agent's endpoint to three seconds as services/media does. Nothing carries
 * audio: an agent has no track before MA3.
 */

const people = ["ada", "bob", "cho"] as const;
const person = (id: string): ExecutionContext => ({ workspace: "default", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID() });
const code = (expected: string) => (error: unknown) => error instanceof WorkspaceError && error.code === expected;

async function workspace(t: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}, withMedia = true) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44001 }, webRtcServer: true });
  let voices!: CallVoiceSessions;
  // The calls whose session a need of the test's wants, as captions turned on will (MA2); `failing` makes it throw.
  const captions = new Set<string>(), failing = new Set<string>();
  let calls!: Calls, agents!: CallAgents, accounts!: AgentAccounts, keeper!: KeptConnections, registry!: CapabilityRegistry, attendance!: CallAttendance;
  const roster = new Map<string, Set<string>>();
  // The appointments, kept as a place's module would have the delegations keep them: in force until ended.
  const appointments = new Map<string, AgentDelegation>();
  const ended: { id: string; reason: string; by: string }[] = [];
  const delegations: Pick<AgentDelegations, "inForce" | "end"> = {
    async inForce(_workspace, place) { return [...appointments.values()].filter((each) => each.place.id === place.id && each.endedAt === undefined); },
    async end(context, id, reason) {
      const found = appointments.get(id)!;
      if (found.endedAt === undefined) { Object.assign(found, { endedAt: Date.now(), ended: reason }); ended.push({ id, reason, by: context.actor.id }); }
      return found;
    },
  };
  const fixture: ServerModule = {
    manifest: { id: "agentfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS, CALL_AGENTS, CALL_VOICE_SESSIONS, AGENT_ACCOUNTS, KEPT_CONNECTIONS, CAPABILITIES, CALL_ATTENDANCE], provides: [AGENT_DELEGATIONS] },
    start(_ctx, services) {
      calls = services.get(CALLS); agents = services.get(CALL_AGENTS); accounts = services.get(AGENT_ACCOUNTS); keeper = services.get(KEPT_CONNECTIONS);
      registry = services.get(CAPABILITIES); attendance = services.get(CALL_ATTENDANCE); voices = services.get(CALL_VOICE_SESSIONS);
      voices.need({ name: "agentfixture.captions", async wanted(_workspace, call) {
        if (failing.has(call)) throw new Error("The captions cannot be read now.");
        return captions.has(call);
      } });
      services.provide(AGENT_DELEGATIONS, delegations as AgentDelegations);
      calls.origin({ type: "meet.meeting", async admit(ctx, origin) {
        const members = roster.get(origin.id);
        return { outcome: members?.has(ctx.actor.id) ? "admit" : "deny", role: [...members ?? []][0] === ctx.actor.id ? "host" : "participant", source: "room.member", reason: "On the room's roster" };
      } });
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-rtc-agent-tests", WORKSPACE_MODULES: "organization,authorization,admin,rtc,agentfixture",
    // The workers run in this process, as on a small deployment: they hold the calls' voice sessions.
    WORKSPACE_WORKER: "embedded", WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    ...(withMedia && { WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }), ...variables,
  }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const who = {} as Record<(typeof people)[number], Headers>;
  for (const id of people) who[id] = await app.person(id, "member");
  const http = async <T = any>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await app.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = any>(id: string, input: object, headers: Headers): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers);
    assert.ok(body.result && !body.result.isError, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text) as T;
  };
  async function start(members: string[]) {
    const room = randomUUID();
    roster.set(room, new Set(members));
    return { room, call: await calls.start(person(members[0]), { mode: "meeting", origin: { type: "meet.meeting", id: room }, operationId: randomUUID() }) };
  }
  /** The person's agent appointed to host a call, as Meet does once it checked that the person hosts it. */
  async function appoint(owner: string, call: string, name = "Mochi") {
    const account = await accounts.open("default", { id: owner, name: owner }, name);
    const delegation: AgentDelegation = { id: randomUUID(), workspace: "default", place: { type: "rtc.call", id: call }, role: "host", appointedBy: owner,
      agent: { kind: "personal", id: account.id, name: account.name, person: owner }, free: [], ask: [], never: [], source: "consent", startsAt: Date.now() - 1, expiresAt: Date.now() + 3_600_000, revision: 1 };
    appointments.set(delegation.id, delegation);
    const participant = await agents.join(person(owner), call, delegation, { id: account.id, name: account.label, of: owner, hosting: true, face: { shape: "cat", color: "#1a73e8", eyes: "#ffffff" } });
    return { account, delegation, participant };
  }
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }
  const snapshot = (call: string, headers: Headers) => http<CallSnapshot>("rtc.call.get", { call }, headers);
  const agentOf = (view: Pick<CallSnapshot, "participants">) => view.participants.filter((participant) => participant.kind === "agent");
  /** The events of a type, in the order they were published: the outbox lists the newest first. */
  const events = async (type: string) => ((await app.database.work.outbox.list({ workspace: "default", type, limit: 200 })) as unknown as { data: Record<string, unknown> }[]).reverse();
  /** A device's signaling connection, with the live messages it was sent. */
  async function connect(headers: Headers, joined: JoinAnswer) {
    assert.equal(joined.media.state, "ready", JSON.stringify(joined.media));
    const client = await signalingClient(t, port, headers, { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    const opened = await client.ok("session.open", { grant: joined.grant! });
    /** The live messages the device was sent so far, in order. */
    const lives = () => (client.received as unknown as SignalingLive[]).filter((message) => message.event === "live").flatMap((message) => message.messages);
    return { client, opened, lives };
  }
  /**
   * The worker that holds a call's voice session dies: its lease stands until it runs out, and nobody renews it. Here
   * the lease is given to a holder that does not exist, which is what the others see of a dead one; the process that
   * held it finds the lease another's at its next round and lets go without a word, as one cut off from its lease does.
   */
  async function killHolder(call: string, lastsMs: number) { return killHolders([call], lastsMs); }
  /**
   * The same for several calls at once, as when the one worker that held them all dies. `countedMs`: how long the dead
   * process still counts as one among those that share the work, by its own lease.
   */
  async function killHolders(list: string[], lastsMs: number, countedMs = lastsMs) {
    const cluster = app.database.cluster, dead = "a-worker-that-died";
    const at = await cluster.now();
    await cluster.takeLease(`kept-process:${dead}`, dead, at, at + countedMs);
    for (const call of list) {
      const name = `kept:rtc.voice:${call}:default`;
      const lease = await cluster.lease(name);
      assert.equal(lease?.holder, keeper.holder, "this process held the session");
      await cluster.releaseLease(name, keeper.holder);
      await cluster.takeLease(name, dead, at, at + lastsMs);
    }
    const died = Date.now();
    await eventually(() => keeper.held("rtc.voice"), (held) => list.every((call) => !held.includes(`${call}:default`)), "the process let go of leases that are another's");
    return died;
  }
  return { captions, failing, voices: () => voices, app, media, port, who, http, tool, start, appoint, eventually, snapshot, agentOf, events, connect, killHolder, killHolders, roster, appointments, ended, delegations,
    calls: () => calls, agents: () => agents, keeper: () => keeper, registry: () => registry, attendance: () => attendance, rtc: app.database.rtc };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-25: an appointed agent is a participant of the kind agent, a co-host with an endpoint the server holds, and nobody joins as one`, async (t) => {
    const ws = await workspace(t, engine);
    const { call } = await ws.start(["ada", "bob"]);
    const ada = await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.bob);
    const { account, delegation, participant } = await ws.appoint("ada", call.id);
    assert.equal(participant.kind, "agent");
    assert.deepEqual(participant.agent, { of: "ada", hosting: true, face: { shape: "cat", color: "#1a73e8", eyes: "#ffffff" } });
    assert.equal(participant.user.id, account.id, "its user is the agent's account");
    assert.match(participant.user.name, /^Mochi · .*agent$/, "a client that knows no kind still reads whose agent it is");
    assert.equal(participant.role, "cohost");
    assert.deepEqual(participant.endpoints.map(({ clientKind, mode }) => ({ clientKind, mode })), [{ clientKind: "agent", mode: "publish" }]);

    // Everyone in the call reads the same, over HTTP and MCP, once a worker holds the agent.
    const held = await ws.eventually(() => ws.snapshot(call.id, ws.who.bob), (view) => ws.agentOf(view)[0]?.endpoints[0]?.state === "connected", "a worker holds the agent's endpoint");
    const overMcp = await ws.tool<CallSnapshot>("rtc.call.get", { call: call.id }, ws.who.ada);
    for (const view of [held, overMcp]) {
      const [agent, ...more] = ws.agentOf(view);
      assert.equal(more.length, 0, "one agent, one tile");
      assert.deepEqual({ id: agent.id, kind: agent.kind, role: agent.role, admission: agent.admission, of: agent.agent?.of, hosting: agent.agent?.hosting },
        { id: participant.id, kind: "agent", role: "cohost", admission: "admitted", of: "ada", hosting: true });
      assert.equal(view.participants.filter((each) => each.kind === undefined).length, 2, "people have no kind, as before");
    }
    assert.ok((await ws.events("rtc.participant.admitted")).some((event) => event.data.participant === participant.id && event.data.role === "cohost"));
    assert.ok((await ws.events("rtc.endpoint.changed")).some((event) => event.data.participant === participant.id && event.data.state === "connected" && event.data.reason === "held"));

    // It publishes nothing: no track of the agent's exists, and no media object is its endpoint's.
    const { opened, lives } = await ws.connect(ws.who.ada, ada);
    assert.deepEqual(opened.producers.filter((producer) => producer.participant === participant.id), []);
    assert.deepEqual(ws.media.objects(call.id).filter((entry) => entry.endpointId === participant.endpoints[0].id), []);
    // Its state reaches every device as a live message.
    assert.deepEqual(await ws.eventually(lives, (messages) => messages.length > 0, "a live message"), [{ type: "agent.state", participant: participant.id, state: "idle" }]);

    // Appointing again answers the same participant; a second hosting agent is refused, whoever it is (AGH-025).
    const again = await ws.agents().join(person("ada"), call.id, delegation, { id: account.id, name: account.label, of: "ada", hosting: true });
    assert.equal(again.id, participant.id);
    await assert.rejects(ws.appoint("bob", call.id, "Pixel"), code("conflict"));
    assert.equal(ws.agentOf(await ws.snapshot(call.id, ws.who.ada)).length, 1);

    // The kind `agent` is the server's own (AGH-100): no join takes it, by a capability or through the port, and
    // nobody joins with the agent's endpoint or in the agent's name.
    assert.equal((await ws.app.capability("rtc.call.join", { call: call.id, clientKind: "agent" }, ws.who.bob)).status, 400);
    await assert.rejects(ws.calls().join(person("bob"), call.id, { clientKind: "agent" as never }), code("invalid_input"));
    await assert.rejects(ws.calls().join(person("bob"), call.id, { endpoint: participant.endpoints[0].id }), code("not_found"));
    await assert.rejects(ws.calls().join({ ...person(account.id), actor: { id: account.id, name: account.label, kind: "agent" } }, call.id), code("not_found"));
    const after = ws.agentOf(await ws.snapshot(call.id, ws.who.ada));
    assert.deepEqual(after.map((agent) => agent.endpoints.map((endpoint) => endpoint.clientKind)), [["agent"]]);

    // A call the agent acts in is answered by its own participant: as a co-host it stops Bob's microphone, and it
    // moderates neither itself nor anyone in a call it is not appointed to (AGH-103).
    const acting: ExecutionContext = { ...person("ada"), actor: { id: "ada", name: "ada", kind: "person", agent: { id: account.id, name: account.label } } };
    const bob = held.participants.find((each) => each.user.id === "bob")!;
    const stopped = await ws.registry().execute("rtc.participant.restrict", { call: call.id, participant: bob.id, stop: ["audio"] }, acting) as { participant: ParticipantView };
    assert.equal(stopped.participant.stopped.audio, true);
    await assert.rejects(ws.registry().execute("rtc.participant.restrict", { call: call.id, participant: participant.id, stop: ["audio"] }, acting), code("forbidden"));
    const other = await ws.start(["bob", "cho"]);
    await ws.http("rtc.call.join", { call: other.call.id }, ws.who.bob);
    const cho = (await ws.http<JoinAnswer>("rtc.call.join", { call: other.call.id }, ws.who.cho)).participant;
    await assert.rejects(ws.registry().execute("rtc.participant.restrict", { call: other.call.id, participant: cho, stop: ["audio"] }, acting), code("not_found"));

    // HAT-28 where Ada hosts: the run started under this call's appointment acts in this call alone, through the agent's
    // participant. In another call Ada hosts, it is refused, though Ada could do it herself; a run of Ada's agent that is
    // no appointment's is Ada's own there, by her ordinary rules (docs/design/agent-host.md, section 2).
    const marked = withAppointment(acting, delegation);
    const own = await ws.registry().execute("rtc.participant.restrict", { call: call.id, participant: bob.id, stop: ["video"] }, marked) as { participant: ParticipantView };
    assert.equal(own.participant.stopped.video, true);
    const hers = await ws.start(["ada", "cho"]);
    await ws.http("rtc.call.join", { call: hers.call.id }, ws.who.ada);
    const choThere = (await ws.http<JoinAnswer>("rtc.call.join", { call: hers.call.id }, ws.who.cho)).participant;
    await assert.rejects(ws.registry().execute("rtc.participant.restrict", { call: hers.call.id, participant: choThere, stop: ["audio"] }, marked), code("not_found"));
    await assert.rejects(ws.registry().execute("rtc.call.end", { call: hers.call.id }, marked), code("not_found"));
    assert.equal((await ws.snapshot(hers.call.id, ws.who.ada)).call.state, "active");
    const asAda = await ws.registry().execute("rtc.participant.restrict", { call: hers.call.id, participant: choThere, stop: ["audio"] }, acting) as { participant: ParticipantView };
    assert.equal(asAda.participant.stopped.audio, true, "unmarked, it is Ada's own act in her own call");

    // Nobody acts as the agent's participant in the agent account's own name: it neither leaves nor raises a hand.
    const itself: ExecutionContext = { ...person(account.id), actor: { id: account.id, name: account.label, kind: "agent" } };
    await assert.rejects(ws.registry().execute("rtc.call.leave", { call: call.id }, itself));
    await assert.rejects(ws.registry().execute("rtc.participant.hand", { call: call.id, raised: true }, itself));
    const still = ws.agentOf(await ws.snapshot(call.id, ws.who.ada))[0];
    assert.deepEqual({ admission: still.admission, hand: still.hand }, { admission: "admitted", hand: undefined });
  });

  test(`${engine}: HAT-26: the host's tab closes and the host comes back: the agent stayed, the call went on, and the host is the same participant`, async (t) => {
    // A grace of one second, the least a deployment may set: a device that stays away that long has left.
    const ws = await workspace(t, engine, { WORKSPACE_RTC_RECONNECT_GRACE_SECONDS: "1", WORKSPACE_RTC_MEDIA_LEASE_SECONDS: "3" });
    const { call } = await ws.start(["ada", "bob"]);
    const ada = await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.bob);
    const { participant } = await ws.appoint("ada", call.id);
    const endpoint = participant.endpoints[0].id;
    await ws.eventually(() => ws.snapshot(call.id, ws.who.bob), (view) => ws.agentOf(view)[0]?.endpoints[0]?.state === "connected", "a worker holds the agent's endpoint");
    const tab = await ws.connect(ws.who.ada, ada);
    // The tab is closed without a word, as a browser does.
    tab.client.socket.close();
    const gone = await ws.eventually(() => ws.snapshot(call.id, ws.who.bob), (view) => view.participants.find((each) => each.user.id === "ada")?.admission === "left", "the host's device left after its grace");
    // The agent has no connection that could drop: it is where it was, long past the grace, and the call goes on.
    await wait(2500);
    const still = await ws.snapshot(call.id, ws.who.bob);
    assert.equal(still.call.state, "active");
    assert.deepEqual(ws.agentOf(still).map((agent) => ({ id: agent.id, admission: agent.admission, endpoints: agent.endpoints })),
      [{ id: participant.id, admission: "admitted", endpoints: [{ id: endpoint, clientKind: "agent", mode: "publish", state: "connected" }] }]);
    assert.equal(ws.agentOf(gone)[0].agent?.hosting, true, "it hosts while its appointer is away");
    // The media service still holds its lease, renewed by the holder alone and never for longer than three seconds.
    const until = ws.media.leases(call.id)[endpoint];
    assert.ok(until > Date.now() && until <= Date.now() + CALL_AGENT_BOUNDS.agentMediaLeaseSeconds * 1000 + 50, `the agent's lease: ${until - Date.now()} ms ahead`);
    assert.deepEqual(ws.media.agents(call.id), [endpoint]);
    assert.ok(ws.media.calls.filter((made) => made.method === "lease.renew").every((made) => (made.request.rooms as { endpoints: string[] }[]).every((room) => !room.endpoints.includes(endpoint))),
      "the call's own renewal never names the agent's endpoint");
    // An agent's endpoint that is reconnecting is exempt from the grace too: no signaling connection of its can come
    // back, and only its session's holder makes it connected again. Here it is made to look a minute old.
    const row = (await ws.rtc.endpoint("default", endpoint))!;
    await ws.rtc.putEndpoint({ ...row, state: "reconnecting", seenAt: Date.now() - 60_000 });
    await wait(3000);
    const kept = ws.agentOf(await ws.snapshot(call.id, ws.who.bob))[0];
    assert.deepEqual({ admission: kept.admission, endpoints: kept.endpoints.map((each) => [each.id, each.state]) }, { admission: "admitted", endpoints: [[endpoint, "reconnecting"]] });
    await ws.rtc.putEndpoint({ ...row, state: "connected" });
    // Ada comes back: the same participant, and the agent beside her as before.
    const back = await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    assert.equal(back.participant, ada.participant);
    assert.deepEqual(ws.agentOf(await ws.snapshot(call.id, ws.who.ada)).map((agent) => agent.id), [participant.id]);
  });

  test(`${engine}: HAT-27: the worker holding the agent stops, and another takes it over within 10 seconds as the same participant (AGH-305)`, async (t) => {
    // The default lease: 6 seconds, renewed every 2.
    const ws = await workspace(t, engine);
    const { call } = await ws.start(["ada", "bob"]);
    const ada = await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    const { participant } = await ws.appoint("ada", call.id);
    const endpoint = participant.endpoints[0].id;
    const state = async () => ws.agentOf(await ws.snapshot(call.id, ws.who.ada))[0]?.endpoints[0]?.state;
    await ws.eventually(state, (value) => value === "connected", "a worker holds the agent's endpoint");
    const first = (await ws.rtc.voiceSession("default", call.id))!;
    assert.deepEqual({ state: first.state, holder: first.holder }, { state: "held", holder: ws.keeper().holder });
    const { client } = await ws.connect(ws.who.ada, ada);

    // The worker dies having just renewed: its lease stands for its whole six seconds.
    const died = await ws.killHolder(call.id, 6000);
    // Meanwhile the tile shows reconnecting, and the device is told that the call changed.
    await ws.eventually(state, (value) => value === "reconnecting", "the endpoint shows as reconnecting once the holder's lease ran out", 9000);
    await ws.eventually(state, (value) => value === "connected", "another worker took the agent over", 12_000);
    const took = Date.now() - died;
    assert.ok(took <= CALL_AGENT_BOUNDS.takeoverSeconds * 1000, `taken over ${took} ms after its holder died`);
    const second = (await ws.rtc.voiceSession("default", call.id))!;
    assert.ok(second.state === "held" && second.fence > first.fence, "under a later fence");
    // The same participant and the same endpoint: no second tile, and nobody was admitted twice.
    const view = await ws.snapshot(call.id, ws.who.ada);
    assert.deepEqual(ws.agentOf(view).map((agent) => [agent.id, agent.endpoints.map((each) => each.id)]), [[participant.id, [endpoint]]]);
    assert.equal((await ws.events("rtc.participant.admitted")).filter((event) => event.data.participant === participant.id).length, 1);
    const changes = (await ws.events("rtc.endpoint.changed")).filter((event) => event.data.endpoint === endpoint).map((event) => `${event.data.state}:${event.data.reason}`);
    assert.deepEqual(changes, ["connected:held", "reconnecting:holder_lost", "connected:held"]);
    assert.ok(client.changes().some((change) => change.type === "call.changed"), "devices were told to read the call again");

    // A worker that stops cleanly says so at once: nobody waits for a lease to see the agent reconnecting.
    await ws.app.server.close();
    assert.equal((await ws.rtc.voiceSession("default", call.id))?.state, "lost");
    assert.equal((await ws.rtc.endpoint("default", endpoint))?.state, "reconnecting");
  });

  test(`${engine}: HAT-27 with four calls: the one worker that held them all dies, and another takes every one over within 10 seconds`, async (t) => {
    const ws = await workspace(t, engine);
    const calls: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { call } = await ws.start(["ada", "bob"]);
      await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
      await ws.appoint("ada", call.id);
      calls.push(call.id);
    }
    const states = () => Promise.all(calls.map(async (call) => ws.agentOf(await ws.snapshot(call, ws.who.ada))[0]?.endpoints[0]?.state));
    await ws.eventually(states, (all) => all.every((state) => state === "connected"), "a worker holds every agent");
    const fences = await Promise.all(calls.map(async (call) => (await ws.rtc.voiceSession("default", call))!.fence));
    // It dies having just renewed, and still counts as a process for 30 seconds: more than the share of the one that is left.
    const died = await ws.killHolders(calls, 6000, 30_000);
    const taken = () => Promise.all(calls.map(async (call, index) => {
      const session = await ws.rtc.voiceSession("default", call);
      return session?.state === "held" && session.fence > fences[index];
    }));
    await ws.eventually(taken, (all) => all.every(Boolean), "every session was taken over", 15_000);
    const took = Date.now() - died;
    assert.ok(took <= CALL_AGENT_BOUNDS.takeoverSeconds * 1000, `every agent was taken over ${took} ms after its holder died`);
    assert.deepEqual(await ws.eventually(states, (all) => all.every((state) => state === "connected"), "every endpoint is connected again"), ["connected", "connected", "connected", "connected"]);
    assert.deepEqual(ws.keeper().held("rtc.voice").sort(), calls.map((call) => `${call}:default`).sort());
  });

  test(`${engine}: AGH-302: a hold and a stop land at once while the worker holding the session is dead: the calling process closes the endpoint itself`, async (t) => {
    const ws = await workspace(t, engine, { WORKSPACE_RTC_MEDIA_LEASE_SECONDS: "300" });
    const { call } = await ws.start(["ada", "bob"]);
    const ada = await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    const { participant, delegation } = await ws.appoint("ada", call.id);
    const endpoint = participant.endpoints[0].id;
    await ws.eventually(() => ws.snapshot(call.id, ws.who.ada), (view) => ws.agentOf(view)[0]?.endpoints[0]?.state === "connected", "a worker holds the agent's endpoint");
    await ws.eventually(() => ws.media.leases(call.id)[endpoint], (until) => until !== undefined, "the holder renews the agent's media lease");
    const { lives } = await ws.connect(ws.who.ada, ada);

    // The worker dies and its lease stands for a minute: no process holds the session, and none will soon.
    await ws.killHolder(call.id, 60_000);
    assert.deepEqual(ws.keeper().held("rtc.voice"), []);

    // The media service ends the agent's endpoint by itself: three seconds, though the room's lease is 300.
    const renewed = Date.now();
    await ws.eventually(() => { ws.media.expire(); return ws.media.leases(call.id)[endpoint]; }, (until) => until === undefined, "the agent's media lease ran out with nobody renewing it", 5000);
    assert.ok(Date.now() - renewed <= CALL_AGENT_BOUNDS.stopSeconds * 1000);
    assert.ok(ws.media.leases(call.id)[ada.endpoint!] > Date.now(), "the people's leases are the call's own, and stand");

    // Hold: the row is the hold. It is read back at once, every device is told within a look, and no worker took part.
    let asked = Date.now();
    await ws.agents().hold("default", call.id, delegation.id, true);
    assert.deepEqual(await ws.agents().get("default", call.id, delegation.id).then((place) => place && { state: place.state, held: place.held }), { state: "held", held: true });
    await ws.eventually(lives, (messages) => messages.some((message) => message.type === "agent.state" && message.state === "held"), "the devices are told the agent is held", 5000);
    assert.ok(Date.now() - asked < CALL_AGENT_BOUNDS.stopSeconds * 1000, "within five seconds");
    // Held twice is held once; `held` is no state a run may claim or leave by itself.
    await ws.agents().hold("default", call.id, delegation.id, true);
    await assert.rejects(ws.agents().state("default", call.id, delegation.id, "held"), code("invalid_input"));
    await ws.agents().state("default", call.id, delegation.id, "thinking");
    assert.equal((await ws.agents().get("default", call.id, delegation.id))?.state, "held", "a held agent shows as held whatever its run says");
    await ws.agents().hold("default", call.id, delegation.id, false);
    assert.deepEqual(await ws.agents().get("default", call.id, delegation.id).then((place) => place && { state: place.state, held: place.held }), { state: "idle", held: false });

    // Stop: the calling process ends the agent's part and closes its endpoint at the media service itself.
    asked = Date.now();
    const before = ws.media.count("endpoint.close");
    await ws.agents().leave("default", call.id, delegation.id);
    const took = Date.now() - asked;
    assert.ok(took < CALL_AGENT_BOUNDS.stopSeconds * 1000, `the stop took ${took} ms`);
    assert.equal(ws.media.count("endpoint.close"), before + 1, "closed at the media service by this request");
    assert.deepEqual(ws.media.calls.filter((made) => made.method === "endpoint.close").at(-1)?.request.endpointId, endpoint);
    assert.equal(await ws.agents().get("default", call.id, delegation.id), undefined);
    for (const view of [await ws.snapshot(call.id, ws.who.ada), await ws.tool<CallSnapshot>("rtc.call.get", { call: call.id }, ws.who.ada)]) {
      assert.deepEqual(ws.agentOf(view).map((agent) => ({ admission: agent.admission, endpoints: agent.endpoints, hosting: agent.agent?.hosting })), [{ admission: "left", endpoints: [], hosting: false }]);
      assert.equal(view.call.state, "active", "the call goes on");
    }
    await ws.eventually(() => ws.rtc.voiceSession("default", call.id), (session) => session?.state === "ended", "the session ended once no agent needed it", 5000);
    assert.ok((await ws.events("rtc.participant.left")).some((event) => event.data.participant === participant.id));
    assert.ok((await ws.events("rtc.endpoint.changed")).some((event) => event.data.endpoint === endpoint && event.data.state === "left" && event.data.reason === "agent_left"));
    // Leaving twice leaves once, and nothing of it can be held any more.
    await ws.agents().leave("default", call.id, delegation.id);
    assert.equal(ws.media.count("endpoint.close"), before + 1);
    await assert.rejects(ws.agents().hold("default", call.id, delegation.id, true), code("not_found"));
  });

  test(`${engine}: an agent leaves by its appointment's end, by a host's removal and with the call, and is counted apart from people`, async (t) => {
    const ws = await workspace(t, engine, { WORKSPACE_RTC_VOICE_LEASE_SECONDS: "3" });
    const { room, call } = await ws.start(["ada", "bob"]);
    await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.bob);
    const tracked = await ws.attendance().change(person("ada"), { meeting: room, call: call.id, enabled: true, expectedVersion: 0 });
    assert.equal(tracked.enabled, true);
    const first = await ws.appoint("ada", call.id);
    const admitted = async () => ws.agentOf(await ws.snapshot(call.id, ws.who.ada)).filter((agent) => agent.admission === "admitted");
    await ws.eventually(admitted, (agents) => agents[0]?.endpoints[0]?.state === "connected", "a worker holds the agent's endpoint");

    // The appointment ended and its notice never came: whoever holds the session reads the appointments again at its
    // next renewal, a second away, and the agent leaves (section 8 of the design).
    Object.assign(ws.appointments.get(first.delegation.id)!, { endedAt: Date.now(), ended: "stopped" });
    await ws.eventually(admitted, (agents) => agents.length === 0, "the agent left once its appointment was found ended", 5000);
    await ws.eventually(() => ws.rtc.voiceSession("default", call.id), (session) => session?.state === "ended", "the session ended once no agent needed it", 5000);

    // Appointed anew, it is the same participant with a new endpoint. A co-host removes it: that is its stop.
    const second = await ws.appoint("ada", call.id);
    assert.equal(second.participant.id, first.participant.id, "one participant per agent and call");
    assert.notEqual(second.participant.endpoints[0].id, first.participant.endpoints[0].id);
    await ws.eventually(admitted, (agents) => agents[0]?.endpoints[0]?.state === "connected", "a worker holds the agent again");
    // Bob, a participant, may not; Ada, the host, may, though the agent is a co-host.
    assert.equal((await ws.app.capability("rtc.participant.remove", { call: call.id, participant: second.participant.id }, ws.who.bob)).status, 403);
    const removed = await ws.tool<{ participant: ParticipantView }>("rtc.participant.remove", { call: call.id, participant: second.participant.id }, ws.who.ada);
    assert.deepEqual({ admission: removed.participant.admission, kind: removed.participant.kind }, { admission: "removed", kind: "agent" });
    assert.deepEqual(ws.ended, [{ id: second.delegation.id, reason: "removed", by: "ada" }], "its appointment ended with the removal, in the remover's name");
    assert.equal(await ws.agents().get("default", call.id, second.delegation.id), undefined);
    assert.equal(ws.media.calls.filter((made) => made.method === "endpoint.close").at(-1)?.request.endpointId, second.participant.endpoints[0].id);

    // A third time, and then the people leave: an agent alone keeps no call open. It leaves with the call.
    const third = await ws.appoint("ada", call.id);
    await ws.eventually(admitted, (agents) => agents[0]?.endpoints[0]?.state === "connected", "a worker holds the agent a third time");
    await ws.http("rtc.call.leave", { call: call.id }, ws.who.ada);
    await ws.http("rtc.call.leave", { call: call.id }, ws.who.bob);
    const empty = (await ws.rtc.call("default", call.id))!;
    assert.ok(empty.emptySince !== undefined, "nobody is in the call, though the agent's endpoint is");
    // The empty time is the call's own, thirty seconds: here its deadline is brought forward, as the sweep would find it later.
    await ws.rtc.putCall({ ...(await ws.rtc.call("default", call.id))!, emptySince: Date.now() - 31_000 });
    await ws.eventually(async () => (await ws.rtc.call("default", call.id))!.state, (state) => state === "ended", "the empty call ended");
    await ws.eventually(() => ws.agents().get("default", call.id, third.delegation.id), (place) => place === undefined, "the agent left with the call", 6000);
    await ws.eventually(() => ws.rtc.voiceSession("default", call.id), (session) => session?.state === "ended", "the session ended once no agent needed it", 5000);
    await assert.rejects(ws.appoint("ada", call.id), code("conflict"));

    // The attendance report lists the two people, and the agent apart from them (AGH-100).
    const report = await ws.attendance().get(person("ada"), { meeting: room, call: call.id });
    assert.equal(report.state, "ready");
    assert.deepEqual(report.attendees.map((row) => row.user).sort(), ["ada", "bob"]);
    assert.deepEqual(report.agents?.map((row) => row.user), [first.account.id]);
  });

  test(`${engine}: the call's voice session is kept while any registered need wants it, an agent or another, and ends when none does`, async (t) => {
    // A lease of 3 seconds, renewed every second: the holder asks the needs again each second.
    const ws = await workspace(t, engine, { WORKSPACE_RTC_VOICE_LEASE_SECONDS: "3" });
    const { call } = await ws.start(["ada", "bob"]);
    await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    const session = () => ws.rtc.voiceSession("default", call.id);
    // A need's name is its own: a second registration of it is refused.
    assert.throws(() => ws.voices().need({ name: "agentfixture.captions", wanted: async () => false }), /already registered/);
    // Captions are turned on: their module asks for the session, and a worker holds it with no agent in the call.
    ws.captions.add(call.id);
    await ws.voices().wake("default", call.id);
    await ws.eventually(session, (row) => row?.state === "held", "a worker holds the session for the captions");
    // An agent comes and goes: the session is the same one, held under the same fence, and stays.
    const held = (await session())!;
    const { delegation } = await ws.appoint("ada", call.id);
    await ws.eventually(() => ws.snapshot(call.id, ws.who.ada), (view) => ws.agentOf(view)[0]?.endpoints[0]?.state === "connected", "the holder holds the agent at once");
    assert.equal((await session())!.fence, held.fence, "the agent joined the session already held");
    await ws.agents().leave("default", call.id, delegation.id);
    await wait(2500);
    assert.deepEqual({ state: (await session())!.state, fence: (await session())!.fence }, { state: "held", fence: held.fence }, "kept for the captions after the agent left");
    // A need that cannot answer is taken as yes: a failing reader ends nothing.
    ws.failing.add(call.id);
    ws.captions.delete(call.id);
    await wait(2500);
    assert.equal((await session())!.state, "held");
    // Nothing wants it: the holder ends it at its next renewal and lets go of it.
    ws.failing.delete(call.id);
    await ws.eventually(session, (row) => row?.state === "ended", "the session ended once nothing needed it", 5000);
    await ws.eventually(() => ws.keeper().held("rtc.voice"), (keys) => !keys.includes(`${call.id}:default`), "the worker let it go");
    // Woken again, it is wanted again, under a later fence.
    ws.captions.add(call.id);
    await ws.voices().wake("default", call.id);
    await ws.eventually(session, (row) => row?.state === "held", "held again once woken");
    assert.ok((await session())!.fence > held.fence);
    // A session nobody holds and nothing needs ends on the sweep, and a call that is over is woken for nobody.
    ws.captions.delete(call.id);
    await ws.eventually(session, (row) => row?.state === "ended", "ended again", 5000);
    await ws.http("rtc.call.end", { call: call.id }, ws.who.ada);
    await assert.rejects(ws.voices().wake("default", call.id), code("conflict"));
  });

  test(`${engine}: HAT-28: without a media service no agent joins, and the reason is said (AGH-105)`, async (t) => {
    const ws = await workspace(t, engine, {}, false);
    const { call } = await ws.start(["ada", "bob"]);
    await ws.http<JoinAnswer>("rtc.call.join", { call: call.id }, ws.who.ada);
    await assert.rejects(ws.appoint("ada", call.id), (error: unknown) => code("not_configured")(error) && /no media service/.test((error as Error).message));
    assert.deepEqual(ws.agentOf(await ws.snapshot(call.id, ws.who.ada)), []);
    assert.deepEqual(await ws.rtc.openVoiceSessions(10), []);
    // An appointment that is another call's, another agent's or over is refused before anything is made.
    const { call: other } = await ws.start(["ada"]);
    const delegation: AgentDelegation = { id: randomUUID(), workspace: "default", place: { type: "rtc.call", id: other.id }, role: "host", appointedBy: "ada",
      agent: { kind: "personal", id: "agent-1", name: "Mochi", person: "ada" }, free: [], ask: [], never: [], source: "consent", startsAt: 1, expiresAt: Date.now() + 60_000, revision: 1 };
    await assert.rejects(ws.agents().join(person("ada"), call.id, delegation, { id: "agent-1", name: "Mochi", of: "ada", hosting: true }), code("invalid_input"));
    await assert.rejects(ws.agents().join(person("ada"), other.id, delegation, { id: "agent-2", name: "Pixel", of: "ada", hosting: true }), code("invalid_input"));
    await assert.rejects(ws.agents().join(person("ada"), other.id, { ...delegation, endedAt: Date.now() - 1, ended: "stopped" }, { id: "agent-1", name: "Mochi", of: "ada", hosting: true }), code("conflict"));
  });
}
