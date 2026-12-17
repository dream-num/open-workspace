import { callCapability } from "@open-workspace/client-core/capabilities";
import type {
  ApprovalAgentDelegationView,
  ApprovalAttachment,
  ApprovalChainSpec,
  ApprovalCommentView,
  ApprovalDelegateView,
  ApprovalFormSchema,
  ApprovalHubItem,
  ApprovalHubView,
  ApprovalRequestDetail,
  ApprovalRequestStatus,
  ApprovalRoutePreview,
  ApprovalSpecialCasesConfig,
  ApprovalStarterTemplate,
  ApprovalSubjectKind,
  ApprovalSubmitterAudience,
  ApprovalTemplateStatus,
  ApprovalTemplateVersionView,
  ApprovalTemplateView,
  ApprovalTimeoutConfig,
  DepartmentRouteOverride,
} from "@open-workspace/core/approvals";

export interface ApprovalSummaryResult {
  requestId: string;
  title: string;
  status: ApprovalRequestStatus;
  summary: string;
  risks: string[];
  policyChecks: string[];
  suggestedComment?: string;
  decisionNotice: string;
}

export interface ReportingSyncResult {
  fileId: string;
  tableId: string;
  tableName: string;
  syncedCount: number;
  readOnlyLocked: boolean;
  lockedRecordIds: string[];
}

export interface DepartmentOption {
  id: string;
  name: string;
  displayPath?: string;
}

export interface OrgRoleOption {
  id: string;
  name: string;
  attributes?: { approvalLimit?: { amount: number; currency: string } };
}

export const approvalsApi = {
  listHub: (input: {
    view?: ApprovalHubView;
    kind?: ApprovalSubjectKind;
    state?: ApprovalRequestStatus;
    templateId?: string;
    dateFrom?: number;
    dateTo?: number;
    personId?: string;
    limit?: number;
  } = {}) => callCapability<{ items: ApprovalHubItem[] }>("approvals.hub.list", input),

  getRequest: (id: string) => callCapability<ApprovalRequestDetail>("approvals.request.get", { id }),

  previewRoute: (input: { templateId: string; formValues: Record<string, unknown>; templateVersion?: number }) =>
    callCapability<ApprovalRoutePreview>("approvals.request.preview", input),

  createRequest: (input: {
    templateId: string;
    title?: string;
    formValues: Record<string, unknown>;
    attachments?: ApprovalAttachment[];
    copyToUserIds?: string[];
  }) => callCapability<ApprovalRequestDetail>("approvals.request.create", input),

  decideRequest: (input: { id: string; decision: "approved" | "declined"; comment?: string; stepId?: string }) =>
    callCapability<ApprovalRequestDetail>("approvals.request.decide", input),

  returnRequest: (input: { id: string; comment: string; stepId?: string }) =>
    callCapability<ApprovalRequestDetail>("approvals.request.return", input),

  resubmitRequest: (input: {
    id: string;
    title?: string;
    formValues: Record<string, unknown>;
    attachments?: ApprovalAttachment[];
    note?: string;
  }) => callCapability<ApprovalRequestDetail>("approvals.request.resubmit", input),

  withdrawRequest: (input: { id: string; reason?: string }) =>
    callCapability<ApprovalRequestDetail>("approvals.request.withdraw", input),

  addApprover: (input: {
    id: string;
    userId: string;
    position?: "current_step" | "after_current";
    label?: string;
    note?: string;
  }) => callCapability<ApprovalRequestDetail>("approvals.approver.add", input),

  commentRequest: (input: { id: string; body: string }) =>
    callCapability<ApprovalCommentView>("approvals.request.comment", input),

  summarizeRequest: (input: { id: string; draftComment?: boolean }) =>
    callCapability<ApprovalSummaryResult>("approvals.request.summarize", input),

  remindRequest: (input: { id: string; message?: string }) =>
    callCapability<{ requestId: string; remindedUserIds: string[]; stepId: string }>("approvals.request.remind", input),

  // External Hub Item Decisions (Drive file, Flow decision, AP3 access/agent)
  decideFileApproval: (input: { id: string; decision: "approved" | "declined"; comment?: string }) =>
    callCapability<unknown>("drive.approval.decide", input),

  decideFlowApproval: (input: { id: string; decision: "approved" | "declined"; note?: string }) =>
    callCapability<unknown>("automation.decision.answer", {
      id: input.id,
      approved: input.decision === "approved",
      ...(input.note ? { note: input.note } : {}),
    }),

  decideWorkspaceRequest: (input: { id: string; decision: "approved" | "declined"; note?: string }) =>
    callCapability<unknown>("workspace.request.decide", {
      id: input.id,
      decision: input.decision === "approved" ? "approve" : "decline",
      ...(input.note ? { reason: input.note } : {}),
    }),

  // Templates & Starters
  listStarters: () => callCapability<{ starters: ApprovalStarterTemplate[] }>("approvals.template.starters", {}),

  listTemplates: (input: { status?: ApprovalTemplateStatus; category?: string; includeAll?: boolean } = {}) =>
    callCapability<{ templates: ApprovalTemplateView[]; canManageTemplates?: boolean }>("approvals.template.list", input),

  getTemplate: (id: string) =>
    callCapability<{ template: ApprovalTemplateView; versions: ApprovalTemplateVersionView[] }>("approvals.template.get", { id }),

  createTemplate: (input: {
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
  }) => callCapability<ApprovalTemplateView>("approvals.template.create", input),

  updateTemplate: (input: {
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
  }) => callCapability<ApprovalTemplateView>("approvals.template.update", input),

  publishTemplate: (id: string) => callCapability<ApprovalTemplateView>("approvals.template.publish", { id }),

  archiveTemplate: (id: string) => callCapability<ApprovalTemplateView>("approvals.template.archive", { id }),

  syncReporting: (input: { templateId: string; baseFileId?: string; tableId?: string; tableName?: string }) =>
    callCapability<ReportingSyncResult>("approvals.reporting.sync", input),

  // Delegations
  getAwayDelegate: () => callCapability<{ delegate: ApprovalDelegateView | null }>("approvals.delegate.get", {}),

  setAwayDelegate: (input: {
    delegateUserId?: string | null;
    startsAt?: number;
    endsAt?: number;
    reason?: string;
    active?: boolean;
  }) => callCapability<{ delegate: ApprovalDelegateView | null }>("approvals.delegate.set", input),

  listAgentDelegations: () =>
    callCapability<{ delegations: ApprovalAgentDelegationView[] }>("approvals.agent.delegation.list", {}),

  setAgentDelegation: (input: {
    templateId: string;
    agentId?: string | null;
    allowApprove?: boolean;
    allowDecline?: boolean;
    maxAmount?: number | null;
    currency?: string | null;
    expiresAt?: number | null;
    active?: boolean;
  }) => callCapability<{ delegation: ApprovalAgentDelegationView }>("approvals.agent.delegation.set", input),

  // Directory helpers for designer dropdowns
  listGroups: () =>
    callCapability<{ id: string; name: string; policyOnly?: boolean }[]>("organization.group.list", {}).catch(() => []),

  listDepartments: () =>
    callCapability<{ departments: DepartmentOption[] }>("organization.department.list", {}).catch(() => ({ departments: [] })),

  listOrgRoles: () =>
    callCapability<{ roles: OrgRoleOption[] }>("organization.role.list", {}).catch(() => ({ roles: [] })),
};
