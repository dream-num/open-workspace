import { atLeast, roles, type Role } from "@open-workspace/core/access";
import { grantableBy } from "@open-workspace/core/file-sending";
import type { DeliveryItem } from "../apps";

/** A business label cannot add a role. Drive and Chat still authorize every grant on the server. */
export function sharingRoles(mine: Role | undefined, access: DeliveryItem["access"]) {
  return roles.filter(role => atLeast(mine, role) && (!access || access.roles.includes(role)));
}

export function chatRoles({ file, access }: DeliveryItem) {
  if (!file?.capabilities?.canShare) return [];
  const allowed = sharingRoles(file.role, access);
  return grantableBy(file.role).filter((role) => allowed.includes(role));
}

export function roleMessage(role: Role, access: DeliveryItem["access"]) {
  return access?.labels[role] ?? `workspace.share.role.${role}`;
}
