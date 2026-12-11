import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startingLists, type AgentDelegation, type DelegationLists, type ListedRuling } from "@open-workspace/core/agent-delegation";
import { toolName } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, DELEGATION_POLICY, HOST_ACTS, withAppointment, type DelegationPolicy } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { installed } from "./server.ts";
import { accountsServer, almostNothing, type Headers } from "./testing.ts";

/*
 * Delegation (AX1; AGH-001 to AGH-005; HAT-01 to HAT-03), on the port, with a stand-in place, through HTTP and MCP on
 * SQLite and PostgreSQL. The stand-in is what Meet will be for a call: it keeps rooms and who hosts them, appoints
 * through `AGENT_DELEGATIONS`, registers its host acts with `HOST_ACTS`, and starts the run of the appointed agent
 * with the appointment's mark. Meet and speech prove the same end to end (MA1, MA3).
 */

const string = { type: "string" } as const;
const any = { type: "object" } as const;
const common = { version: 1, module: "standin", channels: ["http", "mcp"], execution: "inline", openWorld: false, kind: "command", idempotent: false, requires: { scopes: ["write"] } } as const;
const roomInput = { type: "object", required: ["room"], properties: { room: string, who: string } } as const;
const acted = { type: "object", properties: { done: string } } as const;

interface Room { workspace: string; host: string; cohosts: string[]; open: boolean; ended?: true }
/** A space of the stand-in: who manages it, for a space agent's asking (AGH-227). */
interface Space { workspace: string; managers: string[] }

