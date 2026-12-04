import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import type { CallRecord, RtcRepository, VoiceSessionRecord } from "./repository.ts";
import { createVoiceSessions, FAILING_NEEDS_MS, NEED_ANSWER_MS } from "./voice-session.ts";

/*
 * What keeps a call's voice session (MA1; the review of its first step): the needs, each within a time limit, only
 * where its module is on, failing ones for a while at most, and a sweep that no slow need holds up. The store is a
 * fake of the few rows `settle` reads; the takeover itself is tested through the server in apps/api/src/rtc-agent.test.ts.
 */

function fakeStore(calls: string[]) {
  const sessions = new Map<string, VoiceSessionRecord>(calls.map((call) => [call, { workspace: "w", call, state: "waiting", fence: 0, updatedAt: 1 }]));
  const callRows = new Map<string, CallRecord>(calls.map((call) => [call, { id: call, workspace: "w", originType: "test", originId: call, mode: "meeting", state: "active",
    createdBy: "ada", createdAt: 1, policy: defaultCallPolicy, policyRevision: 1, revision: 1, mediaEpoch: 1 }]));
  const store = {
    async voiceSession(_workspace: string, call: string) { const found = sessions.get(call); return found && { ...found }; },
    async putVoiceSession(session: VoiceSessionRecord) { sessions.set(session.call, { ...session }); },
    async call(_workspace: string, call: string) { return callRows.get(call); },
    async callAgents() { return []; },
    async openVoiceSessions() { return [...sessions.values()].filter((session) => session.state !== "ended"); },
    async atomically<T>(change: (inside: unknown) => Promise<T>) { return change(store); },
  };
  return { repository: store as unknown as RtcRepository, sessions };
}

function sessionsOver(calls: string[]) {
  const { repository, sessions } = fakeStore(calls);
  let time = 0;
  const logs: string[] = [];
  const voice = createVoiceSessions({
    repository, events: { publish: async () => undefined } as never, agents: { left: async () => undefined }, delegations: () => undefined, leaseMs: 6000,
    media: { renewAgents: async () => true, poke() {} }, log: (_error, message) => { logs.push(message); }, clock: () => time,
  });
  return { voice, sessions, logs, advance: (ms: number) => { time += ms; } };
}

test("a need's module that is off is not asked, and a need that answers yes keeps the session", async () => {
  const { voice, sessions } = sessionsOver(["a"]);
  let asked = 0, on = false, wanted = true;
  voice.registry.need({ name: "test.captions", on: async () => on, wanted: async () => { asked++; return wanted; } });
  assert.equal(await voice.settle("w", "a"), true, "off: nothing wants it, and it ends");
  assert.equal(asked, 0, "a need of a module that is off is not asked");
  sessions.set("a", { ...sessions.get("a")!, state: "waiting", updatedAt: 2 });
  on = true;
  assert.equal(await voice.settle("w", "a"), false);
  assert.equal(sessions.get("a")!.state, "waiting");
  wanted = false;
  assert.equal(await voice.settle("w", "a"), true);
  assert.equal(sessions.get("a")!.state, "ended");
});

test("a need that hangs counts as yes after its time limit, is logged once, and keeps the session a minute at most", async () => {
  const { voice, sessions, logs, advance } = sessionsOver(["a"]);
  let yes = 0;
  voice.registry.need({ name: "test.hangs", wanted: () => new Promise<boolean>(() => undefined) });
  voice.registry.need({ name: "test.no", wanted: async () => { yes++; return false; } });
  const started = Date.now();
  assert.equal(await voice.settle("w", "a"), false, "the hung need counts as yes");
  const took = Date.now() - started;
  assert.ok(took >= NEED_ANSWER_MS - 50 && took < NEED_ANSWER_MS + 500, `one time limit, the needs asked at once: ${took} ms`);
  assert.equal(yes, 1);
  advance(FAILING_NEEDS_MS - 1);
  assert.equal(await voice.settle("w", "a"), false, "still kept, inside the minute");
  assert.equal(logs.filter((message) => message.includes("test.hangs")).length, 1, "logged once for the session");
  advance(1);
  assert.equal(await voice.settle("w", "a"), true, "failing needs alone keep it no longer than a minute");
  assert.equal(sessions.get("a")!.state, "ended");
});

test("a need that throws counts as yes, and an answer of yes in between starts its minute again", async () => {
  const { voice, advance } = sessionsOver(["a"]);
  let mode: "throw" | "yes" = "throw";
  voice.registry.need({ name: "test.flaky", wanted: async () => { if (mode === "throw") throw new Error("Not now."); return true; } });
  assert.equal(await voice.settle("w", "a"), false);
  advance(FAILING_NEEDS_MS - 10);
  mode = "yes";
  assert.equal(await voice.settle("w", "a"), false);
  // Its minute starts again at the first failure after the yes.
  mode = "throw";
  assert.equal(await voice.settle("w", "a"), false);
  advance(FAILING_NEEDS_MS - 10);
  assert.equal(await voice.settle("w", "a"), false, "inside the new minute");
  advance(10);
  assert.equal(await voice.settle("w", "a"), true);
});

test("a sweep is not held up by one session's slow need", async () => {
  const calls = Array.from({ length: 20 }, (_, index) => `c${index}`);
  const { voice, sessions } = sessionsOver(calls);
  voice.registry.need({ name: "test.slow", wanted: (_workspace, call) => call === "c0" ? new Promise<boolean>(() => undefined) : Promise.resolve(false) });
  const started = Date.now();
  await voice.sweep();
  const took = Date.now() - started;
  assert.ok(took < 2 * NEED_ANSWER_MS + 500, `the sweep took ${took} ms for 20 sessions, one of them with a hung need`);
  assert.equal([...sessions.values()].filter((session) => session.state === "ended").length, 19, "every other session nobody needs ended");
  assert.equal(sessions.get("c0")!.state, "waiting");
});
