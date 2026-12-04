import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { DelegationRepository } from "./delegations-repository.ts";

/* What every store of agent delegations does, run against both databases in platform/database (AX1). */

const hosting = (id: string, change: Partial<AgentDelegation> = {}): AgentDelegation => ({
  id, workspace: "default", place: { type: "rtc.call", id: "call-1" }, role: "host", agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" },
  appointedBy: "ada", free: ["rtc.hand.lower"], ask: ["rtc.participant.remove"], never: ["meet.meeting.update"], source: "consent", startsAt: 100, expiresAt: 5_000, revision: 1, ...change,
});

export function delegationRepositoryContract(name: string, make: (t: TestContext) => Promise<DelegationRepository>) {
  test(`${name}: a delegation is kept as it was given, and found by its place, its agent and its person`, async (t) => {
    const store = await make(t);
    const whole = hosting("d1");
    assert.equal(await store.add(whole, 100), true);
    assert.deepEqual(await store.get("d1"), whole);
    // One that lasts until revoked has no end, and an organization's agent no person.
    const space = hosting("d2", { place: { type: "chat.conversation", id: "space-1" }, role: "spaceAgent", agent: { kind: "organization", id: "svc-1", name: "Helper" }, source: "administrator", expiresAt: undefined });
    delete space.expiresAt;
    assert.equal(await store.add(space, 200), true);
    assert.deepEqual(await store.get("d2"), space);
    assert.deepEqual((await store.at("default", { type: "rtc.call", id: "call-1" })).map((each) => each.id), ["d1"]);
    assert.deepEqual((await store.at("default", { type: "chat.conversation", id: "call-1" })).map((each) => each.id), []);
    assert.deepEqual((await store.ofAgent("default", "agent-ada")).map((each) => each.id), ["d1"]);
    assert.deepEqual((await store.ofPerson("default", "ada")).map((each) => each.id), ["d2", "d1"], "what they appointed, and what acts for them");
    assert.deepEqual((await store.ofPerson("other", "ada")).map((each) => each.id), []);
  });

  test(`${name}: a place has one delegation in force per role and agent, and one hosting or managing agent (AGH-025)`, async (t) => {
    const store = await make(t);
    assert.equal(await store.add(hosting("d1"), 100), true);
    assert.equal(await store.add(hosting("d2"), 110), false, "the same agent in the same role");
    assert.equal(await store.add(hosting("d3", { agent: { kind: "personal", id: "agent-bob", name: "Pip", person: "bob" }, appointedBy: "bob" }), 120), false, "another person's agent while one hosts");
    assert.equal(await store.get("d3"), undefined);
    // Attending is held by several, each once; another call and another organization are other places.
    const attending = (id: string, agent: string, person: string) => hosting(id, { role: "attendee", agent: { kind: "personal", id: agent, name: agent, person }, appointedBy: person });
    assert.equal(await store.add(attending("a1", "agent-bob", "bob"), 130), true);
    assert.equal(await store.add(attending("a2", "agent-chen", "chen"), 140), true);
    assert.equal(await store.add(attending("a3", "agent-bob", "bob"), 150), false);
    assert.equal(await store.add(hosting("d4", { place: { type: "rtc.call", id: "call-2" } }), 160), true);
    assert.equal(await store.add(hosting("d5", { workspace: "other" }), 170), true);
    // Two appointing at once: one is kept.
    const both = await Promise.all(["x1", "x2"].map((id) => store.add(hosting(id, { place: { type: "rtc.call", id: "call-3" }, ...(id === "x2" && { agent: { kind: "personal", id: "agent-bob", name: "Pip", person: "bob" } }) }), 180)));
    assert.deepEqual(both.filter(Boolean).length, 1);
    // Once it has ended, the place is free again, and the ended one stays readable.
    assert.equal((await store.end("d1", { at: 300, reason: "stopped", by: "ada" }))?.ended, "stopped");
    assert.equal(await store.add(hosting("d6", { agent: { kind: "personal", id: "agent-bob", name: "Pip", person: "bob" }, appointedBy: "bob" }), 310), true);
    assert.deepEqual((await store.at("default", { type: "rtc.call", id: "call-1" })).map((each) => each.id), ["a1", "a2", "d6"]);
    assert.deepEqual(await store.get("d1"), { ...hosting("d1"), revision: 2, endedAt: 300, ended: "stopped", endedBy: "ada" });
  });

  test(`${name}: a change names the revision it read, and nothing changes once it has ended`, async (t) => {
    const store = await make(t);
    await store.add(hosting("d1"), 100);
    const changed = { ...hosting("d1"), free: ["rtc.hand.lower", "rtc.participant.remove"], ask: [], expiresAt: 9_000, revision: 2 };
    assert.equal(await store.change(changed, 1), true);
    assert.deepEqual(await store.get("d1"), changed);
    assert.equal(await store.change({ ...changed, free: [], revision: 3 }, 1), false, "read before the change");
    // Until revoked: the end is taken away.
    const open = { ...changed, revision: 3 };
    delete (open as Partial<AgentDelegation>).expiresAt;
    assert.equal(await store.change(open, 2), true);
    assert.deepEqual(await store.get("d1"), open);
    // Ending twice ends once, and without a person where the workspace ended it.
    assert.equal((await store.end("d1", { at: 400, reason: "place_ended" }))?.endedAt, 400);
    assert.equal(await store.end("d1", { at: 500, reason: "stopped", by: "ada" }), undefined);
    assert.equal(await store.end("none", { at: 500, reason: "stopped" }), undefined);
    assert.deepEqual(await store.get("d1"), { ...open, revision: 4, endedAt: 400, ended: "place_ended" });
    assert.equal(await store.change({ ...open, free: [], revision: 5 }, 4), false);
  });

  test(`${name}: a run or a request is bound once, and the binding outlives the delegation's end`, async (t) => {
    const store = await make(t);
    await store.add(hosting("d1"), 100);
    await store.add(hosting("d2", { place: { type: "rtc.call", id: "call-2" } }), 100);
    assert.equal(await store.bound("default", "run:r1"), undefined);
    assert.equal(await store.bind("default", "run:r1", "d1", 110), "d1");
    assert.equal(await store.bind("default", "run:r1", "d1", 120), "d1", "binding again is the same binding");
    assert.equal(await store.bind("default", "run:r1", "d2", 130), "d1", "a key is bound once");
    assert.equal(await store.bind("default", "request:q1", "d2", 140), "d2");
    assert.equal(await store.bound("default", "run:r1"), "d1");
    assert.equal(await store.bound("other", "run:r1"), undefined);
    await store.end("d1", { at: 200, reason: "stopped" });
    assert.equal(await store.bound("default", "run:r1"), "d1");
    // The requests bound to each, for withdrawing them when it ends.
    await store.bind("default", "request:q2", "d1", 210);
    await store.bind("default", "request:q3", "d1", 220);
    assert.deepEqual(await store.requests("d1"), ["q2", "q3"]);
    assert.deepEqual(await store.requests("d2"), ["q1"]);
    assert.deepEqual(await store.requests("none"), []);
  });

  test(`${name}: what ran out of time and what still stands are found for the sweep, and a person's are listed with the recently ended`, async (t) => {
    const store = await make(t);
    await store.add(hosting("d1", { expiresAt: 1_000 }), 100);
    await store.add(hosting("d2", { place: { type: "rtc.call", id: "call-2" }, expiresAt: 3_000 }), 110);
    const open = hosting("d3", { place: { type: "chat.conversation", id: "space-1" }, role: "spaceAgent" });
    delete open.expiresAt;
    await store.add(open, 120);
    await store.add(hosting("d4", { workspace: "other", expiresAt: 500 }), 130);
    assert.deepEqual((await store.due(999, 10)).map((each) => each.id), ["d4"]);
    assert.deepEqual((await store.due(1_000, 10)).map((each) => each.id), ["d4", "d1"]);
    assert.deepEqual((await store.due(5_000, 2)).map((each) => each.id), ["d4", "d1"]);
    await store.end("d1", { at: 1_000, reason: "expired" });
    assert.deepEqual((await store.due(5_000, 10)).map((each) => each.id), ["d4", "d2"]);
    assert.deepEqual((await store.standing(undefined, 2)).map((each) => each.id), ["d2", "d3"]);
    assert.deepEqual((await store.standing("d3", 10)).map((each) => each.id), ["d4"]);
    assert.deepEqual((await store.listed("default", "ada", 1_000, 10)).map((each) => each.id), ["d3", "d2", "d1"]);
    assert.deepEqual((await store.listed("default", "ada", 1_001, 10)).map((each) => each.id), ["d3", "d2"]);
    assert.deepEqual((await store.listed("default", "ada", 0, 1)).map((each) => each.id), ["d3"]);
    assert.deepEqual((await store.listed("default", "bob", 0, 10)).map((each) => each.id), []);
  });

  test(`${name}: what a transaction did is kept together or not at all`, async (t) => {
    const store = await make(t);
    await assert.rejects(store.atomically(async (inside) => {
      await inside.add(hosting("d1"), 100);
      await inside.bind("default", "run:r1", "d1", 100);
      throw new Error("stop");
    }), /stop/);
    assert.equal(await store.get("d1"), undefined);
    assert.equal(await store.bound("default", "run:r1"), undefined);
    await store.atomically(async (inside) => {
      await inside.add(hosting("d1"), 100);
      await inside.bind("default", "run:r1", "d1", 100);
    });
    assert.equal(await store.bound("default", "run:r1"), "d1");
  });
}

