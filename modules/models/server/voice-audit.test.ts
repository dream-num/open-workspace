import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { VOICE_AUDIT, writeVoiceSessionAudit } from "./voice-audit.ts";

const context: ExecutionContext = {
  workspace: "work", actor: { id: "reader", name: "Reader", kind: "person" }, scopes: [], channel: "http",
  requestId: "r1", correlationId: "c1", delegation: { client: "native", name: "App", grant: "g1" },
};

test("the voice audit keeps identifiers, duration and ending and discards recognition content", async () => {
  const store = memoryAudit();
  const session = { id: "s1", use: "copilot.voice", engine: "server" as const, connection: "c", model: "m",
    ticket: "test-ticket", recording: new Uint8Array([41, 42]) };
  const end = { outcome: "failed" as const, seconds: 2.13, error: "private words recognized", text: "private transcript" };
  await writeVoiceSessionAudit(store, context, session, end, 100);
  const [entry] = await store.list({ workspace: "work", limit: 1 });
  assert.deepEqual(entry, {
    id: "s1", workspace: "work", at: 100, actor: context.actor, channel: "http", capability: VOICE_AUDIT,
    requestId: "r1", correlationId: "c1", delegation: context.delegation, outcome: "unavailable",
    operation: { resource: { workspace: "work", type: VOICE_AUDIT, id: "s1" }, use: "copilot.voice", engine: "server",
      connection: "c", model: "m", ending: "failed", seconds: 2.1 },
  });
  await writeVoiceSessionAudit(store, context, { id: "s2", use: "copilot.voice", engine: "device" }, { outcome: "failed", error: "forbidden", seconds: 0 }, 101);
  const [next] = await store.list({ workspace: "work", limit: 1 });
  assert.equal(next.outcome, "forbidden");
  assert.equal(next.operation?.connection, undefined);
});

test("terminal audit retries an uncertain commit under one ID and stops after three failed writes", async () => {
  const store = memoryAudit();
  const session = { id: "stable", use: "copilot.voice", engine: "server" as const };
  const ending = { outcome: "sent" as const, seconds: 1 };
  let attempts = 0;
  await writeVoiceSessionAudit({ ...store, async add(record, options) {
    attempts++;
    await store.add(record, options);
    if (attempts === 1) throw new Error("The commit acknowledgement was lost.");
  } }, context, session, ending);
  assert.equal(attempts, 2);
  assert.equal((await store.list({ workspace: "work", limit: 10 })).length, 1);
  attempts = 0;
  await assert.rejects(writeVoiceSessionAudit({ ...store, async add() { attempts++; throw new Error("offline"); } }, context,
    { ...session, id: "later" }, ending), /could not be recorded/);
  assert.equal(attempts, 3);
});
