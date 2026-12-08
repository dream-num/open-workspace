import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { SIMULATED_COMPANY } from "./simulated-company.ts";

/*
 * Enterprise Starter Packs (2026-12-08 Plan Part 0 / Z.10 / Z.16 Policies Drive & M.9 Simulated Company).
 *
 * Ten original, bilingual (English & Simplified Chinese) starter blueprints that administrators can preview,
 * apply selectively by component (departments & org roles, a governed Policies Organization Shared Drive for
 * Policies, Templates & Standards, organization skills, starter approvals, and sample files), and cleanly
 * remove. Every pack is pure data with zero external dependencies.
 */

export const starterPackIds = [
  "blank",
  "small-team",
  "finance",
  "manufacturing",
  "engineering",
  "sales-support",
  "hr-admin",
  "legal-procurement",
  "retail-ops",
  "simulated-company",
] as const;
export type StarterPackId = (typeof starterPackIds)[number];

export const starterPackComponents = [
  "departments",
  "policiesDrive",
  "skills",
  "approvals",
  "samples",
] as const;
export type StarterPackComponent = (typeof starterPackComponents)[number];

export const starterPackStatuses = ["applied", "removed"] as const;
export type StarterPackStatus = (typeof starterPackStatuses)[number];

export interface StarterPackLocalizedText {
  en: string;
  "zh-CN": string;
}

export interface StarterPackDepartment {
  key: string;
  code: string;
  parentKey?: string;
  name: StarterPackLocalizedText;
}

export interface StarterPackOrgRole {
  key: string;
  name: StarterPackLocalizedText;
  description: StarterPackLocalizedText;
  approvalLimit?: { amount: number; currency: string };
}

export interface StarterPackPolicyDoc {
  key: string;
  title: StarterPackLocalizedText;
  summary: StarterPackLocalizedText;
  body: StarterPackLocalizedText;
}

export interface StarterPackPoliciesDrive {
  driveName: StarterPackLocalizedText;
  /** Default access rule: governed Organization Shared Drive (Policies, Templates & Standards), read-only for all active and future members with controlled publishing (Z.16). */
  memberRole: "viewer";
  documents: readonly StarterPackPolicyDoc[];
}

export interface StarterPackSkill {
  key: string;
  name: StarterPackLocalizedText;
  description: StarterPackLocalizedText;
  instructions: StarterPackLocalizedText;
}

export interface StarterPackSample {
  key: string;
  kind: "doc" | "sheet" | "slide";
  title: StarterPackLocalizedText;
  summary: StarterPackLocalizedText;
  body: StarterPackLocalizedText;
}

export interface StarterPackDefinition {
  id: StarterPackId;
  name: StarterPackLocalizedText;
  tagline: StarterPackLocalizedText;
  description: StarterPackLocalizedText;
  audience: StarterPackLocalizedText;
  /** Components selected by default when an administrator picks this pack. */
  defaultComponents: readonly StarterPackComponent[];
  /** Present when this pack links directly to `SIMULATED_COMPANY` (M.9). */
  simulatedCompanyId?: string;
  departments: readonly StarterPackDepartment[];
  orgRoles: readonly StarterPackOrgRole[];
  policiesDrive?: StarterPackPoliciesDrive;
  skills: readonly StarterPackSkill[];
  /** Built-in Discover approval template slugs to publish (from `@open-workspace/core/approvals`). */
  approvals: readonly string[];
  samples: readonly StarterPackSample[];
}

/** Resource ids created when a starter pack is applied, kept so removal only cleans pack-owned items. */
export interface StarterPackAppliedResources {
  departmentIds: string[];
  orgRoleIds: string[];
  policiesDriveId?: string;
  policyFileIds: string[];
  skillIds: string[];
  approvalTemplateIds: string[];
  sampleFileIds: string[];
}

/** Stored state of one starter pack applied to an organization. */
export interface AppliedStarterPack {
  workspace: string;
  packId: StarterPackId;
  status: StarterPackStatus;
  components: StarterPackComponent[];
  resources: StarterPackAppliedResources;
  appliedBy: string;
  appliedAt: number;
  removedAt?: number;
}

export interface StarterPackPreview {
  packId: StarterPackId;
  components: StarterPackComponent[];
  counts: {
    departments: number;
    orgRoles: number;
    policiesDrive: number;
    policyDocs: number;
    skills: number;
    approvals: number;
    samples: number;
  };
  items: {
    departments: string[];
    orgRoles: string[];
    policiesDriveName?: string;
    policyDocs: string[];
    skills: string[];
    approvals: string[];
    samples: string[];
  };
}

const POLICIES_DRIVE_NAME: StarterPackLocalizedText = {
  en: "Policies",
  "zh-CN": "制度与规范",
};

const ALL_COMPONENTS: readonly StarterPackComponent[] = [
  "departments",
  "policiesDrive",
  "skills",
  "approvals",
  "samples",
];

