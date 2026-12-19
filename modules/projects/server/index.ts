import { pinnedAnchorSchema, type PinnedAnchor } from "@open-workspace/core/anchors";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { translateSettings, type ConfigScope } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { PROJECT_EVENTS, PROJECT_RESOURCE_TYPE } from "@open-workspace/core/projects";
import {
  DECISION_ACTION_KINDS,
  DECISION_CAPABILITIES,
  DECISION_EVENTS,
  DECISION_MATERIAL_KINDS,
  DECISION_REVERSIBILITIES,
  DECISION_SCOPES,
  DECISION_SOURCE_PATHS,
  DECISION_STATES,
  decisionActionSchema,
  decisionMaterialSchema,
  decisionOptionSchema,
  decisionRecommendationSchema,
  decisionRecordSchema,
  decisionSourceSchema,
  decisionTimeFieldsSchema,
  GRADED_OUTCOME_STATES,
  WORK_DRIVERS,
  WORK_FAILURE_CLASSES,
  type DecisionActionKind,
  type DecisionMaterialKind,
  type DecisionReversibility,
  type DecisionScope,
  type DecisionSource,
  type DecisionSourcePath,
  type DecisionState,
  type DecisionTimeFields,
  type GradedOutcomeState,
  type WorkDriver,
  type WorkFailureClass,
} from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { externalRecordSchema, resourceRefSchema, type ExternalRecordReference, type ResourceRef } from "@open-workspace/core/resource";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { AGENT_DELEGATIONS, appointmentPlace, HOST_ACTS } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import {
  PROJECT_RECORDS_PORT,
  DECISION_AGENT_REVIEW_PORT,
  DECISION_EVIDENCE_PORT,
  PROJECT_IDENTITY_PORT,
  DECISION_RIGHTS_PORT,
  DECISION_SOURCE_PORT,
  DECISION_TRACE_EXPORT_PORT,
  PROJECT_INITIATION_POLICY_PORT,
  type DecisionProposalOptionInput,
  type DecisionSourceKind,
} from "@open-workspace/server-core/projects";
import { CROSS_SYSTEM_OUTCOMES_REPOSITORY } from "@open-workspace/server-core/outcomes-stages";
import {
  DECISION_EXTRACTION_INTAKE_PORT,
  EVIDENCE_EXTRACTION_REPOSITORY,
} from "@open-workspace/server-core/evidence-extraction";
import { FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { DOCUMENTS, EDITOR_SNAPSHOTS } from "@open-workspace/server-core/documents";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { PROJECT_MATERIALS } from "./material-repository.ts";
import { projectCommunication } from "./communication.ts";
import { projectMaterials } from "./materials.ts";
import { EVENTS } from "@open-workspace/server-core/events";
import { FEATURE_SUITES } from "@open-workspace/server-core/feature-suites";
import { BITEMPORAL_KNOWLEDGE_PORT, PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { LEARNING_GOVERNANCE } from "@open-workspace/server-core/learning";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { PENDING_CHANGES_PORT } from "@open-workspace/server-core/pending-changes";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { agentDecisionCapabilities, agentDecisionEvents } from "./agent-decision-capabilities.ts";
import { registerAgentDecisionRoutes } from "./agent-decision-routes.ts";
import { createAgentDecisionService } from "./agent-decision-service.ts";
import { createDecisionBriefCapabilities, decisionBriefEvents } from "./brief-capabilities.ts";
import { DECISION_BRIEFS_REPOSITORY, memoryDecisionBriefsRepository } from "./brief-repository.ts";
import { registerBriefRoutes } from "./brief-routes.ts";
import {
  createDecisionBriefService,
  PROJECT_RECORDS_AI_FEATURE,
  PROJECT_BRIEF_USE,
  PROJECT_RATIONALE_USE,
  type DecisionBriefService,
} from "./brief-service.ts";
import { createPrecedentService, type PrecedentService } from "./precedent-service.ts";
import { PROJECT_RECORDS_REPOSITORY, type DecisionProposalStatus, type StoredDecision } from "./repository.ts";
import { DECISION_EVIDENCE_REPOSITORY, memoryDecisionEvidenceRepository } from "./evidence-repository.ts";
import { createDecisionEvidenceService } from "./evidence-service.ts";
import { buildEvidenceCapabilities, decisionEvidenceEvents } from "./evidence-capabilities.ts";
import { registerEvidenceRoutes } from "./evidence-routes.ts";
import { createDecisionAnchorResolver, createDecisionPassageSource } from "./knowledge-decision-anchor.ts";
import { createProjectRecordsService, DECISION_RESOURCE, isRationaleRequiredOnDecision, PROPOSAL_RESOURCE } from "./service.ts";
import { outcomeLadderFromCrossSystem } from "./outcome-ladder-repository.ts";
import { createOutcomeLadderService } from "./outcome-ladder-service.ts";
import { createOutcomeLadderCapabilities, outcomeLadderEvents } from "./outcome-ladder-capabilities.ts";
import { registerOutcomeLadderRoutes } from "./outcome-ladder-routes.ts";
import { createDecisionStanceCapabilities, decisionStanceEvents } from "./stance-capabilities.ts";
import { DECISION_STANCES_REPOSITORY, memoryDecisionStancesRepository } from "./stance-repository.ts";
import { registerDecisionStanceRoutes } from "./stance-routes.ts";
import { createDecisionStanceService } from "./stance-service.ts";
import { PROJECT_GOVERNANCE_REPOSITORY, memoryProjectGovernanceRepository } from "./governance-repository.ts";
import { ADMIN_PROJECT_GOVERNANCE_PRIVILEGE, createDecisionTypesService, DECISION_TYPE_RESOURCE } from "./types-service.ts";
import { createDecisionReviewGovernanceService, DECISION_HOLD_RESOURCE, DECISION_REVIEW_RESOURCE, REVIEW_ATTENTION_KIND } from "./review-service.ts";
import { createDecisionMeasuresService, DECISION_MEASURES_RESOURCE } from "./measures-service.ts";
import { createDecisionGovernanceCapabilities, decisionGovernanceEvents } from "./governance-capabilities.ts";
import { registerDecisionGovernanceRoutes } from "./governance-routes.ts";
import { createDecisionExtractionIntakeService } from "./extraction-intake.ts";
import { buildExtractionCapabilities, decisionExtractionEvents } from "./extraction-capabilities.ts";
import { registerExtractionRoutes } from "./extraction-routes.ts";
import {
  createDecisionTimeService,
  DEADLINE_IMMINENT_ATTENTION_KIND,
  DECISION_TIME_REPOSITORY,
  memoryDecisionTimeRepository,
  VALIDITY_LAPSING_ATTENTION_KIND,
  type DecisionTimeService,
} from "./time-service.ts";
import { createDecisionTimeCapabilities, decisionTimeEvents } from "./time-capabilities.ts";
import { registerDecisionTimeRoutes } from "./time-routes.ts";
import {
  PROJECT_POLICIES_REPOSITORY,
  memoryProjectPoliciesRepository,
  POLICY_RESOURCE,
  POLICY_UPDATED_ATTENTION_KIND,
} from "./policy-repository.ts";
import { createPoliciesService, POLICY_DRAFT_PRIVILEGE, POLICY_EVENTS, type PoliciesService } from "./policy-service.ts";
import { createDecisionPolicyCapabilities, decisionPolicyEvents } from "./policy-capabilities.ts";
import { registerPolicyRoutes } from "./policy-routes.ts";
import { PROJECTS_REPOSITORY, memoryProjectsRepository } from "./project-repository.ts";
import { createProjectsService } from "./project-service.ts";
import { createGoalAdvisorService } from "./project-advisor-service.ts";
import { createGoalWatchService } from "./project-watch-service.ts";
import { createGoalReportService } from "./report-service.ts";
import { createGoalPassageSource } from "./project-knowledge.ts";
import { createProjectCapabilities, projectEvents } from "./project-capabilities.ts";
import { registerGoalRoutes } from "./project-routes.ts";

/*
 * Decisions server module (BP73; Part Z.1, Z.2, Z.12–Z.14, Z.17 E.2):
 * System of record for working decisions, versioned options, pinned materials,
 * recommendations, linked actions, unified source links, and human-confirmed proposals.
 */

const notificationTexts = {
  "en-US": {
    "projects.notify.waiting": "Decision waiting for you: {question}",
    "projects.notify.waitingBody": "Current state: {state}. Review options, materials, and record your decision.",
    "projects.notify.agentPending": "Agent proposed a decision for your review: {question}",
    "projects.notify.agentPendingBody": "Proposed choice: {option}. Confirm or decline in one click.",
    "projects.notify.agentDecided": "Decided by an agent without review: {question}",
    "projects.notify.agentDecidedBody": "Chosen option: {option}. Review or reopen during the review window.",
    "projects.notify.stanceRequested": "Stance requested as consulted: {question}",
    "projects.notify.stanceRequestedBody": "Share your stated stance on {option} (v{version}). Stances inform the decision and are not a vote.",
    "projects.notify.briefShared": "Decision brief shared with you: {question}",
    "projects.notify.briefSharedBody": "Compiled under your current access permissions ({count, plural, =0 {all sources readable} one {# restricted source omitted} other {# restricted sources omitted}}).",
    "projects.notify.reminder": "Project reminder · {title}",
    "projects.notify.reviewDue": "Post-decision review due: {question}",
    "projects.notify.reviewDueBody": "Expected: {expected}. Actual: {actual}. Record whether the decision was kept, adjusted, or reversed.",
    "projects.notify.extractionBatched": "{count, plural, one {# inferred evidence proposal} other {# inferred evidence proposals}} extracted for {question}",
    "projects.notify.extractionBatchedBody": "Review inferred proposals with basis and confidence on the decision. Inferred items never count as anyone's position until confirmed.",
    "projects.notify.deadlineImminent": "Decision deadline imminent: {question}",
    "projects.notify.deadlineImminentBody": "Effective closing time ({source}): {when}. Record your decision before it closes.",
    "projects.notify.validityLapsing": "Decision validity expiring soon: {question}",
    "projects.notify.validityLapsingBody": "In force until {until}. Open a renewal or superseding decision before it lapses.",
    "projects.notify.policyUpdated": "Policy updated: {title} (v{version})",
    "projects.notify.policyUpdatedBody": "Effective {effectiveFrom}: {summary}",
  },
  "zh-CN": {
    "projects.notify.waiting": "待您决策：{question}",
    "projects.notify.waitingBody": "当前状态：{state}。请查看选项与依据材料并记录您的决定。",
    "projects.notify.agentPending": "智能体提交了待您确认的决策：{question}",
    "projects.notify.agentPendingBody": "建议方案：{option}。您可一键确认或退回。",
    "projects.notify.agentDecided": "智能体已在授权范围内自动决策：{question}",
    "projects.notify.agentDecidedBody": "所选方案：{option}。可在复核期内随时查看或重开。",
    "projects.notify.stanceRequested": "请作为咨询对象表态：{question}",
    "projects.notify.stanceRequestedBody": "请就“{option}”（v{version}）表明您的立场。表态仅供决策参考，不构成投票。",
    "projects.notify.briefShared": "向您共享了决策简报：{question}",
    "projects.notify.briefSharedBody": "已按您的实时权限重新生成（{count, plural, =0 {所有来源均可见} other {已省略 # 项受限来源}}）。",
    "projects.notify.reminder": "项目提醒 · {title}",
    "projects.notify.reviewDue": "决策复盘已到期：{question}",
    "projects.notify.reviewDueBody": "预期：{expected}。实际：{actual}。请记录本次决策是维持、调整还是撤销及经验总结。",
    "projects.notify.extractionBatched": "已为“{question}”提取 {count} 条推断依据建议",
    "projects.notify.extractionBatchedBody": "请在决策详情中查看依据来源与置信度。未经当事人确认，推断项不计为任何人的立场。",
    "projects.notify.deadlineImminent": "决策截止临近：{question}",
    "projects.notify.deadlineImminentBody": "生效截止时间（{source}）：{when}。请在关闭前尽快做出决定。",
    "projects.notify.validityLapsing": "决策有效期即将届满：{question}",
    "projects.notify.validityLapsingBody": "有效期至 {until}。请在失效前发起续期或替代决策。",
    "projects.notify.policyUpdated": "制度已更新：{title}（v{version}）",
    "projects.notify.policyUpdatedBody": "自 {effectiveFrom} 起生效：{summary}",
  },
};

const base = { version: 1, module: "projects", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const anyObject: JsonSchema = { type: "object", additionalProperties: true };

const proposalOptionInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "summary"],
  properties: {
    title: { type: "string", minLength: 1, maxLength: 200 },
    summary: { type: "string", minLength: 1, maxLength: 4000 },
    risks: stringList,
    cost: { type: "string", maxLength: 500 },
    needs: stringList,
    closesAt: isoProp,
  },
};

const materialInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "title"],
  properties: {
    kind: { type: "string", enum: [...DECISION_MATERIAL_KINDS] },
    title: { type: "string", minLength: 1, maxLength: 300 },
    pinned: pinnedAnchorSchema,
    knownAt: isoProp,
    sourceResourceType: { type: "string", minLength: 1, maxLength: 120 },
    sourceResourceId: { type: "string", minLength: 1, maxLength: 200 },
    externalRecord: externalRecordSchema,
    sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
    stale: { type: "boolean" },
    driftSummary: { type: "string", maxLength: 1000 },
  },
};

