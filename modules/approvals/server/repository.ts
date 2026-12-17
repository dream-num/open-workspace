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
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for `modules/approvals` (BP55 Step 2; migrations 635-639).
 * Implemented in SQLite and PostgreSQL by `platform/database` and in-memory for unit tests.
 */

export interface StoredApprovalTemplate {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  status: ApprovalTemplateStatus;
  activeVersion: number;
  scopeDepartmentId: string | null;
  departmentOverrides: DepartmentRouteOverride[];
  submitterAudience: ApprovalSubmitterAudience;
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases: ApprovalSpecialCasesConfig;
  timeoutConfig: ApprovalTimeoutConfig;
  reportingBaseFileId: string | null;
  reportingBaseTableId: string | null;
  templateAdminIds: string[];
  flowId: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  publishedAt: number | null;
}

export interface StoredApprovalTemplateVersion {
  id: string;
  workspaceId: string;
  templateId: string;
  versionNumber: number;
  name: string;
  description: string;
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases: ApprovalSpecialCasesConfig;
  timeoutConfig: ApprovalTimeoutConfig;
  departmentOverrides: DepartmentRouteOverride[];
  submitterAudience: ApprovalSubmitterAudience;
  flowId: string | null;
  createdBy: string;
  createdAt: number;
}

export interface StoredApprovalRequest {
  id: string;
  workspaceId: string;
  templateId: string | null;
  templateVersion: number | null;
  subjectKind: ApprovalSubjectKind;
  subjectRefId: string | null;
  title: string;
  requesterId: string;
  requesterDepartmentId: string | null;
  status: ApprovalRequestStatus;
  formValues: Record<string, unknown>;
  attachments: ApprovalAttachment[];
  copyToUserIds: string[];
  currentStepIndex: number;
  resolvedChain: Record<string, unknown>;
  resubmissionCount: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface StoredStepAssigneeMeta {
  userId: string;
  roleId?: string;
  roleName?: string;
  onBehalfOfUserId?: string;
  onBehalfOfName?: string;
  /** Per-approver AP3 phone/link decision request id (supports `"all"`-mode multi-approver steps & dynamic additions). */
  ap3RequestId?: string;
}

export interface StoredApprovalStep {
  id: string;
  workspaceId: string;
  requestId: string;
  stepOrder: number;
  label: string;
  mode: ApprovalStepMode;
  status: ApprovalStepStatus;
  targetSpec: ApprovalTargetSpec;
  assignedUserIds: string[];
  assignedMeta: StoredStepAssigneeMeta[];
  activeAt: number | null;
  dueAt: number | null;
  remindedAt: number | null;
  escalatedAt: number | null;
  decisions: ApprovalStepDecision[];
  ap3RequestId: string | null;
  notes: string[];
}

export interface StoredApprovalComment {
  id: string;
  workspaceId: string;
  requestId: string;
  authorId: string;
  body: string;
  kind: ApprovalCommentView["kind"];
  createdAt: number;
}

export interface StoredApprovalChatCard {
  workspaceId: string;
  messageId: string;
  conversationId: string;
  requestId: string;
  stepId: string;
  recipientUserId: string;
  createdAt: number;
}

export interface StoredApprovalAwayDelegate {
  workspaceId: string;
  userId: string;
  delegateUserId: string;
  startsAt: number;
  endsAt: number;
  reason?: string;
  active: boolean;
  updatedAt: number;
}

export interface StoredApprovalAgentDelegation {
  id: string;
  workspaceId: string;
  userId: string;
  templateId: string;
  agentId: string | null;
  allowApprove: boolean;
  allowDecline: boolean;
  maxAmount: number | null;
  currency: string | null;
  expiresAt: number | null;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalTemplateFilter {
  status?: ApprovalTemplateStatus;
  category?: string;
  scopeDepartmentId?: string | null;
}

export interface ApprovalRequestFilter {
  status?: ApprovalRequestStatus;
  templateId?: string;
  requesterId?: string;
  dateFrom?: number;
  dateTo?: number;
  completedFrom?: number;
  completedBefore?: number;
  limit?: number;
}

export interface ApprovalsRepository {
  atomically<T>(work: (store: ApprovalsRepository) => Promise<T>): Promise<T>;

