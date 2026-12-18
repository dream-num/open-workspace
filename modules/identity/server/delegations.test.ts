import assert from "node:assert/strict";
import { test } from "node:test";
import { startingLists, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { hostActs, type NewDelegation } from "@open-workspace/server-core/agent-delegations";
import type { AgentAccount } from "@open-workspace/server-core/agents";
import { agentDelegations, APPOINT_AHEAD_MS, type DelegationsOptions } from "./delegations.ts";
import { delegationRepositoryContract, memoryDelegations } from "./delegations-testing.ts";

/* The keeper of agent delegations (AX1), on a store kept in memory that passes the same contract as both databases. */

delegationRepositoryContract("memory", async () => memoryDelegations());

const DAY = 86_400_000;
const role = (workspace: string, id: string, roles: Record<string, WorkspaceRole>): ExecutionContext => ({
  workspace, ...(roles[id] && { role: roles[id] }), actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: `r-${id}`,
});

function keeper(more: Partial<DelegationsOptions> = {}, untilRevoked = false) {
  let clock = 1_000 * DAY;
  const roles: Record<string, WorkspaceRole> = { ada: "member", bob: "member", root: "admin", gus: "guest" };
  const acts = hostActs();
  for (const [capability, starts] of [["place.voice.say", "free"], ["place.member.remove", "ask"]] as const) {
    acts.register({ capability, starts, most: "free", role: "host", when: "When hosting needs it.", placeOf: () => ({ type: "rtc.call", id: "call" }) });
  }
  acts.register({ capability: "place.space.post", starts: "ask", most: "free", role: "spaceAgent", when: "When a member asks.", placeOf: () => ({ type: "chat.conversation", id: "space" }) });
  const accounts: Record<string, AgentAccount> = Object.fromEntries(["ada", "bob"].map((person) => [`agent-${person}`,
    { id: `agent-${person}`, workspace: "default", person, name: `Mochi ${person}`, label: `Mochi · ${person}'s agent`, active: true, createdAt: 0 }]));
  const withdrawn: string[] = [];
  const heard: AgentDelegation[] = [];
  const repository = memoryDelegations();
  const kept = agentDelegations({
    repository, acts, now: () => clock,
    agents: { of: async (_workspace, id) => accounts[id] },
    serviceAccounts: { of: async () => undefined },
    memberships: { roles: async (_workspace, ids) => new Map(ids.filter((id) => roles[id]).map((id) => [id, roles[id]])) },
    configuration: { resolve: async (key: string) => ({ value: key === "identity.grantUntilRevoked" ? untilRevoked : key === "identity.grantMaximum" ? "P90D" : undefined }) } as never,
    requests: () => ({ withdraw: async (_workspace, id) => { withdrawn.push(id); return { id } as never; } }),
    ...more,
  });
  kept.port.onEnd((delegation) => void heard.push(delegation));
  const host = (person: string, change: Partial<NewDelegation> = {}): NewDelegation => ({
    place: { type: "rtc.call", id: "call" }, role: "host", agent: { kind: "personal", id: `agent-${person}`, name: `Mochi ${person}`, person }, appointedBy: person, source: "consent",
    ...startingLists(acts.of("host")), ...change,
  });
  const space = (person: string, change: Partial<NewDelegation> = {}) => host(person, { place: { type: "chat.conversation", id: "space" }, role: "spaceAgent", ...startingLists(acts.of("spaceAgent")), ...change });
  const system: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "sys" };
  const as = (id: string) => role("default", id, roles);
  const refused = async (work: Promise<unknown>) => {
    try { await work; } catch (error) { if (error instanceof WorkspaceError) return error; throw error; }
    return assert.fail("it was not refused");
  };
  return { ...kept, repository, roles, as, system, host, space, refused, withdrawn, heard, now: () => clock, pass: (ms: number) => { clock += ms; } };
}

