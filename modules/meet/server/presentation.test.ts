import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallView, ParticipantView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { PresentationCollab } from "@open-workspace/server-core/call-presentations";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { HostAct, HostActs } from "@open-workspace/server-core/agent-delegations";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { AgentAppointmentRecord } from "./repository.ts";
import { createBusNetwork, type Bus } from "@open-workspace/server-core/bus";
import { createPresentationService } from "./presentation.ts";

function harness(bus?: Bus, speech?: (text: string, signal?: AbortSignal) => Promise<{ utterance: string; interrupted?: "voice" }>) {
  let clock = 1_000_000;
  const listeners: Array<(event: EventEnvelope) => void> = [];
  const emitted: Array<{ type: string; data: Record<string, unknown> }> = [];
  const publishedOps: Array<Parameters<PresentationCollab["publishOperation"]>[0]> = [];
  const evicted: Array<{ workspace: string; unitID: string; userIDs?: string[] }> = [];
  const ensured: string[] = [];

  const call: CallView = {
    id: "call-1", workspace: "ws-1", origin: { type: "meet.meeting", id: "m1" }, mode: "meeting", state: "active",
    createdBy: "ada", createdAt: clock, policy: { locked: false, publish: { audio: "everyone", video: "everyone", screen: "everyone" }, endsWithStarter: false },
    policyRevision: 1, revision: 1, mediaEpoch: 1,
  };
  const participants = new Map<string, ParticipantView>([
    ["ada", { id: "p-ada", user: { id: "ada", name: "Ada" }, role: "host", admission: "admitted", endpoints: [], stopped: { audio: false, video: false, screen: false } }],
    ["bob", { id: "p-bob", user: { id: "bob", name: "Bob" }, role: "participant", admission: "admitted", endpoints: [], stopped: { audio: false, video: false, screen: false } }],
    ["gus", { id: "p-gus", user: { id: "gus", name: "Gus" }, role: "guest", admission: "admitted", endpoints: [], stopped: { audio: false, video: false, screen: false } }],
    ["agent-ada", { id: "p-mochi", user: { id: "agent-ada", name: "Mochi · Ada's agent" }, kind: "agent", agent: { of: "ada", hosting: true }, role: "cohost", admission: "admitted", endpoints: [], stopped: { audio: false, video: false, screen: false } }],
  ]);

  const files = new Map<string, WorkspaceFile>([
    ["deck-1", { id: "deck-1", name: "Q3 Deck", kind: "slide", parentId: null, createdAt: 1, modifiedAt: 1 }],
    ["sheet-1", { id: "sheet-1", name: "Budget", kind: "sheet", parentId: null, createdAt: 1, modifiedAt: 1 }],
    ["folder-1", { id: "folder-1", name: "Docs", kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1 }],
  ]);
  const readableBy = new Map<string, Set<string>>([
    ["deck-1", new Set(["ada", "bob"])],
    ["sheet-1", new Set(["ada"])],
  ]);

  const delegation: AgentDelegation = {
    id: "del-1",
    workspace: "ws-1",
    place: { type: "rtc.call", id: "call-1" },
    role: "host",
    agent: { id: "agent-ada", name: "Mochi", kind: "personal" },
    appointedBy: "ada",
    source: "consent",
    startsAt: clock,
    free: ["meet.present.view", "meet.present.stop", "meet.present.narrate", "meet.agent.say"],
    ask: ["meet.present.start"],
    never: [],
    revision: 1,
  };
  const appointmentRow: AgentAppointmentRecord = {
    workspace: "ws-1",
    meeting: "m1",
    host: "ada",
    state: "appointed",
    call: "call-1",
    delegation: delegation.id,
    series: false,
    settings: {},
    revision: 1,
    updatedAt: clock,
  };
  let agentHeld = false;
  const inForce = async (workspace: string, callId: string) =>
    workspace === "ws-1" && callId === "call-1"
      ? { row: appointmentRow, delegation }
      : undefined;
  const agents = {
    async get(workspace: string, callId: string, delegationId: string) {
      if (workspace !== "ws-1" || callId !== "call-1" || delegationId !== delegation.id) return undefined;
      return { id: delegationId, participant: "p-mochi", state: agentHeld ? "held" : "ready", held: agentHeld };
    },
    async clear() {},
  };

  const ctx = (user: string, agent?: { id: string; name: string }, appointed = true): ExecutionContext => {
    const base: ExecutionContext = {
      workspace: "ws-1",
      actor: { id: user, name: user, kind: "person", ...(agent ? { agent } : {}) },
      scopes: ["read", "write"],
      channel: "http",
      requestId: `req-${clock}`,
    };
    return agent && appointed ? withAppointment(base, delegation) : base;
  };

  const calls = {
    async get(c: ExecutionContext, id: string) {
      if (id !== call.id) return undefined;
      const key = c.actor.agent?.id ?? c.actor.id;
      return participants.has(key) ? call : undefined;
    },
    async participant(c: ExecutionContext, id: string) {
      if (id !== call.id) return undefined;
      const key = c.actor.agent?.id ?? c.actor.id;
      return participants.get(key);
    },
  } as unknown as Calls;

  const documents = {
    async find(caller: { user: string }, id: string) {
      const f = files.get(id);
      if (!f) return undefined;
      if (f.kind === "folder") return f;
      return readableBy.get(id)?.has(caller.user) ? f : undefined;
    },
  } as unknown as Documents;

  const collab: PresentationCollab = {
    async readPages(_caller, fileId) {
      return { fileId, name: "Demo", kind: "slide", pages: [
        { id: "s1", number: 1, text: "", notes: "First sentence. Second sentence." },
        { id: "s2", number: 2, text: "", notes: "Final slide." },
      ] };
    },
    async ensureUnit(_caller, fileId) { ensured.push(fileId); return { revision: 1 }; },
    async publishOperation(input) { publishedOps.push(input); },
    async evictUnauthorized(workspace, unitID, userIDs) { evicted.push({ workspace, unitID, userIDs }); },
  };

  const events = {
    async publish(_c: ExecutionContext, type: string, data: Record<string, unknown>) {
      emitted.push({ type, data });
    },
    listen(fn: (e: EventEnvelope) => void) {
      listeners.push(fn);
      return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
    },
  } as unknown as Events;

  const fire = (type: string, data: Record<string, unknown>) => {
    const env = { id: "e1", workspace: "ws-1", type, version: 1, at: clock, subject: call.id, data } as unknown as EventEnvelope;
    for (const l of [...listeners]) l(env);
  };

  const service = createPresentationService({
    calls, bus,
    ...(speech ? {
      models: () => ({ async available() { return { state: "ready" }; } }) as never,
      capabilities: () => ({
        async execute(id: string, input: { text: string }, _ctx: ExecutionContext, signal?: AbortSignal) {
          assert.equal(id, "meet.agent.say");
          return speech(input.text, signal);
        },
      }) as never,
    } : {}),
    documents: () => documents,
    collab: () => collab,
    events,
    agents: () => agents as never,
    inForce,
    now: () => clock,
  });

  return {
    service, ctx, call, participants, publishedOps, evicted, ensured, emitted, fire, inForce, agents,
    setHeld: (held: boolean) => { agentHeld = held; },
    advance: (ms: number) => { clock += ms; },
  };
}