/** The 10 enterprise starter packs shipped with Open Workspace. */
export const STARTER_PACKS: readonly StarterPackDefinition[] = [
  {
    id: "blank",
    name: { en: "Clean Slate", "zh-CN": "空白开始" },
    tagline: {
      en: "Start with an empty workspace and create your own structure.",
      "zh-CN": "从零开始，按需自建部门、制度与模板。",
    },
    description: {
      en: "Applies no departments, drives, skills, approvals, or sample files. Best when migrating an existing directory via SCIM or CSV.",
      "zh-CN": "不创建预置部门、制度库、技能或示例文件，适合已通过 SCIM 或 CSV 导入组织架构的团队。",
    },
    audience: { en: "Custom setups & directory imports", "zh-CN": "自定义架构与已有目录导入" },
    defaultComponents: [],
    departments: [],
    orgRoles: [],
    skills: [],
    approvals: [],
    samples: [],
  },
  {
    id: "small-team",
    name: { en: "Agile Small Team", "zh-CN": "敏捷小团队（10–50 人）" },
    tagline: {
      en: "Lightweight teams, essential approvals, and a shared company handbook.",
      "zh-CN": "精简部门架构、核心审批流与团队共用手册。",
    },
    description: {
      en: "Sets up a flat 4-team structure, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) seeded with an employee handbook and expense rules, weekly execution skills, and core approvals.",
      "zh-CN": "配置 4 个核心职能团队、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，预置员工手册与报销规范）、周报与会议纪要技能以及常用报销与请假审批。",
    },
    audience: { en: "Startups & growing teams (10–50 people)", "zh-CN": "初创公司与 10–50 人成长型团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "product-tech", code: "TECH", name: { en: "Product & Engineering", "zh-CN": "产品与研发" } },
      { key: "growth-sales", code: "GROWTH", name: { en: "Growth & Sales", "zh-CN": "增长与销售" } },
      { key: "ops-finance", code: "OPS", name: { en: "Operations & Finance", "zh-CN": "运营与财务" } },
      { key: "leadership", code: "EXEC", name: { en: "Leadership", "zh-CN": "管理层" } },
    ],
    orgRoles: [
      {
        key: "team-lead",
        name: { en: "Team Lead", "zh-CN": "团队负责人" },
        description: { en: "Approves leave requests and routine team spend.", "zh-CN": "负责团队请假及日常小额费用审批。" },
        approvalLimit: { amount: 2000, currency: "USD" },
      },
      {
        key: "ops-owner",
        name: { en: "Operations Owner", "zh-CN": "运营与财务负责人" },
        description: { en: "Reviews reimbursements, vendor invoices, and office purchases.", "zh-CN": "负责报销复核、供应商结算与日常采购审批。" },
        approvalLimit: { amount: 15000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "team-handbook",
          title: { en: "Team Operating Handbook", "zh-CN": "团队协作与工作手册" },
          summary: {
            en: "Core working hours, async communication norms, and decision ownership.",
            "zh-CN": "核心协同时间、异步沟通规范与事项负责机制。",
          },
          body: {
            en: "# Team Operating Handbook\n\n## Communication Norms\n- Default to written updates in shared spaces before scheduling live meetings.\n- Decisions and action owners are recorded in Drive within 24 hours.\n\n## Time Off & Flexibility\n- Submit planned leave requests at least 3 business days ahead via Approvals.\n- Core collaboration overlap: 10:00–16:00 local team time.",
            "zh-CN": "# 团队协作与工作手册\n\n## 沟通原则\n- 优先通过共享空间和文档进行异步同步，减少不必要的临时会议。\n- 重要决策与行动项需在 24 小时内沉淀至云盘并明确责任人。\n\n## 休假与弹性协作\n- 计划性休假请提前至少 3 个工作日通过审批中心提交。\n- 核心协同时间：工作日 10:00–16:00。",
          },
        },
        {
          key: "simple-expense-guide",
          title: { en: "Team Expense & Purchase Guide", "zh-CN": "团队费用报销与采购指南" },
          summary: {
            en: "Receipt rules, pre-approval thresholds, and monthly reimbursement schedule.",
            "zh-CN": "票据要求、事前审批阈值与月度报销打款周期。",
          },
          body: {
            en: "# Team Expense & Purchase Guide\n\n- Attach itemized receipts for every claim over $25.\n- Software subscriptions or equipment above $500 require prior Team Lead approval.\n- Approved claims submitted before the 25th are settled at month-end.",
            "zh-CN": "# 团队费用报销与采购指南\n\n- 单笔超过 150 元的费用均需附明细发票或合规电子凭证。\n- 超过 3,000 元的软件订阅或设备采购需事前获得团队负责人审批。\n- 每月 25 日前审批完成的报销单于当月底统一结算。",
          },
        },
      ],
    },
    skills: [
      {
        key: "weekly-team-digest",
        name: { en: "Weekly Team Digest", "zh-CN": "团队周报汇总" },
        description: {
          en: "When asked to compile a weekly team progress digest from updates, notes, or chat threads.",
          "zh-CN": "当需要从文档、笔记或群聊消息中整理团队周报时使用。",
        },
        instructions: {
          en: "Compile a concise weekly team digest with four sections: Wins Shipped, In Progress (with owners), Blockers Needing Decisions, and Next Week Priorities. Keep every bullet under 20 words and preserve exact dates and numbers.",
          "zh-CN": "按四个部分整理精炼的团队周报：本周交付成果、进行中事项（注明负责人）、待决策阻塞项、下周重点。每条控制在 30 字以内，完整保留原始日期与数字。",
        },
      },
      {
        key: "decision-memo",
        name: { en: "One-Page Decision Memo", "zh-CN": "一页纸决策备忘录" },
        description: {
          en: "When asked to structure a proposal or trade-off into a clear team decision memo.",
          "zh-CN": "当需要将方案讨论或权衡事项整理为清晰的团队决策备忘录时使用。",
        },
        instructions: {
          en: "Draft a one-page decision memo containing: Context & Goal, Options Considered (table with pros, cons, and effort), Recommended Option, Owner & Target Date, and Open Risks. Avoid filler and state assumptions explicitly.",
          "zh-CN": "起草一页纸决策备忘录，包含：背景与目标、备选方案对比（优势、风险、工作量）、推荐方案、责任人与节点、主要风险。避免空泛表述，明确列出前提假设。",
        },
      },
    ],
    approvals: ["expense-claim", "leave-request", "purchase-request"],
    samples: [
      {
        key: "weekly-okrs",
        kind: "sheet",
        title: { en: "Quarterly Goals & Weekly Check-In", "zh-CN": "季度目标与周度进度表" },
        summary: {
          en: "Track top 3 company objectives, key results, owners, and weekly confidence.",
          "zh-CN": "跟踪团队核心目标、关键结果、责任人与每周信心指数。",
        },
        body: {
          en: "Objective,Key Result,Owner,Status,Target Date\nLaunch v1.0,Reach 50 active pilot teams,Growth Lead,On Track,2026-12-31\nReliability,Keep core API uptime >= 99.9%,Tech Lead,On Track,2026-12-31",
          "zh-CN": "目标,关键结果,负责人,状态,目标日期\n发布 v1.0,完成 50 个活跃试点团队上线,增长负责人,正常推进,2026-12-31\n系统稳定性,核心 API 可用性 >= 99.9%,研发负责人,正常推进,2026-12-31",
        },
      },
    ],
  },
  {
    id: "finance",
    name: { en: "Finance, Expense & Compliance", "zh-CN": "财务、费用与内控合规" },
    tagline: {
      en: "Delegation of authority, travel & expense policies, and audit-ready workflows.",
      "zh-CN": "权责矩阵、差旅报销制度与内控合规审批流。",
    },
    description: {
      en: "Pre-configures FP&A, Accounting, Treasury, and Internal Audit departments, tiered approval-limit roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with T&E and DoA policies, and finance review skills.",
      "zh-CN": "预置财务规划、会计核算、资金与内审部门，配置分级审批额度角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含差旅与授权矩阵制度），以及费用预审与方差分析技能。",
    },
    audience: { en: "Finance teams, controllers & internal audit", "zh-CN": "财务部、费用管控与内控审计团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "fin-root", code: "FIN", name: { en: "Finance", "zh-CN": "财务中心" } },
      { key: "fin-fpa", code: "FPA", parentKey: "fin-root", name: { en: "FP&A & Budgeting", "zh-CN": "财务规划与预算" } },
      { key: "fin-accounting", code: "ACCT", parentKey: "fin-root", name: { en: "Accounting & Close", "zh-CN": "会计核算与关账" } },
      { key: "fin-treasury", code: "TRES", parentKey: "fin-root", name: { en: "Treasury & AP", "zh-CN": "资金与应付管理" } },
      { key: "fin-audit", code: "IAUD", name: { en: "Internal Audit & Controls", "zh-CN": "内审与合规风控" } },
    ],
    orgRoles: [
      {
        key: "cost-center-owner",
        name: { en: "Cost Center Owner", "zh-CN": "成本中心负责人" },
        description: { en: "First-line budget owner for department expense claims and purchases.", "zh-CN": "部门费用报销与常规采购的一线预算审批人。" },
        approvalLimit: { amount: 5000, currency: "USD" },
      },
      {
        key: "finance-controller",
        name: { en: "Finance Controller", "zh-CN": "财务控制总监" },
        description: { en: "Approves policy exceptions, capital spend, and monthly close sign-offs.", "zh-CN": "负责超标费用例外、资本性支出及月度关账复核审批。" },
        approvalLimit: { amount: 50000, currency: "USD" },
      },
      {
        key: "internal-auditor",
        name: { en: "Internal Auditor", "zh-CN": "内控审计专员" },
        description: { en: "Reviews separation-of-duties controls and exception audit trails.", "zh-CN": "负责职责分离审查与内控例外抽查。" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "te-policy",
          title: { en: "Global Travel & Expense Policy", "zh-CN": "企业差旅与费用报销管理制度" },
          summary: {
            en: "Per-diem caps, lodging tiers, receipt thresholds, and duplicate-claim controls.",
            "zh-CN": "差旅住宿分档标准、餐补上限、发票要求及重复报销风控规则。",
          },
          body: {
            en: "# Global Travel & Expense Policy\n\n## Lodging & Meals\n- Standard lodging cap: $250/night (tier-1 cities) and $160/night (standard cities).\n- Daily meal allowance: up to $75/day with itemized receipts.\n\n## Documentation & Escalation\n- Receipts are mandatory for every expense above $25.\n- Claims exceeding $2,000 or lacking pre-approved travel requests route to Finance Controller.",
            "zh-CN": "# 企业差旅与费用报销管理制度\n\n## 住宿与餐饮标准\n- 一线城市住宿上限 800 元/晚，其他城市 500 元/晚。\n- 差旅餐费补贴上限 200 元/天，须提供合规明细发票。\n\n## 票据与升级审批\n- 单笔超过 100 元的报销必须附完整票据及消费明细。\n- 单笔超过 10,000 元或无事前出差申请的报销单自动升级至财务控制总监审批。",
          },
        },
        {
          key: "doa-matrix",
          title: { en: "Delegation of Authority (DoA) Matrix", "zh-CN": "财务审批权责矩阵（DoA）" },
          summary: {
            en: "Monetary approval bands, dual-control rules, and separation-of-duties boundaries.",
            "zh-CN": "分级金额审批权限、双人复核规则与不相容岗位分离要求。",
          },
          body: {
            en: "# Delegation of Authority Matrix\n\n- Up to $5,000: Cost Center Owner approval.\n- $5,001 to $50,000: Cost Center Owner + Finance Controller approval.\n- Above $50,000: Executive Finance Committee sign-off.\n- Separation of Duties: Requesters may never approve their own claims or vendor setup.",
            "zh-CN": "# 财务审批权责矩阵（DoA）\n\n- 30,000 元以内：成本中心负责人审批。\n- 30,001 至 300,000 元：成本中心负责人 + 财务控制总监会签。\n- 300,000 元以上：管理层财务委员会签批。\n- 职责分离：申请人不得审批本人报销单或本人发起的供应商准入申请。",
          },
        },
      ],
    },
    skills: [
      {
        key: "expense-policy-check",
        name: { en: "Expense Policy Pre-Review", "zh-CN": "费用报销制度预审" },
        description: {
          en: "When asked to pre-review an expense claim or receipt against company T&E rules.",
          "zh-CN": "当需要对照企业差旅与报销制度对报销单或票据进行合规预审时使用。",
        },
        instructions: {
          en: "Check each line item against the Travel & Expense Policy: verify receipt presence, lodging/meal caps, category accuracy, and potential duplicate charges. Output a structured checklist marking Pass, Flag, or Escalate with cited policy clauses.",
          "zh-CN": "逐项核对报销明细与差旅报销制度：检查发票完整性、住宿与餐饮上限、费用科目准确性及疑似重复报销。输出结构化预审结论，标注「通过」「需补充」或「升级审批」并引用制度条款。",
        },
      },
      {
        key: "budget-variance-brief",
        name: { en: "Monthly Budget Variance Brief", "zh-CN": "月度预算方差分析简报" },
        description: {
          en: "When asked to explain budget-versus-actual variances from a finance spreadsheet.",
          "zh-CN": "当需要根据财务报表分析预算与实际执行的差异原因时使用。",
        },
        instructions: {
          en: "Summarize budget vs. actual figures by cost center: highlight variances exceeding +/-10%, separate timing differences from structural overspend, preserve exact currency figures, and list 3 concrete actions for the next close.",
          "zh-CN": "按成本中心汇总预算与实际差异：重点标出偏差超过 ±10% 的科目，区分时间性差异与结构性超支，精确保留货币金额，并给出下月关账前的 3 项具体管控建议。",
        },
      },
      {
        key: "close-readiness-summary",
        name: { en: "Month-End Close Checklist Summary", "zh-CN": "月度关账进度摘要" },
        description: {
          en: "When asked to report monthly close readiness, open reconciliations, and accruals.",
          "zh-CN": "当需要汇总月度关账进度、未达账项与预提核对状态时使用。",
        },
        instructions: {
          en: "Produce a close-readiness report grouped into Completed Tasks, Open Reconciliations (with owners and age), Pending Accruals, and Audit Risks. Flag any blocker older than 48 hours.",
          "zh-CN": "按已完成事项、未完成对账（含责任人与挂账天数）、待确认预提、审计风险四个部分输出关账进度摘要，对超过 48 小时的阻塞项重点标红提示。",
        },
      },
    ],
    approvals: ["expense-claim", "business-trip", "purchase-request"],
    samples: [
      {
        key: "monthly-close-tracker",
        kind: "sheet",
        title: { en: "Monthly Close & Reconciliation Tracker", "zh-CN": "月度关账与对账追踪表" },
        summary: {
          en: "Close calendar with ledger tasks, owners, due day (BD+1 to BD+5), and sign-off status.",
          "zh-CN": "涵盖各账务节点、责任人、关账工作日（BD+1 至 BD+5）及复核状态。",
        },
        body: {
          en: "Workday,Task,Owner,Status\nBD+1,AP Subledger Cutoff,Treasury & AP,Ready\nBD+2,Expense Accruals Review,Accounting,Pending\nBD+3,Bank Reconciliations,Treasury & AP,Pending\nBD+5,Controller Sign-Off,Finance Controller,Pending",
          "zh-CN": "工作日,关账任务,责任团队,状态\nBD+1,应付子账截止,资金与应付管理,就绪\nBD+2,费用预提复核,会计核算与关账,待处理\nBD+3,银行余额调节表,资金与应付管理,待处理\nBD+5,财务控制总监签批,财务控制总监,待处理",
        },
      },
    ],
  },
  {
    id: "manufacturing",
    name: { en: "Manufacturing & Supply Chain", "zh-CN": "制造业与供应链管理" },
    tagline: {
      en: "Plant operations, quality assurance, supplier controls, and CAPA documentation.",
      "zh-CN": "生产制造、质量体系、供应链采购与异常纠正闭环。",
    },
    description: {
      en: "Organizes Production, Quality Assurance, Supply Chain, and EHS teams with a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) for safety and quality SOPs, CAPA & supplier-audit skills, and purchase approvals.",
      "zh-CN": "配置生产制造、质量保证、供应链与 EHS 部门架构，建立受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含安全生产与质量异常 SOP）、8D/CAPA 分析与供应商评审技能及采购审批模板。",
    },
    audience: { en: "Factories, hardware makers & supply chain ops", "zh-CN": "制造工厂、硬件研发生产与供应链运营团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "mfg-ops", code: "MFG", name: { en: "Plant Operations", "zh-CN": "生产制造中心" } },
      { key: "mfg-prod", code: "PROD", parentKey: "mfg-ops", name: { en: "Production & Maintenance", "zh-CN": "生产与设备维护" } },
      { key: "mfg-qa", code: "QA", name: { en: "Quality Assurance", "zh-CN": "质量保证部" } },
      { key: "mfg-scm", code: "SCM", name: { en: "Supply Chain & Procurement", "zh-CN": "供应链与采购部" } },
      { key: "mfg-ehs", code: "EHS", name: { en: "EHS & Plant Safety", "zh-CN": "EHS 安全环保部" } },
    ],
    orgRoles: [
      {
        key: "plant-manager",
        name: { en: "Plant Manager", "zh-CN": "工厂厂长" },
        description: { en: "Approves production line maintenance, shift changes, and plant spend.", "zh-CN": "负责产线维护、排班变更及工厂日常采购审批。" },
        approvalLimit: { amount: 20000, currency: "USD" },
      },
      {
        key: "quality-release-lead",
        name: { en: "Quality Release Authority", "zh-CN": "质量放行负责人" },
        description: { en: "Signs off non-conformance dispositions, CAPA closures, and supplier audits.", "zh-CN": "负责不合格品处置、CAPA 闭环与供应商质量审核签批。" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "quality-escalation-sop",
          title: { en: "Non-Conformance & CAPA Escalation SOP", "zh-CN": "不合格品与 CAPA 异常升级规范" },
          summary: {
            en: "Containment SLA, 8D root-cause timelines, and lot-hold release authority.",
            "zh-CN": "现场围堵时效、8D 根因分析周期与批次冻结放行权限。",
          },
          body: {
            en: "# Non-Conformance & CAPA Escalation SOP\n\n- Immediate containment within 4 hours for any critical defect affecting customer safety or shipment.\n- Root-cause analysis (5-Why / 8D) submitted within 5 business days.\n- Only Quality Release Authority may lift a production lot hold.",
            "zh-CN": "# 不合格品与 CAPA 异常升级规范\n\n- 涉及客户安全或重大交付缺陷的异常须在 4 小时内完成现场围堵与批次隔离。\n- 5 个工作日内提交 5-Why / 8D 根本原因分析与纠正措施计划。\n- 批次冻结的解除必须由质量放行负责人书面签批。",
          },
        },
        {
          key: "ehs-safety-rules",
          title: { en: "Shop-Floor EHS & Lockout-Tagout Policy", "zh-CN": "车间 EHS 安全与上锁挂牌制度" },
          summary: {
            en: "Mandatory PPE zones, lockout-tagout verification, and near-miss reporting.",
            "zh-CN": "劳保穿戴区域、设备维保上锁挂牌与未遂事件上报要求。",
          },
          body: {
            en: "# Shop-Floor EHS & Lockout-Tagout Policy\n\n- Zero equipment servicing without physical lockout-tagout verification.\n- Report every safety near-miss within the same shift so corrective checks run before handover.",
            "zh-CN": "# 车间 EHS 安全与上锁挂牌制度\n\n- 严禁在未执行物理上锁挂牌（LOTO）确认的情况下开展设备检维修作业。\n- 所有安全未遂事件须在当班内完成登记，确保交接班前落实排查。",
          },
        },
      ],
    },
    skills: [
      {
        key: "eight-d-capa-draft",
        name: { en: "8D Quality Incident Report", "zh-CN": "8D 质量异常分析报告" },
        description: {
          en: "When asked to draft or review an 8D / CAPA report from shop-floor defect notes.",
          "zh-CN": "当需要根据车间质量缺陷记录起草或审阅 8D / CAPA 报告时使用。",
        },
        instructions: {
          en: "Structure the defect notes into D1 Team, D2 Problem Description (with lot numbers and defect rates), D3 Containment Actions, D4 Root Cause, D5 Permanent Corrective Actions, D6 Verification Plan, D7 Preventive Updates, and D8 Closure Criteria. Flag any missing lot numbers or verification evidence.",
          "zh-CN": "将现场异常记录整理为标准 8D 结构：D1 团队、D2 问题描述（含批次号与不良率）、D3 围堵措施、D4 根本原因、D5 永久纠正措施、D6 效果验证、D7 预防再发、D8 关闭标准。若缺少批次信息或验证证据需明确提示。",
        },
      },
      {
        key: "supplier-scorecard-brief",
        name: { en: "Supplier Delivery & Quality Brief", "zh-CN": "供应商交付与质量评审简报" },
        description: {
          en: "When asked to summarize supplier OTIF delivery, PPM defect rates, and lead-time risks.",
          "zh-CN": "当需要汇总供应商准时交付率（OTIF）、PPM 不良率与交期风险时使用。",
        },
        instructions: {
          en: "Summarize supplier metrics covering On-Time In-Full (OTIF), incoming defect PPM, lead-time drift, and single-source bottlenecks. Rank suppliers needing immediate corrective action plans.",
          "zh-CN": "从准时足额交付率（OTIF）、来料不良率（PPM）、交期波动及单一来源风险四个维度生成供应商评审简报，并按优先级列出需启动整改的供应商清单。",
        },
      },
    ],
    approvals: ["purchase-request", "expense-claim", "business-trip"],
    samples: [
      {
        key: "shift-handover-log",
        kind: "sheet",
        title: { en: "Daily Shift Handover & OEE Log", "zh-CN": "产线交接班与 OEE 日报" },
        summary: {
          en: "Tracks shift output, downtime causes, open quality holds, and safety checks.",
          "zh-CN": "记录班次产量、停机原因、质量冻结批次与安全巡检状态。",
        },
        body: {
          en: "Line,Shift,Target Units,Actual Units,Downtime (min),Open Holds\nLine A,Day,1200,1185,15,None\nLine B,Day,950,910,35,Lot #2026-412 inspection",
          "zh-CN": "产线,班次,目标产量,实际产量,停机(分钟),待处理异常\nA 线,白班,1200,1185,15,无\nB 线,白班,950,910,35,批次 #2026-412 待复检",
        },
      },
    ],
  },
  {
    id: "engineering",
    name: { en: "Software Engineering & Product", "zh-CN": "软件研发与产品交付" },
    tagline: {
      en: "RFC reviews, incident postmortems, security policies, and release checklists.",
      "zh-CN": "技术方案评审、故障复盘、研发安全规范与发布清单。",
    },
    description: {
      en: "Creates Product, Engineering, Infrastructure/SRE, and Security teams, sets up a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) for engineering standards and incident response, and adds RFC, postmortem, and release-note skills.",
      "zh-CN": "预置产品、研发、基础架构/SRE 与安全部门，建立受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含研发安全与应急响应规范），并配备技术 RFC 评审、故障复盘与版本发布说明技能。",
    },
    audience: { en: "Software R&D, SaaS & product organizations", "zh-CN": "软件研发、SaaS 与互联网产品团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "eng-root", code: "ENG", name: { en: "Engineering", "zh-CN": "研发中心" } },
      { key: "eng-platform", code: "PLAT", parentKey: "eng-root", name: { en: "Platform & SRE", "zh-CN": "基础架构与 SRE" } },
      { key: "eng-app", code: "APP", parentKey: "eng-root", name: { en: "Application Engineering", "zh-CN": "应用研发部" } },
      { key: "eng-prod", code: "PM", name: { en: "Product & Design", "zh-CN": "产品与设计部" } },
      { key: "eng-sec", code: "SEC", name: { en: "Security & Privacy", "zh-CN": "安全与隐私合规部" } },
    ],
    orgRoles: [
      {
        key: "eng-manager",
        name: { en: "Engineering Manager", "zh-CN": "研发经理" },
        description: { en: "Approves tooling purchases, training, and team leave.", "zh-CN": "负责研发工具采购、培训费用与团队请假审批。" },
        approvalLimit: { amount: 5000, currency: "USD" },
      },
      {
        key: "security-reviewer",
        name: { en: "Security Reviewer", "zh-CN": "安全评审负责人" },
        description: { en: "Signs off architecture changes handling sensitive data or third-party vendors.", "zh-CN": "负责涉敏架构变更与第三方接入的安全评审。" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "incident-response-policy",
          title: { en: "Production Incident Response Policy", "zh-CN": "生产故障应急响应与复盘制度" },
          summary: {
            en: "Severity definitions (SEV1–SEV3), paging SLA, communication cadence, and blameless postmortems.",
            "zh-CN": "故障定级标准（SEV1–SEV3）、响应时效、通报节奏与无指责复盘要求。",
          },
          body: {
            en: "# Production Incident Response Policy\n\n- SEV1 (customer-wide outage or security event): acknowledge within 15 minutes; status updates every 30 minutes.\n- Blameless postmortem published within 3 business days with owner-assigned preventive actions.\n- Production hotfixes require peer review or immediate post-merge audit.",
            "zh-CN": "# 生产故障应急响应与复盘制度\n\n- SEV1（核心服务中断或安全事件）：15 分钟内响应，每 30 分钟同步一次进展。\n- 故障恢复后 3 个工作日内完成无指责复盘文档，并落实责任人与改进截止日期。\n- 生产热修复须经同行评审或在紧急合入后立即补审。",
          },
        },
        {
          key: "secure-sdlc-guide",
          title: { en: "Secure Development & Secrets Policy", "zh-CN": "安全研发与密钥管理规范" },
          summary: {
            en: "Zero committed secrets, dependency license checks, and data-classification guardrails.",
            "zh-CN": "严禁密钥入库、开源许可证合规检查与数据分级保护规范。",
          },
          body: {
            en: "# Secure Development & Secrets Policy\n\n- Never commit API keys, tokens, or customer data into source control or tickets.\n- New third-party libraries require license verification prior to release.",
            "zh-CN": "# 安全研发与密钥管理规范\n\n- 严禁将 API 密钥、凭据或客户真实数据提交至代码仓库或工单系统。\n- 引入第三方开源依赖须提前通过许可证合规校验。",
          },
        },
      ],
    },
    skills: [
      {
        key: "blameless-postmortem",
        name: { en: "Blameless Incident Postmortem", "zh-CN": "无指责故障复盘报告" },
        description: {
          en: "When asked to write an incident postmortem from timeline logs, chat transcripts, or alert notes.",
          "zh-CN": "当需要根据故障时间线、群聊记录或告警日志起草故障复盘文档时使用。",
        },
        instructions: {
          en: "Write a blameless postmortem with: Customer Impact & Duration, Chronological Timeline (UTC), Root Cause & Contributing Factors, What Went Well, What Went Poorly, and Action Items (owner, priority, target date). Focus on system gaps rather than blaming individuals.",
          "zh-CN": "撰写无指责故障复盘报告，包含：影响范围与持续时长、时间线、根本原因与诱因、做得好的方面、待改进项以及行动计划（明确责任人、优先级与完成时间）。聚焦系统机制改进，不指责个人。",
        },
      },
      {
        key: "rfc-design-review",
        name: { en: "Technical RFC Reviewer", "zh-CN": "技术方案 RFC 审阅助手" },
        description: {
          en: "When asked to review an architecture RFC or engineering design document for gaps and risks.",
          "zh-CN": "当需要对技术架构设计文档或 RFC 进行风险与遗漏检查时使用。",
        },
        instructions: {
          en: "Review the technical proposal across five dimensions: Problem Clarity & Non-Goals, Data Model & Migration Safety, Security & Authorization Boundaries, Failure Modes & Rollback Plan, and Operational Cost. List concrete questions grouped by Blocking vs. Advisory.",
          "zh-CN": "从五个维度评审技术方案：问题定义与非目标、数据模型与迁移安全性、权限与安全边界、故障模式与回滚方案、运维成本。将问题区分为「阻塞项」与「建议项」输出。",
        },
      },
      {
        key: "release-notes-draft",
        name: { en: "Customer Release Notes", "zh-CN": "版本更新说明起草" },
        description: {
          en: "When asked to turn merged pull requests or engineering tickets into clear release notes.",
          "zh-CN": "当需要将研发提交记录或需求单转化为面向用户的版本发布说明时使用。",
        },
        instructions: {
          en: "Group changes into Highlights, Improvements, Fixes, and Breaking/Admin Actions. Write in plain user-facing language explaining customer benefit rather than internal code symbols.",
          "zh-CN": "按核心亮点、体验优化、问题修复、管理员注意事项四类整理版本更新说明，使用面向最终用户的平实语言说明价值，避免直接暴露内部代码符号。",
        },
      },
    ],
    approvals: ["purchase-request", "leave-request", "expense-claim"],
    samples: [
      {
        key: "rfc-template",
        kind: "doc",
        title: { en: "Engineering RFC Template", "zh-CN": "技术方案评审（RFC）模板" },
        summary: {
          en: "Standard architecture design template covering context, options, rollout, and rollback.",
          "zh-CN": "标准研发设计文档模板，覆盖背景、方案对比、灰度上线与回滚预案。",
        },
        body: {
          en: "# RFC: [Title]\n\n## Summary\n## Motivation & Non-Goals\n## Proposed Design\n## Security & Privacy Review\n## Rollout & Rollback Plan",
          "zh-CN": "# RFC：[方案标题]\n\n## 摘要\n## 背景与非目标\n## 方案设计\n## 安全与权限评估\n## 发布与回滚预案",
        },
      },
    ],
  },
  {
    id: "sales-support",
    name: { en: "Sales, CRM & Customer Success", "zh-CN": "销售、CRM 与客户成功" },
    tagline: {
      en: "Pipeline hygiene, discount rules, renewal playbooks, and customer support handoffs.",
      "zh-CN": "商机管理、折扣审批规范、续约手册与客户支持协同。",
    },
    description: {
      en: "Sets up Sales, Solutions Engineering, Customer Success, and Support teams, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with discount and SLA rules, deal-review and escalation skills, and contract/trip approvals.",
      "zh-CN": "建立销售、售前解决方案、客户成功与技术支持部门，预置受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含报价折扣与 SLA 规范）、商机复盘与客户升级响应技能，以及合同与差旅审批。",
    },
    audience: { en: "Revenue, B2B sales & customer support teams", "zh-CN": "B2B 销售、售前及客户成功团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "rev-sales", code: "SALES", name: { en: "Sales", "zh-CN": "销售部" } },
      { key: "rev-se", code: "SE", name: { en: "Solutions Engineering", "zh-CN": "售前解决方案部" } },
      { key: "rev-cs", code: "CS", name: { en: "Customer Success", "zh-CN": "客户成功部" } },
      { key: "rev-support", code: "SUP", name: { en: "Customer Support", "zh-CN": "客户支持部" } },
    ],
    orgRoles: [
      {
        key: "sales-director",
        name: { en: "Sales Director", "zh-CN": "销售总监" },
        description: { en: "Approves non-standard quotes, customer travel, and commercial terms.", "zh-CN": "负责非标报价折扣、客户拜访差旅及商务条款审批。" },
        approvalLimit: { amount: 25000, currency: "USD" },
      },
      {
        key: "deal-desk-owner",
        name: { en: "Deal Desk & Renewal Lead", "zh-CN": "交易支持与续约负责人" },
        description: { en: "Validates order forms, multi-year pricing, and renewal schedules.", "zh-CN": "负责订单合规校验、多年期报价与续约排期审核。" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "discount-approval-policy",
          title: { en: "Pricing & Discount Approval Policy", "zh-CN": "报价与折扣审批管理规范" },
          summary: {
            en: "Standard discount bands, non-standard payment terms, and Deal Desk routing rules.",
            "zh-CN": "标准折扣权限分档、账期特批规则与交易支持路由要求。",
          },
          body: {
            en: "# Pricing & Discount Approval Policy\n\n- 0%–10% discount on annual plans: Account Executive self-service.\n- 11%–20% discount or Net-60 payment terms: Sales Director approval.\n- Above 20% discount or custom SLA clauses: Deal Desk + Legal & Finance contract review.",
            "zh-CN": "# 报价与折扣审批管理规范\n\n- 年付订单 10% 以内折扣：客户经理可按标准报价单执行。\n- 11%–20% 折扣或 60 天账期：须经销售总监审批。\n- 超过 20% 折扣或定制 SLA 条款：须提交交易支持并进入法务与财务合同评审。",
          },
        },
        {
          key: "support-sla-policy",
          title: { en: "Customer Support SLA & Escalation Playbook", "zh-CN": "客户支持 SLA 与升级响应手册" },
          summary: {
            en: "First-response targets by customer tier and handoff rules to Engineering.",
            "zh-CN": "按客户等级划分的首响时效及向研发升级的交接规范。",
          },
          body: {
            en: "# Customer Support SLA & Escalation Playbook\n\n- Enterprise Urgent (P1): 1-hour response, 4-hour status cadence.\n- Every escalation to Engineering must include reproduction steps, affected tenant, and customer impact.",
            "zh-CN": "# 客户支持 SLA 与升级响应手册\n\n- 企业级紧急工单（P1）：1 小时内响应，每 4 小时同步处理进展。\n- 转交研发排查的工单须附复现步骤、受影响客户范围与业务影响说明。",
          },
        },
      ],
    },
    skills: [
      {
        key: "account-qbr-brief",
        name: { en: "Customer QBR & Renewal Brief", "zh-CN": "客户季度复盘（QBR）简报" },
        description: {
          en: "When asked to prepare a quarterly business review or renewal health summary for a customer.",
          "zh-CN": "当需要为客户准备季度业务复盘（QBR）或续约健康度摘要时使用。",
        },
        instructions: {
          en: "Create an account brief covering: Adoption & Value Delivered, Open Support Risks, Executive Stakeholders, Renewal Date & Expansion Opportunities, and 30-Day Action Plan. Cite exact usage metrics and dates from the provided notes.",
          "zh-CN": "生成客户季度复盘简报，包含：产品使用与价值成果、未决支持风险、关键决策人、续约节点与增购机会、未来 30 天行动计划。完整保留源材料中的数据与日期。",
        },
      },
      {
        key: "deal-qualification-review",
        name: { en: "Enterprise Deal Review", "zh-CN": "大客户商机评审摘要" },
        description: {
          en: "When asked to qualify a sales opportunity or summarize discovery call notes.",
          "zh-CN": "当需要根据客户沟通纪要评估商机成熟度或整理赢单策略时使用。",
        },
        instructions: {
          en: "Analyze the opportunity using Pain & Metrics, Economic Buyer, Decision Criteria & Process, Competition, Risks/Gaps, and Next Mutual Action with dates. Explicitly highlight missing qualification evidence.",
          "zh-CN": "从核心痛点与量化指标、预算决策人、评估标准与流程、竞争态势、潜在缺口及下一步双方行动（含日期）六个维度评审商机，明确指出尚未验证的关键信息。",
        },
      },
    ],
    approvals: ["contract-review", "business-trip", "expense-claim"],
    samples: [
      {
        key: "sales-pipeline-sheet",
        kind: "sheet",
        title: { en: "Weekly Revenue Pipeline", "zh-CN": "每周销售商机管道表" },
        summary: {
          en: "Sample B2B opportunity tracker by stage, ARR, close date, and next step.",
          "zh-CN": "按阶段、预计年经常性收入（ARR）、结单日期与下一步计划追踪商机。",
        },
        body: {
          en: "Account,Stage,ARR (USD),Close Date,Owner,Next Step\nAcme Logistics,Proposal,48000,2026-12-20,AE Team,Security review\nBluePeak Health,Negotiation,92000,2026-12-28,Enterprise Sales,Redline MSA",
          "zh-CN": "客户名称,阶段,预计 ARR（美元）,预计结单日,负责人,下一步动作\n恒通物流,方案报价,48000,2026-12-20,销售团队,安全评估答疑\n蓝峰医疗,商务谈判,92000,2026-12-28,大客户销售,法务条款定稿",
        },
      },
    ],
  },
  {
    id: "hr-admin",
    name: { en: "HR & Workplace Operations", "zh-CN": "人力资源与行政运营" },
    tagline: {
      en: "Hiring, onboarding checklists, leave policies, and workplace administration.",
      "zh-CN": "招聘录用、入职引导清单、休假制度与行政运营管理。",
    },
    description: {
      en: "Sets up People Operations, Recruiting, IT Workplace, and Facilities departments, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with leave and onboarding guides, HR drafting skills, and leave/purchase approvals.",
      "zh-CN": "预置人力资源、招聘、办公 IT 与行政设施部门，配置受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含休假与入职指引）、岗位 JD 与绩效沟通起草技能及请假与采购审批。",
    },
    audience: { en: "HR, People Ops & workplace admin teams", "zh-CN": "人力资源、人才发展与行政办公团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "hr-people", code: "HR", name: { en: "People Operations", "zh-CN": "人力资源部" } },
      { key: "hr-recruiting", code: "TA", parentKey: "hr-people", name: { en: "Talent Acquisition", "zh-CN": "招聘与人才引进" } },
      { key: "hr-admin-ops", code: "ADMIN", name: { en: "Workplace & Facilities", "zh-CN": "行政与办公环境" } },
      { key: "hr-it", code: "IT", name: { en: "Workplace IT", "zh-CN": "办公 IT 支持部" } },
    ],
    orgRoles: [
      {
        key: "hrbp",
        name: { en: "HR Business Partner", "zh-CN": "人力资源业务伙伴（HRBP）" },
        description: { en: "Reviews employee lifecycle requests, extended leave, and onboarding exceptions.", "zh-CN": "负责员工入转调离、特殊休假与入职例外审批。" },
      },
      {
        key: "workplace-admin-lead",
        name: { en: "Workplace Operations Lead", "zh-CN": "行政与设备负责人" },
        description: { en: "Approves office supplies, IT hardware provisioning, and facilities requests.", "zh-CN": "负责办公物资、IT 设备领用与行政采购审批。" },
        approvalLimit: { amount: 10000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "leave-attendance-policy",
          title: { en: "Leave, Holidays & Attendance Policy", "zh-CN": "员工休假与考勤管理制度" },
          summary: {
            en: "Annual leave accrual, sick leave notice, parental leave, and approval notice periods.",
            "zh-CN": "年假额度、病假报备、育儿假及请假提前审批规范。",
          },
          body: {
            en: "# Leave, Holidays & Attendance Policy\n\n- Planned annual leave of 1–3 days: submit at least 3 business days ahead.\n- Planned leave of 4+ days: submit at least 10 business days ahead with handover owner listed.\n- Sick leave: notify your manager on the same morning and log in Approvals upon return.",
            "zh-CN": "# 员工休假与考勤管理制度\n\n- 1–3 天计划年假：至少提前 3 个工作日提交审批。\n- 4 天及以上连续休假：至少提前 10 个工作日提交，并注明工作交接人。\n- 病假须于当日上午通知直属主管，并于返岗后补交审批记录。",
          },
        },
        {
          key: "onboarding-checklist-policy",
          title: { en: "New Hire 30-60-90 Onboarding Guide", "zh-CN": "新员工 30-60-90 天入职引导规范" },
          summary: {
            en: "Day-1 account activation, IT equipment handover, buddy assignment, and milestone check-ins.",
            "zh-CN": "首日账号激活、设备发放、导师结对与阶段回顾机制。",
          },
          body: {
            en: "# New Hire 30-60-90 Onboarding Guide\n\n- Day 1: Activate workspace account, complete profile, meet onboarding buddy, and read Policies Drive.\n- Day 30: Complete role onboarding checklist and first manager feedback sync.\n- Day 90: Confirm probation goals and career development plan.",
            "zh-CN": "# 新员工 30-60-90 天入职引导规范\n\n- 第 1 天：完成账号激活与个人资料完善，认识入职导师并阅读制度库核心规范。\n- 第 30 天：完成岗位基础任务清单与首次主管沟通。\n- 第 90 天：完成试用期目标评估与成长计划确认。",
          },
        },
      ],
    },
    skills: [
      {
        key: "job-description-writer",
        name: { en: "Inclusive Job Description", "zh-CN": "岗位职责描述（JD）起草" },
        description: {
          en: "When asked to draft or refine a job description from hiring manager notes.",
          "zh-CN": "当需要根据用人部门需求起草或优化岗位招聘描述（JD）时使用。",
        },
        instructions: {
          en: "Draft a clear, bias-free job description with: Role Mission, Key Outcomes in the First 6 Months, Core Requirements (strictly essential skills), Nice-to-Have Skills, and Team Context. Keep language direct and avoid unnecessary jargon.",
          "zh-CN": "起草清晰、客观且无偏见的岗位描述，包含：岗位使命、入职前 6 个月核心产出、必备条件（仅列真正必需项）、加分项及团队背景，表述简洁务实。",
        },
      },
      {
        key: "onboarding-plan-builder",
        name: { en: "New Hire 30-60-90 Plan", "zh-CN": "新员工入职计划生成" },
        description: {
          en: "When asked to create a tailored 30-60-90 day onboarding plan for a new team member.",
          "zh-CN": "当需要为新入职成员定制 30-60-90 天融入与交付计划时使用。",
        },
        instructions: {
          en: "Build a structured 30-60-90 day onboarding plan listing key people to meet, policies/docs to read, measurable first milestones, and manager check-in dates.",
          "zh-CN": "制定结构化的 30-60-90 天新员工入职计划，列出需拜访的关键协作者、必读制度文档、可衡量的首月/三月里程碑及主管定期回顾节点。",
        },
      },
    ],
    approvals: ["leave-request", "purchase-request", "expense-claim"],
    samples: [
      {
        key: "onboarding-tracker",
        kind: "sheet",
        title: { en: "New Hire Onboarding Tracker", "zh-CN": "新员工入职进度追踪表" },
        summary: {
          en: "Tracks start dates, equipment readiness, account activation, and buddy assignment.",
          "zh-CN": "跟踪入职日期、设备准备、账号激活状态与导师分配。",
        },
        body: {
          en: "Cohort,Department,Equipment Ready,Activation Issued,Buddy Assigned\nDecember Wave 1,Engineering,Yes,Yes,Yes\nDecember Wave 2,Sales,In Progress,Pending,Yes",
          "zh-CN": "入职批次,部门,设备就绪,激活码已发,已分配导师\n12 月第一批,研发部,已完成,已发放,已分配\n12 月第二批,销售部,准备中,待发放,已分配",
        },
      },
    ],
  },
  {
    id: "legal-procurement",
    name: { en: "Legal, Compliance & Procurement", "zh-CN": "法务、合规与采购招采" },
    tagline: {
      en: "Contract redlining, vendor risk checks, and procurement approval gates.",
      "zh-CN": "合同审查红线、供应商风控评估与采购审批闭环。",
    },
    description: {
      en: "Creates Legal, Compliance & Privacy, and Strategic Procurement departments, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with contract and vendor-intake rules, clause-review & RFP comparison skills, and contract/purchase approvals.",
      "zh-CN": "配置法务、合规隐私与战略采购部门，建立受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含合同审查红线与供应商准入规范），配备条款风控摘要与招采比价技能及合同与采购审批流。",
    },
    audience: { en: "Legal counsel, procurement & GRC teams", "zh-CN": "法务合规、招采与内控治理团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "leg-legal", code: "LEGAL", name: { en: "Legal Counsel", "zh-CN": "法务部" } },
      { key: "leg-compliance", code: "COMP", name: { en: "Compliance & Privacy", "zh-CN": "合规与数据隐私部" } },
      { key: "leg-proc", code: "PROC", name: { en: "Strategic Procurement", "zh-CN": "战略采购部" } },
    ],
    orgRoles: [
      {
        key: "legal-counsel",
        name: { en: "Legal Counsel", "zh-CN": "法务顾问" },
        description: { en: "Reviews custom contract liability, IP, and data-processing addenda.", "zh-CN": "负责非标合同责任条款、知识产权与数据处理协议审核。" },
      },
      {
        key: "procurement-lead",
        name: { en: "Procurement Lead", "zh-CN": "采购审批负责人" },
        description: { en: "Approves vendor onboarding, competitive bids, and purchase requisitions.", "zh-CN": "负责供应商准入、招采比价及采购申请审批。" },
        approvalLimit: { amount: 30000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "contract-playbook",
          title: { en: "Commercial Contract Review Playbook", "zh-CN": "商务合同审查与红线指引" },
          summary: {
            en: "Standard liability caps, governing law fallbacks, and when Legal sign-off is required.",
            "zh-CN": "责任上限标准、适用法律备选口径及须法务必审情形。",
          },
          body: {
            en: "# Commercial Contract Review Playbook\n\n- Standard liability cap: 12 months of fees paid.\n- Unlimited indemnity, non-standard IP ownership, or contracts >= $50,000 require Legal Counsel approval.\n- Any vendor handling personal data must execute the Data Processing Addendum (DPA).",
            "zh-CN": "# 商务合同审查与红线指引\n\n- 标准违约与赔偿责任上限：不超过 12 个月合同费用。\n- 涉及无限连带赔偿、非标知识产权归属或合同金额 >= 30 万元的协议须经法务顾问必审。\n- 凡涉及处理员工或客户个人数据的供应商，必须签署数据处理附录（DPA）。",
          },
        },
        {
          key: "vendor-sourcing-policy",
          title: { en: "Vendor Onboarding & Competitive Bidding Policy", "zh-CN": "供应商准入与比价采购规范" },
          summary: {
            en: "Three-quote threshold, conflict-of-interest disclosure, and annual vendor review.",
            "zh-CN": "三家比价阈值、利益冲突声明与年度供应商复评机制。",
          },
          body: {
            en: "# Vendor Onboarding & Competitive Bidding Policy\n\n- Purchases >= $10,000 require at least three comparable vendor quotes unless a sole-source justification is approved.\n- All new vendors complete tax, sanctions, and security checks prior to contract signature.",
            "zh-CN": "# 供应商准入与比价采购规范\n\n- 单次采购金额 >= 50,000 元原则上须提供不少于三家比价方案，单一来源采购须提交书面说明并获批。\n- 新供应商签约前须完成资质、税务及信息安全准入核查。",
          },
        },
      ],
    },
    skills: [
      {
        key: "contract-risk-summary",
        name: { en: "Contract Clause Risk Summary", "zh-CN": "合同条款风险摘要" },
        description: {
          en: "When asked to summarize key obligations and red-flag clauses in a draft contract.",
          "zh-CN": "当需要提炼合同草案的核心义务与风险条款时使用。",
        },
        instructions: {
          en: "Extract a structured contract review table covering: Term & Auto-Renewal, Payment Terms, Liability Cap & Indemnity, IP Ownership, Data Privacy / DPA, and Termination Rights. Flag deviations from the Commercial Contract Review Playbook and note that final sign-off belongs to Legal Counsel.",
          "zh-CN": "提取结构化合同审查表，涵盖：期限与自动续约、付款条款、责任上限与赔偿、知识产权归属、数据隐私与 DPA、解除条件。标出偏离公司合同审查红线的条款，并注明最终法律意见以法务顾问为准。",
        },
      },
      {
        key: "rfp-vendor-matrix",
        name: { en: "Vendor Quote Comparison Matrix", "zh-CN": "供应商比价评估矩阵" },
        description: {
          en: "When asked to compare competing vendor quotes or RFP responses side by side.",
          "zh-CN": "当需要横向对比多家供应商报价或招采标书时使用。",
        },
        instructions: {
          en: "Build a side-by-side comparison table across Total 3-Year Cost, Implementation Timeline, Functional Fit, Security/Compliance Posture, and Contract Exceptions. Highlight hidden fees and open questions for vendor negotiation.",
          "zh-CN": "从三年总拥有成本、交付周期、功能匹配度、安全合规资质与商务偏离项五个维度构建供应商对比矩阵，重点提示隐藏费用与谈判追问清单。",
        },
      },
    ],
    approvals: ["contract-review", "purchase-request", "expense-claim"],
    samples: [
      {
        key: "vendor-register",
        kind: "sheet",
        title: { en: "Approved Vendor & Renewal Register", "zh-CN": "合格供应商与合同续期台账" },
        summary: {
          en: "Tracks active vendors, contract value, renewal notice window, and DPA status.",
          "zh-CN": "维护供应商清单、合同金额、续约通知截止日及数据协议状态。",
        },
        body: {
          en: "Vendor,Category,Annual Value (USD),Renewal Notice Date,DPA Signed,Owner\nCloudInfra Corp,Infrastructure,36000,2026-11-15,Yes,Procurement\nShieldSec Labs,Security Audit,18000,2027-01-10,Yes,Compliance",
          "zh-CN": "供应商,品类,年度金额（美元）,续约通知截止日,已签 DPA,负责人\n云基建科技,基础设施,36000,2026-11-15,是,战略采购部\n盾安实验室,安全审计,18000,2027-01-10,是,合规与数据隐私部",
        },
      },
    ],
  },
  {
    id: "retail-ops",
    name: { en: "Retail, E-Commerce & Store Ops", "zh-CN": "零售、电商与门店运营" },
    tagline: {
      en: "Store SOPs, promotion readiness, inventory checks, and field approvals.",
      "zh-CN": "门店标准作业、大促筹备、库存巡检与一线费用审批。",
    },
    description: {
      en: "Organizes Merchandising, E-Commerce, Regional Store Operations, and Fulfillment teams with a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) for store SOPs and promo rules, campaign & store-audit skills, and store approvals.",
      "zh-CN": "配置商品企划、电商运营、区域门店与履约物流部门，预置受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含门店营运与大促规则）、门店巡检汇总与活动复盘技能及报销与请假审批。",
    },
    audience: { en: "Retail chains, DTC brands & omnichannel operators", "zh-CN": "连锁零售、电商与全渠道门店运营团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "ret-stores", code: "STORES", name: { en: "Store Operations", "zh-CN": "门店运营部" } },
      { key: "ret-ecom", code: "ECOM", name: { en: "E-Commerce & Digital", "zh-CN": "电商与数字营销部" } },
      { key: "ret-merch", code: "MERCH", name: { en: "Merchandising & Inventory", "zh-CN": "商品企划与库存部" } },
      { key: "ret-fulfill", code: "LOGI", name: { en: "Fulfillment & Logistics", "zh-CN": "仓储与履约物流部" } },
    ],
    orgRoles: [
      {
        key: "regional-manager",
        name: { en: "Regional Store Manager", "zh-CN": "区域督导经理" },
        description: { en: "Approves store maintenance spend, shift swaps, and regional travel.", "zh-CN": "负责门店应急维修、排班调休及区域巡店差旅审批。" },
        approvalLimit: { amount: 5000, currency: "USD" },
      },
      {
        key: "merch-controller",
        name: { en: "Merchandising Controller", "zh-CN": "商品与促销审批人" },
        description: { en: "Approves promotional markdowns, restock orders, and supplier credits.", "zh-CN": "负责大促折扣方案、紧急补货及供应商返利确认。" },
        approvalLimit: { amount: 25000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "store-opening-sop",
          title: { en: "Store Opening, Cash & Inventory SOP", "zh-CN": "门店开闭店、收银与盘点规范" },
          summary: {
            en: "Daily POS reconciliation, shrinkage reporting, and visual merchandising checks.",
            "zh-CN": "每日收银日结、损耗上报流程与陈列巡检标准。",
          },
          body: {
            en: "# Store Opening, Cash & Inventory SOP\n\n- Complete POS cash-drawer reconciliation at every shift close and upload variances above $20.\n- Cycle-count top 50 SKU items every Monday before store opening.",
            "zh-CN": "# 门店开闭店、收银与盘点规范\n\n- 每日闭店完成 POS 收银日结，长短款超过 100 元须当日上报说明。\n- 每周一营业前完成 Top 50 动销 SKU 循环盘点。",
          },
        },
        {
          key: "promo-campaign-rules",
          title: { en: "Promotion Launch & Price Integrity Policy", "zh-CN": "大促活动上线与价格合规规范" },
          summary: {
            en: "Pre-launch price verification, stock buffer checks, and customer-service FAQ sign-off.",
            "zh-CN": "大促价格核验、安全库存锁定与客服话术同步机制。",
          },
          body: {
            en: "# Promotion Launch & Price Integrity Policy\n\n- Lock campaign pricing and SKU stock buffers 48 hours prior to launch.\n- Publish customer-service return and coupon rules to all stores before promo start.",
            "zh-CN": "# 大促活动上线与价格合规规范\n\n- 活动上线前 48 小时完成价格校验与安全库存锁定。\n- 大促开始前须向全部门店与客服同步退换货与优惠券使用规则。",
          },
        },
      ],
    },
    skills: [
      {
        key: "promo-post-review",
        name: { en: "Campaign Performance Recap", "zh-CN": "大促活动复盘简报" },
        description: {
          en: "When asked to analyze retail or e-commerce promotion results across channels and SKUs.",
          "zh-CN": "当需要复盘线上线下大促活动销售、转化与库存表现时使用。",
        },
        instructions: {
          en: "Summarize campaign performance by GMV vs. target, conversion rate, gross margin impact, top/bottom SKUs, stockouts, and fulfillment SLA. End with 3 concrete adjustments for the next campaign.",
          "zh-CN": "按 GMV 达成率、转化率、毛利影响、畅滞销 SKU、缺货情况与履约时效总结大促表现，并给出下一场活动的 3 条具体优化建议。",
        },
      },
      {
        key: "store-audit-digest",
        name: { en: "Regional Store Audit Digest", "zh-CN": "区域巡店问题汇总" },
        description: {
          en: "When asked to summarize multi-store inspection notes into prioritized follow-ups.",
          "zh-CN": "当需要将多家门店巡检记录整理为分级整改清单时使用。",
        },
        instructions: {
          en: "Aggregate store inspection notes into Safety/Compliance Issues (fix within 24h), Inventory & Merchandising Gaps, and Best Practices worth replicating across regions.",
          "zh-CN": "将门店巡检记录归纳为安全与合规红线项（24 小时整改）、库存与陈列改进项以及值得跨区推广的优秀门店做法。",
        },
      },
    ],
    approvals: ["expense-claim", "purchase-request", "leave-request"],
    samples: [
      {
        key: "promo-readiness-checklist",
        kind: "sheet",
        title: { en: "Seasonal Campaign Readiness Tracker", "zh-CN": "季节大促筹备检查表" },
        summary: {
          en: "Cross-functional launch tracker for merchandising, e-commerce, stores, and fulfillment.",
          "zh-CN": "涵盖商品、电商、门店与仓储履约的大促上线前联调清单。",
        },
        body: {
          en: "Milestone,Team,Due Date,Status\nSKU Pricing Freeze,Merchandising,T-5 Days,Done\nStore Signage Delivery,Store Operations,T-3 Days,In Progress\nCarrier Capacity Confirmed,Fulfillment,T-2 Days,Pending",
          "zh-CN": "检查项,责任部门,截止节点,状态\nSKU 价格锁定,商品企划与库存部,上线前 5 天,已完成\n门店物料到店,门店运营部,上线前 3 天,进行中\n物流运力确认,仓储与履约物流部,上线前 2 天,待确认",
        },
      },
    ],
  },
  {
    id: "simulated-company",
    name: { en: "Northstar Meridian Full Demo", "zh-CN": "北辰经纬全功能模拟企业" },
    tagline: {
      en: "Complete cross-department sandbox linked to the deterministic Northstar dataset (M.9).",
      "zh-CN": "关联 M.9 确定性模拟企业数据集的跨部门完整演示环境。",
    },
    description: {
      en: "Provisions Northstar Meridian Co. (Sales, Finance, Engineering, HR), functional roles with DoA limits, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) seeded with travel/pricing/contract playbooks, end-to-end demo skills, approvals, and sample files.",
      "zh-CN": "一键部署「北辰经纬科技」模拟企业（销售、财务、研发、人力资源），配置分级权责角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含差旅与合同手册）、全流程 AI 技能、报销与合同审批及示例业务文件。",
    },
    audience: { en: "Product demos, training & AI evaluation sandboxes", "zh-CN": "产品演示、团队培训与 AI 评测沙箱" },
    defaultComponents: ALL_COMPONENTS,
    simulatedCompanyId: SIMULATED_COMPANY.id,
    departments: SIMULATED_COMPANY.departments.map((dept) => ({
      key: dept.id,
      code: dept.code,
      name: { en: dept.name.en, "zh-CN": dept.name["zh-CN"] },
    })),
    orgRoles: SIMULATED_COMPANY.orgRoles.map((role) => ({
      key: role.id,
      name: { en: role.name.en, "zh-CN": role.name["zh-CN"] },
      description: {
        en: role.approvalLimitUsd !== undefined
          ? `Northstar Meridian functional role with approval authority up to $${role.approvalLimitUsd.toLocaleString("en-US")}.`
          : `Northstar Meridian functional reviewer role (${role.name.en}).`,
        "zh-CN": role.approvalLimitUsd !== undefined
          ? `北辰经纬职能审批角色，审批额度上限 ${role.approvalLimitUsd.toLocaleString("en-US")} 美元。`
          : `北辰经纬职能评审角色（${role.name["zh-CN"]}）。`,
      },
      ...(role.approvalLimitUsd !== undefined
        ? { approvalLimit: { amount: role.approvalLimitUsd, currency: "USD" } }
        : {}),
    })),
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "sim-doc-travel-policy",
          title: { en: "Global Travel & Expense Policy", "zh-CN": "差旅与费用报销制度" },
          summary: {
            en: "Receipts required over $25; lodging cap $250/night; expenses over $2,000 require Finance Partner approval.",
            "zh-CN": "单笔超过 25 美元需附发票；住宿上限 250 美元/晚；超过 2,000 美元需财务审批。",
          },
          body: {
            en: "# Northstar Meridian Travel & Expense Policy\n\n- Receipts required for every expense above $25.\n- Standard lodging cap: $250/night.\n- Claims above $2,000 escalate to Finance Partner.\n- Duplicate receipts are automatically flagged during pre-review.",
            "zh-CN": "# 北辰经纬差旅与费用报销制度\n\n- 单笔超过 25 美元须提供合规发票。\n- 标准住宿上限 250 美元/晚。\n- 超过 2,000 美元的报销单须升级至财务合作伙伴审批。\n- 预审阶段自动核查重复票据。",
          },
        },
        {
          key: "sim-doc-msa-playbook",
          title: { en: "Contract Review Routing Playbook", "zh-CN": "合同审查路由手册" },
          summary: {
            en: "Standard NDAs route to Sales Ops; contracts above $50,000 or with custom liability clauses route to Legal and Finance.",
            "zh-CN": "标准保密协议由销售运营处理；超过 50,000 美元或含定制赔偿条款的合同路由至法务与财务。",
          },
          body: {
            en: "# Contract Review Routing Playbook\n\n- Standard mutual NDAs without redlines route directly to Sales Ops.\n- Contracts >= $50,000 or containing custom indemnity/liability clauses route to Legal Counsel and Finance Partner.",
            "zh-CN": "# 合同审查路由手册\n\n- 无修改的标准保密协议（NDA）由销售运营直接处理。\n- 合同金额 >= 50,000 美元或含定制赔偿/责任条款的协议须路由至法务顾问与财务合作伙伴会签。",
          },
        },
      ],
    },
    skills: [
      {
        key: "northstar-expense-prereview",
        name: { en: "Northstar Expense Pre-Review", "zh-CN": "北辰费用报销预审" },
        description: {
          en: "When asked to pre-review a Northstar Meridian expense claim against company T&E limits.",
          "zh-CN": "当需要对照北辰经纬差旅制度对费用报销单进行预审时使用。",
        },
        instructions: {
          en: "Evaluate the expense claim against Northstar Meridian policy: receipt required > $25, hotel cap $250/night, escalate > $2,000 to Finance Partner, and flag duplicate receipts. Output decision (approve, flag, or escalate) with clear rationale.",
          "zh-CN": "对照北辰经纬报销制度审查申请：单笔 > 25 美元须附票据、住宿上限 250 美元/晚、> 2,000 美元升级至财务合作伙伴，并排查重复票据。给出「通过 / 标记 / 升级」结论及依据。",
        },
      },
      {
        key: "northstar-contract-router",
        name: { en: "Northstar Contract Triage", "zh-CN": "北辰合同智能路由" },
        description: {
          en: "When asked to classify and route a customer contract according to Northstar Meridian policy.",
          "zh-CN": "当需要根据北辰经纬合同手册对客户合同进行分级与审批路由时使用。",
        },
        instructions: {
          en: "Inspect contract type, total contract value, and indemnity/liability redlines. Route standard NDAs to Sales Ops; route custom indemnity or deals >= $50,000 to Legal Counsel and Finance Partner.",
          "zh-CN": "识别合同类型、总金额及赔偿/责任修订条款：标准 NDA 路由至销售运营；含定制赔偿条款或金额 >= 50,000 美元的合同路由至法务顾问与财务合作伙伴。",
        },
      },
      {
        key: "northstar-weekly-exec-brief",
        name: { en: "Northstar Executive Monday Brief", "zh-CN": "北辰周一高管简报" },
        description: {
          en: "When asked to produce the Monday leadership brief combining Sales pipeline and Finance approvals.",
          "zh-CN": "当需要汇总销售管道与财务审批动态生成周一管理层简报时使用。",
        },
        instructions: {
          en: "Synthesize Sales pipeline totals, renewal risks, and pending Finance/Legal approvals into a 1-page Monday leadership brief with explicit owners and dates.",
          "zh-CN": "汇总销售管道总额、续约风险及待批财务与法务事项，输出一页纸周一管理层简报，注明责任人与关键时间节点。",
        },
      },
    ],
    approvals: SIMULATED_COMPANY.approvals.map((item) => item.slug),
    samples: [
      {
        key: "sim-doc-sales-report",
        kind: "sheet",
        title: { en: "Weekly Sales Pipeline", "zh-CN": "每周销售管道报表" },
        summary: {
          en: "Consolidated weekly regional deals, renewal dates, and forecasted ARR.",
          "zh-CN": "按区域汇总的每周商机、续约日期及预计 ARR。",
        },
        body: {
          en: "Account,Region,Seats,Price/Seat,Effective Date,Status\nGlobex Corp,NA,250,55,2026-10-01,Renewal Review\nInitech Systems,EMEA,120,55,2026-11-01,Proposal Sent",
          "zh-CN": "客户名称,区域,席位数,单价/席,生效日期,状态\nGlobex Corp,北美,250,55,2026-10-01,续约评审中\nInitech Systems,欧洲,120,55,2026-11-01,方案已发送",
        },
      },
      {
        key: "sim-doc-pricing-policy",
        kind: "doc",
        title: { en: "Enterprise Seat Price Policy", "zh-CN": "企业席位定价政策" },
        summary: {
          en: "Enterprise pricing was $40/seat/month through 30 September 2026 and changed to $55/seat/month effective 1 October 2026.",
          "zh-CN": "2026 年 9 月 30 日前企业版单价为 40 美元/席/月，自 2026 年 10 月 1 日起调整为 55 美元/席/月。",
        },
        body: {
          en: "# Enterprise Seat Price Policy\n\n- Through 30 September 2026: $40/seat/month.\n- Effective 1 October 2026: $55/seat/month for new orders and renewals.",
          "zh-CN": "# 企业席位定价政策\n\n- 2026 年 9 月 30 日及之前：40 美元/席/月。\n- 自 2026 年 10 月 1 日起：新签及续约统一调整为 55 美元/席/月。",
        },
      },
    ],
  },
];

