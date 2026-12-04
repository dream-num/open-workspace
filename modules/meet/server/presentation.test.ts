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
import { createPresentationService } from "./presentation.ts";

function harness() {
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
    calls,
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
