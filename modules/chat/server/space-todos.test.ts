import assert from "node:assert/strict";
import { test } from "node:test";
import { CONVERSATION, MESSAGE } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { spaceTodoListId } from "@open-workspace/core/space-todos";
import { createTimeService } from "@open-workspace/intl/time";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { SpaceTodoItem, SpaceTodos } from "@open-workspace/server-core/space-todos";
import { memoryChat } from "./memory.ts";
import type { StoredConversation, StoredSpaceAgent } from "./repository.ts";
import { spaceTodosService } from "./space-todos.ts";

function fixture(options: {
  openItems?: SpaceTodoItem[];
  readable?: (ids: string[]) => boolean[];
  postImpl?: (input: Record<string, unknown>, check?: () => Promise<void>) => Promise<{ id: string }>;
  onComplete?: (todoId: string, context: ExecutionContext) => void;
}) {
  const repository = memoryChat();
  const workspace = "default";
  const conversation = "space-1";
  const nowMs = Date.parse("2026-12-07T09:00:00Z");
  const space: StoredConversation = {
    workspace, id: conversation, kind: "space", name: "Sales", allowsGuests: false, discoverable: false,
    settings: { membersMayAdd: true, everyone: "members" }, createdBy: "ada", createdAt: 1, changedAt: 1,
    lastPosition: 10, lastActivityAt: 10, version: 1,
  };
  const agentRecord = {
    workspace, conversation, delegation: "del-1",
    agent: { kind: "personal" as const, id: "agent-ada", name: "Mochi", person: "ada" },
    mode: "managed" as const, duties: ["todos" as const], sources: [], appointedBy: "ada", appointedAt: 1, revision: 1, changedAt: 1,
  } satisfies StoredSpaceAgent;
  const items = new Map<string, SpaceTodoItem>((options.openItems ?? []).map((item) => [item.id, item]));
  const notifications: { recipients: string[]; key: string }[] = [];
  const posted: { id: string; text: string; thread?: string }[] = [];

  const setup = async () => {
    await repository.putConversation(space);
    for (const user of ["ada", "bob"]) {
      await repository.putMember({
        workspace, conversation, user, role: user === "ada" ? "manager" : "member", state: "active",
        firstPosition: 0, history: { mode: "all" }, addedAt: 1, notify: "default", muted: false, starred: false, changedAt: 1,
      });
    }
    await repository.putSpaceAgent(agentRecord);
  };

  const todosPort: SpaceTodos = {
    async ensureSpaceList() { return { id: spaceTodoListId(conversation), title: space.name }; },
    async propose() { throw new Error("unused"); },
    async listOpen() { return [...items.values()].filter((item) => item.state === "open"); },
    async getSystem(_ws, id) { return items.get(id); },
  };

  const audiences = {
    async of(place: { workspace: string; type: string; id: string }) {
      return {
        workspace: place.workspace,
        place,
        revision: "rev-1",
        principals: [{ id: "ada", role: "member" }, { id: "bob", role: "member" }],
      };
    },
    async readable(_audience: unknown, resources: readonly { type: string; id: string }[]) {
      const ids = resources.map((resource) => resource.id);
      const verdicts = options.readable ? options.readable(ids) : ids.map(() => true);
      return resources.map((resource, index) => ({ resource, readable: Boolean(verdicts[index]) }));
    },
  } as unknown as Audiences;

  const registry = {
    async execute(capability: string, input: Record<string, unknown>, context: ExecutionContext) {
      if (capability === "todos.item.complete") {
        const id = String(input.item);
        const item = items.get(id);
        if (item) items.set(id, { ...item, state: "done" });
        options.onComplete?.(id, context);
        return { item: items.get(id) };
      }
      throw new Error(`unexpected capability: ${capability}`);
    },
  } as unknown as CapabilityRegistry;

  const messagesById = new Map<string, { id: string; text: string; thread?: string; sender: { kind: "person"; id: string; name: string }; removed?: undefined }>();

  const service = spaceTodosService({
    chat: {
      within: async (_ctx, id) => ({
        conversation: (await repository.conversation(workspace, id))!,
        member: (await repository.member(workspace, id, "bob"))!,
        role: "member",
      }),
      message: async (_ctx, { message }) => {
        const found = messagesById.get(message);
        if (!found) throw new WorkspaceError("not_found", "missing");
        return found as never;
      },
      rolesOf: async (_ws, ids) => new Map(ids.map((id) => [id, "member" as const])),
    },
    repository,
    settings: {
      agents: async () => ({
        todoDueDayTime: "09:00", todoWeeklyTime: "09:00", todoWeeklyWeekday: 1,
        unpromptedPerHour: 10, unpromptedPerDay: 50, digestWeekday: 1,
      }) as never,
    },
    agents: {
      posting: async () => ({ record: agentRecord, delegation: { id: "del-1" } as never, ruling: "free" }),
      post: async (_ctx, input, _under, check) => {
        if (options.postImpl) return (await options.postImpl(input, check)) as never;
        await check?.();
        const id = String(input.id ?? "posted-1");
        posted.push({ id, text: String(input.text ?? ""), ...(input.thread ? { thread: String(input.thread) } : {}) });
        return { id } as never;
      },
      underAppointment: async () => undefined,
    },
    todos: () => todosPort,
    models: () => undefined,
    audiences: () => audiences,
    registry: () => registry,
    time: createTimeService(),
    schedule: async () => {},
    notifications: {
      notify: async (_ctx, input) => {
        notifications.push({ recipients: [...input.recipients], key: input.key });
        return { told: [...input.recipients] };
      },
    },
    now: () => nowMs,
  });

  const caps = new Map(service.capabilities(async () => ({ state: "ready" })).map((cap) => [cap.definition.id, cap]));
  const agentContext: ExecutionContext = {
    workspace, role: "member",
    actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi" } },
    scopes: ["read", "write"], channel: "automation", requestId: "req-agent",
  };
  const memberContext = (id: string): ExecutionContext => ({
    workspace, role: "member", actor: { id, name: id, kind: "person" },
    scopes: ["read", "write"], channel: "http", requestId: `req-${id}`,
  });

  return { repository, service, caps, agentContext, memberContext, notifications, posted, messagesById, items, setup, workspace, conversation };
}

