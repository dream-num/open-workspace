import { savedStarterText, starterSchema, starterText } from "@open-workspace/core/approval-starters";
import { formatMoney, formatters } from "@open-workspace/intl/format";
import { moduleMessages, productLocalization, type LocalizationService } from "@open-workspace/server-core/localization";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import { randomUUID } from "node:crypto";
import {
  APPROVAL_REQUEST_RESOURCE,
  APPROVAL_TEMPLATE_RESOURCE,
  approvalFormFieldsOf,
  approvalsEvents,
  approvalStarterTemplates,
  defaultSpecialCases,
  defaultTimeoutConfig,
  normalizeSpecialCases,
  validateApprovalFormStructure,
  type ApprovalAgentDelegationView,
  type ApprovalAttachment,
  type ApprovalChainSpec,
  type ApprovalCommentView,
  type ApprovalDelegateView,
  type ApprovalFormSchema,
  type ApprovalHubItem,
  type ApprovalHubView,
  type ApprovalRequestDetail,
  type ApprovalRequestStatus,
  type ApprovalRoutePreview,
  type ApprovalSpecialCasesConfig,
  type ApprovalStepDecision,
  type ApprovalStepView,
  type ApprovalSubjectKind,
  type ApprovalSubmitterAudience,
  type ApprovalTemplateStatus,
  type ApprovalTemplateVersionView,
  type ApprovalTemplateView,
  type ApprovalTimeoutConfig,
  type DepartmentRouteOverride,
} from "@open-workspace/core/approvals";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { defaultExplicitLabel, hasExplicitAiDisclosureText } from "@open-workspace/core/ai-disclosure";
import { WorkspaceError } from "@open-workspace/core/errors";
import { requestPage } from "@open-workspace/core/request";
import {
  grantedAdminPrivilege,
  isUnrestrictedOrgAdmin,
  type AdminPrivilegeService,
} from "@open-workspace/server-core/admin-roles";
import type { AdminScopeTarget } from "@open-workspace/core/departments";
import { agentCall, type AgentAccounts } from "@open-workspace/server-core/agents";
import type {
  ApprovalCardActionsPort,
  ApprovalChatCardView,
  ApprovalChatCardsPort,
  ApprovalFlowPort,
  ApprovalTodosPort,
  BaseReportingPort,
  BaseReportingSyncResult,
  CalendarOooPort,
} from "@open-workspace/server-core/approvals";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Authorization, Placement, ResourceResolver } from "@open-workspace/server-core/authorization";
import { fingerprintOf } from "@open-workspace/server-core/capabilities";
import type { DriveApprovalsPort } from "@open-workspace/server-core/drive-approvals";
import type { Events } from "@open-workspace/server-core/events";
import type { LearningCapturePort } from "@open-workspace/server-core/learning";
import type { DecisionSourcePort } from "@open-workspace/server-core/projects";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import type { Requests } from "@open-workspace/server-core/requests";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import { resolveApprovalChain, resolveEffectiveTemplateConfig, type EffectiveTemplateRules } from "./chain.ts";
import type {
  ApprovalsRepository,
  StoredApprovalAgentDelegation,
  StoredApprovalAwayDelegate,
  StoredApprovalComment,
  StoredApprovalRequest,
  StoredApprovalStep,
  StoredApprovalTemplate,
  StoredApprovalTemplateVersion,
  StoredStepAssigneeMeta,
} from "./repository.ts";

/*
 * Approvals service (BP55 Step 2; Part B.2–B.4, C.4–C.5, Part F).
 *
 * Security & architecture invariants:
 * - Dedicated operational store (`approvals_*`), never stored in a smart table.
 * - Strict record-level READ visibility registered with `modules/authorization`:
 *     1. Submitter (`requesterId`)
 *     2. Approvers STRICTLY from the moment the request reaches their step (`step.status !== "waiting"`)
 *     3. `copyTo` recipients
 *     4. Template administrators (`template.templateAdminIds`)
 *     5. Auditors via the audit log (never raw operational reads by ordinary employees!)
 * - Hard AX1 never-list guard on `decide`: any agent call is refused with 403 unless the person
 *   explicitly granted an active, unexpired template-scoped AX1 delegation (within maxAmount/currency).
 * - Nobody EVER approves their own request; BP57B SoD conflict pairs are enforced on chain resolution,
 *   dynamic addApprover, and step decision.
 * - All 7 declared events are published inside the repository's `atomically(...)` transaction.
 */

export interface ApprovalsServiceOptions {
  repository: ApprovalsRepository;
  events: Events;
  authorization?: Authorization;
  memberships?: Memberships;
  requests?: Requests;
  notifications?: Notifications;
  localization?: LocalizationService;
  retention?: RetentionPort;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  agentAccounts?: () => AgentAccounts | undefined;
  orgRoles?: () => OrganizationRolesPort | undefined;
  driveApprovals?: () => DriveApprovalsPort | undefined;
  flowApprovals?: () => ApprovalFlowPort | undefined;
  chatCards?: () => ApprovalChatCardsPort | undefined;
  baseReporting?: () => BaseReportingPort | undefined;
  calendarOoo?: () => CalendarOooPort | undefined;
  todos?: () => ApprovalTodosPort | undefined;
  learning?: () => LearningCapturePort | undefined;
  decisionSources?: () => DecisionSourcePort | undefined;
  now?: () => number;
}

const approvalMessages = moduleMessages(english, { "zh-CN": chinese });