const PACKS_BY_ID = new Map<string, StarterPackDefinition>(STARTER_PACKS.map((pack) => [pack.id, pack]));

/** Looks up a starter pack definition by id. */
export function starterPackById(id: string): StarterPackDefinition | undefined {
  return PACKS_BY_ID.get(id);
}

/** Resolves a localized starter pack text entry for a BCP 47 locale tag, falling back to English. */
export function localizeStarterPackText(text: StarterPackLocalizedText, locale?: string): string {
  if (locale && locale.toLowerCase().startsWith("zh")) return text["zh-CN"];
  return text.en;
}

/** Computes a deterministic dry-run preview of what applying `pack` with `components` will create. */
export function previewStarterPack(
  pack: StarterPackDefinition,
  components: readonly StarterPackComponent[] = pack.defaultComponents,
  locale?: string,
): StarterPackPreview {
  const chosen = starterPackComponents.filter((component) => components.includes(component));
  const includeDepartments = chosen.includes("departments");
  const includePolicies = chosen.includes("policiesDrive") && Boolean(pack.policiesDrive);
  const includeSkills = chosen.includes("skills");
  const includeApprovals = chosen.includes("approvals");
  const includeSamples = chosen.includes("samples");

  const departments = includeDepartments ? pack.departments.map((d) => localizeStarterPackText(d.name, locale)) : [];
  const orgRoles = includeDepartments ? pack.orgRoles.map((r) => localizeStarterPackText(r.name, locale)) : [];
  const policiesDriveName = includePolicies && pack.policiesDrive
    ? localizeStarterPackText(pack.policiesDrive.driveName, locale)
    : undefined;
  const policyDocs = includePolicies && pack.policiesDrive
    ? pack.policiesDrive.documents.map((d) => localizeStarterPackText(d.title, locale))
    : [];
  const skills = includeSkills ? pack.skills.map((s) => localizeStarterPackText(s.name, locale)) : [];
  const approvals = includeApprovals ? [...pack.approvals] : [];
  const samples = includeSamples ? pack.samples.map((s) => localizeStarterPackText(s.title, locale)) : [];

  return {
    packId: pack.id,
    components: chosen,
    counts: {
      departments: departments.length,
      orgRoles: orgRoles.length,
      policiesDrive: policiesDriveName ? 1 : 0,
      policyDocs: policyDocs.length,
      skills: skills.length,
      approvals: approvals.length,
      samples: samples.length,
    },
    items: {
      departments,
      orgRoles,
      ...(policiesDriveName ? { policiesDriveName } : {}),
      policyDocs,
      skills,
      approvals,
      samples,
    },
  };
}

