import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf, formatDepartmentPath, type Department } from "@open-workspace/core/departments";
import { DEFAULT_DIRECTORY_EDITABLE_FIELDS, directorySettingKeys } from "@open-workspace/core/directory-admin";
import {
  DYNAMIC_GROUP_CUSTOM_KEY_PATTERN,
  DYNAMIC_GROUP_MAX_VALUE_LENGTH,
  RESERVED_CUSTOM_ATTRIBUTE_KEYS,
  dynamicGroupCapabilities,
  dynamicGroupEvents,
  evaluateDynamicGroupRule,
  extractRuleReferences,
  formatDynamicRuleCel,
  parseDynamicRuleCel,
  validateDynamicGroupRule,
  type DynamicGroupMemberContext,
  type DynamicGroupRule,
  type DynamicGroupRuleRecord,
  type DynamicGroupScalar,
} from "@open-workspace/core/dynamic-groups";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { isOrgAdmin, requireOrgOrMemberAdmin } from "./admin-scopes.ts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Dynamic groups engine & capabilities (BP57 Step C; Part A.3.3; ROL-BP-AT-05):
 * - Restricted AST + CEL-compatible parser/printer evaluated over non-self-editable attributes ONLY.
 * - Cycle-safe topological recomputation across `memberOf` references, executed atomically inside
 *   every member, attribute, department, group, CSV, and SCIM mutation transaction.
 * - Strictly sequential queries inside `syncDynamicGroups` so PostgreSQL transaction clients never pipeline.
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface SyncedDynamicGroup {
  id: string;
  memberCount: number;
  added: number;
  removed: number;
}

/** Collects all built-in attributes and custom keys currently referenced by any dynamic group rule in `workspace`. */
export async function dynamicGroupReferencedAttributes(
  store: OrganizationRepository,
  workspace: string,
): Promise<{ attributes: Set<string>; customKeys: Set<string> }> {
  const rules = await store.dynamicGroupRules(workspace);
  const attributes = new Set<string>();
  const customKeys = new Set<string>();
  for (const record of rules) {
    const refs = extractRuleReferences(record.rule);
    for (const attr of refs.attributes) attributes.add(attr);
    for (const key of refs.customKeys) customKeys.add(key);
  }
  return { attributes, customKeys };
}

/**
 * Returns every group ID whose IT policy exceptions transitively lock `groupId`:
 * - `groupId` itself,
 * - every ancestor group holding `groupId` via `workspace_group_members`, and
 * - every dynamic group (and its ancestors / downstream dynamic groups) that references
 *   any visited group via `memberOf` in `workspace_dynamic_group_rules`.
 * Uses strictly sequential queries so it is safe inside PostgreSQL `atomically` transactions.
 */
export async function transitiveGroupIdsAffectingLocks(
  store: OrganizationRepository,
  workspace: string,
  groupId: string,
): Promise<string[]> {
  const allEdges = await store.allGroupMemberEdges(workspace);
  const parentsByChild = new Map<string, Set<string>>();
  for (const edge of allEdges) {
    if (edge.memberKind !== "group") continue;
    let set = parentsByChild.get(edge.memberId);
    if (!set) { set = new Set(); parentsByChild.set(edge.memberId, set); }
    set.add(edge.groupId);
  }

  const rules = await store.dynamicGroupRules(workspace);
  const referencingDynamicByGroup = new Map<string, Set<string>>();
  for (const record of rules) {
    for (const refId of extractRuleReferences(record.rule).referencedGroupIds) {
      let set = referencingDynamicByGroup.get(refId);
      if (!set) { set = new Set(); referencingDynamicByGroup.set(refId, set); }
      set.add(record.groupId);
    }
  }

  const visited = new Set<string>([groupId]);
  const queue = [groupId];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!;
    for (const parent of parentsByChild.get(current) ?? []) {
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
    for (const dynId of referencingDynamicByGroup.get(current) ?? []) {
      if (!visited.has(dynId)) {
        visited.add(dynId);
        queue.push(dynId);
      }
    }
  }
  return [...visited];
}

/**
 * Returns whether `groupId` (or any ancestor group holding `groupId`) is referenced by any active
 * dynamic group rule's `memberOf` predicate. Uses strictly sequential queries.
 */
export async function isGroupReferencedByDynamicRule(
  store: OrganizationRepository,
  workspace: string,
  groupId: string,
): Promise<boolean> {
  const rules = await store.dynamicGroupRules(workspace);
  if (rules.length === 0) return false;
  const referencedIds = new Set<string>();
  for (const record of rules) {
    for (const refId of extractRuleReferences(record.rule).referencedGroupIds) {
      referencedIds.add(refId);
    }
  }
  if (referencedIds.size === 0) return false;
  if (referencedIds.has(groupId)) return true;
  const ancestors = await store.groupsHolding(workspace, groupId);
  return ancestors.some((ancestorId) => referencedIds.has(ancestorId));
}

/**
 * Walks `rootGroupId` and every group transitively nested inside it via `workspace_group_members`,
 * returning the first standard group whose effective `joinPolicy` allows self-joining or join requests
 * (`joinPolicy !== "invited_only"`). Uses strictly sequential queries.
 */
