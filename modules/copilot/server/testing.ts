import assert from "node:assert/strict";
import { test } from "node:test";
import type { CopilotRepository, StoredActivity, StoredAgent, StoredFailure, StoredInboxItem, StoredNote, StoredProposal, StoredRun, StoredSession, StoredSkill, StoredWork } from "./repository.ts";

/* What every store of Copilot's conversations does, run against each (memory here, both databases in platform/database). */

const session = (id: string, change: Partial<StoredSession> = {}): StoredSession =>
  ({ id, workspace: "default", user: "ada", title: `Conversation ${id}`, createdAt: 100, updatedAt: 100, ...change });
const run = (id: string, change: Partial<StoredRun> = {}): StoredRun => ({
  id, session: "s1", workspace: "default", user: "ada", state: "done", prompt: "Sum column B", answer: "The total is 42.",
  target: { resource: { workspace: "default", type: "drive.file", id: "f1" }, name: "Budget", revision: 7 },
  context: { moduleId: "office", surfaceId: "sheet:f1", providerId: "office.sheet", sight: "content", note: "Copilot sees the selection.", resources: [{ workspace: "default", type: "drive.file", id: "f1" }] },
  profileVersion: "p1", provider: "pi", use: "copilot.chat", startedAt: 100, endedAt: 110,
  steps: [{ call: "c1", capability: "office.sheet.read", effect: "none", title: "Reads cells.", target: true, outcome: "done", at: 101, endedAt: 102 }],
  artifacts: [{ workspace: "default", type: "drive.file", id: "f9" }], ...change,
});

const agent = (person: string, change: Partial<StoredAgent> = {}): StoredAgent => ({
  workspace: "default", person, id: `agent-${person}`, name: "Mochi", persona: "cheerful", face: { shape: "mug", color: "#1a73e8", eyes: "#202124" },
  version: 1, createdAt: 100, updatedAt: 100, ...change,
});
const note = (id: string, change: Partial<StoredNote> = {}): StoredNote => ({ workspace: "default", person: "ada", id, text: "Reports go to Grace on Fridays.", createdAt: 100, updatedAt: 100, ...change });

const work = (change: Partial<StoredWork> = {}): StoredWork => ({ workspace: "default", person: "ada", day: "2026-11-24", calls: 0, version: 1, ...change });
const item = (id: string, at: number, change: Partial<StoredInboxItem> = {}): StoredInboxItem =>
  ({ workspace: "default", person: "ada", id, at, source: { kind: "event", name: "calendar.event.created", id }, text: `Event ${id}`, ...change });
const proposal = (id: string, change: Partial<StoredProposal> = {}): StoredProposal => ({
  workspace: "default", person: "ada", id, agent: "agent-ada", state: "waiting", capability: "chat.message.send", input: { space: "s1", text: "Done." },
  title: "Sends a message.", effect: "write", to: ["s1"], why: "Speaking in Chat asks first.", source: { kind: "schedule" }, createdAt: 100, expiresAt: 1000, ...change,
});
const entry = (id: string, at: number, change: Partial<StoredActivity> = {}): StoredActivity => ({
  workspace: "default", person: "ada", id, agent: "agent-ada", at, capability: "calendar.event.create", title: "Creates an event.", effect: "write", outcome: "done",
  source: { kind: "schedule" }, undo: { available: true }, inverse: { capability: "calendar.event.delete", input: { event: "e1" } }, ...change,
});
const failure = (key: string, change: Partial<StoredFailure> = {}): StoredFailure => ({
  workspace: "default", person: "ada", key, id: `f-${key}`, kind: "modelUnavailable", code: "unavailable", message: "The model is out of reach.", paused: false, count: 1, firstAt: 100, lastAt: 100, ...change,
});

const skill = (id: string, change: Partial<StoredSkill> = {}): StoredSkill =>
  ({ workspace: "default", id, scope: "personal", owner: { id: "ada", name: "Ada" }, createdAt: 100, updatedAt: 100, ...change });