test("a lecture survives client disconnect, pauses on a voice and resumes at the unfinished sentence", { timeout: 3000 }, async () => {
  const heard: string[] = [];
  const h = harness(undefined, async text => {
    heard.push(text);
    return heard.length === 2 ? { utterance: "second", interrupted: "voice" } : { utterance: "spoken" };
  });
  const call = "call-1";
  const host = h.ctx("ada");
  const snapshot = () => h.service.port.get("ws-1", call)?.narration;
  await h.service.start(host, { call, file: "deck-1" });
  await assert.rejects(h.service.narrate(host, { call, action: "lecture", file: "sheet-1" }), /file changed/);
  await assert.rejects(h.service.narrate(h.ctx("bob"), { call, action: "lecture" }), /Only the appointed/);
  await assert.rejects(h.service.narrate(h.ctx("ada", { id: "agent-ada", name: "Mochi" }), { call, action: "lecture" }), /in person/);
  const request = new AbortController();
  assert.equal((await h.service.narrate(host, { call, action: "lecture" }, request.signal)).narration.lecture, "playing");
  request.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshot()?.lecture, "paused");
  assert.equal(snapshot()?.ended, "barge_in");
  const playback = () => h.service.port.get("ws-1", call)?.view?.operations["slide.operation.presentation.go-to-slide"];
  assert.equal(playback()?.params.slideId, "s1");
  assert.equal(h.service.port.afterQuestion?.("ws-1", call, "del-1"), undefined);
  assert.doesNotMatch(JSON.stringify([snapshot(), h.emitted]), /sentence/);
  h.setHeld(true);
  await assert.rejects(h.service.narrate(host, { call, action: "resume" }), /held/);
  h.setHeld(false);
  await h.service.narrate(host, { call, action: "resume" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ["First sentence.", "Second sentence.", "Second sentence.", "Final slide."]);
  assert.equal(snapshot()?.lecture, undefined);
  assert.equal(snapshot()?.pageId, "s2");
  assert.equal(playback()?.params.slideId, "s2");
  assert.equal(snapshot()?.ended, "completed");
});