/* ---- Capabilities & Events ---- */

const localizedTextSchema: JsonSchema = {
  type: "object",
  required: ["en", "zh-CN"],
  additionalProperties: false,
  properties: {
    en: { type: "string" },
    "zh-CN": { type: "string" },
  },
};

const appliedResourcesSchema: JsonSchema = {
  type: "object",
  required: ["departmentIds", "orgRoleIds", "policyFileIds", "skillIds", "approvalTemplateIds", "sampleFileIds"],
  additionalProperties: false,
  properties: {
    departmentIds: { type: "array", items: { type: "string" } },
    orgRoleIds: { type: "array", items: { type: "string" } },
    policiesDriveId: { type: "string" },
    policyFileIds: { type: "array", items: { type: "string" } },
    skillIds: { type: "array", items: { type: "string" } },
    approvalTemplateIds: { type: "array", items: { type: "string" } },
    sampleFileIds: { type: "array", items: { type: "string" } },
  },
};

export const appliedStarterPackSchema: JsonSchema = {
  type: "object",
  required: ["workspace", "packId", "status", "components", "resources", "appliedBy", "appliedAt"],
  additionalProperties: false,
  properties: {
    workspace: { type: "string" },
    packId: { enum: [...starterPackIds] },
    status: { enum: [...starterPackStatuses] },
    components: { type: "array", items: { enum: [...starterPackComponents] } },
    resources: appliedResourcesSchema,
    appliedBy: { type: "string" },
    appliedAt: { type: "number" },
    removedAt: { type: "number" },
  },
};

