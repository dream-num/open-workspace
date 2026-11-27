import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSpaceSettings } from "@open-workspace/chat-contracts";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { chatPosts } from "./app-posts.ts";
import { outsideAudience } from "@open-workspace/server-core/chat-posts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryChat } from "./memory.ts";
import { project } from "./projection.ts";
import type { ProviderEvent } from "./provider.ts";
import type { StoredConversation, StoredMessage } from "./repository.ts";

test("app state retries converge on one thread message and a different requester cannot update it", async () => {
  const repository = memoryChat();
  const audit = memoryAudit();
  const target = { workspace: "default", conversation: "planning", thread: "root", connector: "planner", requester: "ada", task: "plan" };
  const conversation: StoredConversation = {
    workspace: target.workspace, id: target.conversation, name: "Planning", room: "!room", kind: "space",
    allowsGuests: false, discoverable: false, settings: defaultSpaceSettings, createdBy: "ada", createdAt: 1, changedAt: 1,
    lastActivityAt: 1, lastPosition: 1, version: 1,
  };
  const root: StoredMessage = {
    workspace: target.workspace, conversation: conversation.id, id: target.thread, thread: "", eventId: "$root", position: 1,
    sender: "ada", sentAt: 1, mentions: [], everyone: false, files: [],
  };
  await repository.putConversation(conversation);
  await repository.putMessage(root);
  let at = 1;
  const now = () => ++at;
  const events = new Map<string, ProviderEvent>();
  let admitted = true;
  let outsider: "audience" | "files" | undefined;
  const posts = chatPosts({
    repository, audit, now,
    outside: async (_workspace, _conversation, reach) => outsider && (outsider === "audience" ? reach.audience !== undefined : Boolean(reach.files?.length))
      ? { kept: outsider, message: "Someone here may not read it." } : undefined,
    admit: async () => admitted ? { conversation, root, connector: { id: target.connector, name: "Planner", kind: "agent", description: "" } } : undefined,
    provider: {
      async send(_workspace, room, sender, message, eventId) {
        const existing = events.get(eventId);
        if (existing?.type === "message") return existing;
        const event = { type: "message" as const, room, sender, message, eventId, at: now() };
        events.set(eventId, event);
        return event;
      },
      async edit(_workspace, room, sender, target, message, eventId) {
        const event = events.get(eventId) ?? { type: "edit", room, sender, target, message, eventId, at: now() };
        events.set(eventId, event);
        return event;
      },
      read: async () => events,
      redact: async () => assert.fail("Identical retries must reuse their provider transaction"),
    },
    projectSent: (context, place, event) => repository.atomically(context.workspace, (store) =>
      project(store, { roles: async () => new Map(), now }, place, event, context)),
  });
  const queued = { ...target, state: "queued" as const, sequence: 0 };
  const ids = await Promise.all([posts.setState(queued), posts.setState(queued)]);
  assert.equal(ids[0], ids[1]);
  assert.equal(events.size, 1);
  for (const [i, state] of (["running", "waiting_for_input", "running", "completed", "completed"] as const).entries()) {
    assert.equal(await posts.setState({ ...target, state, sequence: i + 1 }), ids[0]);
    assert.equal((await repository.message(target.workspace, ids[0]))?.app?.state, state);
  }
  for (const sequence of [4, 5]) assert.equal(await posts.setState({ ...target, state: "failed", sequence }), ids[0]);
  assert.equal((await repository.message(target.workspace, ids[0]))?.app?.state, "completed");
  assert.equal(events.size, 6);
  assert.deepEqual(await repository.editState(target.workspace, ids[0]), { retaining: false, pending: [] });
  await assert.rejects(posts.setState({ ...queued, requester: "grace" }), { code: "conflict" });
  admitted = false;
  await assert.rejects(posts.setState(queued), { code: "forbidden" });
  const log = await audit.list({ workspace: target.workspace, limit: 20 });
  assert.deepEqual(log.slice(0, 2).map(({ outcome }) => outcome), ["forbidden", "conflict"]);
  assert.ok(log.every((entry) => entry.capability === "chat.app.setState" && entry.actor.kind === "service"
    && entry.actor.id === target.connector && entry.operation?.resource?.id === ids[0] && entry.taskId === target.task));
  assert.equal(log[0].operation?.onBehalfOf, "ada");
  assert.equal(log[1].operation?.onBehalfOf, "grace");

  // A caller-supplied post id cannot turn a regular app post into a task's state message, or the reverse.
  await assert.rejects(posts.setState({ ...queued, task: "other-task" }), { code: "forbidden" });
  const [refusal] = await audit.list({ workspace: target.workspace, limit: 1 });
  const id = refusal.operation!.resource!.id;
  admitted = true;
  const draft = { ...target, task: "other-task", id, text: "Ada's plan", state: "queued" as const };
  const [first, other] = await Promise.allSettled([posts.post(draft), posts.post({ ...draft, requester: "grace", text: "Grace's plan" })]);
  assert.deepEqual(first, { status: "fulfilled", value: id });
  assert.equal(other.status, "rejected");
  assert.equal(other.reason.code, "conflict");
  assert.equal(await posts.post(draft), id);
  await assert.rejects(posts.setState({ ...queued, task: draft.task }), { code: "conflict" });
  await assert.rejects(posts.post({ ...draft, id: ids[0], task: target.task }), { code: "conflict" });
  assert.equal((await repository.message(target.workspace, id))?.app?.state, undefined);
  const appLog = await audit.list({ workspace: target.workspace, capability: "chat.app.post", limit: 8 });
  assert.deepEqual(appLog.map(({ outcome }) => outcome).sort(), ["conflict", "conflict", "done", "done"]);

  // A post that names whom it may reach is refused, with the reason, where someone in the conversation is outside it (CHAT-103).
  for (const kept of ["audience", "files"] as const) {
    outsider = kept;
    const refused = await posts.post({ ...draft, id: "kept-" + kept, text: "Private", audience: "organization", files: ["sheet"] }).catch((error: unknown) => error);
    assert.ok(refused instanceof WorkspaceError);
    assert.deepEqual([refused.code, refused.toBody().detail], ["forbidden", { reason: outsideAudience, kept }]);
    assert.equal(await repository.message(target.workspace, "kept-" + kept), undefined);
  }
  outsider = undefined;
  assert.equal(await posts.post({ ...draft, id: "shared", text: "Shared", audience: "organization", files: ["sheet"] }), "shared");
  // A state message carries why the answer was kept, for every member to read.
  await posts.setState({ ...target, state: "completed", sequence: 99, kept: "audience" });
  const state = [...(await repository.timeline(target.workspace, target.conversation, { thread: target.thread, from: 0, limit: 50, order: "asc" }))].find(row => row.app?.state === "completed");
  assert.equal(state?.app?.kept, "audience");
});