test("remind() does not permanently drop a reminder after a transient post() failure", async () => {
  const todo: SpaceTodoItem = {
    id: "todo-1", list: spaceTodoListId("space-1"), owner: { id: "bob", name: "Bob" },
    title: "Send quote", state: "open", due: { date: "2026-12-07" as never }, overdue: false,
    source: { type: CONVERSATION, id: "space-1", anchor: { kind: "message", id: "root-1" }, available: true },
    createdBy: { kind: "person", id: "bob" }, version: 1, access: "manage",
  };
  let attempts = 0;
  const world = fixture({
    openItems: [todo],
    postImpl: async (input, check) => {
      await check?.();
      attempts++;
      if (attempts === 1) throw new WorkspaceError("unavailable", "Homeserver timeout");
      const id = String(input.id);
      return { id };
    },
  });
  await world.setup();

  const remind = world.caps.get("chat.agent.todos.remind")!;
  await assert.rejects(
    async () => remind.run({ conversation: "space-1", todo: "todo-1", kind: "before_due", dueKey: "2026-12-07" }, world.agentContext),
    (error: WorkspaceError) => error.code === "unavailable",
  );
  // No dedup row was claimed when post() failed, so retry posts cleanly.
  assert.equal(await world.repository.todoReminder("default", "todo-1", "before_due", "2026-12-07"), undefined);

  const retried = await remind.run({ conversation: "space-1", todo: "todo-1", kind: "before_due", dueKey: "2026-12-07" }, world.agentContext) as {
    reminded: boolean; private: boolean; message?: string;
  };
  assert.equal(retried.reminded, true);
  assert.equal(retried.private, false);
  assert.ok(retried.message);
  assert.equal(attempts, 2);

  // Subsequent duplicate call is deduplicated without calling post() again.
  const duplicate = await remind.run({ conversation: "space-1", todo: "todo-1", kind: "before_due", dueKey: "2026-12-07" }, world.agentContext) as {
    reminded: boolean; reason?: string;
  };
  assert.equal(duplicate.reminded, false);
  assert.equal(duplicate.reason, "already");
  assert.equal(attempts, 2);
});