test("each source is held to who may use it: the appointer themselves, an administrator in someone's name, a rule as the workspace (the review's B1)", async () => {
  const { port, as, system, host, space, refused } = keeper();
  const agentOfBob: ExecutionContext = { ...as("bob"), actor: { ...as("bob").actor, agent: { id: "agent-bob", name: "Mochi bob" } } };
  // A member names someone else as the appointer: by consent, or claiming to be an administrator.
  assert.match((await refused(port.appoint(as("bob"), host("ada")))).message, /by its appointer themselves/);
  const claimed = await refused(port.appoint(as("bob"), host("ada", { source: "administrator" })));
  assert.deepEqual([claimed.code, (claimed.toBody().detail as { resolution: string }).resolution], ["forbidden", "ask_admin"]);
  // An agent, whatever source it names.
  for (const source of ["consent", "administrator", "policy"] as const) assert.equal((await refused(port.appoint(agentOfBob, host("bob", { source })))).code, "forbidden", source);
  // A rule's appointment is the workspace's own act, never a person's.
  assert.match((await refused(port.appoint(as("ada"), host("ada", { source: "policy" })))).message, /workspace itself/);
  assert.match((await refused(port.appoint(as("root"), host("ada", { source: "policy" })))).message, /workspace itself/);
  assert.equal((await port.appoint(system, host("ada", { source: "policy" }))).source, "policy");
  await port.end(as("ada"), (await port.inForce("default", { type: "rtc.call", id: "call" }))[0].id, "stopped");
  // An administrator appoints in Ada's name; her agent is still hers alone.
  const made = await port.appoint(as("root"), host("ada", { source: "administrator" }));
  assert.deepEqual([made.source, made.appointedBy], ["administrator", "ada"]);
  assert.equal((await refused(port.appoint({ ...as("bob"), scopes: ["read", "write", "admin"] }, space("ada", { source: "administrator", agent: { kind: "personal", id: "agent-bob", name: "x", person: "bob" } })))).code, "forbidden");
});

test("an appointment starts soon after it is made and its end is counted from then: a call's a day, a space's 90 days or until revoked where allowed (AGH-003)", async () => {
  const { port, as, host, space, refused, now } = keeper();
  assert.match((await refused(port.appoint(as("ada"), host("ada", { startsAt: now() + APPOINT_AHEAD_MS + 1 })))).message, /at most 15 minutes/);
  // A start a little ahead does not carry the end past a day from the appointing.
  const call = await port.appoint(as("ada"), host("ada", { startsAt: now() + APPOINT_AHEAD_MS, expiresAt: now() + 3 * DAY }));
  assert.deepEqual([call.startsAt, call.expiresAt], [now() + APPOINT_AHEAD_MS, now() + DAY]);
  assert.equal((await refused(port.appoint(as("bob"), space("bob", { expiresAt: now() - 1 })))).code, "invalid_input");
  // A space with no end asked gets the default 90 days; a year is cut to the longest grant; until revoked is not allowed here and is cut too.
  assert.equal((await port.appoint(as("bob"), space("bob"))).expiresAt, now() + 90 * DAY);
  const stopped = (await port.inForce("default", { type: "chat.conversation", id: "space" }))[0];
  await port.end(as("bob"), stopped.id, "stopped");
  const year = await port.appoint(as("bob"), space("bob", { expiresAt: now() + 365 * DAY }));
  assert.equal(year.expiresAt, now() + 90 * DAY);
  const changed = await port.update(as("bob"), year.id, year.revision, { expiresAt: null });
  assert.equal(changed.expiresAt, now() + 90 * DAY, "until revoked is not offered here");
  const shorter = await port.update(as("bob"), year.id, changed.revision, { expiresAt: now() + 7 * DAY });
  assert.equal(shorter.expiresAt, now() + 7 * DAY);
});

test("a renewal counts from when it is made, within the organization's longest grant (CA1's review)", async () => {
  const { port, as, space, pass, now } = keeper();
  const made = await port.appoint(as("bob"), space("bob"));
  pass(80 * DAY);
  const renewed = await port.update(as("bob"), made.id, made.revision, { expiresAt: now() + 90 * DAY });
  assert.equal(renewed.expiresAt, now() + 90 * DAY, "ninety days from the renewal, not from the first appointing");
  const longer = await port.update(as("bob"), made.id, renewed.revision, { expiresAt: now() + 400 * DAY });
  assert.equal(longer.expiresAt, now() + 90 * DAY, "held to the longest grant from now");
});