test("only the interrupted lecture can continue once after an answer and manual controls win", async () => {
  const heard: string[] = [];
  const h = harness(undefined, async text => {
    heard.push(text);
    return heard.length === 2 || heard.length === 3 ? { utterance: "second", interrupted: "voice" } : { utterance: "spoken" };
  });
  const call = "call-1", host = h.ctx("ada");
  await h.service.start(host, { call, file: "deck-1" });
  await h.service.narrate(host, { call, action: "lecture", resumeAfterQuestions: true });
  await new Promise(resolve => setImmediate(resolve));
  const afterQuestion = h.service.port.afterQuestion!;
  assert.equal(afterQuestion("ws-1", call, "wrong"), undefined);
  const first = afterQuestion("ws-1", call, "del-1")!;
  first();
  await new Promise(resolve => setImmediate(resolve));
  first();
  const second = afterQuestion("ws-1", call, "del-1")!;
  assert.ok(second);
  await h.service.narrate(host, { call, action: "pause" });
  second();
  assert.equal(afterQuestion("ws-1", call, "del-1"), undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ["First sentence.", "Second sentence.", "Second sentence."]);
  await h.service.narrate(host, { call, action: "resume" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(heard.at(-1), "Final slide.");
});

test("returning to the editor on the same slide cancels an outstanding lecture continuation", async () => {
  const h = harness(undefined, async () => ({ utterance: "first", interrupted: "voice" }));
  const call = "call-1", host = h.ctx("ada");
  await h.service.start(host, { call, file: "deck-1" });
  await h.service.narrate(host, { call, action: "lecture", resumeAfterQuestions: true });
  await new Promise(resolve => setImmediate(resolve));
  const seed = await h.service.view(host, { call, file: "deck-1", initial: true,
    operation: { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: "s1" } },
  });
  assert.equal(seed.view.operations["slide.operation.presentation.go-to-slide"]?.params.slideId, "s1");
  const resume = h.service.port.afterQuestion?.("ws-1", call, "del-1");
  assert.ok(resume);
  const operation = { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: "s1" } };
  await h.service.view(host, { call, file: "deck-1", operation });
  resume();
  const shared = h.service.port.get("ws-1", call);
  assert.equal(shared?.narration?.lecture, undefined);
  assert.deepEqual(shared?.view?.operations, { [operation.id]: operation });
});

test("stopping before synthesis produces audio is a clean interruption", { timeout: 3000 }, async () => {
  const h = harness(undefined, async (_text, signal) => {
    await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
    throw new Error("Synthesis cancelled");
  });
  const call = "call-1";
  const host = h.ctx("ada");
  await h.service.start(host, { call, file: "deck-1" });
  const response = h.service.narrate(host, { call });
  await new Promise(resolve => setImmediate(resolve));
  await h.service.narrate(host, { call, action: "stop" });
  assert.equal((await response).interrupted, "stopped");
});

test("pause cuts live lecture speech and stop discards the checkpoint", { timeout: 3000 }, async () => {
  const signals: AbortSignal[] = [];
  const h = harness(undefined, async (_text, signal) => {
    signals.push(signal!);
    await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
    return { utterance: "cancelled" };
  });
  const call = "call-1";
  const host = h.ctx("ada");
  await h.service.start(host, { call, file: "deck-1" });
  await h.service.narrate(host, { call, action: "lecture" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await h.service.narrate(host, { call, action: "pause" })).narration.lecture, "paused");
  assert.ok(signals[0].aborted);
  await h.service.narrate(host, { call, action: "resume" });
  await new Promise(resolve => setImmediate(resolve));
  await h.service.narrate(host, { call, action: "stop" });
  assert.ok(signals[1].aborted);
  await assert.rejects(h.service.narrate(host, { call, action: "resume" }), /No paused lecture/);
});

