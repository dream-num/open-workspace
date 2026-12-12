import assert from "node:assert/strict";
import { test } from "node:test";
import { BaseFieldType } from "@univerjs/core";
import { ApplyBaseJson1Mutation } from "@univerjs-pro/bases";
import type { MentionCreated, MentionRemoved } from "@open-workspace/core/mention";
import { peopleCapabilities } from "@open-workspace/core/people";
import { assignmentEvents, baseChanges, publishBaseAssignments } from "./base-assignments.ts";

const actor = { workspace: "default", actor: { id: "ada", kind: "person" as const, name: "Ada" }, channel: "page" as const, requestId: "r" };
const change = (path: string[]) => baseChanges([{ id: ApplyBaseJson1Mutation.id, params: { op: ["tables", "t", ...path, { r: true }] } }]);
const edited = change(["records", "r", "values", "team"]);

function snapshot(ids: string[]) {
  return { tables: { t: {
    fields: { team: { type: BaseFieldType.Group, config: {} } }, fieldOrder: ["team"],
    records: { r: { values: { team: ids } } }, rowIndex: { r: 0 }, colIndex: { team: 0 }, rowId: ["r"], colId: ["team"],
  } } };
}

async function deliver(before: string[], after: string[], quiet = false, changes = edited) {
  const sent: [string, string, number | undefined][] = [];
  const directory = {
    definitions: () => [peopleCapabilities.get],
    execute: async (_name: string, { ids }: { ids: string[] }) => ({
      people: ids.filter((id) => id !== "hidden").map((id) => ({ id, kind: id.startsWith("group-") ? "group" : "person" })),
    }),
  };
  const services = {
    capabilities: () => directory,
    memberships: {
      roles: async () => new Map([["ada", "member"]]),
      canSeeGroupMembers: async (_context: unknown, id: string) => id !== "group-private",
      groupMemberUsers: async (_workspace: string, id: string) => {
        assert.notEqual(id, "group-private");
        return id === "group-a" ? ["ada", "grace", "hidden"] : ["grace", "lin"];
      },
    },
    events: { async publish(_context: unknown, type: string, data: MentionCreated | MentionRemoved) {
      sent.push([type, data.mention.id, data.order]);
    } },
  } as unknown as Parameters<typeof publishBaseAssignments>[0];
  await publishBaseAssignments(services, actor, "file", 3, changes, async (revision) => snapshot(revision === 3 ? after : before), quiet);
  return sent;
}

test("overlapping groups tell each visible member once and leave the author and private membership out", async () => {
  assert.equal(assignmentEvents.created.audience, "actor");
  assert.equal(assignmentEvents.removed.audience, "actor");
  assert.deepEqual(await deliver([], ["group-a", "group-b", "group-private"]), [
    ["exchange.mention.created", "grace", 3], ["exchange.mention.created", "lin", 3],
  ]);
  assert.deepEqual(await deliver(["group-a"], ["group-a", "group-b"]), [["exchange.mention.created", "lin", 3]]);
});

test("quiet changes still cancel a pending assignment, including when the row is deleted", async () => {
  assert.deepEqual(await deliver([], ["group-a"], true), []);
  assert.deepEqual(await deliver(["group-b"], ["group-a"], true), [["exchange.mention.removed", "lin", 3]]);
  assert.deepEqual(await deliver(["group-b"], [], false, change(["records", "r"])), [
    ["exchange.mention.removed", "grace", 3], ["exchange.mention.removed", "lin", 3],
  ]);
});

test("reordering a group list, its cell mirror and view-only changes create no notifications", async () => {
  assert.deepEqual(await deliver(["group-a", "group-b"], ["group-b", "group-a"]), []);
  assert.deepEqual(change(["cellData", "0", "0"]), []);
  assert.deepEqual(change(["views", "grid"]), []);
});
