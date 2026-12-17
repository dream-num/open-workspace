import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowledgePassage } from "../../platform/core/src/knowledge.ts";
import { activities, requireAgentResult, requireFlowResult, suiteOwner } from "./enterprise-suite.mts";
import { checkAgent } from "./enterprise-agent.mts";
import { checkResults, liveProbe, postStages, reachableAudience, resetCategory, suiteSchedule, walDifference, workdayApi, workdayLimits, workdayPlacement, workdayRoom } from "./enterprise-workday.mts";

import { queryDifference, queryGroup } from "./postgres-calls.mts";

test("a quiet socket must answer the current probe even if its handshake succeeded", () => {
  const quiet = liveProbe(0, 50);
  assert.equal(quiet.check(5049), undefined);
  assert.equal(quiet.check(5050), 1);
  quiet.frame({ type: "pong", sequence: 1 }, 5100);
  assert.equal(quiet.check(10100), 2);
  quiet.frame({ type: "pong", sequence: 1 }, 10500);
  assert.equal(quiet.check(14099), undefined);
  assert.equal(quiet.check(14100), "timeout");
});

test("a workday burst returns to the same rate with a separate observation window", () => {
  const workload = { rates: [20, 200, 20], seconds: 10 };
  assert.deepEqual(postStages({ ...workload, rateSeconds: [60, 5, 30] }), [
    { rate: 20, duration: 60 }, { rate: 200, duration: 5 }, { rate: 20, duration: 30 },
  ]);
  assert.deepEqual(postStages({ ...workload, soakSeconds: 120 }).map(s => s.duration), [120, 120, 120]);
  assert.throws(() => postStages({ ...workload, rateSeconds: [5] }));
  assert.throws(() => postStages({ ...workload, rateSeconds: [5, 0, 5] }));
  assert.throws(() => postStages({ ...workload, rateSeconds: [5, 3, 5], soakSeconds: 60 }));
});

test("workday statement groups are bounded and count each round trip once", () => {
  assert.equal(queryGroup("  BEGIN"), "transaction");
  assert.equal(queryGroup({ text: "SELECT pg_advisory_xact_lock($1)" }), "locks");
  assert.equal(queryGroup("WITH a AS (INSERT INTO chat_messages) INSERT INTO outbox"), "chat");
  assert.equal(queryGroup("SELECT * FROM knowledge_passages"), "knowledge");
  assert.equal(queryGroup("SELECT * FROM private_table"), "other");
  assert.deepEqual(queryDifference({ chat: 8 }, { chat: 11, tasks: 2 }), { chat: 3, tasks: 2 });
});

test("the workday send window is explicit, bounded and leaves space for reads", () => {
  assert.deepEqual(workdayLimits(), { senders: 32, broadcasts: 96, requests: 128 });
  assert.deepEqual(workdayLimits(128), { senders: 128, broadcasts: 384, requests: 512 });
  for (const invalid of [0, 1.5, -1, NaN, 513]) assert.throws(() => workdayLimits(invalid));
});

test("disconnected sockets release wait slots without shrinking the expected audience", () => {
  const room = { first: 4, size: 2 };
  const offline = new Set<number>();
  assert.equal(reachableAudience(room, offline), 2);
  offline.add(4);
  assert.equal(reachableAudience(room, offline), 1);
  offline.add(6);
  assert.equal(reachableAudience(room, offline), 1);
  offline.add(5);
  assert.equal(reachableAudience(room, offline), 0);
  assert.equal(room.size, 2);
});

test("Live reset metrics distinguish failed checks and backpressure without retaining peer text", () => {
  assert.equal(resetCategory("Access could not be confirmed in time. Reconnect and reload."), "authorizationTimeout");
  assert.equal(resetCategory("This connection fell too far behind. Reload what it shows."), "backpressure");
  assert.equal(resetCategory("The session changed. Reconnect and reload."), "sessionChanged");
  assert.equal(resetCategory("Too much happened since the last event."), "replay");
  assert.equal(resetCategory("Details supplied by another server"), "other");
});

test("the suite makes no agent requests by default and requires an explicit loopback test relay", () => {
  assert.deepEqual(suiteSchedule({}), { suiteRate: 0, agentEvery: 0 });
  assert.throws(() => suiteSchedule({ agentEvery: 10 }));
  for (const rate of [-1, 0.5, NaN, Infinity]) {
    assert.throws(() => suiteSchedule({ suiteRate: rate }));
    assert.throws(() => suiteSchedule({ suiteRate: 6, agentEvery: rate }));
  }
  const relay = { endpoint: "http://127.0.0.1:8888/v1", token: "test", model: "chat" };
  checkAgent(relay);
  assert.throws(() => checkAgent({ ...relay, endpoint: "https://example.test/v1" }));
  assert.throws(() => checkAgent({ ...relay, token: "" }));
});