test("presenter starts, broadcasts whitelisted operations, enforces single presenter, and supports host takeover", async () => {
  const h = harness();
  const started = await h.service.start(h.ctx("bob"), { call: "call-1", file: "deck-1" });
  assert.equal(started.presentation.file.id, "deck-1");
  assert.equal(started.presentation.presenter.participant, "p-bob");
  assert.deepEqual(h.ensured, ["deck-1"]);

  // Single presenter: another non-host or host without takeover is refused.
  await assert.rejects(() => h.service.start(h.ctx("ada"), { call: "call-1", file: "sheet-1" }), /already presenting/);
  // Non-presenter cannot send view operations.
  await assert.rejects(
    () => h.service.view(h.ctx("ada"), { call: "call-1", file: "deck-1", operation: { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: "s2" } } }),
    /Only the current presenter/,
  );
  // Mutations and unlisted operations are refused.
  await assert.rejects(
    () => h.service.view(h.ctx("bob"), { call: "call-1", file: "deck-1", operation: { id: "slide.mutation.add-slide-page", params: { unitId: "deck-1" } } }),
    /not allowed/,
  );

  // Valid view operation is stored and published via collab.
  const view = await h.service.view(h.ctx("bob"), {
    call: "call-1",
    file: "deck-1",
    operation: { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: "s2" } },
    memberID: "m-bob",
  });
  assert.equal(view.view.revision, 1);
  assert.equal(h.publishedOps.length, 1);
  assert.equal(h.publishedOps[0].memberID, "m-bob");
  assert.equal(h.publishedOps[0].operation.id, "slide.operation.set-active-slide");

  // Late joiner reads latest state.
  const state = await h.service.get(h.ctx("gus"), { call: "call-1" });
  assert.equal(state.presentation?.view?.operations["slide.operation.set-active-slide"]?.params.subUnitId, "s2");
  assert.equal(state.throttleMs, 200);

  // Host takeover replaces Bob's presentation and evicts old temporary viewers.
  const tookOver = await h.service.start(h.ctx("ada"), { call: "call-1", file: "sheet-1", takeover: true });
  assert.equal(tookOver.presentation.presenter.participant, "p-ada");
  assert.equal(tookOver.presentation.file.id, "sheet-1");
  assert.equal(h.evicted.some((e) => e.unitID === "deck-1"), true);
});

test("temporary presentation view grant holds only while admitted and presentation runs, and evicts on stop or leave (AGH-131)", async () => {
  const h = harness();
  assert.equal(await h.service.port.mayViewPresented(h.ctx("gus"), "deck-1"), false);
  await h.service.start(h.ctx("ada"), { call: "call-1", file: "deck-1" });
  // Gus has no Drive access to deck-1, yet can view while admitted during presentation.
  assert.equal(await h.service.port.mayViewPresented(h.ctx("gus"), "deck-1"), true);
  // Gus cannot view an unpresented file.
  assert.equal(await h.service.port.mayViewPresented(h.ctx("gus"), "sheet-1"), false);

  // Gus leaves the call -> immediately loses access and gets evicted while presentation continues for others.
  h.participants.set("gus", { ...h.participants.get("gus")!, admission: "left" });
  h.fire("rtc.participant.left", { call: "call-1", participant: "p-gus", user: "gus" });
  assert.equal(await h.service.port.mayViewPresented(h.ctx("gus"), "deck-1"), false);
  assert.equal(h.evicted.some((e) => e.unitID === "deck-1" && e.userIDs?.includes("gus")), true);
  assert.equal(await h.service.port.mayViewPresented(h.ctx("bob"), "deck-1"), true);

  // Stopping presentation immediately revokes access and evicts viewers.
  await h.service.stop(h.ctx("ada"), { call: "call-1" });
  assert.equal(await h.service.port.mayViewPresented(h.ctx("bob"), "deck-1"), false);
  assert.equal(h.evicted.length >= 2, true);
});