test("remind() falls back cleanly to a private reminder when thread audience changes right before posting", async () => {
  const todo: SpaceTodoItem = {
    id: "todo-ax2", list: spaceTodoListId("space-1"), owner: { id: "bob", name: "Bob" },
    title: "Share notes", state: "open", due: { date: "2026-12-07" as never }, overdue: false,
    source: { type: CONVERSATION, id: "space-1", anchor: { kind: "message", id: "root-ax2" }, available: true },
    createdBy: { kind: "person", id: "bob" }, version: 1, access: "manage",
  };
  let readCheck = 0;
  const world = fixture({
    openItems: [todo],
    // First check passes; second check inside post()'s AX2 callback sees the thread is no longer readable by everyone.
    readable: () => {
      readCheck++;
      return [readCheck === 1];
    },
  });
  await world.setup();

  const remind = world.caps.get("chat.agent.todos.remind")!;
  const result = await remind.run({ conversation: "space-1", todo: "todo-ax2", kind: "before_due", dueKey: "2026-12-07" }, world.agentContext) as {
    reminded: boolean; private: boolean;
  };
  assert.equal(result.reminded, true);
  assert.equal(result.private, true);
  assert.equal(world.posted.length, 0);
  assert.equal(world.notifications.length, 1);
  assert.deepEqual(world.notifications[0].recipients, ["bob"]);
});

test("weekly() does not permanently drop the weekly list after a transient post() failure", async () => {
  const todo: SpaceTodoItem = {
    id: "todo-w1", list: spaceTodoListId("space-1"), owner: { id: "bob", name: "Bob" },
    title: "Publish changelog", state: "open", due: { date: "2026-12-08" as never }, overdue: false,
    createdBy: { kind: "person", id: "bob" }, version: 1, access: "manage",
  };
  let attempts = 0;
  const world = fixture({
    openItems: [todo],
    postImpl: async (input, check) => {
      await check?.();
      attempts++;
      if (attempts === 1) throw new WorkspaceError("unavailable", "Transient Matrix error");
      return { id: String(input.id) };
    },
  });
  await world.setup();

  const weekly = world.caps.get("chat.agent.todos.weekly")!;
  await assert.rejects(
    async () => weekly.run({ conversation: "space-1", period: "2026-12-07" }, world.agentContext),
    (error: WorkspaceError) => error.code === "unavailable",
  );
  assert.deepEqual(await world.repository.todoWeeklies("default", "space-1", 5), []);

  const retried = await weekly.run({ conversation: "space-1", period: "2026-12-07" }, world.agentContext) as {
    posted: boolean; count: number; message?: string;
  };
  assert.equal(retried.posted, true);
  assert.equal(retried.count, 1);
  assert.ok(retried.message);
  assert.equal(attempts, 2);

  // Calling again for the same period is deduplicated without calling post() again.
  const duplicate = await weekly.run({ conversation: "space-1", period: "2026-12-07" }, world.agentContext) as {
    posted: boolean; count: number;
  };
  assert.equal(duplicate.posted, false);
  assert.equal(attempts, 2);
});