test("the mixed workload separates editor placement from the production conversation ring", () => {
  assert.equal(workdayPlacement({}, false), 1);
  assert.equal(workdayPlacement({ liveApi: 1 }, true), 2);
  assert.throws(() => workdayPlacement({ liveApi: 2 }, true));
  assert.throws(() => workdayPlacement({ liveApi: -1 }, false));
  assert.equal(workdayPlacement({ writers: 2, httpGateway: true, splitForms: true }, true), 2);
  assert.equal(workdayPlacement({ writers: 4, apiCount: 4, httpGateway: true }, true), 4);
  assert.throws(() => workdayPlacement({ writers: 2 }, true));
  assert.throws(() => workdayPlacement({ writers: 2, primaryWriter: true, httpGateway: true }, true));
  assert.throws(() => workdayPlacement({ apiCount: 2 }, false));
  assert.throws(() => workdayPlacement({ apiCount: 1, splitForms: true }, true));
  for (const writers of [0, -1, 0.5, 3, NaN]) assert.throws(() => workdayPlacement({ writers, httpGateway: true }, true));
});

test("primary writer placement changes only the destination of chat writes", () => {
  for (const operation of ["chat.message.send", "chat.read.mark"]) {
    assert.equal(workdayApi(3, 2, operation), 1);
    assert.equal(workdayApi(3, 2, operation, true), 0);
  }
  for (const operation of ["knowledge.search", "chat.message.list", "contacts.contact.update"]) {
    assert.equal(workdayApi(3, 2, operation, true), 1);
  }
});

test("the synthetic table and interactive model sessions use their owning API", () => {
  for (const op of ["copilot.run.start", "copilot.run.read", "forms.form.create", "forms.response.submit", "office.sheet.write"]) {
    assert.equal(suiteOwner(op), 0);
    assert.equal(suiteOwner(op, true), op.startsWith("forms.") ? 1 : 0);
  }
  for (const op of ["forms.response.mine", "calendar.event.get", "knowledge.search", "chat.message.send"]) {
    assert.equal(suiteOwner(op), undefined);
  }
});

test("scheduled rooms stay inside the online cohort and exclude the observer", () => {
  for (const online of [10, 37, 499, 501, 10000]) {
    for (const profile of ["office", "challenge"] as const) {
      for (let i = 0; i < 12000; i++) {
        const room = workdayRoom(i, 200, online, profile);
        assert(room.first >= 0 && room.first + room.size <= online);
        if (i === 0) assert.deepEqual(room, { id: "company", first: 0, size: online });
      }
    }
  }
});

test("the office schedule and the 200/s challenge have distinct fan-out budgets", () => {
  for (const profile of ["office", "challenge"] as const) {
    const rooms = Array.from({ length: 12000 }, (_, i) => workdayRoom(i, 200, 10000, profile));
    const count = (kind: string) => rooms.filter(room => room.id.startsWith(kind)).length;
    assert.deepEqual(["pair", "team", "dept", "company"].map(count),
      profile === "office" ? [10800, 960, 239, 1] : [7200, 3600, 1080, 120]);
  }
});

test("global search rejects a missing original, a private hit, a partial response or a leaked cursor", () => {
  const common = { text: "project1", revision: "1", language: "en", updatedAt: 1 };
  const todo: KnowledgePassage = { ...common, id: "task", resource: { type: "todos.item", id: "u33-1", workspace: "default" },
    anchor: { kind: "task", listId: "primary:u33", taskId: "u33-1" } };
  const event: KnowledgePassage = { ...common, id: "event", resource: { type: "calendar.event", id: "u33-1", workspace: "default" },
    anchor: { kind: "calendarEvent", eventId: "u33-1", calendarId: "primary:u33" } };
  const passages = [event, todo];
  checkResults({ passages }, "u33", common.text, true);
  checkResults({ passages: [] }, "u34", common.text, false);
  assert.throws(() => checkResults({ passages: [todo] }, "u33", common.text, true));
  assert.throws(() => checkResults({ passages }, "u34", common.text, true));
  assert.throws(() => checkResults({ passages }, "u34", common.text, false));
  assert.throws(() => checkResults({ passages, unavailableModules: ["calendar"] }, "u33", common.text, true));
  assert.throws(() => checkResults({ passages: [], nextCursor: "more" }, "u34", common.text, false));
});

test("a mixed workday measures completed runs and the requested read-only agent action", () => {
  assert.equal(activities.length, 6);
  const steps = [{ capability: "drive.file.search", outcome: "done" }];
  requireAgentResult({ state: "done", steps });
  assert.throws(() => requireAgentResult({ state: "running", steps }));
  assert.throws(() => requireAgentResult({ state: "done", steps: [] }));
  assert.throws(() => requireAgentResult({ state: "done", steps: [...steps, ...steps] }));
  assert.throws(() => requireAgentResult({ state: "done", steps: [{ capability: "drive.file.search", outcome: "denied" }] }));
  assert.throws(() => requireAgentResult({ state: "done", steps: [{ capability: "drive.file.search", outcome: "failed",
    reason: "invalid_input: This is not a cursor. Unknown input." }] }), /invalid pagination cursor/);
  assert.throws(() => requireFlowResult({ state: "done", steps: [], answer: { marker: "saved" } }, "saved"));
});

test("workday WAL measurements discard a reset and regressing counters", () => {
  const start = { bytes: 120, images: 10, syncs: 65, reset: "one" };
  const end = { bytes: 300, images: 12, syncs: 72, reset: "one" };
  assert.deepEqual(walDifference(start, end), { bytes: 180, images: 2, syncs: 7 });
  assert.deepEqual(walDifference(start, { ...end, syncs: null }), { bytes: 180, images: 2, syncs: null });
  assert.equal(walDifference(start, { ...end, reset: "two" }), null);
  assert.equal(walDifference(start, { ...end, images: 2 }), null);
});
