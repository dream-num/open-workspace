import {
  DEFAULT_LEARNING_EMPLOYEE_NOTICE,
  type LearningCapturePolicy,
  type LearningPolicyScope,
} from "@open-workspace/core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";

export interface DeptNodeInfo {
  id: string;
  parentId?: string | null;
  name?: string;
  displayPath?: string;
}

/**
 * Resolves effective structure/content capture policy for `(deptChainRootToLeaf, app)` using
 * exact root-to-leaf layer precedence:
 *   org '*' -> org <app> -> chain[0] '*' -> chain[0] <app> -> ... -> chain[n-1] '*' -> chain[n-1] <app>.
 */
export function resolveLayeredCapturePolicy(
  policies: readonly LearningCapturePolicy[],
  deptChainRootToLeaf: readonly string[],
  app: string,
): { structureCapture: boolean; contentCapture: boolean; employeeNotice: string } {
  let structureCapture = true;
  let contentCapture = false;
  let employeeNotice = DEFAULT_LEARNING_EMPLOYEE_NOTICE;

  const apply = (scopeType: LearningPolicyScope, scopeId: string, appKey: string) => {
    const match = policies.find((p) => p.scopeType === scopeType && p.scopeId === scopeId && p.app === appKey);
    if (!match) return;
    structureCapture = match.structureCapture;
    contentCapture = match.contentCapture;
    if (match.employeeNotice?.trim()) employeeNotice = match.employeeNotice.trim();
  };

  apply("organization", "", "*");
  if (app !== "*") apply("organization", "", app);
  for (const deptId of deptChainRootToLeaf) {
    apply("department", deptId, "*");
    if (app !== "*") apply("department", deptId, app);
  }

  return { structureCapture, contentCapture, employeeNotice };
}

/**
 * Resolves effective capture switches and enabled apps for a person's root-to-leaf department chain.
 * Properly removes `"*"` or specific apps when a deeper department overrides `contentCapture` to `false`.
 */
export function resolveEffectiveMemberCaptureSwitches(
  policies: readonly LearningCapturePolicy[],
  deptChainRootToLeaf: readonly string[],
): {
  structureCapture: boolean;
  contentCapture: boolean;
  contentEnabledApps: string[];
  employeeNotice: string;
} {
  const chainSet = new Set(deptChainRootToLeaf);
  const applicable = policies.filter(
    (p) => p.scopeType === "organization" || (p.scopeType === "department" && chainSet.has(p.scopeId)),
  );
  const base = resolveLayeredCapturePolicy(applicable, deptChainRootToLeaf, "*");
  const specificApps = [...new Set(applicable.map((p) => p.app).filter((a) => a !== "*"))].sort();
  const enabledApps: string[] = [];
  if (base.contentCapture) enabledApps.push("*");
  for (const app of specificApps) {
    if (resolveLayeredCapturePolicy(applicable, deptChainRootToLeaf, app).contentCapture) {
      enabledApps.push(app);
    }
  }
  const contentEnabledApps = enabledApps.sort();
  return {
    structureCapture: base.structureCapture,
    contentCapture: base.contentCapture || contentEnabledApps.length > 0,
    contentEnabledApps,
    employeeNotice: base.employeeNotice,
  };
}

/** Walks `parentId` links to build a cycle-safe root-to-leaf ancestor chain `[root, ..., deptId]`. */
export function departmentAncestorChain(allDepts: readonly DeptNodeInfo[], deptId: string | undefined): string[] {
  if (!deptId) return [];
  const byId = new Map(allDepts.map((d) => [d.id, d]));
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = deptId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    const node = byId.get(cur);
    cur = node?.parentId ?? undefined;
  }
  return chain.reverse();
}

/** A task needs only its own policy path. Older directories can still resolve an explicit department from the tree. */
export async function bindingDepartmentChain(
  memberships: Pick<Memberships, "departmentChain" | "listDepartments"> | undefined,
  workspace: string,
  department: string | undefined,
  user: string | undefined,
): Promise<string[]> {
  if (!department) {
    if (!user || !memberships?.departmentChain) return [];
    return memberships.departmentChain(workspace, { user }).catch(() => []);
  }
  if (memberships?.departmentChain) {
    const chain = await memberships.departmentChain(workspace, { department }).catch(() => undefined);
    if (chain) return chain;
  }
  const tree = await memberships?.listDepartments?.(workspace).catch(() => []);
  return departmentAncestorChain(tree ?? [], department);
}

/** Expands `deptId` to include itself plus all active descendant sub-departments (by both `parentId` and `displayPath`). */
export function departmentSubtreeIds(allDepts: readonly DeptNodeInfo[], deptId: string): Set<string> {
  const ids = new Set<string>([deptId]);
  const byParent = new Map<string, string[]>();
  for (const d of allDepts) {
    if (!d.parentId) continue;
    const list = byParent.get(d.parentId) ?? [];
    list.push(d.id);
    byParent.set(d.parentId, list);
  }
  const queue = [deptId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of byParent.get(cur) ?? []) {
      if (!ids.has(childId)) {
        ids.add(childId);
        queue.push(childId);
      }
    }
  }
  const target = allDepts.find((d) => d.id === deptId);
  if (target?.displayPath) {
    const prefix = `${target.displayPath}/`;
    for (const d of allDepts) {
      if (d.displayPath && d.displayPath.startsWith(prefix)) ids.add(d.id);
    }
  }
  return ids;
}
