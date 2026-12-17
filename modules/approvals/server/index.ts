import {
  APPROVAL_DELEGATE_RESOURCE,
  APPROVAL_REQUEST_RESOURCE,
  APPROVAL_TEMPLATE_RESOURCE,
  approvalHubViews,
  approvalRequestStatuses,
  approvalSubjectKinds,
  approvalsEvents,
  approvalTemplateStatuses,
} from "@open-workspace/core/approvals";
import { administrationLeftOut, type Availability, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import {
  APPROVAL_CARD_ACTIONS,
  APPROVAL_CHAT_CARDS,
  APPROVAL_FLOW_PORT,
  APPROVAL_TODOS_PORT,
  AWAY_DELEGATE_PORT,
  BASE_REPORTING_PORT,
  CALENDAR_OOO_PORT,
} from "@open-workspace/server-core/approvals";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { DRIVE_APPROVALS_PORT } from "@open-workspace/server-core/drive-approvals";
import { EVENTS } from "@open-workspace/server-core/events";
import { LEARNING_CAPTURE } from "@open-workspace/server-core/learning";
import { DECISION_SOURCE_PORT } from "@open-workspace/server-core/projects";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { APPROVAL_BASE_RECORD_LOCKS } from "@open-workspace/server-core/office-tables";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { APPROVALS_REPOSITORY } from "./repository.ts";
import { createApprovalsService } from "./service.ts";

/*
 * Approvals server module (BP55 Step 2; Part B.2–B.4, C.4–C.5, Part F):
 * Unified Approvals Hub, versioned approval templates, conditional & DoA chains,
 * strict record-level READ visibility, Chat card & phone-link decisions,
 * AX1 never-list guard with explicit template delegation, and read-only Bases reporting sync.
 */

const notificationTexts = {
  "en-US": {
    "approvals.notify.assigned": "Approval needed: {title} ({step})",
    "approvals.notify.summary": "{summary}",
    "approvals.notify.copied": "Copied on approval: {title}",
    "approvals.notify.completed": "Approval {outcome}: {title}",
    "approvals.notify.returned": "Changes requested on approval: {title}",
    "approvals.notify.reminder": "Reminder: approval waiting on {title} ({step})",
  },
  "zh-CN": {
    "approvals.notify.assigned": "待您审批：{title}（{step}）",
    "approvals.notify.summary": "{summary}",
    "approvals.notify.copied": "抄送审批：{title}",
    "approvals.notify.completed": "审批结果（{outcome, select, approved {已通过} declined {已拒绝} returned {已退回} expired {已过期} withdrawn {已撤回} other {已处理}}）：{title}",
    "approvals.notify.returned": "审批已退回修改：{title}",
    "approvals.notify.reminder": "审批提醒：{title}（{step}）待您处理",
  },
};

const base = { version: 1, module: "approvals", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const personalOnlyLeftOut = {
  mcp: "Personal approval delegations must be configured directly by the signed-in person, never by an agent or third-party app.",
  automation: "Personal approval delegations must be configured directly by the signed-in person, never by an automated flow.",
} as const;
const readPersonalLeftOut = {
  automation: "Personal delegation lookup applies to an interactive caller and is not used as a step inside automated flows.",
} as const;

const anyObjectSchema: JsonSchema = { type: "object", additionalProperties: true };
const idProp = { type: "string", minLength: 1, maxLength: 200 };

type AccessGuard = (context: ExecutionContext) => void;

const requireMember: AccessGuard = (context) => {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access organization approval workflows.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access personal or member approval workflows.");
  }
};

const requireHumanMember: AccessGuard = (context) => {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot configure personal approval delegations.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot configure personal approval delegations.");
  }
};

const memberAvailability = (context: ExecutionContext): Availability => {
  if (context.role === "guest") {
    return { state: "unsupported", reason: "Guests cannot access organization approval workflows." };
  }
  if (context.actor.kind === "service") {
    return { state: "unsupported", reason: "Service accounts cannot access personal or member approval workflows." };
  }
  return { state: "ready" };
};

const TIMEOUT_SWEEP_MS = 60_000;