const sourceKinds = [
  "approval",
  "pending_change",
  "minutes",
  "chat_thread",
  "office_comment",
  "flow_step",
  "aiops_plan",
  "ai_release",
  "form_submission",
] as const;

const proposalViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "status",
    "sourceKind",
    "sourceModule",
    "sourcePath",
    "sourceRef",
    "question",
    "ownerId",
    "deciderIds",
    "consultedIds",
    "informedIds",
    "participantIds",
    "options",
    "materials",
    "confirmAsDecided",
    "createdBy",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    status: { type: "string", enum: ["pending", "confirmed", "declined"] },
    sourceKind: { type: "string", enum: [...sourceKinds] },
    sourceModule: { type: "string" },
    sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
    sourceRef: resourceRefSchema,
    question: { type: "string" },
    typeId: { type: "string" },
    ownerId: { type: "string" },
    deciderIds: stringList,
    consultedIds: stringList,
    informedIds: stringList,
    participantIds: stringList,
    options: { type: "array", items: proposalOptionInputSchema },
    materials: { type: "array", items: anyObject },
    anchor: pinnedAnchorSchema,
    rationale: { type: "string" },
    agentId: { type: "string" },
    onBehalfOf: { type: "string" },
    confirmAsDecided: { type: "boolean" },
    decisionId: idProp,
    decidedBy: { type: "string" },
    decidedAt: isoProp,
    createdBy: { type: "string" },
    createdAt: isoProp,
    updatedAt: isoProp,
  },
};

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

const decisionEvents: EventDefinition[] = [
  {
    type: DECISION_EVENTS.decisionOpened,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A working decision was opened manually, from a structured source, by an outside agent, or after confirming a proposal.",
    data: eventObj({
      id: { type: "string", description: "Decision id." },
      question: { type: "string", description: "One-sentence decision question." },
      state: { type: "string", enum: [...DECISION_STATES] },
      sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
      typeId: { type: "string", description: "Optional decision type id." },
      ownerId: { type: "string", description: "Owner driving the decision." },
      deciderIds: { type: "array", items: { type: "string" } },
    }, ["id", "question", "state", "sourcePath", "ownerId", "deciderIds"]),
  },
  {
    type: DECISION_EVENTS.decisionChanged,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A working decision, its versioned options, pinned materials, or recommendations were updated.",
    data: eventObj({
      id: { type: "string", description: "Decision id." },
      state: { type: "string", enum: [...DECISION_STATES] },
      version: { type: "integer", minimum: 1 },
      fields: { type: "array", items: { type: "string" } },
    }, ["id", "state", "version", "fields"]),
  },
  {
    type: DECISION_EVENTS.decisionReady,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decision moved to ready state and is waiting for its named deciders to make a choice.",
    data: eventObj({
      id: { type: "string", description: "Decision id." },
      question: { type: "string" },
      deciderIds: { type: "array", items: { type: "string" } },
      deadlineAt: { type: "string" },
    }, ["id", "question", "deciderIds"]),
  },
  {
    type: DECISION_EVENTS.decisionDecided,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decision reached decided state with a chosen option version, decider, timestamp, rationale, and bitemporal valid time for the knowledge graph.",
    data: eventObj({
      id: { type: "string", description: "Decision id." },
      optionId: { type: "string", description: "Chosen option id or none." },
      optionVersion: { type: "integer", minimum: 1 },
      decidedBy: { type: "string", description: "User id who finalized the decision." },
      decidedAt: { type: "string", description: "ISO-8601 timestamp when decided." },
      validFrom: { type: "string", description: "Bitemporal validFrom timestamp." },
      validTo: { type: "string", description: "Optional bitemporal validTo timestamp." },
      sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
      meetingId: { type: "string", description: "Originating meeting id when decided in a meeting." },
      conversationId: { type: "string", description: "Originating Chat conversation id." },
      messageId: { type: "string", description: "Originating Chat message id." },
      documentId: { type: "string", description: "Originating Drive file id." },
      projectId: { type: "string", description: "Optional Project id the decision belongs to." },
    }, ["id", "optionId", "decidedBy", "decidedAt", "validFrom", "sourcePath"]),
  },
  {
    type: DECISION_EVENTS.decisionReopened,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A previously decided or withdrawn decision was reopened for reconsideration, incrementing its reopen counter.",
    data: eventObj({
      id: { type: "string" },
      reopenCount: { type: "integer", minimum: 1 },
      state: { type: "string", enum: [...DECISION_STATES] },
      reason: { type: "string" },
    }, ["id", "reopenCount", "state"]),
  },
  {
    type: DECISION_EVENTS.decisionWithdrawn,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decision was withdrawn without taking effect.",
    data: eventObj({
      id: { type: "string" },
      reason: { type: "string" },
    }, ["id"]),
  },
  {
    type: DECISION_EVENTS.actionLinked,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A carrying-out task, flow run, approval, pending change, execution plan, or outside write was linked to a decision.",
    data: eventObj({
      decisionId: { type: "string" },
      actionId: { type: "string" },
      kind: { type: "string", enum: [...DECISION_ACTION_KINDS] },
      driver: { type: "string", enum: [...WORK_DRIVERS] },
      status: { type: "string" },
      gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    }, ["decisionId", "actionId", "kind", "driver", "status", "gradedOutcome"]),
  },
];

const memberAvailability = (context: ExecutionContext): Availability => {
  if (context.role === "guest") {
    return { state: "unsupported", reason: "Guests cannot access workspace decision workflows." };
  }
  if (context.actor.kind === "service") {
    return { state: "unsupported", reason: "Service accounts cannot access member decision workflows." };
  }
  return { state: "ready" };
};

const decisionSettings: ServerConfigDefinition[] = [
  {
    key: "projects.managerVisibility",
    scopes: ["organization"] as ConfigScope[],
    version: 1,
    effect: "live",
    type: "boolean",
    default: true,
    narrows: true,
    label: "Managers view team Projects & decisions (read-only)",
    description: "Whether org-chart managers (direct and indirect via managerId) may inspect their team's Projects and linked decisions in read-only mode. Underlying Drive files, snapshots, and approvals always enforce live caller permissions.",
  },
];

