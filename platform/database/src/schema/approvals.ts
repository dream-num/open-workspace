import type {
  ApprovalAttachment,
  ApprovalChainSpec,
  ApprovalCommentView,
  ApprovalFormSchema,
  ApprovalRequestStatus,
  ApprovalSpecialCasesConfig,
  ApprovalStepDecision,
  ApprovalStepMode,
  ApprovalStepStatus,
  ApprovalSubjectKind,
  ApprovalSubmitterAudience,
  ApprovalTargetSpec,
  ApprovalTemplateStatus,
  ApprovalTimeoutConfig,
  DepartmentRouteOverride,
} from "@open-workspace/core/approvals";
import type {
  StoredApprovalAgentDelegation,
  StoredApprovalAwayDelegate,
  StoredApprovalChatCard,
  StoredApprovalComment,
  StoredApprovalRequest,
  StoredApprovalStep,
  StoredApprovalTemplate,
  StoredApprovalTemplateVersion,
  StoredStepAssigneeMeta,
} from "@open-workspace/approvals-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP55 Step 2: Approvals Hub, Templates, Chains & Delegations (migrations 635-639, strictly additive).
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration635 = (big: string) => `
  CREATE TABLE approvals_templates (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'general',
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
    active_version INTEGER NOT NULL DEFAULT 1,
    scope_department_id TEXT,
    department_overrides_json TEXT NOT NULL,
    submitter_audience_json TEXT NOT NULL,
    form_schema_json TEXT NOT NULL,
    chain_spec_json TEXT NOT NULL,
    special_cases_json TEXT NOT NULL,
    timeout_config_json TEXT NOT NULL,
    reporting_base_file_id TEXT,
    reporting_base_table_id TEXT,
    template_admin_ids_json TEXT NOT NULL,
    flow_id TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    published_at ${big},
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, slug)
  );
  CREATE INDEX approvals_templates_status ON approvals_templates (workspace_id, status, updated_at DESC);
  CREATE INDEX approvals_templates_dept ON approvals_templates (workspace_id, scope_department_id);

  CREATE TABLE approvals_template_versions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    template_id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    form_schema_json TEXT NOT NULL,
    chain_spec_json TEXT NOT NULL,
    special_cases_json TEXT NOT NULL,
    timeout_config_json TEXT NOT NULL,
    department_overrides_json TEXT NOT NULL,
    submitter_audience_json TEXT NOT NULL,
    flow_id TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, template_id, version_number),
    FOREIGN KEY (workspace_id, template_id) REFERENCES approvals_templates (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX approvals_template_versions_lookup ON approvals_template_versions (workspace_id, template_id, version_number DESC);
`;

const migration636 = (big: string) => `
  CREATE TABLE approvals_requests (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    template_id TEXT,
    template_version INTEGER,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('template', 'file', 'flow', 'access', 'agent')),
    subject_ref_id TEXT,
    title TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    requester_department_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'returned', 'approved', 'declined', 'withdrawn', 'expired')),
    form_values_json TEXT NOT NULL,
    attachments_json TEXT NOT NULL,
    copy_to_user_ids_json TEXT NOT NULL,
    current_step_index INTEGER NOT NULL DEFAULT 0,
    resolved_chain_json TEXT NOT NULL,
    resubmission_count INTEGER NOT NULL DEFAULT 0,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    completed_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX approvals_requests_created ON approvals_requests (workspace_id, created_at DESC, id);
  CREATE INDEX approvals_requests_requester ON approvals_requests (workspace_id, requester_id, created_at DESC);
  CREATE INDEX approvals_requests_template ON approvals_requests (workspace_id, template_id, status);
`;

