import type { ResourceRoleMapping, Role } from "@open-workspace/core/access";
import type { ModuleManifest } from "./module.ts";

/*
 * Platform-level resource-role mappings for `workspace.*` resource kinds (BP57 Step D, Part A.3.4).
 * Every server module declares its own resource kinds in `manifest.resourceRoles`; this file covers
 * the platform-owned `workspace.*` kinds registered directly by `apps/api/src/server.ts` and `server-core`.
 */

const standardReadManage: readonly { role: string; coreRole: Role; description: string }[] = [
  { role: "viewer", coreRole: "viewer", description: "Read workspace status, catalog or records." },
  { role: "manager", coreRole: "manager", description: "Configure or administer the workspace resource." },
];

export const platformResourceRoleMappings: readonly ResourceRoleMapping[] = [
  { resourceKind: "workspace.deployment", label: "Workspace deployment", roles: standardReadManage },
  { resourceKind: "workspace.module", label: "Workspace module", roles: standardReadManage },
  { resourceKind: "workspace.setting", label: "Workspace setting", roles: standardReadManage },
  { resourceKind: "workspace.catalog", label: "Capability & event catalog", roles: [{ role: "viewer", coreRole: "viewer", description: "Inspect published capability and event schemas." }] },
  { resourceKind: "workspace.skill", label: "Workspace skill", roles: standardReadManage },
  { resourceKind: "workspace.event", label: "Workspace event", roles: [{ role: "viewer", coreRole: "viewer", description: "Read workspace events within authorized scope." }] },
  { resourceKind: "workspace.subscription", label: "Event subscription", roles: standardReadManage },
  { resourceKind: "workspace.delivery", label: "Event delivery", roles: standardReadManage },
  { resourceKind: "workspace.task", label: "Background task", roles: [
    { role: "viewer", coreRole: "viewer", description: "Inspect own or authorized task status and results." },
    { role: "editor", coreRole: "editor", description: "Cancel or resume a background task." },
    { role: "manager", coreRole: "manager", description: "Manage workspace task execution." },
  ] },
  { resourceKind: "workspace.queue", label: "Background queue", roles: standardReadManage },
  { resourceKind: "workspace.result", label: "Task result", roles: [{ role: "viewer", coreRole: "viewer", description: "Read an authorized task result continuation." }] },
  { resourceKind: "workspace.request", label: "Workspace request", roles: [
    { role: "viewer", coreRole: "viewer", description: "View pending requests addressed to or created by the caller." },
    { role: "editor", coreRole: "editor", description: "Respond to, approve or decline an addressed request." },
    { role: "manager", coreRole: "manager", description: "Administer workspace requests." },
  ] },
  { resourceKind: "workspace.cluster", label: "Cluster configuration", roles: standardReadManage },
  { resourceKind: "workspace.node", label: "Cluster node", roles: standardReadManage },
  { resourceKind: "workspace.token", label: "Cluster join token", roles: standardReadManage },
  { resourceKind: "workspace.restore", label: "Deployment restore", roles: standardReadManage },
  { resourceKind: "workspace.journal", label: "Revocation journal", roles: standardReadManage },
];

export interface NormalizedResourceRoleMapping extends ResourceRoleMapping {
  module: string;
}

/** Collects and normalizes all declared resource-role mappings from the platform and every loaded module manifest. */
export function normalizeResourceRoleMappings(manifests: readonly ModuleManifest[]): NormalizedResourceRoleMapping[] {
  const byKind = new Map<string, NormalizedResourceRoleMapping>();
  for (const mapping of platformResourceRoleMappings) {
    byKind.set(mapping.resourceKind, { ...mapping, module: "workspace" });
  }
  for (const manifest of manifests) {
    for (const mapping of manifest.resourceRoles ?? []) {
      byKind.set(mapping.resourceKind, { ...mapping, module: manifest.id });
    }
  }
  return [...byKind.values()].sort((a, b) => a.module.localeCompare(b.module) || a.resourceKind.localeCompare(b.resourceKind));
}

/** Looks up the app-specific role names mapped to `coreRole` for a given `resourceKind`. */
export function appRolesForCoreRole(
  mappingsByKind: ReadonlyMap<string, NormalizedResourceRoleMapping>,
  resourceKind: string,
  coreRole: Role,
): string[] {
  const mapping = mappingsByKind.get(resourceKind);
  if (!mapping) return [coreRole];
  const matched = mapping.roles.filter((entry) => entry.coreRole === coreRole).map((entry) => entry.role);
  return matched.length > 0 ? matched : [coreRole];
}