export async function findSelfJoinGroupInSubtree(
  store: OrganizationRepository,
  workspace: string,
  rootGroupId: string,
): Promise<{ id: string; name: string; joinPolicy: string } | undefined> {
  const allGroups = await store.groups(workspace);
  const groupsById = new Map(allGroups.map((g) => [g.id, g]));
  const allEdges = await store.allGroupMemberEdges(workspace);
  const childrenByGroup = new Map<string, Set<string>>();
  for (const edge of allEdges) {
    if (edge.memberKind !== "group") continue;
    let set = childrenByGroup.get(edge.groupId);
    if (!set) { set = new Set(); childrenByGroup.set(edge.groupId, set); }
    set.add(edge.memberId);
  }
  const settingsMap = await store.allGroupSettings(workspace);
  const visited = new Set<string>();
  const queue = [rootGroupId];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!;
    if (visited.has(current)) continue;
    visited.add(current);
    const group = groupsById.get(current);
    if (group && (!group.kind || group.kind === "standard")) {
      const settings = settingsMap.get(current);
      if (settings && settings.joinPolicy !== "invited_only") {
        return { id: group.id, name: group.name, joinPolicy: settings.joinPolicy };
      }
    }
    for (const childId of childrenByGroup.get(current) ?? []) {
      if (!visited.has(childId)) queue.push(childId);
    }
  }
  return undefined;
}

/**
 * Rejects nesting `childGroupId` inside `parentGroupId` if doing so creates ANY cycle across the combined
 * `workspace_group_members` nesting graph and `workspace_dynamic_group_rules` `memberOf` dependency graph.
 * Dependency edge direction: `A -> B` means `A`'s membership depends on `B` (`A` nests `B`, or `A` has `memberOf == B`).
 * Uses strictly sequential queries.
 */
export async function assertNoGroupNestingDynamicCycle(
  store: OrganizationRepository,
  workspace: string,
  parentGroupId: string,
  childGroupId: string,
): Promise<void> {
  if (parentGroupId === childGroupId) {
    throw new WorkspaceError("conflict", "A group cannot hold a group that holds it.");
  }
  const rules = await store.dynamicGroupRules(workspace);
  if (rules.length === 0) return;

  const depsByGroup = new Map<string, Set<string>>();
  for (const record of rules) {
    depsByGroup.set(record.groupId, extractRuleReferences(record.rule).referencedGroupIds);
  }
  const allEdges = await store.allGroupMemberEdges(workspace);
  for (const edge of allEdges) {
    if (edge.memberKind !== "group") continue;
    let set = depsByGroup.get(edge.groupId);
    if (!set) { set = new Set(); depsByGroup.set(edge.groupId, set); }
    set.add(edge.memberId);
  }

  // Adding `parentGroupId -> childGroupId` creates a cycle iff `childGroupId` can already reach `parentGroupId`.
  const visited = new Set<string>();
  const queue = [childGroupId];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!;
    if (current === parentGroupId) {
      throw new WorkspaceError("conflict", "Nesting this group would create a circular dependency with a dynamic group's memberOf rule.");
    }
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of depsByGroup.get(current) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
}

function buildDepartmentPaths(departments: readonly Department[]): {
  byId: Map<string, Department>;
  displayPathById: Map<string, string>;
} {
  const byId = new Map(departments.map((d) => [d.id, d]));
  const displayPathById = new Map<string, string>();
  for (const dept of departments) {
    const names = ancestorIdsOf(dept.path).map((id) => byId.get(id)?.name ?? id);
    displayPathById.set(dept.id, formatDepartmentPath(names));
  }
  return { byId, displayPathById };
}

/**
 * Loads all directory state needed to evaluate dynamic group rules using strictly sequential queries
 * (safe inside both SQLite and PostgreSQL single-client `atomically` transactions).
 */
async function loadEvaluationState(store: OrganizationRepository, workspace: string) {
  const allMembers = await store.members(workspace);
  const allDepartments = await store.departments(workspace, { includeArchived: false });
  const memberDeptMap = await store.allMemberDepartments(workspace);
  const allEdges = await store.allGroupMemberEdges(workspace);
  const adminCustomAttrs = await store.memberCustomAttributes(workspace);
  const dirAttrDefs = await store.directoryAttributes(workspace);

  const nonSelfEditableDirKeys = new Set(
    dirAttrDefs.filter((def) => !def.selfEditable).map((def) => def.key),
  );
  const adminCustomByUser = new Map<string, Record<string, DynamicGroupScalar>>();
  for (const attr of adminCustomAttrs) {
    if (RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(attr.key)) continue;
    let bucket = adminCustomByUser.get(attr.userId);
    if (!bucket) {
      bucket = Object.create(null) as Record<string, DynamicGroupScalar>;
      adminCustomByUser.set(attr.userId, bucket);
    }
    bucket[attr.key] = attr.value;
  }

  const { byId: deptById, displayPathById } = buildDepartmentPaths(allDepartments);
  const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");

  // Precompute parent -> child group nesting edges (excluding dynamic groups' user rows which will be recomputed).
  const childGroupsOf = new Map<string, Set<string>>();
  const parentGroupsOf = new Map<string, Set<string>>();
  const directUsersOf = new Map<string, Set<string>>();
  for (const edge of allEdges) {
    if (edge.memberKind === "user") {
      let set = directUsersOf.get(edge.groupId);
      if (!set) { set = new Set(); directUsersOf.set(edge.groupId, set); }
      set.add(edge.memberId);
    } else {
      let children = childGroupsOf.get(edge.groupId);
      if (!children) { children = new Set(); childGroupsOf.set(edge.groupId, children); }
      children.add(edge.memberId);
      let parents = parentGroupsOf.get(edge.memberId);
      if (!parents) { parents = new Set(); parentGroupsOf.set(edge.memberId, parents); }
      parents.add(edge.groupId);
    }
  }

  // Helper to collect all ancestor groups holding `groupId` (transitively).
  const ancestorsOfGroup = (groupId: string): Set<string> => {
    const visited = new Set<string>();
    const queue = [groupId];
    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i]!;
      for (const parent of parentGroupsOf.get(current) ?? []) {
        if (!visited.has(parent)) {
          visited.add(parent);
          queue.push(parent);
        }
      }
    }
    return visited;
  };

  return {
    activeMembers,
    deptById,
    displayPathById,
    memberDeptMap,
    directUsersOf,
    parentGroupsOf,
    ancestorsOfGroup,
    adminCustomByUser,
    nonSelfEditableDirKeys,
  };
}