test("only a person in person appoints, changes or revokes: never an app acting for them (CA1's review)", async () => {
  const { port, as, host, refused } = keeper();
  const app: ExecutionContext = { ...as("ada"), delegation: { client: "assistant", name: "Assistant", grant: "g1" } };
  const admin: ExecutionContext = { ...as("root"), delegation: { client: "assistant", name: "Assistant", grant: "g2" } };
  assert.match((await refused(port.appoint(app, host("ada")))).message, /in person/);
  assert.match((await refused(port.appoint(admin, host("ada", { source: "administrator" })))).message, /in person/);
  const made = await port.appoint(as("ada"), host("ada"));
  assert.match((await refused(port.update(app, made.id, made.revision, { ask: [] }))).message, /in person/);
  assert.match((await refused(port.end(app, made.id, "stopped"))).message, /in person/);
  assert.equal((await port.end(as("ada"), made.id, "stopped")).endedBy, "ada");
});

test("until revoked where the organization allows it", async () => {
  const { port, as, space, now } = keeper({}, true);
  assert.equal((await port.appoint(as("ada"), space("ada", { expiresAt: null }))).expiresAt, undefined);
  const { port: other, as: who, space: of } = keeper({}, true);
  assert.equal((await other.appoint(who("ada"), of("ada"))).expiresAt, now() + 90 * DAY, "no end asked is the default, not until revoked");
});

test("the workspace's own reasons are said by the workspace alone; a person only revokes, where they may", async () => {
  const { port, as, system, host, refused } = keeper();
  const made = await port.appoint(as("ada"), host("ada"));
  for (const reason of ["place_ended", "expired", "appointer_left", "agent_paused", "replaced"] as const) {
    assert.match((await refused(port.end(as("ada"), made.id, reason))).message, /Only the workspace itself/, reason);
  }
  assert.equal((await refused(port.end(as("bob"), made.id, "stopped"))).code, "forbidden", "a stranger does not revoke it");
  assert.equal((await port.end(system, made.id, "place_ended")).ended, "place_ended");
});

test("a service appointment survives the appointer's departure but ends with the service grant", async () => {
  let active = true;
  const { port, as, space, onEvent } = keeper({
    serviceAccounts: { of: async id => ({ id, name: "Support", workspace: "default", active }) },
  });
  const shared = await port.appoint(as("ada"), space("ada", { agent: { kind: "organization", id: "svc", name: "Support" } }));
  assert.equal(await onEvent({ type: "organization.member.departed", workspace: "default", data: { userId: "ada" } }), 0);
  assert.equal((await port.inForce("default", shared.place))[0]?.id, shared.id);
  active = false;
  assert.equal(await onEvent({ type: "identity.serviceaccount.changed", workspace: "default", subject: "svc", data: { fields: ["state"] } }), 1);
  assert.equal((await port.inForce("default", shared.place)).length, 0);
});

test("an appointer made a guest, suspended or removed ends their appointments; others stand (AGH-004)", async () => {
  const { port, as, host, space, onEvent } = keeper();
  const call = await port.appoint(as("ada"), host("ada"));
  const other = await port.appoint(as("bob"), space("bob"));
  assert.equal(await onEvent({ type: "organization.member.changed", workspace: "default", data: { userId: "ada", role: "member", state: "active" } }), 0);
  assert.equal(await onEvent({ type: "organization.member.changed", workspace: "default", data: { userId: "ada", role: "guest", state: "active" } }), 1);
  assert.equal((await port.inForce("default", call.place)).length, 0);
  assert.deepEqual((await port.inForce("default", other.place)).map((each) => each.id), [other.id]);
  // Departed members immediately lose all standing agent delegations (OFF1).
  assert.equal(await onEvent({ type: "organization.member.departed", workspace: "default", data: { userId: "bob", departedBy: "ada", departedAt: 2000 } }), 1);
  assert.equal((await port.inForce("default", other.place)).length, 0);
});