export function copilotRepositoryContract(name: string, make: () => CopilotRepository | Promise<CopilotRepository>) {
  test(`${name}: skills are kept per organization, each person's state of them apart, and a skill goes with every state of it (WA6)`, async () => {
    const store = await make();
    const mine = skill("s1", { template: "quick-overview" });
    const published = skill("o1", { scope: "organization", createdAt: 200, text: { name: "Brand voice", description: "When writing for customers.", instructions: "Plain words." }, publishedFrom: "s1" });
    await store.putSkill(mine);
    await store.putSkill(published);
    await store.putSkill(skill("x1", { workspace: "other" }));
    assert.deepEqual(await store.skill("default", "s1"), mine);
    assert.deepEqual(await store.skill("default", "o1"), published);
    assert.equal(await store.skill("other", "s1"), undefined);
    assert.deepEqual((await store.skills("default")).map((entry) => entry.id), ["s1", "o1"]);
    assert.deepEqual((await store.skills("default", "organization")).map((entry) => entry.id), ["o1"]);
    await store.putSkill({ ...mine, updatedAt: 300, copiedFrom: "s0" });
    assert.equal((await store.skill("default", "s1"))?.copiedFrom, "s0");

    await store.putSkillState({ workspace: "default", person: "ada", skill: "s1", state: "on", at: 110 });
    await store.putSkillState({ workspace: "default", person: "ada", skill: "o1", state: "off", at: 120 });
    await store.putSkillState({ workspace: "default", person: "bob", skill: "o1", state: "on", at: 130 });
    await store.putSkillState({ workspace: "default", person: "ada", skill: "s1", state: "off", at: 140 });
    assert.deepEqual((await store.skillStates("default", "ada")).map((entry) => [entry.skill, entry.state, entry.at]), [["o1", "off", 120], ["s1", "off", 140]]);
    assert.deepEqual((await store.skillStates("default", "bob")).map((entry) => entry.skill), ["o1"]);
    assert.equal(await store.removeSkill("default", "o1"), true);
    assert.equal(await store.removeSkill("default", "o1"), false);
    assert.deepEqual((await store.skillStates("default", "bob")), []);
    assert.deepEqual((await store.skillStates("default", "ada")).map((entry) => entry.skill), ["s1"]);
  });

  test(`${name}: a run keeps the skills it was given (WA6)`, async () => {
    const store = await make();
    await store.putSession(session("s1"));
    const used = run("r1", { skills: [{ id: "s1", name: "Weekly status in three bullets", scope: "personal", how: "named" }] });
    await store.putRun(used);
    await store.putRun(run("r2", { startedAt: 200 }));
    assert.deepEqual(await store.run("default", "r1"), used);
    assert.equal("skills" in (await store.run("default", "r2"))!, false);
  });

  test(`${name}: a run keeps the time it reads its prompt in and the expressions it worked out (G8)`, async () => {
    const store = await make();
    await store.putSession(session("s1"));
    const frame = {
      now: "2026-11-29T17:00:00.000Z", timeZone: "America/New_York", today: "2026-11-29", week: { firstDay: 7 as const, minimalDays: 1 }, language: "en-US", formatLocale: "en-US",
      sources: { timeZone: "settings" as const, week: "settings" as const, language: "settings" as const }, version: "config 1, packs bundled, tzdb 2025b",
    };
    const timed = run("r1", { time: { frame, mentions: [{ text: "next Monday", start: 5, end: 16, state: "clarified", value: { kind: "date", date: "2026-12-07" }, meaning: "Monday of next week" }] } });
    await store.putRun(timed);
    assert.deepEqual(await store.run("default", "r1"), timed);
    await store.putRun(run("r2", { startedAt: 200 }));
    assert.equal("time" in (await store.run("default", "r2"))!, false);
  });

  test(`${name}: an agent's work is changed at the version read, and agents with no wake planned are found (WA2)`, async () => {
    const store = await make();
    await store.putAgent(agent("ada"), 0);
    await store.putAgent(agent("bob", { createdAt: 150 }), 0);
    assert.equal(await store.work("default", "ada"), undefined);
    assert.deepEqual(await store.unplanned(500, 10), [{ workspace: "default", person: "ada" }, { workspace: "default", person: "bob" }]);
    assert.equal(await store.putWork(work({ nextWake: 900 }), 0), true);
    assert.equal(await store.putWork(work(), 0), false, "made once");
    assert.equal(await store.putWork(work({ version: 2, calls: 3 }), 2), false, "a change read at another version is refused");
    // What its person repeats is kept with the work (WA4).
    const stopped = work({ version: 2, nextWake: 900, stoppedAt: 400, stoppedBy: "ada", calls: 3,
      repeats: [{ key: "k1", type: "chat.message.created", seen: [{ at: 300, date: "2026-11-20", weekDay: 5, minute: 960 }], timeZone: "Europe/Berlin", proposedAt: 350 }] });
    assert.equal(await store.putWork(stopped, 1), true);
    assert.deepEqual(await store.work("default", "ada"), stopped);
    assert.deepEqual(await store.unplanned(500, 10), [{ workspace: "default", person: "bob" }]);
    assert.deepEqual(await store.unplanned(1000, 1), [{ workspace: "default", person: "ada" }]);
  });

  test(`${name}: what changed waits once per item, the oldest first, until a wake takes it (WA2)`, async () => {
    const store = await make();
    assert.equal(await store.addInbox(item("e2", 200)), true);
    assert.equal(await store.addInbox(item("e1", 100)), true);
    assert.equal(await store.addInbox(item("e1", 100, { text: "Again" })), false, "an event is kept once");
    assert.equal(await store.addInbox(item("e1", 100, { person: "bob" })), true);
    assert.deepEqual(await store.inbox("default", "ada", 10), [item("e1", 100), item("e2", 200)]);
    assert.deepEqual((await store.inbox("default", "ada", 1)).map((each) => each.id), ["e1"]);
    assert.equal(await store.takeInbox("default", "ada", ["e1", "missing"]), 1);
    assert.deepEqual((await store.inbox("default", "ada", 10)).map((each) => each.id), ["e2"]);
    assert.equal((await store.inbox("default", "bob", 10)).length, 1);
  });

  test(`${name}: a proposal is answered once, from the state it was read in, and only its person's (WA2)`, async () => {
    const store = await make();
    assert.equal(await store.putProposal(proposal("p1")), true);
    assert.equal(await store.putProposal(proposal("p1")), false, "made once");
    assert.equal(await store.putProposal(proposal("p2", { createdAt: 200 })), true);
    assert.equal(await store.putProposal(proposal("p3", { person: "bob" })), true);
    const accepted = proposal("p1", { state: "accepted", answeredAt: 300, answeredBy: "ada" });
    assert.equal(await store.putProposal({ ...accepted, person: "bob" }, "waiting"), false, "another person's is not answered");
    assert.equal(await store.putProposal(accepted, "waiting"), true);
    assert.equal(await store.putProposal(proposal("p1", { state: "declined" }), "waiting"), false, "an answered one is answered once");
    assert.deepEqual(await store.proposal("default", "p1"), accepted);
    assert.deepEqual((await store.proposals("default", "ada", { limit: 10 })).map((each) => each.id), ["p2", "p1"]);
    assert.deepEqual((await store.proposals("default", "ada", { state: "waiting", limit: 10 })).map((each) => each.id), ["p2"]);
    assert.equal(await store.proposal("other", "p1"), undefined);
  });

  test(`${name}: activity is listed the latest first, in pages, and undone once (WA2)`, async () => {
    const store = await make();
    await store.addActivity(entry("a1", 100));
    await store.addActivity(entry("a2", 200, { outcome: "refused", rule: { key: "copilot.agentAppDrive", level: "organization" }, undo: { available: false, reason: "Nothing was done." } }));
    await store.addActivity(entry("a3", 300, { person: "bob" }));
    assert.deepEqual(await store.activity("default", "a1"), entry("a1", 100));
    assert.deepEqual((await store.activities("default", "ada", { limit: 10 })).map((each) => each.id), ["a2", "a1"]);
    assert.deepEqual((await store.activities("default", "ada", { before: 200, limit: 10 })).map((each) => each.id), ["a1"]);
    assert.equal(await store.markUndone("default", "bob", "a1", 400, "bob"), false, "another person's is not touched");
    assert.equal(await store.markUndone("default", "ada", "a1", 400, "ada"), true);
    assert.equal(await store.markUndone("default", "ada", "a1", 500, "ada"), false, "undone once");
    assert.deepEqual(await store.activity("default", "a1"), { ...entry("a1", 100), undoneAt: 400, undoneBy: "ada" });
  });

  test(`${name}: a failure is one entry under its key, and leaves the list once resolved (WA2)`, async () => {
    const store = await make();
    await store.putFailure(failure("model"));
    await store.putFailure(failure("model", { count: 2, lastAt: 300 }));
    await store.putFailure(failure("routine:weekly", { kind: "noAccess", code: "forbidden", lastAt: 200, routine: "weekly" }));
    assert.deepEqual(await store.failure("default", "ada", "model"), failure("model", { count: 2, lastAt: 300 }));
    assert.deepEqual((await store.failures("default", "ada")).map((each) => [each.key, each.count]), [["model", 2], ["routine:weekly", 1]]);
    await store.putFailure(failure("model", { count: 2, lastAt: 300, resolvedAt: 400 }));
    assert.deepEqual((await store.failures("default", "ada")).map((each) => each.key), ["routine:weekly"]);
    assert.equal((await store.failure("default", "ada", "model"))?.resolvedAt, 400);
    assert.deepEqual(await store.failures("default", "bob"), []);
  });

  test(`${name}: one agent per person and organization, changed only at the version it was read (WA1)`, async () => {
    const store = await make();
    assert.equal(await store.agent("default", "ada"), undefined);
    assert.equal(await store.putAgent(agent("ada"), 0), true);
    assert.equal(await store.putAgent(agent("ada", { id: "agent-other" }), 0), false, "a second agent for the same person is refused");
    assert.equal(await store.putAgent(agent("ada", { name: "Pixel", version: 2 }), 0), false, "a change read at an older version is refused");
    assert.equal(await store.putAgent(agent("ada", { name: "Pixel", face: { shape: "ghost", color: "#d93025", eyes: "#ffffff" }, version: 2, updatedAt: 200 }), 1), true);
    assert.equal(await store.putAgent(agent("ada", { id: "agent-other", version: 3 }), 2), false, "an agent keeps its id");
    assert.equal(await store.putAgent(agent("bob", { createdAt: 150 }), 0), true);
    assert.equal(await store.putAgent(agent("ada", { workspace: "other" }), 0), true);
    assert.deepEqual(await store.agent("default", "ada"), agent("ada", { name: "Pixel", face: { shape: "ghost", color: "#d93025", eyes: "#ffffff" }, version: 2, updatedAt: 200 }));
    assert.deepEqual((await store.agents("default")).map((entry) => entry.person), ["ada", "bob"]);
  });

  test(`${name}: an agent's notes are its person's alone, corrected and cleared by them (WSA-004)`, async () => {
    const store = await make();
    assert.equal(await store.putNote(note("n1")), true);
    assert.equal(await store.putNote(note("n2", { text: "Works 9 to 17.", updatedAt: 300 })), true);
    assert.equal(await store.putNote(note("n3", { person: "bob" })), true);
    assert.equal(await store.putNote(note("n1", { person: "bob", text: "Taken over" })), false, "another person's note is not touched");
    assert.equal(await store.putNote(note("n1", { text: "Reports go to Grace on Thursdays.", createdAt: 999, updatedAt: 400 })), true);
    assert.deepEqual(await store.notes("default", "ada"), [note("n1", { text: "Reports go to Grace on Thursdays.", updatedAt: 400 }), note("n2", { text: "Works 9 to 17.", updatedAt: 300 })]);
    assert.equal(await store.removeNotes("default", "bob", "n1"), 0);
    assert.equal(await store.removeNotes("default", "ada", "n1"), 1);
    assert.equal(await store.removeNotes("default", "ada"), 1);
    assert.deepEqual(await store.notes("default", "ada"), []);
    assert.equal((await store.notes("default", "bob")).length, 1);
  });

  test(`${name}: a conversation retains its owner across changes, turns and removal`, async () => {
    const store = await make();
    await store.putSession(session("s1"));
    await store.putRun(run("r1"));
    await assert.rejects(store.putSession(session("s1", { user: "grace", title: "Other draft" })), /no such conversation/);
    await assert.rejects(store.putRun(run("r2", { user: "grace" })), /no such conversation/);
    assert.deepEqual(await store.runs("default", "s1", "grace"), []);
    assert.equal(await store.removeSession("default", "s1", "grace"), false);
    assert.deepEqual(await store.session("default", "s1"), session("s1"));
    assert.deepEqual(await store.runs("default", "s1", "ada"), [run("r1")]);
  });

  test(`${name}: conversations are kept per person and organization, the latest first, and removed with their runs`, async () => {
    const store = await make();
    await store.putSession(session("s1"));
    await store.putSession(session("s2", { updatedAt: 300 }));
    await store.putSession(session("s3", { user: "grace" }));
    await store.putSession(session("s4", { workspace: "other" }));
    assert.deepEqual(await store.session("default", "s1"), session("s1"));
    assert.equal(await store.session("other", "s1"), undefined);
    assert.deepEqual((await store.sessions("default", "ada", 10)).map((entry) => entry.id), ["s2", "s1"]);
    assert.deepEqual((await store.sessions("default", "ada", 1)).map((entry) => entry.id), ["s2"]);
    await store.putSession(session("s1", { title: "Budget questions", updatedAt: 400 }));
    assert.deepEqual((await store.sessions("default", "ada", 10)).map((entry) => [entry.id, entry.title]), [["s1", "Budget questions"], ["s2", "Conversation s2"]]);
    await store.putRun(run("r1"));
    await store.putRun(run("r2", { session: "s2" }));
    assert.equal(await store.removeSession("default", "s1", "ada"), true);
    assert.equal(await store.removeSession("default", "s1", "ada"), false);
    assert.equal(await store.run("default", "r1"), undefined);
    assert.deepEqual((await store.run("default", "r2"))?.id, "r2");
  });

  test(`${name}: a run is kept whole and changed in place; the unfinished ones are found after a restart`, async () => {
    const store = await make();
    await store.putSession(session("s1"));
    const first = run("r1", { state: "running", endedAt: undefined, answer: "" });
    delete first.endedAt;
    await store.putRun(first);
    assert.deepEqual(await store.run("default", "r1"), first);
    const lean = run("r2", { startedAt: 200, state: "waiting", steps: [], artifacts: [] });
    for (const field of ["target", "context", "endedAt", "error"] as const) delete lean[field];
    await store.putRun(lean);
    assert.deepEqual(await store.run("default", "r2"), lean);
    assert.equal(await store.run("other", "r1"), undefined);
    assert.deepEqual((await store.unfinished()).map((entry) => entry.id).sort(), ["r1", "r2"]);
    await store.putRun(run("r1", { error: "The server restarted while this ran.", state: "failed" }));
    assert.deepEqual(await store.run("default", "r1"), run("r1", { error: "The server restarted while this ran.", state: "failed" }));
    assert.deepEqual((await store.runs("default", "s1", "ada")).map((entry) => entry.id), ["r1", "r2"]);
    assert.deepEqual((await store.unfinished()).map((entry) => entry.id), ["r2"]);
  });

  test(`${name}: a run keeps that its prompt was spoken, and a typed one stays unmarked (VOI-020)`, async () => {
    const store = await make();
    await store.putSession(session("s1"));
    const said = run("r1", { input: "voice", state: "running", answer: "" });
    await store.putRun(said);
    await store.putRun(run("r2", { startedAt: 200 }));
    assert.deepEqual(await store.run("default", "r1"), said);
    assert.equal("input" in (await store.run("default", "r2"))!, false);
    // The mark stays while the run is changed in place, as its answer is written and it ends.
    await store.putRun({ ...said, state: "done", answer: "42." });
    assert.deepEqual((await store.runs("default", "s1", "ada")).map((entry) => [entry.id, entry.input, entry.state]), [["r1", "voice", "done"], ["r2", undefined, "done"]]);
    assert.deepEqual((await store.unfinished()).map((entry) => entry.id), []);
  });

  test(`${name}: what the organization keeps no longer is purged, and a change that fails leaves nothing`, async () => {
    const store = await make();
    await store.putSession(session("s1", { updatedAt: 100 }));
    await store.putSession(session("s2", { updatedAt: 500 }));
    await store.putSession(session("s3", { workspace: "other", updatedAt: 100 }));
    await store.putRun(run("r1"));
    assert.equal(await store.purge("default", 200), 1);
    assert.deepEqual((await store.sessions("default", "ada", 10)).map((entry) => entry.id), ["s2"]);
    assert.equal(await store.run("default", "r1"), undefined);
    assert.ok(await store.session("other", "s3"));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putSession(session("s9"));
      throw new Error("refused");
    }));
    assert.equal(await store.session("default", "s9"), undefined);
  });
}