/** A store kept in memory, held to the same contract: for the keeper's own tests. */
export function memoryDelegations(): DelegationRepository {
  let rows = new Map<string, { delegation: AgentDelegation; createdAt: number }>();
  let bindings = new Map<string, { delegation: string; at: number }>();
  const copy = (delegation: AgentDelegation) => structuredClone(delegation);
  const standing = (each: AgentDelegation) => each.endedAt === undefined;
  const alone = ["host", "spaceAgent"];
  const newest = (a: { delegation: AgentDelegation; createdAt: number }, b: { delegation: AgentDelegation; createdAt: number }) => b.createdAt - a.createdAt || a.delegation.id.localeCompare(b.delegation.id);
  const all = () => [...rows.values()];
  const store: DelegationRepository = {
    async add(delegation, createdAt) {
      const taken = all().some(({ delegation: each }) => standing(each) && each.workspace === delegation.workspace && each.place.type === delegation.place.type && each.place.id === delegation.place.id
        && each.role === delegation.role && (each.agent.id === delegation.agent.id || alone.includes(each.role)));
      if (taken || rows.has(delegation.id)) return false;
      rows.set(delegation.id, { delegation: copy(delegation), createdAt });
      return true;
    },
    async get(id) { const row = rows.get(id); return row && copy(row.delegation); },
    async at(workspace, place) {
      return all().filter(({ delegation: each }) => standing(each) && each.workspace === workspace && each.place.type === place.type && each.place.id === place.id)
        .sort((a, b) => a.createdAt - b.createdAt || a.delegation.id.localeCompare(b.delegation.id)).map(({ delegation }) => copy(delegation));
    },
    async ofAgent(workspace, agent) {
      return all().filter(({ delegation: each }) => standing(each) && each.workspace === workspace && each.agent.id === agent).sort(newest).map(({ delegation }) => copy(delegation));
    },
    async ofPerson(workspace, person) {
      return all().filter(({ delegation: each }) => standing(each) && each.workspace === workspace && (each.appointedBy === person || each.agent.person === person)).sort(newest).map(({ delegation }) => copy(delegation));
    },
    async listed(workspace, person, endedSince, limit) {
      return all().filter(({ delegation: each }) => each.workspace === workspace && (each.appointedBy === person || each.agent.person === person) && (each.endedAt === undefined || each.endedAt >= endedSince))
        .sort(newest).slice(0, limit).map(({ delegation }) => copy(delegation));
    },
    async change(delegation, expectedRevision) {
      const row = rows.get(delegation.id);
      if (!row || row.delegation.workspace !== delegation.workspace || row.delegation.revision !== expectedRevision || !standing(row.delegation)) return false;
      const { expiresAt: _end, ...rest } = row.delegation;
      row.delegation = { ...rest, free: [...delegation.free], ask: [...delegation.ask], never: [...delegation.never], ...(delegation.expiresAt !== undefined && { expiresAt: delegation.expiresAt }), revision: delegation.revision };
      return true;
    },
    async end(id, end) {
      const row = rows.get(id);
      if (!row || !standing(row.delegation)) return undefined;
      row.delegation = { ...row.delegation, endedAt: end.at, ended: end.reason, ...(end.by && { endedBy: end.by }), revision: row.delegation.revision + 1 };
      return copy(row.delegation);
    },
    async bind(workspace, key, delegation, at) {
      const full = `${workspace}\u0000${key}`;
      if (!bindings.has(full)) bindings.set(full, { delegation, at });
      return bindings.get(full)!.delegation;
    },
    async bound(workspace, key) { return bindings.get(`${workspace}\u0000${key}`)?.delegation; },
    async requests(delegation) {
      return [...bindings].filter(([key, value]) => value.delegation === delegation && key.split("\u0000")[1].startsWith("request:"))
        .sort(([a, x], [b, y]) => x.at - y.at || a.localeCompare(b)).map(([key]) => key.split("\u0000")[1].slice("request:".length));
    },
    async due(now, limit) {
      return all().filter(({ delegation: each }) => standing(each) && each.expiresAt !== undefined && each.expiresAt <= now)
        .sort((a, b) => a.delegation.expiresAt! - b.delegation.expiresAt! || a.delegation.id.localeCompare(b.delegation.id)).slice(0, limit).map(({ delegation }) => copy(delegation));
    },
    async standing(after, limit) {
      return all().filter(({ delegation: each }) => standing(each) && each.id > (after ?? "")).sort((a, b) => a.delegation.id.localeCompare(b.delegation.id)).slice(0, limit).map(({ delegation }) => copy(delegation));
    },
    async atomically(change) {
      const before = { rows: structuredClone([...rows]), bindings: structuredClone([...bindings]) };
      try { return await change(store); } catch (error) { rows = new Map(before.rows); bindings = new Map(before.bindings); throw error; }
    },
  };
  return store;
}
