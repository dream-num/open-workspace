import { moduleMessages } from "@open-workspace/server-core/localization";
import type { LocalizationContext } from "@open-workspace/core/localization";
import { starterChain, starterSchema } from "@open-workspace/core/approval-starters";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import {
  convertCurrencyAmount,
  flattenChainNodes,
  normalizeSpecialCases,
  validateAndComputeFormValues,
  type ApprovalChainSpec,
  type ApprovalFormSchema,
  type ApprovalResolvedStepPreview,
  type ApprovalRoutePreview,
  type ApprovalSpecialCasesConfig,
  type ApprovalStepSpec,
  type ApprovalTargetSpec,
  type DepartmentRouteOverride,
} from "@open-workspace/core/approvals";
import type { CalendarOooPort } from "@open-workspace/server-core/approvals";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import type { ApprovalsRepository, StoredApprovalTemplate, StoredApprovalTemplateVersion } from "./repository.ts";

/*
 * Approval chain resolution engine (BP55 Step 2; Part B.3 & B.3a):
 * - Per-department route override resolution (direct > nearest ancestor with includeDescendants > root).
 * - Server-side form validation and line-item total computation.
 * - Nested conditional branching with default branch.
 * - All 4 chain termination rules:
 *     1. `levels` (managers up to N levels)
 *     2. `until_title_or_role` (up manager chain until department head, title, or org role)
 *     3. `until_department_level` (each department head up to target tree depth)
 *     4. `until_approval_limit` (DoA matrix via manager chain or ORGANIZATION_ROLES holders)
 * - All 6 special cases:
 *     1. Approver is submitter (skip or escalate; NEVER self-approve)
 *     2. Duplicate approver (auto-pass flag & runtime auto-pass)
 *     3. No approver found (escalate department tree, route to template admins, or stop with actionable reason)
 *     4. Timeouts (24h reminder / 72h escalation published SLA defaults)
 *     5. Away delegates (configured away window + optional Calendar OOO, stamped "on behalf of")
 *     6. Separation of duties (BP57B conflicting role pairs + submitter vs any approver)
 */

const routeMessages = moduleMessages(english, { "zh-CN": chinese });

export interface ChainResolveDependencies {
  localization?: LocalizationContext;
  templateSlug?: string;
  repository: ApprovalsRepository;
  memberships?: Memberships;
  orgRoles?: () => OrganizationRolesPort | undefined;
  calendarOoo?: () => CalendarOooPort | undefined;
  now?: () => number;
}

export interface EffectiveTemplateRules {
  templateId: string;
  templateVersion: number;
  templateName: string;
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases: ApprovalSpecialCasesConfig;
  appliedOverrideDepartmentId?: string;
  templateAdminIds: string[];
}

export function resolveEffectiveTemplateConfig(
  template: Pick<StoredApprovalTemplate, "id" | "name" | "activeVersion" | "formSchema" | "chainSpec" | "specialCases" | "departmentOverrides" | "templateAdminIds">,
  versionSnapshot: StoredApprovalTemplateVersion | undefined,
  departmentChain: string[],
): EffectiveTemplateRules {
  const name = versionSnapshot?.name ?? template.name;
  const formSchema = versionSnapshot?.formSchema ?? template.formSchema;
  const baseChain = versionSnapshot?.chainSpec ?? template.chainSpec;
  const baseSpecial = normalizeSpecialCases(versionSnapshot?.specialCases ?? template.specialCases);
  const overrides: DepartmentRouteOverride[] = versionSnapshot?.departmentOverrides ?? template.departmentOverrides ?? [];

  // departmentChain is ordered root -> leaf; check leaf-most (most specific) first.
  let matched: DepartmentRouteOverride | undefined;
  if (departmentChain.length > 0 && overrides.length > 0) {
    const leafId = departmentChain[departmentChain.length - 1];
    matched = overrides.find((o) => o.departmentId === leafId);
    if (!matched) {
      for (let i = departmentChain.length - 2; i >= 0; i--) {
        const ancestorId = departmentChain[i];
        const candidate = overrides.find((o) => o.departmentId === ancestorId && o.includeDescendants);
        if (candidate) {
          matched = candidate;
          break;
        }
      }
    }
  }

  const chainSpec: ApprovalChainSpec = matched?.chainSpec
    ? {
        ...matched.chainSpec,
        copyToUserIds: matched.copyToUserIds ?? matched.chainSpec.copyToUserIds ?? baseChain.copyToUserIds,
        copyToRoleIds: matched.chainSpec.copyToRoleIds ?? baseChain.copyToRoleIds,
      }
    : matched?.copyToUserIds
      ? { ...baseChain, copyToUserIds: matched.copyToUserIds }
      : baseChain;

  const specialCases = matched?.specialCases
    ? normalizeSpecialCases({ ...baseSpecial, ...matched.specialCases, timeouts: matched.specialCases.timeouts ?? baseSpecial.timeouts })
    : baseSpecial;

  return {
    templateId: template.id,
    templateVersion: versionSnapshot?.versionNumber ?? template.activeVersion,
    templateName: name,
    formSchema,
    chainSpec,
    specialCases,
    ...(matched ? { appliedOverrideDepartmentId: matched.departmentId } : {}),
    templateAdminIds: template.templateAdminIds,
  };
}

interface CandidateApprover {
  userId: string;
  roleId?: string;
  roleName?: string;
  approvalLimit?: { amount: number; currency: string };
  delegatedFromUserId?: string;
}

interface RawExpandedStep {
  stepSpecId: string;
  baseStepSpecId: string;
  label: string;
  mode: ApprovalStepSpec["mode"];
  target: ApprovalTargetSpec;
  candidates: CandidateApprover[];
  notes: string[];
}