  // Templates & immutable versions
  listTemplates(workspaceId: string, filter?: ApprovalTemplateFilter): Promise<StoredApprovalTemplate[]>;
  getTemplate(workspaceId: string, id: string): Promise<StoredApprovalTemplate | undefined>;
  getTemplateBySlug(workspaceId: string, slug: string): Promise<StoredApprovalTemplate | undefined>;
  putTemplate(template: StoredApprovalTemplate): Promise<void>;
  deleteTemplate(workspaceId: string, id: string): Promise<boolean>;

  listTemplateVersions(workspaceId: string, templateId: string): Promise<StoredApprovalTemplateVersion[]>;
  getTemplateVersion(workspaceId: string, templateId: string, versionNumber: number): Promise<StoredApprovalTemplateVersion | undefined>;
  putTemplateVersion(version: StoredApprovalTemplateVersion): Promise<void>;

  // Requests & steps
  listRequests(workspaceId: string, filter?: ApprovalRequestFilter): Promise<StoredApprovalRequest[]>;
  listRequestsSyncedToBase(workspaceId: string, baseFileId: string): Promise<StoredApprovalRequest[]>;
  getRequest(workspaceId: string, id: string): Promise<StoredApprovalRequest | undefined>;
  putRequest(request: StoredApprovalRequest): Promise<void>;
  deleteRequest(workspaceId: string, id: string): Promise<boolean>;

  listSteps(workspaceId: string, requestId: string): Promise<StoredApprovalStep[]>;
  listStepsByRequests(workspaceId: string, requestIds: string[]): Promise<StoredApprovalStep[]>;
  getStep(workspaceId: string, id: string): Promise<StoredApprovalStep | undefined>;
  getStepByAp3Request(workspaceId: string, ap3RequestId: string): Promise<StoredApprovalStep | undefined>;
  listActiveStepsDue(workspaceId: string, beforeMs: number, limit?: number): Promise<StoredApprovalStep[]>;
  listWorkspacesWithActiveSteps(): Promise<string[]>;
  putStep(step: StoredApprovalStep): Promise<void>;
  deleteStepsForRequest(workspaceId: string, requestId: string): Promise<void>;

  // Comments & Chat cards
  listComments(workspaceId: string, requestId: string): Promise<StoredApprovalComment[]>;
  addComment(comment: StoredApprovalComment): Promise<void>;

  putChatCard(card: StoredApprovalChatCard): Promise<void>;
  getChatCard(workspaceId: string, messageId: string): Promise<StoredApprovalChatCard | undefined>;
  listChatCardsByMessages(workspaceId: string, messageIds: string[]): Promise<StoredApprovalChatCard[]>;
  listChatCardsForRequest(workspaceId: string, requestId: string): Promise<StoredApprovalChatCard[]>;

  // Away delegates
  getAwayDelegate(workspaceId: string, userId: string): Promise<StoredApprovalAwayDelegate | undefined>;
  listAwayDelegates(workspaceId: string): Promise<StoredApprovalAwayDelegate[]>;
  putAwayDelegate(delegate: StoredApprovalAwayDelegate): Promise<void>;
  deleteAwayDelegate(workspaceId: string, userId: string): Promise<boolean>;

  // AX1 template-scoped agent approval delegations
  getAgentDelegation(workspaceId: string, userId: string, templateId: string): Promise<StoredApprovalAgentDelegation | undefined>;
  listAgentDelegations(workspaceId: string, userId?: string): Promise<StoredApprovalAgentDelegation[]>;
  putAgentDelegation(delegation: StoredApprovalAgentDelegation): Promise<void>;
  deleteAgentDelegation(workspaceId: string, userId: string, templateId: string): Promise<boolean>;
}

export const APPROVALS_REPOSITORY = token<ApprovalsRepository>(
  "approvals.repository",
  "persistent store for approval templates, requests, steps, comments, chat cards, and delegations",
);