export const approvals: ServerModule = {
  manifest: {
    id: "approvals",
    version: "0.1.0",
    platform: PLATFORM_API,
    requires: [APPROVALS_REPOSITORY, EVENTS],
    provides: [APPROVAL_CARD_ACTIONS, AWAY_DELEGATE_PORT, APPROVAL_BASE_RECORD_LOCKS],
    optional: [
      AUTHORIZATION,
      LOCALIZATION,
      MEMBERSHIPS,
      REQUESTS,
      NOTIFICATIONS,
      RETENTION_PORT,
      SERVER_SKILLS,
      { ...ADMIN_PRIVILEGES, lookup: "on-use" },
      { ...AGENT_ACCOUNTS, lookup: "on-use" },
      { ...ORGANIZATION_ROLES, lookup: "on-use" },
      { ...DRIVE_APPROVALS_PORT, lookup: "on-use" },
      { ...APPROVAL_FLOW_PORT, lookup: "on-use" },
      { ...APPROVAL_CHAT_CARDS, lookup: "on-use" },
      { ...BASE_REPORTING_PORT, lookup: "on-use" },
      { ...CALENDAR_OOO_PORT, lookup: "on-use" },
      { ...APPROVAL_TODOS_PORT, lookup: "on-use" },
      { ...LEARNING_CAPTURE, lookup: "on-use" },
      { ...DECISION_SOURCE_PORT, lookup: "on-use" },
    ],
    events: Object.values(approvalsEvents),
    privileges: [
      {
        id: "approvals.templates.manage",
        name: "Approval templates",
        description: "Creates, edits, publishes, archives, configures read-only reporting sync, and sweeps retention for approval templates across the organization or scoped departments.",
        acts: ["create", "edit", "publish", "delete", "read"],
        resourceKinds: [APPROVAL_TEMPLATE_RESOURCE],
        departmentScopable: true,
        capabilities: [
          "approvals.template.create",
          "approvals.template.update",
          "approvals.template.publish",
          "approvals.template.archive",
          "approvals.reporting.sync",
          "approvals.retention.sweep",
          "approvals.timeouts.sweep",
        ],
      },
    ],
    resourceRoles: [
      {
        resourceKind: APPROVAL_REQUEST_RESOURCE,
        label: "Approval request",
        roles: [
          { role: "submitter", coreRole: "viewer", description: "View own submitted approval request, comment, or withdraw before completion." },
          { role: "copy_to", coreRole: "viewer", description: "Copied observer: read-only visibility into the approval request once reached." },
          { role: "approver", coreRole: "editor", description: "Reached step approver: view request details and record approve, reject, return, forward, or add-approver decisions." },
          { role: "template_admin", coreRole: "manager", description: "Approval template administrator: inspect and administer requests under scoped templates." },
        ],
        notes: "Approvals enforce strict record-level READ visibility: only the submitter, reached approvers, copy-to recipients, and scoped template admins can read a request.",
      },
      {
        resourceKind: APPROVAL_TEMPLATE_RESOURCE,
        label: "Approval template",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Inspect published approval templates available to submit." },
          { role: "editor", coreRole: "editor", description: "Draft and revise approval templates and chain rules." },
          { role: "manager", coreRole: "manager", description: "Publish, archive, configure reporting sync, and govern approval templates." },
        ],
      },
      {
        resourceKind: APPROVAL_DELEGATE_RESOURCE,
        label: "Approval delegation rule",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Read personal away-delegation and template agent-delegation rules." },
          { role: "manager", coreRole: "manager", description: "Configure personal away-delegation and explicit template agent-delegation rules." },
        ],
      },
    ],
    notificationResources: [{ app: "approvals", type: APPROVAL_REQUEST_RESOURCE }],
    attentionKinds: [
      {
        id: "approvals.request.assigned",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["approvals.request.decide"],
        p0Criteria: "Approval step due today or overdue based on its SLA deadline.",
        description: "An approval step assigned to the caller that requires an Approve or Reject decision.",
      },
      {
        id: "approvals.request.pending",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["approvals.request.decide"],
        p0Criteria: "Payment or high-risk approval due today, exceeding org money threshold, or SLA breach imminent.",
        description: "An approval request waiting for the caller to approve, decline, or return.",
      },
      {
        id: "approvals.request.decided",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; informational status update on a submitted approval.",
        description: "Outcome update when an approval request is approved, declined, returned, or expired.",
      },
    ],
  },

  start(server, services) {
    services.find(SERVER_SKILLS)?.add("approvals", new URL("../skills/", import.meta.url));
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("approvals", notificationTexts);

    const repository = services.get(APPROVALS_REPOSITORY);
    const service = createApprovalsService({
      repository,
      events: services.get(EVENTS),
      authorization: services.find(AUTHORIZATION),
      localization: services.find(LOCALIZATION),
      memberships: services.find(MEMBERSHIPS),
      requests: services.find(REQUESTS),
      notifications,
      retention: services.find(RETENTION_PORT),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      agentAccounts: () => services.find(AGENT_ACCOUNTS),
      orgRoles: () => services.find(ORGANIZATION_ROLES),
      driveApprovals: () => services.find(DRIVE_APPROVALS_PORT),
      flowApprovals: () => services.find(APPROVAL_FLOW_PORT),
      chatCards: () => services.find(APPROVAL_CHAT_CARDS),
      baseReporting: () => services.find(BASE_REPORTING_PORT),
      calendarOoo: () => services.find(CALENDAR_OOO_PORT),
      todos: () => services.find(APPROVAL_TODOS_PORT),
      learning: () => services.find(LEARNING_CAPTURE),
      decisionSources: () => services.find(DECISION_SOURCE_PORT),
      now: server.now,
    });

    services.provide(APPROVAL_CARD_ACTIONS, service.cardActionsPort);
    const lockedReportingRecordsByTable = async (workspace: string, baseFileId: string): Promise<Map<string, Set<string>>> => {
      const byTable = new Map<string, Set<string>>();
      // Scan ALL requests in this workspace synced to `baseFileId` (no 500-row cap and independent of whether
      // a template's `reportingBaseFileId` was later changed or cleared, so synced rows stay locked).
      const reqs = await repository.listRequestsSyncedToBase(workspace, baseFileId);
      for (const req of reqs) {
        const syncMap = req.resolvedChain?.reportingSync as
          | Record<string, { tableId?: string; recordId?: string }>
          | undefined;
        const entry = syncMap?.[baseFileId];
        if (!entry?.tableId || !entry.recordId) continue;
        let set = byTable.get(entry.tableId);
        if (!set) {
          set = new Set<string>();
          byTable.set(entry.tableId, set);
        }
        set.add(entry.recordId);
      }
      return byTable;
    };
    services.provide(APPROVAL_BASE_RECORD_LOCKS, {
      async lockedRecordIds(workspace, baseFileId, tableId) {
        const byTable = await lockedReportingRecordsByTable(workspace, baseFileId);
        if (tableId) return [...(byTable.get(tableId) ?? [])];
        const all = new Set<string>();
        for (const set of byTable.values()) for (const id of set) all.add(id);
        return [...all];
      },
      lockedRecordsByTable: lockedReportingRecordsByTable,
    });
    services.provide(AWAY_DELEGATE_PORT, {
      async getActiveDelegate(workspace, userId, at) {
        const away = await repository.getAwayDelegate(workspace, userId);
        if (!away || !away.active || !away.delegateUserId || away.delegateUserId === userId) return undefined;
        const inWindow = (away.startsAt === undefined || at >= away.startsAt) && (away.endsAt === undefined || at <= away.endsAt);
        if (!inWindow) return undefined;
        return { delegateUserId: away.delegateUserId, ...(away.reason ? { reason: away.reason } : {}) };
      },
    });

    let timeoutSweeper: NodeJS.Timeout | undefined;
    if (server.config.worker !== "off") {
      timeoutSweeper = setInterval(() => {
        void repository
          .listWorkspacesWithActiveSteps()
          .then(async (workspaces) => {
            for (const workspaceId of workspaces) {
              await service.sweepTimeouts(workspaceId).catch(() => undefined);
            }
          })
          .catch(() => undefined);
      }, TIMEOUT_SWEEP_MS);
      timeoutSweeper.unref();
    }

    const cap = <Input,>(
      definition: CapabilityDefinition,
      run: (input: Input, context: ExecutionContext) => Promise<unknown> | unknown,
      guard: AccessGuard = requireMember,
    ): Capability => ({
      definition,
      availability: memberAvailability,
      run: (async (input: Input, context: ExecutionContext) => {
        guard(context);
        return run(input, context);
      }) as Capability["run"],
    });

    const capabilities: Capability[] = [
      // -----------------------------------------------------------------------
      // Unified Approvals Hub & Requests
      cap<{
        view?: (typeof approvalHubViews)[number];
        kind?: (typeof approvalSubjectKinds)[number];
        state?: (typeof approvalRequestStatuses)[number];
        templateId?: string;
        dateFrom?: number;
        dateTo?: number;
        personId?: string;
        limit?: number;
      }>(
        {
          ...base,
          id: "approvals.hub.list",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_REQUEST_RESOURCE }],
          description: "Lists every approval the caller participates in across template approvals, Drive file approvals, Flow decision steps, access requests, and agent confirmations, enforcing strict record-level read visibility and supporting view and attribute filters.",
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              view: { type: "string", enum: [...approvalHubViews], description: "Hub perspective: awaiting_me, sent, decided_by_me, copied_to_me, or all." },
              kind: { type: "string", enum: [...approvalSubjectKinds], description: "Optional subject kind filter: template, file, flow, access, or agent." },
              state: { type: "string", enum: [...approvalRequestStatuses], description: "Optional status filter." },
              templateId: { ...idProp, description: "Optional approval template id filter." },
              dateFrom: { type: "integer", minimum: 0, description: "Optional start timestamp filter in milliseconds." },
              dateTo: { type: "integer", minimum: 0, description: "Optional end timestamp filter in milliseconds." },
              personId: { ...idProp, description: "Optional requester or approver user id filter." },
              limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of items returned." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["items"],
            properties: { items: { type: "array", items: anyObjectSchema } },
          },
        },
        async (input, context) => ({ items: (await service.listHub(context, input)).items }),
      ),

      cap<{
        view?: (typeof approvalHubViews)[number];
        state?: (typeof approvalRequestStatuses)[number];
        templateId?: string;
        dateFrom?: number;
        dateTo?: number;
        completedFrom?: number;
        completedBefore?: number;
        personId?: string;
        limit?: number;
      }>(
        {
          ...base,
          id: "approvals.request.list",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_REQUEST_RESOURCE }],
          description: "Lists template approval requests visible to the caller (as submitter, reached approver, copy-to recipient, or template administrator), filtered by view, state, template, date range, or participant.",
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              view: { type: "string", enum: [...approvalHubViews], description: "View filter: awaiting_me, sent, decided_by_me, copied_to_me, or all." },
              state: { type: "string", enum: [...approvalRequestStatuses], description: "Optional status filter." },
              templateId: { ...idProp, description: "Optional template id filter." },
              dateFrom: { type: "integer", minimum: 0, description: "Optional start timestamp in milliseconds." },
              dateTo: { type: "integer", minimum: 0, description: "Optional end timestamp in milliseconds." },
              completedFrom: { type: "integer", minimum: 0, description: "Inclusive final resolution time in milliseconds. Orders by most recent resolution." },
              completedBefore: { type: "integer", minimum: 0, description: "Exclusive final resolution time in milliseconds. Orders by most recent resolution." },
              personId: { ...idProp, description: "Optional requester or approver user id filter." },
              limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of items returned." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["items"],
            properties: {
              items: { type: "array", items: anyObjectSchema },
              hasMore: { type: "boolean", description: "True when another visible matching request was found beyond the limit." },
            },
          },
        },
        async (input, context) => service.listHub(context, { ...input, kind: "template" }),
      ),

      cap<{ id: string }>(
        {
          ...base,
          id: "approvals.request.get",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Reads full details of an approval request including form values, attachments, chain steps with decisions, comments, and allowed actions. Enforces strict record-level visibility: only submitter, reached approvers, copy-to recipients, and template admins may read.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { ...idProp, description: "Approval request id." } },
          },
          output: anyObjectSchema,
        },
        async ({ id }, context) => service.getRequest(context, id),
      ),

      cap<{ templateId: string; formValues?: Record<string, unknown>; templateVersion?: number }>(
        {
          ...base,
          id: "approvals.request.preview",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_TEMPLATE_RESOURCE, target: "templateId" }],
          description: "Computes and previews the exact approval route before submission for a template and draft form values, returning server-computed totals, resolved steps with approver names, DoA authority limits, away delegates, warnings, and any blocking errors.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["templateId"],
            properties: {
              templateId: { ...idProp, description: "Published approval template id." },
              formValues: { type: "object", additionalProperties: true, description: "Draft form values to evaluate conditions and DoA limits against." },
              templateVersion: { type: "integer", minimum: 1, description: "Optional specific template version to preview." },
            },
          },
          output: anyObjectSchema,
        },
        async (input, context) => service.previewRoute(context, { ...input, formValues: input.formValues ?? {} }),
      ),

      cap<{
        templateId: string;
        title?: string;
        formValues: Record<string, unknown>;
        attachments?: { fileId: string; name?: string; versionNumber?: number }[];
        copyToUserIds?: string[];
      }>(
        {
          ...base,
          id: "approvals.request.create",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "create", resource: APPROVAL_REQUEST_RESOURCE }],
          description: "Submits a new approval request against a published approval template, locking the template version, server-computing line-item totals, resolving conditional and DoA approval steps, notifying active approvers across Chat/AP3/mail/To-dos, and returning the created record.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["templateId", "formValues"],
            properties: {
              templateId: { ...idProp, description: "Published approval template id." },
              title: { type: "string", maxLength: 300, description: "Optional custom request title." },
              formValues: { type: "object", additionalProperties: true, description: "Form values matching the template schema; line item totals are recomputed on the server." },
              attachments: { type: "array", items: anyObjectSchema, description: "Optional Drive file attachments." },
              copyToUserIds: { type: "array", items: idProp, description: "Optional extra copy-to recipient user ids." },
            },
          },
          output: anyObjectSchema,
        },
        async (input, context) => service.createRequest(context, input),
      ),

      cap<{ id: string; decision: "approved" | "declined"; comment?: string; stepId?: string }>(
        {
          ...base,
          id: "approvals.request.decide",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "respond", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Records an approve or decline decision on an active approval step. Strictly on the agent never-list: any agent call is refused with 403 unless an explicit person-granted AX1 template delegation permits it. Enforces non-self-approval, SoD, away-delegate attribution, and duplicate-approver auto-pass.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id", "decision"],
            properties: {
              id: { ...idProp, description: "Approval request id." },
              decision: { type: "string", enum: ["approved", "declined"], description: "Decision to record on the active step." },
              comment: { type: "string", maxLength: 2000, description: "Optional decision comment." },
              stepId: { ...idProp, description: "Optional active step id to decide." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, decision, comment, stepId }, context) =>
          service.decideRequest(context, { requestId: id, decision, ...(comment ? { comment } : {}), ...(stepId ? { stepId } : {}) }),
      ),

      cap<{ id: string; comment: string; stepId?: string }>(
        {
          ...base,
          id: "approvals.request.return",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "respond", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Returns a pending approval request from an active step back to its submitter with required revision feedback, preserving full chain history so the submitter can edit form values and resubmit.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id", "comment"],
            properties: {
              id: { ...idProp, description: "Approval request id." },
              comment: { type: "string", minLength: 1, maxLength: 2000, description: "Feedback describing required edits before resubmission." },
              stepId: { ...idProp, description: "Optional active step id." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, comment, stepId }, context) =>
          service.returnRequest(context, { requestId: id, comment, ...(stepId ? { stepId } : {}) }),
      ),

      cap<{
        id: string;
        title?: string;
        formValues: Record<string, unknown>;
        attachments?: { fileId: string; name?: string; versionNumber?: number }[];
        note?: string;
      }>(
        {
          ...base,
          id: "approvals.request.resubmit",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "edit", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Edits and resubmits a returned approval request as its original submitter under the exact locked template version, preserving prior chain return history and activating the new review steps.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id", "formValues"],
            properties: {
              id: { ...idProp, description: "Returned approval request id." },
              title: { type: "string", maxLength: 300, description: "Optional updated title." },
              formValues: { type: "object", additionalProperties: true, description: "Revised form values." },
              attachments: { type: "array", items: anyObjectSchema, description: "Optional updated file attachments." },
              note: { type: "string", maxLength: 2000, description: "Optional note summarizing changes made." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, ...rest }, context) => service.resubmitRequest(context, { requestId: id, ...rest }),
      ),

      cap<{ id: string; reason?: string }>(
        {
          ...base,
          id: "approvals.request.withdraw",
          kind: "command",
          effect: "write",
          idempotent: true,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "cancel", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Withdraws a pending or returned approval request as its submitter, cancelling active AP3 phone/link requests, closing pending To-do reminders, and publishing approvals.request.withdrawn.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: {
              id: { ...idProp, description: "Approval request id to withdraw." },
              reason: { type: "string", maxLength: 1000, description: "Optional withdrawal reason." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, reason }, context) => service.withdrawRequest(context, { requestId: id, ...(reason ? { reason } : {}) }),
      ),

      cap<{ id: string; userId: string; position?: "current_step" | "after_current"; label?: string; note?: string }>(
        {
          ...base,
          id: "approvals.approver.add",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "edit", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Dynamically adds an approver to the active step or inserts a new approval step immediately after it, enforcing active membership, non-self-approval, and BP57B separation of duties.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id", "userId"],
            properties: {
              id: { ...idProp, description: "Pending approval request id." },
              userId: { ...idProp, description: "Active organization member user id to add as approver." },
              position: { type: "string", enum: ["current_step", "after_current"], description: "Whether to add to current_step or insert a new step after_current." },
              label: { type: "string", maxLength: 200, description: "Optional label when inserting a new step." },
              note: { type: "string", maxLength: 1000, description: "Optional explanation recorded in the discussion thread." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, ...rest }, context) => service.addApprover(context, { requestId: id, ...rest }),
      ),

      cap<{ id: string; body: string }>(
        {
          ...base,
          id: "approvals.request.comment",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "post", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Posts a discussion comment on an approval request visible to its authorized participants (submitter, reached approvers, copy-to recipients, and template admins).",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id", "body"],
            properties: {
              id: { ...idProp, description: "Approval request id." },
              body: { type: "string", minLength: 1, maxLength: 4000, description: "Comment text." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, body }, context) => service.commentRequest(context, { requestId: id, body }),
      ),

      cap<{ id: string; draftComment?: boolean }>(
        {
          ...base,
          id: "approvals.request.summarize",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_REQUEST_RESOURCE, target: "id" }],
          description: "Summarizes an approval request for a participant or their Workspace Agent secretary, listing server-verified totals, risks, policy checks, and an optional drafted review comment without deciding the request.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: {
              id: { ...idProp, description: "Approval request id to summarize." },
              draftComment: { type: "boolean", description: "Whether to include a suggested review comment (defaults to true)." },
            },
          },
          output: anyObjectSchema,
        },
        async ({ id, draftComment }, context) => service.summarizeRequest(context, { requestId: id, draftComment }),
      ),

      cap<{ id: string; message?: string }>(
        {
          ...base,
          id: "approvals.request.remind",
          kind: "command",
          effect: "write",
          idempotent: false,
          requires: { scopes: ["write"] },
          channels: [...allChannels],
          acts: [{ act: "notify", resource: APPROVAL_REQUEST_RESOURCE, target: "id", reaches: ["people"] }],
          description: "Sends a reminder notification to active pending approvers of an approval request and records the reminder in the discussion thread. Callable by participants or their secretary.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: {
              id: { ...idProp, description: "Pending approval request id." },
              message: { type: "string", maxLength: 1000, description: "Optional reminder message." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["requestId", "remindedUserIds", "stepId"],
            properties: {
              requestId: { type: "string" },
              remindedUserIds: { type: "array", items: { type: "string" } },
              stepId: { type: "string" },
            },
          },
        },
        async ({ id, message }, context) => service.remindRequest(context, { requestId: id, ...(message ? { message } : {}) }),
      ),

      // -----------------------------------------------------------------------
      // Approval Templates (Discover Starters, Read, & Admin CRUD / Versioning)
      cap<Record<string, never>>(
        {
          ...base,
          id: "approvals.template.starters",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_TEMPLATE_RESOURCE }],
          description: "Returns the 5 built-in Discover starter approval templates (Expense claim, Leave request, Business trip, Purchase request with DoA, and Contract review) ready for instant publishing or customization.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["starters"],
            properties: { starters: { type: "array", items: anyObjectSchema } },
          },
        },
        async () => ({ starters: service.listStarterTemplates() }),
      ),

      cap<{ status?: (typeof approvalTemplateStatuses)[number]; category?: string; includeAll?: boolean }>(
        {
          ...base,
          id: "approvals.template.list",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_TEMPLATE_RESOURCE }],
          description: "Lists approval templates available to the caller (published templates matching their submitter audience, plus draft and archived templates for administrators and template admins).",
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              status: { type: "string", enum: [...approvalTemplateStatuses], description: "Optional lifecycle status filter." },
              category: { type: "string", maxLength: 80, description: "Optional category filter." },
              includeAll: { type: "boolean", description: "For administrators: include draft and archived templates." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["templates"],
            properties: {
              templates: { type: "array", items: anyObjectSchema },
              canManageTemplates: { type: "boolean" },
            },
          },
        },
        async (input, context) => ({
          templates: await service.listTemplates(context, input),
          canManageTemplates: await service.canManageAnyTemplate(context),
        }),
      ),

      cap<{ id: string }>(
        {
          ...base,
          id: "approvals.template.get",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: [...allChannels],
          acts: [{ act: "read", resource: APPROVAL_TEMPLATE_RESOURCE, target: "id" }],
          description: "Reads a single approval template definition along with its immutable version history, form schema, chain rules, special cases, department overrides, and reporting sync binding.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { ...idProp, description: "Approval template id." } },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["template", "versions"],
            properties: {
              template: anyObjectSchema,
              versions: { type: "array", items: anyObjectSchema },
            },
          },
        },
        async ({ id }, context) => service.getTemplate(context, id),
      ),

      cap<Parameters<typeof service.createTemplate>[1]>(
        {
          ...base,
          id: "approvals.template.create",
          kind: "command",
          effect: "write",
          idempotent: false,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "create", resource: APPROVAL_TEMPLATE_RESOURCE }],
          description: "Creates a new versioned approval template (draft or immediately published) with form fields, conditional and DoA approval chain rules, 6 special-case settings, and optional per-department route overrides. Scoped to department admins when scopeDepartmentId is set.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["name", "formSchema", "chainSpec"],
            properties: {
              slug: { type: "string", maxLength: 80, description: "Optional unique lowercase slug." },
              name: { type: "string", minLength: 1, maxLength: 200, description: "Display name of the approval template." },
              description: { type: "string", maxLength: 1000, description: "Description shown to submitters." },
              category: { type: "string", maxLength: 80, description: "Category such as finance, hr, travel, procurement, legal." },
              scopeDepartmentId: { type: ["string", "null"], description: "Department scope id for department-admin templates, or null for org-wide." },
              departmentOverrides: { type: "array", items: anyObjectSchema, description: "Optional per-department chain and special-case overrides." },
              submitterAudience: { ...anyObjectSchema, description: "Who may submit requests using this template." },
              formSchema: { ...anyObjectSchema, description: "Form fields definition including optional line_items and amountFieldId." },
              chainSpec: { ...anyObjectSchema, description: "Approval chain nodes including steps, nested conditional branches, and copy-to rules." },
              specialCases: { ...anyObjectSchema, description: "Settings for the 6 approval special cases (self-approval, duplicates, fallback, SLA timeouts, away delegate, SoD)." },
              timeoutConfig: { ...anyObjectSchema, description: "SLA reminder and escalation timeout durations." },
              reportingBaseFileId: { type: ["string", "null"], description: "Optional admin-owned smart table file id for read-only reporting sync." },
              reportingBaseTableId: { type: ["string", "null"], description: "Optional smart table id within the Base file." },
              templateAdminIds: { type: "array", items: idProp, description: "User ids of template administrators allowed to manage and read submissions." },
              publish: { type: "boolean", description: "When true, publishes version 1 immediately." },
            },
          },
          output: anyObjectSchema,
        },
        async (input, context) => service.createTemplate(context, input),
      ),

      cap<Parameters<typeof service.updateTemplate>[1]>(
        {
          ...base,
          id: "approvals.template.update",
          kind: "command",
          effect: "write",
          idempotent: false,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "edit", resource: APPROVAL_TEMPLATE_RESOURCE, target: "id" }],
          description: "Updates an approval template's form schema, chain rules, special cases, department overrides, or reporting sync binding. Publishing changes creates a new immutable version (v+1) while in-flight requests stay locked to their original version.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: {
              id: { ...idProp, description: "Approval template id to update." },
              name: { type: "string", minLength: 1, maxLength: 200, description: "Updated display name." },
              description: { type: "string", maxLength: 1000, description: "Updated description." },
              category: { type: "string", maxLength: 80, description: "Updated category." },
              departmentOverrides: { type: "array", items: anyObjectSchema, description: "Replacement per-department route overrides." },
              submitterAudience: { ...anyObjectSchema, description: "Updated submitter audience." },
              formSchema: { ...anyObjectSchema, description: "Updated form schema." },
              chainSpec: { ...anyObjectSchema, description: "Updated chain spec." },
              specialCases: { ...anyObjectSchema, description: "Updated special cases config." },
              timeoutConfig: { ...anyObjectSchema, description: "Updated SLA timeout config." },
              reportingBaseFileId: { type: ["string", "null"], description: "Reporting smart table file id." },
              reportingBaseTableId: { type: ["string", "null"], description: "Reporting smart table id." },
              templateAdminIds: { type: "array", items: idProp, description: "Replacement list of template admin user ids." },
              publish: { type: "boolean", description: "Whether to publish a new immutable version immediately." },
            },
          },
          output: anyObjectSchema,
        },
        async (input, context) => service.updateTemplate(context, input),
      ),

      cap<{ id: string }>(
        {
          ...base,
          id: "approvals.template.publish",
          kind: "command",
          effect: "write",
          idempotent: false,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "publish", resource: APPROVAL_TEMPLATE_RESOURCE, target: "id" }],
          description: "Publishes a new immutable version of an approval template, binds or updates its backing Flow definition, and emits approvals.template.published. In-flight requests continue on their started version.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { ...idProp, description: "Approval template id to publish." } },
          },
          output: anyObjectSchema,
        },
        async ({ id }, context) => service.publishTemplate(context, id),
      ),

      cap<{ id: string }>(
        {
          ...base,
          id: "approvals.template.archive",
          kind: "command",
          effect: "write",
          idempotent: true,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "delete", resource: APPROVAL_TEMPLATE_RESOURCE, target: "id" }],
          description: "Archives an approval template so no new requests can be submitted against it while preserving all historical requests and template versions for audit and retention.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { ...idProp, description: "Approval template id to archive." } },
          },
          output: anyObjectSchema,
        },
        async ({ id }, context) => service.archiveTemplate(context, id),
      ),

      cap<{ templateId: string; baseFileId?: string; tableId?: string; tableName?: string }>(
        {
          ...base,
          id: "approvals.reporting.sync",
          kind: "command",
          effect: "write",
          idempotent: true,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "edit", resource: APPROVAL_TEMPLATE_RESOURCE, target: "templateId" }],
          description: "Syncs a template's approval submissions into an administrator-owned Univer Bases smart table for reporting dashboards, locking synced records read-only via Bases record permissions so reports can never be edited into decisions.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["templateId"],
            properties: {
              templateId: { ...idProp, description: "Approval template id whose submissions should be synced." },
              baseFileId: { ...idProp, description: "Smart table (Base) Drive file id owned/editable by the template administrator." },
              tableId: { type: "string", description: "Optional existing table id or name inside the Base file." },
              tableName: { type: "string", maxLength: 120, description: "Optional table name when creating the reporting table." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["fileId", "tableId", "tableName", "syncedCount", "readOnlyLocked", "lockedRecordIds"],
            properties: {
              fileId: { type: "string" },
              tableId: { type: "string" },
              tableName: { type: "string" },
              syncedCount: { type: "integer" },
              readOnlyLocked: { type: "boolean" },
              lockedRecordIds: { type: "array", items: { type: "string" } },
            },
          },
        },
        async (input, context) => service.syncReporting(context, input),
      ),

      cap<{ olderThanDays?: number; dryRun?: boolean }>(
        {
          ...base,
          id: "approvals.retention.sweep",
          kind: "command",
          effect: "destructive",
          idempotent: true,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "delete", resource: APPROVAL_TEMPLATE_RESOURCE }],
          description: "For organization administrators: runs a BP21 retention expiry sweep over completed approval records while strictly preserving every record protected by active legal holds or keep retention rules.",
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              olderThanDays: { type: "integer", minimum: 1, maximum: 36500, description: "Purge completed approvals older than this many days when allowed by retention policy." },
              dryRun: { type: "boolean", description: "When true, previews how many records would be purged vs preserved without deleting." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["inspected", "preservedByHoldOrRule", "purged", "dryRun", "preservedIds"],
            properties: {
              inspected: { type: "integer" },
              preservedByHoldOrRule: { type: "integer" },
              purged: { type: "integer" },
              dryRun: { type: "boolean" },
              preservedIds: { type: "array", items: { type: "string" } },
            },
          },
        },
        async (input, context) => service.sweepRetention(context, input),
      ),

      cap<{ atMs?: number }>(
        {
          ...base,
          id: "approvals.timeouts.sweep",
          kind: "command",
          effect: "write",
          idempotent: true,
          administrative: true,
          audited: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: administrationLeftOut,
          acts: [{ act: "edit", resource: APPROVAL_TEMPLATE_RESOURCE }],
          description: "For organization administrators: executes the approval SLA timeout sweep to send reminder notifications and escalate or expire overdue pending approval steps while cleaning up stale AP3 requests and To-dos.",
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              atMs: { type: "integer", minimum: 0, description: "Optional evaluation timestamp in milliseconds (defaults to server current time)." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["reminded", "escalated", "expired"],
            properties: {
              reminded: { type: "integer" },
              escalated: { type: "integer" },
              expired: { type: "integer" },
            },
          },
        },
        async (input, context) => service.sweepTimeoutsForContext(context, input),
      ),

      // -----------------------------------------------------------------------
      // Away Delegates & AX1 Template-Scoped Agent Delegations
      cap<Record<string, never>>(
        {
          ...base,
          id: "approvals.delegate.get",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: ["http", "mcp", "cli"],
          leftOut: readPersonalLeftOut,
          acts: [{ act: "read", resource: APPROVAL_DELEGATE_RESOURCE }],
          description: "Returns the caller's active approval away-delegation rule (delegate person, start/end timestamps, and reason) or null when no away delegate is configured.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["delegate"],
            properties: { delegate: { type: ["object", "null"], additionalProperties: true } },
          },
        },
        async (_input, context) => ({ delegate: await service.getAwayDelegate(context) }),
        requireHumanMember,
      ),

      cap<{ delegateUserId?: string | null; startsAt?: number; endsAt?: number; reason?: string; active?: boolean }>(
        {
          ...base,
          id: "approvals.delegate.set",
          kind: "command",
          effect: "write",
          idempotent: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: personalOnlyLeftOut,
          acts: [{ act: "edit", resource: APPROVAL_DELEGATE_RESOURCE }],
          description: "Sets or clears the caller's away approval delegate for a date window (or Calendar out-of-office period) so decisions taken while away are routed to the delegate and stamped on behalf of the original approver.",
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              delegateUserId: { type: ["string", "null"], description: "Active organization member user id to act on your behalf while away, or null to clear." },
              startsAt: { type: "integer", minimum: 0, description: "Delegation start timestamp in milliseconds." },
              endsAt: { type: "integer", minimum: 0, description: "Delegation end timestamp in milliseconds." },
              reason: { type: "string", maxLength: 300, description: "Optional away reason (e.g., Annual leave)." },
              active: { type: "boolean", description: "Set false to clear the away delegate." },
            },
          },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["delegate"],
            properties: { delegate: { type: ["object", "null"], additionalProperties: true } },
          },
        },
        async (input, context) => ({ delegate: await service.setAwayDelegate(context, input) }),
        requireHumanMember,
      ),

      cap<Record<string, never>>(
        {
          ...base,
          id: "approvals.agent.delegation.list",
          kind: "query",
          effect: "none",
          idempotent: true,
          requires: { scopes: ["read"] },
          channels: ["http", "mcp", "cli"],
          leftOut: readPersonalLeftOut,
          acts: [{ act: "read", resource: APPROVAL_DELEGATE_RESOURCE }],
          description: "Lists the caller's explicit AX1 template-scoped agent approval delegations showing which approval templates their personal Workspace Agent is explicitly authorized to decide.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: {
            type: "object",
            additionalProperties: false,
            required: ["delegations"],
            properties: { delegations: { type: "array", items: anyObjectSchema } },
          },
        },
        async (_input, context) => ({ delegations: await service.listAgentDelegations(context) }),
        requireHumanMember,
      ),

      cap<{
        templateId: string;
        agentId?: string | null;
        allowApprove?: boolean;
        allowDecline?: boolean;
        maxAmount?: number | null;
        currency?: string | null;
        expiresAt?: number | null;
        active?: boolean;
      }>(
        {
          ...base,
          id: "approvals.agent.delegation.set",
          kind: "command",
          effect: "write",
          idempotent: true,
          requires: { scopes: ["write"] },
          channels: ["http", "cli"],
          leftOut: personalOnlyLeftOut,
          acts: [{ act: "edit", resource: APPROVAL_DELEGATE_RESOURCE }],
          description: "Grants or revokes an explicit AX1 template-scoped delegation allowing the caller's personal Workspace Agent to decide requests of one specific approval template (optionally bounded by maxAmount and expiresAt). Must be called directly by the signed-in person.",
          input: {
            type: "object",
            additionalProperties: false,
            required: ["templateId"],
            properties: {
              templateId: { ...idProp, description: "Approval template id to authorize for your personal Workspace Agent." },
              agentId: { type: ["string", "null"], description: "Optional specific agent id; null allows your active personal agent." },
              allowApprove: { type: "boolean", description: "Whether the agent may approve requests under this template." },
              allowDecline: { type: "boolean", description: "Whether the agent may decline requests under this template." },
              maxAmount: { type: ["number", "null"], minimum: 0, description: "Optional maximum monetary amount the agent may decide." },
              currency: { type: ["string", "null"], maxLength: 10, description: "Optional currency for maxAmount." },
              expiresAt: { type: ["integer", "null"], minimum: 0, description: "Optional expiration timestamp in milliseconds." },
              active: { type: "boolean", description: "Set false to immediately revoke this agent approval delegation." },
            },
          },
          output: anyObjectSchema,
        },
        async (input, context) => service.setAgentDelegation(context, input),
        requireHumanMember,
      ),
    ];

    return {
      capabilities,
      close() {
        if (timeoutSweeper) {
          clearInterval(timeoutSweeper);
          timeoutSweeper = undefined;
        }
      },
    };
  },
};
