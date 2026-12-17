import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { DECISION_EVENTS, type OutcomeStepDefinition } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import type { ApprovalTemplateDecisionTypeSyncInput } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type {
  ProjectGovernanceRepository,
  GovernanceExecutionTargetKind,
  StoredDecisionType,
} from "./governance-repository.ts";

/*
 * BP76 — Decision Types Catalog, 11 Translated Starter Templates & BP55 Approval Template Sync
 * (Part Z.10; DEC-BP-040).
 *
 * Works 100% deterministically with zero AI model configured (Part P.3).
 */

export const DECISION_TYPE_RESOURCE = "projects.type";
export const ADMIN_PROJECT_GOVERNANCE_PRIVILEGE = "admin.projects.manage";

export interface DecisionTypeView {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  examples: string[];
  requiredMaterials: string[];
  formTemplateId?: string;
  briefTemplate?: string;
  rationaleRequired: boolean;
  reviewPeriodDays?: number;
  defaultSensitivityLabelId?: string;
  retentionRuleId?: string;
  executionTargetKind: GovernanceExecutionTargetKind;
  executionTargetId?: string;
  outcomeSteps: OutcomeStepDefinition[];
  approvalTemplateId?: string;
  starterKey?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface UpsertDecisionTypeInput {
  id?: string;
  slug: string;
  name: string;
  description?: string;
  examples?: string[];
  requiredMaterials?: string[];
  formTemplateId?: string | null;
  briefTemplate?: string | null;
  rationaleRequired?: boolean;
  reviewPeriodDays?: number | null;
  defaultSensitivityLabelId?: string | null;
  retentionRuleId?: string | null;
  executionTargetKind?: GovernanceExecutionTargetKind;
  executionTargetId?: string | null;
  outcomeSteps?: OutcomeStepDefinition[];
  approvalTemplateId?: string | null;
  starterKey?: string | null;
  enabled?: boolean;
}

export interface StarterDecisionTypeSpec {
  starterKey: string;
  slug: string;
  name: { en: string; zh: string };
  description: { en: string; zh: string };
  examples: { en: string[]; zh: string[] };
  requiredMaterials: { en: string[]; zh: string[] };
  briefTemplate: { en: string; zh: string };
  rationaleRequired: boolean;
  reviewPeriodDays: number;
  executionTargetKind: GovernanceExecutionTargetKind;
  outcomeSteps: Array<{
    key: string;
    label: { en: string; zh: string };
    order: number;
    sourceKind?: OutcomeStepDefinition["sourceKind"];
    expectedLagDays?: number;
    required?: boolean;
  }>;
}

/**
 * Exact 11 translated starter decision types shipped by BP76 & BP58 organization templates (Z.10, DEC-BP-040).
 */
export const STARTER_DECISION_TYPES: readonly StarterDecisionTypeSpec[] = [
  {
    starterKey: "purchase",
    slug: "purchase",
    name: { en: "Purchase", zh: "采购审批" },
    description: {
      en: "Capital or operating purchase decisions requiring vendor quotes, budget verification, and cost-center ownership.",
      zh: "需要供应商报价、预算核验及成本中心确认的资本性或运营性采购决策。",
    },
    examples: {
      en: ["Annual SaaS license purchase over $10,000", "Office hardware refresh batch"],
      zh: ["超过 10,000 美元的年度软件许可采购", "办公硬件批量更新采购"],
    },
    requiredMaterials: {
      en: ["Vendor quote sheet", "Budget line verification"],
      zh: ["供应商报价单", "预算科目核验表"],
    },
    briefTemplate: {
      en: "## Purchase Summary\n- Cost & budget center:\n- Vendor quotes compared:\n- Reversibility & delivery timeline:",
      zh: "## 采购概要\n- 费用与预算中心：\n- 供应商比价结果：\n- 可逆性与交付周期：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 30,
    executionTargetKind: "approval_template",
    outcomeSteps: [
      { key: "approved", label: { en: "Approved", zh: "已批准" }, order: 1, sourceKind: "flow", required: true },
      { key: "po_issued", label: { en: "Purchase order issued", zh: "已下发采购单" }, order: 2, sourceKind: "outside_record", expectedLagDays: 3, required: true },
      { key: "delivered", label: { en: "Goods or service delivered", zh: "已交付验收" }, order: 3, sourceKind: "outside_record", expectedLagDays: 14, required: true },
      { key: "paid", label: { en: "Invoice paid", zh: "已完成付款" }, order: 4, sourceKind: "outside_record", expectedLagDays: 30, required: true },
    ],
  },
  {
    starterKey: "expense_exception",
    slug: "expense_exception",
    name: { en: "Expense exception", zh: "费用例外审批" },
    description: {
      en: "One-off departures from travel, hospitality, or reimbursement limits requiring documented justification.",
      zh: "超出差旅、招待或报销标准的一次性例外申请，需记录明确理由。",
    },
    examples: {
      en: ["Conference hotel above city cap during peak week", "Emergency client meal over per-head limit"],
      zh: ["展会高峰期超城市限额的酒店住宿", "紧急客户接待超人均标准费用"],
    },
    requiredMaterials: {
      en: ["Itemized receipt or quote", "Applicable expense policy section"],
      zh: ["费用明细单据或报价", "对应费用政策条款"],
    },
    briefTemplate: {
      en: "## Expense Exception\n- Policy limit vs. requested amount:\n- Business reason:\n- Scope (this case only):",
      zh: "## 费用例外说明\n- 政策上限与申请金额对比：\n- 业务原因：\n- 适用范围（仅限本次）：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 30,
    executionTargetKind: "approval_template",
    outcomeSteps: [
      { key: "approved", label: { en: "Exception approved", zh: "例外已批准" }, order: 1, sourceKind: "flow", required: true },
      { key: "reimbursed", label: { en: "Reimbursed", zh: "已报销入账" }, order: 2, sourceKind: "outside_record", expectedLagDays: 10, required: true },
    ],
  },
  {
    starterKey: "customer_discount",
    slug: "customer_discount",
    name: { en: "Customer discount", zh: "客户折扣决策" },
    description: {
      en: "Commercial price concessions and non-standard payment terms with margin check and business outcome tracking.",
      zh: "涉及商业让利与非标准付款条件的折扣决策，包含毛利核验与业务结果追踪。",
    },
    examples: {
      en: ["15% enterprise renewal discount with annual prepayment", "Multi-year volume discount tier"],
      zh: ["年付前提下的 85 折企业续约折扣", "多年期阶梯批量折扣"],
    },
    requiredMaterials: {
      en: ["Quote sheet", "Margin & pricing policy check"],
      zh: ["客户报价表", "毛利与定价政策核验"],
    },
    briefTemplate: {
      en: "## Discount Proposal\n- List price vs. proposed discount:\n- Conditions (prepayment, term, scope):\n- Precedents & margin impact:",
      zh: "## 折扣方案\n- 标价与建议折扣：\n- 附加条件（预付、期限、范围）：\n- 历史先例与毛利影响：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 30,
    executionTargetKind: "approval_template",
    outcomeSteps: [
      { key: "approved", label: { en: "Approved", zh: "已批准" }, order: 1, sourceKind: "flow", required: true },
      { key: "quote_sent", label: { en: "Quote sent", zh: "已发送报价" }, order: 2, sourceKind: "outside_record", expectedLagDays: 2, required: true },
      { key: "accepted_by_customer", label: { en: "Accepted by customer", zh: "客户已确认接受" }, order: 3, sourceKind: "outside_record", expectedLagDays: 7, required: true },
      { key: "contract_signed", label: { en: "Contract signed", zh: "合同已签署" }, order: 4, sourceKind: "outside_record", expectedLagDays: 14, required: true },
      { key: "paid", label: { en: "Paid", zh: "已回款" }, order: 5, sourceKind: "outside_record", expectedLagDays: 30, required: true },
    ],
  },
  {
    starterKey: "hiring",
    slug: "hiring",
    name: { en: "Hiring", zh: "招聘录用决策" },
    description: {
      en: "Headcount approval and candidate offer decisions linking role level, compensation band, and interview feedback.",
      zh: "关联职级、薪酬带宽与面试评估的编制审批及候选人录用决策。",
    },
    examples: {
      en: ["Extend senior engineer offer within L5 band", "Approve replacement headcount for Q2"],
      zh: ["在 L5 带宽内发放高级工程师录用通知", "批准 Q2 补缺招聘编制"],
    },
    requiredMaterials: {
      en: ["Role scorecard & headcount plan", "Compensation band check"],
      zh: ["岗位评分卡与编制计划", "薪酬带宽核验"],
    },
    briefTemplate: {
      en: "## Hiring Decision\n- Role & department:\n- Panel summary & open questions:\n- Compensation & start timeline:",
      zh: "## 招聘录用概要\n- 岗位与部门：\n- 面试评估汇总与待确认项：\n- 薪酬方案与入职时间：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 90,
    executionTargetKind: "task_list",
    outcomeSteps: [
      { key: "offer_extended", label: { en: "Offer extended", zh: "已发放录用通知" }, order: 1, sourceKind: "manual", expectedLagDays: 3, required: true },
      { key: "offer_accepted", label: { en: "Offer accepted", zh: "候选人已接受" }, order: 2, sourceKind: "outside_record", expectedLagDays: 10, required: true },
      { key: "onboarded", label: { en: "Onboarded", zh: "已办理入职" }, order: 3, sourceKind: "outside_record", expectedLagDays: 45, required: true },
    ],
  },
  {
    starterKey: "contract_signature",
    slug: "contract_signature",
    name: { en: "Contract signature", zh: "合同签署决策" },
    description: {
      en: "Authorization to execute binding customer, partner, or vendor agreements after legal and commercial review.",
      zh: "经法务与商务评审后授权签署具有约束力的客户、合作或供应商合同。",
    },
    examples: {
      en: ["Sign Master Services Agreement with liability cap exception", "Execute data processing addendum"],
      zh: ["签署含责任上限例外条款的主服务协议", "签署数据处理附录"],
    },
    requiredMaterials: {
      en: ["Clean contract draft", "Redline / legal review notes"],
      zh: ["合同定稿", "修订对比与法务审核意见"],
    },
    briefTemplate: {
      en: "## Contract Signature\n- Counterparty & value:\n- Non-standard terms & risk posture:\n- Legal sign-off & renewal terms:",
      zh: "## 合同签署概要\n- 签约方与合同金额：\n- 非标条款与风险评估：\n- 法务意见与续约条款：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 30,
    executionTargetKind: "approval_template",
    outcomeSteps: [
      { key: "legal_cleared", label: { en: "Legal cleared", zh: "法务审核通过" }, order: 1, sourceKind: "manual", required: true },
      { key: "countersigned", label: { en: "Countersigned", zh: "双方已签章" }, order: 2, sourceKind: "outside_record", expectedLagDays: 7, required: true },
      { key: "archived", label: { en: "Archived in contract repository", zh: "已归档合同库" }, order: 3, sourceKind: "manual", expectedLagDays: 10, required: true },
    ],
  },
  {
    starterKey: "project_go_no_go",
    slug: "project_go_no_go",
    name: { en: "Project go/no-go", zh: "项目立项与放行决策" },
    description: {
      en: "Stage-gate decisions to launch, continue, pivot, or stop a cross-functional initiative.",
      zh: "用于决定跨部门项目立项、继续推进、调整方向或终止的阶段评审决策。",
    },
    examples: {
      en: ["Approve Q3 launch readiness for Project Alpha", "Pause regional expansion pilot"],
      zh: ["批准 Alpha 项目 Q3 上线放行", "暂停区域试点扩展"],
    },
    requiredMaterials: {
      en: ["Project plan & milestone schedule", "Success criteria & resource commitment"],
      zh: ["项目计划与里程碑排期", "验收标准与资源投入"],
    },
    briefTemplate: {
      en: "## Go / No-Go Gate\n- Goal & expected business outcome:\n- Readiness, risks & staffing:\n- Assumptions & kill criteria:",
      zh: "## 项目立项 / 放行评估\n- 目标与预期业务成果：\n- 就绪度、风险与人力投入：\n- 关键假设与终止条件：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 30,
    executionTargetKind: "task_list",
    outcomeSteps: [
      { key: "kickoff_complete", label: { en: "Kickoff complete", zh: "已完成启动" }, order: 1, sourceKind: "manual", expectedLagDays: 5, required: true },
      { key: "milestone_met", label: { en: "Key milestone achieved", zh: "达成关键里程碑" }, order: 2, sourceKind: "smart_table", expectedLagDays: 30, required: true },
    ],
  },
  {
    starterKey: "policy_exception",
    slug: "policy_exception",
    name: { en: "Policy exception", zh: "政策例外审批" },
    description: {
      en: "Time-bounded or case-specific exceptions to an in-force organizational policy with compensating controls.",
      zh: "针对现行组织政策的限时或个案例外审批，需附带补偿控制措施。",
    },
    examples: {
      en: ["30-day exception to BYOD encryption policy for lab device", "One-off exception to standard payment net terms"],
      zh: ["实验室设备 30 天加密政策例外", "标准账期的一次性例外"],
    },
    requiredMaterials: {
      en: ["Pinned policy version in force", "Compensating control & expiry date"],
      zh: ["现行生效政策版本", "补偿控制措施与有效期"],
    },
    briefTemplate: {
      en: "## Policy Exception\n- Policy & version:\n- Scope (this case only / until date):\n- Compensating controls & expiry:",
      zh: "## 政策例外申请\n- 对应政策与版本：\n- 适用范围（仅限本次 / 截止日期）：\n- 补偿控制措施与失效日期：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 30,
    executionTargetKind: "approval_template",
    outcomeSteps: [
      { key: "granted", label: { en: "Exception granted", zh: "例外已授予" }, order: 1, sourceKind: "flow", required: true },
      { key: "closed_on_expiry", label: { en: "Closed at expiry", zh: "到期已关闭" }, order: 2, sourceKind: "manual", expectedLagDays: 30, required: true },
    ],
  },
  {
    starterKey: "supplier_selection",
    slug: "supplier_selection",
    name: { en: "Supplier selection", zh: "供应商选择决策" },
    description: {
      en: "Side-by-side evaluation and award of a vendor or partner across total cost, security, SLA, and lock-in risk.",
      zh: "围绕总成本、安全合规、SLA 与锁定风险对候选供应商进行横向比选与定标。",
    },
    examples: {
      en: ["Select primary cloud backup provider for EU region", "Choose logistics carrier for peak season"],
      zh: ["选定欧洲区域主云备份服务商", "选定旺季物流承运商"],
    },
    requiredMaterials: {
      en: ["Comparison matrix", "Security & compliance questionnaire"],
      zh: ["供应商比选矩阵", "安全与合规评估问卷"],
    },
    briefTemplate: {
      en: "## Supplier Comparison\n- Shortlisted vendors & total cost:\n- SLA, security & exit cost:\n- Recommendation & risks:",
      zh: "## 供应商比选概要\n- 入围供应商与总成本：\n- SLA、安全与退出成本：\n- 推荐方案与主要风险：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 60,
    executionTargetKind: "flow",
    outcomeSteps: [
      { key: "awarded", label: { en: "Supplier awarded", zh: "已定标通知" }, order: 1, sourceKind: "manual", required: true },
      { key: "onboarded", label: { en: "Supplier onboarded", zh: "供应商已准入上线" }, order: 2, sourceKind: "outside_record", expectedLagDays: 21, required: true },
      { key: "sla_verified", label: { en: "Initial SLA verified", zh: "首期 SLA 已验收" }, order: 3, sourceKind: "outside_record", expectedLagDays: 60, required: true },
    ],
  },
  {
    starterKey: "incident_response",
    slug: "incident_response",
    name: { en: "Incident response", zh: "运维事件处置决策" },
    description: {
      en: "Operational or security containment decisions during active incidents, including failover, rollback, or customer notice.",
      zh: "针对在途运维或安全事件的止损与处置决策，包括切换、回滚与客户通告。",
    },
    examples: {
      en: ["Fail over mail delivery to backup relay", "Trigger emergency stop for automated agent routine"],
      zh: ["将邮件投递切换至备用中继", "对异常自动任务触发紧急熔断"],
    },
    requiredMaterials: {
      en: ["Incident timeline & telemetry", "Blast radius & rollback plan"],
      zh: ["事件时间线与监控指标", "影响面评估与回滚方案"],
    },
    briefTemplate: {
      en: "## Incident Response\n- Customer & service impact:\n- Containment options & rollback path:\n- Follow-up verification:",
      zh: "## 事件处置概要\n- 客户与服务影响面：\n- 止损方案与回滚路径：\n- 后续恢复验证：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 7,
    executionTargetKind: "flow",
    outcomeSteps: [
      { key: "mitigated", label: { en: "Incident mitigated", zh: "故障已缓解" }, order: 1, sourceKind: "outside_record", expectedLagDays: 1, required: true },
      { key: "postmortem_done", label: { en: "Postmortem completed", zh: "已完成复盘" }, order: 2, sourceKind: "manual", expectedLagDays: 7, required: true },
    ],
  },
  {
    starterKey: "ai_release_promotion",
    slug: "ai_release_promotion",
    name: { en: "AI release promotion", zh: "AI 发布晋升决策" },
    description: {
      en: "Promotion of an AI model, prompt, or workflow release from sandbox replay to department rollout or org-wide availability.",
      zh: "将 AI 模型、提示词或流程配置从沙箱回放晋升至部门灰度或全员发布的决策。",
    },
    examples: {
      en: ["Promote invoice triage specialist v2 after replay pass", "Expand department rollout from 10% to 100%"],
      zh: ["沙箱回放通过后晋升发票分拣专员 v2", "将部门灰度范围从 10% 扩大至 100%"],
    },
    requiredMaterials: {
      en: ["Sandbox replay scorecard", "Rollout guardrail thresholds"],
      zh: ["沙箱回放评测报告", "灰度护栏阈值配置"],
    },
    briefTemplate: {
      en: "## AI Release Promotion\n- Release candidate & replay deltas:\n- Guardrails & rollback trigger:\n- Expected process outcome:",
      zh: "## AI 发布晋升概要\n- 候选版本与回放对比结果：\n- 护栏指标与自动回滚触发条件：\n- 预期流程收益：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 14,
    executionTargetKind: "flow",
    outcomeSteps: [
      { key: "promoted", label: { en: "Release promoted", zh: "版本已晋升发布" }, order: 1, sourceKind: "flow", required: true },
      { key: "guardrails_held", label: { en: "Guardrails held across rollout window", zh: "灰度周期内护栏稳定" }, order: 2, sourceKind: "outside_record", expectedLagDays: 14, required: true },
    ],
  },
  {
    starterKey: "aiops_plan",
    slug: "aiops_plan",
    name: { en: "AIOps plan", zh: "AIOps 处置方案决策" },
    description: {
      en: "Approval of an automated AIOps remediation plan, capacity adjustment, or runbook change with deterministic checks.",
      zh: "结合确定性检查结果审批 AIOps 自动修复方案、容量调整或运维手册变更。",
    },
    examples: {
      en: ["Approve certificate rotation runbook execution", "Authorize worker pool scaling plan"],
      zh: ["批准证书自动轮换手册执行", "授权任务队列工作节点扩容方案"],
    },
    requiredMaterials: {
      en: ["Deterministic health check summary", "Runbook dry-run & rollback step"],
      zh: ["确定性健康检查摘要", "运维手册预检与回滚步骤"],
    },
    briefTemplate: {
      en: "## AIOps Remediation Plan\n- Correlated alert & deterministic checks:\n- Proposed runbook actions:\n- Rollback & verification checks:",
      zh: "## AIOps 处置方案\n- 关联告警与确定性检查结果：\n- 拟执行修复步骤：\n- 回滚与验收检查：",
    },
    rationaleRequired: true,
    reviewPeriodDays: 14,
    executionTargetKind: "flow",
    outcomeSteps: [
      { key: "executed", label: { en: "Runbook executed", zh: "处置手册已执行" }, order: 1, sourceKind: "flow", required: true },
      { key: "health_restored", label: { en: "Health checks restored", zh: "健康检查恢复正常" }, order: 2, sourceKind: "outside_record", expectedLagDays: 1, required: true },
    ],
  },
];

const SLUG_PATTERN = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 80);
  if (!cleaned || !SLUG_PATTERN.test(cleaned)) {
    throw new WorkspaceError("invalid_input", "Decision type slug must contain lowercase letters, digits, underscores, or hyphens.");
  }
  return cleaned;
}

function uniqueNonEmpty(items: readonly string[] | undefined): string[] {
  if (!items?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function materializeDecisionType(stored: StoredDecisionType): DecisionTypeView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    slug: stored.slug,
    name: stored.name,
    description: stored.description,
    examples: stored.examples,
    requiredMaterials: stored.requiredMaterials,
    ...(stored.formTemplateId ? { formTemplateId: stored.formTemplateId } : {}),
    ...(stored.briefTemplate ? { briefTemplate: stored.briefTemplate } : {}),
    rationaleRequired: stored.rationaleRequired,
    ...(stored.reviewPeriodDays !== null ? { reviewPeriodDays: stored.reviewPeriodDays } : {}),
    ...(stored.defaultSensitivityLabelId ? { defaultSensitivityLabelId: stored.defaultSensitivityLabelId } : {}),
    ...(stored.retentionRuleId ? { retentionRuleId: stored.retentionRuleId } : {}),
    executionTargetKind: stored.executionTargetKind,
    ...(stored.executionTargetId ? { executionTargetId: stored.executionTargetId } : {}),
    outcomeSteps: stored.outcomeSteps,
    ...(stored.approvalTemplateId ? { approvalTemplateId: stored.approvalTemplateId } : {}),
    ...(stored.starterKey ? { starterKey: stored.starterKey } : {}),
    enabled: stored.enabled,
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
    updatedBy: stored.updatedBy,
  };
}

export interface DecisionTypesServiceOptions {
  repository: ProjectGovernanceRepository;
  events: Events;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  audit?: AuditRepository;
  now?: () => number;
}

export interface DecisionTypesService {
  listTypes(context: ExecutionContext, filter?: { enabledOnly?: boolean; starterOnly?: boolean }): Promise<DecisionTypeView[]>;
  getType(context: ExecutionContext, idOrSlug: string): Promise<DecisionTypeView>;
  findTypeByIdOrSlug(workspaceId: string, idOrSlug: string | null | undefined): Promise<StoredDecisionType | undefined>;
  upsertType(context: ExecutionContext, input: UpsertDecisionTypeInput): Promise<DecisionTypeView>;
  deleteType(context: ExecutionContext, id: string): Promise<{ deleted: true; id: string }>;
  seedStarters(context: ExecutionContext, input?: { locale?: string; overwriteExisting?: boolean }): Promise<{
    created: number;
    updated: number;
    skipped: number;
    types: DecisionTypeView[];
  }>;
  syncApprovalTemplate(context: ExecutionContext, input: ApprovalTemplateDecisionTypeSyncInput): Promise<DecisionTypeView>;
  assertRationaleSatisfied(workspaceId: string, typeId: string | null | undefined, rationale: string | null | undefined): Promise<void>;
  requireManageAccess(context: ExecutionContext, action: string): Promise<void>;
}

export function createDecisionTypesService(options: DecisionTypesServiceOptions): DecisionTypesService {
  const { repository, events, audit } = options;
  const now = options.now ?? Date.now;

  async function requireManageAccess(context: ExecutionContext, action: string): Promise<void> {
    if (context.actor.kind === "system") return;
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", `Delegated callers without administer permission cannot ${action}.`);
    }
    if (context.role === "guest" || (context.actor.kind === "service" && !context.scopes.includes("admin"))) {
      throw new WorkspaceError("forbidden", `Only workspace administrators can ${action}.`);
    }
    if (isUnrestrictedOrgAdmin(context)) return;
    const privs = options.adminPrivileges?.();
    if (privs) {
      if (await privs.isUnrestrictedAdmin(context)) return;
      const scope = await privs.scopeForPrivileges(context, [ADMIN_PROJECT_GOVERNANCE_PRIVILEGE]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError(
      "forbidden",
      `Organization-wide administrator privilege "${ADMIN_PROJECT_GOVERNANCE_PRIVILEGE}" is required to ${action}.`,
    );
  }

  function assertReadableMember(context: ExecutionContext): void {
    if (context.actor.kind === "system") return;
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot read workspace decision types.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot read member decision types.");
    }
  }

  async function findTypeByIdOrSlug(
    workspaceId: string,
    idOrSlug: string | null | undefined,
  ): Promise<StoredDecisionType | undefined> {
    if (!idOrSlug?.trim()) return undefined;
    const key = idOrSlug.trim();
    return (await repository.getType(workspaceId, key)) ?? (await repository.getTypeBySlug(workspaceId, key));
  }

  async function listTypes(
    context: ExecutionContext,
    filter: { enabledOnly?: boolean; starterOnly?: boolean } = {},
  ): Promise<DecisionTypeView[]> {
    assertReadableMember(context);
    const rows = await repository.listTypes(context.workspace, filter);
    return rows.map(materializeDecisionType);
  }

  async function getType(context: ExecutionContext, idOrSlug: string): Promise<DecisionTypeView> {
    assertReadableMember(context);
    const found = await findTypeByIdOrSlug(context.workspace, idOrSlug);
    if (!found) throw new WorkspaceError("not_found", `Decision type "${idOrSlug}" not found.`);
    return materializeDecisionType(found);
  }

  async function upsertType(context: ExecutionContext, input: UpsertDecisionTypeInput): Promise<DecisionTypeView> {
    await requireManageAccess(context, "create or update decision types");
    const slug = normalizeSlug(input.slug);
    const name = input.name.trim();
    if (!name) throw new WorkspaceError("invalid_input", "Decision type name is required.");

    const existingById = input.id ? await repository.getType(context.workspace, input.id.trim()) : undefined;
    const existingBySlug = await repository.getTypeBySlug(context.workspace, slug);
    if (existingById && existingBySlug && existingById.id !== existingBySlug.id) {
      throw new WorkspaceError("conflict", `Another decision type already uses slug "${slug}".`);
    }
    const existing = existingById ?? existingBySlug;
    const at = now();

    const reviewPeriodDays = input.reviewPeriodDays === undefined
      ? (existing?.reviewPeriodDays ?? null)
      : input.reviewPeriodDays === null
        ? null
        : Math.max(0, Math.min(3650, Math.trunc(input.reviewPeriodDays)));

    const executionTargetKind: GovernanceExecutionTargetKind =
      input.executionTargetKind ?? existing?.executionTargetKind ?? "none";

    const outcomeSteps: OutcomeStepDefinition[] = input.outcomeSteps !== undefined
      ? input.outcomeSteps.map((s, idx) => ({
          key: normalizeSlug(s.key),
          label: s.label.trim() || s.key,
          ...(s.description?.trim() ? { description: s.description.trim() } : {}),
          order: Number.isInteger(s.order) && s.order >= 0 ? s.order : idx + 1,
          ...(s.expectedGrade ? { expectedGrade: s.expectedGrade } : {}),
          ...(s.expectedLagDays !== undefined ? { expectedLagDays: Math.max(0, Math.trunc(s.expectedLagDays)) } : {}),
          ...(s.sourceKind ? { sourceKind: s.sourceKind } : {}),
          ...(s.required !== undefined ? { required: Boolean(s.required) } : {}),
        })).sort((a, b) => a.order - b.order)
      : (existing?.outcomeSteps ?? []);

    const record: StoredDecisionType = {
      id: existing?.id ?? (input.id?.trim() || randomUUID()),
      workspaceId: context.workspace,
      slug,
      name,
      description: input.description !== undefined ? input.description.trim() : (existing?.description ?? ""),
      examples: input.examples !== undefined ? uniqueNonEmpty(input.examples) : (existing?.examples ?? []),
      requiredMaterials: input.requiredMaterials !== undefined
        ? uniqueNonEmpty(input.requiredMaterials)
        : (existing?.requiredMaterials ?? []),
      formTemplateId: input.formTemplateId !== undefined
        ? (input.formTemplateId?.trim() || null)
        : (existing?.formTemplateId ?? null),
      briefTemplate: input.briefTemplate !== undefined
        ? (input.briefTemplate?.trim() || null)
        : (existing?.briefTemplate ?? null),
      rationaleRequired: input.rationaleRequired !== undefined
        ? Boolean(input.rationaleRequired)
        : (existing?.rationaleRequired ?? false),
      reviewPeriodDays,
      defaultSensitivityLabelId: input.defaultSensitivityLabelId !== undefined
        ? (input.defaultSensitivityLabelId?.trim() || null)
        : (existing?.defaultSensitivityLabelId ?? null),
      retentionRuleId: input.retentionRuleId !== undefined
        ? (input.retentionRuleId?.trim() || null)
        : (existing?.retentionRuleId ?? null),
      executionTargetKind,
      executionTargetId: input.executionTargetId !== undefined
        ? (input.executionTargetId?.trim() || null)
        : (existing?.executionTargetId ?? null),
      outcomeSteps,
      approvalTemplateId: input.approvalTemplateId !== undefined
        ? (input.approvalTemplateId?.trim() || null)
        : (existing?.approvalTemplateId ?? null),
      starterKey: input.starterKey !== undefined
        ? (input.starterKey?.trim() || null)
        : (existing?.starterKey ?? null),
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      updatedBy: context.actor.id,
    };

    await repository.atomically(async (store) => {
      await store.upsertType(record);
      await events.publish(
        context,
        DECISION_EVENTS.typeUpdated,
        {
          id: record.id,
          slug: record.slug,
          name: record.name,
          change: existing ? "updated" : "created",
          rationaleRequired: record.rationaleRequired,
          ...(record.reviewPeriodDays !== null ? { reviewPeriodDays: record.reviewPeriodDays } : {}),
          ...(record.approvalTemplateId ? { approvalTemplateId: record.approvalTemplateId } : {}),
          enabled: record.enabled,
        },
        { subject: record.id },
      );
    });

    noteAudit(context, {
      resource: { workspace: context.workspace, type: DECISION_TYPE_RESOURCE, id: record.id },
    });

    return materializeDecisionType(record);
  }

  async function deleteType(context: ExecutionContext, id: string): Promise<{ deleted: true; id: string }> {
    await requireManageAccess(context, "delete decision types");
    const existing = await findTypeByIdOrSlug(context.workspace, id);
    if (!existing) throw new WorkspaceError("not_found", `Decision type "${id}" not found.`);

    await repository.atomically(async (store) => {
      await store.deleteType(context.workspace, existing.id);
      await events.publish(
        context,
        DECISION_EVENTS.typeDeleted,
        {
          id: existing.id,
          slug: existing.slug,
        },
        { subject: existing.id },
      );
    });

    noteAudit(context, {
      resource: { workspace: context.workspace, type: DECISION_TYPE_RESOURCE, id: existing.id },
    });

    return { deleted: true, id: existing.id };
  }

  async function seedStarters(
    context: ExecutionContext,
    input: { locale?: string; overwriteExisting?: boolean } = {},
  ): Promise<{ created: number; updated: number; skipped: number; types: DecisionTypeView[] }> {
    await requireManageAccess(context, "seed starter decision types");
    const isZh = typeof input.locale === "string" && input.locale.toLowerCase().startsWith("zh");
    const overwrite = Boolean(input.overwriteExisting);
    const at = now();
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const result: DecisionTypeView[] = [];

    for (const spec of STARTER_DECISION_TYPES) {
      const existing = await repository.getTypeBySlug(context.workspace, spec.slug);
      if (existing && !overwrite) {
        skipped += 1;
        result.push(materializeDecisionType(existing));
        continue;
      }
      const record: StoredDecisionType = {
        id: existing?.id ?? `dtype_${spec.starterKey}`,
        workspaceId: context.workspace,
        slug: spec.slug,
        name: isZh ? spec.name.zh : spec.name.en,
        description: isZh ? spec.description.zh : spec.description.en,
        examples: isZh ? [...spec.examples.zh] : [...spec.examples.en],
        requiredMaterials: isZh ? [...spec.requiredMaterials.zh] : [...spec.requiredMaterials.en],
        formTemplateId: existing?.formTemplateId ?? null,
        briefTemplate: isZh ? spec.briefTemplate.zh : spec.briefTemplate.en,
        rationaleRequired: spec.rationaleRequired,
        reviewPeriodDays: spec.reviewPeriodDays,
        defaultSensitivityLabelId: existing?.defaultSensitivityLabelId ?? null,
        retentionRuleId: existing?.retentionRuleId ?? null,
        executionTargetKind: spec.executionTargetKind,
        executionTargetId: existing?.executionTargetId ?? null,
        outcomeSteps: spec.outcomeSteps.map((step) => ({
          key: step.key,
          label: isZh ? step.label.zh : step.label.en,
          order: step.order,
          ...(step.sourceKind ? { sourceKind: step.sourceKind } : {}),
          ...(step.expectedLagDays !== undefined ? { expectedLagDays: step.expectedLagDays } : {}),
          ...(step.required !== undefined ? { required: step.required } : {}),
        })),
        approvalTemplateId: existing?.approvalTemplateId ?? null,
        starterKey: spec.starterKey,
        enabled: true,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
        updatedBy: context.actor.id,
      };
      await repository.upsertType(record);
      if (existing) updated += 1;
      else created += 1;
      result.push(materializeDecisionType(record));
    }

    if (created > 0 || updated > 0) {
      await events.publish(
        context,
        DECISION_EVENTS.typeUpdated,
        {
          id: "starters",
          slug: "starters",
          name: `Seeded ${created} created, ${updated} updated starter decision types`,
          change: created > 0 ? "created" : "updated",
          rationaleRequired: true,
          enabled: true,
        },
        { subject: "starters" },
      );
    }

    return { created, updated, skipped, types: result };
  }

  /**
   * BP55 approval template publish hook (Z.10, DEC-BP-040):
   * Publishing a BP55 approval template automatically creates or updates its corresponding `decision_type`.
   *
   * Safety invariants:
   * - Never overwrites unrelated org-wide types (e.g., `incident_response`, `aiops_plan`, `"flow"`, or another
   *   approval template's type); disambiguates colliding slugs cleanly.
   * - Never lets a department-scoped approval template hijack an org-wide decision type.
   * - Normalizes non-ASCII/arbitrary template slugs safely with an ASCII fallback so publishing never throws.
   */
  async function syncApprovalTemplate(
    context: ExecutionContext,
    input: ApprovalTemplateDecisionTypeSyncInput,
  ): Promise<DecisionTypeView> {
    const rawSafe = input.slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "")
      .slice(0, 64);
    const idFragment = input.id.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 10) || "tpl";
    const baseSlug = rawSafe && SLUG_PATTERN.test(rawSafe) ? rawSafe : `approval_${idFragment}`;
    const isDepartmentScoped = Boolean(input.scopeDepartmentId && input.scopeDepartmentId.trim().length > 0);

    const byTemplate = await repository.getTypeByApprovalTemplateId(context.workspace, input.id);
    let existing: StoredDecisionType | undefined = byTemplate;
    let resolvedSlug = byTemplate?.slug ?? baseSlug;

    if (!existing) {
      const bySlug = await repository.getTypeBySlug(context.workspace, baseSlug);
      if (bySlug) {
        const mayClaimBySlug =
          !isDepartmentScoped
          && (bySlug.approvalTemplateId === input.id
            || (bySlug.approvalTemplateId === null && bySlug.executionTargetKind === "approval_template"));
        if (mayClaimBySlug) {
          existing = bySlug;
          resolvedSlug = bySlug.slug;
        } else {
          // Disambiguate colliding slug without overwriting unrelated org-wide or other-template types!
          const suffixBase = isDepartmentScoped
            ? `dept_${idFragment}`
            : `approval_${idFragment}`;
          let candidate = `${baseSlug.slice(0, 58)}_${suffixBase}`.slice(0, 80);
          let n = 1;
          while (await repository.getTypeBySlug(context.workspace, candidate)) {
            n += 1;
            candidate = `${baseSlug.slice(0, 52)}_${suffixBase}_${n}`.slice(0, 80);
          }
          resolvedSlug = candidate;
        }
      }
    }

    const at = now();
    const record: StoredDecisionType = {
      id: existing?.id ?? randomUUID(),
      workspaceId: context.workspace,
      slug: resolvedSlug,
      name: input.name.trim() || existing?.name || resolvedSlug,
      description: input.description !== undefined ? input.description.trim() : (existing?.description ?? ""),
      examples: existing?.examples ?? [],
      requiredMaterials: input.requiredMaterials !== undefined
        ? uniqueNonEmpty(input.requiredMaterials)
        : (existing?.requiredMaterials ?? []),
      formTemplateId: input.formTemplateId ?? existing?.formTemplateId ?? null,
      briefTemplate: existing?.briefTemplate ?? null,
      rationaleRequired: existing?.rationaleRequired ?? false,
      reviewPeriodDays: input.reviewPeriodDays !== undefined ? input.reviewPeriodDays : (existing?.reviewPeriodDays ?? 30),
      defaultSensitivityLabelId: existing?.defaultSensitivityLabelId ?? null,
      retentionRuleId: existing?.retentionRuleId ?? null,
      executionTargetKind: "approval_template",
      executionTargetId: input.id,
      outcomeSteps: input.outcomeSteps?.length
        ? input.outcomeSteps
        : (existing?.outcomeSteps?.length
            ? existing.outcomeSteps
            : [{ key: "approved", label: "Approved", order: 1, sourceKind: "flow", required: true }]),
      approvalTemplateId: input.id,
      starterKey: existing?.starterKey ?? null,
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      updatedBy: context.actor.id,
    };

    await repository.upsertType(record);
    await events.publish(
      context,
      DECISION_EVENTS.typeUpdated,
      {
        id: record.id,
        slug: record.slug,
        name: record.name,
        change: existing ? "updated" : "created",
        rationaleRequired: record.rationaleRequired,
        ...(record.reviewPeriodDays !== null ? { reviewPeriodDays: record.reviewPeriodDays } : {}),
        approvalTemplateId: input.id,
        enabled: record.enabled,
      },
      { subject: record.id },
    );

    if (audit) {
      await audit.add({
        id: randomUUID(),
        workspace: context.workspace,
        at,
        actor: context.actor,
        channel: context.channel,
        capability: "projects.type.syncApprovalTemplate",
        outcome: "done",
        requestId: context.requestId,
        operation: {
          service: "projects",
          resource: { workspace: context.workspace, type: DECISION_TYPE_RESOURCE, id: record.id },
        },
      }).catch(() => undefined);
    }

    return materializeDecisionType(record);
  }

  async function assertRationaleSatisfied(
    workspaceId: string,
    typeId: string | null | undefined,
    rationale: string | null | undefined,
  ): Promise<void> {
    if (!typeId) return;
    const type = await findTypeByIdOrSlug(workspaceId, typeId);
    if (!type || !type.rationaleRequired) return;
    if (!rationale || !rationale.trim()) {
      throw new WorkspaceError(
        "invalid_input",
        `Decision type "${type.name}" requires a rationale before finalizing as decided.`,
      );
    }
  }

  return {
    listTypes,
    getType,
    findTypeByIdOrSlug,
    upsertType,
    deleteType,
    seedStarters,
    syncApprovalTemplate,
    assertRationaleSatisfied,
    requireManageAccess,
  };
}
