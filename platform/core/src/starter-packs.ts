import {
  defaultSpecialCases,
  type ApprovalChainSpec,
  type ApprovalFormSchema,
  type ApprovalSpecialCasesConfig,
} from "./approvals.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { SIMULATED_COMPANY } from "./simulated-company.ts";

/*
 * Enterprise Starter Packs (2026-12-08 Plan Part 0 / Z.10 / Z.16 Policies Drive & M.9 Simulated Company).
 *
 * Sixteen original, bilingual (English & Simplified Chinese) starter blueprints that administrators can preview,
 * apply selectively by component (departments & org roles, a governed Policies Organization Shared Drive for
 * Policies, Templates & Standards, organization skills, starter approvals, and sample files), and cleanly
 * remove. Every pack is pure data with zero external dependencies and 100% model-free (BP70).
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
  "consulting-agency",
  "marketing-brand",
  "logistics-supply",
  "construction-engineering",
  "healthcare-clinic",
  "education-training",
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

export interface StarterPackCustomApproval {
  slug: string;
  name: StarterPackLocalizedText;
  description: StarterPackLocalizedText;
  category: string;
  formSchema: ApprovalFormSchema;
  chainSpec: ApprovalChainSpec;
  specialCases?: ApprovalSpecialCasesConfig;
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
  /** Optional industry-specific approval templates published alongside built-in templates. */
  customApprovals?: readonly StarterPackCustomApproval[];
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