function buildMemberContexts(
  state: Awaited<ReturnType<typeof loadEvaluationState>>,
  dynamicGroupIds: ReadonlySet<string>,
): { contexts: DynamicGroupMemberContext[]; groupMembershipByUser: Map<string, Set<string>> } {
  const groupMembershipByUser = new Map<string, Set<string>>();
  for (const member of state.activeMembers) {
    groupMembershipByUser.set(member.userId, new Set());
  }

  // Seed non-dynamic groups (standard and department groups) and propagate transitively up parent groups.
  for (const [groupId, users] of state.directUsersOf) {
    if (dynamicGroupIds.has(groupId)) continue;
    const ancestors = state.ancestorsOfGroup(groupId);
    for (const userId of users) {
      const targetSet = groupMembershipByUser.get(userId);
      if (!targetSet) continue;
      targetSet.add(groupId);
      for (const anc of ancestors) targetSet.add(anc);
    }
  }

  const contexts: DynamicGroupMemberContext[] = state.activeMembers.map((member) => {
    const depts = state.memberDeptMap.get(member.userId);
    const directDeptIds = new Set<string>();
    const directDeptPaths: string[] = [];
    const ancestorDeptIds = new Set<string>();
    const ancestorDeptPaths = new Set<string>();
    const assignedIds = [
      ...(depts?.primaryDepartmentId ? [depts.primaryDepartmentId] : []),
      ...(depts?.secondaryDepartmentIds ?? []),
    ];
    for (const deptId of assignedIds) {
      const dept = state.deptById.get(deptId);
      if (!dept) continue;
      directDeptIds.add(deptId);
      const displayPath = state.displayPathById.get(deptId);
      if (displayPath) directDeptPaths.push(displayPath);
      for (const ancId of ancestorIdsOf(dept.path)) {
        ancestorDeptIds.add(ancId);
        const ancPath = state.displayPathById.get(ancId);
        if (ancPath) ancestorDeptPaths.add(ancPath);
      }
    }

    // Merge non-self-editable directory custom attributes with strictly admin-managed custom attributes.
    const mergedCustom = Object.create(null) as Record<string, DynamicGroupScalar>;
    if (member.customAttributes) {
      for (const [key, val] of Object.entries(member.customAttributes)) {
        if (!RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(key) && state.nonSelfEditableDirKeys.has(key)) mergedCustom[key] = val;
      }
    }
    const adminAttrs = state.adminCustomByUser.get(member.userId);
    if (adminAttrs) {
      for (const [key, val] of Object.entries(adminAttrs)) {
        if (!RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(key)) mergedCustom[key] = val;
      }
    }

    return {
      userId: member.userId,
      name: member.name,
      ...(member.email ? { email: member.email } : {}),
      ...(member.title ? { title: member.title } : {}),
      ...(member.managerId ? { managerId: member.managerId } : {}),
      ...(member.costCenter ? { costCenter: member.costCenter } : {}),
      ...(member.location ? { location: member.location } : {}),
      ...(member.employeeType ? { employeeType: member.employeeType } : {}),
      departmentIds: directDeptIds,
      departmentPaths: directDeptPaths,
      ancestorDepartmentIds: ancestorDeptIds,
      ancestorDepartmentPaths: ancestorDeptPaths,
      groupIds: groupMembershipByUser.get(member.userId)!,
      customAttributes: mergedCustom,
    };
  });

  return { contexts, groupMembershipByUser };
}

