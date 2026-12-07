import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { spaceTodoListId } from "@open-workspace/core/space-todos";
import { createTimeService, fixedClock, instant } from "@open-workspace/intl/time";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { Events } from "@open-workspace/server-core/events";
import { memoryTodos } from "./memory.ts";
import { todoService } from "./service.ts";

const person = (id: string): ExecutionContext => ({
  workspace: "default",
  role: "member",
  actor: { id, name: id, kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: `req-${id}`,
});

test("ensureSpaceList recovers when a different member retries after a partial version-0 bootstrap", async () => {
  const repository = memoryTodos();
  const resolvers = new Map<string, { resolve(workspace: string, ids: string[], context: ExecutionContext): Promise<Map<string, Placement>> }>();
  const grants: { actor: string; resourceId: string; subject: { kind: string; id: string }; role: string }[] = [];
  let failNextGrant = true;

  const authorization = {
    register(entry: { type: string; resolve(workspace: string, ids: string[], context: ExecutionContext): Promise<Map<string, Placement>> }) {
      resolvers.set(entry.type, entry);
    },
    async grant(context: ExecutionContext, resource: { workspace: string; type: string; id: string }, subject: { kind: string; id: string }, role: string) {
      const resolver = resolvers.get(resource.type);
      const placed = resolver ? (await resolver.resolve(resource.workspace, [resource.id], context)).get(resource.id) : undefined;
      if (!placed || placed.boundary || placed.owner !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the unsealed list owner may grant access.");
      }
      if (failNextGrant) {
        failNextGrant = false;
        throw new WorkspaceError("unavailable", "Transient grant failure during bootstrap.");
      }
      grants.push({ actor: context.actor.id, resourceId: resource.id, subject, role });
    },
    async check() { return { role: "editor" as const }; },
    async sharedWith() { return []; },
    async access() { return { grants: [] }; },
    async revoke() {},
    async forget() {},
  } as unknown as Authorization;

  const events = { publish: async () => undefined } as unknown as Events;
  const service = todoService({ repository, events, time: createTimeService(), authorization });

  // First caller ("alice") persists version 0 with owner "alice", then grant fails transiently.
  await assert.rejects(
    service.spaceTodos.ensureSpaceList(person("alice"), "space-1", "Engineering"),
    (error: WorkspaceError) => error.code === "unavailable",
  );
  const partial = await repository.list("default", spaceTodoListId("space-1"));
  assert.equal(partial?.version, 0);
  assert.equal(partial?.owner, "alice");

  // A different member ("bob") retries: grant must run as persisted owner "alice" and finish bootstrap cleanly.
  const ensured = await service.spaceTodos.ensureSpaceList(person("bob"), "space-1", "Engineering");
  assert.equal(ensured.id, spaceTodoListId("space-1"));
  assert.equal(ensured.title, "Engineering");
  assert.equal(grants.length, 1);
  assert.equal(grants[0].actor, "alice");
  assert.deepEqual(grants[0].subject, { kind: "chat.conversation", id: "space-1" });
  const sealed = await repository.list("default", spaceTodoListId("space-1"));
  assert.equal(sealed?.version, 1);
});

test("ensureSpaceList succeeds when a concurrent caller finishes sealing version 1 mid-grant", async () => {
  const repository = memoryTodos();
  let raced = false;

  const authorization = {
    register() {},
    async grant(_context: ExecutionContext, resource: { workspace: string; type: string; id: string }) {
      if (!raced) {
        raced = true;
        // Simulate another concurrent caller sealing version 1 before this grant ran.
        const existing = await repository.list(resource.workspace, resource.id);
        if (existing) await repository.putList({ ...existing, version: 1, updatedAt: Date.now() });
        throw new WorkspaceError("forbidden", "Boundary already sealed.");
      }
    },
    async check() { return { role: "editor" as const }; },
    async sharedWith() { return []; },
    async access() { return { grants: [] }; },
    async revoke() {},
    async forget() {},
  } as unknown as Authorization;

  const events = { publish: async () => undefined } as unknown as Events;
  const service = todoService({ repository, events, time: createTimeService(), authorization });

  const ensured = await service.spaceTodos.ensureSpaceList(person("bob"), "space-race", "Launch");
  assert.equal(ensured.id, spaceTodoListId("space-race"));
  assert.equal(ensured.title, "Launch");
  assert.equal((await repository.list("default", spaceTodoListId("space-race")))?.version, 1);
});

test("Part T sweepDueAttention surfaces due-today & overdue tasks with idempotent keys and P0 for process deadlines", async () => {
  const repository = memoryTodos();
  const seenKeys = new Set<string>();
  const delivered: Array<{ key: string; level?: string; recipients: string[] }> = [];
  const notifications = {
    catalog() {},
    async notify(_ctx: ExecutionContext, req: { key: string; recipients: string[]; attention?: { level?: string } }) {
      if (seenKeys.has(req.key)) return { told: [] };
      seenKeys.add(req.key);
      delivered.push({ key: req.key, level: req.attention?.level, recipients: req.recipients });
      return { told: req.recipients };
    },
    async withdraw() {},
  };
  const clockMs = Date.UTC(2026, 10, 24, 10, 0, 0);
  const time = createTimeService({ clock: fixedClock(instant(clockMs)) });
  const events = { publish: async () => undefined } as unknown as Events;
  const service = todoService({ repository, events, time, notifications: notifications as unknown as import("@open-workspace/server-core/notifications").Notifications });

  await repository.putTodo({
    id: "t-due", workspace: "default", list: "primary:ada", owner: "ada", title: "Due today",
    state: "open", due: { date: "2026-11-24" }, busy: false, starred: false, position: 0,
    related: [], membersCanEdit: false, createdBy: { kind: "person", id: "ada" }, version: 1, createdAt: clockMs, updatedAt: clockMs,
  });
  await repository.putTodo({
    id: "t-approval", workspace: "default", list: "primary:ada", owner: "ada", title: "Approval SLA",
    state: "open", due: { date: "2026-11-23" }, busy: false, starred: false, position: 1,
    related: [], membersCanEdit: false, source: { type: "approvals.request", id: "apr-1" },
    createdBy: { kind: "app", id: "approvals" }, version: 1, createdAt: clockMs, updatedAt: clockMs,
  });
  await repository.putTodo({
    id: "t-future", workspace: "default", list: "primary:ada", owner: "ada", title: "Next week",
    state: "open", due: { date: "2026-12-01" }, busy: false, starred: false, position: 2,
    related: [], membersCanEdit: false, createdBy: { kind: "person", id: "ada" }, version: 1, createdAt: clockMs, updatedAt: clockMs,
  });

  const first = await service.sweepDueAttention("default");
  assert.equal(first.checked, 3);
  assert.equal(first.notified, 2);
  assert.deepEqual(
    delivered.map((d) => ({ key: d.key, level: d.level })),
    [
      { key: "todos:t-due:due:2026-11-24", level: "P1" },
      { key: "todos:t-approval:due:2026-11-24", level: "P0" },
    ],
  );
  // Repeating the sweep on the same day is strictly idempotent.
  const second = await service.sweepDueAttention("default");
  assert.equal(second.notified, 0);
});