export const starterPackPreviewSchema: JsonSchema = {
  type: "object",
  required: ["packId", "components", "counts", "items"],
  additionalProperties: false,
  properties: {
    packId: { enum: [...starterPackIds] },
    components: { type: "array", items: { enum: [...starterPackComponents] } },
    counts: {
      type: "object",
      required: ["departments", "orgRoles", "policiesDrive", "policyDocs", "skills", "approvals", "samples"],
      additionalProperties: false,
      properties: {
        departments: { type: "integer", minimum: 0 },
        orgRoles: { type: "integer", minimum: 0 },
        policiesDrive: { type: "integer", minimum: 0 },
        policyDocs: { type: "integer", minimum: 0 },
        skills: { type: "integer", minimum: 0 },
        approvals: { type: "integer", minimum: 0 },
        samples: { type: "integer", minimum: 0 },
      },
    },
    items: {
      type: "object",
      required: ["departments", "orgRoles", "policyDocs", "skills", "approvals", "samples"],
      additionalProperties: false,
      properties: {
        departments: { type: "array", items: { type: "string" } },
        orgRoles: { type: "array", items: { type: "string" } },
        policiesDriveName: { type: "string" },
        policyDocs: { type: "array", items: { type: "string" } },
        skills: { type: "array", items: { type: "string" } },
        approvals: { type: "array", items: { type: "string" } },
        samples: { type: "array", items: { type: "string" } },
      },
    },
  },
};

