import { createHash } from "node:crypto";
import { BaseFieldType, type IBaseSnapshot, type IMutationInfo } from "@univerjs/core";
import { ApplyBaseJson1Mutation, getBaseCellValue, type IApplyBaseJson1MutationParams } from "@univerjs-pro/bases";
import type { ExecutionContext } from "@open-workspace/core/context";
import { mentionCreatedEvent, mentionRemovedEvent, type MentionCreated, type MentionRef, type MentionRemoved } from "@open-workspace/core/mention";
import { isOfficeMentionId } from "@open-workspace/core/office-mention";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { mayReadMention } from "./tools/mentionable.ts";
import { collectJson1Leaves, type Json1Leaf } from "./base-operations.ts";
import { authorOf, findable, type MentionTelling } from "./mentions.ts";

// Expanded group membership and each recipient's read access are private to the assigning user.
const privateDelivery = { audience: "actor", flowSubjectRead: true } as const;
export const assignmentEvents = {
  created: { ...mentionCreatedEvent("exchange", "drive.file", "A smart table selection added a person or a member of a selected group who may read the file. The notification waits for the organization's mention delay."), ...privateDelivery },
  removed: { ...mentionRemovedEvent("exchange", "drive.file", "A person is no longer selected in the smart table field. Cancel their pending notification for this record and field."), ...privateDelivery },
};

type Actor = Omit<ExecutionContext, "scopes">;
interface Assignment {
  group: boolean;
  ids: Set<string>;
}

/** The SDK writes record values and their cellData mirror together. Use only the stable record ids. */
export function baseChanges(mutations: readonly IMutationInfo[]) {
  const leaves: Json1Leaf[] = [];
  for (const mutation of mutations) {
    if (mutation.id !== ApplyBaseJson1Mutation.id) continue;
    const { op } = mutation.params as IApplyBaseJson1MutationParams;
    if (op) collectJson1Leaves(op, [], leaves);
  }
  return leaves.filter(({ path: [root, , section, , key] }) =>
    root === "tables" && (section === undefined || section === "fields" || (section === "records" && (!key || key === "values"))));
}

/** Inspect only the touched records. Removing a table, record or field also cancels its pending notifications. */
function assignments(snapshot: IBaseSnapshot, changes: Json1Leaf[]) {
  const found = new Map<string, Assignment>();
  for (const { path: [, tableId, section, item, , fieldId] } of changes) {
    const table = snapshot.tables?.[tableId];
    if (!table) continue;
    const changedField = section === "fields" ? item : fieldId;
    const fields = changedField ? [String(changedField)] : table.fieldOrder;
    for (const id of fields) {
      const field = table.fields[id];
      if (!field || (field.type !== BaseFieldType.Person && field.type !== BaseFieldType.Group)) continue;
      const records = section === "records" && item ? [String(item)] : Object.keys(table.records);
      for (const recordId of records) {
        if (!table.records[recordId]) continue;
        const value = getBaseCellValue(table, recordId, id);
        const ids = new Set((Array.isArray(value) ? value : [value]).filter((value): value is string => isOfficeMentionId(value, 256)));
        if (ids.size) found.set(JSON.stringify([tableId, recordId, id]), { group: field.type === BaseFieldType.Group, ids });
      }
    }
  }
  return found;
}

function same(before: Assignment | undefined, after: Assignment | undefined) {
  if (!before || !after) return before === after;
  return before.group === after.group && before.ids.size === after.ids.size && [...before.ids].every((id) => after.ids.has(id));
}

/** Group membership stays on the server. A hidden group or private membership list cannot be used for fan-out. */
async function expandGroups(telling: MentionTelling, actor: Actor, groups: Set<string>) {
  const expanded = new Map<string, string[]>();
  const directory = telling.memberships;
  if (!groups.size || !directory?.groupMemberUsers || !directory.canSeeGroupMembers) return expanded;
  const role = (await directory.roles?.(actor.workspace, [actor.actor.id]))?.get(actor.actor.id);
  if (!role || role === "guest") return expanded;
  for (const id of await findable(telling, actor, [...groups], "group")) {
    if (await directory.canSeeGroupMembers({ ...actor, role, scopes: ["read"] }, id)) {
      expanded.set(id, await directory.groupMemberUsers(actor.workspace, id));
    }
  }
  return expanded;
}

export async function publishBaseAssignments(telling: MentionTelling & { authorization?: Pick<Authorization, "check"> }, actor: Actor, file: string, revision: number,
  changes: Json1Leaf[], contentAt: (revision: number) => Promise<unknown>, quiet: boolean) {
  const before = assignments(await contentAt(revision - 1) as IBaseSnapshot, changes);
  const after = assignments(await contentAt(revision) as IBaseSnapshot, changes);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => !same(before.get(key), after.get(key)));
  if (!changed.length) return;

  const groups = new Set<string>();
  for (const key of changed) {
    for (const assignment of [before.get(key), after.get(key)]) {
      if (assignment?.group) for (const id of assignment.ids) groups.add(id);
    }
  }
  const expanded = await expandGroups(telling, actor, groups);
  const recipients = (entry?: Assignment) => new Set(entry?.group ? [...entry.ids].flatMap((id) => expanded.get(id) ?? []) : entry?.ids);
  const added: MentionRef[] = [];
  const context = { ...actor, scopes: [] };
  const publish = async (type: string, data: MentionCreated | MentionRemoved) => {
    const id = createHash("sha256").update(JSON.stringify([actor.workspace, file, revision, type, data.mention.anchor, data.mention.id])).digest("hex");
    await telling.events.publish(context, type, data, { subject: file, id });
  };
  for (const key of changed) {
    const old = recipients(before.get(key)), current = recipients(after.get(key));
    const ref = (id: string): MentionRef => ({
      kind: "person", id, resource: { workspace: actor.workspace, type: "drive.file", id: file }, anchor: { kind: "base-field", id: key },
    });
    for (const person of old) {
      if (!current.has(person)) await publish(assignmentEvents.removed.type, { mention: ref(person), reason: "removed", order: revision });
    }
    if (!quiet) for (const person of current) {
      if (!old.has(person) && person !== actor.actor.id) added.push(ref(person));
    }
  }
  const visible = await findable(telling, actor, [...new Set(added.map((entry) => entry.id))]);
  // Exclude non-readers from the countdown too. The notifications service checks access again when due.
  for (const person of visible) {
    if (!await mayReadMention(telling.authorization, actor.workspace, person, file)) visible.delete(person);
  }
  for (const mention of added) {
    if (visible.has(mention.id)) await publish(assignmentEvents.created.type, { mention, author: authorOf(actor.actor), readable: true, order: revision });
  }
}