const migration637 = (big: string) => `
  CREATE TABLE approvals_steps (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    step_order INTEGER NOT NULL,
    label TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('any_one', 'all')),
    status TEXT NOT NULL CHECK (status IN ('waiting', 'active', 'approved', 'declined', 'returned', 'auto_passed', 'skipped', 'reassigned')),
    target_spec_json TEXT NOT NULL,
    assigned_user_ids_json TEXT NOT NULL,
    assigned_meta_json TEXT NOT NULL,
    active_at ${big},
    due_at ${big},
    reminded_at ${big},
    escalated_at ${big},
    decisions_json TEXT NOT NULL,
    ap3_request_id TEXT,
    notes_json TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, request_id) REFERENCES approvals_requests (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX approvals_steps_request ON approvals_steps (workspace_id, request_id, step_order ASC);
  CREATE INDEX approvals_steps_ap3 ON approvals_steps (workspace_id, ap3_request_id);
  CREATE INDEX approvals_steps_active_due ON approvals_steps (workspace_id, status, due_at);
`;

const migration638 = (big: string) => `
  CREATE TABLE approvals_comments (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    body TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('comment', 'system', 'return_note', 'resubmit_note', 'reminder')),
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, request_id) REFERENCES approvals_requests (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX approvals_comments_request ON approvals_comments (workspace_id, request_id, created_at ASC);

  CREATE TABLE approvals_chat_cards (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, message_id),
    FOREIGN KEY (workspace_id, request_id) REFERENCES approvals_requests (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX approvals_chat_cards_request ON approvals_chat_cards (workspace_id, request_id);
`;

const migration639 = (big: string) => `
  CREATE TABLE approvals_away_delegates (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    delegate_user_id TEXT NOT NULL,
    starts_at ${big} NOT NULL,
    ends_at ${big} NOT NULL,
    reason TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE INDEX approvals_away_delegates_active ON approvals_away_delegates (workspace_id, active, starts_at, ends_at);

  CREATE TABLE approvals_agent_delegations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    template_id TEXT NOT NULL,
    agent_id TEXT,
    allow_approve INTEGER NOT NULL DEFAULT 1,
    allow_decline INTEGER NOT NULL DEFAULT 0,
    max_amount DOUBLE PRECISION,
    currency TEXT,
    expires_at ${big},
    active INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, user_id, template_id)
  );
  CREATE INDEX approvals_agent_delegations_user ON approvals_agent_delegations (workspace_id, user_id, active);
`;

export const approvalsMigrations: Migration[] = [
  { id: 635, name: "approvals templates and versioned snapshots", sqlite: migration635("INTEGER"), postgres: migration635("BIGINT") },
  { id: 636, name: "approvals request records", sqlite: migration636("INTEGER"), postgres: migration636("BIGINT") },
  { id: 637, name: "approvals chain steps and decisions", sqlite: migration637("INTEGER"), postgres: migration637("BIGINT") },
  { id: 638, name: "approvals comments and chat card bindings", sqlite: migration638("INTEGER"), postgres: migration638("BIGINT") },
  { id: 639, name: "approvals away delegates and ax1 agent delegations", sqlite: migration639("INTEGER"), postgres: migration639("BIGINT") },
];

export const approvalsTables = [
  "approvals_templates",
  "approvals_template_versions",
  "approvals_requests",
  "approvals_steps",
  "approvals_comments",
  "approvals_chat_cards",
  "approvals_away_delegates",
  "approvals_agent_delegations",
] as const;

// Row interfaces and mappers

export interface ApprovalTemplateRow {
  workspace_id: string;
  id: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  status: string;
  active_version: number;
  scope_department_id: string | null;
  department_overrides_json: string;
  submitter_audience_json: string;
  form_schema_json: string;
  chain_spec_json: string;
  special_cases_json: string;
  timeout_config_json: string;
  reporting_base_file_id: string | null;
  reporting_base_table_id: string | null;
  template_admin_ids_json: string;
  flow_id: string | null;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
  published_at: number | string | null;
}