const starterPackSummarySchema: JsonSchema = {
  type: "object",
  required: ["id", "name", "tagline", "description", "audience", "defaultComponents", "counts"],
  additionalProperties: false,
  properties: {
    id: { enum: [...starterPackIds] },
    name: localizedTextSchema,
    tagline: localizedTextSchema,
    description: localizedTextSchema,
    audience: localizedTextSchema,
    defaultComponents: { type: "array", items: { enum: [...starterPackComponents] } },
    simulatedCompanyId: { type: "string" },
    counts: starterPackPreviewSchema.properties && (starterPackPreviewSchema.properties as Record<string, JsonSchema>).counts,
    applied: appliedStarterPackSchema,
  },
};

const starterPackAdminBase = {
  version: 1,
  module: "organization",
  execution: "inline",
  openWorld: false,
  administrative: true,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
} as const;

/** Capabilities for browsing, previewing, applying, and removing enterprise starter packs. */
export const starterPackCapabilities = {
  list: {
    ...starterPackAdminBase,
    id: "organization.starterpack.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "organization.organization" }],
    description: "Lists all 10 available enterprise starter packs with their bilingual descriptions, default components, resource counts, and whether each pack is currently applied or removed in the caller's organization.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        locale: { type: "string", maxLength: 35, description: "Optional BCP 47 locale tag used when formatting summaries." },
      },
    },
    output: {
      type: "object",
      required: ["packs"],
      additionalProperties: false,
      properties: {
        packs: { type: "array", items: starterPackSummarySchema },
      },
    },
  },
  preview: {
    ...starterPackAdminBase,
    id: "organization.starterpack.preview",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "preview", resource: "organization.organization" }],
    description: "Returns a dry-run preview of the exact departments, functional organization roles, governed Policies Organization Shared Drive (Policies, Templates & Standards, read-only for all members with controlled publishing) documents, organization skills, starter approvals, and sample files that applying a starter pack would create without modifying workspace state.",
    input: {
      type: "object",
      required: ["packId"],
      additionalProperties: false,
      properties: {
        packId: { enum: [...starterPackIds], description: "Starter pack identifier to preview." },
        components: {
          type: "array",
          uniqueItems: true,
          items: { enum: [...starterPackComponents] },
          description: "Optional subset of components to preview; defaults to the pack's defaultComponents.",
        },
        locale: { type: "string", maxLength: 35, description: "Optional BCP 47 locale tag for localized resource names." },
      },
    },
    output: starterPackPreviewSchema,
  },
  apply: {
    ...starterPackAdminBase,
    id: "organization.starterpack.apply",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "organization.organization", undo: "organization.starterpack.remove" }],
    description: "Applies an enterprise starter pack and its selected components (departments and functional roles, a governed Policies Organization Shared Drive for Policies, Templates & Standards read-only for all members with controlled publishing, organization skills, starter approval templates, and sample files) to the caller's organization, recording every created resource id for clean removal.",
    input: {
      type: "object",
      required: ["packId"],
      additionalProperties: false,
      properties: {
        packId: { enum: [...starterPackIds], description: "Starter pack identifier to apply." },
        components: {
          type: "array",
          uniqueItems: true,
          items: { enum: [...starterPackComponents] },
          description: "Optional subset of components to apply; defaults to the pack's defaultComponents.",
        },
        locale: { type: "string", maxLength: 35, description: "Optional BCP 47 locale tag for the created departments, policies, skills, and samples." },
      },
    },
    output: appliedStarterPackSchema,
  },
  remove: {
    ...starterPackAdminBase,
    id: "organization.starterpack.remove",
    kind: "command",
    effect: "destructive",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "organization.organization" }],
    description: "Removes a previously applied enterprise starter pack from the caller's organization by cleaning up only the recorded pack-owned resources (samples, skills, approval templates, policies, roles, and empty departments) while preserving user-created data.",
    input: {
      type: "object",
      required: ["packId"],
      additionalProperties: false,
      properties: {
        packId: { enum: [...starterPackIds], description: "Starter pack identifier to remove." },
      },
    },
    output: appliedStarterPackSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

/** Events published when a starter pack is applied to or removed from an organization. */
export const starterPackEvents = {
  applied: {
    type: "organization.starterpack.applied",
    version: 1,
    resource: "organization.organization",
    description: "An administrator applied an enterprise starter pack and its chosen components to an organization.",
    data: {
      type: "object",
      required: ["packId", "components"],
      additionalProperties: false,
      properties: {
        packId: { enum: [...starterPackIds], description: "The starter pack applied." },
        components: { type: "array", items: { enum: [...starterPackComponents] }, description: "Components that were applied." },
      },
    },
  },
  removed: {
    type: "organization.starterpack.removed",
    version: 1,
    resource: "organization.organization",
    description: "An administrator removed a previously applied enterprise starter pack from an organization.",
    data: {
      type: "object",
      required: ["packId"],
      additionalProperties: false,
      properties: {
        packId: { enum: [...starterPackIds], description: "The starter pack removed." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
