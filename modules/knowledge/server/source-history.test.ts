import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { createBitemporalKnowledge } from "./bitemporal.ts";
import type { KnowledgeRepository, StoredBitemporalFact } from "./repository.ts";
import { passageSources } from "./sources.ts";

test("source history accepts only module writes and is readable only by key under current access", async () => {
  const context: ExecutionContext = {
    workspace: "acme", actor: { id: "ada", name: "Ada", kind: "person" }, role: "member",
    scopes: ["read", "write"], channel: "http", requestId: "event",
  };
  const { types, port } = passageSources();
  let readable = true;
  port.register("calendar.event", {
    module: "calendar", events: [], async affected() { return []; }, async existing() { return { resources: [] }; },
    async read() { return undefined; },
    async readableRevisions(_reader, refs) { return refs.map(() => readable ? "2" : undefined); },
  });
  const rows: StoredBitemporalFact[] = [];
  const store: Partial<KnowledgeRepository> = {
    async listFacts(_workspace, filter) { return rows.filter(item => !filter?.activeOnly || item.supersededAt === null); },
    async insertFact(fact) { rows.push(fact); },
    async supersedeFacts(_workspace, ids, at) { for (const item of rows) if (ids.includes(item.id)) item.supersededAt = at; },
    async bitemporalAtomically(work) { return work(store as KnowledgeRepository); },
    async updateFactConflict() {},
    async findOpenConflict() { return undefined; },
  };
  let now = 1;
  const service = createBitemporalKnowledge({
    store: store as KnowledgeRepository, sources: types, now: () => now,
    off: async () => ({ has: () => false }) as unknown as ReadonlySet<string>,
    events: createEvents({ outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }) }),
  });
  const source = { workspace: "acme", type: "calendar.event", id: "renewal" };
  const factKey = "source-history:calendar.event:renewal";
  const input = { source, sourceModule: "calendar", factKey, subject: { type: "Event", resource: source }, predicate: "schedule", value: "1" };
  await assert.rejects(service.recordFact(input, context), error => isWorkspaceError(error) && error.code === "forbidden");
  await service.recordFact(input, context, { fromModule: true });
  now = 10;
  await service.recordFact({ ...input, value: "2" }, context, { fromModule: true });
  await assert.rejects(service.recordFact(input, context, { fromModule: true }), error => isWorkspaceError(error) && error.code === "conflict");
  assert.deepEqual((await service.listFacts({ factKey }, context)).facts, []);
  const history = await service.factHistory({ factKey }, context);
  assert.deepEqual(history.versions.map(v => [v.recordedAt, v.supersededAt]), [[1, 10], [10, null]]);
  readable = false;
  assert.deepEqual((await service.factHistory({ factKey }, context)).versions, []);
});