export const projects: ServerModule = {
  manifest: {
    id: "projects",
    version: "0.1.0",
    platform: PLATFORM_API,
    requires: [PROJECT_RECORDS_REPOSITORY, EVENTS, PROJECT_MATERIALS, BLOB_STORAGE],
    provides: [
      PROJECT_RECORDS_PORT,
      DECISION_SOURCE_PORT,
      DECISION_EVIDENCE_PORT,
      DECISION_AGENT_REVIEW_PORT,
      DECISION_TRACE_EXPORT_PORT,
      DECISION_EXTRACTION_INTAKE_PORT,
      PROJECT_IDENTITY_PORT,
    ],
    optional: [
      CONFIGURATION,
      DECISION_EVIDENCE_REPOSITORY,
      DECISION_STANCES_REPOSITORY,
      DECISION_BRIEFS_REPOSITORY,
      PROJECT_GOVERNANCE_REPOSITORY,
      DECISION_TIME_REPOSITORY,
      PROJECT_POLICIES_REPOSITORY,
      PROJECTS_REPOSITORY,
      EVIDENCE_EXTRACTION_REPOSITORY,
      CROSS_SYSTEM_OUTCOMES_REPOSITORY,
      AUTHORIZATION,
      NOTIFICATIONS,
      TASKS,
      MEMBERSHIPS,
      PASSAGE_SOURCES,
      CAPABILITIES,
      FEATURE_SUITES,
      SERVER_SKILLS,
      { ...MODELS, lookup: "on-use" },
      { ...AI_FEEDBACK_PORT, lookup: "on-use" },
      { ...BITEMPORAL_KNOWLEDGE_PORT, lookup: "on-use" },
      { ...RETENTION_PORT, lookup: "on-use" },
      { ...LEARNING_GOVERNANCE, lookup: "on-use" },
      { ...DECISION_RIGHTS_PORT, lookup: "on-use" },
      { ...PROJECT_INITIATION_POLICY_PORT, lookup: "on-use" },
      { ...PENDING_CHANGES_PORT, lookup: "on-use" },
      { ...ADMIN_PRIVILEGES, lookup: "on-use" },
      { ...AUDIT_LOG, lookup: "on-use" },
      { ...EDITOR_SNAPSHOTS, lookup: "on-use" },
      { ...DOCUMENTS, lookup: "on-use" },
      { ...FILE_LABELS, lookup: "on-use" },
      { ...MINIMUM_GROUP_SIZE, lookup: "on-use" },
      { ...AGENT_ACCOUNTS, lookup: "on-use" },
      { ...AGENT_DELEGATIONS, lookup: "on-use" },
      { ...HOST_ACTS, lookup: "on-use" },
    ],
    models: [
      {
        id: PROJECT_BRIEF_USE,
        label: "Decision briefs",
        kind: "chat",
        description: "Compile one-page decision briefs with trade-offs, recommendation, counter-arguments, precedents, and sources under reader rights.",
        sends: ["documents", "messages", "files"],
        priority: "interactive",
      },
      {
        id: PROJECT_RATIONALE_USE,
        label: "Decision rationale drafts",
        kind: "chat",
        description: "Draft one or two concise sentences of rationale from authorized options, evidence, and materials at the moment of deciding.",
        sends: ["documents", "messages", "files"],
        priority: "interactive",
      },
    ],
    aiFeatures: translateFeatures(
      [
        {
          id: PROJECT_RECORDS_AI_FEATURE,
          name: "Decision briefs & rationale",
          description: "Generate one-page decision briefs and draft concise rationale from authorized decision context.",
          uses: [PROJECT_BRIEF_USE, PROJECT_RATIONALE_USE],
          runs: "asked",
          proposed: true,
        },
      ],
      {
        "zh-CN": {
          [PROJECT_RECORDS_AI_FEATURE]: {
            name: "决策简报与理由草拟",
            description: "基于当前可见的决策上下文生成一页决策简报，并在决策时草拟简短决策理由。",
          },
        },
      },
    ),
    configuration: translateSettings(decisionSettings, {
      "zh-CN": {
        "projects.managerVisibility": {
          label: "允许组织架构上级只读查看下属项目与关联决策",
          description: "开启后，组织架构中的直属与隔级上级可以只读查看团队成员的项目及关联决策，便于统筹进展与复盘；所有关联云盘文件、历史快照与 OA 审批仍严格遵循查看者本人的实时访问权限。",
        },
      },
    }),
    privileges: [
      {
        id: POLICY_DRAFT_PRIVILEGE,
        name: "Department policy drafts",
        description: "Prepares the assignee's own drafts for selected departments without publishing them or reading private drafts.",
        acts: ["create", "edit"],
        resourceKinds: [POLICY_RESOURCE],
        departmentScopable: true,
      },
      {
        id: ADMIN_PROJECT_GOVERNANCE_PRIVILEGE,
        name: "Projects configuration, measures & legal holds",
        description: "Manages organization decision types, seeds starter templates, places and releases decision/project legal holds, checks decision retention, configures manager team visibility, and reads aggregate S.1-protected decision value measures.",
        acts: ["read", "create", "edit", "delete", "set_policy", "revoke"],
        resourceKinds: [DECISION_TYPE_RESOURCE, DECISION_HOLD_RESOURCE, DECISION_MEASURES_RESOURCE, POLICY_RESOURCE],
        settingPrefixes: ["projects."],
        departmentScopable: false,
      },
    ],
    events: [
      ...decisionEvents,
      ...decisionEvidenceEvents,
      ...agentDecisionEvents,
      ...outcomeLadderEvents,
      ...decisionStanceEvents,
      ...decisionBriefEvents,
      ...decisionGovernanceEvents,
      ...decisionTimeEvents,
      ...decisionExtractionEvents,
      ...decisionPolicyEvents,
      ...projectEvents,
    ],
    knowledge: {
      types: [
        {
          id: "projects.Project",
          description: "A first-class Project grouping linked decisions, OA/file approvals, bound workspace artifacts, advisor findings, watches, and executive reports.",
          kindOf: "Project",
        },
        {
          id: "projects.Approval",
          description: "An OA workflow approval request or Drive file approval linked to a Project.",
        },
      ],
      relations: [
        {
          id: "projects.discussedIn",
          description: "A task was explicitly associated with a Calendar event or an immediate meeting.",
          from: ["Todo"],
          to: ["Event", "Meeting"],
        },
        {
          id: "projects.governs",
          description: "A Project governs a linked task, event, decision, document, meeting, conversation or approval.",
          from: ["projects.Project"],
        },
        {
          id: "projects.producedReport",
          description: "A Project produced an executive Briefing Site, Smart Doc, Document, or Slide deck.",
          from: ["projects.Project"],
          to: ["Site", "Document"],
        },
      ],
      facts: [
        {
          event: DECISION_EVENTS.decisionDecided,
          source: { resource: DECISION_RESOURCE, id: "id" },
          relations: [
            { type: "authorOf", from: { actor: true }, to: { type: "Decision", resource: DECISION_RESOURCE, id: "id" } },
            { type: "decidedIn", from: { type: "Decision", resource: DECISION_RESOURCE, id: "id" }, to: { type: "Meeting", resource: "meet.meeting", id: "meetingId" } },
            { type: "decidedIn", from: { type: "Decision", resource: DECISION_RESOURCE, id: "id" }, to: { type: "Conversation", resource: "chat.conversation", id: "conversationId" } },
            { type: "decidedIn", from: { type: "Decision", resource: DECISION_RESOURCE, id: "id" }, to: { type: "Message", resource: "chat.message", id: "messageId" } },
            { type: "decidedIn", from: { type: "Decision", resource: DECISION_RESOURCE, id: "id" }, to: { type: "Document", resource: "drive.file", id: "documentId" } },
            { type: "partOf", from: { type: "Decision", resource: DECISION_RESOURCE, id: "id" }, to: { type: "Project", resource: "drive.file", id: "projectId" } },
          ],
        },
        {
          event: POLICY_EVENTS.policyApproved,
          source: { resource: POLICY_RESOURCE, id: "policyId" },
          relations: [
            { type: "supersedes", from: { type: "Policy", resource: POLICY_RESOURCE, id: "policyId" }, to: { type: "Policy", resource: POLICY_RESOURCE, id: "supersedesPolicyId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.goalCreated,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "id" },
          relations: [
            { type: "owns", from: { actor: true }, to: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "id" } },
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "id" }, to: { type: "Decision", resource: DECISION_RESOURCE, id: "primaryDecisionId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.taskDiscussed,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["calendar.event"] },
          relations: [
            { type: "projects.discussedIn", from: { type: "Todo", resource: "todos.item", id: "taskId" }, to: { type: "Event", resource: "calendar.event", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.taskDiscussed,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["meet.meeting"] },
          relations: [
            { type: "projects.discussedIn", from: { type: "Todo", resource: "todos.item", id: "taskId" }, to: { type: "Meeting", resource: "meet.meeting", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.resourceBound,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["drive.file"] },
          relations: [
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Document", resource: "drive.file", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.resourceBound,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["meet.meeting"] },
          relations: [
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Meeting", resource: "meet.meeting", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.resourceBound,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["chat.conversation"] },
          relations: [
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Conversation", resource: "chat.conversation", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.resourceBound,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["todos.item"] },
          relations: [
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Todo", resource: "todos.item", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.resourceBound,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["calendar.event"] },
          relations: [
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Event", resource: "calendar.event", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.resourceBound,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["approvals.request"] },
          relations: [
            { type: "projects.governs", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "projects.Approval", resource: "approvals.request", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.reportGenerated,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["sites.site"] },
          relations: [
            { type: "projects.producedReport", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Site", resource: "sites.site", id: "resourceId" } },
          ],
        },
        {
          event: PROJECT_EVENTS.reportGenerated,
          source: { resource: PROJECT_RESOURCE_TYPE, id: "projectId" },
          when: { field: "resourceType", in: ["drive.file"] },
          relations: [
            { type: "projects.producedReport", from: { type: "projects.Project", resource: PROJECT_RESOURCE_TYPE, id: "projectId" }, to: { type: "Document", resource: "drive.file", id: "resourceId" } },
          ],
        },
      ],
    },
    resourceRoles: [
      {
        resourceKind: DECISION_RESOURCE,
        label: "Decision",
        roles: [
          { role: "informed", coreRole: "viewer", description: "Informed observer who may read the decision and its permitted materials." },
          { role: "consulted", coreRole: "commenter", description: "Consulted contributor who may add materials, options, and recommendations." },
          { role: "owner", coreRole: "editor", description: "Decision owner who drives preparation, options, materials, and linked actions." },
          { role: "decider", coreRole: "manager", description: "Named decider who finalizes, reopens, or withdraws the decision." },
        ],
      },
      {
        resourceKind: PROPOSAL_RESOURCE,
        label: "Proposed decision",
        roles: [
          { role: "participant", coreRole: "viewer", description: "View proposed decisions suggested from meetings, chat, comments, or the assistant." },
          { role: "confirmer", coreRole: "editor", description: "Confirm or decline a proposed decision so nothing is recorded without human confirmation." },
          { role: "owner", coreRole: "manager", description: "Manage proposed decisions for owned meetings, spaces, or drafts." },
        ],
      },
      {
        resourceKind: DECISION_TYPE_RESOURCE,
        label: "Decision type",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Read organization decision type definitions." },
          { role: "manager", coreRole: "manager", description: "Configure, seed, update, and delete organization decision types." },
        ],
      },
      {
        resourceKind: DECISION_REVIEW_RESOURCE,
        label: "Post-decision review",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Read post-decision reviews on visible decisions." },
          { role: "owner", coreRole: "editor", description: "Schedule, trigger, and complete post-decision reviews." },
        ],
      },
      {
        resourceKind: DECISION_HOLD_RESOURCE,
        label: "Decision legal hold",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Inspect decision legal holds and retention checks." },
          { role: "manager", coreRole: "manager", description: "Place and release decision and project legal holds." },
        ],
      },
      {
        resourceKind: DECISION_MEASURES_RESOURCE,
        label: "Decision value measures",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Read aggregate S.1-protected decision value measures." },
        ],
      },
      {
        resourceKind: POLICY_RESOURCE,
        label: "Workspace policy in force",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Read applicable in-force organization and department policies." },
          { role: "owner", coreRole: "editor", description: "Draft and maintain policy versions." },
          { role: "manager", coreRole: "manager", description: "Approve, lock, and supersede immutable policy versions." },
        ],
      },
      {
        resourceKind: PROJECT_RESOURCE_TYPE,
        label: "Project",
        roles: [
          { role: "observer", coreRole: "viewer", description: "Observe a Project, its dashboard, and reports under live resource rights." },
          { role: "contributor", coreRole: "commenter", description: "Collect evidence, bind resources, and run advisor checks for a Project." },
          { role: "decider", coreRole: "editor", description: "Decide and archive a Project and approve bound artifacts." },
          { role: "owner", coreRole: "manager", description: "Manage a Project, its participants, bindings, watches, and lifecycle." },
        ],
      },
    ],
    attentionKinds: [
      {
        id: "projects.waiting",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["projects.decide"],
        p0Criteria: "Decision deadline or an option's closing time is within 24 hours.",
        description: "A working decision waiting for a named decider to review options and record a choice.",
      },
      {
        id: "projects.stance.requested",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["projects.stance.set"],
        p0Criteria: "Stance requests never escalate to P0; only final decision deadlines within 24 hours qualify as P0.",
        description: "A single consultation reminder sent strictly to consulted people asking for their stated stance on a linked proposal.",
      },
      {
        id: REVIEW_ATTENTION_KIND,
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["projects.review.complete"],
        p0Criteria: "Post-decision reviews never escalate to P0; they arrive as P2 expected-vs-actual check items.",
        description: "A single P2 post-decision review item delivered to the decision owner with expected versus actual outcomes.",
      },
      {
        id: "projects.extraction.batched",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["projects.extraction.inbox"],
        p0Criteria: "Never P0; forward-only evidence extraction proposals always batch into one P2 review item per decision owner per window.",
        description: "One batched review notice summarizing inferred evidence proposals extracted for a decision owner.",
      },
      {
        id: DEADLINE_IMMINENT_ATTENTION_KIND,
        defaultLevel: "P0",
        decision: true,
        defaultActions: ["projects.decide"],
        p0Criteria: "Effective decision deadline or earliest option closing time is within the configured pre-deadline elevation window (default 12 hours).",
        description: "An open or ready decision whose effective deadline or earliest option closing time is imminent, elevated to P0 for its named deciders.",
      },
      {
        id: VALIDITY_LAPSING_ATTENTION_KIND,
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["projects.decision.create"],
        p0Criteria: "Never P0; advance validity renewal notices arrive as P2 items for the decision owner before effectiveUntil.",
        description: "A decided decision approaching its effectiveUntil expiry without a superseding decision.",
      },
      {
        id: POLICY_UPDATED_ATTENTION_KIND,
        defaultLevel: "P2",
        decision: false,
        defaultActions: ["projects.policy.mine"],
        p0Criteria: "Policy update notices are lightweight informational P2 alerts and never escalate to P0.",
        description: "A light P2 update notice informing applicable members when a new version of an in-force policy takes effect.",
      },
    ],
  },

  start(server, services) {
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("projects", notificationTexts);
    services.find(SERVER_SKILLS)?.add("projects", new URL("../skills/", import.meta.url));

    const projectRecordsRepository = services.get(PROJECT_RECORDS_REPOSITORY);
    const evidenceRepository = services.find(DECISION_EVIDENCE_REPOSITORY) ?? memoryDecisionEvidenceRepository();
    const governanceRepository = services.find(PROJECT_GOVERNANCE_REPOSITORY) ?? memoryProjectGovernanceRepository();
    const timeRepository = services.find(DECISION_TIME_REPOSITORY) ?? memoryDecisionTimeRepository();
    const policiesRepository = services.find(PROJECT_POLICIES_REPOSITORY) ?? memoryProjectPoliciesRepository();
    const authorization = services.find(AUTHORIZATION);
    const configuration = services.find(CONFIGURATION);
    const isManagerVisibilityEnabled = async (workspace: string): Promise<boolean> => {
      if (!configuration) return true;
      return (await configuration.value<boolean>("projects.managerVisibility", placesOf(workspace))) ?? true;
    };
    const events = services.get(EVENTS);
    const getCapabilities = () => services.find(CAPABILITIES);
    const getDecisionRights = () => services.find(DECISION_RIGHTS_PORT);
    const isOn = (workspace: string) => server.isOn(workspace, { fresh: true });

    const typesService = createDecisionTypesService({
      repository: governanceRepository,
      events,
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      audit: services.find(AUDIT_LOG),
      now: server.now,
    });

    let canReadMaterialFn:
      | ((
          context: ExecutionContext,
          material: { sourceResourceType?: string; sourceResourceId?: string; pinned?: PinnedAnchor },
        ) => Promise<boolean>)
      | undefined;

    const reviewService = createDecisionReviewGovernanceService({
      projectRecordsRepository,
      governanceRepository,
      evidenceRepository,
      typesService,
      events,
      authorization,
      notifications,
      canReadMaterial: () => canReadMaterialFn,
      retention: () => services.find(RETENTION_PORT),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      now: server.now,
    });

    const briefsRepository = services.find(DECISION_BRIEFS_REPOSITORY) ?? memoryDecisionBriefsRepository();
    const measuresService = createDecisionMeasuresService({
      briefsRepository,
      projectRecordsRepository,
      governanceRepository,
      evidenceRepository,
      typesService,
      reviewService,
      memberships: services.find(MEMBERSHIPS),
      learningGovernance: () => services.find(LEARNING_GOVERNANCE),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
    });

    const evidenceService = createDecisionEvidenceService({
      evidenceRepository,
      projectRecordsRepository,
      events,
      authorization,
      decisionRights: getDecisionRights,
      capabilities: getCapabilities,
      assertNotUnderLegalHold: (ctx, dec, action) => reviewService.assertDecisionNotUnderLegalHold(ctx, dec, action),
      onEvidenceAdded: async (ctx, dec, ev) => {
        const res = ev.anchor?.resource;
        if (res?.type && res.id && res.type !== "projects.decision") {
          const normType = res.type === "file" ? "drive.file" : res.type;
          await reviewService.syncResourceIntoActiveHolds(ctx, dec, [
            {
              decisionId: dec.id,
              materialId: `evidence:${ev.id}`,
              kind: ev.kind,
              title: ev.summary?.slice(0, 120) || `Cited evidence (${normType})`,
              resourceType: normType,
              resourceId: res.id,
              ...(ev.anchor.revision ? { revision: ev.anchor.revision } : {}),
              anchor: ev.anchor,
            },
          ]);
        }
      },
      now: server.now,
    });

    let briefServiceRef: DecisionBriefService | undefined;
    let precedentServiceRef: PrecedentService | undefined;
    let timeServiceRef: DecisionTimeService | undefined;
    let policyServiceRef: PoliciesService | undefined;

    const sharedValidateBeforeDecide = async (
      workspaceId: string,
      decision: StoredDecision,
      rationale: string | null | undefined,
    ) => {
      if (isRationaleRequiredOnDecision(decision) && !rationale?.trim()) {
        throw new WorkspaceError("invalid_input", "Rationale is required for this decision type.");
      }
      await typesService.assertRationaleSatisfied(workspaceId, decision.typeId, rationale);
    };

    const sharedOnDecided: NonNullable<Parameters<typeof createProjectRecordsService>[0]["onDecided"]> = async (
      workspaceId,
      decision,
      chosenOptionId,
      chosenOptionVersion,
      decidedAtMs,
      versions,
    ) => {
      await evidenceService.recordRecommendationLabelsForDecision(
        workspaceId,
        decision,
        chosenOptionId,
        chosenOptionVersion,
        decidedAtMs,
        versions,
      );
      await reviewService.scheduleAfterDecided(workspaceId, decision, decidedAtMs);
      await timeServiceRef?.onDecisionDecided(workspaceId, decision, decidedAtMs);
    };

    const sharedOnReopened = async (workspaceId: string, decisionId: string) => {
      await evidenceService.clearRecommendationLabelsForDecision(workspaceId, decisionId);
      await reviewService.cancelOpenReviewsOnReopen(workspaceId, decisionId);
      await timeServiceRef?.onDecisionReopened(workspaceId, decisionId, (server.now ?? Date.now)());
    };

    const sharedOnWithdrawn = async (workspaceId: string, decisionId: string) => {
      await timeServiceRef?.onDecisionWithdrawn(workspaceId, decisionId, (server.now ?? Date.now)());
    };

    const service = createProjectRecordsService({
      documents: () => services.find(DOCUMENTS),
      repository: projectRecordsRepository,
      events,
      authorization,
      notifications,
      memberships: services.find(MEMBERSHIPS),
      isManagerVisibilityEnabled,
      decisionRights: getDecisionRights,
      capabilities: getCapabilities,
      isOn,
      now: server.now,
      hasEvidence: async (workspaceId, decisionId, evidenceId) => {
        const found = await evidenceRepository.getEvidence(workspaceId, evidenceId);
        if (!found || found.decisionId !== decisionId) return false;
        if (found.supersededAt !== null) return false;
        if (found.assertion === "rejected") return false;
        if (found.validTo !== null && found.validTo <= (server.now ?? Date.now)()) return false;
        if (found.metadata?.withdrawn === true) return false;
        return true;
      },
      validateBeforeDecide: sharedValidateBeforeDecide,
      assertNotUnderLegalHold: (ctx, dec, action) => reviewService.assertDecisionNotUnderLegalHold(ctx, dec, action),
      onProjectDecisionOrMaterialAdded: (ctx, dec, pins) => reviewService.syncResourceIntoActiveHolds(ctx, dec, pins),
      onDecided: sharedOnDecided,
      onReopened: sharedOnReopened,
      onWithdrawn: sharedOnWithdrawn,
      validateTimeFields: (ctx, decisionId, time, existing) =>
        timeServiceRef ? timeServiceRef.validateTimeFields(ctx, decisionId, time, existing) : Promise.resolve(),
      validateSupersessionBeforeDecide: (ctx, dec) =>
        timeServiceRef ? timeServiceRef.validateBeforeDecide(ctx, dec) : Promise.resolve(),
      onTimeFieldsChanged: (ctx, dec, prev) =>
        timeServiceRef ? timeServiceRef.syncFromDecisionUpdate(ctx, dec, prev) : Promise.resolve(),
      onOptionsChanged: (ctx, dec) =>
        timeServiceRef ? timeServiceRef.syncFromOptions(ctx, dec) : Promise.resolve(),
      afterSupersessionChanged: (workspaceId, dec) =>
        timeServiceRef ? timeServiceRef.syncPriorDecisionRecordAfterTransition(workspaceId, dec) : Promise.resolve(),
      onRecordDecidedRationale: () =>
        briefServiceRef
          ? (ctx, dec, input) => briefServiceRef!.recordDecidedRationaleInternal(ctx, dec, input)
          : undefined,
      onRecordDecidedConditions: () =>
        precedentServiceRef
          ? (ctx, dec, optId, optVer, conds, scope) =>
              precedentServiceRef!.syncConditionsFromDecision(ctx, dec, optId, optVer, conds, scope)
          : undefined,
      searchPrecedentsOverride: () =>
        precedentServiceRef
          ? (ctx, input) => precedentServiceRef!.searchPrecedentsForPort(ctx, input)
          : undefined,
      canReadPolicy: () =>
        policyServiceRef
          ? (ctx, policyId) => policyServiceRef!.canReadPolicyById(ctx, policyId)
          : undefined,
    });
    canReadMaterialFn = service.canReadStoredMaterial;

    const policyService = createPoliciesService({
      policiesRepository,
      projectRecordsRepository,
      events,
      memberships: services.find(MEMBERSHIPS),
      notifications,
      documents: () => services.find(DOCUMENTS),
      fileLabels: () => services.find(FILE_LABELS),
      bitemporalKnowledge: () => services.find(BITEMPORAL_KNOWLEDGE_PORT),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      assertNotUnderLegalHold: (ctx, dec, action) => reviewService.assertDecisionNotUnderLegalHold(ctx, dec, action),
      requireReadableDecision: service.requireReadableDecision,
      requireEditableDecision: service.requireEditableDecision,
      now: server.now,
    });
    policyServiceRef = policyService;

    const projectRecordsPortWithPolicies = {
      ...service.projectRecordsPort,
      listPoliciesInForce: (
        ctx: ExecutionContext,
        filter?: { decisionTypeId?: string; departmentId?: string; asOf?: string },
      ) => policyService.listPoliciesInForceForPort(ctx, filter),
    };

    const precedentService = createPrecedentService({
      projectRecordsRepository,
      briefsRepository,
      timeRepository,
      evidenceService,
      events,
      models: () => services.find(MODELS),
      canReadDecision: service.canReadDecisionAsync,
      canReadStoredMaterial: service.canReadStoredMaterial,
      requireReadableDecision: service.requireReadableDecision,
      requireEditableDecision: service.requireEditableDecision,
      now: server.now,
    });
    precedentServiceRef = precedentService;

    const briefService = createDecisionBriefService({
      projectRecordsRepository,
      briefsRepository,
      precedentService,
      evidenceService,
      projectRecordsPort: () => projectRecordsPortWithPolicies,
      events,
      models: () => services.find(MODELS),
      aiFeedback: () => services.find(AI_FEEDBACK_PORT),
      bitemporalKnowledge: () => services.find(BITEMPORAL_KNOWLEDGE_PORT),
      memberships: services.find(MEMBERSHIPS),
      notifications,
      canReadDecision: service.canReadDecisionAsync,
      canReadStoredMaterial: service.canReadStoredMaterial,
      canReadPolicy: (ctx, policyId) => policyService.canReadPolicyById(ctx, policyId),
      requireReadableDecision: service.requireReadableDecision,
      requireEditableDecision: service.requireEditableDecision,
      now: server.now,
    });
    briefServiceRef = briefService;

    const timeService = createDecisionTimeService({
      timeRepository,
      projectRecordsRepository,
      projectRecordsPort: () => service.projectRecordsPort,
      events,
      notifications,
      capabilities: getCapabilities,
      canReadDecision: service.canReadDecisionAsync,
      canEditDecision: service.canEditDecisionAsync,
      requireReadableDecision: service.requireReadableDecision,
      requireEditableDecision: service.requireEditableDecision,
      requireGovernanceDecision: service.requireGovernanceDecision,
      assertNotUnderLegalHold: (ctx, dec, action) => reviewService.assertDecisionNotUnderLegalHold(ctx, dec, action),
      now: server.now,
    });
    timeServiceRef = timeService;

    if (server.app) {
      registerDecisionTimeRoutes({
        app: server.app,
        allow: server.allow,
        capabilities: getCapabilities,
      });
      registerPolicyRoutes({
        app: server.app,
        allow: server.allow,
        capabilities: getCapabilities,
      });
      registerBriefRoutes({
        app: server.app,
        allow: server.allow,
        capabilities: getCapabilities,
      });
    }

    const decisionPassageSource = createDecisionPassageSource({
      repository: projectRecordsRepository,
      authorization,
      decisionRights: getDecisionRights,
      capabilities: getCapabilities,
      isOn,
    });
    const decisionAnchorResolver = createDecisionAnchorResolver({
      repository: projectRecordsRepository,
      authorization,
      decisionRights: getDecisionRights,
    });

    const agentDecisions = createAgentDecisionService({
      repository: services.get(PROJECT_RECORDS_REPOSITORY),
      events: services.get(EVENTS),
      decisionRights: () => services.find(DECISION_RIGHTS_PORT),
      pendingChanges: () => services.find(PENDING_CHANGES_PORT),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      featureSuites: () => services.find(FEATURE_SUITES),
      notifications,
      audit: services.find(AUDIT_LOG),
      hydrateDecision: service.hydrateDecision,
      requireReadableDecision: service.requireReadableDecision,
      validateBeforeDecide: sharedValidateBeforeDecide,
      onDecided: sharedOnDecided,
      onReopened: sharedOnReopened,
      onRecordDecidedRationale: () =>
        briefServiceRef
          ? (ctx, dec, input) => briefServiceRef!.recordDecidedRationaleInternal(ctx, dec, input)
          : undefined,
      onRecordDecidedConditions: () =>
        precedentServiceRef
          ? (ctx, dec, optId, optVer, conds, scope) =>
              precedentServiceRef!.syncConditionsFromDecision(ctx, dec, optId, optVer, conds, scope)
          : undefined,
      now: server.now,
    });
    if (server.app) registerAgentDecisionRoutes(server, () => services.find(CAPABILITIES));

    services.provide(PROJECT_RECORDS_PORT, projectRecordsPortWithPolicies);
    services.provide(DECISION_SOURCE_PORT, {
      ...service.sourcePort,
      syncApprovalTemplate: async (ctx, tpl) => {
        await typesService.syncApprovalTemplate(ctx, tpl);
      },
    });
    services.provide(DECISION_EVIDENCE_PORT, evidenceService.evidencePort);
    services.provide(DECISION_AGENT_REVIEW_PORT, agentDecisions.reviewPort);
    services.provide(DECISION_TRACE_EXPORT_PORT, measuresService.traceExportPort);
    const extractionIntake = createDecisionExtractionIntakeService({
      extractionRepository: services.find(EVIDENCE_EXTRACTION_REPOSITORY),
      projectRecordsRepository,
      evidenceService,
      events,
      notifications,
      models: () => services.find(MODELS),
      now: server.now,
    });
    services.provide(DECISION_EXTRACTION_INTAKE_PORT, extractionIntake.intakePort);
    services.find(PASSAGE_SOURCES)?.register(DECISION_RESOURCE, decisionPassageSource);
    services.find(PASSAGE_SOURCES)?.register(POLICY_RESOURCE, policyService.createPolicyPassageSource());
    authorization?.registerSearchTokens?.(DECISION_RESOURCE, async ({ workspace, id }) => {
      const decision = await projectRecordsRepository.getDecision(workspace, id);
      if (!decision) return;
      const participants = [decision.ownerId, ...decision.deciderIds, ...decision.consultedIds, ...decision.informedIds];
      const allow = participants.map(person => "user:" + person);
      // A matching decision-rights rule may name a current role holder outside the recorded participants.
      const dynamic = Boolean(decision.typeId && getDecisionRights());
      if (dynamic) allow.push("org:" + workspace);
      const labels = decision.sensitivityLabelId ? ["label:" + decision.sensitivityLabelId.toLowerCase()] : [];
      return { allow, labels, dynamic };
    });
    authorization?.registerSearchTokens?.(POLICY_RESOURCE, async ({ workspace, id }) => {
      const policy = await policiesRepository.getPolicy(workspace, id);
      if (!policy) return;
      if (policy.driveFileId) return authorization.indexTokensFor?.({ workspace, type: "drive.file", id: policy.driveFileId });
      // The policy service checks department membership, administrative privileges and effective dates live.
      return { allow: ["org:" + workspace], labels: [], dynamic: Boolean(policy.departmentIds.length) };
    });

    if (server.app) {
      registerDecisionGovernanceRoutes({
        app: server.app,
        allow: server.allow,
        capabilities: getCapabilities,
      });
    }

    registerEvidenceRoutes({
      app: server.app,
      allow: server.allow,
      capabilities: getCapabilities,
    });
    registerExtractionRoutes({
      app: server.app,
      allow: server.allow,
      capabilities: getCapabilities,
    });

    const outcomeLadder = createOutcomeLadderService({
      projectRecordsRepository: services.get(PROJECT_RECORDS_REPOSITORY),
      ladderRepository: outcomeLadderFromCrossSystem(services.find(CROSS_SYSTEM_OUTCOMES_REPOSITORY)),
      events: services.get(EVENTS),
      authorization: services.find(AUTHORIZATION),
      capabilities: () => services.find(CAPABILITIES),
      decisionRights: getDecisionRights,
      evidencePort: () => evidenceService.evidencePort,
      now: server.now,
    });
    registerOutcomeLadderRoutes(server, () => services.find(CAPABILITIES));

    const stancesRepo = services.find(DECISION_STANCES_REPOSITORY) ?? memoryDecisionStancesRepository();
    const stanceService = createDecisionStanceService({
      projectRecordsRepository: services.get(PROJECT_RECORDS_REPOSITORY),
      stancesRepository: stancesRepo,
      events: services.get(EVENTS),
      authorization: services.find(AUTHORIZATION),
      notifications,
      memberships: services.find(MEMBERSHIPS),
      capabilities: () => services.find(CAPABILITIES),
      editorSnapshots: () => services.find(EDITOR_SNAPSHOTS),
      evidencePort: () => evidenceService.evidencePort,
      rightsPort: () => services.find(DECISION_RIGHTS_PORT),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      agentAccounts: () => services.find(AGENT_ACCOUNTS),
      agentDelegations: () => services.find(AGENT_DELEGATIONS),
      isOn: (workspace) => server.isOn(workspace, { fresh: true }),
      now: server.now,
    });
    const hostActs = services.find(HOST_ACTS);
    if (hostActs) {
      const stancePlaceOf = async (input: Readonly<Record<string, unknown>>, context: ExecutionContext) => {
        const proposalId = typeof input.proposalId === "string" ? input.proposalId.trim() : undefined;
        if (proposalId) {
          const prop = await stancesRepo.getProposal(context.workspace, proposalId);
          if (prop?.sourceKind === "chat_message" && prop.anchor.anchor.kind === "message") {
            return { type: "chat.conversation" as const, id: prop.anchor.anchor.conversation };
          }
          return undefined;
        }
        const anchor = input.anchor as PinnedAnchor | undefined;
        if (anchor?.anchor?.kind === "message") {
          return { type: "chat.conversation" as const, id: anchor.anchor.conversation };
        }
        const markedPlace = appointmentPlace(context);
        if (markedPlace?.type === "chat.conversation") {
          const decisionId = typeof input.decisionId === "string" ? input.decisionId.trim() : undefined;
          if (!decisionId) return undefined;
          const props = await stancesRepo.listProposalsForDecision(context.workspace, decisionId);
          if (
            props.some(
              (p) =>
                p.sourceKind === "chat_message" &&
                p.anchor.anchor.kind === "message" &&
                p.anchor.anchor.conversation === markedPlace.id,
            )
          ) {
            return markedPlace;
          }
        }
        return undefined;
      };
      for (const act of [
        {
          capability: "projects.stance.set",
          starts: "never" as const,
          most: "free" as const,
          when: "Record a stated non-voting stance for your person on a decision proposal in this space.",
        },
        {
          capability: "projects.stance.withdraw",
          starts: "never" as const,
          most: "free" as const,
          when: "Withdraw your person's active stance on a decision proposal in this space.",
        },
      ]) {
        try {
          hostActs.register({ ...act, role: "spaceAgent", placeOf: stancePlaceOf });
        } catch {
          // Already registered or refused by host acts policy.
        }
      }
    }
    registerDecisionStanceRoutes({
      app: server.app,
      allow: server.allow,
      service: stanceService,
      capabilities: () => services.find(CAPABILITIES),
      featureSuites: () => services.find(FEATURE_SUITES),
    });

    const goalsRepository = services.find(PROJECTS_REPOSITORY) ?? memoryProjectsRepository();
    const materials = projectMaterials({
      repository: services.get(PROJECT_MATERIALS),
      documents: () => services.find(DOCUMENTS),
      blobs: () => services.get(BLOB_STORAGE).area("blobs"),
      registry: getCapabilities,
    });
    const goalsService = createProjectsService({
      communication: projectCommunication({
        repository: services.get(PROJECT_MATERIALS),
        documents: () => services.find(DOCUMENTS),
        registry: getCapabilities,
      }),
      preserve: materials.preserve,
      retentionTarget: materials.retentionTarget,
      release: materials.release,
      savedIds: materials.savedIds,
      goalsRepository,
      governanceRepository,
      retention: () => services.find(RETENTION_PORT),
      documents: () => services.find(DOCUMENTS),
      projectRecordsRepository,
      decisionsService: service,
      evidenceService,
      events,
      authorization,
      capabilities: getCapabilities,
      memberships: services.find(MEMBERSHIPS),
      isManagerVisibilityEnabled,
      goalPolicy: () => services.find(PROJECT_INITIATION_POLICY_PORT),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      now: server.now,
    });
    const goalAdvisorService = createGoalAdvisorService({
      goalsRepository,
      goalsService,
      projectRecordsRepository,
      decisionsService: service,
      evidenceService,
      stanceService,
      policyService,
      precedentService,
      models: () => services.find(MODELS),
      capabilities: getCapabilities,
      events,
      now: server.now,
    });
    const goalWatchService = createGoalWatchService({
      tasks: services.find(TASKS),
      notifications,
      enabled: isOn,
      goalsRepository,
      goalsService,
      advisorService: goalAdvisorService,
      projectRecordsRepository,
      reviewService,
      events,
      now: server.now,
    });
    const goalReportService = createGoalReportService({
      goalsRepository,
      goalsService,
      decisionsService: service,
      evidenceService,
      advisorService: goalAdvisorService,
      watchService: goalWatchService,
      capabilities: getCapabilities,
      models: () => services.find(MODELS),
      memberships: services.find(MEMBERSHIPS),
      events,
      now: server.now,
    });
    goalsService.attachAdvisorHook(goalAdvisorService.recordAdvisorFinding);
    goalsService.attachWatchHook(goalWatchService.onResourceChanged);
    services.provide(PROJECT_IDENTITY_PORT, goalsService.identityPort);
    services.find(PASSAGE_SOURCES)?.register(
      PROJECT_RESOURCE_TYPE,
      createGoalPassageSource({ goalsRepository, goalsService }),
    );

    // Subscribe to OA Approval workflow lifecycle events so bound approvals flow back into Projects automatically.
    events.subscribe({
      name: "projects.approvals-sync",
      types: ["approvals.request.completed", "approvals.request.returned", "approvals.request.withdrawn"],
      async handle(event) {
        const data = (event.data ?? {}) as Record<string, unknown>;
        const requestId = typeof data.requestId === "string" ? data.requestId : undefined;
        if (!requestId) return;
        const bindings = await goalsRepository.findBindingsByResource(event.workspace, "approvals.request", requestId);
        if (bindings.length === 0) return;

        const outcome =
          event.type === "approvals.request.completed"
            ? String(data.outcome ?? "approved")
            : event.type === "approvals.request.returned"
              ? "returned"
              : "withdrawn";
        const isRisk = outcome !== "approved";
        const systemCtx: ExecutionContext = {
          workspace: event.workspace,
          actor: { kind: "system", id: "projects.approvals-sync", name: "Project Approval Sync" },
          role: "owner",
          scopes: ["read", "write"],
          channel: "automation",
          requestId: event.id,
        };
        const anchor: PinnedAnchor = {
          resource: { workspace: event.workspace, type: "approvals.request", id: requestId },
          anchor: { kind: "source", href: `#/approvals/${encodeURIComponent(requestId)}` },
        };

        for (const binding of bindings) {
          if (isRisk) {
            await goalAdvisorService
              .recordAdvisorFinding(systemCtx, {
                projectId: binding.projectId,
                kind: "policy_breach",
                severity: "high",
                title: "A linked approval needs attention",
                summary: "Open the approval to review the outcome and next steps.",
                anchors: [anchor],
                sourcePath: "rule",
              })
              .catch(() => undefined);
            await goalWatchService
              .onResourceChanged(
                event.workspace,
                { workspace: event.workspace, type: "approvals.request", id: requestId },
                {
                  eventType: event.type,
                  actorId: event.actorid,
                  summary: "A linked approval needs attention.",
                },
              )
              .catch(() => undefined);
          } else {
            await goalAdvisorService
              .recordAdvisorFinding(systemCtx, {
                projectId: binding.projectId,
                kind: "attending_agent_recap",
                severity: "info",
                title: "A linked approval was approved",
                summary: "Open the approval for details.",
                anchors: [anchor],
                sourcePath: "rule",
              })
              .catch(() => undefined);
          }
        }
      },
    });
    if (server.app) {
      registerGoalRoutes({
        app: server.app,
        allow: server.allow,
        capabilities: getCapabilities,
      });
    }

    const define = <Input,>(
      definition: CapabilityDefinition,
      run: (input: Input, context: ExecutionContext) => Promise<unknown>,
    ): Capability => ({
      definition,
      availability: memberAvailability,
      run: run as Capability["run"],
    });

    const capabilities: Capability[] = [
      define<{
        question: string;
        typeId?: string;
        state?: "open" | "preparing" | "ready";
        ownerId?: string;
        deciderIds?: string[];
        consultedIds?: string[];
        informedIds?: string[];
        deadlineAt?: string;
        scope?: DecisionScope;
        reversibility?: DecisionReversibility;
        departmentId?: string;
        projectId?: string;
        sensitivityLabelId?: string;
        expectedOutcome?: string;
        time?: DecisionTimeFields;
        source?: Partial<DecisionSource>;
        options?: DecisionProposalOptionInput[];
        materials?: Array<{
          kind: DecisionMaterialKind;
          title: string;
          pinned?: PinnedAnchor;
          knownAt?: string;
          sourceResourceType?: string;
          sourceResourceId?: string;
          externalRecord?: ExternalRecordReference;
          sourcePath?: DecisionSourcePath;
          stale?: boolean;
          driftSummary?: string;
        }>;
        dependsOnIds?: string[];
        fields?: Record<string, unknown>;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.decisionCreate,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "create", resource: DECISION_RESOURCE }],
        description: "Creates a new working decision in the caller's workspace. Only a one-sentence question is required to start; type, versioned options, pinned materials, people, and deadline may be added immediately or later. Works without a model; calls from outside agents over MCP or CLI record source.path outside_agent with attribution.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 1, maxLength: 1000, description: "One-sentence question to decide." },
            typeId: { type: "string", maxLength: 200 },
            state: { type: "string", enum: ["open", "preparing", "ready"] },
            ownerId: idProp,
            deciderIds: stringList,
            consultedIds: stringList,
            informedIds: stringList,
            deadlineAt: isoProp,
            scope: { type: "string", enum: [...DECISION_SCOPES] },
            reversibility: { type: "string", enum: [...DECISION_REVERSIBILITIES] },
            departmentId: idProp,
            projectId: idProp,
            sensitivityLabelId: idProp,
            expectedOutcome: { type: "string", maxLength: 2000 },
            time: decisionTimeFieldsSchema,
            source: decisionSourceSchema,
            options: { type: "array", items: proposalOptionInputSchema },
            materials: { type: "array", items: materialInputSchema },
            dependsOnIds: stringList,
            fields: anyObject,
          },
        },
        output: decisionRecordSchema,
      }, (input, context) => service.createDecision(context, input)),

      define<{ id: string }>({
        ...base,
        id: DECISION_CAPABILITIES.decisionGet,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "id" }],
        description: "Reads one working decision by id with its versioned options, recommendations, linked actions, and pinned materials under live caller permissions, masking any attached workspace resource the caller cannot read.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: idProp },
        },
        output: decisionRecordSchema,
      }, (input, context) => service.getDecision(context, input.id)),

      define<{
        state?: DecisionState;
        overviewOnly?: boolean;
        cursor?: string;
        states?: DecisionState[];
        typeId?: string;
        projectId?: string;
        departmentId?: string;
        sourcePath?: DecisionSourcePath;
        deadlineBefore?: string;
        role?: "all" | "decider" | "owner" | "consulted" | "informed";
        search?: string;
        limit?: number;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.decisionList,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE }],
        description: "Lists working decisions visible to the caller in the current workspace, filterable by lifecycle state, decision type, deadline, project, source path (structured, manual, outside_agent, model), participant role, and keyword search.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            overviewOnly: { type: "boolean", description: "Return caller-visible counts grouped by project instead of full records." },
            cursor: { type: "string", maxLength: 512 },
            state: { type: "string", enum: [...DECISION_STATES] },
            states: { type: "array", items: { type: "string", enum: [...DECISION_STATES] } },
            typeId: { type: "string", maxLength: 200 },
            projectId: idProp,
            departmentId: idProp,
            sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
            deadlineBefore: isoProp,
            role: { type: "string", enum: ["all", "decider", "owner", "consulted", "informed"] },
            search: { type: "string", maxLength: 200 },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["decisions"],
          properties: {
            decisions: { type: "array", items: decisionRecordSchema },
            projects: { type: "array", items: {
              type: "object", required: ["projectId", "total", "waiting", "decided", "carryingOut"],
              properties: {
                projectId: { type: ["string", "null"] }, total: { type: "integer" },
                waiting: { type: "integer" }, decided: { type: "integer" }, carryingOut: { type: "integer" },
              },
            } },
            nextCursor: { type: "string" },
          },
        },
      }, (input, context) =>
        service.listDecisions(context, {
          overviewOnly: input.overviewOnly,
          cursor: input.cursor,
          state: input.states?.length ? input.states : input.state,
          typeId: input.typeId,
          projectId: input.projectId,
          departmentId: input.departmentId,
          sourcePath: input.sourcePath,
          deadlineBefore: input.deadlineBefore,
          role: input.role,
          search: input.search,
          limit: input.limit,
        })),

      define<{
        id: string;
        question?: string;
        typeId?: string | null;
        state?: "open" | "preparing" | "ready" | "carrying_out" | "done" | "reviewed";
        ownerId?: string;
        deciderIds?: string[];
        consultedIds?: string[];
        informedIds?: string[];
        deadlineAt?: string | null;
        scope?: DecisionScope;
        reversibility?: DecisionReversibility;
        departmentId?: string | null;
        projectId?: string | null;
        sensitivityLabelId?: string | null;
        expectedOutcome?: string | null;
        time?: DecisionTimeFields;
        dependsOnIds?: string[];
        fields?: Record<string, unknown>;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.decisionUpdate,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "id" }],
        description: "Updates editable metadata on an active working decision including its question, type, people, deadline, scope, reversibility, project link, expected outcome, or non-final lifecycle state (such as moving a draft to ready).",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: idProp,
            question: { type: "string", minLength: 1, maxLength: 1000 },
            typeId: { type: ["string", "null"], maxLength: 200 },
            state: { type: "string", enum: ["open", "preparing", "ready", "carrying_out", "done", "reviewed"] },
            ownerId: idProp,
            deciderIds: stringList,
            consultedIds: stringList,
            informedIds: stringList,
            deadlineAt: { type: ["string", "null"], maxLength: 64 },
            scope: { type: "string", enum: [...DECISION_SCOPES] },
            reversibility: { type: "string", enum: [...DECISION_REVERSIBILITIES] },
            departmentId: { type: ["string", "null"], maxLength: 200 },
            projectId: { type: ["string", "null"], maxLength: 200 },
            sensitivityLabelId: { type: ["string", "null"], maxLength: 200 },
            expectedOutcome: { type: ["string", "null"], maxLength: 2000 },
            time: decisionTimeFieldsSchema,
            dependsOnIds: stringList,
            fields: anyObject,
          },
        },
        output: decisionRecordSchema,
      }, (input, context) => service.updateDecision(context, input)),

      define<{ id: string; reason?: string }>({
        ...base,
        id: DECISION_CAPABILITIES.decisionWithdraw,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "id" }],
        description: "Withdraws a working decision without finalizing a choice, preserving its history and publishing projects.decision.withdrawn.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: idProp,
            reason: { type: "string", maxLength: 2000 },
          },
        },
        output: decisionRecordSchema,
      }, (input, context) => service.withdrawDecision(context, input)),

      define<{ id: string; reason?: string; state?: "open" | "preparing" | "ready" }>({
        ...base,
        id: DECISION_CAPABILITIES.decisionReopen,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "id" }],
        description: "Reopens a decided, completed, reviewed, or withdrawn decision for reconsideration, preserving its previous choice history, incrementing reopenCount, and emitting projects.decision.reopened.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: idProp,
            reason: { type: "string", maxLength: 2000 },
            state: { type: "string", enum: ["open", "preparing", "ready"] },
          },
        },
        output: decisionRecordSchema,
      }, (input, context) => service.reopenDecision(context, input)),

      define<{
        decisionId: string;
        title: string;
        summary: string;
        risks?: string[];
        cost?: string;
        needs?: string[];
        closesAt?: string;
        proposedByEvidenceId?: string;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.optionAdd,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Adds a new option to a working decision, creating immutable OptionVersion 1 with summary, optional risks, cost, needs, and closing time so recommendations and choices bind to exact wording.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "title", "summary"],
          properties: {
            decisionId: idProp,
            title: { type: "string", minLength: 1, maxLength: 200 },
            summary: { type: "string", minLength: 1, maxLength: 4000 },
            risks: stringList,
            cost: { type: "string", maxLength: 500 },
            needs: stringList,
            closesAt: isoProp,
            proposedByEvidenceId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "option"],
          properties: {
            decision: decisionRecordSchema,
            option: decisionOptionSchema,
          },
        },
      }, (input, context) => service.addOption(context, input)),

      define<{
        decisionId: string;
        optionId: string;
        title?: string;
        summary?: string;
        risks?: string[];
        cost?: string;
        needs?: string[];
        closesAt?: string;
        proposedByEvidenceId?: string;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.optionUpdate,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Updates a decision option; changing summary, risks, cost, needs, or closing time increments currentVersion and appends a new immutable OptionVersion row without overwriting prior versions.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            title: { type: "string", minLength: 1, maxLength: 200 },
            summary: { type: "string", minLength: 1, maxLength: 4000 },
            risks: stringList,
            cost: { type: "string", maxLength: 500 },
            needs: stringList,
            closesAt: isoProp,
            proposedByEvidenceId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "option"],
          properties: {
            decision: decisionRecordSchema,
            option: decisionOptionSchema,
          },
        },
      }, (input, context) => service.updateOption(context, input)),

      define<{ decisionId: string; optionId: string }>({
        ...base,
        id: DECISION_CAPABILITIES.optionRemove,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Removes an option and its version history from an undecided working decision. Refuses removing the chosen option of a decided decision.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["removed", "decision"],
          properties: {
            removed: { type: "boolean" },
            decision: decisionRecordSchema,
          },
        },
      }, (input, context) => service.removeOption(context, input)),

      define<{
        decisionId: string;
        kind: DecisionMaterialKind;
        title: string;
        pinned?: PinnedAnchor;
        knownAt?: string;
        sourceResourceType?: string;
        sourceResourceId?: string;
        externalRecord?: ExternalRecordReference;
        sourcePath?: DecisionSourcePath;
        stale?: boolean;
        driftSummary?: string;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.materialAttach,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Pins supporting material (document, sheet, smart table, message, mail, minutes, knowledge fact, or external record) with its PassageAnchor and knownAt timestamp onto a decision after verifying the caller can read any referenced workspace resource.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "kind", "title"],
          properties: {
            decisionId: idProp,
            kind: { type: "string", enum: [...DECISION_MATERIAL_KINDS] },
            title: { type: "string", minLength: 1, maxLength: 300 },
            pinned: pinnedAnchorSchema,
            knownAt: isoProp,
            sourceResourceType: { type: "string", minLength: 1, maxLength: 120 },
            sourceResourceId: { type: "string", minLength: 1, maxLength: 200 },
            externalRecord: externalRecordSchema,
            sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
            stale: { type: "boolean" },
            driftSummary: { type: "string", maxLength: 1000 },
          },
        },
        output: decisionMaterialSchema,
      }, ({ decisionId, ...rest }, context) => service.attachMaterial(context, decisionId, rest)),

      define<{ decisionId: string; materialId: string }>({
        ...base,
        id: DECISION_CAPABILITIES.materialDetach,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Detaches a pinned material entry from a working decision and recalculates context completeness.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "materialId"],
          properties: {
            decisionId: idProp,
            materialId: idProp,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["detached", "decision"],
          properties: {
            detached: { type: "boolean" },
            decision: decisionRecordSchema,
          },
        },
      }, (input, context) => service.detachMaterial(context, input)),

      define<{
        decisionId: string;
        optionId: string;
        optionVersion?: number;
        confidence?: number;
        whatWouldChangeIt?: string;
        strongestCounterArgument?: string;
        briefSummary?: string;
        proposedRationale?: string;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.recommend,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Records a recommendation pinned to a specific option and optionVersion, with optional confidence, whatWouldChangeIt, counter-argument, AI-labelled brief summary, and proposed rationale. Agent and MCP calls record agent attribution and onBehalfOf.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            whatWouldChangeIt: { type: "string", maxLength: 2000 },
            strongestCounterArgument: { type: "string", maxLength: 2000 },
            briefSummary: { type: "string", maxLength: 4000 },
            proposedRationale: { type: "string", maxLength: 2000 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "recommendation"],
          properties: {
            decision: decisionRecordSchema,
            recommendation: decisionRecommendationSchema,
          },
        },
      }, (input, context) => service.recommend(context, input)),

      define<{
        decisionId: string;
        optionId: string;
        optionVersion?: number;
        rationale?: string;
        rationaleDraftedByAi?: boolean;
        rationaleEditedByUser?: boolean;
        rationaleOutputId?: string;
        conditions?: string[];
        scope?: DecisionScope;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.decide,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "approve", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Finalizes a working decision as decided by a signed-in human decider, pinning chosen optionId and optionVersion, rationale, conditions, and scope, classifying recommendation adoption labels, and publishing projects.decision.decided into the knowledge graph. Refused for outside agents without human confirmation.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId"],
          properties: {
            decisionId: idProp,
            optionId: { type: "string", minLength: 1, maxLength: 200, description: "Chosen option id, or 'none'." },
            optionVersion: { type: "integer", minimum: 1 },
            rationale: { type: "string", maxLength: 4000 },
            rationaleDraftedByAi: { type: "boolean" },
            rationaleEditedByUser: { type: "boolean" },
            rationaleOutputId: idProp,
            conditions: stringList,
            scope: { type: "string", enum: [...DECISION_SCOPES] },
          },
        },
        output: decisionRecordSchema,
      }, (input, context) => service.decide(context, input)),

      define<{
        decisionId: string;
        kind: DecisionActionKind;
        title: string;
        resource?: ResourceRef;
        externalRecord?: ExternalRecordReference;
        driver?: WorkDriver;
        driverName?: string;
        status?: "pending" | "running" | "waiting" | "done" | "failed" | "cancelled" | "unknown";
        gradedOutcome?: GradedOutcomeState;
        failureClass?: WorkFailureClass;
        correlationId?: string;
        completedAt?: string;
      }>({
        ...base,
        id: DECISION_CAPABILITIES.actionLink,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Links a carrying-out action (task, flow_run, approval, pending_change, execution_plan, or outside_write) with its current status and graded Y.3 outcome to a working decision and publishes projects.action.linked.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "kind", "title"],
          properties: {
            decisionId: idProp,
            kind: { type: "string", enum: [...DECISION_ACTION_KINDS] },
            title: { type: "string", minLength: 1, maxLength: 300 },
            resource: resourceRefSchema,
            externalRecord: externalRecordSchema,
            driver: { type: "string", enum: [...WORK_DRIVERS] },
            driverName: { type: "string", maxLength: 120 },
            status: { type: "string", enum: ["pending", "running", "waiting", "done", "failed", "cancelled", "unknown"] },
            gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
            failureClass: { type: "string", enum: [...WORK_FAILURE_CLASSES] },
            correlationId: idProp,
            completedAt: isoProp,
          },
        },
        output: decisionActionSchema,
      }, ({ decisionId, driver, status, gradedOutcome, ...rest }, context) =>
        service.linkAction(context, decisionId, {
          ...rest,
          driver: driver ?? "workspace",
          status: status ?? "pending",
          gradedOutcome: gradedOutcome ?? "unknown",
        })),

      define<{
        status?: DecisionProposalStatus;
        sourceKind?: DecisionSourceKind;
        limit?: number;
      }>({
        ...base,
        id: "projects.proposal.list",
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: PROPOSAL_RESOURCE }],
        description: "Lists proposed decisions from meeting minutes, chat threads, document comments, or assistant suggestions awaiting human confirmation. Unconfirmed proposals are never recorded as decisions until confirmed.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: ["pending", "confirmed", "declined"] },
            sourceKind: { type: "string", enum: [...sourceKinds] },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["proposals"],
          properties: {
            proposals: { type: "array", items: proposalViewSchema },
          },
        },
      }, async (input, context) => ({ proposals: await service.listProposals(context, input) })),

      define<{
        id: string;
        question?: string;
        rationale?: string;
        markDecided?: boolean;
        chosenOptionIndex?: number;
        scope?: DecisionScope;
      }>({
        ...base,
        id: "projects.proposal.confirm",
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "approve", resource: PROPOSAL_RESOURCE, target: "id" }],
        description: "Confirms a pending proposed decision as a signed-in human participant or host, creating the decision record with its originating source.path and pinned source materials, and finalizing it as decided when applicable.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: idProp,
            question: { type: "string", minLength: 1, maxLength: 1000 },
            rationale: { type: "string", maxLength: 4000 },
            markDecided: { type: "boolean" },
            chosenOptionIndex: { type: "integer", minimum: 0 },
            scope: { type: "string", enum: [...DECISION_SCOPES] },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["proposal", "decision"],
          properties: {
            proposal: proposalViewSchema,
            decision: decisionRecordSchema,
          },
        },
      }, (input, context) => service.confirmProposal(context, input)),

      define<{ id: string; reason?: string }>({
        ...base,
        id: "projects.proposal.decline",
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "decline", resource: PROPOSAL_RESOURCE, target: "id" }],
        description: "Declines a pending proposed decision as a signed-in human participant or host. Declining marks the proposal declined and leaves zero decision recorded in the workspace.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: idProp,
            reason: { type: "string", maxLength: 2000 },
          },
        },
        output: proposalViewSchema,
      }, (input, context) => service.declineProposal(context, input)),
      ...agentDecisionCapabilities(agentDecisions).map((cap) => ({
        ...cap,
        availability: memberAvailability,
      })),
      ...createOutcomeLadderCapabilities(outcomeLadder),
      ...createDecisionStanceCapabilities(stanceService, memberAvailability),
      ...createDecisionBriefCapabilities({
        briefService,
        precedentService,
        memberAvailability,
      }),
      ...createDecisionGovernanceCapabilities({
        typesService,
        reviewService,
        measuresService,
        memberAvailability,
      }),
      ...createDecisionTimeCapabilities({
        timeService,
        memberAvailability,
      }),
    ];

    return {
      capabilities: [
        ...capabilities,
        ...buildEvidenceCapabilities({
          service: evidenceService,
          anchorResolver: decisionAnchorResolver,
          resolveDecisionForEvidence: async (workspaceId, evidenceId) => {
            const found = await evidenceRepository.getEvidence(workspaceId, evidenceId);
            return found?.decisionId;
          },
          memberAvailability,
        }),
        ...buildExtractionCapabilities({
          service: extractionIntake,
          memberAvailability,
        }),
        ...createDecisionPolicyCapabilities({
          policyService,
          memberAvailability,
        }),
        ...createProjectCapabilities({
          materials,
          goalsService,
          advisorService: goalAdvisorService,
          watchService: goalWatchService,
          reportService: goalReportService,
          memberAvailability,
        }),
      ],
    };
  },
};
