import { WorkspaceError } from "@open-workspace/core/errors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { groupBusinessEvents } from "@open-workspace/core/groups";
import type { Events } from "@open-workspace/server-core/events";
import type { MemberResponsibilities } from "@open-workspace/core/organization";
import type { OrganizationRepository } from "./repository.ts";

/** Recheck in the mutation transaction. Emergency suspensions remain available. */
export async function requireGroupHandover(store: OrganizationRepository, workspace: string, userId: string, groupId?: string) {
  const duties = await store.groupResponsibilities(workspace, userId, groupId);
  if (duties.some(duty => duty.lastOwner)) {
    throw new WorkspaceError("conflict", "Assign another active owner before removing the last group owner.");
  }
  return duties;
}

/** A guest can keep ordinary membership. Returning to the organization must
 * never silently restore a management appointment. */
export async function retireGroupRoles(store: OrganizationRepository, context: ExecutionContext, userId: string, events?: Events) {
  const { workspace } = context;
  for (const { id: groupId } of await requireGroupHandover(store, workspace, userId)) {
    await store.setGroupMemberRole(workspace, groupId, userId, "member");
    await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
      groupId, action: "role_changed", kind: "user", memberId: userId, role: "member",
    }, { subject: groupId });
  }
}

/** Administrative preview only. Never return conversations or message content. */
export async function responsibilitiesOf(store: OrganizationRepository, workspace: string, userId: string): Promise<MemberResponsibilities> {
  const groups = await store.groupResponsibilities(workspace, userId);
  const heads = await store.departmentHeads(workspace);
  const led = new Set(heads.filter(entry => entry.memberId === userId).map(entry => entry.departmentId));
  const departments = (await store.departments(workspace)).filter(entry => led.has(entry.id)).map(({ id, name }) => ({ id, name }));
  return { organizationHead: (await store.organizationHeads(workspace)).includes(userId), departments, groups };
}