export function approvalTemplateFromRow(row: ApprovalTemplateRow): StoredApprovalTemplate {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    category: row.category,
    status: row.status as ApprovalTemplateStatus,
    activeVersion: Number(row.active_version),
    scopeDepartmentId: row.scope_department_id ?? null,
    departmentOverrides: JSON.parse(row.department_overrides_json) as DepartmentRouteOverride[],
    submitterAudience: JSON.parse(row.submitter_audience_json) as ApprovalSubmitterAudience,
    formSchema: JSON.parse(row.form_schema_json) as ApprovalFormSchema,
    chainSpec: JSON.parse(row.chain_spec_json) as ApprovalChainSpec,
    specialCases: JSON.parse(row.special_cases_json) as ApprovalSpecialCasesConfig,
    timeoutConfig: JSON.parse(row.timeout_config_json) as ApprovalTimeoutConfig,
    reportingBaseFileId: row.reporting_base_file_id ?? null,
    reportingBaseTableId: row.reporting_base_table_id ?? null,
    templateAdminIds: JSON.parse(row.template_admin_ids_json) as string[],
    flowId: row.flow_id ?? null,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    publishedAt: row.published_at === null || row.published_at === undefined ? null : Number(row.published_at),
  };
}

export function approvalTemplateValues(t: StoredApprovalTemplate) {
  return [
    t.workspaceId, t.id, t.slug, t.name, t.description, t.category, t.status, t.activeVersion,
    t.scopeDepartmentId, JSON.stringify(t.departmentOverrides), JSON.stringify(t.submitterAudience),
    JSON.stringify(t.formSchema), JSON.stringify(t.chainSpec), JSON.stringify(t.specialCases),
    JSON.stringify(t.timeoutConfig), t.reportingBaseFileId, t.reportingBaseTableId,
    JSON.stringify(t.templateAdminIds), t.flowId, t.createdBy, t.createdAt, t.updatedAt, t.publishedAt,
  ];
}

export interface ApprovalTemplateVersionRow {
  workspace_id: string;
  id: string;
  template_id: string;
  version_number: number;
  name: string;
  description: string;
  form_schema_json: string;
  chain_spec_json: string;
  special_cases_json: string;
  timeout_config_json: string;
  department_overrides_json: string;
  submitter_audience_json: string;
  flow_id: string | null;
  created_by: string;
  created_at: number | string;
}

export function approvalTemplateVersionFromRow(row: ApprovalTemplateVersionRow): StoredApprovalTemplateVersion {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    templateId: row.template_id,
    versionNumber: Number(row.version_number),
    name: row.name,
    description: row.description,
    formSchema: JSON.parse(row.form_schema_json) as ApprovalFormSchema,
    chainSpec: JSON.parse(row.chain_spec_json) as ApprovalChainSpec,
    specialCases: JSON.parse(row.special_cases_json) as ApprovalSpecialCasesConfig,
    timeoutConfig: JSON.parse(row.timeout_config_json) as ApprovalTimeoutConfig,
    departmentOverrides: JSON.parse(row.department_overrides_json) as DepartmentRouteOverride[],
    submitterAudience: JSON.parse(row.submitter_audience_json) as ApprovalSubmitterAudience,
    flowId: row.flow_id ?? null,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
  };
}

export function approvalTemplateVersionValues(v: StoredApprovalTemplateVersion) {
  return [
    v.workspaceId, v.id, v.templateId, v.versionNumber, v.name, v.description,
    JSON.stringify(v.formSchema), JSON.stringify(v.chainSpec), JSON.stringify(v.specialCases),
    JSON.stringify(v.timeoutConfig), JSON.stringify(v.departmentOverrides), JSON.stringify(v.submitterAudience),
    v.flowId, v.createdBy, v.createdAt,
  ];
}

