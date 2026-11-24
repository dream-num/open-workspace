import assert from "node:assert/strict";
import { test } from "node:test";
import type { CopilotRepository, StoredAgent, StoredNote, StoredRun, StoredSession } from "./repository.ts";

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

export function copilotRepositoryContract(name: string, make: () => CopilotRepository | Promise<CopilotRepository>) {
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
