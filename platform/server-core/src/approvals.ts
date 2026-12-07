import type {
  ApprovalChainSpec,
  ApprovalFormSchema,
  ApprovalStepMode,
  ApprovalStepStatus,
  ApprovalTimeoutConfig,
} from "@open-workspace/core/approvals";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Cross-module ports for BP55 Step 2 (`modules/approvals`):
 * - APPROVAL_CHAT_CARDS / APPROVAL_CARD_ACTIONS: interactive Chat approval cards (Approve/Decline right in Chat).
 * - APPROVAL_FLOW_PORT: unified access to Flow approval decisions (`automation.decision.*`) & backing template flows.
 * - BASE_REPORTING_PORT: optional read-only reporting sync into an admin-owned Univer Bases smart table.
 * - CALENDAR_OOO_PORT: live out-of-office checks from Calendar for away-delegate routing.
 * - APPROVAL_TODOS_PORT: creates/completes To-dos reminders for assigned approvers.
 */

export interface ApprovalChatCardPayload {
  workspace: string;
  recipients: string[];
  requestId: string;
  stepId: string;
  title: string;
  requesterId: string;
  requesterName: string;
  summary: string;
  link: string;
  dueAt?: number;
  ap3RequestId?: string;
}

export interface ApprovalChatCardDelivery {
  userId: string;
  conversationId: string;
  messageId: string;
}

export interface ApprovalChatCardView {
  requestId: string;
  stepId: string;
  title: string;
  requesterName: string;
  summary: string;
  status: "pending" | "approved" | "declined" | "returned" | "withdrawn" | "expired";
  canDecide: boolean;
  link: string;
  dueAt?: number;
  decidedByName?: string;
}

/** Provided by `modules/chat/server` so `modules/approvals` can deliver interactive approval cards into Chat. */
export interface ApprovalChatCardsPort {
  available(workspace: string): Promise<boolean>;
  postApprovalCard(input: ApprovalChatCardPayload): Promise<{ deliveries: ApprovalChatCardDelivery[] }>;
}

export const APPROVAL_CHAT_CARDS = token<ApprovalChatCardsPort>(
  "chat.approval-cards",
  "delivers interactive approval cards into Chat conversations",
  "on-use",
);

/** Provided by `modules/approvals/server` so `modules/chat` can hydrate live card state and dispatch verified card actions. */
export interface ApprovalCardActionsPort {
  cardState(
    context: ExecutionContext,
    input: { requestId: string; messageId: string; conversationId?: string },
  ): Promise<ApprovalChatCardView | undefined>;
  decideFromCard(
    context: ExecutionContext,
    input: { requestId: string; messageId: string; conversationId: string; decision: "approved" | "declined"; comment?: string },
  ): Promise<ApprovalChatCardView>;
}

export const APPROVAL_CARD_ACTIONS = token<ApprovalCardActionsPort>(
  "approvals.card-actions",
  "hydrates approval Chat cards and validates/executes Approve/Decline clicks from Chat",
  "on-use",
);

export interface FlowDecisionSummary {
  id: string;
  run: string;
  flow: string;
  name?: string;
  step: string;
  message: string;
  approvers: { id: string; name?: string }[];
  asker: { id: string; name: string };
  state: "pending" | "approved" | "declined" | "expired" | "cancelled";
  askedAt: number;
  until: number;
  answeredBy?: { id: string; name: string };
  answeredAt?: number;
  note?: string;
}

export interface ApprovalFlowStepSummary {
  stepId: string;
  stepSpecId: string;
  /** Original unsuffixed template chain step spec ID (matches compiled Flows loop key). */
  baseStepSpecId?: string;
  stepOrder: number;
  label: string;
  mode: ApprovalStepMode;
  status: ApprovalStepStatus;
  assignedUserIds: string[];
  dueAt?: number | null;
}

export interface SyncTemplateFlowInput {
  templateId: string;
  slug: string;
  name: string;
  version: number;
  existingFlowId?: string | null;
  stepLabels: string[];
  /** Full approval chain spec compiled into executable Open Workflow DSL 1.0 steps and condition branches. */
  chainSpec?: ApprovalChainSpec;
  /** Form schema metadata describing the form.submitted starter payload. */
  formSchema?: ApprovalFormSchema;
  /** SLA timeout settings applied to compiled approval wait steps. */
  timeoutConfig?: ApprovalTimeoutConfig;
}

export interface StartApprovalRunInput {
  flowId?: string | null;
  templateId: string;
  templateSlug: string;
  templateName: string;
  templateVersion: number;
  requestId: string;
  requesterId: string;
  requesterName: string;
  title: string;
  formValues: Record<string, unknown>;
  contextData: Record<string, unknown>;
  steps: ApprovalFlowStepSummary[];
  chainSpec?: ApprovalChainSpec;
  formSchema?: ApprovalFormSchema;
  timeoutConfig?: ApprovalTimeoutConfig;
}

export interface AdvanceApprovalRunInput {
  flowRunId: string;
  requestId: string;
  stepId: string;
  outcome: "approved" | "declined" | "returned" | "withdrawn" | "expired" | "auto_passed" | "skipped";
  decidedBy?: { id: string; name: string };
  comment?: string;
}