/** Topologically orders dynamic group rules so `memberOf` dependencies between dynamic groups evaluate first. */
function topologicalOrderDynamicRules(
  rules: readonly DynamicGroupRuleRecord[],
  ancestorsOfGroup: (groupId: string) => Set<string>,
): DynamicGroupRuleRecord[] {
  const byId = new Map(rules.map((r) => [r.groupId, r]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();

  for (const r of rules) {
    inDegree.set(r.groupId, 0);
    dependents.set(r.groupId, new Set());
  }

  for (const r of rules) {
    const refs = extractRuleReferences(r.rule).referencedGroupIds;
    const deps = new Set<string>();
    for (const refGroupId of refs) {
      if (byId.has(refGroupId) && refGroupId !== r.groupId) {
        deps.add(refGroupId);
      } else {
        // If `r` checks `memberOf` a standard group that nests another dynamic group `d`, `d` must run before `r`.
        for (const other of rules) {
          if (other.groupId !== r.groupId && ancestorsOfGroup(other.groupId).has(refGroupId)) {
            deps.add(other.groupId);
          }
        }
      }
    }
    for (const dep of deps) {
      dependents.get(dep)!.add(r.groupId);
      inDegree.set(r.groupId, (inDegree.get(r.groupId) ?? 0) + 1);
    }
  }

  const ready = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id).sort();
  const ordered: DynamicGroupRuleRecord[] = [];
  while (ready.length > 0) {
    const nextId = ready.shift()!;
    ordered.push(byId.get(nextId)!);
    for (const dependentId of dependents.get(nextId) ?? []) {
      const remaining = (inDegree.get(dependentId) ?? 1) - 1;
      inDegree.set(dependentId, remaining);
      if (remaining === 0) {
        ready.push(dependentId);
        ready.sort();
      }
    }
  }
  // Safety fallback if any cycle existed in stored data: append remaining deterministically.
  if (ordered.length < rules.length) {
    const placed = new Set(ordered.map((r) => r.groupId));
    for (const r of [...rules].sort((a, b) => a.groupId.localeCompare(b.groupId))) {
      if (!placed.has(r.groupId)) ordered.push(r);
    }
  }
  return ordered;
}

/**
 * Atomically recomputes every dynamic group in `workspace` (fast O(1) no-op when the workspace has none).
 * Runs inside an active `repository.atomically` transaction using strictly sequential queries.
 */
export async function syncDynamicGroups(
  store: OrganizationRepository,
  workspace: string,
  now = Date.now(),
  options?: { onlyGroupId?: string },
): Promise<SyncedDynamicGroup[]> {
  const rules = await store.dynamicGroupRules(workspace);
  if (rules.length === 0) return [];

  const state = await loadEvaluationState(store, workspace);
  const dynamicGroupIds = new Set(rules.map((r) => r.groupId));
  const { contexts, groupMembershipByUser } = buildMemberContexts(state, dynamicGroupIds);
  const ordered = topologicalOrderDynamicRules(rules, state.ancestorsOfGroup);
  const results: SyncedDynamicGroup[] = [];

  for (const record of ordered) {
    const matchedUserIds: string[] = [];
    for (const ctx of contexts) {
      if (evaluateDynamicGroupRule(record.rule, ctx)) {
        matchedUserIds.push(ctx.userId);
      }
    }
    matchedUserIds.sort();

    // Update in-memory memberships so downstream dynamic groups with `memberOf` see fresh membership.
    const ancestors = state.ancestorsOfGroup(record.groupId);
    for (const userId of matchedUserIds) {
      const set = groupMembershipByUser.get(userId);
      if (!set) continue;
      set.add(record.groupId);
      for (const anc of ancestors) set.add(anc);
    }

    const prevSet = state.directUsersOf.get(record.groupId) ?? new Set<string>();
    const nextSet = new Set(matchedUserIds);
    let added = 0;
    let removed = 0;
    for (const id of nextSet) if (!prevSet.has(id)) added += 1;
    for (const id of prevSet) if (!nextSet.has(id)) removed += 1;

    const shouldPersist = !options?.onlyGroupId || options.onlyGroupId === record.groupId || added > 0 || removed > 0;
    if (shouldPersist) {
      if (added > 0 || removed > 0 || record.lastEvaluatedAt === undefined) {
        await store.setGroupUserMembers(workspace, record.groupId, matchedUserIds);
      }
      await store.updateDynamicGroupEvaluation(workspace, record.groupId, matchedUserIds.length, now);
    }
    if (!options?.onlyGroupId || options.onlyGroupId === record.groupId) {
      results.push({ id: record.groupId, memberCount: matchedUserIds.length, added, removed });
    }
  }

  return results;
}

/** Evaluates a candidate rule live without persisting anything (used by `organization.group.dynamic.preview`). */
async function evaluateCandidateRule(
  store: OrganizationRepository,
  workspace: string,
  rule: DynamicGroupRule,
  excludeGroupId?: string,
) {
  const existingRules = await store.dynamicGroupRules(workspace);
  const state = await loadEvaluationState(store, workspace);
  const dynamicGroupIds = new Set(existingRules.map((r) => r.groupId));
  const { contexts, groupMembershipByUser } = buildMemberContexts(state, dynamicGroupIds);
  const ordered = topologicalOrderDynamicRules(existingRules, state.ancestorsOfGroup);

  // Evaluate all existing dynamic groups except `excludeGroupId` first so `memberOf` is fresh.
  for (const record of ordered) {
    if (excludeGroupId && record.groupId === excludeGroupId) continue;
    const ancestors = state.ancestorsOfGroup(record.groupId);
    for (const ctx of contexts) {
      if (evaluateDynamicGroupRule(record.rule, ctx)) {
        const set = groupMembershipByUser.get(ctx.userId);
        if (set) {
          set.add(record.groupId);
          for (const anc of ancestors) set.add(anc);
        }
      }
    }
  }

  const matched = contexts
    .filter((ctx) => evaluateDynamicGroupRule(rule, ctx))
    .map((ctx) => ({
      userId: ctx.userId,
      name: ctx.name,
      ...(ctx.email ? { email: ctx.email } : {}),
      ...(ctx.title ? { title: ctx.title } : {}),
      ...(ctx.departmentPaths[0] ? { departmentPath: ctx.departmentPaths[0] } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.userId.localeCompare(b.userId));

  return matched;
}

/** Parses and validates either a `rule` AST or a CEL-compatible `expression` string. */
function resolveRuleInput(input: { rule?: DynamicGroupRule; expression?: string }): { rule: DynamicGroupRule; expression: string } {
  if (input.rule !== undefined) {
    const validated = validateDynamicGroupRule(input.rule);
    if (!validated.ok) {
      throw new WorkspaceError("invalid_input", `Invalid dynamic group rule: ${validated.errors.join("; ")}`);
    }
    return { rule: input.rule, expression: formatDynamicRuleCel(input.rule) };
  }
  if (typeof input.expression === "string" && input.expression.trim()) {
    const parsed = parseDynamicRuleCel(input.expression);
    if (!parsed.ok) {
      throw new WorkspaceError("invalid_input", `Invalid dynamic group expression: ${parsed.error}`);
    }
    return { rule: parsed.rule, expression: formatDynamicRuleCel(parsed.rule) };
  }
  throw new WorkspaceError("invalid_input", "Provide either a dynamic group rule AST (rule) or a CEL-compatible expression (expression).");
}

export function createDynamicGroups(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  adminPrivileges?: AdminPrivilegeService;
  now?: () => number;
}) {
  const { repository, configuration, events, adminPrivileges } = options;
  const now = options.now ?? Date.now;

  async function transitiveGroupExceptions(store: OrganizationRepository, workspace: string, id: string): Promise<string[]> {
    if (!configuration) return [];
    const groupIds = await transitiveGroupIdsAffectingLocks(store, workspace, id);
    const keys = new Set<string>();
    for (const gid of groupIds) {
      for (const settingKey of await configuration.groupExceptions(workspace, gid)) keys.add(settingKey);
    }
    return [...keys].sort();
  }

  async function assertRuleAttributesNotSelfEditable(
    store: OrganizationRepository,
    workspace: string,
    rule: DynamicGroupRule,
  ): Promise<void> {
    const refs = extractRuleReferences(rule);
    const rawEditable = await configuration?.value<string[]>(directorySettingKeys.editableFields, { organization: workspace }).catch(() => undefined);
    const editableSet = new Set<string>(Array.isArray(rawEditable) ? rawEditable : DEFAULT_DIRECTORY_EDITABLE_FIELDS);
    for (const protectedAttr of ["title", "location"]) {
      if (refs.attributes.has(protectedAttr) && editableSet.has(protectedAttr)) {
        throw new WorkspaceError(
          "conflict",
          `Attribute "${protectedAttr}" is currently self-editable by members and cannot be used in a dynamic group rule. Remove "${protectedAttr}" from organization.directoryEditableFields first.`,
        );
      }
    }
    if (refs.customKeys.size > 0) {
      const dirAttrs = await store.directoryAttributes(workspace);
      const dirAttrByKey = new Map(dirAttrs.map((a) => [a.key, a]));
      for (const key of refs.customKeys) {
        if (dirAttrByKey.get(key)?.selfEditable) {
          throw new WorkspaceError(
            "conflict",
            `Custom attribute "custom.${key}" is currently marked self-editable and cannot be used in a dynamic group rule. Set selfEditable to false first.`,
          );
        }
      }
    }
    for (const refId of refs.referencedGroupIds) {
      const openGroup = await findSelfJoinGroupInSubtree(store, workspace, refId);
      if (openGroup) {
        throw new WorkspaceError(
          "conflict",
          `Group "${openGroup.name}" allows self-joining or join requests (${openGroup.joinPolicy}) and cannot be referenced by a dynamic group's memberOf rule. Set its joinPolicy to invited_only first.`,
        );
      }
    }
  }

  async function assertNoMemberOfCycles(
    store: OrganizationRepository,
    workspace: string,
    rule: DynamicGroupRule,
    selfGroupId?: string,
  ): Promise<void> {
    const refs = extractRuleReferences(rule).referencedGroupIds;
    if (refs.size === 0) return;

    const allGroups = await store.groups(workspace);
    const groupsById = new Map(allGroups.map((g) => [g.id, g]));
    for (const refId of refs) {
      if (selfGroupId && refId === selfGroupId) {
        throw new WorkspaceError("conflict", "A dynamic group rule cannot reference itself via memberOf.");
      }
      if (!groupsById.has(refId)) {
        throw new WorkspaceError("not_found", `Referenced group "${refId}" in memberOf does not exist in this organization.`);
      }
    }
    if (!selfGroupId) return;

    // Build dependency graph among dynamic rules + nesting parents to ensure `selfGroupId` cannot reach itself.
    const existingRules = await store.dynamicGroupRules(workspace);
    const depsByGroup = new Map<string, Set<string>>();
    for (const r of existingRules) {
      depsByGroup.set(r.groupId, r.groupId === selfGroupId ? new Set(refs) : extractRuleReferences(r.rule).referencedGroupIds);
    }
    depsByGroup.set(selfGroupId, new Set(refs));

    const allEdges = await store.allGroupMemberEdges(workspace);
    const childrenByGroup = new Map<string, Set<string>>();
    for (const edge of allEdges) {
      if (edge.memberKind !== "group") continue;
      let set = childrenByGroup.get(edge.groupId);
      if (!set) { set = new Set(); childrenByGroup.set(edge.groupId, set); }
      set.add(edge.memberId);
    }

    const visited = new Set<string>();
    const queue = [...refs];
    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i]!;
      if (current === selfGroupId) {
        throw new WorkspaceError("conflict", "Dynamic group rule would create a circular memberOf dependency.");
      }
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of depsByGroup.get(current) ?? []) {
        if (!visited.has(next)) queue.push(next);
      }
      for (const child of childrenByGroup.get(current) ?? []) {
        if (!visited.has(child)) queue.push(child);
      }
    }
  }

  async function buildDetail(store: OrganizationRepository, workspace: string, groupId: string) {
    const found = await store.group(workspace, groupId);
    if (!found || found.kind !== "dynamic") {
      throw new WorkspaceError("not_found", "There is no such dynamic group in this organization.");
    }
    const ruleRecord = await store.dynamicGroupRule(workspace, groupId);
    if (!ruleRecord) {
      throw new WorkspaceError("not_found", "Dynamic group rule not found.");
    }
    const locks = await transitiveGroupExceptions(store, workspace, groupId);
    const members = await store.groupMembers(workspace, groupId);
    const allMembers = await store.members(workspace);
    const membersById = new Map(allMembers.map((m) => [m.userId, m]));
    const allDepts = await store.departments(workspace, { includeArchived: false });
    const { displayPathById } = buildDepartmentPaths(allDepts);
    const deptMap = await store.allMemberDepartments(workspace);

    return {
      id: found.id,
      workspace: found.workspace,
      name: found.name,
      ...(found.email ? { email: found.email } : {}),
      ...(found.description ? { description: found.description } : {}),
      kind: "dynamic" as const,
      createdAt: found.createdAt,
      memberCount: found.memberCount,
      membershipLocked: locks.length > 0,
      ...(locks.length ? { membershipLockSettings: locks } : {}),
      rule: ruleRecord.rule,
      expression: ruleRecord.expression,
      ...(ruleRecord.lastEvaluatedAt !== undefined ? { lastEvaluatedAt: ruleRecord.lastEvaluatedAt } : {}),
      updatedAt: ruleRecord.updatedAt,
      updatedBy: ruleRecord.updatedBy,
      members: members
        .filter((m) => m.kind === "user")
        .map((m) => {
          const full = membersById.get(m.id);
          const primaryDept = deptMap.get(m.id)?.primaryDepartmentId;
          return {
            userId: m.id,
            name: full?.name ?? m.name,
            ...(full?.email ?? m.email ? { email: full?.email ?? m.email } : {}),
            ...(full?.title ? { title: full.title } : {}),
            ...(primaryDept && displayPathById.get(primaryDept) ? { departmentPath: displayPathById.get(primaryDept) } : {}),
          };
        }),
    };
  }

  const requireAdmin = (context: ExecutionContext) => {
    if (!isOrgAdmin(context)) {
      throw new WorkspaceError("forbidden", "Only organization administrators can manage dynamic groups.");
    }
  };

  const capabilities: Capability[] = [
    {
      definition: dynamicGroupCapabilities.create,
      run: async (rawInput, context) => {
        requireAdmin(context);
        const input = rawInput as { name: string; policyOnly?: boolean; email?: string; description?: string; rule?: DynamicGroupRule; expression?: string };
        const name = typeof input.name === "string" ? input.name.trim() : "";
        if (!name) throw new WorkspaceError("invalid_input", "A dynamic group name is required.");
        const normalizedEmail = input.email?.trim().toLowerCase() || undefined;
        if (input.policyOnly && normalizedEmail) throw new WorkspaceError("invalid_input", "Policy groups have no address.");
        if (normalizedEmail && !EMAIL.test(normalizedEmail)) {
          throw new WorkspaceError("invalid_input", "A group's address has to be an email address.");
        }
        const { rule, expression } = resolveRuleInput(input);
        const timestamp = now();
        const groupId = randomUUID();

        const detail = await repository.atomically(async (store) => {
          if (normalizedEmail) {
            const taken = await store.groupByEmail(context.workspace, normalizedEmail);
            if (taken) throw new WorkspaceError("conflict", "Another group in this organization already uses that email address.");
          }
          await assertRuleAttributesNotSelfEditable(store, context.workspace, rule);
          await assertNoMemberOfCycles(store, context.workspace, rule, groupId);
          await store.putGroup({
            id: groupId,
            workspace: context.workspace,
            name,
            ...(normalizedEmail ? { email: normalizedEmail } : {}),
            ...(input.description?.trim() ? { description: input.description.trim() } : {}),
            createdAt: timestamp,
            ...(input.policyOnly ? { policyOnly: true } : {}),
            kind: "dynamic",
          });
          await store.putDynamicGroupRule({
            workspaceId: context.workspace,
            groupId,
            rule,
            expression,
            memberCount: 0,
            updatedAt: timestamp,
            updatedBy: context.actor.id,
          });
          const synced = await syncDynamicGroups(store, context.workspace, timestamp);
          const mine = synced.find((s) => s.id === groupId);
          await events?.publish(context, dynamicGroupEvents.changed.type, {
            groupId,
            action: "created",
            expression,
            memberCount: mine?.memberCount ?? 0,
            added: mine?.added ?? 0,
            removed: mine?.removed ?? 0,
          }, { subject: groupId });
          return buildDetail(store, context.workspace, groupId);
        });
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.group", id: groupId },
          groupChange: { groupId, groupName: name, action: "create" },
        });
        adminPrivileges?.invalidate(context.workspace);
        return detail;
      },
    },
    {
      definition: dynamicGroupCapabilities.get,
      run: async (rawInput, context) => {
        requireAdmin(context);
        const { id } = rawInput as { id: string };
        return buildDetail(repository, context.workspace, id);
      },
    },
    {
      definition: dynamicGroupCapabilities.update,
      run: async (rawInput, context) => {
        requireAdmin(context);
        const input = rawInput as {
          id: string;
          name?: string;
          email?: string | null;
          description?: string | null;
          rule?: DynamicGroupRule;
          expression?: string;
        };
        const timestamp = now();
        const detail = await repository.atomically(async (store) => {
          const existing = await store.group(context.workspace, input.id);
          if (!existing || existing.kind !== "dynamic") {
            throw new WorkspaceError("not_found", "There is no such dynamic group in this organization.");
          }
          const existingRule = await store.dynamicGroupRule(context.workspace, input.id);
          if (!existingRule) {
            throw new WorkspaceError("not_found", "Dynamic group rule not found.");
          }
          const locks = await transitiveGroupExceptions(store, context.workspace, input.id);
          const isFullAdmin = isUnrestrictedOrgAdmin(context) || Boolean(await adminPrivileges?.withStore(store).isUnrestrictedAdmin(context));
          if (locks.length > 0 && !isFullAdmin) {
            throw new WorkspaceError(
              "forbidden",
              `This dynamic group carries IT policy exceptions (${locks.join(", ")}) and its rule can only be changed by an unrestricted organization administrator.`,
            );
          }

          const nextName = input.name !== undefined ? input.name.trim() : existing.name;
          if (!nextName) throw new WorkspaceError("invalid_input", "A dynamic group name is required.");
          const nextEmail = input.email === undefined
            ? existing.email
            : input.email === null || !input.email.trim()
              ? undefined
              : input.email.trim().toLowerCase();
          if (existing.policyOnly && nextEmail) throw new WorkspaceError("invalid_input", "Policy groups have no address.");
          if (nextEmail && !EMAIL.test(nextEmail)) {
            throw new WorkspaceError("invalid_input", "A group's address has to be an email address.");
          }
          if (nextEmail && nextEmail !== existing.email?.toLowerCase()) {
            const taken = await store.groupByEmail(context.workspace, nextEmail);
            if (taken && taken.id !== existing.id) {
              throw new WorkspaceError("conflict", "Another group in this organization already uses that email address.");
            }
          }
          const nextDescription = input.description === undefined
            ? existing.description
            : input.description === null || !input.description.trim()
              ? undefined
              : input.description.trim();

          const hasRuleUpdate = input.rule !== undefined || input.expression !== undefined;
          const resolved = hasRuleUpdate
            ? resolveRuleInput(input)
            : { rule: existingRule.rule, expression: existingRule.expression };

          if (hasRuleUpdate) {
            await assertRuleAttributesNotSelfEditable(store, context.workspace, resolved.rule);
            await assertNoMemberOfCycles(store, context.workspace, resolved.rule, existing.id);
          }

          await store.putGroup({
            id: existing.id,
            workspace: context.workspace,
            name: nextName,
            ...(nextEmail ? { email: nextEmail } : {}),
            ...(nextDescription ? { description: nextDescription } : {}),
            ...(existing.policyOnly ? { policyOnly: true } : {}),
            createdAt: existing.createdAt,
            kind: "dynamic",
          });
          if (hasRuleUpdate) {
            await store.putDynamicGroupRule({
              workspaceId: context.workspace,
              groupId: existing.id,
              rule: resolved.rule,
              expression: resolved.expression,
              lastEvaluatedAt: existingRule.lastEvaluatedAt,
              memberCount: existingRule.memberCount,
              updatedAt: timestamp,
              updatedBy: context.actor.id,
            });
          }
          const synced = await syncDynamicGroups(store, context.workspace, timestamp);
          const mine = synced.find((s) => s.id === existing.id);
          await events?.publish(context, dynamicGroupEvents.changed.type, {
            groupId: existing.id,
            action: "updated",
            expression: resolved.expression,
            memberCount: mine?.memberCount ?? existing.memberCount,
            added: mine?.added ?? 0,
            removed: mine?.removed ?? 0,
          }, { subject: existing.id });
          return buildDetail(store, context.workspace, existing.id);
        });
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.group", id: input.id },
          groupChange: { groupId: input.id, groupName: detail.name, action: "update" },
        });
        adminPrivileges?.invalidate(context.workspace);
        return detail;
      },
    },
    {
      definition: dynamicGroupCapabilities.preview,
      run: async (rawInput, context) => {
        requireAdmin(context);
        const input = rawInput as { rule?: DynamicGroupRule; expression?: string; excludeGroupId?: string };
        const { rule, expression } = resolveRuleInput(input);
        await assertRuleAttributesNotSelfEditable(repository, context.workspace, rule);
        await assertNoMemberOfCycles(repository, context.workspace, rule, input.excludeGroupId);
        const members = await evaluateCandidateRule(repository, context.workspace, rule, input.excludeGroupId);
        return {
          rule,
          expression,
          matchCount: members.length,
          members,
        };
      },
    },
    {
      definition: dynamicGroupCapabilities.recompute,
      run: async (rawInput, context) => {
        requireAdmin(context);
        const { id } = rawInput as { id?: string };
        const timestamp = now();
        const groups = await repository.atomically(async (store) => {
          if (id) {
            const found = await store.group(context.workspace, id);
            if (!found || found.kind !== "dynamic") {
              throw new WorkspaceError("not_found", "There is no such dynamic group in this organization.");
            }
          }
          const synced = await syncDynamicGroups(store, context.workspace, timestamp, id ? { onlyGroupId: id } : undefined);
          for (const item of synced) {
            if (item.added > 0 || item.removed > 0) {
              await events?.publish(context, dynamicGroupEvents.changed.type, {
                groupId: item.id,
                action: "recomputed",
                memberCount: item.memberCount,
                added: item.added,
                removed: item.removed,
              }, { subject: item.id });
            }
          }
          return synced;
        });
        adminPrivileges?.invalidate(context.workspace);
        return { recomputed: groups.length, groups };
      },
    },
    {
      definition: dynamicGroupCapabilities.customAttributeSet,
      run: async (rawInput, context) => {
        const input = rawInput as { userId: string; attributes: Record<string, DynamicGroupScalar | null> };
        const timestamp = now();
        const entries = Object.entries(input.attributes ?? {});
        if (entries.length === 0) {
          throw new WorkspaceError("invalid_input", "Provide at least one custom attribute to set or clear.");
        }
        for (const [rawKey, rawVal] of entries) {
          const key = rawKey.trim().toLowerCase();
          if (!DYNAMIC_GROUP_CUSTOM_KEY_PATTERN.test(key) || RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(key)) {
            throw new WorkspaceError("invalid_input", `Invalid custom attribute key "${rawKey}". Use 2 to 48 lower-case letters, digits, or underscores starting with a letter, and avoid reserved JavaScript property names.`);
          }
          if (rawVal !== null) {
            if (typeof rawVal === "string" && rawVal.length > DYNAMIC_GROUP_MAX_VALUE_LENGTH) {
              throw new WorkspaceError("invalid_input", `Custom attribute "${key}" exceeds maximum length of ${DYNAMIC_GROUP_MAX_VALUE_LENGTH} characters.`);
            }
            if (typeof rawVal === "number" && !Number.isFinite(rawVal)) {
              throw new WorkspaceError("invalid_input", `Custom attribute "${key}" must be a finite number.`);
            }
          }
        }
        const saved = await repository.atomically(async (store) => {
          const member = await store.member(context.workspace, input.userId);
          if (!member) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
          await requireOrgOrMemberAdmin(
            store, context, input.userId, "people.manage",
            "Only organization administrators or department administrators with people.manage over this member's primary department can manage custom attributes.",
          );
          for (const [rawKey, rawVal] of entries) {
            const key = rawKey.trim().toLowerCase();
            if (rawVal === null || rawVal === "") {
              await store.removeMemberCustomAttribute(context.workspace, input.userId, key);
            } else {
              await store.putMemberCustomAttribute({
                workspaceId: context.workspace,
                userId: input.userId,
                key,
                value: typeof rawVal === "string" ? rawVal.trim() : rawVal,
                updatedAt: timestamp,
                updatedBy: context.actor.id,
              });
            }
          }
          await syncDynamicGroups(store, context.workspace, timestamp);
          await events?.publish(context, "organization.member.changed", { userId: input.userId }, { subject: input.userId });
          return store.memberCustomAttributes(context.workspace, input.userId);
        });
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.member", id: input.userId },
          profileChange: {
            targetUserId: input.userId,
            changeKind: "profile",
            fields: entries.map(([k]) => `custom.${k.trim().toLowerCase()}`),
            source: "admin",
          },
        });
        return {
          userId: input.userId,
          attributes: saved.map(({ userId, key, value, updatedAt, updatedBy }) => ({ userId, key, value, updatedAt, updatedBy })),
        };
      },
    },
    {
      definition: dynamicGroupCapabilities.customAttributeList,
      run: async (rawInput, context) => {
        requireAdmin(context);
        const { userId } = rawInput as { userId?: string };
        const attributes = await repository.memberCustomAttributes(context.workspace, userId);
        return {
          attributes: attributes.map(({ userId: uid, key, value, updatedAt, updatedBy }) => ({ userId: uid, key, value, updatedAt, updatedBy })),
        };
      },
    },
  ];

  return { capabilities };
}