test("hosting agent uses the same presentation capabilities and host can stop or take over (AGH-130, AGH-134)", async () => {
  const h = harness();
  const agentCtx = h.ctx("ada", { id: "agent-ada", name: "Mochi" });
  // Unmarked agent context and held agent are refused (AX1).
  await assert.rejects(() => h.service.start(h.ctx("ada", { id: "agent-ada", name: "Mochi" }, false), { call: "call-1", file: "deck-1" }), /appointed hosting agent/);
  h.setHeld(true);
  await assert.rejects(() => h.service.start(agentCtx, { call: "call-1", file: "deck-1" }), /held/);
  h.setHeld(false);

  const started = await h.service.start(agentCtx, { call: "call-1", file: "deck-1" });
  assert.equal(started.presentation.presenter.participant, "p-mochi");
  assert.equal(started.presentation.presenter.kind, "agent");

  await h.service.view(agentCtx, {
    call: "call-1",
    file: "deck-1",
    operation: { id: "slides-ui.operation.set-pointer", params: { unitId: "deck-1", subUnitId: "s1", pointer: { x: 100, y: 200 } } },
  });
  assert.equal(h.publishedOps.length, 1);

  // Host can stop the agent's presentation at any moment.
  const stopped = await h.service.stop(h.ctx("ada"), { call: "call-1" });
  assert.equal(stopped.stopped, true);
  assert.equal(h.service.port.get("ws-1", "call-1"), undefined);
});

test("rate limit blocks rapid view floods and host act guard checks audience readability", async () => {
  const h = harness();
  await h.service.start(h.ctx("ada"), { call: "call-1", file: "deck-1" });
  // Exhaust burst of 30 ops at identical timestamp.
  for (let i = 0; i < 30; i++) {
    await h.service.view(h.ctx("ada"), {
      call: "call-1",
      file: "deck-1",
      operation: { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: `s${i}` } },
    });
  }
  await assert.rejects(
    () => h.service.view(h.ctx("ada"), {
      call: "call-1",
      file: "deck-1",
      operation: { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: "s-over" } },
    }),
    /Too many presentation view updates/,
  );
  // After 100 ms, tokens refill and the next update succeeds.
  h.advance(100);
  const recovered = await h.service.view(h.ctx("ada"), {
    call: "call-1",
    file: "deck-1",
    operation: { id: "slide.operation.set-active-slide", params: { unitId: "deck-1", subUnitId: "s-ok" } },
  });
  assert.equal(recovered.view.operations["slide.operation.set-active-slide"].params.subUnitId, "s-ok");

  // Register host acts idempotently.
  const registered: HostAct[] = [];
  const hostActs: HostActs = { register: (a) => registered.push(a), of: () => registered, act: () => registered };
  h.service.registerHostActs(hostActs);
  h.service.registerHostActs(hostActs);
  assert.deepEqual(registered.map((a) => a.capability), ["meet.present.start", "meet.present.view", "meet.present.stop", "meet.present.narrate"]);
});