export interface ApprovalRequestRow {
  workspace_id: string;
  id: string;
  template_id: string | null;
  template_version: number | null;
  subject_kind: string;
  subject_ref_id: string | null;
  title: string;
  requester_id: string;
  requester_department_id: string | null;
  status: string;
  form_values_json: string;
  attachments_json: string;
  copy_to_user_ids_json: string;
  current_step_index: number;
  resolved_chain_json: string;
  resubmission_count: number;
  created_at: number | string;
  updated_at: number | string;
  completed_at: number | string | null;
}

export function approvalRequestFromRow(row: ApprovalRequestRow): StoredApprovalRequest {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    templateId: row.template_id ?? null,
    templateVersion: row.template_version === null || row.template_version === undefined ? null : Number(row.template_version),
    subjectKind: row.subject_kind as ApprovalSubjectKind,
    subjectRefId: row.subject_ref_id ?? null,
    title: row.title,
    requesterId: row.requester_id,
    requesterDepartmentId: row.requester_department_id ?? null,
    status: row.status as ApprovalRequestStatus,
    formValues: JSON.parse(row.form_values_json) as Record<string, unknown>,
    attachments: JSON.parse(row.attachments_json) as ApprovalAttachment[],
    copyToUserIds: JSON.parse(row.copy_to_user_ids_json) as string[],
    currentStepIndex: Number(row.current_step_index),
    resolvedChain: JSON.parse(row.resolved_chain_json) as Record<string, unknown>,
    resubmissionCount: Number(row.resubmission_count),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
  };
}

export function approvalRequestValues(r: StoredApprovalRequest) {
  return [
    r.workspaceId, r.id, r.templateId, r.templateVersion, r.subjectKind, r.subjectRefId,
    r.title, r.requesterId, r.requesterDepartmentId, r.status,
    JSON.stringify(r.formValues), JSON.stringify(r.attachments), JSON.stringify(r.copyToUserIds),
    r.currentStepIndex, JSON.stringify(r.resolvedChain), r.resubmissionCount,
    r.createdAt, r.updatedAt, r.completedAt,
  ];
}

export interface ApprovalStepRow {
  workspace_id: string;
  id: string;
  request_id: string;
  step_order: number;
  label: string;
  mode: string;
  status: string;
  target_spec_json: string;
  assigned_user_ids_json: string;
  assigned_meta_json: string;
  active_at: number | string | null;
  due_at: number | string | null;
  reminded_at: number | string | null;
  escalated_at: number | string | null;
  decisions_json: string;
  ap3_request_id: string | null;
  notes_json: string;
}

export function approvalStepFromRow(row: ApprovalStepRow): StoredApprovalStep {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    requestId: row.request_id,
    stepOrder: Number(row.step_order),
    label: row.label,
    mode: row.mode as ApprovalStepMode,
    status: row.status as ApprovalStepStatus,
    targetSpec: JSON.parse(row.target_spec_json) as ApprovalTargetSpec,
    assignedUserIds: JSON.parse(row.assigned_user_ids_json) as string[],
    assignedMeta: JSON.parse(row.assigned_meta_json) as StoredStepAssigneeMeta[],
    activeAt: row.active_at === null || row.active_at === undefined ? null : Number(row.active_at),
    dueAt: row.due_at === null || row.due_at === undefined ? null : Number(row.due_at),
    remindedAt: row.reminded_at === null || row.reminded_at === undefined ? null : Number(row.reminded_at),
    escalatedAt: row.escalated_at === null || row.escalated_at === undefined ? null : Number(row.escalated_at),
    decisions: JSON.parse(row.decisions_json) as ApprovalStepDecision[],
    ap3RequestId: row.ap3_request_id ?? null,
    notes: JSON.parse(row.notes_json) as string[],
  };
}

export function approvalStepValues(s: StoredApprovalStep) {
  return [
    s.workspaceId, s.id, s.requestId, s.stepOrder, s.label, s.mode, s.status,
    JSON.stringify(s.targetSpec), JSON.stringify(s.assignedUserIds), JSON.stringify(s.assignedMeta),
    s.activeAt, s.dueAt, s.remindedAt, s.escalatedAt,
    JSON.stringify(s.decisions), s.ap3RequestId, JSON.stringify(s.notes),
  ];
}