test("the sweep ends what ran out of time and what its place says no longer holds, tells listeners and withdraws what each asked", async () => {
  const states: Record<string, "place_ended" | "appointer_left" | undefined | "fails"> = {};
  const { port, as, host, space, sweep, heard, withdrawn, pass, repository } = keeper();
  port.register({ place: "rtc.call", ended: async (delegation) => { const state = states[delegation.place.id]; if (state === "fails") throw new Error("no answer"); return state; }, mayStop: async () => false });
  const short = await port.appoint(as("ada"), host("ada", { place: { type: "rtc.call", id: "short" } }));
  await port.bind(short.id, { request: "q1" });
  const gone = await port.appoint(as("ada"), host("ada", { place: { type: "rtc.call", id: "gone" } }));
  const unsure = await port.appoint(as("ada"), host("ada", { place: { type: "rtc.call", id: "unsure" } }));
  const lasting = await port.appoint(as("bob"), space("bob"));
  states.gone = "place_ended";
  states.unsure = "fails";
  pass(2 * DAY);
  // Every call's appointment ran out after a day; the space's still stands.
  assert.equal(await sweep(), 3);
  assert.deepEqual(await Promise.all([short, gone, unsure, lasting].map(async (each) => (await repository.get(each.id))?.ended)), ["expired", "expired", "expired", undefined]);
  assert.deepEqual(heard.map((each) => each.id).sort(), [short.id, gone.id, unsure.id].sort());
  assert.deepEqual(withdrawn, ["q1"]);
  // A place's word ends what has not run out; a place that cannot answer ends nothing.
  const next = await port.appoint(as("ada"), host("ada", { place: { type: "rtc.call", id: "gone" } }));
  const kept = await port.appoint(as("bob"), host("bob", { place: { type: "rtc.call", id: "unsure" } }));
  assert.equal(await sweep(), 1);
  assert.deepEqual([(await repository.get(next.id))?.ended, (await repository.get(kept.id))?.ended], ["place_ended", undefined]);
  assert.equal(await sweep(), 0, "a second sweep finds nothing more");
});

test("a run the engine restores is found by its own id, ended or not", async () => {
  const { port, as, host, system } = keeper();
  const made = await port.appoint(as("ada"), host("ada"));
  await port.bind(made.id, { run: "engine-run-1" });
  assert.equal(await port.runAppointment("default", "engine-run-1"), made.id);
  assert.equal(await port.runAppointment("other", "engine-run-1"), undefined);
  await port.end(system, made.id, "place_ended");
  assert.equal(await port.runAppointment("default", "engine-run-1"), made.id, "so that the restored run's late act is refused with its reason");
});

test("get reads one delegation in its own workspace, ended or not, and nothing of another workspace", async () => {
  const { port, as, host, system } = keeper();
  const made = await port.appoint(as("ada"), host("ada"));
  assert.deepEqual(await port.get("default", made.id), made);
  assert.equal(await port.get("other", made.id), undefined);
  assert.equal(await port.get("default", "dlg-unknown"), undefined);
  const ended = await port.end(system, made.id, "place_ended");
  assert.deepEqual(await port.get("default", made.id), ended, "a place's module reads an ended appointment to know why it ended");
  assert.equal(await port.get("other", made.id), undefined);
});

test("an unknown source or a timestamp that is not a finite non-negative integer is refused as invalid_input", async () => {
  const { port, as, host, space, refused, now } = keeper();
  assert.equal((await refused(port.appoint(as("ada"), host("ada", { source: "other" as never })))).code, "invalid_input");
  for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
    assert.equal((await refused(port.appoint(as("ada"), host("ada", { startsAt: bad })))).code, "invalid_input", `startsAt=${bad}`);
    assert.equal((await refused(port.appoint(as("ada"), host("ada", { expiresAt: bad })))).code, "invalid_input", `expiresAt=${bad}`);
  }
  const standing = await port.appoint(as("bob"), space("bob"));
  for (const bad of [Number.NaN, -1, now() + 1.5, Number.POSITIVE_INFINITY]) {
    assert.equal((await refused(port.update(as("bob"), standing.id, standing.revision, { expiresAt: bad }))).code, "invalid_input", `update expiresAt=${bad}`);
  }
});