/** The stand-in place and what its tests read of it. `policy: false` leaves the organization's rules to Copilot. */
function standIn(options: { policy?: boolean } = {}) {
  const rooms = new Map<string, Room>();
  const spaces = new Map<string, Space>();
  const done: { act: string; room: string; by: string }[] = [];
  const heard: AgentDelegation[] = [];
  /** What the organization's policy says of an act now; a test changes it during an appointment. */
  const held = new Map<string, ListedRuling>();
  const policy: DelegationPolicy = { most: async (_workspace, _appointer, role, capability) => role === "host" && held.has(capability)
    ? { ruling: held.get(capability)!, rule: { key: "standin.hostActs", level: "organization" } } : undefined };
  const place = (room: unknown) => ({ type: "rtc.call" as const, id: String(room) });
  const roomOf = (context: ExecutionContext, room: unknown) => {
    const found = rooms.get(String(room));
    if (!found || found.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such room.");
    return found;
  };
  const module: ServerModule = {
    manifest: { id: "standin", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [CAPABILITIES, AGENT_DELEGATIONS, HOST_ACTS, AGENT_ACCOUNTS, REQUESTS], provides: options.policy === false ? [] : [DELEGATION_POLICY] },
    start(_context, services) {
      const registry = services.get(CAPABILITIES);
      const delegations = services.get(AGENT_DELEGATIONS);
      const acts = services.get(HOST_ACTS);
      const agents = services.get(AGENT_ACCOUNTS);
      if (options.policy !== false) services.provide(DELEGATION_POLICY, policy);
      // A space agent's asking goes to the space's managers, whom the place says (AGH-227).
      services.get(REQUESTS).registerManagers({
        type: "chat.conversation",
        managedBy: async (context) => [...spaces].filter(([, space]) => space.workspace === context.workspace && space.managers.includes(context.actor.id)).map(([id]) => id),
        people: async (workspace, id) => spaces.get(id)?.workspace === workspace ? spaces.get(id)!.managers : [],
      });
      delegations.register({ place: "chat.conversation", ended: async () => undefined, mayStop: async (context, delegation) => Boolean(spaces.get(delegation.place.id)?.managers.includes(context.actor.id)) });
      delegations.register({
        place: "rtc.call",
        ended: async (delegation) => rooms.get(delegation.place.id)?.ended ? "place_ended" : rooms.get(delegation.place.id)?.host !== delegation.appointedBy ? "appointer_left" : undefined,
        mayStop: async (context, delegation) => Boolean(rooms.get(delegation.place.id)?.cohosts.includes(context.actor.id)),
        // A room's name is shown to its hosts alone.
        name: async (delegation, reader) => { const room = rooms.get(delegation.place.id); return room && (room.host === reader.actor.id || room.cohosts.includes(reader.actor.id)) ? `Room ${delegation.place.id}` : undefined; },
      });
      delegations.onEnd((delegation) => void heard.push(delegation));
      // The room's own rule for every act: the person the call is made for hosts it or co-hosts it now.
      const act = (name: string, effect: "write" | "external" | "destructive" = "write"): Capability => ({
        definition: { ...common, id: `standin.${name}`, effect, acts: [{ act: "host", resource: "test.fixture", target: "room" }], description: `Does ${name} in a room, as its host or co-host.`, input: roomInput, output: acted },
        run: ({ room }, context) => {
          const found = roomOf(context, room);
          if (found.host !== context.actor.id && !found.cohosts.includes(context.actor.id)) throw new WorkspaceError("forbidden", "Only the room's hosts do this.");
          done.push({ act: name, room: String(room), by: context.actor.agent?.id ?? context.actor.id });
          return { done: name };
        },
      });
      const offered = (capability: string, starts: ListedRuling, most: ListedRuling, more: { only?: true } = {}) =>
        acts.register({ capability, starts, most, ...more, role: "host", when: "When hosting the room needs it.", placeOf: ({ room }) => typeof room === "string" ? place(room) : undefined });
      offered("standin.voice.say", "free", "free", { only: true });
      offered("standin.member.mute", "free", "free");
      offered("standin.message.post", "free", "free");
      offered("standin.member.remove", "ask", "free");
      offered("standin.room.rename", "never", "never");
      acts.register({ capability: "standin.space.post", starts: "ask", most: "free", role: "spaceAgent", when: "When a member asks in the space.",
        placeOf: ({ space }) => typeof space === "string" ? { type: "chat.conversation", id: space } : undefined });
      const hostOnly = (context: ExecutionContext, room: unknown) => {
        const found = roomOf(context, room);
        if (found.host !== context.actor.id && !(found.open && found.cohosts.includes(context.actor.id))) throw new WorkspaceError("forbidden", "Only the room's host appoints an agent to it.");
        return found;
      };
      return { capabilities: [
        act("voice.say"), act("member.mute"), act("message.post", "external"), act("member.remove"), act("room.rename"),
        { definition: { ...common, id: "standin.room.open", effect: "write", acts: [{ act: "create", resource: "test.fixture" }], description: "Opens a room the caller hosts.",
          input: { type: "object", required: ["room"], properties: { room: string, cohosts: { type: "array", items: string }, open: { type: "boolean" } } }, output: any },
          run: ({ room, cohosts, open }, context) => { rooms.set(String(room), { workspace: context.workspace, host: context.actor.id, cohosts: (cohosts as string[] | undefined) ?? [], open: open === true }); return {}; } },
        // The place's own check is who hosts. Whose agent it is, that no agent appoints and that no guest does are the keeper's.
        { definition: { ...common, id: "standin.room.appoint", effect: "write", acts: [{ act: "host", resource: "test.fixture", target: "room" }], description: "Appoints an agent to host a room: the caller's own unless another is named.",
          input: { type: "object", required: ["room"], properties: { room: string, agent: string, person: string, lists: any, minutes: { type: "integer" }, source: { enum: ["consent", "administrator", "policy"] }, for: string } }, output: any },
          run: async ({ room, agent, person, lists, minutes, source, for: appointer }, context) => {
            // In someone's name: the place checks nothing of it, so that the keeper's own rules are what is tested.
            if (appointer) {
              const theirs = await agents.forPerson(context.workspace, String(appointer));
              return delegations.appoint(context, { place: place(room), role: "host", appointedBy: String(appointer), source: (source ?? "administrator") as "administrator",
                agent: { kind: "personal", id: theirs!.id, name: theirs!.name, person: theirs!.person }, ...startingLists(acts.of("host")) });
            }
            hostOnly(context, room);
            const own = agent ? undefined : await agents.open(context.workspace, { id: context.actor.id, name: context.actor.name }, `Mochi ${context.actor.id}`);
            return delegations.appoint(context, {
              place: place(room), role: "host", appointedBy: context.actor.id, source: (source ?? "consent") as "consent",
              agent: own ? { kind: "personal", id: own.id, name: own.name, person: own.person } : { kind: "personal", id: String(agent), name: "Named", person: String(person ?? context.actor.id) },
              ...(lists as DelegationLists | undefined ?? startingLists(acts.of("host"))), ...(typeof minutes === "number" && { expiresAt: Date.now() + minutes * 60_000 }),
            });
          } },
        { definition: { ...common, id: "standin.space.open", effect: "write", acts: [{ act: "create", resource: "test.fixture" }], description: "Opens a space the caller manages, with others who manage it.",
          input: { type: "object", required: ["space"], properties: { space: string, managers: { type: "array", items: string } } }, output: any },
          run: ({ space, managers }, context) => { spaces.set(String(space), { workspace: context.workspace, managers: [context.actor.id, ...(managers as string[] | undefined ?? [])] }); return {}; } },
        { definition: { ...common, id: "standin.space.post", effect: "write", acts: [{ act: "host", resource: "test.fixture" }], description: "Posts in a space the caller manages.",
          input: { type: "object", required: ["space"], properties: { space: string, text: string } }, output: acted },
          run: ({ space }, context) => {
            if (!spaces.get(String(space))?.managers.includes(context.actor.id)) throw new WorkspaceError("forbidden", "Only the space's managers post here.");
            done.push({ act: "space.post", room: String(space), by: context.actor.agent?.id ?? context.actor.id });
            return { done: "space.post" };
          } },
        { definition: { ...common, id: "standin.space.appoint", effect: "write", acts: [{ act: "host", resource: "test.fixture" }], description: "Appoints the caller's own agent to a space they manage, for some days or until revoked.",
          input: { type: "object", required: ["space"], properties: { space: string, days: { type: "integer" } } }, output: any },
          run: async ({ space, days }, context) => {
            if (!spaces.get(String(space))?.managers.includes(context.actor.id)) throw new WorkspaceError("forbidden", "Only a manager of the space appoints its agent.");
            const own = await agents.open(context.workspace, { id: context.actor.id, name: context.actor.name }, `Mochi ${context.actor.id}`);
            return delegations.appoint(context, { place: { type: "chat.conversation", id: String(space) }, role: "spaceAgent", appointedBy: context.actor.id, source: "consent",
              agent: { kind: "personal", id: own.id, name: own.name, person: own.person }, ...startingLists(acts.of("spaceAgent")),
              ...(typeof days === "number" && { expiresAt: Date.now() + days * 86_400_000 }) });
          } },
        { definition: { ...common, id: "standin.room.appointable", kind: "query", effect: "none", acts: [{ act: "read", resource: "test.fixture" }], description: "Whether the caller may have their agent appointed to host, as a room shows it.",
          input: { type: "object", properties: {} }, output: any },
          run: (_input, context) => delegations.mayAppoint(context, "host") },
        { definition: { ...common, id: "standin.room.appointment", kind: "query", effect: "none", acts: [{ act: "read", resource: "test.fixture", target: "room" }], description: "The appointments in force in a room.", input: roomInput,
          output: { type: "object", properties: { inForce: { type: "array" }, heard: { type: "array" } } } },
          run: async ({ room }, context) => ({ inForce: await delegations.inForce(context.workspace, place(room)), heard: heard.filter((each) => each.place.id === room).map(({ id, ended }) => ({ id, ended })) }) },
        { definition: { ...common, id: "standin.room.update", effect: "write", acts: [{ act: "host", resource: "test.fixture", target: "room" }], description: "Changes the lists of a room's appointment, at its revision.",
          input: { type: "object", required: ["room", "revision"], properties: { room: string, space: { type: "boolean" }, revision: { type: "integer" }, lists: any, days: { type: "integer" } } }, output: any },
          run: async ({ room, space, revision, lists, days }, context) => {
            const [current] = await delegations.inForce(context.workspace, space ? { type: "chat.conversation", id: String(room) } : place(room));
            if (!current) throw new WorkspaceError("not_found", "No agent is appointed here.");
            return delegations.update(context, current.id, Number(revision), { ...lists as Partial<DelegationLists>, ...(typeof days === "number" && { expiresAt: Date.now() + days * 86_400_000 }) });
          } },
        { definition: { ...common, id: "standin.room.stop", effect: "write", idempotent: true, acts: [{ act: "host", resource: "test.fixture" }], description: "Stops a room's appointment.",
          input: { type: "object", required: ["delegation"], properties: { delegation: string } }, output: any },
          run: ({ delegation }, context) => delegations.end(context, String(delegation), "stopped") },
        { definition: { ...common, id: "standin.room.close", effect: "write", idempotent: true, acts: [{ act: "host", resource: "test.fixture", target: "room" }], description: "Ends a room for everyone, and with it the appointments to it.",
          input: roomInput, output: any },
          run: async ({ room }, context) => {
            const found = hostOnly(context, room);
            found.ended = true;
            // The place ended: its module says so as the workspace, whoever closed the room.
            const system: ExecutionContext = { workspace: context.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() };
            for (const each of await delegations.inForce(context.workspace, place(room))) await delegations.end(system, each.id, "place_ended");
            return {};
          } },
        // The run the place starts for its appointed agent, as the module that runs agents would: as the appointer, with
        // their agent named, marked with the appointment and bound to it. `mode` leaves the mark out, for a run restored
        // from storage, or starts a run of the same agent that is no appointment's.
        { definition: { ...common, id: "standin.room.run", effect: "write", acts: [{ act: "run_once", resource: "test.fixture" }], description: "Starts a run of the room's appointed agent that calls one capability.",
          input: { type: "object", required: ["delegation", "capability", "input"], properties: { delegation: string, capability: string, input: any, run: string, mode: { enum: ["marked", "restored", "ordinary", "event", "task", "flow"] } } },
          output: { type: "object", properties: { output: {}, refused: any } } },
          run: async ({ delegation, capability, input, run, mode = "marked" }, context) => {
            const account = await agents.forPerson(context.workspace, context.actor.id);
            if (!account) throw new WorkspaceError("not_found", "The caller has no agent.");
            const chain = `standin.run:${run ?? randomUUID()}`;
            const acting: ExecutionContext = { workspace: context.workspace, ...(context.role && { role: context.role }), actor: { ...context.actor, agent: { id: account.id, name: account.label } }, scopes: context.scopes,
              channel: "mcp", requestId: randomUUID(), correlationId: mode === "ordinary" ? `copilot.run:${randomUUID()}` : chain, causationId: context.requestId,
              // What the run causes downstream carries its chain and nothing of its mark: an event's delivery, a queued task, a flow's step.
              ...(mode === "task" && { taskId: randomUUID() }), ...(mode === "flow" && { flowStep: { file: "flow-1" } }), ...(mode === "event" && { causationId: `event-${randomUUID()}` }) };
            if (mode === "marked") await delegations.bind(String(delegation), { run: chain }).catch(() => undefined);
            // As a run engine does with a run it restores from storage: it looks its own run up and marks it again.
            const restored = mode === "restored" ? await delegations.runAppointment(context.workspace, chain) : undefined;
            const marked = mode === "marked" ? String(delegation) : restored;
            try {
              return { output: await registry.execute(String(capability), input, marked ? withAppointment(acting, { id: marked }) : acting) };
            } catch (error) {
              if (error instanceof WorkspaceError) return { refused: error.toBody() };
              throw error;
            }
          } },
      ] };
    },
  };
  return { module, rooms, done, heard, held };
}

// The stand-in takes Meet's and Chat's places (`rtc.call` and `chat.conversation`) to test AX1's keeper directly on the port.
const withoutPlaces = installed.filter((module) => module.manifest.id !== "meet" && module.manifest.id !== "chat");
const withoutCopilot = withoutPlaces.filter((module) => module.manifest.id !== "copilot" && module.manifest.id !== "agui");
interface Refusal { code: string; message: string; detail?: { resolution?: string; rule?: string; level?: string; request?: { id: string; state: string }; appointment?: { because: string; delegation?: string; ended?: string }; revision?: number } }
interface Ran { output?: { done: string }; refused?: Refusal }

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: an agent appointed to one place acts there by its appointment, and nowhere else (AX1)`, { timeout: 300_000, skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const place = standIn();
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...withoutCopilot, place.module]);
  const admin = await api.person("root", "owner", "default", 900_000);
  const audit = async (filter: object): Promise<AuditRecord[]> => {
    const listed = await api.capability("admin.audit.list", filter, admin);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    return listed.body;
  };

  for (const channel of ["HTTP", "MCP"] as const) await t.test(channel, async (t) => {
    const tag = channel.toLowerCase();
    const adaId = `ada-${tag}`, bobId = `bob-${tag}`;
    const ada = await api.person(adaId, "member", "default", 900_000);
    const bob = await api.person(bobId, "member", "default", 900_000);
    const gus = await api.person(`gus-${tag}`, "guest", "default", 900_000);
    async function invoke(id: string, input: object, headers: Headers = ada): Promise<{ value?: any; error?: Refusal }> {
      if (channel === "HTTP") {
        const result = await api.capability(id, input, headers);
        return result.status === 200 ? { value: result.body } : { error: result.body };
      }
      const { status, body } = await api.mcp("tools/call", { name: toolName(id), arguments: input }, headers);
      assert.equal(status, 200);
      assert.ok(body.result, JSON.stringify(body.error));
      return body.result.isError ? { error: body.result.structuredContent } : { value: JSON.parse(body.result.content[0].text) };
    }
    async function ok<Value>(id: string, input: object, headers?: Headers): Promise<Value> {
      const result = await invoke(id, input, headers);
      assert.equal(result.error, undefined, `${id}: ${JSON.stringify(result.error)}`);
      return result.value;
    }
    const refused = async (id: string, input: object, headers?: Headers) => {
      const result = await invoke(id, input, headers);
      assert.ok(result.error, `${id} was not refused: ${JSON.stringify(result.value)}`);
      return result.error;
    };
    const run = (delegation: string, capability: string, input: object, more: { mode?: "marked" | "restored" | "ordinary" | "event" | "task" | "flow"; run?: string } = {}, headers?: Headers) =>
      ok<Ran>("standin.room.run", { delegation, capability, input, ...more }, headers);
    const inForce = async (room: string) => (await ok<{ inForce: AgentDelegation[]; heard: { id: string; ended?: string }[] }>("standin.room.appointment", { room }));
    const monday = `monday-${tag}`, tuesday = `tuesday-${tag}`;

    await t.test("HAT-01: the host appoints their own agent to one call; a co-host's appointment is refused; the agent has no role in the host's other calls", async () => {
      await ok("standin.room.open", { room: monday, cohosts: [bobId] });
      await ok("standin.room.open", { room: tuesday, cohosts: [bobId] });
      const before = Date.now();
      const delegation = await ok<AgentDelegation>("standin.room.appoint", { room: monday });
      // The grant names the call, the role, the agent and its person, the acts and its end, a day at the latest (AGH-001, AGH-003).
      assert.deepEqual([delegation.workspace, delegation.place, delegation.role, delegation.appointedBy, delegation.agent.kind, delegation.agent.person, delegation.source, delegation.revision],
        ["default", { type: "rtc.call", id: monday }, "host", adaId, "personal", adaId, "consent", 1]);
      assert.deepEqual([delegation.free, delegation.ask, delegation.never], [["standin.voice.say", "standin.member.mute", "standin.message.post"], ["standin.member.remove"], ["standin.room.rename"]]);
      assert.ok(delegation.expiresAt! >= before + 24 * 3_600_000 && delegation.expiresAt! <= Date.now() + 24 * 3_600_000, "it ends a day after it starts at the latest");
      assert.deepEqual((await inForce(monday)).inForce, [delegation]);
      // Appointing again answers the appointment in force.
      assert.equal((await ok<AgentDelegation>("standin.room.appoint", { room: monday })).id, delegation.id);
      // The co-host is not who appoints there: the place refuses. Where a place lets them, the keeper still holds one hosting agent.
      assert.equal((await refused("standin.room.appoint", { room: monday }, bob)).code, "forbidden");
      const loose = `loose-${tag}`;
      await ok("standin.room.open", { room: loose, cohosts: [bobId], open: true });
      const first = await ok<AgentDelegation>("standin.room.appoint", { room: loose });
      const second = await refused("standin.room.appoint", { room: loose }, bob);
      assert.equal(second.code, "conflict");
      assert.match(second.message, /holds this role here already/);
      assert.deepEqual((await inForce(loose)).inForce.map((each) => each.id), [first.id]);
      // Nobody appoints another person's agent, and a guest appoints none (AGH-002).
      const bobs = `bobs-${tag}`;
      await ok("standin.room.open", { room: bobs }, bob);
      assert.equal((await refused("standin.room.appoint", { room: bobs, agent: delegation.agent.id, person: adaId }, bob)).code, "forbidden");
      assert.equal((await refused("standin.room.appoint", { room: bobs, agent: delegation.agent.id, person: bobId }, bob)).code, "forbidden");
      const guests = `guests-${tag}`;
      await ok("standin.room.open", { room: guests }, gus);
      assert.match((await refused("standin.room.appoint", { room: guests }, gus)).message, /guest appoints no agent/);
      // Lists that name what the role is not offered, or put an act above its most, are refused.
      assert.equal((await refused("standin.room.appoint", { room: bobs, lists: { free: ["standin.room.rename"], ask: [], never: [] } }, bob)).code, "invalid_input");
      assert.equal((await refused("standin.room.appoint", { room: bobs, lists: { free: ["drive.file.delete"], ask: [], never: [] } }, bob)).code, "invalid_input");

      // In the run the place started, the agent does what is free, though its own rule would ask about a message that reaches outside.
      assert.deepEqual((await run(delegation.id, "standin.member.mute", { room: monday, who: "chen" })).output, { done: "member.mute" });
      assert.deepEqual((await run(delegation.id, "standin.message.post", { room: monday })).output, { done: "message.post" });
      assert.deepEqual((await run(delegation.id, "standin.voice.say", { room: monday })).output, { done: "voice.say" });
      // It has no role in the host's other call: the same run does nothing there.
      const elsewhere = (await run(delegation.id, "standin.member.mute", { room: tuesday })).refused!;
      assert.deepEqual([elsewhere.code, elsewhere.detail?.resolution, elsewhere.detail?.appointment], ["forbidden", "forbidden_by_policy", { because: "unappointed" }]);
      assert.equal((await run(delegation.id, "standin.voice.say", { room: tuesday })).refused?.detail?.appointment?.because, "unappointed");
      // What is never the agent's is refused in its run, with the appointment named.
      assert.deepEqual((await run(delegation.id, "standin.room.rename", { room: monday })).refused?.detail?.appointment, { because: "list", delegation: delegation.id });
      // The audit keeps every act done under it with the appointment as its grant (AGH-005, AGP-044).
      const records = await audit({ grant: delegation.id, limit: 50 });
      assert.deepEqual(records.filter((record) => record.outcome === "done").map((record) => record.capability).sort(), ["standin.member.mute", "standin.message.post", "standin.voice.say"]);
      assert.ok(records.every((record) => record.operation?.appointment === delegation.id && record.actor.id === adaId && record.actor.agent?.id === delegation.agent.id));
      assert.ok(records.some((record) => record.capability === "standin.room.rename" && record.outcome === "forbidden"));
    });

    await t.test("who may appoint by each source, and never an app acting for the person (the review's B1, CA1's review)", async () => {
      const room = `sources-${tag}`;
      await ok("standin.room.open", { room });
      const claimed = await refused("standin.room.appoint", { room, for: adaId, source: "administrator" }, bob);
      assert.deepEqual([claimed.code, claimed.detail?.resolution], ["forbidden", "ask_admin"]);
      assert.match((await refused("standin.room.appoint", { room, for: adaId, source: "consent" }, bob)).message, /by its appointer themselves/);
      assert.match((await refused("standin.room.appoint", { room, for: adaId, source: "policy" }, admin)).message, /workspace itself/);
      assert.match((await refused("standin.room.appoint", { room, source: "policy" })).message, /workspace itself/);
      // An app acting for Ada, with her plain read and write, appoints nothing for her.
      const app = await api.app(`appointer-${tag}`, ada, "read write");
      const viaApp = await api.capability("standin.room.appoint", { room }, app.headers);
      assert.equal(viaApp.status, 403, JSON.stringify(viaApp.body));
      assert.match(viaApp.body.message, /in person/);
      // An administrator appoints in Ada's name, signed in.
      const made = (await api.capability("standin.room.appoint", { room, for: adaId }, admin)).body as AgentDelegation;
      assert.deepEqual([made.source, made.appointedBy], ["administrator", adaId]);
      assert.equal((await ok<AgentDelegation>("standin.room.stop", { delegation: made.id })).ended, "stopped");
    });

    await t.test("what the appointment's run causes downstream, an event, a queued task or a flow's step, gets no appointment's answer (the review's B2)", async () => {
      const room = `downstream-${tag}`;
      await ok("standin.room.open", { room });
      const delegation = await ok<AgentDelegation>("standin.room.appoint", { room });
      const chain = `chain-${tag}`;
      assert.deepEqual((await run(delegation.id, "standin.member.mute", { room }, { run: chain })).output, { done: "member.mute" });
      for (const mode of ["event", "task", "flow"] as const) {
        const asked = (await run(delegation.id, "standin.message.post", { room }, { run: chain, mode })).refused;
        assert.deepEqual([asked?.detail?.request?.state, asked?.detail?.appointment], ["waiting", undefined], `${mode}: asked by its own rule, not let through`);
        assert.deepEqual((await run(delegation.id, "standin.room.rename", { room }, { run: chain, mode })).output, { done: "room.rename" }, `${mode}: the never list is the run's alone`);
      }
      // The run restored by its engine is the appointment's again.
      assert.deepEqual((await run(delegation.id, "standin.message.post", { room }, { run: chain, mode: "restored" })).output, { done: "message.post" });
      // After the end, what was caused downstream is ruled as before, and the restored run is refused with the reason.
      await ok("standin.room.stop", { delegation: delegation.id });
      assert.deepEqual((await run(delegation.id, "standin.member.mute", { room }, { run: chain, mode: "flow" })).output, { done: "member.mute" });
      assert.equal((await run(delegation.id, "standin.member.mute", { room }, { run: chain, mode: "restored" })).refused?.detail?.appointment?.ended, "stopped");
    });

    await t.test("every other run of the agent is ruled as before, and what only an appointed agent does is refused there", async () => {
      const [delegation] = (await inForce(monday)).inForce;
      // A mention's run of the same agent: its own rules allow a change and ask about what reaches outside.
      assert.deepEqual((await run(delegation.id, "standin.member.mute", { room: monday }, { mode: "ordinary" })).output, { done: "member.mute" });
      assert.deepEqual((await run(delegation.id, "standin.room.rename", { room: monday }, { mode: "ordinary" })).output, { done: "room.rename" });
      const asked = (await run(delegation.id, "standin.message.post", { room: monday }, { mode: "ordinary" })).refused!;
      assert.deepEqual([asked.detail?.resolution, asked.detail?.request?.state, asked.detail?.appointment], ["approve_yourself", "waiting", undefined]);
      assert.equal((await run(delegation.id, "standin.voice.say", { room: monday }, { mode: "ordinary" })).refused?.detail?.appointment?.because, "unappointed");
      // An app acting for the host does not speak as the agent either.
      const app = await api.app(`assistant-${tag}`, ada, almostNothing);
      assert.equal((await refused("standin.voice.say", { room: monday }, app.headers)).detail?.appointment?.because, "unappointed");
      // The host themselves are not an agent: the room's own rule decides for them.
      assert.deepEqual(await ok("standin.room.rename", { room: monday }), { done: "room.rename" });
      // No agent appoints, changes or stops an appointment, its own least of all (AGH-013).
      for (const [capability, input] of [["standin.room.appoint", { room: tuesday }], ["standin.room.update", { room: monday, revision: delegation.revision, lists: { free: ["standin.member.remove"], ask: [] } }], ["standin.room.stop", { delegation: delegation.id }]] as const) {
        for (const mode of ["marked", "ordinary"] as const) {
          const told = (await run(delegation.id, capability, input, { mode })).refused;
          assert.equal(told?.code, "forbidden", `${capability} in a ${mode} run`);
          assert.match(told!.message, /agent/);
        }
      }
      assert.deepEqual((await inForce(monday)).inForce, [delegation]);
      assert.deepEqual((await inForce(tuesday)).inForce, []);
    });

    await t.test("an asked act waits for its appointer, runs once on their yes, and obeys the lists and the organization's policy as they are at that call (AGH-171, HAT-16)", async () => {
      const [delegation] = (await inForce(monday)).inForce;
      const remove = (who: string, more: object = {}) => run(delegation.id, "standin.member.remove", { room: monday, who }, more);
      const asked = (await remove("chen")).refused!;
      assert.deepEqual([asked.code, asked.detail?.resolution, asked.detail?.request?.state], ["forbidden", "approve_yourself", "waiting"]);
      const request = await ok<{ rule?: { key: string }; deciders: object[]; mayDecide: boolean }>("workspace.request.get", { id: asked.detail!.request!.id });
      assert.deepEqual([request.rule?.key, request.deciders, request.mayDecide], ["workspace.agentAppointment", [{ kind: "person", id: adaId }], true]);
      // Nobody else decides it, the co-host included.
      assert.notEqual((await invoke("workspace.request.decide", { id: asked.detail!.request!.id, decision: "approve" }, bob)).error, undefined);
      assert.equal(await api.confirm(asked, ada), true);
      assert.deepEqual((await remove("chen")).output, { done: "member.remove" });
      // One yes is one act: the same call again is answered what it answered, and nothing is done a second time.
      assert.deepEqual((await remove("chen")).output, { done: "member.remove" });
      assert.equal(place.done.filter((each) => each.act === "member.remove" && each.room === monday).length, 1);
      assert.equal((await remove("bo")).refused?.detail?.request?.state, "waiting", "another act asks anew");
      // The host sets removing to allowed: from the next call it runs unasked (HAT-58).
      const changed = await ok<AgentDelegation>("standin.room.update", { room: monday, revision: delegation.revision, lists: { free: [...delegation.free, "standin.member.remove"], ask: [] } });
      assert.deepEqual([changed.revision, changed.ask], [delegation.revision + 1, []]);
      assert.deepEqual((await remove("dana")).output, { done: "member.remove" });
      // A change names the revision it read, and never widens an act past its most.
      assert.equal((await refused("standin.room.update", { room: monday, revision: delegation.revision, lists: { ask: [] } })).code, "conflict");
      assert.equal((await refused("standin.room.update", { room: monday, revision: changed.revision, lists: { free: [...changed.free, "standin.room.rename"], never: [] } })).code, "invalid_input");
      assert.equal((await refused("standin.room.update", { room: monday, revision: changed.revision, lists: { ask: [] } }, bob)).code, "forbidden", "only its appointer changes it");
      // An administrator fixes removing to never during the appointment: the next call is refused naming the rule and its level.
      place.held.set("standin.member.remove", "never");
      const never = (await remove("eve")).refused!;
      assert.deepEqual([never.code, never.detail?.resolution, never.detail?.rule, never.detail?.level], ["forbidden", "forbidden_by_policy", "standin.hostActs", "organization"]);
      place.held.set("standin.member.remove", "ask");
      assert.equal((await remove("eve")).refused?.detail?.request?.state, "waiting");
      place.held.delete("standin.member.remove");
      assert.deepEqual((await remove("eve")).output, { done: "member.remove" });
    });

    await t.test("HAT-02: the call ends, a late act is refused with that reason, and the next call has an appointment of its own", async () => {
      const [delegation] = (await inForce(monday)).inForce;
      // A run restored from storage carries no mark and is the appointment's by its binding.
      await run(delegation.id, "standin.member.mute", { room: monday }, { run: `kept-${tag}` });
      assert.deepEqual((await run(delegation.id, "standin.message.post", { room: monday }, { run: `kept-${tag}`, mode: "restored" })).output, { done: "message.post" });
      // An approval given before the end is of no use after it.
      await ok<AgentDelegation>("standin.room.update", { room: monday, revision: delegation.revision, lists: { free: delegation.free.filter((id) => id !== "standin.member.remove"), ask: ["standin.member.remove"] } });
      const waiting = (await run(delegation.id, "standin.member.remove", { room: monday, who: "fay" })).refused!;
      assert.equal(await api.confirm(waiting, ada), true);
      // One more waits for the host when the call ends.
      const open = (await run(delegation.id, "standin.member.remove", { room: monday, who: "gil" })).refused!.detail!.request!.id;
      await ok("standin.room.close", { room: monday });
      // Nobody is left asked about it: it is withdrawn with the reason, and gone from the host's list (the lead's reading).
      const gone = await ok<{ state: string; reason?: string }>("workspace.request.get", { id: open });
      assert.deepEqual([gone.state, gone.reason], ["cancelled", "The agent's appointment here ended: its call or space ended. What it asked about can no longer happen."]);
      assert.equal((await ok<{ id: string }[]>("workspace.request.list", { role: "decider" })).some((request) => request.id === open), false);
      assert.equal((await ok<{ state: string }>("workspace.request.get", { id: waiting.detail!.request!.id })).state, "approved", "a decided request is left as it was");
      const state = await inForce(monday);
      assert.deepEqual([state.inForce, state.heard], [[], [{ id: delegation.id, ended: "place_ended" }]], "whoever listens is told at once");
      for (const [capability, mode] of [["standin.member.mute", "marked"], ["standin.voice.say", "marked"], ["standin.message.post", "restored"], ["standin.member.remove", "marked"]] as const) {
        const late = (await run(delegation.id, capability, { room: monday, who: "fay" }, { run: `kept-${tag}`, mode })).refused!;
        assert.deepEqual([late.code, late.detail?.appointment], ["forbidden", { because: "unappointed", ended: "place_ended" }], `${capability} in a ${mode} run`);
        assert.match(late.message, /has ended/);
      }
      // Ending twice ends once, and nothing is changed any more.
      assert.equal((await ok<AgentDelegation>("standin.room.stop", { delegation: delegation.id })).ended, "place_ended");
      // The meeting is held again: its call is another place, with a grant of its own.
      const next = `monday-next-${tag}`;
      await ok("standin.room.open", { room: next });
      const again = await ok<AgentDelegation>("standin.room.appoint", { room: next });
      assert.notEqual(again.id, delegation.id);
      assert.deepEqual((await run(again.id, "standin.member.mute", { room: next })).output, { done: "member.mute" });
      assert.equal((await run(delegation.id, "standin.member.mute", { room: next })).refused?.detail?.appointment?.ended, "place_ended", "the old appointment's run does nothing in the new call");
      // An appointment's time runs out by itself.
      const short = `short-${tag}`;
      await ok("standin.room.open", { room: short });
      assert.equal((await refused("standin.room.appoint", { room: short, minutes: -1 })).code, "invalid_input");
    });

    await t.test("a space agent's asking goes to the space's managers and is withdrawn from them when the appointment is stopped; the answer gives the end it got (AGH-003, AGH-227)", async () => {
      const space = `space-${tag}`;
      await ok("standin.space.open", { space, managers: [bobId] });
      // Asked for a year, it gets the organization's longest grant, 90 days, and the answer says so.
      const before = Date.now();
      const delegation = await ok<AgentDelegation>("standin.space.appoint", { space, days: 365 });
      assert.deepEqual([delegation.role, delegation.place, delegation.ask], ["spaceAgent", { type: "chat.conversation", id: space }, ["standin.space.post"]]);
      assert.ok(delegation.expiresAt! >= before + 90 * 86_400_000 && delegation.expiresAt! <= Date.now() + 90 * 86_400_000, "cut to the longest grant");
      // Asking for a later end at a change is cut the same way, and the answer gives the end it got.
      const later = await ok<AgentDelegation>("standin.room.update", { room: space, space: true, revision: delegation.revision, days: 400 });
      assert.deepEqual([later.revision, later.expiresAt! <= Date.now() + 90 * 86_400_000, later.expiresAt! >= delegation.expiresAt!], [delegation.revision + 1, true, true]);
      const asked = (await run(delegation.id, "standin.space.post", { space, text: "Hello" })).refused!;
      assert.equal(asked.detail?.request?.state, "waiting");
      const id = asked.detail!.request!.id;
      const view = await ok<{ deciders: object[] }>("workspace.request.get", { id }, bob);
      assert.deepEqual(view.deciders, [{ kind: "managers", type: "chat.conversation", id: space }]);
      assert.equal((await ok<{ id: string }[]>("workspace.request.list", { role: "decider" }, bob)).some((request) => request.id === id), true);
      // Bob, a manager, stops it: what it asked is gone from every manager's list, with the reason.
      assert.equal((await ok<AgentDelegation>("standin.room.stop", { delegation: delegation.id }, bob)).ended, "stopped");
      assert.equal((await ok<{ id: string }[]>("workspace.request.list", { role: "decider" }, bob)).some((request) => request.id === id), false);
      assert.equal((await ok<{ id: string }[]>("workspace.request.list", { role: "decider" })).some((request) => request.id === id), false);
      const gone = await ok<{ state: string; reason?: string }>("workspace.request.get", { id });
      assert.deepEqual([gone.state, gone.reason], ["cancelled", "The agent's appointment here ended: it was stopped. What it asked about can no longer happen."]);
      // Its approval can no longer be given, and the act does not run.
      assert.notEqual((await invoke("workspace.request.decide", { id, decision: "approve" }, bob)).error, undefined);
      assert.equal(place.done.some((each) => each.act === "space.post" && each.room === space), false);
    });

    await t.test("HAT-03: revoked, the agent's next act is refused at once; so too when its appointer is suspended or removed, or the agent is paused (AGH-004)", async () => {
      const room = `revoked-${tag}`;
      await ok("standin.room.open", { room, cohosts: [bobId] });
      const delegation = await ok<AgentDelegation>("standin.room.appoint", { room });
      assert.deepEqual((await run(delegation.id, "standin.voice.say", { room })).output, { done: "voice.say" });
      // A stranger does not stop it; the appointer does, and the listener hears it before the call returns.
      const chen = await api.person(`chen-${tag}`, "member", "default", 900_000);
      assert.equal((await refused("standin.room.stop", { delegation: delegation.id }, chen)).code, "forbidden");
      const stopped = await ok<AgentDelegation>("standin.room.stop", { delegation: delegation.id });
      assert.deepEqual([stopped.ended, stopped.endedBy, typeof stopped.endedAt], ["stopped", adaId, "number"]);
      assert.deepEqual((await inForce(room)).heard, [{ id: delegation.id, ended: "stopped" }]);
      const late = (await run(delegation.id, "standin.voice.say", { room })).refused!;
      assert.deepEqual(late.detail?.appointment, { because: "unappointed", ended: "stopped" });
      // The place lets a co-host stop it; an administrator may anywhere.
      const second = await ok<AgentDelegation>("standin.room.appoint", { room });
      assert.equal((await ok<AgentDelegation>("standin.room.stop", { delegation: second.id }, bob)).endedBy, bobId);
      const third = await ok<AgentDelegation>("standin.room.appoint", { room });
      assert.equal((await api.capability("standin.room.stop", { delegation: third.id }, admin)).body.endedBy, "root");
      // The agent's person pauses it in My agents: its appointments end, and it is not appointed while paused.
      const fourth = await ok<AgentDelegation>("standin.room.appoint", { room });
      await ok("identity.agent.pause", {});
      await until(async () => (await inForce(room)).inForce.length === 0);
      assert.equal((await run(fourth.id, "standin.voice.say", { room })).refused?.detail?.appointment?.ended, "agent_paused");
      assert.equal((await refused("standin.room.appoint", { room })).code, "conflict");
      await ok("identity.agent.resume", {});
      // The appointer is suspended: the appointment ends with their membership, whoever would have asked.
      const fifth = await ok<AgentDelegation>("standin.room.appoint", { room });
      assert.equal((await api.capability("organization.member.update", { userId: adaId, state: "suspended" }, admin)).status, 200);
      // Suspension ends the appointment asynchronously. The database can be visible just before the listener runs.
      await until(async () => (await api.database.apps.delegations!.get(fifth.id))?.ended === "appointer_left"
        && place.heard.some((each) => each.id === fifth.id && each.ended === "appointer_left"));
      assert.equal((await api.capability("organization.member.update", { userId: adaId, state: "active" }, admin)).status, 200);
      assert.equal((await run(fifth.id, "standin.voice.say", { room })).refused?.detail?.appointment?.ended, "appointer_left");
      // Removed from the organization, in another run: the same.
      const sixth = await ok<AgentDelegation>("standin.room.appoint", { room });
      assert.equal((await api.capability("organization.member.remove", { userId: adaId }, admin)).status, 200);
      await until(async () => (await api.database.apps.delegations!.get(sixth.id))?.ended === "appointer_left");
    });

    await t.test("My agents lists each appointment with its acts and its end, and revokes one there (AGH-005, AGP-041)", async () => {
      const hana = await api.person(`hana-${tag}`, "member", "default", 900_000);
      const ivo = await api.person(`ivo-${tag}`, "member", "default", 900_000);
      const room = `mine-${tag}`;
      await ok("standin.room.open", { room, cohosts: [`ivo-${tag}`] }, hana);
      const delegation = await ok<AgentDelegation>("standin.room.appoint", { room }, hana);
      interface Shown extends AgentDelegation { placeName?: string; inForce: boolean; acts: { capability: string; list: string; description?: string }[] }
      const listed = async (who: Headers = hana) => (await ok<{ appointments: Shown[] }>("identity.delegation.list", {}, who)).appointments;
      const [shown] = await listed();
      assert.deepEqual([shown.id, shown.placeName, shown.inForce, shown.role, shown.expiresAt], [delegation.id, `Room ${room}`, true, "host", delegation.expiresAt]);
      assert.deepEqual(shown.acts.map((act) => [act.list, act.capability]), [["never", "standin.room.rename"], ["ask", "standin.member.remove"], ["free", "standin.voice.say"], ["free", "standin.member.mute"], ["free", "standin.message.post"]]);
      assert.equal(shown.acts.find((act) => act.capability === "standin.member.mute")?.description, "Does member.mute in a room, as its host or co-host.");
      // Another person sees none of it, and cannot revoke it from My agents.
      assert.deepEqual(await listed(ivo), []);
      assert.equal((await refused("identity.delegation.revoke", { delegation: delegation.id }, ivo)).code, "not_found");
      // Not through an app acting for the person, nor by the agent.
      const app = await api.app(`my-agents-${tag}`, hana, "read write");
      assert.equal((await refused("identity.delegation.list", {}, app.headers)).code, "forbidden");
      assert.equal((await refused("identity.delegation.revoke", { delegation: delegation.id }, app.headers)).code, "forbidden");
      assert.equal((await run(delegation.id, "identity.delegation.revoke", { delegation: delegation.id }, {}, hana)).refused?.code, "forbidden");
      // Revoked: its next act is refused, it is listed as ended with who ended it, and revoking again answers it as it is.
      const revoked = await ok<Shown>("identity.delegation.revoke", { delegation: delegation.id }, hana);
      assert.deepEqual([revoked.inForce, revoked.ended, revoked.endedBy], [false, "stopped", `hana-${tag}`]);
      assert.equal((await run(delegation.id, "standin.member.mute", { room }, {}, hana)).refused?.detail?.appointment?.ended, "stopped");
      assert.deepEqual((await listed()).map((each) => [each.id, each.inForce, each.ended]), [[delegation.id, false, "stopped"]]);
      assert.equal((await ok<Shown>("identity.delegation.revoke", { delegation: delegation.id }, hana)).endedAt, revoked.endedAt);
      // The revocation is in the audit, as the person's own act.
      const [record] = await audit({ capability: "identity.delegation.revoke", actor: `hana-${tag}`, outcome: "done", limit: 1 });
      assert.equal(record.actor.agent, undefined);
    });
  });

  await t.test("the net beneath the events: what ran out of time or whose place no longer holds is ended by the sweep's reads", async () => {
    const store = api.database.apps.delegations!;
    const dan = await api.person("dan", "member", "default", 900_000);
    assert.equal((await api.capability("standin.room.open", { room: "sweep" }, dan)).status, 200);
    const appointed = (await api.capability("standin.room.appoint", { room: "sweep", minutes: 1 }, dan)).body as AgentDelegation;
    assert.equal(appointed.expiresAt! <= Date.now() + 60_000, true);
    // Its time is over: it is not in force, a late act is refused as expired, and appointing anew ends it for good.
    assert.equal(await store.change({ ...appointed, expiresAt: Date.now() - 1, revision: 2 }, 1), true);
    assert.deepEqual((await api.capability("standin.room.appointment", { room: "sweep" }, dan)).body.inForce, []);
    const late = (await api.capability("standin.room.run", { delegation: appointed.id, capability: "standin.member.mute", input: { room: "sweep" } }, dan)).body as Ran;
    assert.deepEqual(late.refused?.detail?.appointment, { because: "unappointed", ended: "expired" });
    const anew = (await api.capability("standin.room.appoint", { room: "sweep" }, dan)).body as AgentDelegation;
    assert.notEqual(anew.id, appointed.id);
    assert.equal((await store.get(appointed.id))?.ended, "expired");
  });
});