test("weekly() refuses to post when audience changes right before posting (AGH-011)", async () => {
  const todo: SpaceTodoItem = {
    id: "todo-w2", list: spaceTodoListId("space-1"), owner: { id: "bob", name: "Bob" },
    title: "Review contract", state: "open", due: { date: "2026-12-08" as never }, overdue: false,
    source: { type: CONVERSATION, id: "space-1", anchor: { kind: "message", id: "root-secret" }, available: true },
    createdBy: { kind: "person", id: "bob" }, version: 1, access: "manage",
  };
  let checkCount = 0;
  const world = fixture({
    openItems: [todo],
    // First check says root-secret is readable by everyone; right before posting (second check) a new member cannot read it.
    readable: () => {
      checkCount++;
      return [checkCount === 1];
    },
  });
  await world.setup();

  const weekly = world.caps.get("chat.agent.todos.weekly")!;
  await assert.rejects(
    async () => weekly.run({ conversation: "space-1", period: "2026-12-07" }, world.agentContext),
    (error: WorkspaceError) => error.code === "forbidden",
  );
  assert.equal(world.posted.length, 0);
  assert.deepEqual(await world.repository.todoWeeklies("default", "space-1", 5), []);

  // On retry, root-secret is omitted from the message text because it is not readable by everyone, so posting succeeds cleanly.
  const retried = await weekly.run({ conversation: "space-1", period: "2026-12-07" }, world.agentContext) as {
    posted: boolean; count: number;
  };
  assert.equal(retried.posted, true);
  assert.equal(world.posted.length, 1);
  assert.ok(!world.posted[0].text.includes("root-secret"));
});

test("replying done directly to a main-timeline reminder completes the to-do as its owner, and agents cannot set reminder preferences", async () => {
  const todo: SpaceTodoItem = {
    id: "todo-main", list: spaceTodoListId("space-1"), owner: { id: "bob", name: "Bob" },
    title: "File expense report", state: "open", due: { date: "2026-12-07" as never }, overdue: false,
    createdBy: { kind: "person", id: "bob" }, version: 1, access: "manage",
  };
  const completed: { id: string; actor: string }[] = [];
  const world = fixture({
    openItems: [todo],
    onComplete: (id, ctx) => completed.push({ id, actor: ctx.actor.id }),
  });
  await world.setup();

  // Preferences reject agent callers (must be changed in person).
  const setPrefs = world.caps.get("chat.todos.preferences.set")!;
  await assert.rejects(
    async () => setPrefs.run({ conversation: "space-1", remindInPrivate: true }, world.agentContext),
    (error: WorkspaceError) => error.code === "forbidden",
  );

  // Main-timeline reminder (no source thread) stores thread = posted.id.
  const remind = world.caps.get("chat.agent.todos.remind")!;
  const sent = await remind.run({ conversation: "space-1", todo: "todo-main", kind: "before_due", dueKey: "2026-12-07" }, world.agentContext) as {
    reminded: boolean; message: string;
  };
  assert.equal(sent.reminded, true);
  assert.ok(sent.message);

  // Bob replies "done" directly to the main-timeline reminder message (so reply.thread === sent.message).
  await world.repository.putMessage({
    workspace: "default", conversation: "space-1", id: "reply-done", eventId: "ev-reply-done", position: 11,
    thread: sent.message, sender: "bob", sentAt: 100, mentions: [], everyone: false, files: [],
  });
  world.messagesById.set("reply-done", {
    id: "reply-done", text: "done", thread: sent.message, sender: { kind: "person", id: "bob", name: "Bob" },
  });

  await world.service.messageCreated({
    specversion: "1.0", id: "evt-1", source: "/workspaces/default/modules/chat", type: "chat.message.created",
    subject: "space-1", time: new Date().toISOString(), datacontenttype: "application/json", typeversion: 1,
    workspace: "default", module: "chat", resourcetype: MESSAGE, actorid: "bob", actorkind: "person",
    requestid: "req-1", correlationid: "corr-1", data: { conversation: "space-1", message: "reply-done" },
  });

  assert.deepEqual(completed, [{ id: "todo-main", actor: "bob" }]);
  assert.equal(world.items.get("todo-main")?.state, "done");
});