export interface ApprovalCommentRow {
  workspace_id: string;
  id: string;
  request_id: string;
  author_id: string;
  body: string;
  kind: string;
  created_at: number | string;
}

export function approvalCommentFromRow(row: ApprovalCommentRow): StoredApprovalComment {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    requestId: row.request_id,
    authorId: row.author_id,
    body: row.body,
    kind: row.kind as ApprovalCommentView["kind"],
    createdAt: Number(row.created_at),
  };
}

export function approvalCommentValues(c: StoredApprovalComment) {
  return [c.workspaceId, c.id, c.requestId, c.authorId, c.body, c.kind, c.createdAt];
}

export interface ApprovalChatCardRow {
  workspace_id: string;
  message_id: string;
  conversation_id: string;
  request_id: string;
  step_id: string;
  recipient_user_id: string;
  created_at: number | string;
}

export function approvalChatCardFromRow(row: ApprovalChatCardRow): StoredApprovalChatCard {
  return {
    workspaceId: row.workspace_id,
    messageId: row.message_id,
    conversationId: row.conversation_id,
    requestId: row.request_id,
    stepId: row.step_id,
    recipientUserId: row.recipient_user_id,
    createdAt: Number(row.created_at),
  };
}

export function approvalChatCardValues(c: StoredApprovalChatCard) {
  return [c.workspaceId, c.messageId, c.conversationId, c.requestId, c.stepId, c.recipientUserId, c.createdAt];
}

export interface ApprovalAwayDelegateRow {
  workspace_id: string;
  user_id: string;
  delegate_user_id: string;
  starts_at: number | string;
  ends_at: number | string;
  reason: string | null;
  active: number;
  updated_at: number | string;
}

export function approvalAwayDelegateFromRow(row: ApprovalAwayDelegateRow): StoredApprovalAwayDelegate {
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    delegateUserId: row.delegate_user_id,
    startsAt: Number(row.starts_at),
    endsAt: Number(row.ends_at),
    ...(row.reason ? { reason: row.reason } : {}),
    active: Number(row.active) !== 0,
    updatedAt: Number(row.updated_at),
  };
}

export function approvalAwayDelegateValues(d: StoredApprovalAwayDelegate) {
  return [d.workspaceId, d.userId, d.delegateUserId, d.startsAt, d.endsAt, d.reason ?? null, d.active ? 1 : 0, d.updatedAt];
}

export interface ApprovalAgentDelegationRow {
  workspace_id: string;
  id: string;
  user_id: string;
  template_id: string;
  agent_id: string | null;
  allow_approve: number;
  allow_decline: number;
  max_amount: number | string | null;
  currency: string | null;
  expires_at: number | string | null;
  active: number;
  created_at: number | string;
  updated_at: number | string;
}

export function approvalAgentDelegationFromRow(row: ApprovalAgentDelegationRow): StoredApprovalAgentDelegation {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    templateId: row.template_id,
    agentId: row.agent_id ?? null,
    allowApprove: Number(row.allow_approve) !== 0,
    allowDecline: Number(row.allow_decline) !== 0,
    maxAmount: row.max_amount === null || row.max_amount === undefined ? null : Number(row.max_amount),
    currency: row.currency ?? null,
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    active: Number(row.active) !== 0,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function approvalAgentDelegationValues(d: StoredApprovalAgentDelegation) {
  return [
    d.workspaceId, d.id, d.userId, d.templateId, d.agentId,
    d.allowApprove ? 1 : 0, d.allowDecline ? 1 : 0, d.maxAmount, d.currency,
    d.expiresAt, d.active ? 1 : 0, d.createdAt, d.updatedAt,
  ];
}