export interface InsertApprovalStepInput {
  flowRunId: string;
  afterStepId?: string | null;
  step: {
    stepId: string;
    baseStepSpecId?: string;
    label: string;
    assignedUserIds: string[];
    dueAt?: number | null;
  };
}

export interface ApprovalFlowRunSnapshot {
  id: string;
  flow: string;
  revision: number;
  state: string;
  steps: { name: string; pointer: string; state: string; path?: string; output?: unknown }[];
}

/** Provided by `modules/automation/server` so `modules/approvals` runs chains on the real Flows engine (Part B.3). */
export interface ApprovalFlowPort {
  listDecisions(
    context: ExecutionContext,
    filter?: { state?: "pending" | "approved" | "declined" | "expired" | "cancelled"; limit?: number },
  ): Promise<FlowDecisionSummary[]>;
  answerDecision(
    context: ExecutionContext,
    input: { id: string; approved: boolean; note?: string },
  ): Promise<FlowDecisionSummary>;
  syncTemplateFlow(
    context: ExecutionContext,
    input: SyncTemplateFlowInput,
  ): Promise<{ flowId: string; revision?: number }>;
  startApprovalRun?(
    context: ExecutionContext,
    input: StartApprovalRunInput,
  ): Promise<{ flowId: string; flowRunId: string; revision: number }>;
  advanceApprovalRun?(
    context: ExecutionContext,
    input: AdvanceApprovalRunInput,
  ): Promise<{ advanced: boolean; state?: string }>;
  insertApprovalStep?(
    context: ExecutionContext,
    input: InsertApprovalStepInput,
  ): Promise<{ inserted: boolean }>;
  getApprovalRun?(
    context: ExecutionContext,
    flowRunId: string,
  ): Promise<ApprovalFlowRunSnapshot | undefined>;
}

export const APPROVAL_FLOW_PORT = token<ApprovalFlowPort>(
  "automation.approval-flows",
  "unified flow approval queries, decisions, and backing template flow bindings",
  "on-use",
);

export interface BaseReportingSyncInput {
  fileId: string;
  tableId?: string;
  tableName?: string;
  fields: { name: string; type: "text" | "number" | "currency" | "date" | "singleSelect" }[];
  records: { externalKey: string; values: Record<string, unknown> }[];
  lockReadOnly: boolean;
}

export interface BaseReportingSyncResult {
  fileId: string;
  tableId: string;
  tableName: string;
  syncedCount: number;
  readOnlyLocked: boolean;
  lockedRecordIds: string[];
  /** Map from synced approval request externalKey (requestId) to Base record ID for durable collab lock tracking. */
  recordIdByExternalKey?: Record<string, string>;
}

/** Provided by `modules/office/server` so `modules/approvals` can sync submissions to a read-only smart table (B.4). */
export interface BaseReportingPort {
  syncApprovalRecords(context: ExecutionContext, input: BaseReportingSyncInput): Promise<BaseReportingSyncResult>;
}

export const BASE_REPORTING_PORT = token<BaseReportingPort>(
  "office.base-reporting",
  "syncs read-only approval reporting rows into a smart table with Univer Bases record permissions",
  "on-use",
);

/** Live availability snapshot from Calendar for Part K attention pacing (meetings, focus time, working hours, OOO). */
export interface CalendarAvailabilitySnapshot {
  free: boolean;
  busyReason?: "meeting" | "focus_time" | "quiet_hours" | "out_of_office";
  inMeeting: boolean;
  inFocusTime: boolean;
  outOfOffice: boolean;
  oooUntil?: number;
  oooSummary?: string;
  withinWorkingHours: boolean;
  timeZone: string;
}

/** Provided by `modules/calendar/server` so `modules/approvals` and `modules/notifications` can detect OOO and free/busy status. */
export interface CalendarOooPort {
  isOutOfOffice(workspace: string, userId: string, at: number): Promise<{ outOfOffice: boolean; until?: number; summary?: string }>;
  availability?(workspace: string, userId: string, at: number): Promise<CalendarAvailabilitySnapshot>;
}

export const CALENDAR_OOO_PORT = token<CalendarOooPort>(
  "calendar.ooo",
  "checks whether a member currently has an active out-of-office event, meeting, focus time, or working hours in Calendar",
  "on-use",
);

/** Provided by `modules/approvals/server` so `modules/notifications` can resolve a person's active away delegate (K.6). */
export interface AwayDelegatePort {
  getActiveDelegate(workspace: string, userId: string, at: number): Promise<{ delegateUserId: string; reason?: string } | undefined>;
}

export const AWAY_DELEGATE_PORT = token<AwayDelegatePort>(
  "approvals.away-delegate",
  "resolves a member's configured active away delegate for escalation and out-of-office routing",
  "on-use",
);

/** Provided by `modules/todos/server` so `modules/approvals` can push and close To-do reminders for active approvers. */
export interface ApprovalTodosPort {
  upsertApprovalTodo(
    context: ExecutionContext,
    input: { assigneeId: string; approvalId: string; title: string; notes?: string; dueAt?: number },
  ): Promise<{ todoId: string } | undefined>;
  completeApprovalTodo(workspace: string, assigneeId: string, approvalId: string): Promise<void>;
}

export const APPROVAL_TODOS_PORT = token<ApprovalTodosPort>(
  "todos.approvals",
  "creates and completes To-do reminders for pending approval assignments",
  "on-use",
);