async function until(holds: () => Promise<boolean>, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!await holds()) {
    if (Date.now() > end) assert.fail("it did not happen in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: HAT-04: the organization forbids hosting agents for a group, and appointing says so with the rule and its level`, { timeout: 300_000, skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const place = standIn({ policy: false });
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...withoutPlaces, place.module]);
  const admin = await api.person("root", "owner", "default", 900_000);
  const ada = await api.person("ada", "member", "default", 900_000);
  const bob = await api.person("bob", "member", "default", 900_000);
  const sales = (await api.capability("organization.group.save", { name: "Sales" }, admin)).body.id as string;
  assert.equal((await api.capability("organization.group.add", { id: sales, kind: "user", member: "ada" }, admin)).status, 200);
  assert.equal((await api.capability("admin.setting.change", { key: "copilot.agentHosts", groupId: sales, value: false, expectedVersion: 0 }, admin)).status, 200);
  for (const channel of ["HTTP", "MCP"] as const) await t.test(channel, async () => {
    const call = async (id: string, input: object, who: Headers) => {
      if (channel === "HTTP") { const answer = await api.capability(id, input, who); return answer.status === 200 ? { value: answer.body } : { error: answer.body }; }
      const { body } = await api.mcp("tools/call", { name: toolName(id), arguments: input }, who);
      return body.result.isError ? { error: body.result.structuredContent } : { value: JSON.parse(body.result.content[0].text) };
    };
    const room = `sales-${channel}`;
    assert.equal((await call("standin.room.open", { room }, ada)).error, undefined);
    // Appointing is shown disabled with the rule and its level, and refused with the same.
    assert.deepEqual((await call("standin.room.appointable", {}, ada)).value, { allowed: false, rule: { key: "copilot.agentHosts", level: "group" },
      because: "Agents may not be appointed to this role here: copilot.agentHosts is off, set by the group " + sales + "." });
    const refusal = (await call("standin.room.appoint", { room }, ada)).error!;
    assert.deepEqual([refusal.code, refusal.detail?.resolution, refusal.detail?.rule, refusal.detail?.level], ["forbidden", "forbidden_by_policy", "copilot.agentHosts", "group"]);
    // copilot.policy.explain answers the same of appointing a host.
    const explained = (await call("copilot.policy.explain", { capability: "meet.agent.appoint" }, ada)).value;
    assert.deepEqual([explained.decision, explained.rule.key, explained.rule.level, explained.rule.value], ["forbidden", "copilot.agentHosts", "group", false]);
    // Bob is not in Sales: he may.
    assert.deepEqual((await call("standin.room.appointable", {}, bob)).value, { allowed: true });
    assert.equal((await call("copilot.policy.explain", { capability: "meet.agent.appoint" }, bob)).value.decision, "allowed");
    await call("standin.room.open", { room: `${room}-bob` }, bob);
    assert.equal((await call("standin.room.appoint", { room: `${room}-bob` }, bob)).value.role, "host");
  });
});