export async function resolveApprovalChain(
  deps: ChainResolveDependencies,
  workspaceId: string,
  requesterId: string,
  rules: EffectiveTemplateRules,
  rawFormValues: Record<string, unknown>,
): Promise<ApprovalRoutePreview> {
  const t = await routeMessages(deps);
  const locale = deps.localization?.uiLocale;
  const slug = deps.templateSlug ?? "";
  const now = deps.now?.() ?? Date.now();
  const { repository, memberships } = deps;
  const orgRoles = deps.orgRoles?.();
  const calendarOoo = deps.calendarOoo?.();

  const warnings: string[] = [];
  const blockingErrors: string[] = [];

  // 1. Validate & server-compute form values (including line item totals).
  const schema = starterSchema(slug, rules.formSchema, locale);
  const validated = validateAndComputeFormValues(schema, rawFormValues, locale);
  for (const err of validated.errors) blockingErrors.push(err);
  const amount = validated.amount;
  const currency = validated.currency ?? rules.formSchema.defaultCurrency ?? "USD";

  // 2. Load requester directory context (department chain, profile, title, cost center).
  const deptChain = memberships?.departmentChain
    ? await memberships.departmentChain(workspaceId, { user: requesterId }).catch(() => [])
    : [];
  const primaryDeptId = deptChain.length > 0 ? deptChain[deptChain.length - 1] : null;
  const requesterProfiles = memberships?.memberProfiles
    ? await memberships.memberProfiles(workspaceId, [requesterId]).catch(() => new Map())
    : new Map();
  const requesterProfile = requesterProfiles.get(requesterId);

  const contextData: Record<string, unknown> = {
    $requesterId: requesterId,
    "$requester.userId": requesterId,
    "$requester.departmentId": primaryDeptId ?? "",
    "$requester.departmentPath": deptChain.join("/"),
    "$requester.title": requesterProfile?.title ?? "",
    "$requester.costCenter": requesterProfile?.costCenter ?? "",
    amount: amount ?? 0,
    currency,
  };

  // 3. Flatten nested conditional branches with default branch fallback.
  const chain = starterChain(slug, rules.chainSpec, locale);
  const activeSpecs = flattenChainNodes(chain.nodes, validated.values, contextData);

  // Helper: fetch active non-guest member check & directory profile cache
  const profileCache = new Map<string, {
    userId: string;
    name: string;
    email?: string;
    title?: string;
    managerId?: string | null;
    primaryDepartmentId?: string | null;
    costCenter?: string;
  }>();
  const loadProfiles = async (ids: string[]) => {
    const missing = [...new Set(ids.filter((id) => id && !profileCache.has(id)))];
    if (!missing.length) return;
    if (memberships?.memberProfiles) {
      const found = await memberships.memberProfiles(workspaceId, missing).catch(() => new Map());
      for (const [id, profile] of found) profileCache.set(id, profile);
    }
    const stillMissing = missing.filter((id) => !profileCache.has(id));
    if (stillMissing.length && memberships) {
      const people = await memberships.people(workspaceId, stillMissing).catch(() => []);
      for (const p of people) {
        profileCache.set(p.id, { userId: p.id, name: p.name, ...(p.email ? { email: p.email } : {}) });
      }
    }
  };
  const managerOf = async (userId: string): Promise<string | undefined> => {
    if (!memberships?.managerOf) return undefined;
    const mgr = await memberships.managerOf(workspaceId, userId).catch(() => undefined);
    if (!mgr) return undefined;
    const valid = await activeNonGuest([mgr]);
    return valid[0];
  };
  const deptHeadsOf = async (deptId: string): Promise<string[]> => {
    if (!memberships?.departmentHeadsOf) return [];
    return memberships.departmentHeadsOf(workspaceId, deptId).catch(() => []);
  };
  const activeNonGuest = async (userIds: string[]): Promise<string[]> => {
    const unique = [...new Set(userIds.filter(Boolean))];
    if (!unique.length || !memberships?.roles) return unique;
    const roles = await memberships.roles(workspaceId, unique).catch(() => new Map());
    return unique.filter((uid) => {
      const role = roles.get(uid);
      return role !== undefined && role !== "guest";
    });
  };
  const isDeptHeadAnywhere = async (userId: string): Promise<boolean> => {
    for (let i = deptChain.length - 1; i >= 0; i--) {
      const heads = await deptHeadsOf(deptChain[i]);
      if (heads.includes(userId)) return true;
    }
    return false;
  };

  // Preload all org roles once when available for DoA & SoD checks.
  const allOrgRoles = orgRoles ? await orgRoles.listRoles(workspaceId).catch(() => []) : [];
  const roleById = new Map(allOrgRoles.map((r) => [r.id, r]));

  /** Finds the highest effective approval limit (converted to target currency) held by `userId` in `primaryDeptId`. */
  const bestApprovalLimitForUser = async (
    userId: string,
    targetCurrency: string,
    exchangeRates?: Record<string, number>,
    unconvertibleCurrencies?: Set<string>,
  ): Promise<{ roleId: string; roleName: string; approvalLimit: { amount: number; currency: string }; converted: number } | undefined> => {
    if (!orgRoles) return undefined;
    const heldIds = await orgRoles.rolesHeldBy(workspaceId, userId).catch(() => []);
    let best: { roleId: string; roleName: string; approvalLimit: { amount: number; currency: string }; converted: number } | undefined;
    for (const rid of heldIds) {
      const role = roleById.get(rid);
      if (!role?.approvalLimit) continue;
      // Verify the user holds this role for the submitter's department (or root).
      const effectiveHere = await orgRoles.holdsRole(workspaceId, userId, rid, primaryDeptId).catch(() => false);
      if (!effectiveHere) continue;
      const converted = convertCurrencyAmount(role.approvalLimit.amount, role.approvalLimit.currency, targetCurrency, exchangeRates);
      if (converted === undefined) {
        unconvertibleCurrencies?.add(role.approvalLimit.currency.trim().toUpperCase());
        continue;
      }
      if (!best || converted > best.converted) {
        best = { roleId: role.id, roleName: role.name, approvalLimit: role.approvalLimit, converted };
      }
    }
    return best;
  };

  // 4. Expand each step spec into 1 or more raw steps (manager_chain / department_level / DoA can expand into multiple sequential steps!).
  const rawSteps: RawExpandedStep[] = [];

  for (const spec of activeSpecs) {
    const target = spec.target;
    if (target.kind === "users") {
      const valid = await activeNonGuest(target.userIds);
      rawSteps.push({
        stepSpecId: spec.id,
        baseStepSpecId: spec.id,
        label: spec.label,
        mode: spec.mode,
        target,
        candidates: valid.map((userId) => ({ userId })),
        notes: [],
      });
    } else if (target.kind === "group") {
      const members = memberships?.groupMemberUsers && !(await memberships.groupInfo?.(workspaceId, target.groupId))?.policyOnly
        ? await memberships.groupMemberUsers(workspaceId, target.groupId).catch(() => [])
        : [];
      const valid = await activeNonGuest(members);
      rawSteps.push({
        stepSpecId: spec.id,
        baseStepSpecId: spec.id,
        label: spec.label,
        mode: spec.mode,
        target,
        candidates: valid.map((userId) => ({ userId })),
        notes: [],
      });
    } else if (target.kind === "manager") {
      const levels = Math.max(1, target.level ?? 1);
      let current: string | undefined = requesterId;
      const visited = new Set<string>([requesterId]);
      for (let i = 0; i < levels && current; i++) {
        const next = await managerOf(current);
        if (!next || visited.has(next)) { current = undefined; break; }
        visited.add(next);
        current = next;
      }
      rawSteps.push({
        stepSpecId: spec.id,
        baseStepSpecId: spec.id,
        label: spec.label,
        mode: spec.mode,
        target,
        candidates: current ? [{ userId: current }] : [],
        notes: [],
      });
    } else if (target.kind === "organization_head") {
      const heads = await activeNonGuest(await memberships?.organizationHeadsOf?.(workspaceId) ?? []);
      rawSteps.push({
        stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target,
        candidates: heads.map(userId => ({ userId })), notes: [],
      });
    } else if (target.kind === "department_head") {
      const targetDeptId = target.departmentId ?? primaryDeptId;
      if (target.walkToDepth !== undefined && deptChain.length > 0) {
        const stopIdx = Math.max(0, Math.min(target.walkToDepth, deptChain.length - 1));
        for (let idx = deptChain.length - 1; idx >= stopIdx; idx--) {
          const deptId = deptChain[idx];
          const heads = await activeNonGuest(await deptHeadsOf(deptId));
          rawSteps.push({
            stepSpecId: `${spec.id}:dept:${idx}`,
            baseStepSpecId: spec.id,
            label: t("approvals.route.level", { step: spec.label, level: idx + 1 }),
            mode: spec.mode,
            target: { kind: "department_head", departmentId: deptId },
            candidates: heads.map((userId) => ({ userId })),
            notes: [],
          });
        }
      } else {
        const heads = targetDeptId ? await activeNonGuest(await deptHeadsOf(targetDeptId)) : [];
        rawSteps.push({
          stepSpecId: spec.id,
          baseStepSpecId: spec.id,
          label: spec.label,
          mode: spec.mode,
          target,
          candidates: heads.map((userId) => ({ userId })),
          notes: [],
        });
      }
    } else if (target.kind === "template_admins") {
      const admins = await activeNonGuest(
        rules.templateAdminIds.length
          ? rules.templateAdminIds
          : (await memberships?.administrators?.(workspaceId).catch(() => []) ?? []),
      );
      rawSteps.push({
        stepSpecId: spec.id,
        baseStepSpecId: spec.id,
        label: spec.label,
        mode: spec.mode,
        target,
        candidates: admins.map((userId) => ({ userId })),
        notes: [],
      });
    } else if (target.kind === "role") {
      const stopRule = target.stopRule;
      if (stopRule?.kind === "until_approval_limit" || target.walkUntilLimit) {
        await expandDoaRoleChain(
          spec,
          stopRule?.kind === "until_approval_limit"
            ? stopRule
            : { kind: "until_approval_limit", source: "role_holders", roleId: target.roleId },
        );
      } else if (!orgRoles) {
        rawSteps.push({
          stepSpecId: spec.id,
          baseStepSpecId: spec.id,
          label: spec.label,
          mode: spec.mode,
          target,
          candidates: [],
          notes: [t("approvals.route.roles")],
        });
      } else {
        const resolved = await orgRoles.resolveHolders(workspaceId, target.roleId, primaryDeptId).catch(() => undefined);
        const holders = resolved ? await activeNonGuest(resolved.holders.map((h) => h.userId)) : [];
        rawSteps.push({
          stepSpecId: spec.id,
          baseStepSpecId: spec.id,
          label: spec.label,
          mode: spec.mode,
          target,
          candidates: holders.map((userId) => ({
            userId,
            roleId: resolved?.role.id ?? target.roleId,
            roleName: resolved?.role.name ?? target.roleName,
            ...(resolved?.approvalLimit ? { approvalLimit: resolved.approvalLimit } : {}),
          })),
          notes: resolved?.source === "inherited" && resolved.matchedDepartmentId ? [t("approvals.route.inherited", { department: resolved.matchedDepartmentId })] : [],
        });
      }
    } else if (target.kind === "manager_chain") {
      const stop = target.stopRule;
      if (stop.kind === "levels") {
        const maxLevels = Math.max(1, Math.min(stop.maxLevels, 10));
        let cur = requesterId;
        const visited = new Set<string>([requesterId]);
        let added = 0;
        for (let lvl = 1; lvl <= maxLevels; lvl++) {
          const mgr = await managerOf(cur);
          if (!mgr || visited.has(mgr)) break;
          visited.add(mgr);
          cur = mgr;
          added++;
          rawSteps.push({
            stepSpecId: `${spec.id}:lvl:${lvl}`,
            baseStepSpecId: spec.id,
            label: maxLevels === 1 ? spec.label : t("approvals.route.managerLevel", { step: spec.label, level: lvl }),
            mode: spec.mode,
            target: { kind: "manager", level: lvl },
            candidates: [{ userId: mgr }],
            notes: [],
          });
        }
        if (added === 0) {
          rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target, candidates: [], notes: [] });
        }
      } else if (stop.kind === "until_title_or_role") {
        const maxLevels = Math.max(1, Math.min(stop.maxLevels ?? 10, 15));
        let cur = requesterId;
        const visited = new Set<string>([requesterId]);
        let added = 0;
        let satisfied = false;
        for (let lvl = 1; lvl <= maxLevels; lvl++) {
          const mgr = await managerOf(cur);
          if (!mgr || visited.has(mgr)) break;
          visited.add(mgr);
          cur = mgr;
          await loadProfiles([mgr]);
          const prof = profileCache.get(mgr);
          const roleMatch = stop.roleId && orgRoles
            ? await orgRoles.holdsRole(workspaceId, mgr, stop.roleId, primaryDeptId).catch(() => false)
            : false;
          const titleMatch = Boolean(stop.title && prof?.title && prof.title.toLowerCase().includes(stop.title.toLowerCase()));
          const headMatch = stop.untilDepartmentHead ? await isDeptHeadAnywhere(mgr) : false;
          const matchedRole = roleMatch && stop.roleId ? roleById.get(stop.roleId) : undefined;
          added++;
          rawSteps.push({
            stepSpecId: `${spec.id}:until:${lvl}`,
            baseStepSpecId: spec.id,
            label: t("approvals.route.managerLevel", { step: spec.label, level: lvl }),
            mode: spec.mode,
            target: { kind: "manager", level: lvl },
            candidates: [{
              userId: mgr,
              ...(matchedRole ? { roleId: matchedRole.id, roleName: matchedRole.name } : {}),
            }],
            notes: titleMatch
              ? [t("approvals.route.title", { title: stop.title! })]
              : roleMatch
                ? [t("approvals.route.role", { role: matchedRole?.name ?? stop.roleId! })]
                : headMatch
                  ? [t("approvals.route.head")]
                  : [],
          });
          if (titleMatch || roleMatch || headMatch) {
            satisfied = true;
            break;
          }
        }
        if (added === 0) {
          rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target, candidates: [], notes: [] });
        } else if (!satisfied) {
          warnings.push(t("approvals.route.top", { step: spec.label }));
        }
      } else if (stop.kind === "until_department_level") {
        const startIdx = stop.includeSubmitterDepartment === false ? deptChain.length - 2 : deptChain.length - 1;
        const stopIdx = Math.max(0, Math.min(stop.targetDepth, Math.max(0, deptChain.length - 1)));
        let added = 0;
        for (let idx = startIdx; idx >= stopIdx; idx--) {
          const deptId = deptChain[idx];
          const heads = await activeNonGuest(await deptHeadsOf(deptId));
          added++;
          rawSteps.push({
            stepSpecId: `${spec.id}:dept:${idx}`,
            baseStepSpecId: spec.id,
            label: t("approvals.route.depth", { step: spec.label, level: idx }),
            mode: spec.mode,
            target: { kind: "department_head", departmentId: deptId },
            candidates: heads.map((userId) => ({ userId })),
            notes: [],
          });
        }
        if (added === 0) {
          rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target, candidates: [], notes: [] });
        }
      } else if (stop.kind === "until_approval_limit") {
        if (stop.source === "role_holders") {
          await expandDoaRoleChain(spec, stop);
        } else {
          // Walk up manager chain until first manager holds an approvalLimit >= amount (converted to DoA currency)!
          const maxLevels = Math.max(1, Math.min(stop.maxLevels ?? 10, 15));
          const actualCurrency = currency;
          const evalCurrency = stop.currency ?? actualCurrency;
          if (amount !== undefined && amount < 0) {
            blockingErrors.push(t("approvals.route.negative", { step: spec.label }));
            rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target, candidates: [], notes: [] });
            continue;
          }
          let reqAmount = 0;
          if (amount !== undefined) {
            const converted = convertCurrencyAmount(amount, actualCurrency, evalCurrency, stop.exchangeRates);
            if (converted === undefined) {
              blockingErrors.push(
                t("approvals.route.exchange", { step: spec.label, from: actualCurrency, to: evalCurrency }),
              );
              rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target, candidates: [], notes: [] });
              continue;
            }
            reqAmount = converted;
          }
          const unconvertible = new Set<string>();
          let cur = requesterId;
          const visited = new Set<string>([requesterId]);
          let added = 0;
          let authorityMet = false;

          for (let lvl = 1; lvl <= maxLevels; lvl++) {
            const mgr = await managerOf(cur);
            if (!mgr || visited.has(mgr)) break;
            visited.add(mgr);
            cur = mgr;
            const limitInfo = await bestApprovalLimitForUser(mgr, evalCurrency, stop.exchangeRates, unconvertible);
            added++;
            const covers = limitInfo !== undefined && limitInfo.converted >= reqAmount;
            rawSteps.push({
              stepSpecId: `${spec.id}:doa:${lvl}`,
              baseStepSpecId: spec.id,
              label: covers
                ? t("approvals.route.covered", { step: spec.label })
                : t("approvals.route.manager", { step: spec.label, level: lvl }),
              mode: spec.mode,
              target: { kind: "manager", level: lvl },
              candidates: [{
                userId: mgr,
                ...(limitInfo ? { roleId: limitInfo.roleId, roleName: limitInfo.roleName, approvalLimit: limitInfo.approvalLimit } : {}),
              }],
              notes: limitInfo
                ? [t("approvals.route.limit", { amount: limitInfo.approvalLimit.amount, currency: limitInfo.approvalLimit.currency, covers: covers ? "yes" : "no", required: reqAmount, unit: evalCurrency })]
                : [t("approvals.route.escalate", { required: reqAmount, unit: evalCurrency })],
            });
            if (covers || amount === undefined) {
              authorityMet = true;
              break;
            }
          }

          // If manager chain ran out without reaching sufficient authority, check if any org role holder covers it!
          if (!authorityMet && amount !== undefined && orgRoles) {
            const orderedRoles = selectRolesByLimit(stop.roleIds, stop.roleId, evalCurrency, stop.exchangeRates, unconvertible);
            const coveringRole = orderedRoles.find((r) => r.converted >= reqAmount);
            if (coveringRole) {
              const resolved = await orgRoles.resolveHolders(workspaceId, coveringRole.role.id, primaryDeptId).catch(() => undefined);
              const holders = resolved ? await activeNonGuest(resolved.holders.map((h) => h.userId)) : [];
              if (holders.length > 0) {
                added++;
                authorityMet = true;
                rawSteps.push({
                  stepSpecId: `${spec.id}:doa:role:${coveringRole.role.id}`,
                  baseStepSpecId: spec.id,
                  label: t("approvals.route.authority", { role: coveringRole.role.name }),
                  mode: spec.mode,
                  target: { kind: "role", roleId: coveringRole.role.id, roleName: coveringRole.role.name },
                  candidates: holders.map((userId) => ({
                    userId,
                    roleId: coveringRole.role.id,
                    roleName: coveringRole.role.name,
                    approvalLimit: coveringRole.role.approvalLimit!,
                  })),
                  notes: [t("approvals.route.roleCovers", { amount: coveringRole.role.approvalLimit!.amount, currency: coveringRole.role.approvalLimit!.currency, required: reqAmount, unit: evalCurrency })],
                });
              }
            }
          }

          if (amount !== undefined && !authorityMet && unconvertible.size > 0) {
            blockingErrors.push(
              t("approvals.route.compare", { step: spec.label, amount, from: actualCurrency, currencies: [...unconvertible].join(", ") }),
            );
          }

          if (added === 0) {
            rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target, candidates: [], notes: [] });
          } else if (!authorityMet && amount !== undefined) {
            warnings.push(t("approvals.route.noLimit", { required: reqAmount, unit: evalCurrency }));
          }
        }
      }
    }
  }

  function selectRolesByLimit(
    explicitRoleIds: string[] | undefined,
    startRoleId: string | undefined,
    targetCurrency: string,
    exchangeRates?: Record<string, number>,
    unconvertibleCurrencies?: Set<string>,
  ) {
    const baseList = explicitRoleIds?.length
      ? explicitRoleIds.map((id) => roleById.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r))
      : allOrgRoles.filter((r) => r.approvalLimit !== undefined);
    const withConverted = baseList
      .map((role) => {
        const converted = role.approvalLimit
          ? convertCurrencyAmount(role.approvalLimit.amount, role.approvalLimit.currency, targetCurrency, exchangeRates)
          : undefined;
        if (role.approvalLimit && converted === undefined) {
          unconvertibleCurrencies?.add(role.approvalLimit.currency.trim().toUpperCase());
        }
        return { role, converted: converted ?? -1 };
      })
      .filter((entry) => entry.converted >= 0)
      .sort((a, b) => a.converted - b.converted || a.role.name.localeCompare(b.role.name));
    if (startRoleId) {
      const idx = withConverted.findIndex((entry) => entry.role.id === startRoleId);
      if (idx > 0) return withConverted.slice(idx);
    }
    return withConverted;
  }

  async function expandDoaRoleChain(
    spec: ApprovalStepSpec,
    stop: Extract<import("@open-workspace/core/approvals").ApprovalChainStopRule, { kind: "until_approval_limit" }>,
  ) {
    const actualCurrency = currency;
    const evalCurrency = stop.currency ?? actualCurrency;
    if (amount !== undefined && amount < 0) {
      blockingErrors.push(t("approvals.route.negative", { step: spec.label }));
      rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target: spec.target, candidates: [], notes: [] });
      return;
    }
    let reqAmount = 0;
    if (amount !== undefined) {
      const converted = convertCurrencyAmount(amount, actualCurrency, evalCurrency, stop.exchangeRates);
      if (converted === undefined) {
        blockingErrors.push(
          t("approvals.route.exchange", { step: spec.label, from: actualCurrency, to: evalCurrency }),
        );
        rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target: spec.target, candidates: [], notes: [] });
        return;
      }
      reqAmount = converted;
    }
    if (!orgRoles) {
      rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target: spec.target, candidates: [], notes: [] });
      return;
    }
    const unconvertible = new Set<string>();
    const ordered = selectRolesByLimit(stop.roleIds, stop.roleId, evalCurrency, stop.exchangeRates, unconvertible);
    let added = 0;
    let authorityMet = false;
    for (const entry of ordered) {
      const resolved = await orgRoles.resolveHolders(workspaceId, entry.role.id, primaryDeptId).catch(() => undefined);
      const holders = resolved ? await activeNonGuest(resolved.holders.map((h) => h.userId)) : [];
      const covers = entry.converted >= reqAmount;
      if (holders.length > 0) {
        added++;
        rawSteps.push({
          stepSpecId: `${spec.id}:role:${entry.role.id}`,
          baseStepSpecId: spec.id,
          label: `${entry.role.name} (${entry.role.approvalLimit!.amount} ${entry.role.approvalLimit!.currency})`,
          mode: spec.mode,
          target: { kind: "role", roleId: entry.role.id, roleName: entry.role.name },
          candidates: holders.map((userId) => ({
            userId,
            roleId: entry.role.id,
            roleName: entry.role.name,
            approvalLimit: entry.role.approvalLimit!,
          })),
          notes: [t("approvals.route.roleLimit", { amount: entry.role.approvalLimit!.amount, currency: entry.role.approvalLimit!.currency })],
        });
      }
      if (covers) {
        authorityMet = holders.length > 0;
        if (authorityMet) break;
      }
    }
    if (amount !== undefined && !authorityMet && unconvertible.size > 0) {
      blockingErrors.push(
        t("approvals.route.compare", { step: spec.label, amount, from: actualCurrency, currencies: [...unconvertible].join(", ") }),
      );
    }
    if (added === 0) {
      rawSteps.push({ stepSpecId: spec.id, baseStepSpecId: spec.id, label: spec.label, mode: spec.mode, target: spec.target, candidates: [], notes: [] });
    } else if (!authorityMet && amount !== undefined) {
      warnings.push(t("approvals.route.noHolder", { required: reqAmount, unit: evalCurrency }));
    }
  }

  // 5. Apply ALL 6 Special Cases to each expanded step!
  const resolvedSteps: ApprovalResolvedStepPreview[] = [];
  const seenApproversInChain = new Set<string>();
  /** Tracks organization roleIds each user has filled (or holds on assigned steps) for BP57B SoD conflict checks. */
  const userRolesUsedInChain = new Map<string, Set<string>>();

  const hasSodConflict = async (userId: string, candidateRoleId?: string): Promise<string | undefined> => {
    if (!rules.specialCases.separationOfDuties.enforceRoleConflicts || !orgRoles) return undefined;
    const prevRoles = userRolesUsedInChain.get(userId);
    if (!prevRoles || prevRoles.size === 0) return undefined;
    const nextRoles = new Set<string>();
    if (candidateRoleId) nextRoles.add(candidateRoleId);
    for (const held of await orgRoles.rolesHeldBy(workspaceId, userId).catch(() => [])) nextRoles.add(held);
    for (const rA of prevRoles) {
      for (const rB of nextRoles) {
        if (rA === rB) continue;
        const conflict = await orgRoles.conflictsBetween(workspaceId, rA, rB).catch(() => undefined);
        if (conflict) {
          const nameA = roleById.get(rA)?.name ?? rA;
          const nameB = roleById.get(rB)?.name ?? rB;
          return t("approvals.route.separation", { first: nameA, second: nameB, reason: conflict.reason ? ` (${conflict.reason})` : "" });
        }
      }
    }
    return undefined;
  };

  /** Applies away delegate substitution (configured away window OR Calendar OOO with configured delegate). */
  const resolveAwayDelegate = async (candidate: CandidateApprover, notes: string[]): Promise<CandidateApprover> => {
    if (!rules.specialCases.awayDelegate.enabled) return candidate;
    const away = await repository.getAwayDelegate(workspaceId, candidate.userId);
    if (!away || !away.active || !away.delegateUserId || away.delegateUserId === candidate.userId) return candidate;
    const inWindow = now >= away.startsAt && now <= away.endsAt;
    let calendarAway = false;
    if (!inWindow && rules.specialCases.awayDelegate.checkCalendarOoo && calendarOoo) {
      const ooo = await calendarOoo.isOutOfOffice(workspaceId, candidate.userId, now).catch(() => ({ outOfOffice: false }));
      calendarAway = ooo.outOfOffice;
    }
    if (!inWindow && !calendarAway) return candidate;
    // Never delegate to the requester (submitter can never approve own request!).
    if (away.delegateUserId === requesterId) {
      warnings.push(t("approvals.route.away", { user: candidate.userId }));
      return candidate;
    }
    const valid = await activeNonGuest([away.delegateUserId]);
    if (!valid.length) return candidate;
    await loadProfiles([candidate.userId, away.delegateUserId]);
    const origName = profileCache.get(candidate.userId)?.name ?? candidate.userId;
    const delName = profileCache.get(away.delegateUserId)?.name ?? away.delegateUserId;
    notes.push(t("approvals.route.delegate", { delegate: delName, original: origName }));
    return {
      ...candidate,
      userId: away.delegateUserId,
      delegatedFromUserId: candidate.userId,
    };
  };

  /** Applies away-delegate substitution and SoD filtering to a candidate list (also excluding submitter). */
  const filterFallbackCandidates = async (
    rawCandidates: CandidateApprover[],
    notes: string[],
    stepLabel: string,
  ): Promise<CandidateApprover[]> => {
    const afterAway: CandidateApprover[] = [];
    const seen = new Set<string>();
    for (const c of rawCandidates) {
      if (c.userId === requesterId) continue;
      const substituted = await resolveAwayDelegate(c, notes);
      if (substituted.userId === requesterId) continue;
      if (!seen.has(substituted.userId)) {
        seen.add(substituted.userId);
        afterAway.push(substituted);
      }
    }
    const afterSod: CandidateApprover[] = [];
    for (const c of afterAway) {
      const sodProblem = await hasSodConflict(c.userId, c.roleId);
      if (sodProblem) {
        warnings.push(t("approvals.route.fallbackConflict", { step: stepLabel, user: c.userId, reason: sodProblem }));
        notes.push(t("approvals.route.excludedFallback", { reason: sodProblem }));
      } else {
        afterSod.push(c);
      }
    }
    return afterSod;
  };

  /** Escalates up the department tree or to template admins when no eligible approver exists. */
  const resolveNoApproverFallback = async (notes: string[], stepLabel: string): Promise<CandidateApprover[]> => {
    const mode = rules.specialCases.noApproverFound;
    if (mode === "stop_with_reason") return [];

    if (mode === "escalate_department_tree") {
      for (let i = deptChain.length - 1; i >= 0; i--) {
        const heads = (await activeNonGuest(await deptHeadsOf(deptChain[i]))).filter((uid) => uid !== requesterId);
        if (heads.length > 0) {
          const tierNotes: string[] = [];
          const eligible = await filterFallbackCandidates(heads.map((userId) => ({ userId })), tierNotes, stepLabel);
          if (eligible.length > 0) {
            notes.push(t("approvals.route.department", { department: deptChain[i] }), ...tierNotes);
            return eligible;
          }
        }
      }
      // Also check requester's active manager if not already tried
      const mgr = await managerOf(requesterId);
      if (mgr && mgr !== requesterId) {
        const tierNotes: string[] = [];
        const eligible = await filterFallbackCandidates([{ userId: mgr }], tierNotes, stepLabel);
        if (eligible.length > 0) {
          notes.push(t("approvals.route.supervisor"), ...tierNotes);
          return eligible;
        }
      }
    }

    // `route_to_template_admins` or secondary fallback after exhausting department tree
    const admins = (await activeNonGuest(
      rules.templateAdminIds.length
        ? rules.templateAdminIds
        : (await memberships?.administrators?.(workspaceId).catch(() => []) ?? []),
    )).filter((uid) => uid !== requesterId);
    if (admins.length > 0) {
      const tierNotes: string[] = [];
      const eligible = await filterFallbackCandidates(admins.map((userId) => ({ userId })), tierNotes, stepLabel);
      if (eligible.length > 0) {
        notes.push(t("approvals.route.admins"), ...tierNotes);
        return eligible;
      }
    }
    return [];
  };

  let stepOrder = 0;
  for (const raw of rawSteps) {
    const notes = [...raw.notes];
    let candidates: CandidateApprover[] = [];

    // Special Case 1: Approver is submitter (NEVER allow requesterId to approve their own request!)
    for (const c of raw.candidates) {
      if (c.userId === requesterId) {
        if (raw.target.kind !== "organization_head" && rules.specialCases.approverIsSubmitter === "escalate_next_level") {
          const nextMgr = await managerOf(requesterId);
          if (nextMgr && nextMgr !== requesterId) {
            candidates.push({ userId: nextMgr });
            notes.push(t("approvals.route.selfEscalated"));
          } else {
            notes.push(t("approvals.route.selfRemoved"));
          }
        } else {
          notes.push(t("approvals.route.selfSkipped"));
        }
      } else {
        candidates.push(c);
      }
    }

    // Deduplicate candidates by userId inside the same step
    const deduped: CandidateApprover[] = [];
    const stepSeen = new Set<string>();
    for (const c of candidates) {
      if (stepSeen.has(c.userId)) continue;
      stepSeen.add(c.userId);
      deduped.push(c);
    }
    candidates = deduped;

    // Special Case 5: Away delegate substitution
    const afterAway: CandidateApprover[] = [];
    const awaySeen = new Set<string>();
    for (const c of candidates) {
      const substituted = await resolveAwayDelegate(c, notes);
      if (!awaySeen.has(substituted.userId)) {
        awaySeen.add(substituted.userId);
        afterAway.push(substituted);
      }
    }
    candidates = afterAway;

    // Special Case 6: Separation of Duties (BP57B conflicting role pairs across steps)
    const afterSod: CandidateApprover[] = [];
    for (const c of candidates) {
      const sodProblem = await hasSodConflict(c.userId, c.roleId);
      if (sodProblem) {
        warnings.push(t("approvals.route.conflict", { step: raw.label, user: c.userId, reason: sodProblem }));
        notes.push(t("approvals.route.excluded", { reason: sodProblem }));
      } else {
        afterSod.push(c);
      }
    }
    candidates = afterSod;

    // Special Case 3: No approver found
    let skippedReason: string | undefined;
    if (candidates.length === 0) {
      // Missing business signatories must never silently route a request to technical administrators.
      if (raw.target.kind === "organization_head") {
        blockingErrors.push(t("approvals.route.missing", { step: raw.label }));
      } else if (raw.candidates.some((c) => c.userId === requesterId) && rules.specialCases.approverIsSubmitter === "skip") {
        skippedReason = t("approvals.route.skipped");
      } else if (rules.specialCases.noApproverFound === "stop_with_reason") {
        blockingErrors.push(
          t("approvals.route.missing", { step: raw.label }),
        );
      } else {
        const fallback = await resolveNoApproverFallback(notes, raw.label);
        if (fallback.length > 0) {
          candidates = fallback;
          warnings.push(t("approvals.route.fallback", { step: raw.label }));
        } else {
          blockingErrors.push(
            t("approvals.route.unresolved", { step: raw.label }),
          );
        }
      }
    }

    // Load display names for all resolved approvers and original approvers
    const idsToLoad = candidates.flatMap((c) => [c.userId, ...(c.delegatedFromUserId ? [c.delegatedFromUserId] : [])]);
    await loadProfiles(idsToLoad);

    // Special Case 2: Duplicate approver auto-pass detection
    const autoPassCandidate =
      !skippedReason &&
      candidates.length > 0 &&
      rules.specialCases.duplicateApprover === "auto_pass" &&
      (raw.mode === "any_one"
        ? candidates.some((c) => seenApproversInChain.has(c.userId))
        : candidates.every((c) => seenApproversInChain.has(c.userId)));

    if (autoPassCandidate) {
      notes.push(t("approvals.route.duplicate"));
    }

    // Record seen approvers & their roles for subsequent steps
    if (!skippedReason) {
      for (const c of candidates) {
        seenApproversInChain.add(c.userId);
        const set = userRolesUsedInChain.get(c.userId) ?? new Set<string>();
        if (c.roleId) set.add(c.roleId);
        else if (orgRoles) {
          for (const held of await orgRoles.rolesHeldBy(workspaceId, c.userId).catch(() => [])) set.add(held);
        }
        userRolesUsedInChain.set(c.userId, set);
      }
    }

    resolvedSteps.push({
      stepOrder: stepOrder++,
      stepSpecId: raw.stepSpecId,
      baseStepSpecId: raw.baseStepSpecId,
      label: raw.label,
      mode: raw.mode,
      target: raw.target,
      approvers: candidates.map((c) => {
        const prof = profileCache.get(c.userId);
        const origProf = c.delegatedFromUserId ? profileCache.get(c.delegatedFromUserId) : undefined;
        return {
          userId: c.userId,
          name: prof?.name ?? c.userId,
          ...(prof?.email ? { email: prof.email } : {}),
          ...(c.roleId ? { roleId: c.roleId } : {}),
          ...(c.roleName ? { roleName: c.roleName } : {}),
          ...(c.approvalLimit ? { approvalLimit: c.approvalLimit } : {}),
          ...(c.delegatedFromUserId ? { delegatedFromUserId: c.delegatedFromUserId, delegatedFromName: origProf?.name ?? c.delegatedFromUserId } : {}),
        };
      }),
      ...(autoPassCandidate ? { autoPassCandidate: true } : {}),
      ...(skippedReason ? { skippedReason } : {}),
      ...(notes.length ? { notes } : {}),
    });
  }

  // Never allow a request to proceed with zero active non-submitter approval steps (Finding #1).
  const hasActiveApprovalStep = resolvedSteps.some((step) => !step.skippedReason && step.approvers.length > 0);
  if (!hasActiveApprovalStep && blockingErrors.length === 0) {
    const fallbackNotes: string[] = [];
    const fallbackCandidates = await resolveNoApproverFallback(fallbackNotes, t("approvals.route.fallbackStep"));
    if (fallbackCandidates.length > 0) {
      await loadProfiles(fallbackCandidates.flatMap((c) => [c.userId, ...(c.delegatedFromUserId ? [c.delegatedFromUserId] : [])]));
      warnings.push(t("approvals.route.rerouted"));
      resolvedSteps.push({
        stepOrder: stepOrder++,
        stepSpecId: "fallback-non-submitter",
        baseStepSpecId: "fallback-non-submitter",
        label: t("approvals.route.fallbackApproval"),
        mode: "any_one",
        target: { kind: "template_admins" },
        approvers: fallbackCandidates.map((c) => {
          const prof = profileCache.get(c.userId);
          const origProf = c.delegatedFromUserId ? profileCache.get(c.delegatedFromUserId) : undefined;
          return {
            userId: c.userId,
            name: prof?.name ?? c.userId,
            ...(prof?.email ? { email: prof.email } : {}),
            ...(c.roleId ? { roleId: c.roleId } : {}),
            ...(c.roleName ? { roleName: c.roleName } : {}),
            ...(c.approvalLimit ? { approvalLimit: c.approvalLimit } : {}),
            ...(c.delegatedFromUserId ? { delegatedFromUserId: c.delegatedFromUserId, delegatedFromName: origProf?.name ?? c.delegatedFromUserId } : {}),
          };
        }),
        notes: fallbackNotes.length
          ? fallbackNotes
          : [t("approvals.route.fallbackRequired")],
      });
    } else {
      blockingErrors.push(
        t("approvals.route.self"),
      );
    }
  }

  // Resolve copy-to recipients (direct users + copyToRoleIds)
  const copyToIds = new Set<string>(rules.chainSpec.copyToUserIds ?? []);
  if (rules.chainSpec.copyToRoleIds?.length && orgRoles) {
    for (const rId of rules.chainSpec.copyToRoleIds) {
      const resolved = await orgRoles.resolveHolders(workspaceId, rId, primaryDeptId).catch(() => undefined);
      for (const h of resolved?.holders ?? []) copyToIds.add(h.userId);
    }
  }
  const validCopyTo = await activeNonGuest([...copyToIds]);
  await loadProfiles(validCopyTo);

  return {
    templateId: rules.templateId,
    templateVersion: rules.templateVersion,
    templateName: rules.templateName,
    ...(rules.appliedOverrideDepartmentId ? { appliedOverrideDepartmentId: rules.appliedOverrideDepartmentId } : {}),
    computedValues: validated.values,
    ...(amount !== undefined ? { amount } : {}),
    currency,
    steps: resolvedSteps,
    copyTo: validCopyTo.map((userId) => ({ userId, name: profileCache.get(userId)?.name ?? userId })),
    warnings,
    blockingErrors,
    ...(validated.fieldErrors.length ? { fieldErrors: validated.fieldErrors } : {}),
  };
}
