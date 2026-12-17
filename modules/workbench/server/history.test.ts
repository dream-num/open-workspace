import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope, EventStorageDays } from "@open-workspace/core/event";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { personalHistory } from "./history.ts";

const person: ExecutionContext = {
  workspace: "default", role: "member", actor: { id: "ada", kind: "person", name: "Ada" },
  scopes: ["read"], channel: "http", requestId: "read",
};
const time = "2026-12-14T09:00:00.000Z";
const at = Date.parse(time);
const range = { from: at, to: at + 1 };

function fixture(now = at, days: EventStorageDays = 90) {
  const audit = memoryAudit();
  const events = memoryOutbox();
  const history = personalHistory({
    audit, events, now: () => now, retention: async workspace => { assert.equal(workspace, person.workspace); return days; },
    registry: {
      async execute(id, input, context) {
        assert.equal(context, person);
        if (id === "todos.item.list") return { items: [{ id: "one" }] };
        if (id === "drive.file.list") return [{ id: "doc" }, { id: "sample", firstDaySample: true }];
        if (id === "approvals.request.get") {
          if ((input as { id: string }).id === "private") throw new WorkspaceError("forbidden", "Access revoked");
          return { title: "Renewal" };
        }
        throw new WorkspaceError("not_enabled", "Module unavailable");
      },
    },
  });
  async function publish(id: string, type: string, data: EventEnvelope["data"], change: Partial<EventEnvelope> = {}) {
    await events.add({
      id, specversion: "1.0", source: "/workspaces/default/modules/todos", type, subject: id,
      time, datacontenttype: "application/json", data, typeversion: 1,
      workspace: person.workspace, module: "todos", resourcetype: "todos.item", actorid: person.actor.id,
      actorkind: "person", requestid: id, correlationid: id, causationid: id, ...change,
    }, at);
  }
  return { audit, publish, list: (sources: string[]) => history.run({ ...range, sources }, person) };
}

test("only the person's own confirmed completions on readable resources are counted", async () => {
  const { audit, publish, list } = fixture();
  const complete = "todos.item.completed";
  await publish("ok", complete, { item: "one" });
  await publish("other", complete, { item: "one" }, { actorid: "another" });
  await publish("unrelated", complete, { item: "one" }, { workspace: "another" });
  await publish("gone", complete, { item: "two" });
  await publish("skipped", complete, { item: "one", skipped: true });
  await publish("agent", complete, { item: "one" });
  await audit.add({
    ...person, at, id: "entry", requestId: "agent", outcome: "done", capability: "todos.item.complete", actedBy: "agent",
  });
  await publish("unreadable", "approvals.request.created", { requestId: "private", requesterId: "ada" });
  await publish("approved", "approvals.request.decided", { requestId: "public", decidedBy: "ada" });
  await publish("chat", "chat.message.created", { sender: "ada", conversation: "room" });
  assert.deepEqual(await list(["tasks", "approvals", "chat"]), {
    retentionDays: 90, facts: [
      { source: "tasks", id: "one", action: "completed", at },
      { source: "approvals", id: "public", title: "Renewal", action: "decided", at },
    ],
    partial: ["chat"],
  });
});

test("old, unambiguous audit facts supplement retained events without double-counting or implying coverage", async () => {
  const { audit, publish, list } = fixture(at + 31 * 86400000);
  const record = {
    ...person, at, id: "entry", requestId: "create", outcome: "done" as const, capability: "office.document.create",
    operation: { resource: { workspace: person.workspace, type: "drive.file", id: "doc" } },
  };
  await audit.add(record);
  await audit.add({ ...record, id: "refused", requestId: "refused", outcome: "forbidden" });
  const expected = { retentionDays: 90, facts: [{ source: "drive", id: "doc", action: "created", at }], partial: ["drive"] };
  assert.deepEqual(await list(["drive"]), expected);
  await publish("create", "files.file.created", { id: "doc" });
  await publish("intro", "files.file.created", { id: "sample" });
  assert.deepEqual(await list(["drive"]), { ...expected, partial: [] });
});

test("a full page of unrelated events cannot hide earlier work in the same millisecond", async () => {
  const { publish, list } = fixture();
  await publish("first", "todos.item.completed", { item: "one" });
  for (let i = 0; i < 500; i++) await publish("later" + i, "files.file.saved", { id: "doc" });
  assert.deepEqual(await list(["tasks"]), {
    retentionDays: 90, facts: [{ source: "tasks", id: "one", action: "completed", at }], partial: [],
  });
});

test("changing the effective window limits even a retained event or a successful audit entry", async () => {
  for (const days of [30, 90, 180, 365] as const) {
    const { publish, list, audit } = fixture(at + 60 * 86400000, days);
    await publish("one", "todos.item.completed", { item: "one" });
    await audit.add({ ...person, id: "missed", at, requestId: "expired", outcome: "done", capability: "chat.message.send" });
    assert.deepEqual(await list(["tasks", "chat"]), {
      retentionDays: days,
      facts: days === 30 ? [] : [{ id: "one", source: "tasks", at, action: "completed" }],
      partial: days === 30 ? ["tasks", "chat"] : ["chat"],
    });
    assert.deepEqual(await list([]), { retentionDays: days, facts: [], partial: [] });
  }
});
