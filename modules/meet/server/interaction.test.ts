import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallView, ParticipantView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Calls } from "@open-workspace/server-core/calls";
import { createInteractionService } from "./interaction.ts";
import { memoryMeet } from "./memory.ts";

test("breakoutOpen rolls back state and closes already-started RTC calls on partial failure (B2b)", async (t) => {
  const repository = memoryMeet();
  const startedCalls: string[] = [];
  const closedCalls: { workspace: string; call: string; reason?: string }[] = [];

  const mainCall = {
    id: "main-call",
    origin: { type: "meet.meeting", id: "m1" },
    mode: "meeting",
    title: "Main",
    state: "active",
    mediaEpoch: 1,
    revision: 1,
    policyRevision: 1,
  } as unknown as CallView;
  const hostParticipant = {
    user: { id: "ada", name: "Ada" },
    role: "host",
    kind: "person",
    admission: "admitted",
  } as unknown as ParticipantView;

  let startCount = 0;
  const calls = {
    async get() { return mainCall; },
    async participant() { return hostParticipant; },
    async participants() { return [hostParticipant]; },
    async start(_ctx: ExecutionContext, input: { title?: string }) {
      startCount += 1;
      if (startCount === 2) throw new Error("Simulated RTC start failure on room 2");
      const id = `breakout-call-${startCount}`;
      startedCalls.push(id);
      return { ...mainCall, id, title: input.title ?? id };
    },
    async closeCall(workspace: string, call: string, reason?: string) {
      closedCalls.push({ workspace, call, reason });
    },
  } as unknown as Calls;

  const service = createInteractionService({ repository, calls });
  t.after(() => service.close());

  const hostCtx: ExecutionContext = {
    workspace: "default",
    actor: { id: "ada", name: "Ada", kind: "person" },
    role: "owner",
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
  };

  const createCap = service.capabilities.find((c) => c.definition.id === "meet.breakout.create")!;
  const openCap = service.capabilities.find((c) => c.definition.id === "meet.breakout.open")!;

  await createCap.run({ call: "main-call", count: 2 }, hostCtx);
  const before = await repository.breakout("default", "main-call");
  assert.equal(before?.state, "draft");

  await assert.rejects(
    async () => { await openCap.run({ call: "main-call", durationSeconds: 300 }, hostCtx); },
    /Simulated RTC start failure on room 2/,
  );

  // Room 1's started RTC call must be closed cleanly, and breakout state restored to draft!
  assert.deepEqual(startedCalls, ["breakout-call-1"]);
  assert.deepEqual(closedCalls, [{ workspace: "default", call: "breakout-call-1", reason: "ended" }]);
  const after = await repository.breakout("default", "main-call");
  assert.equal(after?.state, "draft");
  assert.equal(after?.endsAt, undefined);
  assert.ok(after?.rooms.every((r) => r.breakoutCallId === undefined));
});