async function message(context: ExecutionContext, id: keyof typeof english, params?: Record<string, string | number>) {
  const t = await approvalMessages(context);
  return t(id, params);
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;

function slugify(name: string): string {
  const base = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return base || `template-${randomUUID().slice(0, 8)}`;
}

export function createApprovalsService(options: ApprovalsServiceOptions) {
  const { repository, events, authorization, memberships, requests, notifications, retention } = options;
  const now = options.now ?? Date.now;

  // ---------------------------------------------------------------------------
  // People & directory helpers

  async function peopleMap(workspaceId: string, userIds: Iterable<string>): Promise<Map<string, { id: string; name: string; email?: string }>> {
    const ids = [...new Set([...userIds].filter(Boolean))];
    const map = new Map<string, { id: string; name: string; email?: string }>();
    if (!ids.length || !memberships) return map;
    const found = await memberships.people(workspaceId, ids).catch(() => []);
    for (const p of found) map.set(p.id, { id: p.id, name: p.name, ...(p.email ? { email: p.email } : {}) });
    return map;
  }

  const nameOf = (map: Map<string, { id: string; name: string }>, userId: string) => map.get(userId)?.name ?? userId;

  async function activeMemberCheck(workspaceId: string, userId: string): Promise<boolean> {
    if (!memberships?.membership) return true;
    const m = await memberships.membership(workspaceId, userId).catch(() => undefined);
    return Boolean(m && m.state === "active" && m.role !== "guest");
  }

  // ---------------------------------------------------------------------------
  // Strict Record-Level READ Visibility (B.4) & `modules/authorization` resolver

  type ReadAudience = "submitter" | "approver" | "copy_to" | "template_admin";

  /**
   * Computes whether `userId` may read `request`:
   *   1. submitter (`requesterId`);
   *   2. approvers of its chain STRICTLY from the moment it reaches their step (`status !== "waiting"`);
   *   3. `copyTo` recipients;
   *   4. template administrators (`template.templateAdminIds`).
   * An upcoming Step 2+ approver whose step is still `"waiting"` MUST NOT read the record.
   * An ordinary employee in the same department MUST NOT read the record.
   */
  function readAudienceOf(
    userId: string,
    request: StoredApprovalRequest,
    steps: StoredApprovalStep[],
    template: StoredApprovalTemplate | undefined,
  ): ReadAudience | undefined {
    if (request.requesterId === userId) return "submitter";
    for (const step of steps) {
      if (step.status === "waiting") continue; // STRICTLY invisible until the request reaches this step!
      if (
        step.assignedUserIds.includes(userId) ||
        step.assignedMeta.some((m) => m.onBehalfOfUserId === userId) ||
        step.decisions.some((d) => d.userId === userId || d.onBehalfOfUserId === userId)
      ) {
        return "approver";
      }
    }
    if (request.copyToUserIds.includes(userId)) return "copy_to";
    if (template?.templateAdminIds.includes(userId)) return "template_admin";
    return undefined;
  }

  function requestPlacement(context: ExecutionContext, req: StoredApprovalRequest, steps: StoredApprovalStep[], template?: StoredApprovalTemplate): Placement {
    const owner = req.requesterId;
    if (context.actor.kind === "system") return { owner, parents: [] };
    const audience = context.role !== "guest" && context.actor.kind !== "service"
      ? readAudienceOf(context.actor.id, req, steps, template) : undefined;
    if (!audience) return { owner, parents: [], boundary: { id: req.id, hidden: true } };
    if (audience === "submitter") return { owner, parents: [] };
    const edit = audience === "approver" || audience === "template_admin";
    return { owner, parents: [], boundary: {
      id: req.id, reviewSource: "approver", role: edit ? "editor" : "viewer", actions: { read: true, comment: true, edit },
    } };
  }

  const requestResourceResolver: ResourceResolver = {
    type: APPROVAL_REQUEST_RESOURCE,
    reviewActions: ["read", "comment"],
    async reviewCatalog(context, id) {
      const { workspace } = context;
      const names = new Map<string, string>();
      if (id) {
        const item = await repository.getRequest(workspace, id);
        if (item) names.set(id, item.title);
        return { names, placements: await this.resolve(workspace, [id], context) };
      }
      const requests = await repository.listRequests(workspace, { limit: Number.MAX_SAFE_INTEGER });
      const templates = new Map((await repository.listTemplates(workspace)).map(template => [template.id, template]));
      const steps = new Map<string, StoredApprovalStep[]>();
      for (const step of await repository.listStepsByRequests(workspace, requests.map(item => item.id))) {
        const list = steps.get(step.requestId) ?? [];
        list.push(step);
        steps.set(step.requestId, list);
      }
      const placements = new Map<string, Placement>();
      for (const req of requests) {
        names.set(req.id, req.title);
        placements.set(req.id, requestPlacement(context, req, steps.get(req.id) ?? [], templates.get(req.templateId ?? "")));
      }
      return { placements, names };
    },
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      const templates = new Map<string, StoredApprovalTemplate | undefined>();
      for (const id of ids) {
        const req = await repository.getRequest(workspace, id);
        if (!req) continue;
        if (req.templateId && !templates.has(req.templateId)) templates.set(req.templateId, await repository.getTemplate(workspace, req.templateId));
        placements.set(id, requestPlacement(context, req, await repository.listSteps(workspace, id), templates.get(req.templateId ?? "")));
      }
      return placements;
    },
  };

  // Use the published name and audience for submitters, even when the next draft is being edited.
  async function templatePlacement(context: ExecutionContext, tmpl: StoredApprovalTemplate, projection?: { groups: string[]; departments: string[] }) {
    const { id, createdBy: owner } = tmpl;
    const manage = context.actor.kind === "system" || (context.role !== "guest" && context.actor.kind !== "service" && await canManageTemplateRecord(context, tmpl));
    const snapshot = !manage && tmpl.activeVersion > 0
      ? await repository.getTemplateVersion(context.workspace, id, tmpl.activeVersion) : undefined;
    const canRead = manage || await canSubmitTemplate(context, tmpl, snapshot?.submitterAudience, projection);
    const placement: Placement = { owner, parents: [], boundary: canRead
      ? { id, role: manage ? "manager" : "viewer", reviewSource: manage && owner === context.actor.id ? "owner" : "approver" }
      : { id, hidden: true } };
    return { placement, name: snapshot?.name ?? tmpl.name };
  }

  const templateResourceResolver: ResourceResolver = {
    type: APPROVAL_TEMPLATE_RESOURCE,
    reviewActions: ["read", "edit"],
    async reviewCatalog(context, id, departments, _source, _readable, groups) {
      const items = id ? [await repository.getTemplate(context.workspace, id)] : await repository.listTemplates(context.workspace);
      const names = new Map<string, string>();
      const placements = new Map<string, Placement>();
      for (const item of items) {
        if (!item) continue;
        const { name, placement } = await templatePlacement(context, item, departments && groups ? { departments, groups } : undefined);
        names.set(item.id, name);
        placements.set(item.id, placement);
      }
      return { names, placements };
    },
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      for (const id of ids) {
        const tmpl = await repository.getTemplate(workspace, id);
        if (tmpl) placements.set(id, (await templatePlacement(context, tmpl)).placement);
      }
      return placements;
    },
  };

  if (authorization) {
    authorization.register(requestResourceResolver);
    authorization.register(templateResourceResolver);
  }

  async function assertCanReadRequest(
    context: ExecutionContext,
    requestId: string,
  ): Promise<{ request: StoredApprovalRequest; steps: StoredApprovalStep[]; template?: StoredApprovalTemplate; audience: ReadAudience | "system" }> {
    const request = await repository.getRequest(context.workspace, requestId);
    if (!request) {
      throw new WorkspaceError("not_found", await message(context, "approvals.error.requestMissing"));
    }
    const steps = await repository.listSteps(context.workspace, request.id);
    const template = request.templateId ? await repository.getTemplate(context.workspace, request.templateId) : undefined;
    if (context.actor.kind === "system") {
      return { request, steps, template, audience: "system" };
    }
    const audience = readAudienceOf(context.actor.id, request, steps, template);
    if (!audience) {
      throw new WorkspaceError("not_found", await message(context, "approvals.error.requestMissing"));
    }
    if (authorization) {
      await authorization.check(context, { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: request.id }, "read");
    }
    return { request, steps, template, audience };
  }

  // ---------------------------------------------------------------------------
  // Admin scope authorization for templates (org admin vs department admin)

  type ResolvedAdminScope = { mode: "organization" } | { mode: "department"; targets: AdminScopeTarget[] };

  async function resolveTemplateManageScope(context: ExecutionContext): Promise<ResolvedAdminScope | undefined> {
    if (context.role === "guest" || context.actor.kind === "service") return undefined;
    if (context.actor.kind === "system" || isUnrestrictedOrgAdmin(context)) return { mode: "organization" };
    const ctxGrant = grantedAdminPrivilege(context);
    if (ctxGrant) return ctxGrant;
    const privs = options.adminPrivileges?.();
    if (!privs) return undefined;
    return privs.scopeForPrivileges(context, ["approvals.templates.manage"]).catch(() => undefined);
  }

  async function scopeCoversDepartment(
    workspaceId: string,
    scope: ResolvedAdminScope,
    scopeDepartmentId: string | null,
  ): Promise<boolean> {
    if (scope.mode === "organization") return true;
    if (!scopeDepartmentId) return false;
    const deptChain = memberships?.departmentChain
      ? await memberships.departmentChain(workspaceId, { department: scopeDepartmentId }).catch(() => [])
      : [scopeDepartmentId];
    if (!deptChain.length) return false;
    return scope.targets.some((target) => {
      if (target.departmentId === scopeDepartmentId) return true;
      return target.includeDescendants && deptChain.includes(target.departmentId);
    });
  }

  async function canManageTemplateRecord(context: ExecutionContext, template: StoredApprovalTemplate): Promise<boolean> {
    if (context.role === "guest" || context.actor.kind === "service") return false;
    if (context.actor.kind === "system" || isUnrestrictedOrgAdmin(context)) return true;
    if (template.templateAdminIds.includes(context.actor.id)) return true;
    const scope = await resolveTemplateManageScope(context);
    if (!scope) return false;
    return scopeCoversDepartment(context.workspace, scope, template.scopeDepartmentId);
  }

  async function canManageAnyTemplate(context: ExecutionContext): Promise<boolean> {
    if (context.role === "guest" || context.actor.kind === "service") return false;
    if (await resolveTemplateManageScope(context)) return true;
    const all = await repository.listTemplates(context.workspace);
    return all.some((t) => t.templateAdminIds.includes(context.actor.id));
  }

  async function assertCanManageTemplate(context: ExecutionContext, scopeDepartmentId: string | null): Promise<void> {
    if (context.actor.kind === "system" || isUnrestrictedOrgAdmin(context)) return;
    if (context.role === "guest" || context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.management"));
    }
    const grant = await resolveTemplateManageScope(context);
    if (grant?.mode === "organization") return;
    if (grant?.mode === "department") {
      if (!scopeDepartmentId) {
        throw new WorkspaceError(
          "forbidden",
          await message(context, "approvals.error.departmentScope"),
        );
      }
      const deptChain = memberships?.departmentChain
        ? await memberships.departmentChain(context.workspace, { department: scopeDepartmentId }).catch(() => [])
        : [scopeDepartmentId];
      if (!deptChain.length) {
        throw new WorkspaceError("not_found", await message(context, "approvals.error.departmentMissing"));
      }
      const covered = grant.targets.some((target) => {
        if (target.departmentId === scopeDepartmentId) return true;
        return target.includeDescendants && deptChain.includes(target.departmentId);
      });
      if (!covered) {
        throw new WorkspaceError(
          "forbidden",
          await message(context, "approvals.error.scope", { scopeDepartmentId }),
        );
      }
      return;
    }
    throw new WorkspaceError("forbidden", await message(context, "approvals.error.management"));
  }

  async function canSubmitTemplate(
    context: ExecutionContext,
    template: StoredApprovalTemplate,
    audienceOverride?: ApprovalSubmitterAudience,
    projection?: { groups: string[]; departments: string[] },
  ): Promise<boolean> {
    if (context.role === "guest" || context.actor.kind === "service") return false;
    if (template.status !== "published") return false;
    const userId = context.actor.id;

    // If template is department-scoped, requester must belong to that department (or descendant) or be a template admin/org admin.
    if (template.scopeDepartmentId && !template.templateAdminIds.includes(userId) && !isUnrestrictedOrgAdmin(context)) {
      const deptChain = projection?.departments ?? (memberships?.departmentChain
        ? await memberships.departmentChain(context.workspace, { user: userId }).catch(() => [])
        : []);
      if (!deptChain.includes(template.scopeDepartmentId)) return false;
    }

    const aud = audienceOverride ?? template.submitterAudience;
    if (!aud || aud.kind === "everyone") return true;
    const ids = aud.ids ?? [];
    if (!ids.length) return true;
    if (aud.kind === "users") return ids.includes(userId);
    if (aud.kind === "groups") {
      const groups = projection?.groups ?? (memberships ? await memberships.groupsOf(context.workspace, userId).catch(() => []) : []);
      return groups.some((g) => ids.includes(g));
    }
    if (aud.kind === "departments") {
      const deptChain = projection?.departments ?? (memberships?.departmentChain
        ? await memberships.departmentChain(context.workspace, { user: userId }).catch(() => [])
        : []);
      if (!deptChain.length) return false;
      const leaf = deptChain[deptChain.length - 1];
      if (aud.includeDescendants !== false) return deptChain.some((d) => ids.includes(d));
      return ids.includes(leaf);
    }
    if (aud.kind === "roles") {
      const orgRoles = options.orgRoles?.();
      if (!orgRoles) return false;
      const held = await orgRoles.rolesHeldBy(context.workspace, userId).catch(() => []);
      return held.some((r) => ids.includes(r));
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Template formatting & CRUD + immutable versioning

  function templateViewOf(t: StoredApprovalTemplate): ApprovalTemplateView {
    return { ...t };
  }

  function templateVersionViewOf(v: StoredApprovalTemplateVersion): ApprovalTemplateVersionView {
    return { ...v };
  }

  async function syncTemplateBackingFlow(
    context: ExecutionContext,
    template: StoredApprovalTemplate,
    versionNumber: number,
  ): Promise<string | null> {
    const flowPort = options.flowApprovals?.();
    if (!flowPort) return template.flowId;
    try {
      const stepLabels: string[] = [];
      const collectLabels = (nodes: ApprovalChainSpec["nodes"]) => {
        for (const n of nodes) {
          if (n.kind === "step") stepLabels.push(n.label);
          else {
            for (const b of n.branches) collectLabels(b.steps);
            collectLabels(n.defaultSteps ?? []);
          }
        }
      };
      collectLabels(template.chainSpec.nodes);
      const res = await flowPort.syncTemplateFlow(context, {
        templateId: template.id,
        slug: template.slug,
        name: template.name,
        version: versionNumber,
        existingFlowId: template.flowId,
        stepLabels: stepLabels.length ? stepLabels : ["Approval step"],
        chainSpec: template.chainSpec,
        formSchema: template.formSchema,
        timeoutConfig: template.timeoutConfig,
      });
      return res.flowId;
    } catch {
      return template.flowId;
    }
  }

  async function buildFlowContextData(
    workspaceId: string,
    requesterId: string,
    deptChain: string[],
    amount: number | undefined,
    currency: string | undefined,
  ): Promise<Record<string, unknown>> {
    const primaryDeptId = deptChain.length > 0 ? deptChain[deptChain.length - 1] : null;
    const profiles = memberships?.memberProfiles
      ? await memberships.memberProfiles(workspaceId, [requesterId]).catch(() => new Map())
      : new Map();
    const profile = profiles.get(requesterId);
    return {
      $requesterId: requesterId,
      "$requester.userId": requesterId,
      "$requester.departmentId": primaryDeptId ?? "",
      "$requester.departmentPath": deptChain.join("/"),
      "$requester.title": profile?.title ?? "",
      "$requester.costCenter": profile?.costCenter ?? "",
      amount: amount ?? 0,
      currency: currency ?? "USD",
    };
  }

  async function startBackingFlowRun(
    context: ExecutionContext,
    params: {
      template: StoredApprovalTemplate;
      versionSnap?: StoredApprovalTemplateVersion;
      rules: EffectiveTemplateRules;
      request: StoredApprovalRequest;
      steps: StoredApprovalStep[];
      stepSpecIdsByStepId: Record<string, string>;
      baseStepSpecIdsByStepId: Record<string, string>;
      deptChain: string[];
      amount: number | undefined;
      currency: string | undefined;
    },
  ): Promise<{ flowId: string; flowRunId: string; revision: number } | undefined> {
    const flowPort = options.flowApprovals?.();
    if (!flowPort?.startApprovalRun) return undefined;
    try {
      const people = await peopleMap(context.workspace, [params.request.requesterId]);
      const contextData = await buildFlowContextData(
        context.workspace,
        params.request.requesterId,
        params.deptChain,
        params.amount,
        params.currency,
      );
      return await flowPort.startApprovalRun(context, {
        flowId: params.versionSnap?.flowId ?? params.template.flowId ?? undefined,
        templateId: params.template.id,
        templateSlug: params.template.slug,
        templateName: params.rules.templateName,
        templateVersion: params.request.templateVersion ?? params.template.activeVersion ?? 1,
        requestId: params.request.id,
        title: params.request.title,
        requesterId: params.request.requesterId,
        requesterName: nameOf(people, params.request.requesterId),
        formValues: params.request.formValues,
        contextData,
        steps: params.steps.map((s) => {
          const stepSpecId = params.stepSpecIdsByStepId[s.id] ?? `step-${s.stepOrder + 1}`;
          return {
            stepId: s.id,
            stepSpecId,
            baseStepSpecId: params.baseStepSpecIdsByStepId[s.id] ?? stepSpecId,
            stepOrder: s.stepOrder,
            label: s.label,
            mode: s.mode,
            status: s.status,
            assignedUserIds: s.assignedUserIds,
            dueAt: s.dueAt,
          };
        }),
        chainSpec: params.rules.chainSpec,
        formSchema: params.rules.formSchema,
        timeoutConfig: params.rules.specialCases.timeouts,
      });
    } catch {
      return undefined;
    }
  }

  async function advanceBackingFlowStep(
    context: ExecutionContext,
    request: StoredApprovalRequest,
    stepId: string,
    outcome: "approved" | "declined" | "returned" | "withdrawn" | "expired" | "auto_passed",
    decidedBy?: { id: string; name: string },
    comment?: string,
  ): Promise<void> {
    const flowPort = options.flowApprovals?.();
    const flowRunId = typeof request.resolvedChain.flowRunId === "string" ? request.resolvedChain.flowRunId : undefined;
    if (!flowPort?.advanceApprovalRun || !flowRunId) return;
    await flowPort.advanceApprovalRun(context, {
      flowRunId,
      requestId: request.id,
      stepId,
      outcome,
      ...(decidedBy ? { decidedBy } : {}),
      ...(comment ? { comment } : {}),
    }).catch(() => undefined);
  }

  async function createTemplate(
    context: ExecutionContext,
    input: {
      slug?: string;
      name: string;
      description?: string;
      category?: string;
      scopeDepartmentId?: string | null;
      departmentOverrides?: DepartmentRouteOverride[];
      submitterAudience?: ApprovalSubmitterAudience;
      formSchema: ApprovalFormSchema;
      chainSpec: ApprovalChainSpec;
      specialCases?: Partial<ApprovalSpecialCasesConfig>;
      timeoutConfig?: Partial<ApprovalTimeoutConfig>;
      reportingBaseFileId?: string | null;
      reportingBaseTableId?: string | null;
      templateAdminIds?: string[];
      publish?: boolean;
    },
  ): Promise<ApprovalTemplateView> {
    const scopeDeptId = input.scopeDepartmentId ?? null;
    await assertCanManageTemplate(context, scopeDeptId);
    const name = input.name.trim();
    if (!name) throw new WorkspaceError("invalid_input", await message(context, "approvals.error.name"));
    const effectiveFields = input.formSchema ? approvalFormFieldsOf(input.formSchema) : [];
    if (!effectiveFields.length) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.fields"));
    }
    const normalizedFormSchema: ApprovalFormSchema = {
      ...input.formSchema,
      fields: effectiveFields,
    };
    const formStructureIssues = validateApprovalFormStructure(normalizedFormSchema);
    if (formStructureIssues.length) {
      throw new WorkspaceError("invalid_input", formStructureIssues.map((i) => i.message).join(" "));
    }
    if (!input.chainSpec?.nodes?.length) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.nodes"));
    }

    const slug = (input.slug?.trim() || slugify(name)).toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.slug"));
    }
    const existing = await repository.getTemplateBySlug(context.workspace, slug);
    if (existing) {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.duplicateSlug", { slug }));
    }

    const at = now();
    const specialCases = normalizeSpecialCases({
      ...input.specialCases,
      ...(input.timeoutConfig ? { timeouts: { ...defaultTimeoutConfig(), ...input.specialCases?.timeouts, ...input.timeoutConfig } } : {}),
    });
    const adminSet = new Set<string>([context.actor.id, ...(input.templateAdminIds ?? [])]);
    const id = randomUUID();
    const shouldPublish = input.publish === true;

    const stored: StoredApprovalTemplate = {
      id,
      workspaceId: context.workspace,
      slug,
      name,
      description: input.description?.trim() ?? "",
      category: input.category?.trim() || "general",
      status: shouldPublish ? "published" : "draft",
      activeVersion: shouldPublish ? 1 : 0,
      scopeDepartmentId: scopeDeptId,
      departmentOverrides: input.departmentOverrides ?? [],
      submitterAudience: input.submitterAudience ?? { kind: "everyone" },
      formSchema: normalizedFormSchema,
      chainSpec: input.chainSpec,
      specialCases,
      timeoutConfig: specialCases.timeouts,
      reportingBaseFileId: input.reportingBaseFileId ?? null,
      reportingBaseTableId: input.reportingBaseTableId ?? null,
      templateAdminIds: [...adminSet],
      flowId: null,
      createdBy: context.actor.id,
      createdAt: at,
      updatedAt: at,
      publishedAt: shouldPublish ? at : null,
    };

    if (shouldPublish) {
      stored.flowId = await syncTemplateBackingFlow(context, stored, 1);
    }

    const versionRow: StoredApprovalTemplateVersion | undefined = shouldPublish
      ? {
          id: randomUUID(),
          workspaceId: context.workspace,
          templateId: id,
          versionNumber: 1,
          name: stored.name,
          description: stored.description,
          formSchema: stored.formSchema,
          chainSpec: stored.chainSpec,
          specialCases: stored.specialCases,
          timeoutConfig: stored.timeoutConfig,
          departmentOverrides: stored.departmentOverrides,
          submitterAudience: stored.submitterAudience,
          flowId: stored.flowId,
          createdBy: context.actor.id,
          createdAt: at,
        }
      : undefined;

    await repository.atomically(async (store) => {
      await store.putTemplate(stored);
      if (versionRow) {
        await store.putTemplateVersion(versionRow);
        await events.publish(context, approvalsEvents.templatePublished.type, {
          templateId: stored.id,
          slug: stored.slug,
          name: stored.name,
          versionNumber: 1,
          scopeDepartmentId: stored.scopeDepartmentId,
          publishedBy: context.actor.id,
        }, { subject: stored.id });
      }
    });

    if (versionRow) {
      try {
        await options.decisionSources?.()?.syncApprovalTemplate?.(context, {
          id: stored.id,
          slug: stored.slug,
          name: stored.name,
          description: stored.description,
          scopeDepartmentId: stored.scopeDepartmentId,
          requiredMaterials: approvalFormFieldsOf(stored.formSchema)
            .filter((f) => f.required)
            .map((f) => f.label),
        });
      } catch {
        // Isolate post-commit decision-type sync so template publish & audit logging never fail.
      }
    }

    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: stored.id },
      resourceRevision: stored.activeVersion,
    });

    return templateViewOf(stored);
  }

  async function updateTemplate(
    context: ExecutionContext,
    input: {
      id: string;
      name?: string;
      description?: string;
      category?: string;
      departmentOverrides?: DepartmentRouteOverride[];
      submitterAudience?: ApprovalSubmitterAudience;
      formSchema?: ApprovalFormSchema;
      chainSpec?: ApprovalChainSpec;
      specialCases?: Partial<ApprovalSpecialCasesConfig>;
      timeoutConfig?: Partial<ApprovalTimeoutConfig>;
      reportingBaseFileId?: string | null;
      reportingBaseTableId?: string | null;
      templateAdminIds?: string[];
      publish?: boolean;
    },
  ): Promise<ApprovalTemplateView> {
    const existing = await repository.getTemplate(context.workspace, input.id);
    if (!existing) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    await assertCanManageTemplate(context, existing.scopeDepartmentId);

    const at = now();
    const mergedSpecial = input.specialCases || input.timeoutConfig
      ? normalizeSpecialCases({
          ...existing.specialCases,
          ...input.specialCases,
          timeouts: {
            ...existing.timeoutConfig,
            ...input.specialCases?.timeouts,
            ...input.timeoutConfig,
          },
        })
      : existing.specialCases;

    const nextAdmins = input.templateAdminIds
      ? [...new Set([context.actor.id, ...input.templateAdminIds])]
      : existing.templateAdminIds;

    // Every published version in `approvals_template_versions` is strictly immutable (Finding #3):
    // - Publishing ALWAYS allocates `maxVersion + 1` (even when re-publishing an archived template).
    // - Saving draft edits (`publish: false`) updates `approvals_templates` ONLY, keeping `activeVersion`
    //   and all existing published rows in `approvals_template_versions` completely untouched!
    const existingVersions = await repository.listTemplateVersions(context.workspace, existing.id);
    const maxVersion = existingVersions.reduce((acc, v) => Math.max(acc, v.versionNumber), 0);
    const shouldPublish = input.publish === true || (input.publish === undefined && existing.status === "published");
    const nextVersion = shouldPublish ? maxVersion + 1 : existing.activeVersion;

    let nextFormSchema = existing.formSchema;
    if (input.formSchema) {
      const effectiveFields = approvalFormFieldsOf(input.formSchema);
      if (!effectiveFields.length) {
        throw new WorkspaceError("invalid_input", await message(context, "approvals.error.fields"));
      }
      nextFormSchema = { ...input.formSchema, fields: effectiveFields };
      const structureIssues = validateApprovalFormStructure(nextFormSchema);
      if (structureIssues.length) {
        throw new WorkspaceError("invalid_input", structureIssues.map((i) => i.message).join(" "));
      }
    }

    const updated: StoredApprovalTemplate = {
      ...existing,
      name: input.name?.trim() || existing.name,
      description: input.description !== undefined ? input.description.trim() : existing.description,
      category: input.category?.trim() || existing.category,
      status: shouldPublish ? "published" : existing.status,
      activeVersion: nextVersion,
      departmentOverrides: input.departmentOverrides ?? existing.departmentOverrides,
      submitterAudience: input.submitterAudience ?? existing.submitterAudience,
      formSchema: nextFormSchema,
      chainSpec: input.chainSpec ?? existing.chainSpec,
      specialCases: mergedSpecial,
      timeoutConfig: mergedSpecial.timeouts,
      reportingBaseFileId: input.reportingBaseFileId !== undefined ? input.reportingBaseFileId : existing.reportingBaseFileId,
      reportingBaseTableId: input.reportingBaseTableId !== undefined ? input.reportingBaseTableId : existing.reportingBaseTableId,
      templateAdminIds: nextAdmins,
      updatedAt: at,
      publishedAt: shouldPublish ? at : existing.publishedAt,
    };

    if (shouldPublish) {
      updated.flowId = await syncTemplateBackingFlow(context, updated, nextVersion);
    }

    const snapshot: StoredApprovalTemplateVersion | undefined = shouldPublish
      ? {
          id: randomUUID(),
          workspaceId: context.workspace,
          templateId: updated.id,
          versionNumber: nextVersion,
          name: updated.name,
          description: updated.description,
          formSchema: updated.formSchema,
          chainSpec: updated.chainSpec,
          specialCases: updated.specialCases,
          timeoutConfig: updated.timeoutConfig,
          departmentOverrides: updated.departmentOverrides,
          submitterAudience: updated.submitterAudience,
          flowId: updated.flowId,
          createdBy: context.actor.id,
          createdAt: at,
        }
      : undefined;

    await repository.atomically(async (store) => {
      await store.putTemplate(updated);
      if (snapshot) {
        await store.putTemplateVersion(snapshot);
        await events.publish(context, approvalsEvents.templatePublished.type, {
          templateId: updated.id,
          slug: updated.slug,
          name: updated.name,
          versionNumber: nextVersion,
          scopeDepartmentId: updated.scopeDepartmentId,
          publishedBy: context.actor.id,
        }, { subject: updated.id });
      }
    });

    if (snapshot) {
      try {
        await options.decisionSources?.()?.syncApprovalTemplate?.(context, {
          id: updated.id,
          slug: updated.slug,
          name: updated.name,
          description: updated.description,
          scopeDepartmentId: updated.scopeDepartmentId,
          requiredMaterials: approvalFormFieldsOf(updated.formSchema)
            .filter((f) => f.required)
            .map((f) => f.label),
        });
      } catch {
        // Isolate post-commit decision-type sync so template publish & audit logging never fail.
      }
    }

    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: updated.id },
      resourceRevision: nextVersion,
    });

    return templateViewOf(updated);
  }

  async function publishTemplate(context: ExecutionContext, id: string): Promise<ApprovalTemplateView> {
    const existing = await repository.getTemplate(context.workspace, id);
    if (!existing) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    await assertCanManageTemplate(context, existing.scopeDepartmentId);

    const at = now();
    const existingVersions = await repository.listTemplateVersions(context.workspace, existing.id);
    const maxVersion = existingVersions.reduce((acc, v) => Math.max(acc, v.versionNumber), 0);
    const nextVersion = maxVersion + 1;

    const flowId = await syncTemplateBackingFlow(context, existing, nextVersion);
    const updated: StoredApprovalTemplate = {
      ...existing,
      status: "published",
      activeVersion: nextVersion,
      flowId,
      updatedAt: at,
      publishedAt: at,
    };
    const versionRow: StoredApprovalTemplateVersion = {
      id: randomUUID(),
      workspaceId: context.workspace,
      templateId: updated.id,
      versionNumber: nextVersion,
      name: updated.name,
      description: updated.description,
      formSchema: updated.formSchema,
      chainSpec: updated.chainSpec,
      specialCases: updated.specialCases,
      timeoutConfig: updated.timeoutConfig,
      departmentOverrides: updated.departmentOverrides,
      submitterAudience: updated.submitterAudience,
      flowId: updated.flowId,
      createdBy: context.actor.id,
      createdAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putTemplate(updated);
      await store.putTemplateVersion(versionRow);
      await events.publish(context, approvalsEvents.templatePublished.type, {
        templateId: updated.id,
        slug: updated.slug,
        name: updated.name,
        versionNumber: nextVersion,
        scopeDepartmentId: updated.scopeDepartmentId,
        publishedBy: context.actor.id,
      }, { subject: updated.id });
    });

    try {
      await options.decisionSources?.()?.syncApprovalTemplate?.(context, {
        id: updated.id,
        slug: updated.slug,
        name: updated.name,
        description: updated.description,
        scopeDepartmentId: updated.scopeDepartmentId,
        requiredMaterials: approvalFormFieldsOf(updated.formSchema)
          .filter((f) => f.required)
          .map((f) => f.label),
      });
    } catch {
      // Isolate post-commit decision-type sync so template publish & audit logging never fail.
    }

    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: updated.id },
      resourceRevision: nextVersion,
    });

    return templateViewOf(updated);
  }

  async function archiveTemplate(context: ExecutionContext, id: string): Promise<ApprovalTemplateView> {
    const existing = await repository.getTemplate(context.workspace, id);
    if (!existing) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    await assertCanManageTemplate(context, existing.scopeDepartmentId);
    const updated: StoredApprovalTemplate = { ...existing, status: "archived", updatedAt: now() };
    await repository.putTemplate(updated);
    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: updated.id },
    });
    return templateViewOf(updated);
  }

  async function listTemplates(
    context: ExecutionContext,
    filter: { status?: ApprovalTemplateStatus; category?: string; includeAll?: boolean } = {},
  ): Promise<ApprovalTemplateView[]> {
    const manageScope = await resolveTemplateManageScope(context);
    const all = await repository.listTemplates(context.workspace, {
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.category ? { category: filter.category } : {}),
    });
    const out: ApprovalTemplateView[] = [];
    for (const tmpl of all) {
      const canManage =
        context.actor.kind === "system" ||
        isUnrestrictedOrgAdmin(context) ||
        tmpl.templateAdminIds.includes(context.actor.id) ||
        Boolean(manageScope && (await scopeCoversDepartment(context.workspace, manageScope, tmpl.scopeDepartmentId)));
      if (canManage) {
        if (filter.status || filter.includeAll !== false) {
          out.push(templateViewOf(tmpl));
        } else if (tmpl.status === "published") {
          out.push(templateViewOf(tmpl));
        }
        continue;
      }
      if (tmpl.status === "published") {
        const publishedSnap = tmpl.activeVersion > 0
          ? await repository.getTemplateVersion(context.workspace, tmpl.id, tmpl.activeVersion)
          : undefined;
        if (await canSubmitTemplate(context, tmpl, publishedSnap?.submitterAudience)) {
          out.push(
            publishedSnap
              ? templateViewOf({
                  ...tmpl,
                  name: publishedSnap.name,
                  description: publishedSnap.description,
                  formSchema: publishedSnap.formSchema,
                  chainSpec: publishedSnap.chainSpec,
                  specialCases: publishedSnap.specialCases,
                  timeoutConfig: publishedSnap.timeoutConfig,
                  departmentOverrides: publishedSnap.departmentOverrides,
                  submitterAudience: publishedSnap.submitterAudience,
                })
              : templateViewOf(tmpl),
          );
        }
      }
    }
    return out;
  }

  async function getTemplate(
    context: ExecutionContext,
    id: string,
  ): Promise<{ template: ApprovalTemplateView; versions: ApprovalTemplateVersionView[] }> {
    const tmpl = await repository.getTemplate(context.workspace, id);
    if (!tmpl) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    const canManage = await canManageTemplateRecord(context, tmpl);
    const versions = await repository.listTemplateVersions(context.workspace, tmpl.id);
    const activeSnap = tmpl.activeVersion > 0
      ? versions.find((v) => v.versionNumber === tmpl.activeVersion)
      : undefined;
    if (!canManage && !(await canSubmitTemplate(context, tmpl, activeSnap?.submitterAudience))) {
      throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    }
    const view =
      !canManage && activeSnap
        ? templateViewOf({
            ...tmpl,
            name: activeSnap.name,
            description: activeSnap.description,
            formSchema: activeSnap.formSchema,
            chainSpec: activeSnap.chainSpec,
            specialCases: activeSnap.specialCases,
            timeoutConfig: activeSnap.timeoutConfig,
            departmentOverrides: activeSnap.departmentOverrides,
            submitterAudience: activeSnap.submitterAudience,
          })
        : templateViewOf(tmpl);
    return { template: view, versions: versions.map(templateVersionViewOf) };
  }

  function listStarterTemplates() {
    return approvalStarterTemplates.map((s) => ({ ...s }));
  }

  // ---------------------------------------------------------------------------
  // Pre-submit route preview (B.3a)

  async function loadRulesForRequest(
    workspaceId: string,
    template: StoredApprovalTemplate,
    versionNumber: number,
    requesterId: string,
  ): Promise<EffectiveTemplateRules> {
    const versionSnapshot = await repository.getTemplateVersion(workspaceId, template.id, versionNumber);
    const deptChain = memberships?.departmentChain
      ? await memberships.departmentChain(workspaceId, { user: requesterId }).catch(() => [])
      : [];
    return resolveEffectiveTemplateConfig(template, versionSnapshot, deptChain);
  }

  async function previewRoute(
    context: ExecutionContext,
    input: { templateId: string; formValues: Record<string, unknown>; templateVersion?: number },
  ): Promise<ApprovalRoutePreview> {
    const template = await repository.getTemplate(context.workspace, input.templateId);
    if (!template) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    const canManage = await canManageTemplateRecord(context, template);
    const activeSnap = template.activeVersion > 0
      ? await repository.getTemplateVersion(context.workspace, template.id, template.activeVersion)
      : undefined;
    if (!canManage && !(await canSubmitTemplate(context, template, activeSnap?.submitterAudience))) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.submitDenied"));
    }
    const ver = input.templateVersion ?? template.activeVersion;
    const rules = await loadRulesForRequest(context.workspace, template, ver, context.actor.id);
    return resolveApprovalChain(
      {
        repository, memberships, orgRoles: options.orgRoles, calendarOoo: options.calendarOoo, now,
        localization: context.localization, templateSlug: template.slug,
      },
      context.workspace,
      context.actor.id,
      rules,
      input.formValues ?? {},
    );
  }

  // ---------------------------------------------------------------------------
  // Notifications, AP3 phone/link, Chat cards, Todos & BP54 Capture helpers

  function summaryTextOf(request: StoredApprovalRequest, templateName?: string | null): string {
    const parts: string[] = [];
    if (templateName) parts.push(templateName);
    const amount = typeof request.resolvedChain.amount === "number" ? request.resolvedChain.amount : undefined;
    const currency = typeof request.resolvedChain.currency === "string" ? request.resolvedChain.currency : undefined;
    if (amount !== undefined) parts.push(`${currency ? `${currency} ` : ""}${amount}`);
    return parts.join(" · ") || request.title;
  }

  function allStepAp3Ids(step: StoredApprovalStep): string[] {
    const ids = new Set<string>();
    if (step.ap3RequestId) ids.add(step.ap3RequestId);
    for (const m of step.assignedMeta) {
      if (m.ap3RequestId) ids.add(m.ap3RequestId);
    }
    return [...ids];
  }

  async function withdrawStepAp3Requests(
    workspaceId: string,
    step: StoredApprovalStep,
    reason: string,
    excludeAp3Id?: string,
  ): Promise<void> {
    if (!requests) return;
    for (const ap3Id of allStepAp3Ids(step)) {
      if (excludeAp3Id && ap3Id === excludeAp3Id) continue;
      await requests.withdraw(workspaceId, ap3Id, reason).catch(() => undefined);
    }
  }

  async function notifyStepAssigned(
    context: ExecutionContext,
    request: StoredApprovalRequest,
    step: StoredApprovalStep,
    templateName: string | null | undefined,
    templateSlug: string | undefined,
    onlyUserIds?: string[],
  ): Promise<void> {
    if (step.status !== "active" || !step.assignedUserIds.length) return;
    const recipients = (onlyUserIds ? step.assignedUserIds.filter((uid) => onlyUserIds.includes(uid)) : step.assignedUserIds).filter(
      (uid) => !step.decisions.some((d) => d.userId === uid && d.decision === "approved"),
    );
    if (!recipients.length) return;
    const people = await peopleMap(request.workspaceId, [request.requesterId, ...recipients]);
    const requesterName = nameOf(people, request.requesterId);
    const summary = summaryTextOf(request, templateName);
    const link = `/#/approvals/${request.id}`;

    // Plain-text actions and phone confirmations use the recipient's language. Batch deliveries by language.
    type Delivery = {
      t: Awaited<ReturnType<typeof approvalMessages>>;
      label: string;
      summary: string;
      users: string[];
    };
    const deliveries = new Map<string, Delivery>();
    const byUser = new Map<string, Delivery>();
    for (const user of recipients) {
      const localization = await options.localization?.resolve({ workspace: request.workspaceId, user }).catch(() => undefined)
        ?? context.localization;
      const locale = localization?.uiLocale ?? "";
      let delivery = deliveries.get(locale);
      if (!delivery) {
        const name = templateSlug && templateName ? savedStarterText(templateSlug, "name", templateName, locale) : templateName;
        delivery = {
          t: await approvalMessages({ localization }),
          label: displayStep({ localization }, request, step, templateSlug),
          summary: summaryTextOf(request, name),
          users: [],
        };
        deliveries.set(locale, delivery);
      }
      delivery.users.push(user);
      byUser.set(user, delivery);
    }

    // 1. Issue per-approver AP3 confirmation requests so every approver (including `"all"`-mode & dynamically added approvers)
    //    has their own independent phone/link decision token without breaking co-approvers! (Finding #6)
    const updatedMeta: StoredStepAssigneeMeta[] = step.assignedMeta.map((m) => ({ ...m }));
    let metaChanged = false;
    const ap3ByUser = new Map<string, string>();
    for (const m of updatedMeta) {
      if (m.ap3RequestId) ap3ByUser.set(m.userId, m.ap3RequestId);
    }

    if (requests) {
      for (const uid of recipients) {
        let meta = updatedMeta.find((m) => m.userId === uid);
        if (!meta) {
          meta = { userId: uid };
          updatedMeta.push(meta);
        }
        if (meta.ap3RequestId) {
          ap3ByUser.set(uid, meta.ap3RequestId);
          continue;
        }
        try {
          const askContext: ExecutionContext = {
            workspace: request.workspaceId,
            role: "member",
            actor: { id: request.requesterId, name: requesterName, kind: "person" },
            scopes: ["read", "write"],
            channel: context.channel,
            requestId: randomUUID(),
          };
          const { t, label, summary } = byUser.get(uid)!;
          const ap3 = await requests.ask(askContext, {
            kind: "confirmation",
            key: `approvals.request:${request.id}:${step.id}:r${request.resubmissionCount}:e${step.escalatedAt ?? 0}:u${uid}`,
            route: [[{ kind: "person" as const, id: uid }]],
            escalateToAdministrators: false,
            capability: "approvals.request.decide",
            description: t("approvals.attention.needed", { title: request.title, step: label }),
            resource: { type: APPROVAL_REQUEST_RESOURCE, id: request.id, name: request.title },
            shown: {
              audience: `${label} — ${summary}`,
            },
            payload: {
              approvalRequestId: request.id,
              stepId: step.id,
              approverUserId: uid,
              templateId: request.templateId,
            },
            ...(step.dueAt ? { expiresAt: step.dueAt } : {}),
          });
          meta.ap3RequestId = ap3.id;
          ap3ByUser.set(uid, ap3.id);
          metaChanged = true;
        } catch {
          // AP3 phone/link creation is best-effort and must not fail the committed approval step.
        }
      }
      if (metaChanged) {
        const firstAp3 = updatedMeta.find((m) => m.ap3RequestId)?.ap3RequestId ?? step.ap3RequestId ?? null;
        await repository.putStep({ ...step, assignedMeta: updatedMeta, ap3RequestId: firstAp3 });
      }
    }

    // 2. Send interactive Chat approval cards (Approve / Decline right from the Chat card!)
    const chatCards = options.chatCards?.();
    if (chatCards) {
      try {
        if (await chatCards.available(request.workspaceId)) {
          // Never attach another approver's AP3 request ID onto a shared multi-approver Chat card.
          const singleRecipientAp3 = recipients.length === 1 ? ap3ByUser.get(recipients[0]) : undefined;
          const delivered = await chatCards.postApprovalCard({
            workspace: request.workspaceId,
            recipients,
            requestId: request.id,
            stepId: step.id,
            title: request.title,
            requesterId: request.requesterId,
            requesterName,
            summary,
            link,
            ...(step.dueAt ? { dueAt: step.dueAt } : {}),
            ...(singleRecipientAp3 ? { ap3RequestId: singleRecipientAp3 } : {}),
          });
          const at = now();
          for (const d of delivered.deliveries) {
            await repository.putChatCard({
              workspaceId: request.workspaceId,
              messageId: d.messageId,
              conversationId: d.conversationId,
              requestId: request.id,
              stepId: step.id,
              recipientUserId: d.userId,
              createdAt: at,
            });
          }
        }
      } catch {
        // Chat delivery is best-effort when Chat is unavailable.
      }
    }

    // 3. Push + mail notification with structured Part K Attention payload
    if (notifications) {
      const currentNow = now();
      const nowDate = new Date(currentNow);
      const endOfTodayUtc = Date.UTC(
        nowDate.getUTCFullYear(),
        nowDate.getUTCMonth(),
        nowDate.getUTCDate(),
        23,
        59,
        59,
        999,
      );
      const dueTodayOrOverdue = typeof step.dueAt === "number" && step.dueAt <= endOfTodayUtc;
      const approveInput = { id: request.id, stepId: step.id, decision: "approved" as const };
      const rejectInput = { id: request.id, stepId: step.id, decision: "declined" as const };
      for (const { users, t, label, summary } of deliveries.values()) {
        await notifications.notify(context, {
          recipients: users,
          includeActor: true,
          app: "approvals",
          category: "approval",
          key: `approvals.assigned:${request.id}:${step.id}:${onlyUserIds ? recipients.join(",") : step.escalatedAt ?? 0}`,
          title: { id: "approvals.notify.assigned", params: { title: request.title, step: label, requester: requesterName } },
          body: { id: "approvals.notify.summary", params: { summary } },
          link,
          resource: { type: APPROVAL_REQUEST_RESOURCE, id: request.id },
          actor: request.requesterId,
          urgency: "high",
          ...(step.dueAt ? { expiresAt: step.dueAt } : {}),
          mail: {},
          attention: {
            kind: "approvals.request.assigned",
            level: dueTodayOrOverdue ? "P0" : "P1",
            ...(dueTodayOrOverdue
              ? { levelReason: t(step.dueAt! <= currentNow ? "approvals.attention.overdue" : "approvals.attention.today") }
              : {}),
            decision: true,
            actions: [
              {
                id: "approve",
                label: t("approvals.attention.approve"),
                capability: "approvals.request.decide",
                input: approveInput,
                fingerprint: fingerprintOf("approvals.request.decide", approveInput),
                primary: true,
                style: "primary",
              },
              {
                id: "reject",
                label: t("approvals.attention.reject"),
                capability: "approvals.request.decide",
                input: rejectInput,
                fingerprint: fingerprintOf("approvals.request.decide", rejectInput),
                destructive: true,
                style: "destructive",
              },
            ],
            ...(step.dueAt ? { deadlineAt: step.dueAt } : {}),
            account: `${label} — ${summary}`,
            secondLevelLinks: [{ kind: "approval", label: t("approvals.attention.open"), href: link }],
            canUndo: false,
          },
        }).catch(() => undefined);
      }
    }

    // 4. To-do reminders for each active approver
    const todos = options.todos?.();
    if (todos) {
      for (const uid of recipients) {
        const { t, label, summary } = byUser.get(uid)!;
        await todos.upsertApprovalTodo(context, {
          assigneeId: uid,
          approvalId: request.id,
          title: t("approvals.attention.todo", { title: request.title }),
          notes: `${label} — ${summary}`,
          ...(step.dueAt ? { dueAt: step.dueAt } : {}),
        }).catch(() => undefined);
      }
    }
  }

  async function completeTodosForUsers(workspaceId: string, requestId: string, userIds: string[]): Promise<void> {
    const todos = options.todos?.();
    if (!todos) return;
    for (const uid of userIds) {
      await todos.completeApprovalTodo(workspaceId, uid, requestId).catch(() => undefined);
    }
  }

  async function recordLearningTrajectory(
    context: ExecutionContext,
    request: StoredApprovalRequest,
    outcome: "approved" | "declined" | "edited",
    steps: StoredApprovalStep[],
  ): Promise<void> {
    const learning = options.learning?.();
    if (!learning) return;
    const capabilityIds = ["approvals.request.create"];
    const approvalSteps: { capability: string; decision: "approved" | "declined"; at: number }[] = [];
    for (const s of steps) {
      for (const d of s.decisions) {
        if (d.decision === "returned") {
          capabilityIds.push("approvals.request.return");
        } else {
          capabilityIds.push("approvals.request.decide");
          approvalSteps.push({ capability: "approvals.request.decide", decision: d.decision, at: d.decidedAt });
        }
      }
    }
    if (request.resubmissionCount > 0) capabilityIds.push("approvals.request.resubmit");
    await learning.recordTrajectory(context, {
      app: "approvals",
      outcome,
      capabilityIds,
      objectTypes: [APPROVAL_REQUEST_RESOURCE, ...(request.templateId ? [APPROVAL_TEMPLATE_RESOURCE] : [])],
      approvals: approvalSteps,
      timings: { startedAt: request.createdAt, endedAt: now(), durationMs: Math.max(0, now() - request.createdAt) },
      audience: "private",
      sourceResourceType: APPROVAL_REQUEST_RESOURCE,
      sourceResourceId: request.id,
    }).catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // Request submission, decision, return, resubmit, withdraw, addApprover, comment

  // Persisted steps are snapshots. Only translate a known starter label with its original step reference.
  function displayStep(context: Pick<ExecutionContext, "localization">, request: StoredApprovalRequest, step: StoredApprovalStep, slug?: string) {
    const ids = request.resolvedChain.baseStepSpecIdsByStepId ?? request.resolvedChain.stepSpecIdsByStepId;
    const id = ids && typeof ids === "object" ? (ids as Record<string, unknown>)[step.id] : undefined;
    if (!slug || typeof id !== "string") return step.label;
    return starterText(slug, `node.${id}`, step.label, context.localization?.uiLocale);
  }

  function assignedNow(request: StoredApprovalRequest, steps: StoredApprovalStep[], actorId: string) {
    const active = steps.find(step => step.status === "active");
    return Boolean(request.status === "pending" && active && active.assignedUserIds.includes(actorId)
      && actorId !== request.requesterId && !active.decisions.some(d => d.userId === actorId && d.decision === "approved"));
  }

  // A copy recipient may read the request but cannot take over its decision.
  notifications?.registerHandoverCheck?.("approvals.request.assigned", async (workspace, resource, delegate) => {
    if (resource.type !== APPROVAL_REQUEST_RESOURCE) return false;
    const request = await repository.getRequest(workspace, resource.id);
    if (!request) return false;
    return assignedNow(request, await repository.listSteps(workspace, request.id), delegate);
  });

  async function buildRequestDetail(
    context: ExecutionContext,
    request: StoredApprovalRequest,
    steps: StoredApprovalStep[],
    template: StoredApprovalTemplate | undefined,
  ): Promise<ApprovalRequestDetail> {
    const comments = await repository.listComments(context.workspace, request.id);
    const userIds = new Set<string>([request.requesterId, ...request.copyToUserIds]);
    for (const s of steps) {
      for (const uid of s.assignedUserIds) userIds.add(uid);
      for (const m of s.assignedMeta) {
        userIds.add(m.userId);
        if (m.onBehalfOfUserId) userIds.add(m.onBehalfOfUserId);
      }
      for (const d of s.decisions) {
        userIds.add(d.userId);
        if (d.onBehalfOfUserId) userIds.add(d.onBehalfOfUserId);
      }
    }
    for (const c of comments) userIds.add(c.authorId);

    const people = await peopleMap(context.workspace, userIds);
    const versionSnap =
      request.templateId && request.templateVersion
        ? await repository.getTemplateVersion(context.workspace, request.templateId, request.templateVersion)
        : undefined;

    const actorId = context.actor.id;
    const isAssignedNow = assignedNow(request, steps, actorId);
    const isTemplateAdmin = Boolean(template?.templateAdminIds.includes(actorId));
    const isRequester = request.requesterId === actorId;

    const stepViews: ApprovalStepView[] = steps.map((s) => {
      const metaByUser = new Map(s.assignedMeta.map((m) => [m.userId, m]));
      return {
        id: s.id,
        requestId: s.requestId,
        stepOrder: s.stepOrder,
        label: displayStep(context, request, s, template?.slug),
        mode: s.mode,
        status: s.status,
        targetSpec: s.targetSpec,
        assignedUsers: s.assignedUserIds.map((uid) => {
          const meta = metaByUser.get(uid);
          return {
            userId: uid,
            name: nameOf(people, uid),
            ...(meta?.roleId ? { roleId: meta.roleId } : {}),
            ...(meta?.roleName ? { roleName: meta.roleName } : {}),
            ...(meta?.onBehalfOfUserId ? { onBehalfOfUserId: meta.onBehalfOfUserId, onBehalfOfName: meta.onBehalfOfName ?? nameOf(people, meta.onBehalfOfUserId) } : {}),
          };
        }),
        activeAt: s.activeAt,
        dueAt: s.dueAt,
        remindedAt: s.remindedAt,
        escalatedAt: s.escalatedAt,
        decisions: s.decisions.map((d) => ({
          ...d,
          userName: d.userName ?? nameOf(people, d.userId),
          ...(d.onBehalfOfUserId ? { onBehalfOfName: d.onBehalfOfName ?? nameOf(people, d.onBehalfOfUserId) } : {}),
        })),
        ap3RequestId: metaByUser.get(actorId)?.ap3RequestId ?? s.ap3RequestId,
        ...(s.notes.length ? { notes: s.notes } : {}),
      };
    });

    const schema = versionSnap?.formSchema ?? template?.formSchema;
    const name = versionSnap?.name ?? template?.name;
    const commentViews: ApprovalCommentView[] = comments.map((c) => ({
      id: c.id,
      requestId: c.requestId,
      authorId: c.authorId,
      authorName: nameOf(people, c.authorId),
      body: c.body,
      kind: c.kind,
      createdAt: c.createdAt,
    }));

    const flowId =
      typeof request.resolvedChain.flowId === "string"
        ? request.resolvedChain.flowId
        : (versionSnap?.flowId ?? template?.flowId ?? undefined);
    const flowRunId =
      typeof request.resolvedChain.flowRunId === "string" ? request.resolvedChain.flowRunId : undefined;

    return {
      id: request.id,
      workspaceId: request.workspaceId,
      templateId: request.templateId,
      templateVersion: request.templateVersion,
      templateName: name ? savedStarterText(template?.slug ?? "", "name", name, context.localization?.uiLocale) : null,
      ...(flowId ? { flowId } : {}),
      ...(flowRunId ? { flowRunId } : {}),
      subjectKind: request.subjectKind,
      subjectRefId: request.subjectRefId,
      title: request.title,
      requesterId: request.requesterId,
      requesterName: nameOf(people, request.requesterId),
      requesterDepartmentId: request.requesterDepartmentId,
      status: request.status,
      ...(template ? { templateSlug: template.slug } : {}),
      ...(schema ? { formSchema: starterSchema(template?.slug ?? "", schema, context.localization?.uiLocale) } : {}),
      formValues: request.formValues,
      attachments: request.attachments,
      copyTo: request.copyToUserIds.map((uid) => ({ userId: uid, name: nameOf(people, uid) })),
      currentStepIndex: request.currentStepIndex,
      steps: stepViews,
      comments: commentViews,
      resubmissionCount: request.resubmissionCount,
      canDecide: isAssignedNow && !agentCall(context),
      canReturn: isAssignedNow && !agentCall(context),
      canWithdraw: isRequester && (request.status === "pending" || request.status === "returned"),
      canResubmit: isRequester && request.status === "returned",
      canAddApprover: request.status === "pending" && (isAssignedNow || isTemplateAdmin) && !agentCall(context),
      canComment: true,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
      completedAt: request.completedAt,
    };
  }

  async function createRequest(
    context: ExecutionContext,
    input: {
      templateId: string;
      title?: string;
      formValues: Record<string, unknown>;
      attachments?: ApprovalAttachment[];
      copyToUserIds?: string[];
    },
  ): Promise<ApprovalRequestDetail> {
    const template = await repository.getTemplate(context.workspace, input.templateId);
    if (!template) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    if (template.status !== "published") {
      throw new WorkspaceError("precondition_failed", await message(context, "approvals.error.unpublished"));
    }
    const lockedVersion = template.activeVersion;
    const versionSnap = lockedVersion > 0
      ? await repository.getTemplateVersion(context.workspace, template.id, lockedVersion)
      : undefined;
    if (!(await canSubmitTemplate(context, template, versionSnap?.submitterAudience))) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.audience"));
    }

    const rules = await loadRulesForRequest(context.workspace, template, lockedVersion, context.actor.id);
    const preview = await resolveApprovalChain(
      {
        repository, memberships, orgRoles: options.orgRoles, calendarOoo: options.calendarOoo, now,
        localization: context.localization, templateSlug: template.slug,
      },
      context.workspace,
      context.actor.id,
      rules,
      input.formValues ?? {},
    );

    if (preview.blockingErrors.length > 0) {
      throw new WorkspaceError("precondition_failed", preview.blockingErrors.join(" "), {
        detail: { blockingErrors: preview.blockingErrors, warnings: preview.warnings },
      });
    }

    const at = now();
    const requestId = randomUUID();
    const deptChain = memberships?.departmentChain
      ? await memberships.departmentChain(context.workspace, { user: context.actor.id }).catch(() => [])
      : [];
    const primaryDeptId = deptChain.length ? deptChain[deptChain.length - 1] : null;
    const rawExtraCopyTo = [...new Set((input.copyToUserIds ?? []).filter(Boolean))];
    const validExtraCopyTo: string[] = [];
    for (const uid of rawExtraCopyTo) {
      if (await activeMemberCheck(context.workspace, uid)) validExtraCopyTo.push(uid);
    }
    const copyToUserIds = [...new Set([...preview.copyTo.map((c) => c.userId), ...validExtraCopyTo])];

    const title =
      input.title?.trim() ||
      (typeof preview.computedValues.title === "string" && preview.computedValues.title.trim()) ||
      `${savedStarterText(template.slug, "name", rules.templateName, context.localization?.uiLocale)}${preview.amount !== undefined ? ` — ${preview.currency ?? ""} ${preview.amount}`.trimEnd() : ""}`;

    const escalateMs = rules.specialCases.timeouts.escalateAfterHours * 3_600_000;

    // Build concrete step rows; first non-skipped step starts as "active", subsequent steps start as "waiting"!
    const steps: StoredApprovalStep[] = [];
    const stepSpecIdsByStepId: Record<string, string> = {};
    const baseStepSpecIdsByStepId: Record<string, string> = {};
    let activatedIndex = -1;
    for (const s of preview.steps) {
      const skipped = Boolean(s.skippedReason || s.approvers.length === 0);
      const isFirstActive = !skipped && activatedIndex === -1;
      if (isFirstActive) activatedIndex = s.stepOrder;
      const meta: StoredStepAssigneeMeta[] = s.approvers.map((a) => ({
        userId: a.userId,
        ...(a.roleId ? { roleId: a.roleId } : {}),
        ...(a.roleName ? { roleName: a.roleName } : {}),
        ...(a.delegatedFromUserId ? { onBehalfOfUserId: a.delegatedFromUserId, onBehalfOfName: a.delegatedFromName } : {}),
      }));
      const concreteStepId = randomUUID();
      stepSpecIdsByStepId[concreteStepId] = s.stepSpecId;
      baseStepSpecIdsByStepId[concreteStepId] = s.baseStepSpecId ?? s.stepSpecId;
      steps.push({
        id: concreteStepId,
        workspaceId: context.workspace,
        requestId,
        stepOrder: s.stepOrder,
        label: s.label,
        mode: s.mode,
        status: skipped ? "skipped" : isFirstActive ? "active" : "waiting",
        targetSpec: s.target,
        assignedUserIds: s.approvers.map((a) => a.userId),
        assignedMeta: meta,
        activeAt: isFirstActive ? at : null,
        dueAt: isFirstActive ? at + escalateMs : null,
        remindedAt: null,
        escalatedAt: null,
        decisions: [],
        ap3RequestId: null,
        notes: [...(s.notes ?? []), ...(s.skippedReason ? [s.skippedReason] : [])],
      });
    }

    // Defensive security invariant (Finding #1): NEVER auto-approve when zero active non-submitter steps remain!
    const activeStep = steps.find((s) => s.status === "active" && s.assignedUserIds.some((uid) => uid !== context.actor.id));
    if (!activeStep || activatedIndex === -1) {
      throw new WorkspaceError(
        "precondition_failed",
        await message(context, "approvals.record.none"),
      );
    }

    const request: StoredApprovalRequest = {
      id: requestId,
      workspaceId: context.workspace,
      templateId: template.id,
      templateVersion: lockedVersion,
      subjectKind: "template",
      subjectRefId: template.id,
      title,
      requesterId: context.actor.id,
      requesterDepartmentId: primaryDeptId,
      status: "pending",
      formValues: preview.computedValues,
      attachments: input.attachments ?? [],
      copyToUserIds,
      currentStepIndex: activatedIndex,
      resolvedChain: {
        amount: preview.amount,
        currency: preview.currency,
        appliedOverrideDepartmentId: preview.appliedOverrideDepartmentId,
        warnings: preview.warnings,
        stepSpecIdsByStepId,
        baseStepSpecIdsByStepId,
        ...(versionSnap?.flowId || template.flowId ? { flowId: versionSnap?.flowId ?? template.flowId } : {}),
      },
      resubmissionCount: 0,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
    };

    await repository.atomically(async (store) => {
      await store.putRequest(request);
      for (const s of steps) await store.putStep(s);
      await events.publish(context, approvalsEvents.requestCreated.type, {
        requestId: request.id,
        templateId: request.templateId,
        templateVersion: request.templateVersion,
        title: request.title,
        requesterId: request.requesterId,
        subjectKind: request.subjectKind,
        status: request.status,
      }, { subject: request.id });

      await events.publish(context, approvalsEvents.requestAssigned.type, {
        requestId: request.id,
        stepId: activeStep.id,
        stepOrder: activeStep.stepOrder,
        stepLabel: activeStep.label,
        assignedUserIds: activeStep.assignedUserIds,
        dueAt: activeStep.dueAt,
      }, { subject: request.id });
    });

    // Launch the real Flows engine run backing this approval chain (Owner Decision A4, Part B.3).
    const startedFlowRun = await startBackingFlowRun(context, {
      template,
      versionSnap,
      rules,
      request,
      steps,
      stepSpecIdsByStepId,
      baseStepSpecIdsByStepId,
      deptChain,
      amount: preview.amount,
      currency: preview.currency,
    });
    if (startedFlowRun) {
      request.resolvedChain = {
        ...request.resolvedChain,
        flowId: startedFlowRun.flowId,
        flowRunId: startedFlowRun.flowRunId,
        flowRevision: startedFlowRun.revision,
      };
      await repository.putRequest(request);
    }

    await notifyStepAssigned(context, request, activeStep, rules.templateName, template.slug);
    if (copyToUserIds.length && notifications) {
      await notifications.notify(context, {
        recipients: copyToUserIds,
        includeActor: false,
        app: "approvals",
        category: "approval",
        key: `approvals.copyto:${request.id}`,
        title: { id: "approvals.notify.copied", params: { title: request.title } },
        link: `/#/approvals/${request.id}`,
        resource: { type: APPROVAL_REQUEST_RESOURCE, id: request.id },
        actor: request.requesterId,
      }).catch(() => undefined);
    }

    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: request.id },
      resourceRevision: lockedVersion,
    });

    // Z.2 / BP73: Register this approval request as a structured decision without copying the approval record.
    // Strictly expose ONLY active/reached step approvers as deciders (never future waiting-step approvers, B.4).
    const reachedApproverIds = [...new Set(steps.filter((s) => s.status !== "waiting").flatMap((s) => s.assignedUserIds).filter(Boolean))];
    await options.decisionSources?.()?.propose(context, {
      sourceKind: "approval",
      sourceModule: "approvals",
      sourceRef: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: request.id },
      sourcePath: "structured",
      question: request.title,
      typeId: template.slug,
      typeSlug: template.slug,
      ownerId: request.requesterId,
      deciderIds: reachedApproverIds,
      informedIds: copyToUserIds,
      ...(primaryDeptId ? { departmentId: primaryDeptId } : {}),
      fields: {
        approvalRequestId: request.id,
        templateId: template.id,
        templateSlug: template.slug,
        templateName: template.name,
        ...(preview.amount !== undefined ? { amount: preview.amount } : {}),
        ...(preview.currency ? { currency: preview.currency } : {}),
      },
    }).catch(() => undefined);

    const freshSteps = await repository.listSteps(context.workspace, request.id);
    return buildRequestDetail(context, request, freshSteps, template);
  }

  /** Verifies the hard AX1 security invariant for agent calls to `approvals.request.decide`. */
  async function verifyAgentDecisionDelegation(
    context: ExecutionContext,
    request: StoredApprovalRequest,
    decision: "approved" | "declined",
    templateDefaultCurrency?: string,
  ): Promise<{ id: string; name: string; delegationId: string } | undefined> {
    if (!agentCall(context)) return undefined;

    const t = await approvalMessages(context);
    const refused = (reason?: string) =>
      new WorkspaceError(
        "forbidden",
        reason ?? t("approvals.error.agentDenied"),
        { detail: { resolution: "approve_yourself" }, retryable: false },
      );

    // Only the person's own personal Workspace Agent (never an OAuth app, service account, or bare agent).
    if (context.actor.kind !== "person" || !context.actor.agent || context.delegation) {
      throw refused();
    }
    // Verify the personal agent's account is active, unpaused (AGP-041), and belongs to this person!
    const agentAccounts = options.agentAccounts?.();
    if (agentAccounts) {
      const account = await agentAccounts.of(context.workspace, context.actor.agent.id).catch(() => undefined);
      if (!account || !account.active || account.pausedAt !== undefined || account.person !== context.actor.id) {
        throw refused(await message(context, "approvals.error.paused"));
      }
    }
    if (!request.templateId) {
      throw refused(await message(context, "approvals.error.adHoc"));
    }
    const del = await repository.getAgentDelegation(context.workspace, context.actor.id, request.templateId);
    const currentMs = now();
    if (!del || !del.active) throw refused();
    if (del.expiresAt !== null && currentMs > del.expiresAt) {
      throw refused(await message(context, "approvals.error.expired"));
    }
    if (del.agentId && del.agentId !== context.actor.agent.id) {
      throw refused(await message(context, "approvals.error.agent"));
    }
    if (decision === "approved" && !del.allowApprove) throw refused(await message(context, "approvals.error.allowApprove"));
    if (decision === "declined" && !del.allowDecline) throw refused(await message(context, "approvals.error.allowDecline"));

    if (del.maxAmount !== null) {
      if (!Number.isFinite(del.maxAmount) || del.maxAmount < 0) {
        throw refused(await message(context, "approvals.error.limit"));
      }
      const reqAmount = typeof request.resolvedChain.amount === "number" ? request.resolvedChain.amount : 0;
      if (!Number.isFinite(reqAmount) || reqAmount < 0) {
        throw refused(await message(context, "approvals.error.amount"));
      }
      const fallbackCurrency = templateDefaultCurrency?.trim().toUpperCase() || "USD";
      const reqCurrency =
        (typeof request.resolvedChain.currency === "string" && request.resolvedChain.currency.trim().toUpperCase()) ||
        fallbackCurrency;
      const expectedCurrency = (del.currency?.trim().toUpperCase()) || fallbackCurrency;
      if (expectedCurrency !== reqCurrency) {
        throw refused(await message(context, "approvals.error.currency", { expectedCurrency, reqCurrency }));
      }
      if (reqAmount > del.maxAmount) {
        throw refused(await message(context, "approvals.error.exceeded", { reqAmount, reqCurrency, maxAmount: del.maxAmount, expectedCurrency }));
      }
    }
    return { id: context.actor.agent.id, name: context.actor.agent.name, delegationId: del.id };
  }

  /** Runtime SoD check: prevents a user from deciding a step that conflicts with an earlier step they already approved. */
  async function assertNoRuntimeSodConflict(
    context: ExecutionContext,
    activeStep: StoredApprovalStep,
    allSteps: StoredApprovalStep[],
    enforceRoleConflicts: boolean,
  ): Promise<void> {
    if (!enforceRoleConflicts) return;
    const { workspace: workspaceId, actor: { id: actorId } } = context;
    const orgRoles = options.orgRoles?.();
    if (!orgRoles) return;
    const heldRoles = await orgRoles.rolesHeldBy(workspaceId, actorId).catch(() => []);
    const activeRoles = new Set<string>(heldRoles);
    const activeMeta = activeStep.assignedMeta.find((m) => m.userId === actorId);
    if (activeMeta?.roleId) activeRoles.add(activeMeta.roleId);
    if (!activeRoles.size) return;

    for (const prior of allSteps) {
      if (prior.id === activeStep.id) continue;
      if (!prior.decisions.some((d) => d.userId === actorId && d.decision === "approved")) continue;
      const priorRoles = new Set<string>(heldRoles);
      const priorMeta = prior.assignedMeta.find((m) => m.userId === actorId);
      if (priorMeta?.roleId) priorRoles.add(priorMeta.roleId);
      for (const rA of priorRoles) {
        for (const rB of activeRoles) {
          if (rA === rB) continue;
          const conflict = await orgRoles.conflictsBetween(workspaceId, rA, rB).catch(() => undefined);
          if (conflict) {
            throw new WorkspaceError(
              "forbidden",
              await message(context, "approvals.error.sod", { reason: conflict.reason ? ` (${conflict.reason})` : "" }),
            );
          }
        }
      }
    }
  }

  async function decideRequest(
    context: ExecutionContext,
    input: {
      requestId: string;
      decision: "approved" | "declined";
      comment?: string;
      stepId?: string;
      via?: ApprovalStepDecision["via"];
      ap3RequestId?: string;
    },
  ): Promise<ApprovalRequestDetail> {
    // Gate on strict B.4 read audience FIRST (uniform 404 prevents existence/status oracle) and run authorization.check!
    const { request, steps, template } = await assertCanReadRequest(context, input.requestId);
    const versionSnap =
      request.templateId && request.templateVersion
        ? await repository.getTemplateVersion(context.workspace, request.templateId, request.templateVersion)
        : undefined;

    // HARD SECURITY INVARIANT: check agent standing + never-list / AX1 explicit template delegation!
    const decidedByAgent = await verifyAgentDecisionDelegation(
      context,
      request,
      input.decision,
      versionSnap?.formSchema.defaultCurrency ?? template?.formSchema.defaultCurrency,
    );

    if (request.requesterId === context.actor.id) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.self"));
    }
    if (request.status !== "pending") {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.already", { status: await message(context, `approvals.summary.status.${request.status}`) }));
    }

    const activeStep = input.stepId
      ? steps.find((s) => s.id === input.stepId && s.status === "active")
      : steps.find((s) => s.status === "active");
    if (!activeStep) {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.inactive"));
    }
    if (!activeStep.assignedUserIds.includes(context.actor.id)) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.assigned"));
    }
    if (activeStep.decisions.some((d) => d.userId === context.actor.id && d.decision === "approved")) {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.decided"));
    }

    const specialCases = normalizeSpecialCases(versionSnap?.specialCases ?? template?.specialCases);

    await assertNoRuntimeSodConflict(context, activeStep, steps, specialCases.separationOfDuties.enforceRoleConflicts);

    const at = now();
    const meta = activeStep.assignedMeta.find((m) => m.userId === context.actor.id);
    const actorAp3Id = meta?.ap3RequestId;
    const people = await peopleMap(context.workspace, [context.actor.id, ...(meta?.onBehalfOfUserId ? [meta.onBehalfOfUserId] : [])]);

    const decisionRecord: ApprovalStepDecision = {
      userId: context.actor.id,
      userName: nameOf(people, context.actor.id),
      decision: input.decision,
      ...(input.comment?.trim() ? { comment: input.comment.trim() } : {}),
      ...(meta?.onBehalfOfUserId
        ? { onBehalfOfUserId: meta.onBehalfOfUserId, onBehalfOfName: meta.onBehalfOfName ?? nameOf(people, meta.onBehalfOfUserId) }
        : {}),
      ...(decidedByAgent ? { decidedByAgent } : {}),
      decidedAt: at,
      via: input.via ?? (context.channel === "mcp" ? "mcp" : context.channel === "cli" ? "cli" : context.channel === "automation" ? "automation" : "web"),
      ...(input.ap3RequestId || actorAp3Id || activeStep.ap3RequestId ? { ap3RequestId: input.ap3RequestId ?? actorAp3Id ?? activeStep.ap3RequestId! } : {}),
    };

    const updatedDecisions = [...activeStep.decisions, decisionRecord];
    const stepDone =
      input.decision === "declined" ||
      activeStep.mode === "any_one" ||
      activeStep.assignedUserIds.every((uid) => updatedDecisions.some((d) => d.userId === uid && d.decision === "approved"));

    // Update per-approver AP3 tracking cleanly: when step stays open ("all" mode), keep undecided approvers' AP3 tokens live!
    const nextAssignedMeta: StoredStepAssigneeMeta[] = activeStep.assignedMeta.map((m) => {
      if (stepDone || m.userId === context.actor.id) {
        const copy = { ...m };
        delete copy.ap3RequestId;
        return copy;
      }
      return { ...m };
    });
    const remainingAp3 = stepDone ? null : (nextAssignedMeta.find((m) => m.ap3RequestId)?.ap3RequestId ?? null);

    const updatedActiveStep: StoredApprovalStep = {
      ...activeStep,
      status: !stepDone ? "active" : input.decision === "declined" ? "declined" : "approved",
      assignedMeta: nextAssignedMeta,
      ap3RequestId: remainingAp3,
      decisions: updatedDecisions,
    };

    // Determine next active step(s), applying Special Case 2 (duplicate approver auto-pass) STRICTLY within the current submission cycle! (Finding #5)
    const lastReturnedOrder = steps.reduce(
      (maxOrder, s) => (s.status === "returned" ? Math.max(maxOrder, s.stepOrder) : maxOrder),
      -1,
    );
    const approvedUsersSoFar = new Set<string>();
    for (const s of steps) {
      if (s.stepOrder <= lastReturnedOrder) continue;
      const decs = s.id === activeStep.id ? updatedDecisions : s.decisions;
      for (const d of decs) if (d.decision === "approved") approvedUsersSoFar.add(d.userId);
    }

    const stepsToSave: StoredApprovalStep[] = [updatedActiveStep];
    let nextActiveStep: StoredApprovalStep | undefined;
    let nextStatus: ApprovalRequestStatus = request.status;
    let nextStepIndex = request.currentStepIndex;
    let completedAt: number | null = request.completedAt;

    if (stepDone && input.decision === "declined") {
      nextStatus = "declined";
      completedAt = at;
    } else if (stepDone && input.decision === "approved") {
      const escalateMs = specialCases.timeouts.escalateAfterHours * 3_600_000;
      const laterSteps = steps.filter((s) => s.stepOrder > activeStep.stepOrder && s.status === "waiting");
      for (const candidate of laterSteps) {
        const canAutoPass =
          specialCases.duplicateApprover === "auto_pass" &&
          candidate.assignedUserIds.length > 0 &&
          (candidate.mode === "any_one"
            ? candidate.assignedUserIds.some((uid) => approvedUsersSoFar.has(uid))
            : candidate.assignedUserIds.every((uid) => approvedUsersSoFar.has(uid)));

        if (canAutoPass) {
          const matchedUser = candidate.assignedUserIds.find((uid) => approvedUsersSoFar.has(uid))!;
          const autoPeople = await peopleMap(context.workspace, [matchedUser]);
          const matchedName = nameOf(autoPeople, matchedUser);
          const t = await approvalMessages(context);
          stepsToSave.push({
            ...candidate,
            status: "auto_passed",
            activeAt: at,
            decisions: [
              ...candidate.decisions,
              {
                userId: matchedUser,
                userName: matchedName,
                decision: "approved",
                comment: t("approvals.record.autoComment", { name: matchedName }),
                decidedAt: at,
                via: "automation",
              },
            ],
            notes: [...candidate.notes, t("approvals.record.autoPassed", { name: matchedName })],
          });
          continue;
        }
        nextActiveStep = {
          ...candidate,
          status: "active",
          activeAt: at,
          dueAt: at + escalateMs,
        };
        stepsToSave.push(nextActiveStep);
        nextStepIndex = candidate.stepOrder;
        break;
      }
      if (!nextActiveStep) {
        nextStatus = "approved";
        completedAt = at;
      }
    }

    const updatedRequest: StoredApprovalRequest = {
      ...request,
      status: nextStatus,
      currentStepIndex: nextStepIndex,
      updatedAt: at,
      completedAt,
    };

    await repository.atomically(async (store) => {
      await store.putRequest(updatedRequest);
      for (const s of stepsToSave) await store.putStep(s);
      await events.publish(context, approvalsEvents.requestDecided.type, {
        requestId: updatedRequest.id,
        stepId: activeStep.id,
        decision: input.decision,
        decidedBy: context.actor.id,
        onBehalfOfUserId: meta?.onBehalfOfUserId ?? null,
        comment: input.comment?.trim() ?? null,
        status: updatedRequest.status,
      }, { subject: updatedRequest.id });

      if (nextActiveStep) {
        await events.publish(context, approvalsEvents.requestAssigned.type, {
          requestId: updatedRequest.id,
          stepId: nextActiveStep.id,
          stepOrder: nextActiveStep.stepOrder,
          stepLabel: nextActiveStep.label,
          assignedUserIds: nextActiveStep.assignedUserIds,
          dueAt: nextActiveStep.dueAt,
        }, { subject: updatedRequest.id });
      }

      if (updatedRequest.status === "approved" || updatedRequest.status === "declined") {
        await events.publish(context, approvalsEvents.requestCompleted.type, {
          requestId: updatedRequest.id,
          templateId: updatedRequest.templateId,
          outcome: updatedRequest.status,
          requesterId: updatedRequest.requesterId,
          completedAt: at,
        }, { subject: updatedRequest.id });
      }
    });

    // Post-commit side effects: advance the real Flows engine run, withdraw open AP3 requests & complete To-dos.
    if (stepDone) {
      await advanceBackingFlowStep(
        context,
        updatedRequest,
        activeStep.id,
        input.decision,
        { id: context.actor.id, name: nameOf(people, context.actor.id) },
        input.comment?.trim(),
      );
      for (const s of stepsToSave) {
        if (s.status === "auto_passed") {
          await advanceBackingFlowStep(context, updatedRequest, s.id, "auto_passed");
        }
      }
      await withdrawStepAp3Requests(context.workspace, activeStep, `Step decided as ${input.decision}.`, input.ap3RequestId);
    } else if (actorAp3Id && actorAp3Id !== input.ap3RequestId && requests) {
      await requests.withdraw(context.workspace, actorAp3Id, `Approver decided as ${input.decision}.`).catch(() => undefined);
    }
    await completeTodosForUsers(context.workspace, request.id, stepDone ? activeStep.assignedUserIds : [context.actor.id]);

    if (nextActiveStep) {
      await notifyStepAssigned(context, updatedRequest, nextActiveStep, versionSnap?.name ?? template?.name, template?.slug);
      // Z.2 / BP73: Now that the next step is active, add its newly reached approvers to the linked decision's deciderIds.
      await options.decisionSources?.()?.propose(context, {
        sourceKind: "approval",
        sourceModule: "approvals",
        sourceRef: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: updatedRequest.id },
        sourcePath: "structured",
        question: updatedRequest.title,
        typeId: template?.slug,
        ownerId: updatedRequest.requesterId,
        deciderIds: nextActiveStep.assignedUserIds.filter(Boolean),
      }).catch(() => undefined);
    }
    if ((updatedRequest.status === "approved" || updatedRequest.status === "declined") && notifications) {
      const tellUsers = [...new Set([updatedRequest.requesterId, ...updatedRequest.copyToUserIds])];
      await notifications.notify(context, {
        recipients: tellUsers,
        includeActor: false,
        app: "approvals",
        category: "approval",
        key: `approvals.completed:${updatedRequest.id}:${updatedRequest.status}`,
        title: { id: "approvals.notify.completed", params: { title: updatedRequest.title, outcome: updatedRequest.status } },
        link: `/#/approvals/${updatedRequest.id}`,
        resource: { type: APPROVAL_REQUEST_RESOURCE, id: updatedRequest.id },
        actor: context.actor.id,
        mail: {},
      }).catch(() => undefined);
    }

    const freshSteps = await repository.listSteps(context.workspace, request.id);
    if (updatedRequest.status === "approved" || updatedRequest.status === "declined") {
      await recordLearningTrajectory(context, updatedRequest, updatedRequest.status, freshSteps);
      // Z.2 / BP73: Transition the linked decision to decided when the approval completes.
      await options.decisionSources?.()?.syncResolution(context, {
        sourceKind: "approval",
        sourceRef: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: updatedRequest.id },
        state: "decided",
        chosenOptionId: updatedRequest.status === "approved" ? "Approve" : "Decline",
        decidedBy: context.actor.id,
        decidedByKind: decidedByAgent ? "agent" : "person",
        rationale: input.comment?.trim() || `Approval ${updatedRequest.status} by ${nameOf(people, context.actor.id)}.`,
        gradedOutcome: "completed_in_business_terms",
      }).catch(() => undefined);
    }

    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: updatedRequest.id },
      ...(meta?.onBehalfOfUserId ? { onBehalfOf: meta.onBehalfOfUserId } : {}),
    });

    return buildRequestDetail(context, updatedRequest, freshSteps, template);
  }

  async function returnRequest(
    context: ExecutionContext,
    input: { requestId: string; comment: string; stepId?: string },
  ): Promise<ApprovalRequestDetail> {
    if (agentCall(context)) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.signIn"));
    }
    const comment = input.comment?.trim();
    if (!comment) throw new WorkspaceError("invalid_input", await message(context, "approvals.error.reason"));

    // Gate on strict B.4 read audience FIRST (uniform 404 prevents existence/status oracle).
    const { request, steps, template } = await assertCanReadRequest(context, input.requestId);
    if (request.status !== "pending") {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.return", { status: await message(context, `approvals.summary.status.${request.status}`) }));
    }
    const activeStep = input.stepId
      ? steps.find((s) => s.id === input.stepId && s.status === "active")
      : steps.find((s) => s.status === "active");
    if (!activeStep || !activeStep.assignedUserIds.includes(context.actor.id)) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.returnDenied"));
    }

    const at = now();
    const meta = activeStep.assignedMeta.find((m) => m.userId === context.actor.id);
    const people = await peopleMap(context.workspace, [context.actor.id, ...(meta?.onBehalfOfUserId ? [meta.onBehalfOfUserId] : [])]);
    const returnDecision: ApprovalStepDecision = {
      userId: context.actor.id,
      userName: nameOf(people, context.actor.id),
      decision: "returned",
      comment,
      ...(meta?.onBehalfOfUserId
        ? { onBehalfOfUserId: meta.onBehalfOfUserId, onBehalfOfName: meta.onBehalfOfName ?? nameOf(people, meta.onBehalfOfUserId) }
        : {}),
      decidedAt: at,
      via: "web",
    };

    const clearedMeta = activeStep.assignedMeta.map((m) => {
      const copy = { ...m };
      delete copy.ap3RequestId;
      return copy;
    });
    const updatedStep: StoredApprovalStep = {
      ...activeStep,
      status: "returned",
      assignedMeta: clearedMeta,
      ap3RequestId: null,
      decisions: [...activeStep.decisions, returnDecision],
    };
    const updatedRequest: StoredApprovalRequest = {
      ...request,
      status: "returned",
      updatedAt: at,
    };
    const returnComment: StoredApprovalComment = {
      id: randomUUID(),
      workspaceId: context.workspace,
      requestId: request.id,
      authorId: context.actor.id,
      body: comment,
      kind: "return_note",
      createdAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putRequest(updatedRequest);
      await store.putStep(updatedStep);
      await store.addComment(returnComment);
      await events.publish(context, approvalsEvents.requestReturned.type, {
        requestId: request.id,
        stepId: activeStep.id,
        returnedBy: context.actor.id,
        requesterId: request.requesterId,
        comment,
      }, { subject: request.id });
    });

    await advanceBackingFlowStep(
      context,
      updatedRequest,
      activeStep.id,
      "returned",
      { id: context.actor.id, name: nameOf(people, context.actor.id) },
      comment,
    );
    await withdrawStepAp3Requests(context.workspace, activeStep, `Returned to submitter: ${comment}`);
    await completeTodosForUsers(context.workspace, request.id, activeStep.assignedUserIds);

    if (notifications) {
      await notifications.notify(context, {
        recipients: [request.requesterId],
        includeActor: false,
        app: "approvals",
        category: "approval",
        key: `approvals.returned:${request.id}:${at}`,
        title: { id: "approvals.notify.returned", params: { title: request.title } },
        body: { id: "approvals.notify.summary", params: { summary: comment } },
        link: `/#/approvals/${request.id}`,
        resource: { type: APPROVAL_REQUEST_RESOURCE, id: request.id },
        actor: context.actor.id,
        mail: {},
      }).catch(() => undefined);
    }

    const freshSteps = await repository.listSteps(context.workspace, request.id);
    await recordLearningTrajectory(context, updatedRequest, "edited", freshSteps);
    return buildRequestDetail(context, updatedRequest, freshSteps, template);
  }

  async function resubmitRequest(
    context: ExecutionContext,
    input: {
      requestId: string;
      title?: string;
      formValues: Record<string, unknown>;
      attachments?: ApprovalAttachment[];
      note?: string;
    },
  ): Promise<ApprovalRequestDetail> {
    // Gate on strict B.4 read audience FIRST (uniform 404 prevents existence/status oracle).
    const { request, steps: existingSteps, template } = await assertCanReadRequest(context, input.requestId);
    if (request.requesterId !== context.actor.id) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.resubmitDenied"));
    }
    if (request.status !== "returned") {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.resubmit", { status: await message(context, `approvals.summary.status.${request.status}`) }));
    }
    if (!request.templateId || !request.templateVersion) {
      throw new WorkspaceError("precondition_failed", await message(context, "approvals.error.version"));
    }
    if (!template) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));

    // Re-evaluate under the EXACT locked templateVersion that the request originally started with!
    const rules = await loadRulesForRequest(context.workspace, template, request.templateVersion, request.requesterId);
    const preview = await resolveApprovalChain(
      {
        repository, memberships, orgRoles: options.orgRoles, calendarOoo: options.calendarOoo, now,
        localization: context.localization, templateSlug: template.slug,
      },
      context.workspace,
      request.requesterId,
      rules,
      input.formValues ?? {},
    );
    if (preview.blockingErrors.length > 0) {
      throw new WorkspaceError("precondition_failed", preview.blockingErrors.join(" "), {
        detail: { blockingErrors: preview.blockingErrors },
      });
    }

    const at = now();
    const escalateMs = rules.specialCases.timeouts.escalateAfterHours * 3_600_000;
    const nextResubCount = request.resubmissionCount + 1;

    // Preserve ALL completed/returned historical steps intact; replace only unreached waiting steps and append the fresh review steps!
    const historicalSteps = existingSteps.filter((s) => s.status !== "waiting");
    const maxHistoricalOrder = historicalSteps.reduce((acc, s) => Math.max(acc, s.stepOrder), -1);
    const staleWaitingIds = existingSteps.filter((s) => s.status === "waiting").map((s) => s.id);

    // Retain the identifiers for previous rounds, but discard the references to unreached steps.
    function historicalIds(source: unknown) {
      const kept: Record<string, string> = {};
      if (source && typeof source === "object") {
        for (const step of historicalSteps) {
          const id = (source as Record<string, unknown>)[step.id];
          if (typeof id === "string") kept[step.id] = id;
        }
      }
      return kept;
    }
    const newSteps: StoredApprovalStep[] = [];
    const resubmitSpecIds = historicalIds(request.resolvedChain.stepSpecIdsByStepId);
    const resubmitBaseSpecIds = historicalIds(request.resolvedChain.baseStepSpecIdsByStepId);
    const t = await approvalMessages(context);
    let activatedStep: StoredApprovalStep | undefined;
    let nextOrder = maxHistoricalOrder + 1;
    for (const s of preview.steps) {
      const skipped = Boolean(s.skippedReason || s.approvers.length === 0);
      const isFirst = !skipped && !activatedStep;
      const meta: StoredStepAssigneeMeta[] = s.approvers.map((a) => ({
        userId: a.userId,
        ...(a.roleId ? { roleId: a.roleId } : {}),
        ...(a.roleName ? { roleName: a.roleName } : {}),
        ...(a.delegatedFromUserId ? { onBehalfOfUserId: a.delegatedFromUserId, onBehalfOfName: a.delegatedFromName } : {}),
      }));
      const concreteStepId = randomUUID();
      resubmitSpecIds[concreteStepId] = s.stepSpecId;
      resubmitBaseSpecIds[concreteStepId] = s.baseStepSpecId ?? s.stepSpecId;
      const step: StoredApprovalStep = {
        id: concreteStepId,
        workspaceId: context.workspace,
        requestId: request.id,
        stepOrder: nextOrder++,
        label: s.label,
        mode: s.mode,
        status: skipped ? "skipped" : isFirst ? "active" : "waiting",
        targetSpec: s.target,
        assignedUserIds: s.approvers.map((a) => a.userId),
        assignedMeta: meta,
        activeAt: isFirst ? at : null,
        dueAt: isFirst ? at + escalateMs : null,
        remindedAt: null,
        escalatedAt: null,
        decisions: [],
        ap3RequestId: null,
        notes: [...(s.notes ?? []), t("approvals.record.revision", { count: nextResubCount })],
      };
      if (isFirst) activatedStep = step;
      newSteps.push(step);
    }

    // Defensive security invariant (Finding #1): NEVER auto-approve when zero active non-submitter steps remain!
    if (!activatedStep || !activatedStep.assignedUserIds.some((uid) => uid !== request.requesterId)) {
      throw new WorkspaceError(
        "precondition_failed",
        t("approvals.record.noneAfter"),
      );
    }

    const prevRunIds = Array.isArray(request.resolvedChain.previousFlowRunIds)
      ? [...(request.resolvedChain.previousFlowRunIds as string[])]
      : [];
    if (typeof request.resolvedChain.flowRunId === "string") {
      prevRunIds.push(request.resolvedChain.flowRunId);
    }

    const updatedRequest: StoredApprovalRequest = {
      ...request,
      title: input.title?.trim() || request.title,
      status: "pending",
      formValues: preview.computedValues,
      attachments: input.attachments ?? request.attachments,
      currentStepIndex: activatedStep.stepOrder,
      resolvedChain: {
        ...request.resolvedChain,
        amount: preview.amount,
        currency: preview.currency,
        warnings: preview.warnings,
        stepSpecIdsByStepId: resubmitSpecIds,
        baseStepSpecIdsByStepId: resubmitBaseSpecIds,
        ...(prevRunIds.length ? { previousFlowRunIds: prevRunIds } : {}),
      },
      resubmissionCount: nextResubCount,
      updatedAt: at,
      completedAt: null,
    };

    const resubmitComment: StoredApprovalComment = {
      id: randomUUID(),
      workspaceId: context.workspace,
      requestId: request.id,
      authorId: context.actor.id,
      body: input.note?.trim() || t("approvals.record.resubmitted", { count: nextResubCount }),
      kind: "resubmit_note",
      createdAt: at,
    };

    await repository.atomically(async (store) => {
      // Rewrite steps cleanly: keep every historical step, drop unreached waiting steps from prior cycle, add fresh cycle steps.
      await store.deleteStepsForRequest(context.workspace, request.id);
      for (const h of historicalSteps) await store.putStep(h);
      for (const n of newSteps) await store.putStep(n);
      await store.putRequest(updatedRequest);
      await store.addComment(resubmitComment);

      await events.publish(context, approvalsEvents.requestAssigned.type, {
        requestId: request.id,
        stepId: activatedStep.id,
        stepOrder: activatedStep.stepOrder,
        stepLabel: activatedStep.label,
        assignedUserIds: activatedStep.assignedUserIds,
        dueAt: activatedStep.dueAt,
      }, { subject: request.id });
    });

    const resubmitDeptChain = memberships?.departmentChain
      ? await memberships.departmentChain(context.workspace, { user: request.requesterId }).catch(() => [])
      : [];
    const resubmitVersionSnap = await repository.getTemplateVersion(context.workspace, template.id, request.templateVersion);
    const restartedFlowRun = await startBackingFlowRun(context, {
      template,
      versionSnap: resubmitVersionSnap,
      rules,
      request: updatedRequest,
      steps: newSteps,
      stepSpecIdsByStepId: resubmitSpecIds,
      baseStepSpecIdsByStepId: resubmitBaseSpecIds,
      deptChain: resubmitDeptChain,
      amount: preview.amount,
      currency: preview.currency,
    });
    if (restartedFlowRun) {
      updatedRequest.resolvedChain = {
        ...updatedRequest.resolvedChain,
        flowId: restartedFlowRun.flowId,
        flowRunId: restartedFlowRun.flowRunId,
        flowRevision: restartedFlowRun.revision,
      };
      await repository.putRequest(updatedRequest);
    }

    void staleWaitingIds;
    await notifyStepAssigned(context, updatedRequest, activatedStep, rules.templateName, template.slug);

    const freshSteps = await repository.listSteps(context.workspace, request.id);
    return buildRequestDetail(context, updatedRequest, freshSteps, template);
  }

  async function withdrawRequest(
    context: ExecutionContext,
    input: { requestId: string; reason?: string },
  ): Promise<ApprovalRequestDetail> {
    // Gate on strict B.4 read audience FIRST (uniform 404 prevents existence/status oracle).
    const { request, steps, template } = await assertCanReadRequest(context, input.requestId);
    if (request.requesterId !== context.actor.id) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.withdrawDenied"));
    }
    if (request.status !== "pending" && request.status !== "returned") {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.withdraw", { status: await message(context, `approvals.summary.status.${request.status}`) }));
    }

    const at = now();
    const activeSteps = steps.filter((s) => s.status === "active");
    const updated: StoredApprovalRequest = {
      ...request,
      status: "withdrawn",
      updatedAt: at,
      completedAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putRequest(updated);
      if (input.reason?.trim()) {
        await store.addComment({
          id: randomUUID(),
          workspaceId: context.workspace,
          requestId: request.id,
          authorId: context.actor.id,
          body: await message(context, "approvals.record.withdrawn", { reason: input.reason.trim() }),
          kind: "system",
          createdAt: at,
        });
      }
      await events.publish(context, approvalsEvents.requestWithdrawn.type, {
        requestId: request.id,
        withdrawnBy: context.actor.id,
        reason: input.reason?.trim() ?? null,
      }, { subject: request.id });
    });

    for (const s of activeSteps) {
      await advanceBackingFlowStep(
        context,
        updated,
        s.id,
        "withdrawn",
        { id: context.actor.id, name: context.actor.name },
        input.reason?.trim(),
      );
      await withdrawStepAp3Requests(context.workspace, s, "Withdrawn by submitter.");
      await completeTodosForUsers(context.workspace, request.id, s.assignedUserIds);
    }

    await options.decisionSources?.()?.syncResolution(context, {
      sourceKind: "approval",
      sourceRef: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: updated.id },
      state: "withdrawn",
      rationale: input.reason?.trim() || "Approval request withdrawn.",
    }).catch(() => undefined);

    return buildRequestDetail(context, updated, steps, template);
  }

  async function addApprover(
    context: ExecutionContext,
    input: {
      requestId: string;
      userId: string;
      position?: "current_step" | "after_current";
      label?: string;
      note?: string;
    },
  ): Promise<ApprovalRequestDetail> {
    if (agentCall(context)) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.addSignIn"));
    }
    const { request, steps, template } = await assertCanReadRequest(context, input.requestId);
    if (request.status !== "pending") {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.add", { status: await message(context, `approvals.summary.status.${request.status}`) }));
    }
    const activeStep = steps.find((s) => s.status === "active");
    const t = await approvalMessages(context);
    const isActiveApprover = Boolean(activeStep?.assignedUserIds.includes(context.actor.id));
    const isTemplateAdmin = Boolean(template?.templateAdminIds.includes(context.actor.id));
    if (!isActiveApprover && !isTemplateAdmin) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.addDenied"));
    }
    if (input.userId === request.requesterId) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.addSelf"));
    }
    if (!(await activeMemberCheck(context.workspace, input.userId))) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.member"));
    }

    // Check BP57B SoD conflict between the new approver's roles and any already-decided/assigned roles they hold on this request!
    const orgRoles = options.orgRoles?.();
    if (orgRoles) {
      const candidateRoles = await orgRoles.rolesHeldBy(context.workspace, input.userId).catch(() => []);
      for (const s of steps) {
        if (s.status === "skipped") continue;
        if (!s.assignedUserIds.includes(input.userId) && !s.decisions.some((d) => d.userId === input.userId)) continue;
        const stepRoles = new Set<string>([
          ...s.assignedMeta.filter((m) => m.userId === input.userId && m.roleId).map((m) => m.roleId!),
          ...candidateRoles,
        ]);
        for (const rA of stepRoles) {
          for (const rB of candidateRoles) {
            if (rA === rB) continue;
            const conflict = await orgRoles.conflictsBetween(context.workspace, rA, rB).catch(() => undefined);
            if (conflict) {
              throw new WorkspaceError("forbidden", t("approvals.error.sodAdd", { reason: conflict.reason ?? t("approvals.error.roleConflict") }));
            }
          }
        }
      }
    }

    const at = now();
    const position = input.position ?? "current_step";
    let stepToNotify: StoredApprovalStep | undefined;
    let insertedAfterStep: StoredApprovalStep | undefined;
    let notifyOnlyUsers: string[] | undefined;

    await repository.atomically(async (store) => {
      if (position === "current_step" && activeStep) {
        if (activeStep.assignedUserIds.includes(input.userId)) {
          throw new WorkspaceError("conflict", await message(context, "approvals.error.duplicate"));
        }
        const updatedStep: StoredApprovalStep = {
          ...activeStep,
          assignedUserIds: [...activeStep.assignedUserIds, input.userId],
          assignedMeta: [...activeStep.assignedMeta, { userId: input.userId }],
          notes: [...activeStep.notes, t("approvals.record.added", { user: input.userId, actor: context.actor.id })],
        };
        stepToNotify = updatedStep;
        notifyOnlyUsers = [input.userId];
        await store.putStep(updatedStep);
      } else {
        // Insert a new step immediately after the current active step and shift later waiting steps!
        const insertOrder = (activeStep?.stepOrder ?? -1) + 1;
        const shifted = steps
          .filter((s) => s.stepOrder >= insertOrder)
          .map((s) => ({ ...s, stepOrder: s.stepOrder + 1 }));
        for (const s of shifted) await store.putStep(s);
        const inserted: StoredApprovalStep = {
          id: randomUUID(),
          workspaceId: context.workspace,
          requestId: request.id,
          stepOrder: insertOrder,
          label: input.label?.trim() || t("approvals.record.additional"),
          mode: "any_one",
          status: activeStep ? "waiting" : "active",
          targetSpec: { kind: "users", userIds: [input.userId] },
          assignedUserIds: [input.userId],
          assignedMeta: [{ userId: input.userId }],
          activeAt: activeStep ? null : at,
          dueAt: activeStep ? null : at + defaultTimeoutConfig().escalateAfterHours * 3_600_000,
          remindedAt: null,
          escalatedAt: null,
          decisions: [],
          ap3RequestId: null,
          notes: [t("approvals.record.inserted", { actor: context.actor.id })],
        };
        insertedAfterStep = inserted;
        if (!activeStep) stepToNotify = inserted;
        await store.putStep(inserted);
      }
      await store.putRequest({ ...request, updatedAt: at });
      await store.addComment({
        id: randomUUID(),
        workspaceId: context.workspace,
        requestId: request.id,
        authorId: context.actor.id,
        body: input.note?.trim() || t("approvals.record.addedNote", { position }),
        kind: "system",
        createdAt: at,
      });
      if (stepToNotify) {
        await events.publish(context, approvalsEvents.requestAssigned.type, {
          requestId: request.id,
          stepId: stepToNotify.id,
          stepOrder: stepToNotify.stepOrder,
          stepLabel: stepToNotify.label,
          assignedUserIds: stepToNotify.assignedUserIds,
          dueAt: stepToNotify.dueAt,
        }, { subject: request.id });
      }
    });

    if (insertedAfterStep) {
      const flowPort = options.flowApprovals?.();
      const flowRunId = typeof request.resolvedChain.flowRunId === "string" ? request.resolvedChain.flowRunId : undefined;
      if (flowPort?.insertApprovalStep && flowRunId) {
        await flowPort.insertApprovalStep(context, {
          flowRunId,
          afterStepId: activeStep?.id ?? null,
          step: {
            stepId: insertedAfterStep.id,
            label: insertedAfterStep.label,
            assignedUserIds: insertedAfterStep.assignedUserIds,
            dueAt: insertedAfterStep.dueAt,
          },
        }).catch(() => undefined);
      }
    }

    if (stepToNotify) {
      await notifyStepAssigned(context, request, stepToNotify, template?.name, template?.slug, notifyOnlyUsers);
      await options.decisionSources?.()?.propose(context, {
        sourceKind: "approval",
        sourceModule: "approvals",
        sourceRef: { workspace: context.workspace, type: APPROVAL_REQUEST_RESOURCE, id: request.id },
        sourcePath: "structured",
        question: request.title,
        typeId: template?.slug,
        ownerId: request.requesterId,
        deciderIds: stepToNotify.assignedUserIds.filter(Boolean),
      }).catch(() => undefined);
    }

    const freshSteps = await repository.listSteps(context.workspace, request.id);
    const freshReq = (await repository.getRequest(context.workspace, request.id))!;
    return buildRequestDetail(context, freshReq, freshSteps, template);
  }

  async function commentRequest(
    context: ExecutionContext,
    input: { requestId: string; body: string },
  ): Promise<ApprovalCommentView> {
    const rawBody = input.body?.trim();
    if (!rawBody) throw new WorkspaceError("invalid_input", await message(context, "approvals.error.comment"));
    const isAiComment = agentCall(context) || context.actor.kind === "service";
    const body = isAiComment && !hasExplicitAiDisclosureText(rawBody) ? `[${defaultExplicitLabel("en")}] ${rawBody}` : rawBody;
    const { request } = await assertCanReadRequest(context, input.requestId);
    const at = now();
    const stored: StoredApprovalComment = {
      id: randomUUID(),
      workspaceId: context.workspace,
      requestId: request.id,
      authorId: context.actor.id,
      body,
      kind: "comment",
      createdAt: at,
    };
    await repository.addComment(stored);
    const people = await peopleMap(context.workspace, [context.actor.id]);
    return {
      id: stored.id,
      requestId: stored.requestId,
      authorId: stored.authorId,
      authorName: nameOf(people, stored.authorId),
      body: stored.body,
      kind: stored.kind,
      createdAt: stored.createdAt,
    };
  }

  async function getRequest(context: ExecutionContext, requestId: string): Promise<ApprovalRequestDetail> {
    const { request, steps, template } = await assertCanReadRequest(context, requestId);
    return buildRequestDetail(context, request, steps, template);
  }

  // ---------------------------------------------------------------------------
  // Secretary Helpers: Summarize & Remind (B.2)

  async function summarizeRequest(
    context: ExecutionContext,
    input: { requestId: string; draftComment?: boolean },
  ): Promise<{
    requestId: string;
    title: string;
    status: ApprovalRequestStatus;
    summary: string;
    risks: string[];
    policyChecks: string[];
    suggestedComment?: string;
    decisionNotice: string;
  }> {
    const { request, steps, template } = await assertCanReadRequest(context, input.requestId);
    const detail = await buildRequestDetail(context, request, steps, template);
    const risks: string[] = [];
    const policyChecks: string[] = [];

    // The server has already computed the total, including structured currency and line-item answers.
    const amount = typeof request.resolvedChain.amount === "number" ? request.resolvedChain.amount : undefined;
    const currency = typeof request.resolvedChain.currency === "string"
      ? request.resolvedChain.currency : detail.formSchema?.defaultCurrency ?? "USD";
    const t = await approvalMessages(context);
    const display = formatters(context.localization ?? productLocalization);
    const total = amount !== undefined && Number.isFinite(amount) ? formatMoney(display, amount, currency) : undefined;
    if (total !== undefined && amount !== undefined) {
      policyChecks.push(t("approvals.summary.total", { amount: total }));
      const threshold = 10000;
      if (amount > threshold) risks.push(t("approvals.summary.high", { amount: total, limit: formatMoney(display, threshold, currency) }));
    }
    if (detail.resubmissionCount > 0) {
      risks.push(t("approvals.summary.returned", { count: detail.resubmissionCount }));
    }
    const active = detail.steps.find((s) => s.status === "active");
    if (active?.dueAt && now() > active.dueAt) risks.push(t("approvals.summary.overdue", { step: active.label }));
    if (detail.steps.some((s) => s.assignedUsers.some((u) => Boolean(u.onBehalfOfUserId)))) {
      policyChecks.push(t("approvals.summary.delegated"));
    }
    if (detail.steps.some((s) => s.status === "auto_passed")) policyChecks.push(t("approvals.summary.duplicate"));
    policyChecks.push(t("approvals.summary.separation"));

    const summary = t("approvals.summary.description", {
      template: detail.templateName ?? t("approvals.summary.default"), title: detail.title, requester: detail.requesterName,
      status: t(`approvals.summary.status.${detail.status}`),
      completed: detail.steps.filter((s) => s.status === "approved" || s.status === "auto_passed").length,
      count: detail.steps.length, hasAmount: total === undefined ? "no" : "yes", amount: total ?? "",
      waiting: active ? "yes" : "no", step: active?.label ?? "",
    });
    const suggestedComment = input.draftComment !== false
      ? risks.length
        ? t("approvals.summary.confirm", { title: detail.title, risk: risks[0] })
        : t("approvals.summary.complete", { title: detail.title })
      : undefined;

    return {
      requestId: detail.id,
      title: detail.title,
      status: detail.status,
      summary,
      risks,
      policyChecks,
      ...(suggestedComment ? { suggestedComment } : {}),
      decisionNotice: t("approvals.summary.notice"),
    };
  }

  async function remindRequest(
    context: ExecutionContext,
    input: { requestId: string; message?: string },
  ): Promise<{ requestId: string; remindedUserIds: string[]; stepId: string }> {
    const { request, steps } = await assertCanReadRequest(context, input.requestId);
    if (request.status !== "pending") {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.remind", { status: await message(context, `approvals.summary.status.${request.status}`) }));
    }
    const active = steps.find((s) => s.status === "active");
    if (!active || !active.assignedUserIds.length) {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.noPending"));
    }
    const pendingUsers = active.assignedUserIds.filter(
      (uid) => !active.decisions.some((d) => d.userId === uid && d.decision === "approved"),
    );
    if (!pendingUsers.length) {
      throw new WorkspaceError("conflict", await message(context, "approvals.error.allDecided"));
    }
    const at = now();
    await repository.putStep({ ...active, remindedAt: at });
    await repository.addComment({
      id: randomUUID(),
      workspaceId: context.workspace,
      requestId: request.id,
      authorId: context.actor.id,
      body: input.message?.trim() || await message(context, "approvals.record.reminded", { step: active.label }),
      kind: "reminder",
      createdAt: at,
    });
    if (notifications) {
      await notifications.notify(context, {
        recipients: pendingUsers,
        includeActor: false,
        app: "approvals",
        category: "approval",
        key: `approvals.remind:${request.id}:${active.id}:${at}`,
        title: { id: "approvals.notify.reminder", params: { title: request.title, step: active.label } },
        ...(input.message?.trim() ? { body: { id: "approvals.notify.summary", params: { summary: input.message.trim() } } } : {}),
        link: `/#/approvals/${request.id}`,
        resource: { type: APPROVAL_REQUEST_RESOURCE, id: request.id },
        actor: context.actor.id,
        urgency: "high",
        mail: {},
      }).catch(() => undefined);
    }
    return { requestId: request.id, remindedUserIds: pendingUsers, stepId: active.id };
  }

  // ---------------------------------------------------------------------------
  // Unified Approvals Hub (B.2): Template + File + Flow + Access + Agent

  async function listHub(
    context: ExecutionContext,
    filter: {
      view?: ApprovalHubView;
      kind?: ApprovalSubjectKind;
      state?: ApprovalRequestStatus;
      templateId?: string;
      dateFrom?: number;
      dateTo?: number;
      completedFrom?: number;
      completedBefore?: number;
      personId?: string;
      limit?: number;
    } = {},
  ) {
    const view = filter.view ?? "all";
    const actorId = context.actor.id;
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 200);
    const byCompletion = filter.completedFrom !== undefined || filter.completedBefore !== undefined;
    const t = await approvalMessages(context);
    const items: ApprovalHubItem[] = [];

    // 1. Native Template Approval Requests (strict B.4 record-level read visibility!)
    if (!filter.kind || filter.kind === "template") {
      const rawRequests = await repository.listRequests(context.workspace, {
        ...(view === "sent" ? { requesterId: actorId } : {}),
        ...(filter.state ? { status: filter.state } : {}),
        ...(filter.templateId ? { templateId: filter.templateId } : {}),
        ...(filter.dateFrom !== undefined ? { dateFrom: filter.dateFrom } : {}),
        ...(filter.dateTo !== undefined ? { dateTo: filter.dateTo } : {}),
        completedFrom: filter.completedFrom,
        completedBefore: filter.completedBefore,
        // The requester sees their own requests. One extra matching row proves overflow.
        limit: byCompletion && view === "sent" && !filter.personId ? limit + 1 : 500,
      });
      const reqIds = rawRequests.map((r) => r.id);
      const allSteps = await repository.listStepsByRequests(context.workspace, reqIds);
      const stepsByReq = new Map<string, StoredApprovalStep[]>();
      for (const s of allSteps) {
        const list = stepsByReq.get(s.requestId) ?? [];
        list.push(s);
        stepsByReq.set(s.requestId, list);
      }
      const templates = await repository.listTemplates(context.workspace);
      const tmplById = new Map(templates.map((t) => [t.id, t]));
      const requesterIds = rawRequests.map((r) => r.requesterId);
      const people = await peopleMap(context.workspace, requesterIds);

      for (const req of rawRequests) {
        const steps = stepsByReq.get(req.id) ?? [];
        const tmpl = req.templateId ? tmplById.get(req.templateId) : undefined;
        // STRICT B.4 VISIBILITY CHECK:
        const audience = readAudienceOf(actorId, req, steps, tmpl);
        if (!audience) continue;

        const activeStep = steps.find((s) => s.status === "active");
        const awaitingMe = Boolean(
          req.status === "pending" &&
            activeStep &&
            activeStep.assignedUserIds.includes(actorId) &&
            actorId !== req.requesterId &&
            !activeStep.decisions.some((d) => d.userId === actorId && d.decision === "approved"),
        );
        const decidedByMe = steps.some((s) => s.decisions.some((d) => d.userId === actorId));
        const sentByMe = req.requesterId === actorId;
        const copiedToMe = req.copyToUserIds.includes(actorId);

        if (view === "awaiting_me" && !awaitingMe) continue;
        if (view === "sent" && !sentByMe) continue;
        if (view === "decided_by_me" && !decidedByMe) continue;
        if (view === "copied_to_me" && !copiedToMe) continue;
        if (filter.personId) {
          const involvesPerson =
            req.requesterId === filter.personId ||
            steps.some((s) => s.status !== "waiting" && (s.assignedUserIds.includes(filter.personId!) || s.decisions.some((d) => d.userId === filter.personId!)));
          if (!involvesPerson) continue;
        }

        const amount = typeof req.resolvedChain.amount === "number" ? req.resolvedChain.amount : undefined;
        const currency = typeof req.resolvedChain.currency === "string" ? req.resolvedChain.currency : undefined;
        const templateName = tmpl && savedStarterText(tmpl.slug, "name", tmpl.name, context.localization?.uiLocale);
        const reqFlowId = typeof req.resolvedChain.flowId === "string" ? req.resolvedChain.flowId : tmpl?.flowId ?? undefined;
        const reqFlowRunId = typeof req.resolvedChain.flowRunId === "string" ? req.resolvedChain.flowRunId : undefined;
        items.push({
          id: req.id,
          kind: "template",
          subjectRefId: req.templateId ?? req.id,
          title: req.title,
          status: req.status,
          requester: { id: req.requesterId, name: nameOf(people, req.requesterId) },
          ...(req.templateId ? { templateId: req.templateId } : {}),
          ...(templateName ? { templateName } : {}),
          ...(activeStep ? { currentStepLabel: displayStep(context, req, activeStep, tmpl?.slug) } : {}),
          ...(amount !== undefined ? { amount } : {}),
          ...(currency ? { currency } : {}),
          summary: summaryTextOf(req, templateName),
          canDecide: awaitingMe && !agentCall(context),
          canReturn: awaitingMe && !agentCall(context),
          canWithdraw: sentByMe && (req.status === "pending" || req.status === "returned"),
          ...(reqFlowId ? { flowId: reqFlowId } : {}),
          ...(reqFlowRunId ? { flowRunId: reqFlowRunId } : {}),
          ...(activeStep?.assignedMeta.find((m) => m.userId === actorId)?.ap3RequestId || activeStep?.ap3RequestId
            ? { ap3RequestId: activeStep.assignedMeta.find((m) => m.userId === actorId)?.ap3RequestId ?? activeStep.ap3RequestId! }
            : {}),
          ...(activeStep?.dueAt ? { dueAt: activeStep.dueAt } : {}),
          link: `/#/approvals/${req.id}`,
          createdAt: req.createdAt,
          updatedAt: req.updatedAt,
          ...(req.completedAt != null ? { completedAt: req.completedAt } : {}),
        });
      }
    }

    // 2. Drive File Approvals (BP55 Step 1 via DRIVE_APPROVALS_PORT)
    const drivePort = options.driveApprovals?.();
    if (drivePort && (!filter.kind || filter.kind === "file") && !filter.templateId && view !== "copied_to_me") {
      const roleFilter =
        view === "awaiting_me" ? "awaiting" : view === "sent" ? "requested" : view === "decided_by_me" ? "decided" : "all";
      const fileApprovals = await drivePort.list(context, { role: roleFilter, limit }).catch(() => []);
      for (const fa of fileApprovals) {
        const mappedStatus: ApprovalRequestStatus =
          fa.status === "cancelled" ? "withdrawn" : fa.status === "pending" ? "pending" : fa.status === "approved" ? "approved" : "declined";
        if (filter.state && mappedStatus !== filter.state) continue;
        if (filter.dateFrom !== undefined && fa.createdAt < filter.dateFrom) continue;
        if (filter.dateTo !== undefined && fa.createdAt > filter.dateTo) continue;
        if (filter.personId && fa.requestedBy !== filter.personId && !fa.steps.some((s) => s.resolvedUserIds.includes(filter.personId!))) continue;
        items.push({
          id: `file:${fa.id}`,
          kind: "file",
          subjectRefId: fa.id,
          title: fa.fileName ? t("approvals.hub.file", { name: fa.fileName }) : t("approvals.hub.fileId", { id: fa.fileId }),
          status: mappedStatus,
          requester: { id: fa.requestedBy, name: fa.requestedByName ?? fa.requestedBy },
          summary: fa.message ?? t("approvals.hub.version", { version: fa.versionNumber }),
          canDecide: Boolean(fa.canDecide) && !agentCall(context),
          canReturn: false,
          canWithdraw: Boolean(fa.canCancel),
          ...(fa.requestId ? { ap3RequestId: fa.requestId } : {}),
          fileId: fa.fileId,
          fileVersionNumber: fa.versionNumber,
          ...(fa.dueAt ? { dueAt: fa.dueAt } : {}),
          link: `/#/file/${fa.fileId}`,
          createdAt: fa.createdAt,
          updatedAt: fa.updatedAt,
        });
      }
    }

    // 3. Flow Approval Steps (via APPROVAL_FLOW_PORT)
    const flowPort = options.flowApprovals?.();
    if (flowPort && (!filter.kind || filter.kind === "flow") && !filter.templateId && view !== "copied_to_me") {
      const flowDecisions = await flowPort.listDecisions(context, { limit }).catch(() => []);
      for (const fd of flowDecisions) {
        const mappedStatus: ApprovalRequestStatus =
          fd.state === "cancelled" ? "withdrawn" : fd.state;
        const awaitingMe = fd.state === "pending" && fd.approvers.some((a) => a.id === actorId);
        const sentByMe = fd.asker.id === actorId;
        const decidedByMe = fd.answeredBy?.id === actorId;
        if (view === "awaiting_me" && !awaitingMe) continue;
        if (view === "sent" && !sentByMe) continue;
        if (view === "decided_by_me" && !decidedByMe) continue;
        if (filter.state && mappedStatus !== filter.state) continue;
        if (filter.dateFrom !== undefined && fd.askedAt < filter.dateFrom) continue;
        if (filter.dateTo !== undefined && fd.askedAt > filter.dateTo) continue;
        if (filter.personId && fd.asker.id !== filter.personId && !fd.approvers.some((a) => a.id === filter.personId)) continue;
        items.push({
          id: `flow:${fd.id}`,
          kind: "flow",
          subjectRefId: fd.id,
          title: fd.name ? t("approvals.summary.flow", { name: fd.name }) : t("approvals.summary.flowApproval"),
          status: mappedStatus,
          requester: { id: fd.asker.id, name: fd.asker.name || fd.asker.id },
          summary: fd.message,
          canDecide: awaitingMe && !agentCall(context),
          canReturn: false,
          canWithdraw: false,
          flowId: fd.flow,
          flowRunId: fd.run,
          dueAt: fd.until,
          link: "/#/flows/activity",
          createdAt: fd.askedAt,
          updatedAt: fd.answeredAt ?? fd.askedAt,
        });
      }
    }

    // 4. Access Requests & Agent Confirmations (via AP3 REQUESTS, deduplicating template & file backing AP3 requests!)
    if (requests && (!filter.kind || filter.kind === "access" || filter.kind === "agent") && !filter.templateId && view !== "copied_to_me") {
      const rolesToQuery: ("asker" | "decider" | "decided")[] =
        view === "awaiting_me"
          ? ["decider"]
          : view === "sent"
            ? ["asker"]
            : view === "decided_by_me"
              ? ["decided"]
              : ["decider", "asker", "decided"];
      const seenReq = new Map<string, Awaited<ReturnType<Requests["list"]>>[number]>();
      for (const role of rolesToQuery) {
        const found = await requests.list(context, { role, limit }).catch(() => []);
        for (const r of found) seenReq.set(r.id, r);
      }
      for (const r of seenReq.values()) {
        // Deduplicate backing AP3 requests already represented natively as "template" or "file" items!
        if (r.capability === "approvals.request.decide" || r.capability === "drive.approval.decide") continue;
        const itemKind: ApprovalSubjectKind = r.kind === "access" ? "access" : "agent";
        if (filter.kind && filter.kind !== itemKind) continue;
        const mappedStatus: ApprovalRequestStatus =
          r.state === "waiting"
            ? "pending"
            : r.state === "lapsed"
              ? "expired"
              : r.state === "cancelled"
                ? "withdrawn"
                : r.state;
        if (filter.state && mappedStatus !== filter.state) continue;
        if (filter.dateFrom !== undefined && r.createdAt < filter.dateFrom) continue;
        if (filter.dateTo !== undefined && r.createdAt > filter.dateTo) continue;
        if (filter.personId && r.asker.id !== filter.personId && r.decidedBy?.id !== filter.personId) continue;
        items.push({
          id: `${itemKind}:${r.id}`,
          kind: itemKind,
          subjectRefId: r.id,
          title: r.description ?? r.resource?.name ?? t(itemKind === "access" ? "approvals.hub.access" : "approvals.hub.agent"),
          status: mappedStatus,
          requester: { id: r.asker.id, name: r.asker.name },
          summary: r.message ?? r.description,
          canDecide: Boolean(r.mayDecide) && !agentCall(context),
          canReturn: false,
          canWithdraw: r.state === "waiting" && r.asker.id === actorId,
          ap3RequestId: r.id,
          dueAt: r.expiresAt,
          link: requestPage(r.id),
          createdAt: r.createdAt,
          updatedAt: r.decidedAt ?? r.createdAt,
        });
      }
    }

    if (!byCompletion) items.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return { items: items.slice(0, limit), ...(items.length > limit ? { hasMore: true } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Reporting Sync to Read-Only Univer Bases Smart Table (B.4)

  async function syncReporting(
    context: ExecutionContext,
    input: { templateId: string; baseFileId?: string; tableId?: string; tableName?: string },
  ): Promise<BaseReportingSyncResult> {
    const template = await repository.getTemplate(context.workspace, input.templateId);
    if (!template) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));
    const isTemplateAdmin = template.templateAdminIds.includes(context.actor.id);
    if (!isTemplateAdmin) {
      await assertCanManageTemplate(context, template.scopeDepartmentId);
    }

    const fileId = input.baseFileId?.trim() || template.reportingBaseFileId;
    if (!fileId) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.reporting"));
    }
    const basePort = options.baseReporting?.();
    if (!basePort) {
      throw new WorkspaceError("not_configured", await message(context, "approvals.error.office"));
    }

    const reqs = await repository.listRequests(context.workspace, { templateId: template.id, limit: 500 });
    const stepsByReq = new Map<string, StoredApprovalStep[]>();
    for (const s of await repository.listStepsByRequests(context.workspace, reqs.map((r) => r.id))) {
      const list = stepsByReq.get(s.requestId) ?? [];
      list.push(s);
      stepsByReq.set(s.requestId, list);
    }
    const people = await peopleMap(context.workspace, reqs.map((r) => r.requesterId));

    const fields: { name: string; type: "text" | "number" | "currency" | "date" | "singleSelect" }[] = [
      { name: "Approval ID", type: "text" },
      { name: "Title", type: "text" },
      { name: "Status", type: "text" },
      { name: "Requester", type: "text" },
      { name: "Template Version", type: "number" },
      { name: "Amount", type: "currency" },
      { name: "Currency", type: "text" },
      { name: "Submitted At", type: "date" },
      { name: "Completed At", type: "date" },
      { name: "Decision Summary", type: "text" },
    ];

    const records = reqs.map((r) => {
      const steps = stepsByReq.get(r.id) ?? [];
      const summary = steps
        .map((s) => {
          const dec = s.decisions.map((d) => `${d.decision} by ${d.userName ?? d.userId}${d.onBehalfOfName ? ` (on behalf of ${d.onBehalfOfName})` : ""}`).join("; ");
          return `${s.label}: ${dec || s.status}`;
        })
        .join(" -> ");
      const amount = typeof r.resolvedChain.amount === "number" ? r.resolvedChain.amount : null;
      const currency = typeof r.resolvedChain.currency === "string" ? r.resolvedChain.currency : "";
      return {
        externalKey: r.id,
        values: {
          "Approval ID": r.id,
          Title: r.title,
          Status: r.status,
          Requester: nameOf(people, r.requesterId),
          "Template Version": r.templateVersion ?? 1,
          ...(amount !== null ? { Amount: amount } : {}),
          Currency: currency,
          "Submitted At": new Date(r.createdAt).toISOString().slice(0, 10),
          ...(r.completedAt ? { "Completed At": new Date(r.completedAt).toISOString().slice(0, 10) } : {}),
          "Decision Summary": summary,
        },
      };
    });

    const result = await basePort.syncApprovalRecords(context, {
      fileId,
      ...(input.tableId || template.reportingBaseTableId ? { tableId: input.tableId ?? template.reportingBaseTableId! } : {}),
      tableName: input.tableName ?? `${template.name} Report`,
      fields,
      records,
      lockReadOnly: true,
    });

    if (template.reportingBaseFileId !== result.fileId || template.reportingBaseTableId !== result.tableId) {
      await repository.putTemplate({
        ...template,
        reportingBaseFileId: result.fileId,
        reportingBaseTableId: result.tableId,
        updatedAt: now(),
      });
    }

    // Persist locked Base record IDs on each synced approval request so live WebSocket collaboration locks survive restarts!
    if (result.readOnlyLocked && result.recordIdByExternalKey) {
      for (const req of reqs) {
        const recId = result.recordIdByExternalKey[req.id];
        if (!recId) continue;
        const prevSync = (req.resolvedChain.reportingSync as Record<string, { tableId: string; recordId: string }> | undefined) ?? {};
        const existingEntry = prevSync[result.fileId];
        if (existingEntry?.tableId === result.tableId && existingEntry?.recordId === recId) continue;
        await repository.putRequest({
          ...req,
          resolvedChain: {
            ...req.resolvedChain,
            reportingSync: {
              ...prevSync,
              [result.fileId]: { tableId: result.tableId, recordId: recId },
            },
          },
        });
      }
    }

    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: template.id },
    });

    return result;
  }

  // ---------------------------------------------------------------------------
  // Away Delegates & AX1 Template-Scoped Agent Delegations

  async function setAwayDelegate(
    context: ExecutionContext,
    input: { delegateUserId?: string | null; startsAt?: number; endsAt?: number; reason?: string; active?: boolean },
  ): Promise<ApprovalDelegateView | null> {
    if (agentCall(context)) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.away"));
    }
    if (!input.delegateUserId || input.active === false) {
      await repository.deleteAwayDelegate(context.workspace, context.actor.id);
      return null;
    }
    if (input.delegateUserId === context.actor.id) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.delegateSelf"));
    }
    if (!(await activeMemberCheck(context.workspace, input.delegateUserId))) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.delegateMember"));
    }
    const at = now();
    const startsAt = input.startsAt ?? at;
    const endsAt = input.endsAt ?? startsAt + 7 * 86_400_000;
    if (endsAt <= startsAt) {
      throw new WorkspaceError("invalid_input", await message(context, "approvals.error.delegateDate"));
    }
    const stored: StoredApprovalAwayDelegate = {
      workspaceId: context.workspace,
      userId: context.actor.id,
      delegateUserId: input.delegateUserId,
      startsAt,
      endsAt,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      active: true,
      updatedAt: at,
    };
    await repository.putAwayDelegate(stored);
    const people = await peopleMap(context.workspace, [stored.userId, stored.delegateUserId]);
    return {
      ...stored,
      userName: nameOf(people, stored.userId),
      delegateUserName: nameOf(people, stored.delegateUserId),
    };
  }

  async function getAwayDelegate(context: ExecutionContext): Promise<ApprovalDelegateView | null> {
    const found = await repository.getAwayDelegate(context.workspace, context.actor.id);
    if (!found) return null;
    const people = await peopleMap(context.workspace, [found.userId, found.delegateUserId]);
    return {
      ...found,
      userName: nameOf(people, found.userId),
      delegateUserName: nameOf(people, found.delegateUserId),
    };
  }

  async function setAgentDelegation(
    context: ExecutionContext,
    input: {
      templateId: string;
      agentId?: string | null;
      allowApprove?: boolean;
      allowDecline?: boolean;
      maxAmount?: number | null;
      currency?: string | null;
      expiresAt?: number | null;
      active?: boolean;
    },
  ): Promise<ApprovalAgentDelegationView | { revoked: true; templateId: string }> {
    // Hard AX1 invariant: an agent can NEVER grant or widen its own approval delegation!
    if (agentCall(context)) {
      throw new WorkspaceError("forbidden", await message(context, "approvals.error.delegateAgent"));
    }
    const template = await repository.getTemplate(context.workspace, input.templateId);
    if (!template) throw new WorkspaceError("not_found", await message(context, "approvals.error.templateMissing"));

    if (input.active === false) {
      await repository.deleteAgentDelegation(context.workspace, context.actor.id, input.templateId);
      noteAudit(context, {
        resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: input.templateId },
      });
      return { revoked: true, templateId: input.templateId };
    }

    if (input.maxAmount !== undefined && input.maxAmount !== null) {
      if (!Number.isFinite(input.maxAmount) || input.maxAmount < 0) {
        throw new WorkspaceError("invalid_input", await message(context, "approvals.error.maxAmount"));
      }
    }

    const at = now();
    const existing = await repository.getAgentDelegation(context.workspace, context.actor.id, input.templateId);
    const stored: StoredApprovalAgentDelegation = {
      id: existing?.id ?? randomUUID(),
      workspaceId: context.workspace,
      userId: context.actor.id,
      templateId: input.templateId,
      agentId: input.agentId ?? null,
      allowApprove: input.allowApprove ?? true,
      allowDecline: input.allowDecline ?? false,
      maxAmount: input.maxAmount !== undefined ? input.maxAmount : null,
      currency: input.currency?.trim() ? input.currency.trim().toUpperCase() : null,
      expiresAt: input.expiresAt !== undefined ? input.expiresAt : null,
      active: true,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    await repository.putAgentDelegation(stored);
    noteAudit(context, {
      resource: { workspace: context.workspace, type: APPROVAL_TEMPLATE_RESOURCE, id: input.templateId },
    });
    return { ...stored, templateName: savedStarterText(template.slug, "name", template.name, context.localization?.uiLocale) };
  }

  async function listAgentDelegations(context: ExecutionContext): Promise<ApprovalAgentDelegationView[]> {
    const list = await repository.listAgentDelegations(context.workspace, context.actor.id);
    const templates = await repository.listTemplates(context.workspace);
    const byId = new Map(templates.map((t) => [t.id, savedStarterText(t.slug, "name", t.name, context.localization?.uiLocale)]));
    return list.map((d) => ({ ...d, ...(byId.has(d.templateId) ? { templateName: byId.get(d.templateId)! } : {}) }));
  }

  // ---------------------------------------------------------------------------
  // BP21 Retention & Legal Holds sweep + Timeout SLA sweeper

  async function sweepRetention(
    context: ExecutionContext,
    input: { olderThanDays?: number; dryRun?: boolean } = {},
  ): Promise<{ inspected: number; preservedByHoldOrRule: number; purged: number; dryRun: boolean; preservedIds: string[] }> {
    await assertCanManageTemplate(context, null);
    // Fail closed (Finding #8): NEVER purge operational approval records when BP21 retention / legal holds service is unavailable!
    if (!retention) {
      throw new WorkspaceError(
        "not_configured",
        await message(context, "approvals.error.retention"),
      );
    }
    const olderThanDays = Math.max(1, input.olderThanDays ?? 365);
    const cutoff = now() - olderThanDays * 86_400_000;
    const dryRun = input.dryRun === true;

    const candidates = (await repository.listRequests(context.workspace, { limit: 500 })).filter((r) =>
      (r.status === "approved" || r.status === "declined" || r.status === "withdrawn" || r.status === "expired") &&
      (r.completedAt ?? r.createdAt) <= cutoff,
    );

    let preserved = 0;
    let purged = 0;
    const preservedIds: string[] = [];

    for (const req of candidates) {
      const steps = await repository.listSteps(context.workspace, req.id);
      const userIds = [
        ...new Set(
          [
            req.requesterId,
            ...req.copyToUserIds,
            ...steps.flatMap((s) => [
              ...s.assignedUserIds,
              ...s.assignedMeta.flatMap((m) => [m.userId, ...(m.onBehalfOfUserId ? [m.onBehalfOfUserId] : [])]),
              ...s.decisions.flatMap((d) => [d.userId, ...(d.onBehalfOfUserId ? [d.onBehalfOfUserId] : [])]),
            ]),
          ].filter(Boolean),
        ),
      ];
      const decision = await retention.canDeleteByPolicy(context, {
        app: "approvals",
        resourceId: req.id,
        ...(req.templateId ? { containerId: req.templateId } : {}),
        userIds,
        createdAt: req.createdAt,
        asOf: now(),
      });
      if (!decision.allowed) {
        preserved++;
        preservedIds.push(req.id);
        continue;
      }
      if (!dryRun) {
        await repository.deleteRequest(context.workspace, req.id);
        await options.learning?.()?.markSourceDeleted(context.workspace, APPROVAL_REQUEST_RESOURCE, req.id).catch(() => undefined);
        await retention.recordPolicyDeletion(context, {
          app: "approvals",
          resourceType: APPROVAL_REQUEST_RESOURCE,
          resourceId: req.id,
          count: 1,
        }).catch(() => undefined);
      }
      purged++;
    }

    return { inspected: candidates.length, preservedByHoldOrRule: preserved, purged, dryRun, preservedIds };
  }

  async function hasStepSodConflictForUser(
    workspaceId: string,
    userId: string,
    steps: StoredApprovalStep[],
    enforceRoleConflicts: boolean,
  ): Promise<boolean> {
    if (!enforceRoleConflicts) return false;
    const orgRoles = options.orgRoles?.();
    if (!orgRoles) return false;
    const candidateRoles = await orgRoles.rolesHeldBy(workspaceId, userId).catch(() => []);
    if (!candidateRoles.length) return false;
    for (const s of steps) {
      if (!s.decisions.some((d) => d.userId === userId && d.decision === "approved")) continue;
      const priorRoles = new Set<string>([
        ...s.assignedMeta.filter((m) => m.userId === userId && m.roleId).map((m) => m.roleId!),
        ...candidateRoles,
      ]);
      for (const rA of priorRoles) {
        for (const rB of candidateRoles) {
          if (rA === rB) continue;
          const conflict = await orgRoles.conflictsBetween(workspaceId, rA, rB).catch(() => undefined);
          if (conflict) return true;
        }
      }
    }
    return false;
  }

  async function sweepTimeouts(workspaceId: string, atMs = now()): Promise<{ reminded: number; escalated: number; expired: number }> {
    let reminded = 0;
    let escalated = 0;
    let expired = 0;
    const sysContext: ExecutionContext = {
      workspace: workspaceId,
      role: "admin",
      actor: SYSTEM_ACTOR,
      scopes: ["read", "write"],
      channel: "automation",
      requestId: randomUUID(),
    };
    const pendingReqs = await repository.listRequests(workspaceId, { status: "pending", limit: 200 });
    for (const req of pendingReqs) {
      const steps = await repository.listSteps(workspaceId, req.id);
      const active = steps.find((s) => s.status === "active");
      if (!active || active.activeAt === null) continue;
      const tmpl = req.templateId ? await repository.getTemplate(workspaceId, req.templateId) : undefined;
      const ver = req.templateId && req.templateVersion
        ? await repository.getTemplateVersion(workspaceId, req.templateId, req.templateVersion)
        : undefined;
      const tc = ver?.timeoutConfig ?? tmpl?.timeoutConfig ?? defaultTimeoutConfig();
      const specialCases = normalizeSpecialCases(ver?.specialCases ?? tmpl?.specialCases);
      const remindAt = active.activeAt + tc.remindAfterHours * 3_600_000;
      const escalateAt = active.dueAt ?? active.activeAt + tc.escalateAfterHours * 3_600_000;

      if (active.remindedAt === null && atMs >= remindAt && atMs < escalateAt) {
        await repository.putStep({ ...active, remindedAt: atMs });
        reminded++;
        if (notifications) {
          await notifications.notify(sysContext, {
            recipients: active.assignedUserIds,
            includeActor: false,
            app: "approvals",
            category: "approval",
            key: `approvals.sla-remind:${req.id}:${active.id}`,
            title: { id: "approvals.notify.reminder", params: { title: req.title, step: active.label } },
            link: `/#/approvals/${req.id}`,
            resource: { type: APPROVAL_REQUEST_RESOURCE, id: req.id },
            urgency: "high",
            mail: {},
          }).catch(() => undefined);
        }
      } else if (active.escalatedAt === null && atMs >= escalateAt) {
        if (tc.action === "expire") {
          const clearedMeta = active.assignedMeta.map((m) => {
            const copy = { ...m };
            delete copy.ap3RequestId;
            return copy;
          });
          await repository.atomically(async (store) => {
            await store.putRequest({ ...req, status: "expired", updatedAt: atMs, completedAt: atMs });
            await store.putStep({ ...active, assignedMeta: clearedMeta, ap3RequestId: null, escalatedAt: atMs });
            await events.publish(sysContext, approvalsEvents.requestCompleted.type, {
              requestId: req.id,
              templateId: req.templateId,
              outcome: "expired",
              requesterId: req.requesterId,
              completedAt: atMs,
            }, { subject: req.id });
          });
          await advanceBackingFlowStep(sysContext, req, active.id, "expired", undefined, "SLA timeout expired");
          await withdrawStepAp3Requests(workspaceId, active, "Approval request expired after SLA timeout.");
          await completeTodosForUsers(workspaceId, req.id, active.assignedUserIds);
          expired++;
        } else {
          // Escalate to active, non-submitter, non-SoD next-level manager or template admins (Finding #13)
          const rawTargets: string[] = [];
          if (tc.action === "escalate_next_level" && memberships?.managerOf) {
            for (const uid of active.assignedUserIds) {
              const mgr = await memberships.managerOf(workspaceId, uid).catch(() => undefined);
              if (mgr && mgr !== req.requesterId && !active.assignedUserIds.includes(mgr)) rawTargets.push(mgr);
            }
          }
          const filterTargets = async (candidates: string[]): Promise<string[]> => {
            const eligible: string[] = [];
            for (const uid of new Set(candidates)) {
              if (!uid || uid === req.requesterId) continue;
              if (!(await activeMemberCheck(workspaceId, uid))) continue;
              if (await hasStepSodConflictForUser(workspaceId, uid, steps, specialCases.separationOfDuties.enforceRoleConflicts)) continue;
              eligible.push(uid);
            }
            return eligible;
          };

          let targets = await filterTargets(rawTargets);
          if (!targets.length) {
            const fallbackPool = tmpl?.templateAdminIds.length
              ? tmpl.templateAdminIds
              : (await memberships?.administrators?.(workspaceId).catch(() => []) ?? []);
            targets = await filterTargets(fallbackPool);
          }
          if (targets.length) {
            // Withdraw stale AP3 tokens & complete prior approvers' To-dos BEFORE issuing fresh escalation notifications!
            await withdrawStepAp3Requests(workspaceId, active, `Escalated after ${tc.escalateAfterHours}h SLA timeout.`);
            await completeTodosForUsers(workspaceId, req.id, active.assignedUserIds);

            const reassigned: StoredApprovalStep = {
              ...active,
              assignedUserIds: targets,
              assignedMeta: targets.map((userId) => ({ userId })),
              ap3RequestId: null,
              escalatedAt: atMs,
              dueAt: atMs + tc.escalateAfterHours * 3_600_000,
              notes: [...active.notes, `Escalated after ${tc.escalateAfterHours}h SLA timeout (${tc.source})`],
            };
            await repository.atomically(async (store) => {
              await store.putStep(reassigned);
              await events.publish(sysContext, approvalsEvents.requestAssigned.type, {
                requestId: req.id,
                stepId: reassigned.id,
                stepOrder: reassigned.stepOrder,
                stepLabel: reassigned.label,
                assignedUserIds: reassigned.assignedUserIds,
                dueAt: reassigned.dueAt,
              }, { subject: req.id });
            });
            await notifyStepAssigned(sysContext, req, reassigned, tmpl?.name, tmpl?.slug);
            escalated++;
          }
        }
      }
    }
    return { reminded, escalated, expired };
  }

  async function sweepTimeoutsForContext(
    context: ExecutionContext,
    input: { atMs?: number } = {},
  ): Promise<{ reminded: number; escalated: number; expired: number }> {
    await assertCanManageTemplate(context, null);
    return sweepTimeouts(context.workspace, input.atMs ?? now());
  }

  // ---------------------------------------------------------------------------
  // AP3 Phone/Link Decision Handler & Chat Card Action Port

  if (requests?.registerDecisionHandler) {
    requests.registerDecisionHandler({
      capability: "approvals.request.decide",
      async decide(ap3Request, decider, decision, reason) {
        const payload = ap3Request.payload as { approvalRequestId?: string; stepId?: string } | undefined;
        const reqId = payload?.approvalRequestId;
        if (!reqId) return;
        await decideRequest(decider, {
          requestId: reqId,
          stepId: payload.stepId,
          decision: decision === "approve" ? "approved" : "declined",
          ...(reason ? { comment: reason } : {}),
          via: "phone_link",
          ap3RequestId: ap3Request.id,
        });
      },
      async cancel(ap3Request, context) {
        const payload = ap3Request.payload as { approvalRequestId?: string } | undefined;
        if (!payload?.approvalRequestId) return;
        const req = await repository.getRequest(context.workspace, payload.approvalRequestId);
        if (req && req.status === "pending" && req.requesterId === context.actor.id) {
          await withdrawRequest(context, { requestId: req.id, reason: "Cancelled from request link" });
        }
      },
    });
  }

  const cardActionsPort: ApprovalCardActionsPort = {
    async cardState(context, input) {
      if (context.role === "guest" || context.actor.kind === "service") return undefined;
      const card = await repository.getChatCard(context.workspace, input.messageId);
      if (!card || card.requestId !== input.requestId) return undefined;
      if (input.conversationId && card.conversationId !== input.conversationId) return undefined;
      const req = await repository.getRequest(context.workspace, card.requestId);
      if (!req) return undefined;
      const steps = await repository.listSteps(context.workspace, req.id);
      const tmpl = req.templateId ? await repository.getTemplate(context.workspace, req.templateId) : undefined;
      if (!readAudienceOf(context.actor.id, req, steps, tmpl)) return undefined;
      const templateName = tmpl && savedStarterText(tmpl.slug, "name", tmpl.name, context.localization?.uiLocale);
      const cardStep = steps.find((s) => s.id === card.stepId);
      const active = steps.find((s) => s.status === "active");
      const lastDec = cardStep?.decisions.at(-1) ?? [...steps].reverse().flatMap((s) => s.decisions).at(-1);
      const people = await peopleMap(context.workspace, [req.requesterId, ...(lastDec ? [lastDec.userId] : [])]);
      const stepIsActiveNow = Boolean(active && active.id === card.stepId);
      const canDecide = Boolean(
        !agentCall(context) &&
          context.actor.kind === "person" &&
          req.status === "pending" &&
          stepIsActiveNow &&
          card.recipientUserId === context.actor.id &&
          active!.assignedUserIds.includes(context.actor.id) &&
          context.actor.id !== req.requesterId &&
          !active!.decisions.some((d) => d.userId === context.actor.id && d.decision === "approved"),
      );
      return {
        requestId: req.id,
        stepId: card.stepId,
        title: req.title,
        requesterName: nameOf(people, req.requesterId),
        summary: summaryTextOf(req, templateName),
        status: req.status,
        canDecide,
        link: `/#/approvals/${req.id}`,
        ...(stepIsActiveNow && active?.dueAt ? { dueAt: active.dueAt } : {}),
        ...(lastDec ? { decidedByName: lastDec.userName ?? nameOf(people, lastDec.userId) } : {}),
      };
    },
    async decideFromCard(context, input): Promise<ApprovalChatCardView> {
      // Strictly verify signed-in person, card binding, stepId, conversationId, and active assignment! (Finding #9)
      if (agentCall(context) || context.actor.kind !== "person" || context.role === "guest") {
        throw new WorkspaceError("forbidden", await message(context, "approvals.error.cardSignIn"));
      }
      const card = await repository.getChatCard(context.workspace, input.messageId);
      if (!card || card.requestId !== input.requestId || card.conversationId !== input.conversationId) {
        throw new WorkspaceError("not_found", await message(context, "approvals.error.cardMissing"));
      }
      if (card.recipientUserId !== context.actor.id) {
        throw new WorkspaceError("forbidden", await message(context, "approvals.error.cardOwner"));
      }
      await decideRequest(context, {
        requestId: card.requestId,
        stepId: card.stepId,
        decision: input.decision,
        ...(input.comment ? { comment: input.comment } : {}),
        via: "chat_card",
      });
      const state = await cardActionsPort.cardState(context, {
        requestId: card.requestId,
        messageId: card.messageId,
        conversationId: card.conversationId,
      });
      if (!state) throw new WorkspaceError("not_found", await message(context, "approvals.error.missing"));
      return state;
    },
  };

  return {
    createTemplate,
    updateTemplate,
    publishTemplate,
    archiveTemplate,
    listTemplates,
    getTemplate,
    canManageAnyTemplate,
    listStarterTemplates,
    previewRoute,
    createRequest,
    getRequest,
    decideRequest,
    returnRequest,
    resubmitRequest,
    withdrawRequest,
    addApprover,
    commentRequest,
    summarizeRequest,
    remindRequest,
    listHub,
    syncReporting,
    setAwayDelegate,
    getAwayDelegate,
    setAgentDelegation,
    listAgentDelegations,
    sweepRetention,
    sweepTimeouts,
    sweepTimeoutsForContext,
    cardActionsPort,
  };
}

export type ApprovalsService = ReturnType<typeof createApprovalsService>;