/** The 16 enterprise starter packs shipped with Open Workspace. */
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
      en: "Sets up a flat 4-team structure, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) seeded with a remote/hybrid handbook, expense rules, and security guide, weekly execution skills, and core approvals.",
      "zh-CN": "配置 4 个核心职能团队、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，预置远程混合办公手册、报销规范与信息安全指南）、周报与决策备忘录技能以及常用报销与请假审批。",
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
          title: { en: "Remote & Hybrid Operating Handbook", "zh-CN": "远程与混合办公协作手册" },
          summary: {
            en: "Handbook-first async communication, core overlap hours, decision ownership, and meeting hygiene.",
            "zh-CN": "手册优先的异步协作原则、核心重叠时段、事项负责制与高效会议规范。",
          },
          body: {
            en: "# Remote & Hybrid Operating Handbook\n\n## 1. Handbook-First & Async Communication\n- Default to written updates in shared Drive documents and project spaces before scheduling live meetings.\n- Every recurring meeting requires a written agenda 24 hours ahead and recorded decisions with one Directly Responsible Individual (DRI) within 24 hours after.\n- Treat chat as interruptible; keep lasting norms, project plans, and policies in the governed Policies Drive.\n\n## 2. Core Collaboration Overlap & Flexibility\n- Core overlap window: 10:00–16:00 local team time on business days; outside that window, asynchronous replies within 1 business day are expected.\n- Update your calendar working hours and out-of-office status when shifting schedules or traveling.\n\n## 3. Time Off & Coverage\n- Submit planned leave of 1–3 days at least 3 business days ahead via Approvals, and 4+ days at least 10 business days ahead with a named backup owner.\n- Ownership: Leadership reviews this handbook semi-annually.",
            "zh-CN": "# 远程与混合办公协作手册\n\n## 一、手册优先与异步沟通\n- 优先通过共享云盘文档与项目空间进行书面异步同步，避免无议程的临时会议。\n- 所有例会须提前 24 小时发布书面议程，并在会后 24 小时内沉淀决策结论与唯一直接责任人（DRI）。\n- 即时聊天用于短平快对齐；长期有效的规范、项目计划与制度统一沉淀至受治理的制度库。\n\n## 二、核心协同时间与弹性安排\n- 工作日核心协同重叠时段为 10:00–16:00；其余时间遵循 1 个工作日内异步回复原则。\n- 调整办公时间、居家办公或差旅期间，请及时更新日历工作时段与外出状态。\n\n## 三、休假与工作交接\n- 1–3 天计划休假请至少提前 3 个工作日通过审批中心提交；4 天及以上须提前 10 个工作日提交并注明交接人。\n- 本手册由管理层每半年复核更新一次。",
          },
        },
        {
          key: "simple-expense-guide",
          title: { en: "Expense & Travel Reimbursement Policy", "zh-CN": "费用报销与差旅管理制度" },
          summary: {
            en: "Itemized receipt thresholds, software/equipment pre-approval limits, travel caps, and settlement cycle.",
            "zh-CN": "明细票据要求、软件设备事前审批额度、差旅上限与月度结算周期。",
          },
          body: {
            en: "# Expense & Travel Reimbursement Policy\n\n## 1. Guiding Principle\nSpend company funds as you would your own: optimize for mission impact, transparency, and fair market rates.\n\n## 2. Pre-Approval & Limits\n- Routine supplies or client meals up to $500: Team Lead review upon submission.\n- Software subscriptions, contractors, or hardware above $500: prior written approval in Approvals before purchase.\n- Lodging cap: up to $220/night (major metros) or $150/night (standard cities); economy class for flights under 6 hours.\n\n## 3. Receipts & Monthly Settlement\n- Attach itemized receipts showing vendor, date, and currency for every expense above $25.\n- Submit claims within 30 days of incurrence. Approved claims submitted by the 25th settle at month-end.\n- Ownership: Operations Owner maintains this policy.",
            "zh-CN": "# 费用报销与差旅管理制度\n\n## 一、基本原则\n本着合理、透明、务实的原则使用公司资金，优先保障业务交付与客户价值。\n\n## 二、事前审批与限额标准\n- 3,000 元以内的常规办公支出或客户招待：报销时由团队负责人审核。\n- 超过 3,000 元的软件订阅、外包服务或硬件设备采购：须在采购前通过审批中心完成事前立项。\n- 差旅住宿上限：一线城市 750 元/晚，其他城市 500 元/晚；6 小时以内航程默认经济舱。\n\n## 三、票据与结算周期\n- 单笔超过 150 元的费用均须附合规明细发票或电子凭证。\n- 费用发生后 30 日内提交报销；每月 25 日前审批完成的单据于当月底统一打款结算。\n- 本制度由运营与财务负责人维护。",
          },
        },
        {
          key: "infosec-acceptable-use",
          title: { en: "Information Security & Acceptable Use Policy", "zh-CN": "信息安全与合规使用规范" },
          summary: {
            en: "MFA and device encryption baselines, data classification tiers, AI tool rules, and lost-device reporting.",
            "zh-CN": "多因素认证与设备加密基线、数据分级保护、AI 工具使用边界与设备遗失上报机制。",
          },
          body: {
            en: "# Information Security & Acceptable Use Policy\n\n## 1. Account & Endpoint Baseline\n- Enable MFA or passkeys on every workspace, code, cloud, and finance account; never share credentials.\n- Enable full-disk encryption, automatic screen lock (<= 5 minutes), and timely OS security patches on every work device.\n\n## 2. Data Classification & Sharing\n- **Public**: Approved marketing or public docs. **Internal**: Team plans and handbooks. **Confidential**: Customer data, payroll, contracts, and credentials.\n- Never upload Confidential files or raw customer records to unapproved personal cloud drives or external AI services.\n\n## 3. Incident Reporting\n- Report lost/stolen devices, suspected phishing, or accidental external shares to Operations & Security within 2 hours so sessions can be revoked promptly.",
            "zh-CN": "# 信息安全与合规使用规范\n\n## 一、账号与终端基线\n- 所有工作空间、代码仓库、云平台与财务账号必须启用多因素认证（MFA）或通行密钥，严禁共用账号密码。\n- 所有办公终端须开启全盘加密、5 分钟以内自动锁屏并及时安装系统安全补丁。\n\n## 二、数据分级与共享红线\n- **公开**：经批准对外发布的宣传与文档；**内部**：团队计划与手册；**机密**：客户数据、薪酬、合同与密钥凭据。\n- 严禁将机密文件或客户原始记录上传至未经授权的个人网盘或外部 AI 服务。\n\n## 三、安全事件上报\n- 如发生设备遗失、疑似钓鱼攻击或误共享外部链接，须在 2 小时内通知运营与安全负责人以便立即吊销会话。",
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
      en: "Pre-configures FP&A, Accounting, Treasury, and Internal Audit departments, tiered approval-limit roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with T&E, DoA, and month-end close policies, and finance review skills.",
      "zh-CN": "预置财务规划、会计核算、资金与内审部门，配置分级审批额度角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含差旅报销、授权矩阵与关账归档制度），以及费用预审与方差分析技能。",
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
          title: { en: "Global Travel & Expense Reimbursement Policy", "zh-CN": "企业差旅与费用报销管理制度" },
          summary: {
            en: "Per-diem caps, lodging tiers, receipt thresholds, corporate card rules, and duplicate-claim controls.",
            "zh-CN": "差旅住宿分档标准、餐补上限、发票要求、公务卡对账及重复报销风控规则。",
          },
          body: {
            en: "# Global Travel & Expense Reimbursement Policy\n\n## 1. Lodging, Flights & Meals\n- Standard lodging cap: $250/night (tier-1 cities) and $160/night (standard cities) excluding taxes.\n- Daily meal allowance: up to $75/day with itemized receipts; alcohol requires client-entertainment tagging.\n- Airfare: book economy at least 14 days before departure when feasible; rail preferred for trips under 4 hours.\n\n## 2. Documentation & Escalation Controls\n- Itemized receipts are mandatory for every expense above $25.\n- Claims exceeding $2,000, exceeding category caps, or lacking pre-approved travel requests route automatically to Finance Controller.\n- Duplicate receipt numbers, weekend personal charges, and split transactions are flagged during AP pre-review.\n\n## 3. Settlement & Audit\n- Submit expense reports within 30 calendar days of return; Internal Audit samples 10% of approved claims quarterly.",
            "zh-CN": "# 企业差旅与费用报销管理制度\n\n## 一、住宿、交通与餐饮标准\n- 一线城市住宿上限 800 元/晚，其他城市 500 元/晚（不含税费）。\n- 差旅餐费补贴上限 200 元/天，须提供合规明细发票；业务招待须注明客户名称与参与人数。\n- 交通：原则上提前 14 天预订经济舱，4 小时以内行程优先选择高铁二等座。\n\n## 二、票据核验与升级风控\n- 单笔超过 100 元的报销必须附完整合规票据及消费明细。\n- 单笔超过 10,000 元、超标费用或无事前出差申请的报销单自动升级至财务控制总监审批。\n- 应付预审环节自动排查重复发票号、拆单避审与非公务周末消费。\n\n## 三、报销时效与内审抽查\n- 差旅结束后 30 个自然日内提交报销；内审部每季度对已批报销单执行 10% 抽查。",
          },
        },
        {
          key: "doa-matrix",
          title: { en: "Delegation of Authority (DoA) & Controls Matrix", "zh-CN": "财务审批权责矩阵（DoA）与内控规范" },
          summary: {
            en: "Monetary approval bands, vendor master dual-control rules, and separation-of-duties boundaries.",
            "zh-CN": "分级金额审批权限、供应商主数据双人复核规则与不相容岗位分离要求。",
          },
          body: {
            en: "# Delegation of Authority (DoA) & Controls Matrix\n\n## 1. Spend Approval Bands\n- Up to $5,000 (budgeted): Cost Center Owner approval.\n- $5,001 to $50,000 (or any unbudgeted item): Cost Center Owner + Finance Controller approval.\n- Above $50,000 (or multi-year commitments): Executive Finance Committee sign-off plus Legal contract review.\n\n## 2. Separation of Duties (SoD)\n- Requesters may never approve their own expense claims, purchase requisitions, or journal entries.\n- Vendor bank-account creation/changes require dual verification by Treasury and Accounting outside email.\n\n## 3. Review Cadence\n- Finance Controller and Internal Audit verify role holder assignments and approval limits every quarter.",
            "zh-CN": "# 财务审批权责矩阵（DoA）与内控规范\n\n## 一、分级金额审批权限\n- 30,000 元以内（预算内）：成本中心负责人审批。\n- 30,001 至 300,000 元（或任何预算外支出）：成本中心负责人 + 财务控制总监会签。\n- 300,000 元以上（或跨年长期承诺）：管理层财务委员会签批并经法务合同审查。\n\n## 二、不相容岗位分离（SoD）\n- 申请人不得审批本人报销单、采购申请或手工会计凭证。\n- 供应商银行账户新增与变更须经资金与会计双人独立回拨核验，严禁仅凭邮件修改付款账号。\n\n## 三、季度复核机制\n- 财务控制总监与内审部每季度复核一次组织角色持有人及审批额度配置。",
          },
        },
        {
          key: "close-audit-policy",
          title: { en: "Month-End Close & Financial Evidence Policy", "zh-CN": "月度关账与财务凭证归档规范" },
          summary: {
            en: "BD+1 to BD+5 cutoff milestones, accrual materiality thresholds, and 7-year audit retention standards.",
            "zh-CN": "BD+1 至 BD+5 关账节点、费用预提重要性标准与七年审计归档要求。",
          },
          body: {
            en: "# Month-End Close & Financial Evidence Policy\n\n## 1. Standard Close Calendar\n- BD+1: AP subledger, payroll inputs, and expense cutoffs close at 18:00 UTC.\n- BD+2: Unbilled revenue, prepaid amortizations, and vendor accruals >= $2,500 posted with supporting schedules.\n- BD+3: Bank, corporate card, and intercompany reconciliations completed and reviewed by a second preparer.\n- BD+5: Finance Controller signs off trial balance and distributes executive variance pack.\n\n## 2. Evidence Retention\n- Store signed reconciliations, manual journal support, and board reporting packages in immutable close folders for at least 7 years.",
            "zh-CN": "# 月度关账与财务凭证归档规范\n\n## 一、标准月结日历\n- BD+1：18:00 前完成应付子账、薪酬计提数据与报销单据截止。\n- BD+2：完成未开票收入确认、待摊费用摊销及单笔 >= 15,000 元的供应商费用预提，并附明细底稿。\n- BD+3：完成银行余额调节表、公务卡及关联往来核对，并由第二人交叉复核。\n- BD+5：财务控制总监签批试算平衡表并发布管理层预算差异报告。\n\n## 二、审计底稿留存\n- 所有签批后的对账表、手工凭证附件及管理报表须按月归档留存不少于 7 年。",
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
      en: "Organizes Production, Quality Assurance, Supply Chain, and EHS teams with a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) for safety, quality, and supplier SOPs, CAPA & supplier-audit skills, and purchase approvals.",
      "zh-CN": "配置生产制造、质量保证、供应链与 EHS 部门架构，建立受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含安全生产、质量异常与来料检验 SOP）、8D/CAPA 分析与供应商评审技能及采购审批模板。",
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
            en: "Containment SLA, quarantine labeling, 8D root-cause timelines, and lot-hold release authority.",
            "zh-CN": "现场围堵时效、隔离标识、8D 根因分析周期与批次冻结放行权限。",
          },
          body: {
            en: "# Non-Conformance & CAPA Escalation SOP\n\n## 1. Containment & Quarantine\n- Immediate containment and red-tag quarantine within 4 hours for any critical defect affecting safety, regulatory compliance, or customer shipment.\n- Record lot number, machine ID, shift, and suspect quantity before moving material to the MRB cage.\n\n## 2. Root Cause & Corrective Action\n- Submit D1–D3 containment summary within 24 hours and full 5-Why / 8D root-cause plan within 5 business days.\n- Verify corrective-action effectiveness across 3 consecutive production lots before closing CAPA.\n\n## 3. Release Authority\n- Only Quality Release Authority may lift a production lot hold or approve rework/concession dispositions.",
            "zh-CN": "# 不合格品与 CAPA 异常升级规范\n\n## 一、现场围堵与隔离\n- 涉及客户安全、法规合规或重大交付缺陷的异常须在 4 小时内完成现场围堵与红牌隔离。\n- 物料转入不合格品隔离区（MRB）前须完整登记批次号、机台号、班次与可疑数量。\n\n## 二、根因分析与纠正闭环\n- 24 小时内提交 D1–D3 围堵报告，5 个工作日内提交完整 5-Why / 8D 根因分析与永久纠正计划。\n- 须连续跟踪 3 个生产批次验证有效性后方可关闭 CAPA。\n\n## 三、放行权限\n- 批次冻结解除及返工/让步接收处置必须由质量放行负责人书面签批。",
          },
        },
        {
          key: "ehs-safety-rules",
          title: { en: "Shop-Floor EHS & Lockout-Tagout Policy", "zh-CN": "车间 EHS 安全与上锁挂牌制度" },
          summary: {
            en: "Mandatory PPE zones, lockout-tagout verification, hot-work permits, and near-miss reporting.",
            "zh-CN": "劳保穿戴区域、设备维保上锁挂牌、动火作业许可与未遂事件上报要求。",
          },
          body: {
            en: "# Shop-Floor EHS & Lockout-Tagout Policy\n\n## 1. Life-Saving Controls\n- Zero equipment servicing, clearing, or calibration without physical Lockout-Tagout (LOTO) and zero-energy verification.\n- Mandatory PPE (safety glasses, steel-toe footwear, hearing protection) applies in all marked production and warehouse aisles.\n- Hot-work, confined-space, and working-at-height tasks require a signed daily EHS permit.\n\n## 2. Near-Miss & Stop-Work Right\n- Every worker has unconditional authority to stop an unsafe operation without penalty.\n- Log every safety near-miss within the same shift so corrective checks complete before shift handover.",
            "zh-CN": "# 车间 EHS 安全与上锁挂牌制度\n\n## 一、生命红线管控\n- 严禁在未执行物理上锁挂牌（LOTO）与零能量验证的情况下开展设备检维修、清障或校准作业。\n- 进入标示产线与仓储通道须全程规范佩戴安全眼镜、防砸劳保鞋及听力防护用品。\n- 动火、受限空间及高处作业必须办理当日书面 EHS 作业许可证。\n\n## 二、未遂上报与停工权\n- 每位员工均享有发现安全隐患时无条件叫停作业的权利。\n- 所有安全未遂事件须在当班内完成登记，确保交接班前落实排查整改。",
          },
        },
        {
          key: "supplier-quality-standard",
          title: { en: "Supplier Quality & Incoming Inspection Standard", "zh-CN": "供应商质量与来料检验规范" },
          summary: {
            en: "AQL incoming sampling plans, first-article sign-off, OTIF/PPM scorecards, and SCAR triggers.",
            "zh-CN": "来料 AQL 抽检方案、首件签批、OTIF/PPM 绩效考核与 SCAR 整改触发条件。",
          },
          body: {
            en: "# Supplier Quality & Incoming Inspection Standard\n\n## 1. Incoming Inspection & First-Article\n- Inspect critical components per ISO 2859-1 AQL 0.65 (major) / 2.5 (minor); require Certificate of Analysis (CoA) on every batch.\n- Engineering or tooling changes at a supplier require written First-Article Inspection (FAI) approval prior to mass shipment.\n\n## 2. Quarterly Scorecard & Escalation\n- Target benchmarks: On-Time In-Full (OTIF) >= 96% and incoming defect rate <= 500 PPM.\n- Issue a formal Supplier Corrective Action Request (SCAR) whenever a lot is rejected or two consecutive months fall below target.",
            "zh-CN": "# 供应商质量与来料检验规范\n\n## 一、来料检验与首件确认\n- 关键物料按 ISO 2859-1 标准执行 AQL 0.65（重缺陷）/ 2.5（轻缺陷）抽检，每批次须附出厂检验报告（CoA）。\n- 供应商涉及工艺、材料或模具变更时，量产发货前必须通过首件检验（FAI）书面批准。\n\n## 二、季度考核与整改触发\n- 考核基线：准时足额交付率（OTIF）>= 96%，来料不良率 <= 500 PPM。\n- 出现整批退货或连续两月未达基线时，由质量部正式签发供应商纠正措施要求（SCAR）。",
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
      en: "Creates Product, Engineering, Infrastructure/SRE, and Security teams, sets up a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) for incident response, secure SDLC, and RFC governance, and adds RFC, postmortem, and release-note skills.",
      "zh-CN": "预置产品、研发、基础架构/SRE 与安全部门，建立受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含应急响应、安全研发与 RFC 决策治理规范），并配备技术 RFC 评审、故障复盘与版本发布说明技能。",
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
          title: { en: "Production Incident Response & Postmortem Policy", "zh-CN": "生产故障应急响应与无指责复盘制度" },
          summary: {
            en: "Severity definitions (SEV1–SEV3), Incident Commander roles, update cadence, and blameless postmortems.",
            "zh-CN": "故障定级标准（SEV1–SEV3）、指挥官职责、通报节奏与无指责复盘要求。",
          },
          body: {
            en: "# Production Incident Response & Postmortem Policy\n\n## 1. Severity Tiers & Response SLAs\n- **SEV1 (Critical)**: Customer-wide outage, data loss risk, or active security event — acknowledge within 15 minutes; update stakeholders every 30 minutes.\n- **SEV2 (Major)**: Degraded core workflow without workaround — acknowledge within 30 minutes; update every 2 hours.\n- **SEV3 (Minor)**: Localized defect with workaround — triage within 1 business day.\n\n## 2. Command & Safe Mitigation\n- Appoint an Incident Commander (IC) and Communications Lead immediately for SEV1/SEV2.\n- Prioritize customer recovery (feature-flag kill switch or rollback) before deep forensic debugging; production hotfixes require peer review or immediate post-merge audit.\n\n## 3. Blameless Postmortem\n- Publish a blameless postmortem within 3 business days with root cause, timeline (UTC), and owner-assigned preventive actions.",
            "zh-CN": "# 生产故障应急响应与无指责复盘制度\n\n## 一、故障定级与响应时效\n- **SEV1（严重）**：核心服务大面积中断、数据风险或安全事件 —— 15 分钟内响应，每 30 分钟通报一次进展。\n- **SEV2（高优）**：核心链路受损且无绕行方案 —— 30 分钟内响应，每 2 小时同步一次进展。\n- **SEV3（一般）**：局部异常且有临时规避方式 —— 1 个工作日内定级排期。\n\n## 二、应急指挥与止损优先\n- SEV1/SEV2 发生后立即指定故障指挥官（IC）与对外通报负责人。\n- 优先通过特性开关降级或版本回滚恢复业务，再深入定位根因；生产热修复须经同行评审或在紧急合入后立即补审。\n\n## 三、无指责复盘机制\n- 故障恢复后 3 个工作日内完成无指责复盘文档，聚焦系统与流程改进并明确改进责任人与完成期限。",
          },
        },
        {
          key: "secure-sdlc-guide",
          title: { en: "Information Security, Secure SDLC & Secrets Policy", "zh-CN": "信息安全、安全研发与密钥管理规范" },
          summary: {
            en: "Zero committed secrets, least-privilege production access, dependency license checks, and patch SLAs.",
            "zh-CN": "严禁密钥入库、最小权限生产访问、开源许可证合规与漏洞修复时效。",
          },
          body: {
            en: "# Information Security, Secure SDLC & Secrets Policy\n\n## 1. Secrets & Credentials\n- Never commit API keys, private certificates, tokens, or customer records into source control, logs, or tickets.\n- Rotate leaked credentials immediately and store deployment secrets only in approved secret managers.\n\n## 2. Dependencies & Code Controls\n- Every production change requires automated CI checks plus at least one qualified peer review.\n- New third-party libraries require license verification and vulnerability scanning prior to release.\n\n## 3. Production Access & Vulnerability SLAs\n- Production data access is time-bound, auditable, and strictly least-privilege.\n- Patch Critical CVEs within 72 hours and High CVEs within 14 days.",
            "zh-CN": "# 信息安全、安全研发与密钥管理规范\n\n## 一、密钥与敏感数据红线\n- 严禁将 API 密钥、私钥证书、令牌或客户真实数据提交至代码仓库、日志或工单系统。\n- 发现凭据泄露须立即轮换吊销，所有生产密钥统一托管于受控密钥服务。\n\n## 二、依赖与代码门禁\n- 所有进入生产环境的变更须通过自动化 CI 校验与至少一位合格同行评审。\n- 引入第三方开源依赖须提前通过许可证合规与安全漏洞扫描。\n\n## 三、生产访问与漏洞修复时效\n- 生产环境访问遵循最小权限、限时申请与全程审计留痕原则。\n- 严重漏洞（Critical）须在 72 小时内修复，高危漏洞（High）须在 14 天内修复。",
          },
        },
        {
          key: "decision-rfc-governance",
          title: { en: "Decision & RFC Governance Guide", "zh-CN": "技术决策与 RFC 评审治理规范" },
          summary: {
            en: "When an RFC is required, DRI decision authority, async 72-hour review windows, and rollback readiness.",
            "zh-CN": "RFC 适用范围、直接责任人（DRI）拍板机制、72 小时异步评审与回滚准备标准。",
          },
          body: {
            en: "# Decision & RFC Governance Guide\n\n## 1. When an RFC Is Required\nWrite a concise RFC before coding whenever a change introduces a new public API contract, destructive data migration, cross-module architecture shift, security boundary change, or third-party vendor dependency.\n\n## 2. Async Review & DRI Ownership\n- Every RFC names one Directly Responsible Individual (DRI) who collects feedback and makes the final call.\n- Allow an async review window of 72 business hours so distributed engineers can review without synchronous bottleneck meetings.\n- Record alternatives considered, explicit non-goals, and operational cost.\n\n## 3. Rollout & Rollback Gate\n- Every approved RFC must include a progressive rollout plan, observability metrics, and a tested rollback path.",
            "zh-CN": "# 技术决策与 RFC 评审治理规范\n\n## 一、须提交 RFC 的场景\n凡涉及新增公开 API 契约、数据结构重大变更、跨模块架构调整、权限安全边界变更或引入第三方核心组件，均须在编码前提交精炼 RFC。\n\n## 二、异步评审与 DRI 决策制\n- 每篇 RFC 明确一位直接责任人（DRI），负责汇总意见并做出最终技术决策。\n- 默认开放 72 小时异步评审窗口，确保跨时区研发充分参与且避免低效拉会。\n- 文档须明确列出备选方案权衡、显式非目标（Non-Goals）及运维成本。\n\n## 三、灰度发布与回滚门禁\n- 通过评审的 RFC 必须附带分阶段灰度计划、关键监控指标与可验证的回滚方案。",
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
      en: "Sets up Sales, Solutions Engineering, Customer Success, and Support teams, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with discount, SLA, and CRM hygiene rules, deal-review and QBR skills, and contract/trip approvals.",
      "zh-CN": "建立销售、售前解决方案、客户成功与技术支持部门，预置受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含报价折扣、SLA 与 CRM 运营规范）、商机复盘与客户季度复盘技能，以及合同与差旅审批。",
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
          title: { en: "Pricing, Discount & Deal Desk Approval Policy", "zh-CN": "报价、折扣与交易支持审批规范" },
          summary: {
            en: "Standard discount bands, payment-term limits, renewal uplift rules, and Deal Desk routing.",
            "zh-CN": "标准折扣权限分档、账期特批规则、续约调价口径与交易支持路由要求。",
          },
          body: {
            en: "# Pricing, Discount & Deal Desk Approval Policy\n\n## 1. Discount Authority Tiers\n- 0%–10% discount on standard annual plans: Account Executive self-service using published price list.\n- 11%–20% discount or Net-60 payment terms: Sales Director written approval prior to quote dispatch.\n- Above 20% discount, multi-year price locks, or custom SLA/opt-out clauses: Deal Desk + Legal & Finance contract review.\n\n## 2. Quote Integrity\n- Never commit custom product roadmap dates in order forms without Product & Engineering written sign-off.\n- Renewal quotes issue at least 60 days prior to contract anniversary.",
            "zh-CN": "# 报价、折扣与交易支持审批规范\n\n## 一、折扣审批权限分档\n- 标准年付方案 0%–10% 折扣：客户经理可按公示价目表自主报价。\n- 11%–20% 折扣或 60 天账期：发送正式报价前须获销售总监书面审批。\n- 超过 20% 折扣、跨年锁价或定制 SLA/解约条款：须提交交易支持并经法务与财务合同评审。\n\n## 二、报价合规底线\n- 未经产品与研发书面确认，严禁在订单中承诺未发布功能的具体交付日期。\n- 续约报价须在合同到期前至少 60 天正式发出。",
          },
        },
        {
          key: "support-sla-policy",
          title: { en: "Customer Support SLA & Escalation Playbook", "zh-CN": "客户支持 SLA 与升级响应手册" },
          summary: {
            en: "First-response targets by severity tier, Engineering handoff packets, and executive escalation.",
            "zh-CN": "按工单级别划分的首响时效、转交研发的标准资料包与高管升级路径。",
          },
          body: {
            en: "# Customer Support SLA & Escalation Playbook\n\n## 1. Response & Update Targets\n- **P1 (Production Down)**: 1-hour first response, 4-hour status cadence until mitigated.\n- **P2 (Major Degradation)**: 4-hour first response, daily update.\n- **P3/P4 (Questions & Enhancements)**: 1 business day first response.\n\n## 2. Engineering Escalation Packet\n- Every escalation to Engineering must include affected tenant ID, exact timestamps, reproduction steps, expected vs. actual behavior, and business impact.\n- Notify Customer Success Manager immediately on any P1 affecting a strategic renewal account.",
            "zh-CN": "# 客户支持 SLA 与升级响应手册\n\n## 一、响应与同步时效目标\n- **P1（核心生产中断）**：1 小时内首响，每 4 小时同步进展直至恢复。\n- **P2（主要功能受损）**：4 小时内首响，每日同步处理状态。\n- **P3/P4（咨询与优化建议）**：1 个工作日内响应。\n\n## 二、转交研发资料包要求\n- 升级至研发的工单须完整附带受影响租户 ID、精确时间点、复现步骤、预期与实际表现及业务影响。\n- 涉及重点续约客户的 P1 事件须同步通知对应客户成功经理（CSM）。",
          },
        },
        {
          key: "customer-data-handling",
          title: { en: "Customer Data & CRM Hygiene Standard", "zh-CN": "客户数据保护与 CRM 运营规范" },
          summary: {
            en: "Pipeline stage exit criteria, clean Sales-to-CS handoffs, call consent, and customer list security.",
            "zh-CN": "商机阶段推进标准、销售向客户成功交接清单、通话录制合规与客户名录安全。",
          },
          body: {
            en: "# Customer Data & CRM Hygiene Standard\n\n## 1. Pipeline Hygiene & Handoffs\n- Update close dates, ARR, and next mutual action every Friday by 16:00 local time.\n- Closed-Won handoff to Customer Success occurs within 2 business days with signed order form, success goals, and executive sponsor listed.\n\n## 2. Privacy & Security\n- Obtain explicit consent before recording customer calls.\n- Never export raw customer contact lists to personal devices or unapproved spreadsheets.",
            "zh-CN": "# 客户数据保护与 CRM 运营规范\n\n## 一、商机卫生与交付交接\n- 每周五 16:00 前须更新预计结单日、预计 ARR 及下一步双方行动计划。\n- 赢单后 2 个工作日内完成向客户成功团队的交接，附已签订单、客户成功目标及高层赞助人清单。\n\n## 二、隐私与名录安全\n- 录制客户沟通会议前须征得参会各方明确同意。\n- 严禁将客户完整通讯录导出至个人设备或未经授权的外部表格。",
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
      en: "Sets up People Operations, Recruiting, IT Workplace, and Facilities departments, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with leave, onboarding, and remote/hybrid handbooks, HR drafting skills, and leave/purchase approvals.",
      "zh-CN": "预置人力资源、招聘、办公 IT 与行政设施部门，配置受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含休假、入职引导与远程混合办公手册）、岗位 JD 与入职计划技能及请假与采购审批。",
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
            en: "Annual leave accrual, sick and parental leave, notice windows, and coverage handovers.",
            "zh-CN": "年假额度、病假与育儿假、请假提前期及工作交接规范。",
          },
          body: {
            en: "# Leave, Holidays & Attendance Policy\n\n## 1. Planned Annual Leave\n- 1–3 business days: submit via Approvals at least 3 business days in advance.\n- 4+ consecutive business days: submit at least 10 business days ahead with a written handover note and backup owner.\n\n## 2. Sick, Parental & Compassionate Leave\n- Sick leave: notify your manager on the same morning and record in Approvals upon return; medical note required for absences exceeding 3 consecutive days.\n- Parental and compassionate leave follow local statutory entitlements or enhanced company schedules via HRBP.\n\n## 3. Public Holidays\n- Members observe public holidays of their primary work jurisdiction.",
            "zh-CN": "# 员工休假与考勤管理制度\n\n## 一、计划年假申请\n- 1–3 个工作日年假：至少提前 3 个工作日通过审批中心提交。\n- 4 个及以上连续工作日休假：至少提前 10 个工作日提交，并附书面交接清单与代理负责人。\n\n## 二、病假、育儿假与丧假\n- 病假须于当日上午通知直属主管，返岗后补交审批；连续病假超过 3 天须提供医院证明。\n- 育儿假、产假及丧假按当地法定标准及公司补充福利由 HRBP 协助办理。\n\n## 三、法定节假日\n- 成员按主要工作所在地的法定公共假期休假。",
          },
        },
        {
          key: "onboarding-checklist-policy",
          title: { en: "New Hire 30-60-90 Onboarding Guide", "zh-CN": "新员工 30-60-90 天入职引导规范" },
          summary: {
            en: "Pre-boarding IT setup, Day-1 activation, buddy pairing, and 30/60/90 milestone check-ins.",
            "zh-CN": "入职前设备准备、首日激活、导师结对与 30/60/90 天阶段回顾机制。",
          },
          body: {
            en: "# New Hire 30-60-90 Onboarding Guide\n\n## Pre-Boarding (T-5 Days)\n- Workplace IT ships laptop and prepares workspace account; manager assigns an onboarding buddy and drafts the 30-60-90 plan.\n\n## Day 1 to Day 30 (Learn & Connect)\n- Activate workspace account, complete directory profile, read core Policies Drive handbooks, and complete security training.\n- Ship one bounded first deliverable and hold a Day-30 feedback check-in.\n\n## Day 60 to Day 90 (Own & Deliver)\n- Take ownership of recurring team workflows, complete probation milestone review at Day 90, and agree on a 6-month growth plan.",
            "zh-CN": "# 新员工 30-60-90 天入职引导规范\n\n## 入职前准备（T-5 工作日）\n- 办公 IT 完成电脑配置与账号创建；主管指定入职导师并起草 30-60-90 天计划。\n\n## 第 1 至 30 天（融入与熟悉）\n- 完成账号激活与通讯录资料完善，通读制度库核心规范并完成信息安全培训。\n- 独立交付首个明确边界的任务，并完成第 30 天主管反馈沟通。\n\n## 第 60 至 90 天（独立负责与转正评估）\n- 承接团队常规职责模块，在第 90 天完成试用期目标评估并确认未来半年发展计划。",
          },
        },
        {
          key: "remote-hybrid-work-guide",
          title: { en: "Remote & Hybrid Work Handbook", "zh-CN": "远程与混合办公管理手册" },
          summary: {
            en: "Home-office ergonomics allowance, async collaboration norms, workspace safety, and equipment return.",
            "zh-CN": "居家办公人体工学津贴、异步协作礼仪、办公安全与离职设备归还标准。",
          },
          body: {
            en: "# Remote & Hybrid Work Handbook\n\n## 1. Work Modes & Ergonomics\n- Hybrid teams coordinate anchor office days quarterly; remote members receive a one-time $600 home-office ergonomic setup allowance via Expense Approval.\n\n## 2. Inclusive Hybrid Meetings\n- Whenever one attendee is remote, every participant joins with a dedicated audio/video link and captures notes in a shared doc so no corridor decisions get lost.\n\n## 3. Equipment Stewardship\n- Company laptops and monitors remain company assets tracked by Workplace IT and are returned via prepaid courier upon offboarding.",
            "zh-CN": "# 远程与混合办公管理手册\n\n## 一、办公模式与人体工学支持\n- 混合办公团队按季度约定线下协同日；全远程成员可通过费用审批申请一次性 3,500 元居家办公人体工学津贴。\n\n## 二、平等包容的混合会议\n- 只要有一位参会者远程接入，所有参会者均应使用清晰音视频接入并在共享文档同步纪要，避免线下口头决策遗漏。\n\n## 三、设备资产管理\n- 公司配发的笔记本电脑与显示器由办公 IT 登记建账，离职时通过公司预付快递统一回收。",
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
      en: "Creates Legal, Compliance & Privacy, and Strategic Procurement departments, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with contract, vendor-intake, and infosec rules, clause-review & RFP skills, and contract/purchase approvals.",
      "zh-CN": "配置法务、合规隐私与战略采购部门，建立受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含合同审查红线、供应商准入与信息安全规范），配备条款风控摘要与招采比价技能及合同与采购审批流。",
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
          title: { en: "Commercial Contract Review & Redline Playbook", "zh-CN": "商务合同审查与红线指引" },
          summary: {
            en: "Standard liability caps, IP and DPA requirements, fallback positions, and Legal sign-off triggers.",
            "zh-CN": "责任上限标准、知识产权与 DPA 要求、备选谈判口径及须法务必审情形。",
          },
          body: {
            en: "# Commercial Contract Review & Redline Playbook\n\n## 1. Standard Commercial Positions\n- Standard liability cap: 12 months of fees paid or payable; exclude consequential and indirect damages.\n- Governing law: default to company home jurisdiction; approved neutral venues require Legal Counsel confirmation.\n- Payment & renewal: standard Net-30; auto-renewal notices must be at least 30 days.\n\n## 2. Mandatory Legal Escalation Triggers\n- Unlimited indemnity, non-standard IP ownership, exclusivity, MFN clauses, or total contract value >= $50,000 require Legal Counsel written sign-off.\n- Any vendor processing employee or customer personal data must execute the Data Processing Addendum (DPA) before go-live.",
            "zh-CN": "# 商务合同审查与红线指引\n\n## 一、标准商务立场\n- 标准违约与赔偿责任上限：不超过 12 个月合同费用，排除间接与衍生损失。\n- 管辖法律与争议解决：默认适用公司注册地法律，第三方中立仲裁地须法务确认。\n- 付款与续约：标准 30 天账期；自动续约提前通知期不少于 30 天。\n\n## 二、法务必审触发红线\n- 涉及无限连带赔偿、非标知识产权归属、排他条款、最惠国待遇或合同总额 >= 30 万元的协议须经法务顾问书面签批。\n- 凡处理员工或客户个人数据的供应商，上线前必须签署数据处理附录（DPA）。",
          },
        },
        {
          key: "vendor-sourcing-policy",
          title: { en: "Vendor Onboarding & Competitive Bidding Policy", "zh-CN": "供应商准入与比价采购规范" },
          summary: {
            en: "Three-quote threshold, sole-source waiver, sanctions/security checks, and conflict-of-interest disclosure.",
            "zh-CN": "三家比价阈值、单一来源豁免、资质安全核查与利益冲突声明机制。",
          },
          body: {
            en: "# Vendor Onboarding & Competitive Bidding Policy\n\n## 1. Competitive Sourcing Thresholds\n- Purchases >= $10,000 require at least three comparable written vendor quotes unless a written sole-source justification is approved by Procurement Lead and Finance.\n- Splitting a single requirement into smaller purchase orders to bypass thresholds is strictly prohibited.\n\n## 2. Due Diligence & Ethics\n- All new vendors complete tax registration, sanctions screening, and security/privacy questionnaires prior to contract signature.\n- Employees must disclose any personal or family financial interest in a prospective vendor prior to evaluation.",
            "zh-CN": "# 供应商准入与比价采购规范\n\n## 一、竞争性比价阈值\n- 单次采购金额 >= 50,000 元原则上须提供不少于三家可比书面报价；单一来源采购须经采购负责人与财务联合审批。\n- 严禁将同一采购需求拆分下单以规避比价或审批额度。\n\n## 二、尽职调查与廉洁声明\n- 新供应商签约前须完成工商税务核验、制裁名单筛查及信息安全问卷评估。\n- 参与评估或决策的员工如与候选供应商存在关联利益，须事前书面申报并回避。",
          },
        },
        {
          key: "infosec-acceptable-use-grc",
          title: { en: "Information Security & Data Governance Policy", "zh-CN": "信息安全与数据合规治理制度" },
          summary: {
            en: "Four-tier data classification, AI usage guardrails, legal hold rules, and breach notification SLAs.",
            "zh-CN": "四级数据分类标准、AI 工具合规边界、诉讼证据保全与安全事件通报时限。",
          },
          body: {
            en: "# Information Security & Data Governance Policy\n\n## 1. Data Classification\n- Classify records as Public, Internal, Confidential, or Restricted (PII, regulated health/financial data, legal privilege).\n- Restricted records require role-based access control, encryption at rest and in transit, and annual access reviews.\n\n## 2. Legal Hold & Breach Notification\n- Upon receiving a Legal Hold notice, immediately suspend routine deletion of covered files and communications.\n- Report suspected personal-data breaches to Compliance & Privacy within 2 hours to meet statutory 72-hour regulatory windows.",
            "zh-CN": "# 信息安全与数据合规治理制度\n\n## 一、数据分级管理\n- 企业数据分为公开、内部、机密与绝密（含个人敏感信息、受监管财务/医疗数据及法律特权文件）四级。\n- 绝密与机密数据须落实最小权限授权、传输与存储加密及年度权限复核。\n\n## 二、法律保全与泄露通报\n- 收到法务证据保全（Legal Hold）通知后，须立即暂停相关文件与消息的常规清理。\n- 疑似发生个人数据泄露须在 2 小时内报告合规与数据隐私部，以满足法定 72 小时监管通报要求。",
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
      en: "Organizes Merchandising, E-Commerce, Regional Store Operations, and Fulfillment teams with a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) for store SOPs, promo rules, and returns standards, campaign & store-audit skills, and store approvals.",
      "zh-CN": "配置商品企划、电商运营、区域门店与履约物流部门，预置受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含门店营运、大促规则与全渠道退换货规范）、门店巡检汇总与活动复盘技能及报销与请假审批。",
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
            en: "Daily POS reconciliation, variance reporting, Top-50 SKU cycle counts, and safety checks.",
            "zh-CN": "每日收银日结、长短款上报流程、Top 50 动销循环盘点与门店安全巡检标准。",
          },
          body: {
            en: "# Store Opening, Cash & Inventory SOP\n\n## 1. Opening & Safety Verification\n- Unlock 30 minutes prior to trading; verify fire exits, POS terminals, lighting, and promotional signage against current planogram.\n\n## 2. Cash Handling & Shrinkage Controls\n- Complete dual-signed POS cash-drawer reconciliation at every shift close; escalate cash variances above $20 to Regional Store Manager the same day.\n- Cycle-count top 50 high-velocity SKUs every Monday before opening and investigate variance > 1.5%.",
            "zh-CN": "# 门店开闭店、收银与盘点规范\n\n## 一、开店准备与安全检查\n- 营业前 30 分钟到店，核验消防通道、POS 收银终端、照明设施及当期陈列物料与价签一致。\n\n## 二、收银日结与防损盘点\n- 每班次闭店执行双人复核 POS 收银日结，长短款超过 100 元须当日上报区域督导经理。\n- 每周一营业前完成 Top 50 动销 SKU 循环盘点，差异超过 1.5% 须立即排查原因。",
          },
        },
        {
          key: "promo-campaign-rules",
          title: { en: "Promotion Launch & Price Integrity Policy", "zh-CN": "大促活动上线与价格合规规范" },
          summary: {
            en: "Pre-launch price verification, stock buffer locks, and store/support FAQ alignment.",
            "zh-CN": "大促价格核验、安全库存锁定与门店/客服话术同步机制。",
          },
          body: {
            en: "# Promotion Launch & Price Integrity Policy\n\n## 1. T-48 Hour Launch Freeze\n- Lock campaign pricing, bundle rules, and SKU stock buffers 48 hours prior to campaign start.\n- Run end-to-end cart and POS barcode tests on at least 10 featured SKUs before publishing.\n\n## 2. Price Accuracy & Store Briefing\n- Publish return, exchange, and coupon-stacking rules to all stores and customer support at least 24 hours before launch.",
            "zh-CN": "# 大促活动上线与价格合规规范\n\n## 一、上线前 48 小时锁定机制\n- 活动上线前 48 小时完成促销价校验、满减组合规则与安全库存锁定。\n- 正式发布前须抽取不少于 10 个主推 SKU 完成线上购物车与门店 POS 扫码全链路测试。\n\n## 二、价格合规与一线宣贯\n- 活动开始前至少 24 小时向全体门店与客服同步退换货口径与优惠券叠加规则。",
          },
        },
        {
          key: "customer-service-returns-policy",
          title: { en: "Omnichannel Returns & Escalation Standard", "zh-CN": "全渠道退换货与客诉处理规范" },
          summary: {
            en: "30-day return window, defective replacement flow, store goodwill limits, and VIP escalation.",
            "zh-CN": "30 天退换货时限、瑕疵品先行赔付、门店关怀授权额度与重点客诉升级机制。",
          },
          body: {
            en: "# Omnichannel Returns & Escalation Standard\n\n## 1. Standard Return Window\n- Unworn, tagged merchandise with receipt or order number may be returned or exchanged online or in-store within 30 days.\n- Defective items are replaced immediately or refunded in full with prepaid return shipping.\n\n## 2. Goodwill Authority & Escalations\n- Store managers may issue up to $50 goodwill vouchers to resolve service hiccups on the spot; higher credits or media/regulatory complaints escalate to Regional Store Manager within 4 hours.",
            "zh-CN": "# 全渠道退换货与客诉处理规范\n\n## 一、标准退换货政策\n- 保留吊牌且未影响二次销售的商品，凭订单号或小票支持 30 天内线上线下通退通换。\n- 质量瑕疵商品支持立即换新或全额退款，并由品牌承担往返运费。\n\n## 二、一线关怀授权与客诉升级\n- 店长享有单笔 300 元以内的即时关怀券授权以快速化解现场问题；更高补偿或监管/舆情客诉须在 4 小时内升级至区域督导经理。",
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
    id: "consulting-agency",
    name: { en: "Consulting & Professional Services", "zh-CN": "咨询与专业服务" },
    tagline: {
      en: "Client engagements, SOW governance, utilization tracking, and partner approvals.",
      "zh-CN": "客户项目交付、工作说明书（SOW）规范、工时利用率与合伙人审批。",
    },
    description: {
      en: "Provisions Partners & Strategy, Client Delivery, Accounts & Growth, and Billing & Operations departments, DoA partner/lead roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with SOW, confidentiality, and billing policies, SOW & status skills, engagement approvals, and client delivery templates.",
      "zh-CN": "配置合伙人与战略、客户交付、客户拓展与计费运营部门，设立分级授权角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含 SOW 交付、客户保密与工时计费规范）、SOW 简报与客户周报技能、项目立项折扣审批及项目追踪模板。",
    },
    audience: { en: "Management consulting, agencies & client advisory firms", "zh-CN": "管理咨询、代理机构与专业顾问团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "cons-partners", code: "PART", name: { en: "Partners & Strategy", "zh-CN": "合伙人与战略部" } },
      { key: "cons-delivery", code: "DLV", name: { en: "Client Delivery", "zh-CN": "客户交付部" } },
      { key: "cons-accounts", code: "ACCT", name: { en: "Accounts & Growth", "zh-CN": "客户拓展与增长部" } },
      { key: "cons-billing", code: "BILL", name: { en: "Billing & Operations", "zh-CN": "计费与运营部" } },
    ],
    orgRoles: [
      {
        key: "engagement-partner",
        name: { en: "Engagement Partner", "zh-CN": "项目合伙人" },
        description: { en: "Approves new client engagements, rate-card discounts, and strategic SOW terms.", "zh-CN": "负责新客户立项、费率折扣与重点 SOW 条款终审。" },
        approvalLimit: { amount: 50000, currency: "USD" },
      },
      {
        key: "practice-lead",
        name: { en: "Practice Lead", "zh-CN": "业务线负责人" },
        description: { en: "Approves staffing plans, subcontractor engagements, and scope change requests.", "zh-CN": "负责项目人员排期、外协顾问引入及范围变更审批。" },
        approvalLimit: { amount: 15000, currency: "USD" },
      },
      {
        key: "project-manager",
        name: { en: "Project Manager", "zh-CN": "项目经理" },
        description: { en: "Approves routine billable travel, client workshops, and weekly timesheets.", "zh-CN": "负责常规可计费差旅、客户工作坊及周度工时复核。" },
        approvalLimit: { amount: 5000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "sow-delivery-standard",
          title: { en: "Engagement Delivery & SOW Standard", "zh-CN": "项目交付与工作说明书（SOW）规范" },
          summary: {
            en: "Mandatory SOW elements, milestone acceptance criteria, scope-change rules, and weekly client governance.",
            "zh-CN": "SOW 必备要素、里程碑验收标准、范围变更控制与客户周度同步机制。",
          },
          body: {
            en: "# Engagement Delivery & SOW Standard\n\n## 1. Mandatory SOW Gate\n- No billable delivery begins without a countersigned Statement of Work (SOW) specifying deliverables, acceptance criteria, assumptions, payment milestones, and out-of-scope boundaries.\n- Any rate-card discount exceeding 15% or fixed-fee engagement above $50,000 requires Engagement Partner sign-off before client issue.\n\n## 2. Delivery Cadence & Scope Control\n- Send a written weekly Client Status Report every Friday covering milestones met, risks/RAID items, and client dependencies.\n- Material scope additions require a written Change Order signed by the client sponsor before work starts.\n\n## 3. Engagement Closure\n- Archive final deliverables, client acceptance sign-off, and anonymized lessons learned within 5 business days of project close.",
            "zh-CN": "# 项目交付与工作说明书（SOW）规范\n\n## 一、SOW 立项门禁\n- 未签署正式工作说明书（SOW）不得启动正式交付；SOW 须写明交付物清单、验收标准、前提假设、付款里程碑与范围边界。\n- 标准费率折扣超过 15% 或固定总价超过 50,000 美元的项目须提前获项目合伙人签批。\n\n## 二、周度交付与变更管控\n- 每周五向客户发送书面项目周报，明确里程碑达成、风险与待客户配合事项。\n- 任何超出原范围的需求须先签署书面变更单（Change Order）再投入工时。\n\n## 三、项目结项沉淀\n- 结项后 5 个工作日内归档终版交付物、客户验收确认单及脱敏复盘记录。",
          },
        },
        {
          key: "client-confidentiality-policy",
          title: { en: "Client Confidentiality & Conflict Check Policy", "zh-CN": "客户保密与利益冲突核查制度" },
          summary: {
            en: "Mandatory pre-engagement conflict checks, ethical walls, clean-room file sharing, and NDA controls.",
            "zh-CN": "立项前利益冲突核查、信息隔离墙、客户端独立空间权限与保密协议要求。",
          },
          body: {
            en: "# Client Confidentiality & Conflict Check Policy\n\n## 1. Mandatory Conflict Check\n- Complete a firm-wide conflict check before accepting a new mandate or accessing competitor data.\n- Where a permitted conflict requires separation, Billing & Operations establishes an explicit ethical wall restricting Drive folders and Chat spaces to cleared staff only.\n\n## 2. Information Handling\n- Keep each client's documents inside its dedicated engagement folder; never reuse client-identifiable slides or spreadsheets for another client.\n- Anonymize benchmark data before saving templates to internal knowledge libraries.",
            "zh-CN": "# 客户保密与利益冲突核查制度\n\n## 一、利益冲突前置核查\n- 承接新项目或接触敏感竞品资料前须完成全所范围的利益冲突检索。\n- 确需设立信息隔离墙的项目，由计费与运营部在云盘与聊天空间配置严格访问隔离，仅授权项目组成员可见。\n\n## 二、客户资料保密规范\n- 严禁跨客户复用包含客户名称、财务数据或商业机密的演示文稿与表格。\n- 沉淀至内部方法论库前须彻底脱敏并经项目经理复核。",
          },
        },
        {
          key: "consulting-time-billing-guide",
          title: { en: "Time Tracking, Utilization & Expense Billing Policy", "zh-CN": "工时记录、利用率与客户费用计费规范" },
          summary: {
            en: "Weekly timesheet cutoff, billable vs. internal codes, pass-through expenses, and invoicing cycle.",
            "zh-CN": "每周工时截止时间、可计费与内部工时编码、代垫费用报销与月度开票节奏。",
          },
          body: {
            en: "# Time Tracking, Utilization & Expense Billing Policy\n\n## 1. Timesheet Discipline\n- Log billable and non-billable hours against the exact engagement code every Friday by 17:00 local time.\n- Project Managers review and approve timesheets by Monday 12:00 so Billing & Operations can reconcile WIP accurately.\n\n## 2. Pass-Through Client Expenses\n- Client-billable travel and workshop expenses require pre-approval under the SOW cap and itemized receipts attached within 10 business days.",
            "zh-CN": "# 工时记录、利用率与客户费用计费规范\n\n## 一、工时填报纪律\n- 每周五 17:00 前须按准确项目编码完成可计费与内部工时填报。\n- 项目经理须于下周一 12:00 前完成工时审核，确保计费与运营部准确核算在制品（WIP）。\n\n## 二、客户代垫费用管理\n- 可向客户实报实销的差旅与工作坊费用须符合 SOW 约定上限，并在发生后 10 个工作日内附明细票据提交审批。",
          },
        },
      ],
    },
    skills: [
      {
        key: "sow-engagement-brief",
        name: { en: "SOW & Engagement Brief", "zh-CN": "工作说明书（SOW）与立项简报" },
        description: {
          en: "When asked to draft a client engagement brief or Statement of Work from discovery notes.",
          "zh-CN": "当需要根据客户需求访谈纪要起草项目立项简报或工作说明书（SOW）时使用。",
        },
        instructions: {
          en: "Draft a structured engagement brief covering: Client Objectives, Scope & Concrete Deliverables, Out-of-Scope Boundaries, Staffing & Timeline by Phase, Fee Structure & Payment Milestones, and Key Risks/Assumptions. Flag any missing client sign-off criteria.",
          "zh-CN": "起草结构化的项目立项与 SOW 简报，涵盖：客户目标、项目范围与明确交付物、范围外边界、分阶段排期与人员配置、费用与付款里程碑、核心假设与风险。若缺少客户验收口径须明确提示。",
        },
      },
      {
        key: "client-status-report",
        name: { en: "Client Status Report", "zh-CN": "客户项目周报与里程碑汇报" },
        description: {
          en: "When asked to prepare a weekly client-ready project status report from delivery notes.",
          "zh-CN": "当需要根据交付团队进展记录整理面向客户的项目周报时使用。",
        },
        instructions: {
          en: "Produce a crisp executive client status report with: Overall RAG Status (Green/Amber/Red) & Summary, Completed This Week, Planned Next Week, RAID Log (Risks, Actions, Issues, Decisions needing client input), and Budget/Hours Burn vs. Plan. Keep tone objective and client-appropriate.",
          "zh-CN": "生成面向客户高管的精炼项目周报，包含：总体健康度（绿/黄/红）与摘要、本周完成事项、下周计划、RAID 事项清单（需客户决策的风险与依赖）、工时与预算消耗进度。措辞专业客观。",
        },
      },
    ],
    approvals: ["contract-review", "business-trip", "expense-claim"],
    customApprovals: [
      {
        slug: "engagement-signoff-discount",
        name: { en: "Engagement Sign-off & Discount Approval", "zh-CN": "项目立项与折扣审批" },
        description: {
          en: "Approve new client SOWs, fixed-fee commitments, and non-standard rate-card discounts before sending to the client.",
          "zh-CN": "在向客户发出正式报价或工作说明书前，审批新项目立项、固定总价承诺及非标费率折扣。",
        },
        category: "legal",
        formSchema: {
          amountFieldId: "contractValue",
          currencyFieldId: "currency",
          defaultCurrency: "USD",
          fields: [
            { id: "clientName", label: "Client name", type: "short_text", required: true },
            { id: "engagementTitle", label: "Engagement title", type: "short_text", required: true },
            { id: "feeStructure", label: "Fee structure", type: "single_select", required: true, options: ["Time & Materials", "Fixed Fee", "Retainer", "Milestone-Based"] },
            { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP"] },
            { id: "contractValue", label: "Total contract value", type: "currency", required: true, min: 0 },
            { id: "discountPercent", label: "Rate-card discount (%)", type: "number", required: true, min: 0, max: 100 },
            { id: "conflictCleared", label: "Conflict check completed", type: "single_select", required: true, options: ["Yes", "Pending Review"] },
            { id: "scopeSummary", label: "Deliverables, staffing & margin notes", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-practice-lead", kind: "step", label: "Practice lead review", mode: "any_one", target: { kind: "manager", level: 1 } },
            {
              id: "branch-partner-signoff",
              kind: "branch",
              label: "Partner escalation for >15% discount or >50,000 value",
              branches: [
                {
                  id: "partner-required",
                  label: "Discount > 15% or value > 50,000",
                  when: {
                    kind: "or",
                    conditions: [
                      { kind: "leaf", field: "discountPercent", op: "gt", value: 15 },
                      { kind: "leaf", field: "contractValue", op: "gt", value: 50000 },
                    ],
                  },
                  steps: [
                    { id: "step-partner", kind: "step", label: "Engagement partner sign-off", mode: "any_one", target: { kind: "department_head" } },
                  ],
                },
              ],
              defaultSteps: [],
            },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
    ],
    samples: [
      {
        key: "engagement-tracker",
        kind: "sheet",
        title: { en: "Active Engagement & Utilization Tracker", "zh-CN": "在执行咨询项目与工时追踪表" },
        summary: {
          en: "Tracks active client engagements, contract value, hours burned, utilization, and RAG health.",
          "zh-CN": "追踪在执行客户项目、合同金额、已消耗工时、利用率及健康状态。",
        },
        body: {
          en: "Client,Engagement,Fee Type,Budget (USD),Billed (USD),Utilization (%),Status\nHelios Energy,ERP Modernization,Time & Materials,185000,112000,84,Green\nVanguard Bio,Commercial Operating Model,Fixed Fee,95000,68000,79,Amber\nHarbor Retail,Pricing Analytics Sprint,Milestone-Based,64000,32000,88,Green\nMeridian Bank,Cloud Governance Advisory,Retainer,120000,90000,81,Green",
          "zh-CN": "客户名称,项目名称,计费模式,项目预算（美元）,已开票金额（美元）,工时利用率(%),健康度\n赫利俄斯能源,ERP 现代化改造,按工时计费,185000,112000,84,正常\n先锋生物,商业运营模式转型,固定总价,95000,68000,79,关注\n海港零售,定价分析冲刺项目,里程碑计费,64000,32000,88,正常\n子午线银行,云治理架构咨询,年度常年顾问,120000,90000,81,正常",
        },
      },
      {
        key: "sow-template",
        kind: "doc",
        title: { en: "Statement of Work (SOW) Template", "zh-CN": "标准工作说明书（SOW）模板" },
        summary: {
          en: "Client-ready SOW outline covering scope, milestones, acceptance criteria, staffing, and fee terms.",
          "zh-CN": "可直接用于客户签约的标准 SOW 框架，包含范围、里程碑、验收标准、人员与费用条款。",
        },
        body: {
          en: "# Statement of Work (SOW): [Client & Engagement Name]\n\n## 1. Executive Summary & Objectives\n## 2. In-Scope Deliverables & Acceptance Criteria\n- Phase 1 (Discovery & Diagnostic): [Deliverable, Owner, Target Week]\n- Phase 2 (Design & Implementation): [Deliverable, Owner, Target Week]\n## 3. Out-of-Scope & Client Responsibilities\n## 4. Team Structure & Governance Cadence\n## 5. Fees, Payment Milestones & Change Control",
          "zh-CN": "# 工作说明书（SOW）：[客户与项目名称]\n\n## 一、项目背景与核心目标\n## 二、项目范围、交付物与验收标准\n- 第一阶段（调研与诊断）：[交付物、责任人、目标周次]\n- 第二阶段（方案设计与落地）：[交付物、责任人、目标周次]\n## 三、范围外边界与客户配合事项\n## 四、团队配置与周度治理机制\n## 五、费用结构、付款里程碑与变更流程",
        },
      },
    ],
  },
  {
    id: "marketing-brand",
    name: { en: "Marketing, Brand & Growth", "zh-CN": "市场品牌与增长团队" },
    tagline: {
      en: "Brand guidelines, campaign budgets, external PR reviews, and ROI tracking.",
      "zh-CN": "品牌识别规范、营销预算审批、对外公关把关与活动 ROI 追踪。",
    },
    description: {
      en: "Sets up Brand & Creative, Demand Generation, Content & PR, and Marketing Ops departments, Brand Director and Campaign Lead roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with brand, PR, and spend rules, campaign brief & competitive skills, campaign budget/release approvals, and launch templates.",
      "zh-CN": "预置品牌创意、增长获客、内容公关与市场运营部门，设立品牌总监与活动负责人角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含品牌视觉、对外公关与预算归因规范）、活动简报与竞品评审技能、营销预算与发布审批及活动 ROI 模板。",
    },
    audience: { en: "Brand marketing, demand gen & creative studios", "zh-CN": "品牌市场、增长营销与创意内容团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "mkt-brand", code: "BRAND", name: { en: "Brand & Creative", "zh-CN": "品牌与创意部" } },
      { key: "mkt-demand", code: "DEMAND", name: { en: "Demand Generation", "zh-CN": "增长与获客部" } },
      { key: "mkt-content", code: "PR", name: { en: "Content & PR", "zh-CN": "内容与公关部" } },
      { key: "mkt-ops", code: "MOPS", name: { en: "Marketing Ops", "zh-CN": "市场运营与数据部" } },
    ],
    orgRoles: [
      {
        key: "brand-director",
        name: { en: "Brand Director", "zh-CN": "品牌总监" },
        description: { en: "Approves major campaign budgets, agency retainers, press releases, and brand identity changes.", "zh-CN": "负责大型活动预算、代理商合作、新闻稿及品牌规范变更审批。" },
        approvalLimit: { amount: 30000, currency: "USD" },
      },
      {
        key: "campaign-lead",
        name: { en: "Campaign Lead", "zh-CN": "营销活动负责人" },
        description: { en: "Approves paid media tests, event sponsorships, and regional campaign assets.", "zh-CN": "负责投放测试预算、线下活动赞助及区域营销物料审批。" },
        approvalLimit: { amount: 10000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "brand-identity-guidelines",
          title: { en: "Brand Identity & Tone Guidelines", "zh-CN": "品牌视觉识别与表达调性规范" },
          summary: {
            en: "Logo usage, typography and palette tokens, voice principles, and accessibility contrast baselines.",
            "zh-CN": "品牌标识规范、色彩与字体系统、文案表达调性及无障碍对比度要求。",
          },
          body: {
            en: "# Brand Identity & Tone Guidelines\n\n## 1. Visual Standards\n- Always pull approved SVG logos, color tokens, and slide masters from the Brand folder; never stretch, recolor, or recreate trademarks.\n- Maintain WCAG AA text contrast (>= 4.5:1) across landing pages, event banners, and social graphics.\n\n## 2. Voice & Messaging Principles\n- Write clearly, concretely, and respectfully: lead with customer outcomes rather than hype or superlatives.\n- Every quantitative product claim must cite a verified benchmark or dated internal dataset.",
            "zh-CN": "# 品牌视觉识别与表达调性规范\n\n## 一、视觉识别标准\n- 所有标志矢量文件、标准色值与演示母版统一从品牌素材库获取，严禁拉伸、擅自变色或重绘商标。\n- 落地页、活动海报与社媒配图文字对比度须符合 WCAG AA 标准（>= 4.5:1）。\n\n## 二、表达调性与文案原则\n- 坚持清晰、具体、克制的沟通风格，以客户真实收益为核心，避免浮夸与绝对化用语。\n- 所有量化数据宣称必须标注来源或内部实测日期。",
          },
        },
        {
          key: "external-pr-social-policy",
          title: { en: "External PR & Social Media Policy", "zh-CN": "对外公关与社交媒体发布制度" },
          summary: {
            en: "Spokesperson rules, customer logo permissions, press release approvals, and crisis comms protocol.",
            "zh-CN": "官方发言人机制、客户案例授权、新闻稿签批流程与舆情危机响应规范。",
          },
          body: {
            en: "# External PR & Social Media Policy\n\n## 1. Publishing & Customer References\n- Press releases, analyst briefings, and tier-1 product announcements require Brand Director and Legal/Product fact-check before publication.\n- Never publish a customer name, quote, or logo without written customer approval stored in Drive.\n\n## 2. Crisis & Sensitive Media Inquiries\n- Route all unsolicited journalist requests and public incident statements to Content & PR; do not speculate on active outages or financial projections on social channels.",
            "zh-CN": "# 对外公关与社交媒体发布制度\n\n## 一、发布审核与客户背书授权\n- 官方新闻稿、行业分析机构简报及重大产品发布须经品牌总监及产品/法务事实核验后方可发布。\n- 未取得客户书面授权并留档前，严禁对外使用客户名称、徽标或引言。\n\n## 二、媒体问询与危机公关\n- 所有突发媒体采访及敏感公共回应统一转交内容与公关部统筹，严禁在社交平台就未结案故障或财务预测发表个人猜测。",
          },
        },
        {
          key: "marketing-spend-attribution",
          title: { en: "Campaign Budget & Attribution Governance", "zh-CN": "市场投放预算与归因管理规范" },
          summary: {
            en: "UTM naming convention, pre-launch KPI targets, pacing checks, and post-campaign ROI reviews.",
            "zh-CN": "UTM 参数命名规范、活动前置 KPI 设定、预算消耗监控与结案 ROI 复盘要求。",
          },
          body: {
            en: "# Campaign Budget & Attribution Governance\n\n## 1. Tracking & Pacing\n- Every paid link, webinar registration, and partner placement must carry standardized UTM parameters (`utm_source`, `utm_medium`, `utm_campaign`) registered in Marketing Ops.\n- Campaigns with budgets > $10,000 require weekly pacing reviews and a stop-loss CAC threshold.\n\n## 2. Post-Campaign Review\n- Publish a 1-page ROI & pipeline attribution recap within 10 business days of campaign completion.",
            "zh-CN": "# 市场投放预算与归因管理规范\n\n## 一、追踪规范与节奏监控\n- 所有付费推广链接、线上研讨会报名页与渠道合作位均须配置在市场运营部备案的标准 UTM 参数。\n- 单次预算超过 10,000 美元的活动须每周复核消耗进度，并设定获客成本（CAC）止损阈值。\n\n## 二、活动结案复盘\n- 活动结束后 10 个工作日内输出一页纸 ROI 与商机归因复盘报告。",
          },
        },
      ],
    },
    skills: [
      {
        key: "campaign-brief-writer",
        name: { en: "Campaign Brief Writer", "zh-CN": "营销活动策划简报" },
        description: {
          en: "When asked to write a structured marketing campaign brief from goals and product inputs.",
          "zh-CN": "当需要根据业务目标与产品卖点撰写结构化营销活动策划简报时使用。",
        },
        instructions: {
          en: "Create a complete campaign brief with: Objective & Target KPIs, Target Audience & Persona Pain Points, Core Message & Proof Points, Channel Mix & Content Deliverables, Budget & Timeline Milestones, and Legal/Brand Review Checklist.",
          "zh-CN": "输出完整的营销活动策划简报，包含：核心目标与量化 KPI、目标受众与痛点、核心传播主张与证据点、渠道组合与内容物料清单、预算与排期里程碑、品牌与法务审核检查项。",
        },
      },
      {
        key: "competitive-messaging-review",
        name: { en: "Competitive Messaging Review", "zh-CN": "竞品传播与卖点对比评审" },
        description: {
          en: "When asked to compare product positioning, messaging, or landing-page copy against competitors.",
          "zh-CN": "当需要将产品定位、卖点文案或落地页内容与竞品进行客观对比评审时使用。",
        },
        instructions: {
          en: "Compare messaging across Positioning Claim, Target Buyer, Differentiated Proof Points, Objection Handling, and Tone Clarity. Separate verified facts from assumptions and recommend 3 sharper value-proposition edits without disparaging competitors.",
          "zh-CN": "从核心定位、目标受众、差异化证据点、常见异议回应与表达清晰度五个维度对比分析，区分已验证事实与假设，并给出 3 条更具说服力的文案优化建议，保持客观专业不贬损竞品。",
        },
      },
    ],
    approvals: ["purchase-request", "expense-claim"],
    customApprovals: [
      {
        slug: "campaign-budget-release",
        name: { en: "Campaign Budget & External Release Approval", "zh-CN": "营销预算与对外发布审批" },
        description: {
          en: "Approve paid campaign budgets, creative assets, and press or social releases prior to external launch.",
          "zh-CN": "在活动上线或对外发布前审批营销投放预算、核心创意物料及公关/社媒发布内容。",
        },
        category: "finance",
        formSchema: {
          amountFieldId: "budgetAmount",
          currencyFieldId: "currency",
          defaultCurrency: "USD",
          fields: [
            { id: "campaignName", label: "Campaign or release title", type: "short_text", required: true },
            { id: "channel", label: "Primary channel", type: "single_select", required: true, options: ["Paid Search / Social", "Press Release / PR", "Event / Webinar", "Product Launch", "Partner Co-Marketing"] },
            { id: "launchDate", label: "Planned launch date", type: "date", required: true },
            { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP"] },
            { id: "budgetAmount", label: "Total campaign budget", type: "currency", required: true, min: 0 },
            { id: "externalRelease", label: "Includes press release or customer logo?", type: "single_select", required: true, options: ["Yes", "No"] },
            { id: "kpiAndBrief", label: "Target KPIs, audience & asset summary", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-campaign-lead", kind: "step", label: "Campaign lead review", mode: "any_one", target: { kind: "manager", level: 1 } },
            {
              id: "branch-brand-director",
              kind: "branch",
              label: "Brand Director approval for >10,000 spend or external press/logo release",
              branches: [
                {
                  id: "director-signoff",
                  label: "Budget > 10,000 or external PR release",
                  when: {
                    kind: "or",
                    conditions: [
                      { kind: "leaf", field: "budgetAmount", op: "gt", value: 10000 },
                      { kind: "leaf", field: "externalRelease", op: "eq", value: "Yes" },
                    ],
                  },
                  steps: [
                    { id: "step-brand-director", kind: "step", label: "Brand director sign-off", mode: "any_one", target: { kind: "department_head" } },
                  ],
                },
              ],
              defaultSteps: [],
            },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
    ],
    samples: [
      {
        key: "campaign-roi-calendar",
        kind: "sheet",
        title: { en: "Campaign ROI & Content Calendar", "zh-CN": "营销活动 ROI 与内容排期表" },
        summary: {
          en: "Tracks active campaigns by channel, launch date, spend, qualified leads, and attributed pipeline.",
          "zh-CN": "按渠道、上线日期、投入预算、合格线索与归因商机追踪市场活动成效。",
        },
        body: {
          en: "Campaign,Channel,Launch Date,Budget (USD),Qualified Leads,Attributed Pipeline (USD),Status\nQ4 Product Launch,Product Launch,2026-10-15,18000,145,420000,Live\nEnterprise Security Webinar,Event / Webinar,2026-11-05,6500,82,215000,Completed\nSearch Brand Capture,Paid Search / Social,2026-11-01,9200,110,198000,Live\nAnnual Customer Summit,Event / Webinar,2026-12-10,24000,60,350000,Planned",
          "zh-CN": "活动名称,渠道,上线日期,预算（美元）,合格线索数,归因商机（美元）,状态\nQ4 新品发布,产品发布,2026-10-15,18000,145,420000,进行中\n企业安全专题研讨会,线上研讨会,2026-11-05,6500,82,215000,已结案\n品牌词搜索投放,付费搜索与社媒,2026-11-01,9200,110,198000,进行中\n年度客户峰会,线下峰会,2026-12-10,24000,60,350000,筹备中",
        },
      },
      {
        key: "launch-brief-template",
        kind: "doc",
        title: { en: "Product & Campaign Launch Brief", "zh-CN": "产品与营销活动发布简报模板" },
        summary: {
          en: "Reusable launch alignment doc covering target personas, core story, channels, and launch-day checklist.",
          "zh-CN": "可复用的发布协同简报，涵盖目标受众、核心叙事、传播渠道与上线日检查表。",
        },
        body: {
          en: "# Launch Brief: [Campaign / Release Name]\n\n## 1. Goal & Success Metrics\n## 2. Target Audience & Key Message\n## 3. Asset & Channel Rollout Plan\n- Owned (Blog, Docs, Email)\n- Earned (PR, Partners, Community)\n- Paid (Search, Social, Events)\n## 4. Brand, Legal & Customer Permission Checklist",
          "zh-CN": "# 发布简报：[活动或版本名称]\n\n## 一、核心目标与衡量指标\n## 二、目标受众与核心传播信息\n## 三、物料与渠道上线排期\n- 自有阵地（官网、文档、邮件）\n- 赢得媒体（公关、伙伴、社区）\n- 付费投放（搜索、社媒、活动）\n## 四、品牌、法务与客户授权检查清单",
        },
      },
    ],
  },
  {
    id: "logistics-supply",
    name: { en: "Logistics & Supply Chain", "zh-CN": "物流仓储与供应链" },
    tagline: {
      en: "Warehouse SOPs, carrier SLAs, customs controls, and freight approvals.",
      "zh-CN": "仓储收发货作业、承运商 SLA、关务合规与加急运费审批。",
    },
    description: {
      en: "Configures Warehouse Operations, Fleet & Dispatch, Procurement & Customs, and Inventory Planning departments, Supply Chain Director and Warehouse Supervisor roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with receiving, carrier SLA, and customs SOPs, escalation & SLA skills, freight approvals, and dispatch templates.",
      "zh-CN": "配置仓储作业、车队调度、采购关务与库存计划部门，设立供应链总监与仓储主管角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含仓库安全收货、承运商 SLA 与盘点关务规范）、延误升级与 SLA 审计技能、承运商与加急运费审批及货运台账模板。",
    },
    audience: { en: "3PL warehouses, freight operators & distribution networks", "zh-CN": "仓储物流、干线运输与供应链履约团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "log-warehouse", code: "WH", name: { en: "Warehouse Operations", "zh-CN": "仓储作业部" } },
      { key: "log-fleet", code: "FLEET", name: { en: "Fleet & Dispatch", "zh-CN": "车队与调度中心" } },
      { key: "log-customs", code: "CUST", name: { en: "Procurement & Customs", "zh-CN": "采购与关务部" } },
      { key: "log-inventory", code: "INV", name: { en: "Inventory Planning", "zh-CN": "库存计划部" } },
    ],
    orgRoles: [
      {
        key: "supply-chain-director",
        name: { en: "Supply Chain Director", "zh-CN": "供应链总监" },
        description: { en: "Approves carrier contracts, emergency air/expedite freight, and safety-stock policy changes.", "zh-CN": "负责承运商准入合同、紧急空运加急运费及安全库存策略调整审批。" },
        approvalLimit: { amount: 40000, currency: "USD" },
      },
      {
        key: "warehouse-supervisor",
        name: { en: "Warehouse Supervisor", "zh-CN": "仓储主管" },
        description: { en: "Approves dock overtime, packaging replenishment, and daily inventory adjustments.", "zh-CN": "负责月台加班排班、包材补货及日常库存盘盈亏核销审批。" },
        approvalLimit: { amount: 8000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "warehouse-safety-receiving-sop",
          title: { en: "Warehouse Safety & Receiving SOP", "zh-CN": "仓库安全与收货入库标准作业规范" },
          summary: {
            en: "Forklift aisle safety, dock chocking, inbound count/damage inspection, and put-away SLA.",
            "zh-CN": "叉车通道安全、月台轮挡确认、入库点验破损拍照与上架时效规范。",
          },
          body: {
            en: "# Warehouse Safety & Receiving SOP\n\n## 1. Dock & Forklift Safety\n- Chock trailer wheels and verify dock-lock engagement before any forklift enters a container.\n- High-visibility vests and safety footwear are mandatory on the warehouse floor; pedestrians stay inside marked walkways.\n\n## 2. Inbound Receiving & Discrepancy Handling\n- Verify seal numbers, pallet counts, and carton condition against the Bill of Lading (BoL) before signing.\n- Photograph any shortage or visible damage on the dock, note exceptions on the Proof of Delivery (PoD), and open a discrepancy ticket within 2 hours.\n- Complete WMS scan and put-away within 8 business hours of dock receipt.",
            "zh-CN": "# 仓库安全与收货入库标准作业规范\n\n## 一、月台与叉车作业安全\n- 叉车进入货柜前必须放置车轮止动器并确认月台锁止指示正常。\n- 仓库作业区全程穿戴高可见反光背心与防砸劳保鞋，行人严格走人行通道。\n\n## 二、收货清点与异常处理\n- 签收前核对封条号、托盘件数及外箱完好度是否与提单（BoL）一致。\n- 发现短少或破损须在月台现场拍照留证并在签收单（PoD）注明异常，2 小时内发起异常单。\n- 收货完成后 8 个工作小时内完成系统扫码入库与上架。",
          },
        },
        {
          key: "carrier-sla-claims-policy",
          title: { en: "Carrier SLA & Freight Claims Policy", "zh-CN": "承运商 SLA 与货运理赔管理制度" },
          summary: {
            en: "On-time delivery targets, temperature/chain-of-custody alerts, freight claim filing windows, and carrier reviews.",
            "zh-CN": "干线准时交付标准、在途温控与交接告警、货损理赔时效及承运商月度考核。",
          },
          body: {
            en: "# Carrier SLA & Freight Claims Policy\n\n## 1. Carrier Service Benchmarks\n- Standard linehaul on-time pickup and delivery SLA: >= 97%; expedited shipments: >= 99%.\n- Carriers must transmit milestone scans (Picked Up, In Transit, Out for Delivery, PoD) within 4 hours of each event.\n\n## 2. Claims & Emergency Rerouting\n- File formal freight loss/damage claims with photos, commercial invoice, and annotated PoD within 5 business days of delivery.\n- Emergency air or dedicated-truck expedites exceeding $5,000 require Supply Chain Director approval prior to dispatch.",
            "zh-CN": "# 承运商 SLA 与货运理赔管理制度\n\n## 一、承运商履约基线\n- 标准干线准时提货与送达率 SLA >= 97%；加急件准时率 >= 99%。\n- 承运商须在揽收、在途、派送、签收节点发生后 4 小时内回传状态轨迹。\n\n## 二、货损理赔与紧急改派\n- 发生货损或丢件须在送达后 5 个工作日内附现场照片、商业发票与异常签收单正式发起理赔。\n- 单票超过 5,000 美元的紧急空运或专车加急调拨须经供应链总监事前审批。",
          },
        },
        {
          key: "cold-chain-customs-compliance",
          title: { en: "Inventory Cycle Count & Customs Documentation Standard", "zh-CN": "库存循环盘点与关务单证合规规范" },
          summary: {
            en: "ABC cycle-count cadence, shrinkage reconciliation, HS-code verification, and export document archive.",
            "zh-CN": "ABC 分类循环盘点周期、账实差异复核、HS 编码校验与进出口报关单证归档。",
          },
          body: {
            en: "# Inventory Cycle Count & Customs Documentation Standard\n\n## 1. ABC Cycle Counting\n- Count Class-A SKUs monthly, Class-B quarterly, and Class-C semi-annually; maintain inventory record accuracy >= 99.5%.\n- Adjustments exceeding $2,500 require Warehouse Supervisor review and Finance notification.\n\n## 2. Customs & Trade Compliance\n- Verify HS tariff codes, country of origin, and commercial invoice values at least 24 hours before international tender.\n- Retain customs declarations, packing lists, and certificates of origin for 5 years.",
            "zh-CN": "# 库存循环盘点与关务单证合规规范\n\n## 一、ABC 分类循环盘点\n- A 类高价值/高频 SKU 按月盘点，B 类按季盘点，C 类每半年盘点，库存账实准确率目标 >= 99.5%。\n- 单次盘盈亏金额超过 2,500 美元须经仓储主管复核并抄送财务部。\n\n## 二、关务单证合规\n- 跨境发运前至少 24 小时复核商品 HS 税则号、原产地声明与商业发票金额。\n- 报关单、装箱单及原产地证明须归档保存不少于 5 年。",
          },
        },
      ],
    },
    skills: [
      {
        key: "shipment-delay-escalation",
        name: { en: "Shipment Delay Escalation", "zh-CN": "货运延误升级与应急通报" },
        description: {
          en: "When asked to draft a shipment delay escalation brief or recovery plan for delayed freight.",
          "zh-CN": "当需要针对延误货物起草升级通报或应急补救方案时使用。",
        },
        instructions: {
          en: "Summarize delayed shipments with: Shipment/PO IDs, Root Cause (carrier, customs, dock), Customer or Production Impact, Recovery Options (with incremental cost and revised ETA), and Immediate Owner Actions. Highlight any expedite needing director sign-off.",
          "zh-CN": "整理货运延误升级简报，涵盖：运单/订单编号、延误根因（承运商/清关/月台）、对客户或产线的影响、备选补救方案（含额外运费与更新 ETA）及责任人立即行动项，并标出需总监审批的加急调拨。",
        },
      },
      {
        key: "supplier-sla-audit",
        name: { en: "Supplier SLA Audit", "zh-CN": "承运商与供应商 SLA 履约审计" },
        description: {
          en: "When asked to audit carrier or logistics vendor performance against SLA benchmarks.",
          "zh-CN": "当需要对照 SLA 标准审计承运商或物流服务商的准点率、货损率与账单准确性时使用。",
        },
        instructions: {
          en: "Evaluate each carrier/vendor across On-Time Delivery %, Damage/Claim Rate, Invoice Accuracy, and Lane Cost Variance. Identify underperforming lanes, quantify claim recoveries due, and propose concrete quarterly review actions.",
          "zh-CN": "从准时送达率、货损理赔率、运费账单准确率及线路成本偏差四个维度评估承运商表现，识别薄弱线路、测算待追偿理赔金额，并输出季度复盘改进措施。",
        },
      },
    ],
    approvals: ["purchase-request", "contract-review"],
    customApprovals: [
      {
        slug: "carrier-emergency-freight",
        name: { en: "Carrier Onboarding & Emergency Freight Approval", "zh-CN": "承运商准入与加急运费审批" },
        description: {
          en: "Approve new logistics carriers or expedited air/dedicated-truck freight spend above standard lane budgets.",
          "zh-CN": "审批新承运商准入或超出标准干线预算的加急空运/专车运费申请。",
        },
        category: "procurement",
        formSchema: {
          amountFieldId: "estimatedCost",
          currencyFieldId: "currency",
          defaultCurrency: "USD",
          fields: [
            { id: "requestType", label: "Request type", type: "single_select", required: true, options: ["Carrier Onboarding", "Emergency Air Freight", "Dedicated Truck Expedite", "Customs Brokerage Waiver"] },
            { id: "carrierName", label: "Carrier / logistics partner", type: "short_text", required: true },
            { id: "routeLane", label: "Origin -> destination lane", type: "short_text", required: true },
            { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP"] },
            { id: "estimatedCost", label: "Estimated freight or annual spend", type: "currency", required: true, min: 0 },
            { id: "slaCommit", label: "Committed transit ETA / SLA", type: "short_text", required: true },
            { id: "justification", label: "Operational impact & root cause", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-wh-supervisor", kind: "step", label: "Warehouse / dispatch supervisor review", mode: "any_one", target: { kind: "manager", level: 1 } },
            {
              id: "branch-sc-director",
              kind: "branch",
              label: "Supply Chain Director sign-off for >5,000 or new carrier",
              branches: [
                {
                  id: "director-required",
                  label: "Cost > 5,000 or carrier onboarding",
                  when: {
                    kind: "or",
                    conditions: [
                      { kind: "leaf", field: "estimatedCost", op: "gt", value: 5000 },
                      { kind: "leaf", field: "requestType", op: "eq", value: "Carrier Onboarding" },
                    ],
                  },
                  steps: [
                    { id: "step-sc-director", kind: "step", label: "Supply chain director approval", mode: "any_one", target: { kind: "department_head" } },
                  ],
                },
              ],
              defaultSteps: [],
            },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
    ],
    samples: [
      {
        key: "inventory-freight-ledger",
        kind: "sheet",
        title: { en: "Inventory & Freight Dispatch Ledger", "zh-CN": "库存与干线货运台账" },
        summary: {
          en: "Live dispatch and hub stock ledger tracking carrier lanes, units shipped, freight cost, and SLA status.",
          "zh-CN": "追踪各分仓出库批次、承运线路、发运件数、运费成本与履约状态。",
        },
        body: {
          en: "Shipment ID,Origin Hub,Destination,Carrier,Units,Freight Cost (USD),SLA Status\nSHP-2026-801,Shenzhen Hub,Los Angeles DC,Pacific Linehaul,4200,3850,On Time\nSHP-2026-802,Rotterdam Hub,Berlin Regional,EuroFreight,1850,1420,On Time\nSHP-2026-803,Chicago Hub,Dallas Store DC,Midwest Express,2600,2190,Delayed - Weather\nSHP-2026-804,Shanghai Bonded,Tokyo Hub,Nippon Air Cargo,640,4980,Expedited",
          "zh-CN": "运单编号,发运枢纽,目的地,承运商,发运件数,运费（美元）,履约状态\nSHP-2026-801,深圳枢纽仓,洛杉矶配送中心,太平洋干线,4200,3850,准时\nSHP-2026-802,鹿特丹枢纽仓,柏林区域仓,欧洲快运,1850,1420,准时\nSHP-2026-803,芝加哥枢纽仓,达拉斯门店仓,中西部专线,2600,2190,天气延误\nSHP-2026-804,上海保税仓,东京枢纽仓,东亚航空货运,640,4980,加急运输",
        },
      },
      {
        key: "dispatch-sop-doc",
        kind: "doc",
        title: { en: "Outbound Dispatch & Dock Handover SOP", "zh-CN": "出库调度与月台交接作业指导书" },
        summary: {
          en: "Step-by-step staging, seal verification, manifest sign-off, and exception escalation checklist.",
          "zh-CN": "涵盖备货复核、铅封核验、交接单签字及异常上报的标准化月台出库作业步骤。",
        },
        body: {
          en: "# Outbound Dispatch & Dock Handover SOP\n\n## 1. Wave Pick & Staging Verification\n- Confirm pallet wrap integrity, shipping labels, and hazmat/fragile markings in staging lane.\n## 2. Trailer Inspection & Loading\n- Inspect trailer floor, roof leaks, and temperature pre-cool (if cold chain) before loading.\n## 3. Seal & Manifest Handover\n- Apply numbered security seal, photograph loaded tail, obtain driver signature on BoL, and post departure scan within 30 minutes.",
          "zh-CN": "# 出库调度与月台交接作业指导书\n\n## 一、波次拣货与集货复核\n- 核验托盘缠膜紧固度、唛头标签及易碎/温控标识与出库波次一致。\n## 二、车厢查验与装车\n- 装车前检查车厢底板、防雨密封及冷链预冷温度达标。\n## 三、铅封与单证交接\n- 施加编号防伪铅封、拍摄满载尾照，与司机双签提单并在 30 分钟内回传发车扫描。",
        },
      },
    ],
  },
  {
    id: "construction-engineering",
    name: { en: "Construction & Project Contracting", "zh-CN": "建筑工程与项目管理" },
    tagline: {
      en: "Jobsite HSE safety, BOQ cost control, variation orders, and subcontractor QA.",
      "zh-CN": "施工现场 HSE 安全、工程量造价管控、变更签证审批与分包质量验收。",
    },
    description: {
      en: "Establishes Site Operations, Quantity Surveying & Costing, HSE Safety & QA, and Subcontracting & Procurement departments, Project Director/HSE/QS roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with HSE, variation-order, and QA manuals, site-report & VO skills, variation/payment approvals, and BOQ/inspection templates.",
      "zh-CN": "配置现场施工、造价合约、HSE 安全质量与分包采购部门，设立工程总监、现场安全官与首席造价师角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含施工 HSE 手册、变更签证与分包验收制度）、施工日报与签证摘要技能、变更签证与进度款审批及 BOQ 造价模板。",
    },
    audience: { en: "General contractors, EPC firms & civil engineering teams", "zh-CN": "建筑总包、EPC 工程与施工项目管理团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "con-site", code: "SITE", name: { en: "Site Operations", "zh-CN": "现场施工管理部" } },
      { key: "con-qs", code: "QS", name: { en: "Quantity Surveying & Costing", "zh-CN": "造价与合约计量部" } },
      { key: "con-hse", code: "HSE", name: { en: "HSE Safety & QA", "zh-CN": "HSE 安全与质量监督部" } },
      { key: "con-subcon", code: "SUB", name: { en: "Subcontracting & Procurement", "zh-CN": "分包与物资采购部" } },
    ],
    orgRoles: [
      {
        key: "project-director",
        name: { en: "Project Director", "zh-CN": "工程项目总监" },
        description: { en: "Approves variation orders, interim payment certificates, and major subcontract awards.", "zh-CN": "负责工程变更签证、进度款支付证书及重大分包合同审批。" },
        approvalLimit: { amount: 100000, currency: "USD" },
      },
      {
        key: "site-hse-officer",
        name: { en: "Site HSE Officer", "zh-CN": "现场安全官（HSE）" },
        description: { en: "Issues permit-to-work clearances, audits jobsite compliance, and holds stop-work authority.", "zh-CN": "负责高危作业许可签发、现场安全巡查并享有直接停工整改权。" },
      },
      {
        key: "lead-qs",
        name: { en: "Lead Quantity Surveyor", "zh-CN": "首席造价工程师" },
        description: { en: "Verifies BOQ measurements, variation valuations, and subcontractor progress claims.", "zh-CN": "负责工程量清单核量、变更签证核价及分包进度款审定。" },
        approvalLimit: { amount: 25000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "jobsite-hse-manual",
          title: { en: "Jobsite HSE Safety Manual", "zh-CN": "施工现场 HSE 安全生产手册" },
          summary: {
            en: "Daily toolbox talks, permit-to-work controls, fall/excavation protection, and stop-work authority.",
            "zh-CN": "班前安全交底、高危作业许可、高处与深基坑防护及停工整改机制。",
          },
          body: {
            en: "# Jobsite HSE Safety Manual\n\n## 1. Site Induction & Daily Controls\n- Zero site entry without completed HSE safety induction, hard hat, high-visibility vest, and steel-toe boots.\n- Foremen run and log a 10-minute toolbox talk at the start of every shift covering active crane lifts, excavations, and weather hazards.\n\n## 2. Permit-to-Work (PTW) High-Risk Activities\n- Excavation > 1.5m, working at height > 2m, hot work, and heavy crane lifts require a daily PTW countersigned by the Site HSE Officer.\n- Any worker or supervisor may exercise immediate Stop-Work Authority when unsafe conditions arise; report every near-miss or injury within 1 hour.",
            "zh-CN": "# 施工现场 HSE 安全生产手册\n\n## 一、入场安全交底与日常管控\n- 未完成入场安全培训或未规范佩戴安全帽、反光背心与防砸劳保鞋的人员严禁进入作业区。\n- 各班组长每班开工前须组织 10 分钟班前安全交底并签到，重点提示吊装、基坑及天气风险。\n\n## 二、高危作业许可（PTW）\n- 深度超过 1.5 米基坑作业、2 米以上高处作业、动火及大型吊装必须办理现场安全官会签的当日作业许可。\n- 现场任何人员发现重大安全隐患均有权立即叫停作业；所有未遂或伤害事件须在 1 小时内上报。",
          },
        },
        {
          key: "variation-order-policy",
          title: { en: "Variation Order & Change Control Policy", "zh-CN": "工程变更签证（VO）与索赔控制制度" },
          summary: {
            en: "Written instruction gate, 7-day cost/schedule valuation window, QS verification, and payment certificate rules.",
            "zh-CN": "书面变更指令门禁、7 日造价与工期评估窗口、造价核量及进度款支付证书规范。",
          },
          body: {
            en: "# Variation Order & Change Control Policy\n\n## 1. No Verbal Variations\n- Site teams never execute extra-contractual work without a written Engineer's Instruction or Emergency Safety Directive.\n- Submit preliminary cost and critical-path schedule impact within 7 calendar days of instruction.\n\n## 2. Valuation & Certification\n- Lead Quantity Surveyor prices every Variation Order (VO) against contracted BOQ rates first, or transparent star-rate build-ups with 3 supplier quotes.\n- Variation Orders and Interim Payment Certificates (IPCs) above $25,000 require Project Director approval prior to client or subcontractor release.",
            "zh-CN": "# 工程变更签证（VO）与索赔控制制度\n\n## 一、杜绝口头变更\n- 除紧急抢险安全指令外，未收到书面工程变更指令前严禁擅自施工合同外内容。\n- 收到变更指令后 7 个自然日内须提交初步造价测算与关键线路工期影响评估。\n\n## 二、核价与进度款签批\n- 首席造价工程师优先按原合同 BOQ 综合单价核价；无对应子目时须附三家询价底稿形成补充单价。\n- 金额超过 25,000 美元的变更签证或进度款支付证书须经工程项目总监签批后方可对外发出。",
          },
        },
        {
          key: "subcontractor-qa-handover",
          title: { en: "Subcontractor Qualification & Quality Inspection Standard", "zh-CN": "分包商准入与工程质量验收规范" },
          summary: {
            en: "License and insurance verification, hold-point QA sign-offs, RFI turnaround, and punch-list closure.",
            "zh-CN": "分包资质与保险核验、隐蔽工程停工待检点（Hold Point）、RFI 响应与尾项销项管理。",
          },
          body: {
            en: "# Subcontractor Qualification & Quality Inspection Standard\n\n## 1. Pre-Mobilization Qualification\n- Verify trade licenses, workers' compensation insurance, and prior HSE record before issuing Notice to Proceed.\n\n## 2. Hold-Point Inspections & Punch Lists\n- Concealed works (rebar, waterproofing, MEP pressure tests) require documented QA sign-off and date-stamped photos before pour or closure.\n- Track handover defects on a central snag/punch list with 7-day remediation SLA before releasing retention.",
            "zh-CN": "# 分包商准入与工程质量验收规范\n\n## 一、进场前资质审核\n- 签发进场通知前须核验分包商专业承包资质、安全生产许可证、工程保险及过往安全记录。\n\n## 二、隐蔽工程停工待检与销项闭环\n- 钢筋绑扎、防水及机电试压等隐蔽工程封闭前必须完成质量停工待检点签字及带时间戳影像留存。\n- 竣工移交前建立统一缺陷销项清单，7 日内完成整改复验后方可释放质保金。",
          },
        },
      ],
    },
    skills: [
      {
        key: "site-daily-progress",
        name: { en: "Site Daily Progress Brief", "zh-CN": "施工现场日报汇总" },
        description: {
          en: "When asked to compile a daily construction site progress brief from foreman logs and inspection notes.",
          "zh-CN": "当需要根据施工员日志与现场巡检记录整理每日施工进度简报时使用。",
        },
        instructions: {
          en: "Produce a structured Site Daily Progress Brief with: Weather & Workforce Headcount by Trade, Work Completed Today by WBS Zone, HSE & Quality Observations (flagging any stop-work or open PTW), Material Deliveries & Equipment Status, and Blockers / RFIs Requiring Decision.",
          "zh-CN": "按标准结构生成施工日报：天气与各工种出勤人数、按 WBS 区域划分的当日完成工程量、HSE 安全与质量巡查情况（标出停工项或待批作业许可）、物资到场与机械状态、待协调阻塞项与 RFI。",
        },
      },
      {
        key: "variation-order-summary",
        name: { en: "Variation Order Summary", "zh-CN": "工程变更签证与造价影响摘要" },
        description: {
          en: "When asked to summarize a construction variation order, cost build-up, or schedule claim for sign-off.",
          "zh-CN": "当需要整理工程变更签证（VO）的变更原因、造价测算及工期影响供领导审批时使用。",
        },
        instructions: {
          en: "Summarize the Variation Order covering: Reference & Originating Instruction, Technical Scope Delta, BOQ Cost Breakdown vs. Contract Contingency, Critical-Path Schedule Impact (days), Supporting Evidence Check (drawings, quotes, site photos), and Recommended Commercial Disposition.",
          "zh-CN": "整理变更签证摘要，涵盖：签证编号与指令来源、技术范围变化、BOQ 造价明细及对预备费影响、关键线路工期影响（天）、附件完整性检查（图纸/询价单/现场照片）及商务审批建议。",
        },
      },
    ],
    approvals: ["contract-review", "purchase-request"],
    customApprovals: [
      {
        slug: "variation-order-payment-cert",
        name: { en: "Variation Order & Progress Payment Certificate", "zh-CN": "工程变更签证与进度款支付审批" },
        description: {
          en: "Approve construction variation orders and subcontractor interim progress payment certificates after QS verification.",
          "zh-CN": "在造价工程师核量后，审批工程变更签证（VO）及分包商阶段进度款支付证书。",
        },
        category: "finance",
        formSchema: {
          amountFieldId: "claimAmount",
          currencyFieldId: "currency",
          defaultCurrency: "USD",
          fields: [
            { id: "projectCode", label: "Project / WBS code", type: "short_text", required: true },
            { id: "certificateType", label: "Certificate type", type: "single_select", required: true, options: ["Variation Order (VO)", "Interim Payment Certificate (IPC)", "Retention Release"] },
            { id: "contractor", label: "Subcontractor / trade package", type: "short_text", required: true },
            { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP"] },
            { id: "claimAmount", label: "Verified net amount", type: "currency", required: true, min: 0 },
            { id: "scheduleImpactDays", label: "Schedule impact (days)", type: "number", required: true, min: 0 },
            { id: "qsVerification", label: "QS measurement & QA sign-off summary", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-qs-review", kind: "step", label: "Lead QS / site manager verification", mode: "any_one", target: { kind: "manager", level: 1 } },
            {
              id: "branch-project-director",
              kind: "branch",
              label: "Project Director sign-off above 25,000 or schedule impact > 0",
              branches: [
                {
                  id: "director-approval",
                  label: "Amount > 25,000 or schedule impact > 0 days",
                  when: {
                    kind: "or",
                    conditions: [
                      { kind: "leaf", field: "claimAmount", op: "gt", value: 25000 },
                      { kind: "leaf", field: "scheduleImpactDays", op: "gt", value: 0 },
                    ],
                  },
                  steps: [
                    { id: "step-project-director", kind: "step", label: "Project director approval", mode: "any_one", target: { kind: "department_head" } },
                  ],
                },
              ],
              defaultSteps: [],
            },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
    ],
    samples: [
      {
        key: "boq-milestone-tracker",
        kind: "sheet",
        title: { en: "BOQ & Milestone Cost Tracker", "zh-CN": "工程量清单（BOQ）与里程碑造价追踪表" },
        summary: {
          en: "Tracks WBS trade packages, contract budget, approved variations, certified spend, and % completion.",
          "zh-CN": "按分部分项工程追踪合同预算、已批变更签证、累计产值认证及形象进度。",
        },
        body: {
          en: "WBS Code,Trade Package,Contract Budget (USD),Approved VO (USD),Certified To Date (USD),Complete (%),Status\nWBS-100,Site Preparation & Piling,420000,18500,438500,100,Completed\nWBS-200,Structural Concrete & Steel,1250000,42000,875000,68,On Track\nWBS-300,MEP & HVAC Rough-In,680000,0,204000,30,In Progress\nWBS-400,Facade & Glazing,540000,12000,81000,15,Submittal Review",
          "zh-CN": "WBS 编码,分包工程项,合同预算（美元）,已批变更（美元）,累计已认证（美元）,完工进度(%),状态\nWBS-100,场地平整与桩基工程,420000,18500,438500,100,已完工\nWBS-200,主体混凝土与钢结构,1250000,42000,875000,68,正常推进\nWBS-300,机电与暖通预埋,680000,0,204000,30,施工中\nWBS-400,幕墙与门窗工程,540000,12000,81000,15,深化图审批",
        },
      },
      {
        key: "site-inspection-checklist",
        kind: "doc",
        title: { en: "Daily Site Safety & QA Inspection Checklist", "zh-CN": "施工现场每日安全与质量巡检清单" },
        summary: {
          en: "Daily walkthrough checklist covering PPE, permits, scaffolding/excavations, and QA hold points.",
          "zh-CN": "涵盖劳保穿戴、高危作业许可、脚手架基坑防护及质量待检点的每日巡检清单。",
        },
        body: {
          en: "# Daily Site Safety & QA Inspection Checklist\n\n## 1. Morning HSE Walk\n- [ ] Toolbox talk signed for all active crews\n- [ ] Active PTW permits posted at hot-work, lift, and excavation zones\n- [ ] Guardrails, toe-boards, and harness anchor points verified\n## 2. Quality Hold-Point Checks\n- [ ] Material test certificates verified against approved submittals\n- [ ] Rebar spacing / MEP pressure tests signed prior to concealment\n## 3. Corrective Actions & Follow-Up Owner",
          "zh-CN": "# 施工现场每日安全与质量巡检清单\n\n## 一、晨间 HSE 安全巡检\n- [ ] 各在场班组已完成班前安全交底签字\n- [ ] 动火、吊装与基坑作业区均已张贴当日有效作业许可\n- [ ] 临边防护栏杆、踢脚板及安全带挂点核验合格\n## 二、工程质量待检点核查\n- [ ] 进场主材出厂合格证与报审资料核对一致\n- [ ] 钢筋间距与机电试压等隐蔽前检验已完成签认\n## 三、隐患整改与闭环责任人",
        },
      },
    ],
  },
  {
    id: "healthcare-clinic",
    name: { en: "Healthcare & Clinic Operations", "zh-CN": "医疗诊所与健康服务" },
    tagline: {
      en: "Patient privacy, clinical quality SOPs, pharmacy requisitions, and shift rosters.",
      "zh-CN": "患者隐私合规、临床质控与院感消毒规范、耗材请购审批与诊所排班。",
    },
    description: {
      en: "Configures Clinical Operations, Nursing & Patient Care, Medical Records & Privacy, and Pharmacy & Supplies departments, Medical Director/Ops/Privacy roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with privacy, sterilization, and cold-chain policies, handover & FAQ skills, medical supply/incident approvals, and roster/intake templates.",
      "zh-CN": "配置临床医疗、护理服务、病案隐私与药房耗材部门，设立医疗总监、运营经理与隐私合规官角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含患者隐私、院感消毒与药品冷链规范）、交接简报与患者指引技能、耗材请购与不良事件审批及排班库存模板。",
    },
    audience: { en: "Outpatient clinics, medical groups & wellness practices", "zh-CN": "门诊医疗机构、专科诊所与健康管理团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "hc-clinical", code: "CLIN", name: { en: "Clinical Operations", "zh-CN": "临床医疗部" } },
      { key: "hc-nursing", code: "NURS", name: { en: "Nursing & Patient Care", "zh-CN": "护理与患者服务部" } },
      { key: "hc-records", code: "HIM", name: { en: "Medical Records & Privacy", "zh-CN": "病案与隐私合规部" } },
      { key: "hc-pharmacy", code: "PHARM", name: { en: "Pharmacy & Supplies", "zh-CN": "药房与医疗耗材部" } },
    ],
    orgRoles: [
      {
        key: "medical-director",
        name: { en: "Medical Director", "zh-CN": "医疗总监" },
        description: { en: "Approves clinical protocols, controlled supply requisitions, and clinical incident reviews.", "zh-CN": "负责临床诊疗规范、重点医疗耗材采购及临床不良事件复核审批。" },
        approvalLimit: { amount: 25000, currency: "USD" },
      },
      {
        key: "clinic-ops-manager",
        name: { en: "Clinic Operations Manager", "zh-CN": "诊所运营经理" },
        description: { en: "Approves routine clinic supplies, nurse/front-desk shift coverage, and facility maintenance.", "zh-CN": "负责日常耗材补货、护理与前台排班调休及诊所设施维护审批。" },
        approvalLimit: { amount: 10000, currency: "USD" },
      },
      {
        key: "privacy-compliance-officer",
        name: { en: "Privacy Compliance Officer", "zh-CN": "隐私与医疗合规官" },
        description: { en: "Audits patient record access, disclosure requests, and privacy incident containment.", "zh-CN": "负责患者病历访问审计、信息调阅合规与隐私事件处置审查。" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "patient-privacy-policy",
          title: { en: "Patient Privacy & Record Handling Policy", "zh-CN": "患者隐私保护与病历管理制度" },
          summary: {
            en: "Minimum-necessary record access, identity verification, de-identification rules, and breach reporting.",
            "zh-CN": "病历最小必要访问、患者身份核验、内部沟通脱敏原则及隐私泄露上报机制。",
          },
          body: {
            en: "# Patient Privacy & Record Handling Policy\n\n## 1. Minimum Necessary Access\n- Access patient records solely for active clinical care, billing, or authorized quality audits; never look up family, colleagues, or non-assigned patients.\n- Verify two patient identifiers (full name + date of birth) before releasing test results or updating contact details.\n\n## 2. Clean Communication & Breach Response\n- Never place identifiable patient details (PHI) in general chat rooms, unencrypted personal devices, or external AI prompts.\n- Report any misdirected record, lost chart, or unauthorized access to the Privacy Compliance Officer within 2 hours.",
            "zh-CN": "# 患者隐私保护与病历管理制度\n\n## 一、最小必要访问与身份核验\n- 仅限因当次诊疗、结算或授权质控需要查阅患者病历，严禁私自查询亲友、同事或非经管患者档案。\n- 交付检查报告或变更联系方式前须核验至少两项患者身份标识（姓名 + 出生日期）。\n\n## 二、脱敏沟通与隐私事件响应\n- 严禁在公共群聊、未加密个人设备或外部 AI 工具中粘贴可识别患者身份的健康信息。\n- 发生报告误发、病历遗失或越权访问须在 2 小时内上报隐私与医疗合规官。",
          },
        },
        {
          key: "clinical-sterilization-sop",
          title: { en: "Clinical Quality & Sterilization SOP", "zh-CN": "临床质量控制与院感消毒规范" },
          summary: {
            en: "Hand hygiene, exam-room turnover, autoclave spore testing, sharps disposal, and audit logs.",
            "zh-CN": "手卫生标准、诊室一患一消、高压灭菌生物监测、锐器处置与院感台账。",
          },
          body: {
            en: "# Clinical Quality & Sterilization SOP\n\n## 1. Infection Prevention & Turnover\n- Perform alcohol-rub or soap hand hygiene before and after every patient encounter.\n- Sanitize exam tables, vitals cuffs, and high-touch surfaces with hospital-grade disinfectant between every patient.\n\n## 2. Instrument Sterilization & Sharps\n- Log every autoclave cycle with chemical indicator strip results; run weekly biological spore tests and quarantine loads on any failed indicator.\n- Seal and replace sharps containers at the 3/4 fill line.",
            "zh-CN": "# 临床质量控制与院感消毒规范\n\n## 一、院感防控与诊室消毒\n- 严格执行接触患者前后手卫生规范。\n- 坚持「一患一消」原则，每位患者离开后使用医用级消毒剂擦拭诊疗床、血压袖带及高频接触表面。\n\n## 二、器械灭菌与锐器管理\n- 每次高压蒸汽灭菌须记录化学指示卡结果，每周开展生物孢子监测，监测异常批次立即隔离复消。\n- 锐器盒盛满至四分之三警示线时须立即封口更换。",
          },
        },
        {
          key: "medication-cold-chain-policy",
          title: { en: "Medication Cold-Chain & Incident Escalation Policy", "zh-CN": "药品冷链存储与不良事件上报规范" },
          summary: {
            en: "Twice-daily refrigerator logging, FEFO expiry checks, controlled stock counts, and non-punitive incident reporting.",
            "zh-CN": "每日两次冷藏温控登记、近效期先出（FEFO）、精麻物资盘点与非惩罚性不良事件上报。",
          },
          body: {
            en: "# Medication Cold-Chain & Incident Escalation Policy\n\n## 1. Cold-Chain & Expiry Control\n- Log vaccine and biologic refrigerator temperatures (2°C–8°C) twice daily (08:30 and 16:30); quarantine stock and alert Pharmacy Lead immediately on any excursion.\n- Rotate supplies using First-Expired, First-Out (FEFO) and pull items within 30 days of expiration.\n\n## 2. Clinical Incident Learning\n- Submit any medication error, patient fall, or equipment malfunction via Clinical Incident Review within the same shift in a non-punitive safety culture.",
            "zh-CN": "# 药品冷链存储与不良事件上报规范\n\n## 一、冷链温控与效期管理\n- 每日 08:30 与 16:30 两次登记疫苗与生物制剂冷藏箱温度（2°C–8°C），发生超温立即隔离药品并通报药房负责人。\n- 耗材与药品严格遵循「近效期先出（FEFO）」原则，提前 30 天下架近效期品项。\n\n## 二、非惩罚性不良事件上报\n- 发生用药差错、患者跌倒或设备故障须于当班内提交临床不良事件复核，秉持安全改进而非指责文化。",
          },
        },
      ],
    },
    skills: [
      {
        key: "clinical-handover-summary",
        name: { en: "Clinical Handover Summary", "zh-CN": "班次交接与运营简报" },
        description: {
          en: "When asked to compile a de-identified shift handover or clinic operational summary.",
          "zh-CN": "当需要整理脱敏后的诊所班次交接简报或每日门诊运营摘要时使用。",
        },
        instructions: {
          en: "Compile an operational clinic shift handover covering: Appointment Volume & Wait-Time Bottlenecks, Room/Equipment Readiness, Cold-Chain & Supply Alerts, Open Follow-Up Tasks (using visit codes only — never include patient names or identifiable PHI), and Escalations for the Medical Director.",
          "zh-CN": "整理诊所班次运营交接简报，涵盖：门诊量与候诊拥堵点、诊室与设备就绪状态、冷链温控与耗材低库存预警、待跟进事项（仅使用脱敏就诊号，严禁包含患者姓名或隐私信息）及需医疗总监关注事项。",
        },
      },
      {
        key: "patient-faq-draft",
        name: { en: "Patient FAQ Draft", "zh-CN": "患者就诊指引与常见问题起草" },
        description: {
          en: "When asked to draft plain-language patient preparation instructions, clinic hours, or intake FAQs.",
          "zh-CN": "当需要起草通俗易懂的患者就诊须知、检查前准备或诊所常见问题解答时使用。",
        },
        instructions: {
          en: "Write clear, empathetic, plain-language patient guidance organized into Before Your Visit, What to Bring, Check-In & Wait Expectations, Billing/Insurance Basics, and When to Seek Urgent Care. Add a reminder that clinical instructions are subject to Medical Director approval before distribution.",
          "zh-CN": "以清晰、温和、通俗的语言编写患者就诊指南，按就诊前准备、需携带证件、签到与候诊说明、费用与医保说明、紧急情况就医提示组织结构，并提醒正式发放前须经医疗总监审核。",
        },
      },
    ],
    approvals: ["purchase-request", "leave-request"],
    customApprovals: [
      {
        slug: "medical-supply-requisition",
        name: { en: "Medical Supply Requisition", "zh-CN": "医疗耗材与药品请购审批" },
        description: {
          en: "Request replenishment of clinical consumables, vaccines, or diagnostic reagents with cold-chain and urgency routing.",
          "zh-CN": "发起临床耗材、疫苗或检验试剂补货请购，按金额、冷链要求与紧急程度自动路由审批。",
        },
        category: "procurement",
        formSchema: {
          amountFieldId: "totalCost",
          currencyFieldId: "currency",
          defaultCurrency: "USD",
          fields: [
            { id: "clinicUnit", label: "Clinic unit", type: "single_select", required: true, options: ["Primary Care", "Nursing & Procedure", "Pharmacy", "Lab & Diagnostics"] },
            { id: "urgency", label: "Urgency", type: "single_select", required: true, options: ["Routine Restock", "Priority (48h)", "Emergency"] },
            { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP"] },
            { id: "totalCost", label: "Estimated order total", type: "currency", required: true, min: 0 },
            { id: "coldChainRequired", label: "Cold-chain storage required?", type: "single_select", required: true, options: ["Yes (2-8C)", "No"] },
            { id: "clinicalJustification", label: "Items, lot/par justification & supplier", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-ops-manager", kind: "step", label: "Clinic operations / pharmacy review", mode: "any_one", target: { kind: "manager", level: 1 } },
            {
              id: "branch-medical-director",
              kind: "branch",
              label: "Medical Director sign-off for >3,000 or emergency requisition",
              branches: [
                {
                  id: "director-signoff",
                  label: "Total > 3,000 or Emergency",
                  when: {
                    kind: "or",
                    conditions: [
                      { kind: "leaf", field: "totalCost", op: "gt", value: 3000 },
                      { kind: "leaf", field: "urgency", op: "eq", value: "Emergency" },
                    ],
                  },
                  steps: [
                    { id: "step-medical-director", kind: "step", label: "Medical director approval", mode: "any_one", target: { kind: "department_head" } },
                  ],
                },
              ],
              defaultSteps: [],
            },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
      {
        slug: "clinical-incident-review",
        name: { en: "Clinical Incident Review", "zh-CN": "临床不良事件复核审批" },
        description: {
          en: "Log and route de-identified clinical safety or near-miss incidents for Medical Director and quality review.",
          "zh-CN": "登记并路由脱敏后的临床安全事件或未遂事件，由医疗总监与质控负责人完成闭环复核。",
        },
        category: "legal",
        formSchema: {
          fields: [
            { id: "incidentDate", label: "Incident date", type: "date", required: true },
            { id: "severity", label: "Severity level", type: "single_select", required: true, options: ["Near Miss", "Minor (No Harm)", "Moderate", "Critical / Sentinel"] },
            { id: "departmentUnit", label: "Clinical area", type: "short_text", required: true },
            { id: "patientPrivacyCheck", label: "Confirmed zero identifiable PHI in form?", type: "single_select", required: true, options: ["Yes - De-identified"] },
            { id: "summary", label: "De-identified event summary & immediate containment", type: "paragraph", required: true },
            { id: "preventiveAction", label: "Proposed preventive update", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-nurse-ops", kind: "step", label: "Unit supervisor review", mode: "any_one", target: { kind: "manager", level: 1 } },
            { id: "step-med-director", kind: "step", label: "Medical director & quality closure", mode: "any_one", target: { kind: "department_head" } },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
    ],
    samples: [
      {
        key: "shift-roster-supply-sheet",
        kind: "sheet",
        title: { en: "Clinic Shift Roster & Supply Inventory", "zh-CN": "诊所排班与医疗耗材库存表" },
        summary: {
          en: "Tracks critical medical consumables against par levels, expiry dates, cold-chain flags, and reorder status.",
          "zh-CN": "跟踪关键医疗耗材与药品的安全库存线、效期、冷链标识及补货状态。",
        },
        body: {
          en: "Item Code,Supply Name,Category,Par Level,On Hand,Nearest Expiry,Reorder Status\nMED-101,Nitrile Exam Gloves (Box),PPE,120,96,2028-04-30,OK\nMED-204,Sterile Dressing Kits,Procedure,60,22,2027-02-15,Reorder Now\nMED-310,Seasonal Flu Vaccine (2-8C),Cold Chain,80,74,2026-12-31,Monitor Expiry\nMED-405,Rapid Strep Test Strips,Diagnostics,50,48,2027-08-31,OK",
          "zh-CN": "编码,物资名称,分类,安全库存线,现有库存,最近效期,补货状态\nMED-101,一次性丁腈检查手套（盒）,防护耗材,120,96,2028-04-30,充足\nMED-204,无菌换药包,处置耗材,60,22,2027-02-15,立即补货\nMED-310,季节性流感疫苗（2-8°C）,冷链药品,80,74,2026-12-31,关注效期\nMED-405,快速链球菌检测试纸,检验试剂,50,48,2027-08-31,充足",
        },
      },
      {
        key: "clinic-intake-guide",
        kind: "doc",
        title: { en: "Patient Intake & Triage Front-Desk Guide", "zh-CN": "门诊前台接诊与分诊服务指引" },
        summary: {
          en: "Standard front-desk check-in steps, two-identifier verification, red-flag triage symptoms, and privacy cues.",
          "zh-CN": "标准化前台签到流程、双标识核验、危急症状快速分诊提示及隐私保护话术。",
        },
        body: {
          en: "# Patient Intake & Triage Front-Desk Guide\n\n## 1. Arrival & Two-Identifier Verification\n- Greet patients warmly and verify full name and date of birth privately.\n- Confirm insurance/billing details and signed consent forms prior to rooming.\n## 2. Red-Flag Immediate Triage\n- Alert the charge nurse immediately for chest pain, acute shortness of breath, severe bleeding, or altered consciousness.\n## 3. Waiting Area Privacy\n- Keep monitors angled away from public counters and call patients by first name only.",
          "zh-CN": "# 门诊前台接诊与分诊服务指引\n\n## 一、签到与双标识身份核验\n- 热情接待就诊者，低声核对姓名与出生日期两项身份信息。\n- 安排候诊前确认费用/医保信息及知情同意书签署完整。\n## 二、危急症状立即分诊\n- 遇胸痛、急性呼吸困难、严重出血或意识障碍患者，立即通知值班护士启动优先抢救分诊。\n## 三、候诊区隐私保护\n- 前台屏幕背向候诊区摆放，叫号时避免高声披露患者敏感诊断信息。",
        },
      },
    ],
  },
  {
    id: "education-training",
    name: { en: "Education & Training Institution", "zh-CN": "教育培训与教研机构" },
    tagline: {
      en: "Academic standards, admissions tracking, syllabus design, and cohort operations.",
      "zh-CN": "教学质量标准、招生报名追踪、课程大纲教研与班级教务运营。",
    },
    description: {
      en: "Sets up Curriculum & Faculty, Admissions & Enrollment, Student Success, and Campus Operations departments, Academic Dean/Admissions/Coordinator roles, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) with grading, conduct/refund, and course standards, syllabus & cohort skills, course-launch & refund approvals, and enrollment/blueprint templates.",
      "zh-CN": "配置教研师资、招生报名、学员服务与校区教务部门，设立教务长、招生负责人与班主任协调员角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含教学评分、学员准则与退费及新课评审规范）、大纲生成与班级进度技能、新课立项与奖学金退费审批及招生蓝图模板。",
    },
    audience: { en: "Schools, corporate academies & vocational training institutes", "zh-CN": "教培机构、职业学院与企业大学教研团队" },
    defaultComponents: ALL_COMPONENTS,
    departments: [
      { key: "edu-faculty", code: "FAC", name: { en: "Curriculum & Faculty", "zh-CN": "教研与师资部" } },
      { key: "edu-admissions", code: "ADM", name: { en: "Admissions & Enrollment", "zh-CN": "招生与报名部" } },
      { key: "edu-student", code: "STU", name: { en: "Student Success", "zh-CN": "学员服务与督学部" } },
      { key: "edu-campus", code: "CAMP", name: { en: "Campus Operations", "zh-CN": "校区与教务运营部" } },
    ],
    orgRoles: [
      {
        key: "academic-dean",
        name: { en: "Academic Dean", "zh-CN": "教务长" },
        description: { en: "Approves new course launches, faculty contracts, and academic policy exceptions.", "zh-CN": "负责新课程立项开班、师资聘用及教学考核例外审批。" },
        approvalLimit: { amount: 20000, currency: "USD" },
      },
      {
        key: "admissions-lead",
        name: { en: "Admissions Lead", "zh-CN": "招生负责人" },
        description: { en: "Approves scholarship grants, tuition refunds, and cohort enrollment caps.", "zh-CN": "负责奖学金发放、学费退费及班级招生名额调整审批。" },
        approvalLimit: { amount: 8000, currency: "USD" },
      },
      {
        key: "program-coordinator",
        name: { en: "Program Coordinator", "zh-CN": "教务班主任负责人" },
        description: { en: "Approves classroom supplies, cohort events, and student schedule transfers.", "zh-CN": "负责教学物资申领、班级活动支出及学员转班申请审批。" },
        approvalLimit: { amount: 3000, currency: "USD" },
      },
    ],
    policiesDrive: {
      driveName: POLICIES_DRIVE_NAME,
      memberRole: "viewer",
      documents: [
        {
          key: "academic-grading-policy",
          title: { en: "Academic Standards & Grading Policy", "zh-CN": "教学质量标准与考核评分制度" },
          summary: {
            en: "Attendance thresholds, transparent grading rubrics, assignment turnaround SLA, and academic integrity.",
            "zh-CN": "出勤结业要求、透明评分量规、作业批改时效与学术诚信准则。",
          },
          body: {
            en: "# Academic Standards & Grading Policy\n\n## 1. Grading Transparency & Feedback SLA\n- Every syllabus must publish grading weights and rubric criteria before Day 1 of the cohort.\n- Instructors return graded assignments and written feedback within 5 business days of submission.\n\n## 2. Completion & Academic Integrity\n- Certificate completion requires >= 80% attendance and >= 75% weighted assessment score unless an approved accommodation applies.\n- Plagiarism or unauthorized impersonation triggers Academic Dean review with clear appeal rights.",
            "zh-CN": "# 教学质量标准与考核评分制度\n\n## 一、评分透明与批改时效\n- 所有课程须在开班前公布考核权重与评分标准量规。\n- 授课教师与助教须在学员提交作业后 5 个工作日内完成批改并给出书面反馈。\n\n## 二、结业条件与学术诚信\n- 除经批准的特殊豁免外，获取结业证书须同时满足出勤率 >= 80% 且综合考核成绩 >= 75 分。\n- 发现抄袭或代考行为须提交教务长复核，并保障学员书面申诉权利。",
          },
        },
        {
          key: "student-conduct-refund-policy",
          title: { en: "Student Code of Conduct & Refund Policy", "zh-CN": "学员行为准则与退费管理制度" },
          summary: {
            en: "Respectful learning community rules, tiered tuition refund windows, deferrals, and scholarship criteria.",
            "zh-CN": "友善学习社区规范、阶梯退费时间窗口、休学延期与奖学金评审口径。",
          },
          body: {
            en: "# Student Code of Conduct & Refund Policy\n\n## 1. Community Conduct\n- Foster a respectful, inclusive classroom and online forum; harassment, disruption, or unauthorized redistribution of copyrighted courseware is prohibited.\n\n## 2. Tuition Refunds & Cohort Deferrals\n- Full refund (100%): requested >= 7 days prior to cohort start.\n- Partial refund (75%): requested within the first 7 calendar days after cohort launch; prorated or deferral credit thereafter.\n- All scholarships and refunds above $1,000 require Admissions Lead and Finance approval.",
            "zh-CN": "# 学员行为准则与退费管理制度\n\n## 一、学习社区行为准则\n- 维护尊重、友善、互助的课堂与线上社区氛围，严禁骚扰、扰乱教学秩序或私自传播受版权保护的课程讲义。\n\n## 二、阶梯退费与延期政策\n- 开班前 7 日及以上申请退费：退还 100% 学费。\n- 开班后 7 个自然日内申请退费：退还 75% 学费；超出窗口期原则上按剩余课时折算或提供一次免费延期转班。\n- 所有奖学金及超过 1,000 美元的退费须经招生负责人与财务审批。",
          },
        },
        {
          key: "faculty-prep-materials-guide",
          title: { en: "Course Approval & Instructional Material Standard", "zh-CN": "新课评审与讲义版权管理规范" },
          summary: {
            en: "Pre-launch pilot syllabus review, accessibility guidelines, IP ownership, and end-of-cohort NPS updates.",
            "zh-CN": "新课开班前试讲评审、无障碍课件规范、讲义版权归属与结课 NPS 迭代机制。",
          },
          body: {
            en: "# Course Approval & Instructional Material Standard\n\n## 1. New Course Readiness Gate\n- Submit syllabus outline, learning outcomes, assessment plan, and instructor bio for Academic Dean approval at least 30 days before admissions launch.\n\n## 2. Materials & Continuous Improvement\n- Use properly licensed media and readable slide fonts (>= 18pt); review end-of-cohort NPS and completion metrics within 10 business days to schedule curriculum updates.",
            "zh-CN": "# 新课评审与讲义版权管理规范\n\n## 一、新课开班准入门禁\n- 招生启动前至少 30 天须提交课程大纲、学习目标、考核方案与讲师资质供教务长审批。\n\n## 二、讲义合规与教学迭代\n- 课件配图与案例须确保合法版权授权且字号清晰（>= 18pt）；每期结课后 10 个工作日内复盘学员 NPS 与完课率并迭代教研内容。",
          },
        },
      ],
    },
    skills: [
      {
        key: "syllabus-lesson-outline",
        name: { en: "Syllabus & Lesson Outline", "zh-CN": "课程大纲与课时教案生成" },
        description: {
          en: "When asked to design a structured course syllabus or weekly lesson plan from learning objectives.",
          "zh-CN": "当需要根据教学目标与学员基础设计结构化课程大纲或每周课时教案时使用。",
        },
        instructions: {
          en: "Draft a structured syllabus with: Target Learner Profile & Prerequisites, Measurable Learning Outcomes, Module-by-Module Schedule (topics, activities, estimated study hours), Assessment & Grading Rubric, and Required Readings/Tools.",
          "zh-CN": "生成结构化课程大纲，包含：目标学员画像与先修要求、可衡量的学习目标、分模块课时安排（主题、互动练习与学时）、考核与评分量规、推荐资料与工具清单。",
        },
      },
      {
        key: "cohort-progress-digest",
        name: { en: "Cohort Progress Digest", "zh-CN": "班级学习进度与出勤周报" },
        description: {
          en: "When asked to summarize cohort attendance, assignment completion, and at-risk learners.",
          "zh-CN": "当需要汇总班级出勤率、作业提交率与待重点帮扶学员动态时使用。",
        },
        instructions: {
          en: "Summarize cohort health covering: Attendance & Assignment Completion Rates vs. Target, Top Learning Highlights, At-Risk Learner Flags (use anonymized student IDs and concrete support actions), Upcoming Deadlines, and Instructor/Ops Follow-Ups.",
          "zh-CN": "生成班级教学进度周报，包含：出勤率与作业完成率对比基线、本周教学亮点、滞后学员预警（使用学号并注明帮扶动作）、近期考核节点及教务与讲师待办事项。",
        },
      },
    ],
    approvals: ["purchase-request", "leave-request"],
    customApprovals: [
      {
        slug: "course-launch-approval",
        name: { en: "New Course Launch Approval", "zh-CN": "新课程立项与开班审批" },
        description: {
          en: "Review and approve a new course syllabus, instructor staffing, and target enrollment before opening admissions.",
          "zh-CN": "在启动对外招生前审批新课程大纲、授课讲师安排与预期招生容量。",
        },
        category: "hr",
        formSchema: {
          fields: [
            { id: "courseTitle", label: "Course title", type: "short_text", required: true },
            { id: "modality", label: "Delivery format", type: "single_select", required: true, options: ["In-Person", "Live Online", "Hybrid", "Self-Paced + Coaching"] },
            { id: "targetCohortSize", label: "Target cohort seats", type: "number", required: true, min: 1, max: 500 },
            { id: "launchDate", label: "Planned cohort start date", type: "date", required: true },
            { id: "instructorLead", label: "Lead instructor", type: "short_text", required: true },
            { id: "syllabusSummary", label: "Learning outcomes, duration & assessment summary", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-faculty-lead", kind: "step", label: "Curriculum lead review", mode: "any_one", target: { kind: "manager", level: 1 } },
            { id: "step-academic-dean", kind: "step", label: "Academic dean sign-off", mode: "any_one", target: { kind: "department_head" } },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
      {
        slug: "scholarship-refund-approval",
        name: { en: "Scholarship & Refund Approval", "zh-CN": "奖学金与退费审批" },
        description: {
          en: "Approve merit/need scholarships and student tuition refunds in line with the institutional refund schedule.",
          "zh-CN": "按机构奖学金口径与阶梯退费制度审批奖学金发放及学员退费申请。",
        },
        category: "finance",
        formSchema: {
          amountFieldId: "amount",
          currencyFieldId: "currency",
          defaultCurrency: "USD",
          fields: [
            { id: "requestKind", label: "Request kind", type: "single_select", required: true, options: ["Merit Scholarship", "Need-Based Aid", "Full Tuition Refund", "Partial Tuition Refund"] },
            { id: "cohortCode", label: "Cohort / course code", type: "short_text", required: true },
            { id: "currency", label: "Currency", type: "single_select", required: true, options: ["USD", "CNY", "EUR", "GBP"] },
            { id: "amount", label: "Grant or refund amount", type: "currency", required: true, min: 0 },
            { id: "policyBasis", label: "Policy eligibility window", type: "single_select", required: true, options: ["Within Standard Window", "Exception Requested"] },
            { id: "rationale", label: "Supporting rationale & student ID", type: "paragraph", required: true },
          ],
        },
        chainSpec: {
          nodes: [
            { id: "step-coordinator", kind: "step", label: "Program coordinator / admissions review", mode: "any_one", target: { kind: "manager", level: 1 } },
            {
              id: "branch-admissions-dean",
              kind: "branch",
              label: "Escalate above 1,000 or policy exception",
              branches: [
                {
                  id: "escalate-high",
                  label: "Amount > 1,000 or policy exception",
                  when: {
                    kind: "or",
                    conditions: [
                      { kind: "leaf", field: "amount", op: "gt", value: 1000 },
                      { kind: "leaf", field: "policyBasis", op: "eq", value: "Exception Requested" },
                    ],
                  },
                  steps: [
                    { id: "step-dean-admissions", kind: "step", label: "Admissions lead / dean sign-off", mode: "any_one", target: { kind: "department_head" } },
                  ],
                },
              ],
              defaultSteps: [],
            },
          ],
        },
        specialCases: defaultSpecialCases(),
      },
    ],
    samples: [
      {
        key: "enrollment-cohort-tracker",
        kind: "sheet",
        title: { en: "Enrollment & Cohort Completion Tracker", "zh-CN": "招生报名与班级结业追踪表" },
        summary: {
          en: "Tracks active cohorts, seat capacity, enrollment counts, tuition collected, and attendance/completion.",
          "zh-CN": "追踪在授班级名额容量、实际报名人数、实收学费与出勤完课率。",
        },
        body: {
          en: "Cohort Code,Program Name,Capacity,Enrolled,Tuition Collected (USD),Completion (%),Status\nCOH-2026-F1,Applied Data Analytics,40,38,76000,92,Active\nCOH-2026-F2,Product Management Intensive,30,27,54000,89,Active\nCOH-2026-F3,Enterprise AI Fluency,50,46,69000,95,Completing\nCOH-2027-W1,Full-Stack Engineering Lab,35,21,52500,0,Enrolling",
          "zh-CN": "班级编码,课程项目,名额容量,已报名人数,实收学费（美元）,完课率(%),状态\nCOH-2026-F1,应用数据分析实战班,40,38,76000,92,授课中\nCOH-2026-F2,产品经理进阶训练营,30,27,54000,89,授课中\nCOH-2026-F3,企业 AI 实战研修班,50,46,69000,95,即将结业\nCOH-2027-W1,全栈工程实验室,35,21,52500,0,招生中",
        },
      },
      {
        key: "course-blueprint-doc",
        kind: "doc",
        title: { en: "New Course Curriculum Blueprint", "zh-CN": "新课程设计与教研蓝图模板" },
        summary: {
          en: "Standard faculty blueprint aligning learner outcomes, weekly syllabus, rubrics, and launch readiness.",
          "zh-CN": "对齐学习目标、周度大纲、考核量规与开班准备度的标准教研蓝图。",
        },
        body: {
          en: "# Course Blueprint: [Course Name]\n\n## 1. Learner Persona & Prerequisites\n## 2. Measurable Learning Outcomes\n## 3. Weekly Module Map\n- Week 1: Foundations & Diagnostic Check\n- Week 2–4: Guided Labs & Peer Feedback\n- Final Week: Capstone Presentation & Rubric Grading\n## 4. Assessment Weights & Completion Criteria",
          "zh-CN": "# 课程教研蓝图：[课程名称]\n\n## 一、目标学员画像与前置要求\n## 二、可衡量的核心学习目标\n## 三、分周课程模块地图\n- 第 1 周：核心基础与入学诊断\n- 第 2–4 周：实战实验与同伴互评\n- 结业周：综合项目答辩与量规评分\n## 四、考核权重与结业标准",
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
      en: "Provisions Northstar Meridian Co. (Sales, Finance, Engineering, HR), functional roles with DoA limits, a governed Policies Organization Shared Drive (Policies, Templates & Standards — read-only for all members with controlled publishing) seeded with travel, contract, and remote-security handbooks, end-to-end demo skills, approvals, and sample files.",
      "zh-CN": "一键部署「北辰经纬科技」模拟企业（销售、财务、研发、人力资源），配置分级权责角色、受治理的「公司制度」组织共享盘（制度、模板与规范，全员只读且受控发布，含差旅、合同与远程安全手册）、全流程 AI 技能、报销与合同审批及示例业务文件。",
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
            en: "# Northstar Meridian Travel & Expense Policy\n\n## 1. Receipt & Lodging Limits\n- Itemized receipts are required for every expense above $25.\n- Standard lodging cap: $250/night excluding taxes.\n\n## 2. Escalation & Audit Controls\n- Claims above $2,000 escalate automatically to Finance Partner.\n- Duplicate receipts and split claims are automatically flagged during pre-review.",
            "zh-CN": "# 北辰经纬差旅与费用报销制度\n\n## 一、票据与住宿标准\n- 单笔超过 25 美元须提供合规明细发票。\n- 标准住宿上限 250 美元/晚（不含税）。\n\n## 二、升级审批与风控\n- 超过 2,000 美元的报销单须升级至财务合作伙伴审批。\n- 预审阶段自动核查重复票据与拆单报销。",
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
            en: "# Contract Review Routing Playbook\n\n## 1. Standard Routing\n- Standard mutual NDAs without redlines route directly to Sales Ops for same-day signature.\n\n## 2. Legal & Finance Escalation\n- Contracts >= $50,000 or containing custom indemnity/liability clauses route to Legal Counsel and Finance Partner for joint sign-off.",
            "zh-CN": "# 合同审查路由手册\n\n## 一、常规快速通道\n- 无修改的标准双向保密协议（NDA）由销售运营当日直接处理。\n\n## 二、法务与财务会签通道\n- 合同金额 >= 50,000 美元或含定制赔偿/责任条款的协议须路由至法务顾问与财务合作伙伴联合会签。",
          },
        },
        {
          key: "sim-doc-remote-security",
          title: { en: "Remote Work & Information Security Handbook", "zh-CN": "远程办公与信息安全手册" },
          summary: {
            en: "Async decision norms, MFA baseline, customer data boundaries, and 2-hour incident reporting.",
            "zh-CN": "异步书面决策规范、多因素认证基线、客户数据边界与 2 小时安全上报要求。",
          },
          body: {
            en: "# Northstar Meridian Remote Work & Information Security Handbook\n\n## 1. Written-First Collaboration\n- Document cross-team decisions in shared Drive docs with one named owner and effective date.\n\n## 2. Security & Data Boundaries\n- Enable MFA on every work account and store customer contracts only in governed workspace drives.\n- Report suspected security incidents or lost devices within 2 hours.",
            "zh-CN": "# 北辰经纬远程办公与信息安全手册\n\n## 一、书面优先协作\n- 跨部门决策统一沉淀在共享云盘文档中，明确唯一责任人与生效日期。\n\n## 二、安全与数据红线\n- 所有工作账号须开启多因素认证，客户合同与报价文件仅存于受治理的工作空间云盘。\n- 疑似安全事件或设备遗失须在 2 小时内上报。",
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
  const approvals = includeApprovals
    ? [
        ...pack.approvals,
        ...(pack.customApprovals ?? []).map((item) => localizeStarterPackText(item.name, locale)),
      ]
    : [];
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
    description: "Lists all 16 available enterprise starter packs with their bilingual descriptions, default components, resource counts, and whether each pack is currently applied or removed in the caller's organization.",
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