test("late-starting AGENT_DELEGATIONS binds lazily, ends agent presentation on delegation end, and unsubscribes on close (B2)", async () => {
  let delegationPort: { onEnd(fn: (d: { workspace: string; place: { type: string; id: string }; agent: { id: string } }) => void): () => void } | undefined;
  let onEndListener: ((d: { workspace: string; place: { type: string; id: string }; agent: { id: string } }) => void) | undefined;
  let unsubscribed = 0;
  const h = harness();
  // Create a second presentation service whose delegations port is undefined at construction time (simulating identity starting after meet).
  const calls = {
    async get() { return h.call; },
    async participant(c: ExecutionContext) { return h.participants.get(c.actor.agent?.id ?? c.actor.id); },
  } as unknown as Calls;
  const documents = {
    async find() { return { id: "deck-1", name: "Q3 Deck", kind: "slide" as const, parentId: null, createdAt: 1, modifiedAt: 1 }; },
  } as unknown as Documents;
  const service = createPresentationService({
    calls,
    documents: () => documents,
    delegations: () => delegationPort as never,
    agents: () => h.agents as never,
    inForce: h.inForce,
  });

  // Identity starts later and provides AGENT_DELEGATIONS.
  delegationPort = {
    onEnd(fn) {
      onEndListener = fn;
      return () => { unsubscribed++; onEndListener = undefined; };
    },
  };

  const agentCtx = h.ctx("ada", { id: "agent-ada", name: "Mochi" });
  await service.start(agentCtx, { call: "call-1", file: "deck-1" });
  assert.ok(onEndListener, "onEnd was bound lazily once AGENT_DELEGATIONS appeared");
  assert.ok(service.port.get("ws-1", "call-1"));

  // Ending the delegation stops the agent's active presentation.
  onEndListener!({ workspace: "ws-1", place: { type: "rtc.call", id: "call-1" }, agent: { id: "agent-ada" } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.port.get("ws-1", "call-1"), undefined);

  // Calling close() cleans up the delegation subscription.
  service.close();
  assert.equal(unsubscribed, 1);
});

test("narrate concurrency and caller abort: superseding draft never clobbers replacement state, aborted signal skips say, and unasked agent passes AX2 sources (B3, B4)", async () => {
  const h = harness();
  const sayCalls: Array<Record<string, unknown>> = [];
  let releaseDraft1: ((value: string | undefined) => void) | undefined;
  let releaseSay2: (() => void) | undefined;
  let draftCount = 0;

  const collab: PresentationCollab = {
    async ensureUnit() { return { revision: 1 }; },
    async publishOperation() {},
    async evictUnauthorized() {},
    async readPages(_caller, fileId) {
      return {
        fileId,
        name: "Q3 Deck",
        kind: "slide",
        pages: [
          { id: "s1", number: 1, title: "Slide 1", text: "Body 1" },
          { id: "s2", number: 2, title: "Slide 2", text: "Body 2", notes: "Speaker notes for slide 2." },
        ],
      };
    },
  };

  const models = { async available() { return { state: "ready" as const }; } };
  const audiences = {
    async of() { return { revision: "rev-1", people: ["ada", "bob"] }; },
    async readable(_audience: unknown, resources: ReadonlyArray<unknown>) {
      return resources.map((resource) => ({ resource, readable: true }));
    },
  };
  const callAnswers = {
    async answer() { return { status: "unknown" as const, answer: "", citations: [], checked: [] }; },
    async draftNarration(_req: unknown, signal?: AbortSignal) {
      draftCount++;
      if (draftCount === 1) {
        // Resolve only after caller triggers `releaseDraft1` (simulating a slow LLM draft superseded by slide 2).
        return await new Promise<string | undefined>((resolve) => {
          releaseDraft1 = resolve;
        });
      }
      // Second draft waits until caller aborts its signal.
      return await new Promise<string | undefined>((resolve) => {
        signal?.addEventListener("abort", () => resolve("late aborted draft"), { once: true });
      });
    },
  };
  const capabilities = {
    async execute(id: string, input: Record<string, unknown>) {
      if (id === "meet.agent.say") {
        sayCalls.push(input);
        if (input.text === "Speaker notes for slide 2.") {
          await new Promise<void>((resolve) => { releaseSay2 = resolve; });
        }
        return { utterance: `utt-${sayCalls.length}`, playedMs: 250 };
      }
      throw new Error(`unexpected capability: ${id}`);
    },
  };

  const service = createPresentationService({
    calls: {
      async get() { return h.call; },
      async participant(c: ExecutionContext) { return h.participants.get(c.actor.agent?.id ?? c.actor.id); },
    } as unknown as Calls,
    documents: () => ({
      async find() { return { id: "deck-1", name: "Q3 Deck", kind: "slide" as const, parentId: null, createdAt: 1, modifiedAt: 1 }; },
    }) as unknown as Documents,
    collab: () => collab,
    agents: () => ({ ...h.agents, speakingAvailable: async () => ({ state: "ready" as const }) }) as never,
    models: () => models as never,
    audiences: () => audiences as never,
    callAnswers: () => callAnswers as never,
    capabilities: () => capabilities as never,
    inForce: h.inForce,
  });

  // Agent starts presenting unasked (`hostAuthorized === false`).
  const agentCtx = h.ctx("ada", { id: "agent-ada", name: "Mochi" });
  await service.start(agentCtx, { call: "call-1", file: "deck-1" });

  // (B4a) Start slide 1 narration (enters pending draftNarration), then immediately supersede with slide 2 narration.
  const firstRun = service.narrate(agentCtx, { call: "call-1", pageNumber: 1 });
  while (!releaseDraft1) await new Promise((r) => setTimeout(r, 5));

  const secondRun = service.narrate(agentCtx, { call: "call-1", pageNumber: 2 });
  while (!releaseSay2) await new Promise((r) => setTimeout(r, 5));

  // While slide 2 is actively speaking, slide 1's cancelled draft resolves -> MUST NOT clobber slide 2's active: true state!
  releaseDraft1("Stale slide 1 draft");
  const firstRes = await firstRun;
  assert.equal(firstRes.narration.active, false);
  const liveDuringSlide2 = service.port.get("ws-1", "call-1");
  assert.equal(liveDuringSlide2?.narration?.active, true, "cancelled draft must not clobber superseding active narration");
  assert.equal(liveDuringSlide2?.narration?.pageNumber, 2);

  // Release slide 2 and verify ONLY slide 2 called meet.agent.say, AND (B3) passed `sources` for AX2 re-check!
  releaseSay2();
  const secondRes = await secondRun;
  assert.equal(secondRes.narration.ended, "completed");
  assert.equal(sayCalls.length, 1, "superseded draft never called meet.agent.say");
  assert.deepEqual(sayCalls[0].sources, [{ workspace: "ws-1", type: "drive.file", id: "deck-1" }], "unasked agent narration passes file in sources for AX2 pre-TTS & in-stream re-check");

  // (B4b) Aborting caller signal during draftNarration yields cleanly without calling meet.agent.say.
  const callerAbort = new AbortController();
  const abortedRun = service.narrate(agentCtx, { call: "call-1", pageNumber: 1 }, callerAbort.signal);
  await new Promise((r) => setTimeout(r, 10));
  callerAbort.abort("caller-cancelled");
  const abortedRes = await abortedRun;
  assert.equal(abortedRes.narration.active, false);
  assert.equal(abortedRes.interrupted, "stopped");
  assert.equal(sayCalls.length, 1, "caller-aborted draft never called meet.agent.say");
  assert.equal(service.port.get("ws-1", "call-1")?.narration?.active, false);
});

test("MP1 (AGH-136, AGH-137): effectiveRights reflects own Drive capabilities, temporary viewer, presenter viewOnly, org view_only, and activeMeetingTitle", async () => {
  const h = harness();
  let orgPolicy: "own" | "view_only" = "own";
  const capsByUser: Record<string, {
    canRead: boolean; canEdit: boolean; canComment: boolean; canManageAccess: boolean;
    canCopy: boolean; canPrint: boolean; canDownload: boolean; canReadHistory: boolean;
  } | undefined> = {
    ada: { canRead: true, canEdit: true, canComment: true, canManageAccess: true, canCopy: true, canPrint: true, canDownload: true, canReadHistory: true },
    bob: { canRead: true, canEdit: true, canComment: true, canManageAccess: false, canCopy: true, canPrint: false, canDownload: true, canReadHistory: true },
    gus: undefined,
  };
  const docs = {
    async find(caller: { user: string }, id: string) {
      if (id !== "deck-1") return undefined;
      return capsByUser[caller.user]?.canRead ? { id: "deck-1", name: "Q3 Deck", kind: "slide", parentId: null, createdAt: 1, modifiedAt: 1 } : undefined;
    },
    async capabilities(caller: { user: string }, id: string) {
      if (id !== "deck-1") return undefined;
      const c = capsByUser[caller.user];
      if (!c) return undefined;
      return {
        ...c, canCreateChild: c.canEdit, canMove: c.canManageAccess, canTrash: c.canManageAccess, canDelete: c.canManageAccess,
        canSeeAccess: true, canShare: c.canEdit, canDuplicate: c.canDownload, canExport: c.canDownload,
      };
    },
  } as unknown as Documents;

  const calls = {
    async get(c: ExecutionContext, id: string) { return id === "call-1" && h.participants.has(c.actor.id) ? h.call : undefined; },
    async participant(c: ExecutionContext, id: string) { return id === "call-1" ? h.participants.get(c.actor.id) : undefined; },
    async participants(_ws: string, id: string) { return id === "call-1" ? [...h.participants.values()] : []; },
  } as unknown as Calls;

  const service = createPresentationService({
    calls,
    documents: () => docs,
    followerRights: async () => orgPolicy,
    callTitle: async () => "Q3 Planning Sync",
  });

  // Before starting: get returns followerRightsPolicy without effectiveRights.
  const before = await service.get(h.ctx("bob"), { call: "call-1" });
  assert.equal(before.followerRightsPolicy, "own");
  assert.equal(before.effectiveRights, undefined);
  assert.equal(await service.port.activeMeetingTitle?.("ws-1", "bob", "deck-1"), undefined);

  // Ada starts normally -> Bob gets own editor rights, Gus gets temporary viewer rights.
  await service.start(h.ctx("ada"), { call: "call-1", file: "deck-1" });
  const bobOwn = await service.get(h.ctx("bob"), { call: "call-1" });
  assert.deepEqual(bobOwn.effectiveRights, {
    access: "own", role: "editor", canEdit: true, canComment: true,
    canCopy: true, canPrint: false, canDownload: true, canViewHistory: true,
  });
  const gusTemp = await service.get(h.ctx("gus"), { call: "call-1" });
  assert.deepEqual(gusTemp.effectiveRights, {
    access: "temporary", role: "viewer", canEdit: false, canComment: false,
    canCopy: false, canPrint: false, canDownload: false, canViewHistory: false,
    viewOnlyReason: "temporary",
  });
  assert.equal(await service.port.activeMeetingTitle?.("ws-1", "bob", "deck-1"), "Q3 Planning Sync");
  assert.equal(await service.port.activeMeetingTitle?.("ws-1", "outsider", "deck-1"), undefined);

  // Presenter restarts with viewOnly: true -> Bob is forced view-only with reason "presenter", while preserving own copy/download/history.
  const startedRo = await service.start(h.ctx("ada"), { call: "call-1", file: "deck-1", viewOnly: true });
  assert.equal(startedRo.presentation.viewOnly, true);
  const bobPresenterRo = await service.get(h.ctx("bob"), { call: "call-1" });
  assert.equal(bobPresenterRo.effectiveRights?.access, "own");
  assert.equal(bobPresenterRo.effectiveRights?.canEdit, false);
  assert.equal(bobPresenterRo.effectiveRights?.canComment, false);
  assert.equal(bobPresenterRo.effectiveRights?.canCopy, true);
  assert.equal(bobPresenterRo.effectiveRights?.viewOnlyReason, "presenter");
  // Presenter keeps their own rights.
  const adaSelf = await service.get(h.ctx("ada"), { call: "call-1" });
  assert.equal(adaSelf.effectiveRights?.canEdit, true);
  assert.equal(adaSelf.effectiveRights?.viewOnlyReason, undefined);

  // Organization sets view_only -> viewOnlyReason becomes "organization" and followerRightsPolicy is "view_only".
  orgPolicy = "view_only";
  const bobOrgRo = await service.get(h.ctx("bob"), { call: "call-1" });
  assert.equal(bobOrgRo.followerRightsPolicy, "view_only");
  assert.equal(bobOrgRo.effectiveRights?.viewOnlyReason, "organization");
  assert.equal(bobOrgRo.effectiveRights?.canEdit, false);
  assert.equal(bobOrgRo.effectiveRights?.canComment, false);
});

test("an admitted viewer on a peer reads the current slide without creating a stale file grant", async t => {
  const network = createBusNetwork(), origin = harness(network.connect()), peer = harness(network.connect());
  t.after(() => { origin.service.close(); peer.service.close(); });
  const deck = { call: "call-1", file: "deck-1" };
  const read = () => peer.service.get(peer.ctx("gus"), { call: deck.call });
  await origin.service.start(origin.ctx("bob"), deck);
  const id = "slide.operation.set-active-slide";
  for (const subUnitId of ["s1", "s2"]) {
    await origin.service.view(origin.ctx("bob"), { ...deck, operation: { id, params: { unitId: deck.file, subUnitId } } });
    const replies = await Promise.all([read(), read()]);
    for (const reply of replies) assert.equal(reply.presentation?.view?.operations[id].params.subUnitId, subUnitId);
    assert.equal(peer.service.port.get("ws-1", deck.call), undefined);
    assert.equal(await peer.service.port.mayViewPresented(peer.ctx("gus"), deck.file), false);
  }
  network.stop();
  assert.equal((await read()).presentation, undefined);
  network.start();
  const guest = peer.participants.get("gus")!;
  peer.participants.set("gus", { ...guest, admission: "left" });
  assert.equal((await read()).presentation, undefined);
  peer.participants.set("gus", guest);
  await origin.service.stop(origin.ctx("bob"), { call: deck.call });
  assert.equal((await read()).presentation, undefined);
});
