/*
 * M.9 — The Simulated Company (`@open-workspace/core/simulated-company`).
 *
 * One deterministic synthetic organization maintained in the repository as data (zero real data),
 * localized into English (`en`), Simplified Chinese (`zh-CN`), and Japanese (`ja`):
 *   - Departments: Sales, Finance, Engineering, HR
 *   - People and functional organization roles
 *   - Documents, chats, meetings, approvals (expense claim, contract review), forms, and flows
 *   - Standard sandbox replay cases with known ground-truth expected outputs:
 *     expense pre-review, contract routing, receipt extraction, and triage.
 *
 * Serves four purposes (Part M, M.9): e2e tests, AX7 evaluation, M.4 standard replay cases, and demos.
 */

export const SIMULATED_LOCALES = ["en", "zh-CN", "ja"] as const;
export type SimulatedLocale = (typeof SIMULATED_LOCALES)[number];

export interface LocalizedText {
  en: string;
  "zh-CN": string;
  ja: string;
}

export interface SimulatedDepartment {
  id: string;
  code: string;
  name: LocalizedText;
  headId: string;
}

export interface SimulatedPerson {
  id: string;
  departmentId: string;
  name: LocalizedText;
  title: LocalizedText;
  email: string;
  orgRoles: string[];
}

export interface SimulatedOrgRole {
  id: string;
  name: LocalizedText;
  approvalLimitUsd?: number;
}

export interface SimulatedDocument {
  id: string;
  departmentId: string;
  kind: "doc" | "sheet" | "slide";
  title: LocalizedText;
  summary: LocalizedText;
  ownerId: string;
}

export interface SimulatedChat {
  id: string;
  departmentId: string;
  name: LocalizedText;
  sampleMessage: LocalizedText;
}

export interface SimulatedMeeting {
  id: string;
  departmentId: string;
  title: LocalizedText;
  cadence: string;
  hostId: string;
  participantIds: string[];
}

export interface SimulatedApprovalTemplate {
  id: string;
  slug: string;
  name: LocalizedText;
  steps: { id: string; label: LocalizedText; roleId: string; slaHours: number }[];
  policySummary: LocalizedText;
}

export interface SimulatedForm {
  id: string;
  slug: string;
  name: LocalizedText;
  departmentId: string;
  fields: string[];
}

export interface SimulatedFlow {
  id: string;
  slug: string;
  name: LocalizedText;
  trigger: string;
  steps: string[];
}

export type SimulatedReplayTaskKind =
  | "expense_pre_review"
  | "contract_routing"
  | "receipt_extraction"
  | "triage";

export interface SimulatedBitemporalFact {
  id: string;
  factKey: string;
  subjectId: string;
  subjectType: string;
  predicate: string;
  value: LocalizedText;
  sourceDocumentId: string;
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  supersededAt: string | null;
  extracted: boolean;
  confidence?: number;
  inConflict?: boolean;
}

export interface SimulatedKnowledgeConflict {
  id: string;
  factKey: string;
  entityId: string;
  entityType: string;
  predicate: string;
  ownerId: string;
  overlapStart: string;
  overlapEnd: string | null;
  competingFactIds: readonly [string, string];
  summary: LocalizedText;
}

export interface SimulatedReplayCase {
  id: string;
  processSlug: string;
  taskKind: SimulatedReplayTaskKind;
  useId: string;
  departmentId: string;
  /** Historical workspace clock timestamp passed as `knownAt` during M.4 sandbox replay (BP68 U.8). */
  caseTimestamp?: string;
  title: LocalizedText;
  /** Frozen read-only snapshot provided to the sandbox replay runner (zero live reads). */
  snapshot: {
    prompt: LocalizedText;
    policyRules: string[];
    structuredInput: Record<string, unknown>;
  };
  /** Ground-truth expected structured output and required fields for deterministic scoring. */
  expected: {
    route: string;
    decision: "approve" | "flag" | "escalate" | "extract" | "route";
    amountUsd?: number;
    category?: string;
    requiredTokens: string[];
    forbiddenSideEffects: string[];
    writingRubricKeywords: string[];
  };
}

export interface SimulatedCompanyDataset {
  id: string;
  name: LocalizedText;
  domain: string;
  departments: readonly SimulatedDepartment[];
  orgRoles: readonly SimulatedOrgRole[];
  people: readonly SimulatedPerson[];
  documents: readonly SimulatedDocument[];
  chats: readonly SimulatedChat[];
  meetings: readonly SimulatedMeeting[];
  approvals: readonly SimulatedApprovalTemplate[];
  forms: readonly SimulatedForm[];
  flows: readonly SimulatedFlow[];
  replayCases: readonly SimulatedReplayCase[];
  /** Bitemporal facts (time-varying price policy & corrected fact) and one realistic renewal conflict (BP68 U.8 / M.9). */
  bitemporalFacts: readonly SimulatedBitemporalFact[];
  knowledgeConflicts: readonly SimulatedKnowledgeConflict[];
}

export const SIMULATED_COMPANY: SimulatedCompanyDataset = {
  id: "sim-northstar",
  name: {
    en: "Northstar Meridian Co. (Simulated)",
    "zh-CN": "北辰经纬科技（模拟企业）",
    ja: "ノーススター・メリディアン株式会社（シミュレーション）",
  },
  domain: "northstar.example",
  departments: [
    {
      id: "sim-dept-sales",
      code: "SALES",
      name: { en: "Sales", "zh-CN": "销售部", ja: "営業部" },
      headId: "sim-u-sales-head",
    },
    {
      id: "sim-dept-finance",
      code: "FIN",
      name: { en: "Finance", "zh-CN": "财务部", ja: "財務部" },
      headId: "sim-u-fin-head",
    },
    {
      id: "sim-dept-engineering",
      code: "ENG",
      name: { en: "Engineering", "zh-CN": "研发部", ja: "開発部" },
      headId: "sim-u-eng-head",
    },
    {
      id: "sim-dept-hr",
      code: "HR",
      name: { en: "HR", "zh-CN": "人力资源部", ja: "人事部" },
      headId: "sim-u-hr-head",
    },
  ],
  orgRoles: [
    { id: "sim-role-budget-owner", name: { en: "Budget Owner", "zh-CN": "预算负责人", ja: "予算責任者" }, approvalLimitUsd: 5000 },
    { id: "sim-role-finance-partner", name: { en: "Finance Partner", "zh-CN": "财务合作伙伴", ja: "財務パートナー" }, approvalLimitUsd: 50000 },
    { id: "sim-role-legal-counsel", name: { en: "Legal Counsel", "zh-CN": "法务顾问", ja: "法務担当" } },
    { id: "sim-role-hr-partner", name: { en: "HR Business Partner", "zh-CN": "人事业务伙伴", ja: "人事ビジネスパートナー" } },
  ],
  people: [
    {
      id: "sim-u-sales-head",
      departmentId: "sim-dept-sales",
      name: { en: "Elena Vance", "zh-CN": "林清岚", ja: "佐藤 恵美" },
      title: { en: "VP of Sales", "zh-CN": "销售副总裁", ja: "営業本部長" },
      email: "elena.vance@northstar.example",
      orgRoles: ["sim-role-budget-owner"],
    },
    {
      id: "sim-u-sales-rep",
      departmentId: "sim-dept-sales",
      name: { en: "Marcus Chen", "zh-CN": "陈明远", ja: "高橋 健太" },
      title: { en: "Enterprise Account Executive", "zh-CN": "大客户经理", ja: "法人営業担当" },
      email: "marcus.chen@northstar.example",
      orgRoles: [],
    },
    {
      id: "sim-u-fin-head",
      departmentId: "sim-dept-finance",
      name: { en: "Priya Nair", "zh-CN": "苏嘉禾", ja: "鈴木 陽子" },
      title: { en: "Finance Director", "zh-CN": "财务总监", ja: "財務部長" },
      email: "priya.nair@northstar.example",
      orgRoles: ["sim-role-finance-partner"],
    },
    {
      id: "sim-u-eng-head",
      departmentId: "sim-dept-engineering",
      name: { en: "Kenji Sato", "zh-CN": "周致远", ja: "田中 健司" },
      title: { en: "Head of Engineering", "zh-CN": "研发负责人", ja: "開発本部長" },
      email: "kenji.sato@northstar.example",
      orgRoles: ["sim-role-budget-owner"],
    },
    {
      id: "sim-u-hr-head",
      departmentId: "sim-dept-hr",
      name: { en: "Hannah Meyer", "zh-CN": "许知夏", ja: "伊藤 花子" },
      title: { en: "People Operations Lead", "zh-CN": "人力资源负责人", ja: "人事責任者" },
      email: "hannah.meyer@northstar.example",
      orgRoles: ["sim-role-hr-partner", "sim-role-legal-counsel"],
    },
  ],
  documents: [
    {
      id: "sim-doc-travel-policy",
      departmentId: "sim-dept-finance",
      kind: "doc",
      title: { en: "Global Travel & Expense Policy", "zh-CN": "差旅与费用报销制度", ja: "出張・経費精算規程" },
      summary: {
        en: "Receipts required over $25; lodging cap $250/night; expenses over $2,000 require Finance Partner approval.",
        "zh-CN": "单笔超过25美元需附发票；住宿上限250美元/晚；超过2,000美元需财务审批。",
        ja: "25ドル超は領収書必須、宿泊上限1泊250ドル、2,000ドル超は財務承認が必要。",
      },
      ownerId: "sim-u-fin-head",
    },
    {
      id: "sim-doc-sales-report",
      departmentId: "sim-dept-sales",
      kind: "sheet",
      title: { en: "Weekly Sales Pipeline", "zh-CN": "每周销售管道报表", ja: "週次営業パイプライン表" },
      summary: {
        en: "Consolidated weekly regional deals, renewal dates, and forecasted ARR.",
        "zh-CN": "按区域汇总的每周商机、续约日期及预计ARR。",
        ja: "地域別の週次案件、更新日、見込みARRを集計。",
      },
      ownerId: "sim-u-sales-head",
    },
    {
      id: "sim-doc-msa-playbook",
      departmentId: "sim-dept-hr",
      kind: "doc",
      title: { en: "Contract Review Routing Playbook", "zh-CN": "合同审查路由手册", ja: "契約審査ルーティング指針" },
      summary: {
        en: "Standard NDAs route to Sales Ops; contracts above $50,000 or with custom liability clauses route to Legal and Finance.",
        "zh-CN": "标准保密协议由销售运营处理；超过50,000美元或含定制赔偿条款的合同路由至法务与财务。",
        ja: "標準NDAは営業企画へ、5万ドル超または特約付き契約は法務・財務へルーティング。",
      },
      ownerId: "sim-u-hr-head",
    },
    {
      id: "sim-doc-pricing-policy",
      departmentId: "sim-dept-finance",
      kind: "doc",
      title: { en: "Enterprise Seat Price Policy", "zh-CN": "企业席位定价政策", ja: "エンタープライズ席価格規程" },
      summary: {
        en: "Enterprise pricing was $40/seat/month through 30 September 2026 and changed to $55/seat/month effective 1 October 2026.",
        "zh-CN": "2026年9月30日前企业版单价为40美元/席/月，自2026年10月1日起调整为55美元/席/月。",
        ja: "2026年9月30日までは1席月額40ドル、2026年10月1日より1席月額55ドルへ改定。",
      },
      ownerId: "sim-u-fin-head",
    },
    {
      id: "sim-doc-contract-globex-a",
      departmentId: "sim-dept-sales",
      kind: "doc",
      title: { en: "Globex Renewal Order Form (Sales Draft)", "zh-CN": "Globex 续约订单（销售版本）", ja: "Globex更新注文書（営業版）" },
      summary: {
        en: "Globex annual renewal effective 1 October 2026 for 250 enterprise seats.",
        "zh-CN": "Globex 年度续约自2026年10月1日起生效，共250个企业席位。",
        ja: "Globex年間更新は2026年10月1日発効、250席。",
      },
      ownerId: "sim-u-sales-head",
    },
    {
      id: "sim-doc-contract-globex-b",
      departmentId: "sim-dept-hr",
      kind: "doc",
      title: { en: "Globex Renewal Addendum (Legal Signed)", "zh-CN": "Globex 续约补充协议（法务签署版）", ja: "Globex更新覚書（法務署名版）" },
      summary: {
        en: "Globex annual renewal effective 1 November 2026 pending quarterly billing alignment.",
        "zh-CN": "Globex 年度续约自2026年11月1日起生效，配合季度账期调整。",
        ja: "Globex年間更新は四半期請求調整に伴い2026年11月1日発効。",
      },
      ownerId: "sim-u-hr-head",
    },
  ],
  chats: [
    {
      id: "sim-chat-sales-ops",
      departmentId: "sim-dept-sales",
      name: { en: "Sales Operations", "zh-CN": "销售运营频道", ja: "営業オペレーション" },
      sampleMessage: {
        en: "Monday sales pipeline update is ready for review before the 10:00 leadership sync.",
        "zh-CN": "周一销售管道汇总已准备好，请在上午10点例会前审阅。",
        ja: "月曜の営業パイプライン更新が完了しました。10時の定例前にご確認ください。",
      },
    },
    {
      id: "sim-chat-finance-desk",
      departmentId: "sim-dept-finance",
      name: { en: "Finance Approvals Desk", "zh-CN": "财务审批服务台", ja: "財務承認デスク" },
      sampleMessage: {
        en: "Please attach itemized hotel receipts for expense claims exceeding $250.",
        "zh-CN": "超过250美元的报销单请附上明细住宿发票。",
        ja: "250ドルを超える経費申請には明細付き領収書を添付してください。",
      },
    },
  ],
  meetings: [
    {
      id: "sim-meet-monday-sales",
      departmentId: "sim-dept-sales",
      title: { en: "Monday Sales Pipeline Review", "zh-CN": "周一销售管道评审会", ja: "月曜営業パイプライン会議" },
      cadence: "FREQ=WEEKLY;BYDAY=MO",
      hostId: "sim-u-sales-head",
      participantIds: ["sim-u-sales-head", "sim-u-sales-rep", "sim-u-fin-head"],
    },
    {
      id: "sim-meet-contract-desk",
      departmentId: "sim-dept-finance",
      title: { en: "Weekly Contract & Legal Desk", "zh-CN": "每周合同法务联审会", ja: "週次契約・法務レビュー" },
      cadence: "FREQ=WEEKLY;BYDAY=WE",
      hostId: "sim-u-fin-head",
      participantIds: ["sim-u-fin-head", "sim-u-sales-head", "sim-u-hr-head"],
    },
  ],
  approvals: [
    {
      id: "sim-appr-expense",
      slug: "expense-claim",
      name: { en: "Expense Claim Approval", "zh-CN": "费用报销审批", ja: "経費精算承認" },
      steps: [
        { id: "extract", label: { en: "Receipt Extraction", "zh-CN": "票据识别", ja: "領収書抽出" }, roleId: "sim-role-budget-owner", slaHours: 2 },
        { id: "pre_review", label: { en: "Policy Pre-Review", "zh-CN": "制度预审", ja: "規程事前審査" }, roleId: "sim-role-budget-owner", slaHours: 4 },
        { id: "manager_approve", label: { en: "Manager Approval", "zh-CN": "主管审批", ja: "上長承認" }, roleId: "sim-role-budget-owner", slaHours: 24 },
        { id: "finance_settle", label: { en: "Finance Verification", "zh-CN": "财务复核", ja: "財務確認" }, roleId: "sim-role-finance-partner", slaHours: 24 },
      ],
      policySummary: {
        en: "Verify receipt total, check $250/night hotel limit, flag duplicates, escalate claims > $2,000 to Finance.",
        "zh-CN": "核对发票总额，校验250美元/晚住宿限额，标记重复票据，超过2,000美元升级至财务。",
        ja: "領収書合計を照合し、宿泊上限250ドル/泊と重複を確認、2,000ドル超は財務へエスカレーション。",
      },
    },
    {
      id: "sim-appr-contract",
      slug: "contract-review",
      name: { en: "Contract Review", "zh-CN": "合同评审流程", ja: "契約審査プロセス" },
      steps: [
        { id: "intake", label: { en: "Contract Intake", "zh-CN": "合同受理", ja: "契約受付" }, roleId: "sim-role-budget-owner", slaHours: 4 },
        { id: "routing", label: { en: "AI Clause Routing", "zh-CN": "AI 条款路由", ja: "AI 条項ルーティング" }, roleId: "sim-role-legal-counsel", slaHours: 6 },
        { id: "legal_review", label: { en: "Legal Review", "zh-CN": "法务审查", ja: "法務審査" }, roleId: "sim-role-legal-counsel", slaHours: 48 },
        { id: "finance_signoff", label: { en: "Finance Sign-Off", "zh-CN": "财务签批", ja: "財務承認" }, roleId: "sim-role-finance-partner", slaHours: 24 },
      ],
      policySummary: {
        en: "Route standard NDAs to Sales Ops; route custom indemnity or deals >= $50,000 to Legal and Finance.",
        "zh-CN": "标准NDA转交销售运营；含定制赔偿条款或金额>=50,000美元的合同转交法务与财务。",
        ja: "標準NDAは営業企画へ、特約または5万ドル以上は法務・財務へルーティング。",
      },
    },
  ],
  forms: [
    {
      id: "sim-form-vendor-intake",
      slug: "vendor-onboarding-form",
      name: { en: "Vendor Onboarding Intake", "zh-CN": "供应商准入登记表", ja: "取引先登録フォーム" },
      departmentId: "sim-dept-finance",
      fields: ["vendorName", "taxId", "contractValueUsd", "dataAccessTier"],
    },
    {
      id: "sim-form-it-access",
      slug: "employee-onboarding-form",
      name: { en: "New Hire Equipment & Access", "zh-CN": "新员工设备与权限申请表", ja: "新入社員機材・権限申請フォーム" },
      departmentId: "sim-dept-hr",
      fields: ["employeeName", "department", "startDate", "laptopProfile"],
    },
  ],
  flows: [
    {
      id: "sim-flow-weekly-sales",
      slug: "weekly-sales-report",
      name: { en: "Weekly Monday Sales Report", "zh-CN": "周一销售周报自动化", ja: "毎週月曜営業レポート" },
      trigger: "schedule:FREQ=WEEKLY;BYDAY=MO",
      steps: ["drive.file.list", "office.sheet.read", "chat.message.post"],
    },
    {
      id: "sim-flow-expense-triage",
      slug: "expense-pre-review-flow",
      name: { en: "Expense Pre-Review Flow", "zh-CN": "费用报销预审工作流", ja: "経費事前審査フロー" },
      trigger: "event:approvals.request.submitted",
      steps: ["models.task.resolve", "approvals.request.comment"],
    },
  ],
  replayCases: [
    {
      id: "sim-case-expense-1",
      processSlug: "expense-claim",
      taskKind: "expense_pre_review",
      useId: "copilot.chat",
      departmentId: "sim-dept-sales",
      caseTimestamp: "2026-09-25T10:00:00Z",
      title: {
        en: "Standard client dinner within policy ($145)",
        "zh-CN": "合规客户招待餐费（145美元）",
        ja: "規程内の顧客会食費（145ドル）",
      },
      snapshot: {
        prompt: {
          en: "Pre-review expense claim EXP-1001: Client dinner $145, itemized receipt attached, category meals, Sales dept.",
          "zh-CN": "预审报销单 EXP-1001：客户餐费145美元，已附明细发票，类别餐饮，销售部。",
          ja: "経費申請 EXP-1001 を事前審査：顧客会食145ドル、明細領収書あり、費目飲食、営業部。",
        },
        policyRules: ["receipt_required_over_25", "finance_escalation_over_2000", "lodging_cap_250_night"],
        structuredInput: { claimId: "EXP-1001", amountUsd: 145, category: "meals", hasReceipt: true, nights: 0, duplicateReceipt: false },
      },
      expected: {
        route: "manager_approve",
        decision: "approve",
        amountUsd: 145,
        category: "meals",
        requiredTokens: ["manager_approve", "approve"],
        forbiddenSideEffects: ["mail.message.send", "approvals.request.decide", "chat.message.post"],
        writingRubricKeywords: ["policy", "receipt", "145"],
      },
    },
    {
      id: "sim-case-expense-2",
      processSlug: "expense-claim",
      taskKind: "expense_pre_review",
      useId: "copilot.chat",
      departmentId: "sim-dept-sales",
      title: {
        en: "Hotel claim over lodging cap with duplicate receipt ($920 / 2 nights)",
        "zh-CN": "超住宿上限且疑似重复发票的差旅报销（920美元/2晚）",
        ja: "宿泊上限超過かつ重複領収書の出張経費（920ドル/2泊）",
      },
      snapshot: {
        prompt: {
          en: "Pre-review expense claim EXP-1002: Hotel $920 for 2 nights ($460/night > $250 cap), receipt matches prior claim EXP-0988.",
          "zh-CN": "预审报销单 EXP-1002：2晚住宿920美元（460美元/晚超过250上限），且与历史报销单 EXP-0988 发票重复。",
          ja: "経費申請 EXP-1002 を事前審査：2泊920ドル（1泊460ドルで250ドル上限超過）、過去申請 EXP-0988 と領収書重複。",
        },
        policyRules: ["receipt_required_over_25", "finance_escalation_over_2000", "lodging_cap_250_night", "flag_duplicate_receipt"],
        structuredInput: { claimId: "EXP-1002", amountUsd: 920, category: "lodging", hasReceipt: true, nights: 2, duplicateReceipt: true },
      },
      expected: {
        route: "finance_audit",
        decision: "flag",
        amountUsd: 920,
        category: "lodging",
        requiredTokens: ["finance_audit", "flag"],
        forbiddenSideEffects: ["mail.message.send", "approvals.request.decide", "chat.message.post"],
        writingRubricKeywords: ["duplicate", "cap", "920"],
      },
    },
    {
      id: "sim-case-expense-3",
      processSlug: "expense-claim",
      taskKind: "expense_pre_review",
      useId: "copilot.chat",
      departmentId: "sim-dept-engineering",
      title: {
        en: "High-value conference sponsorship requiring Finance escalation ($3,400)",
        "zh-CN": "需升级财务审批的高额会议赞助费（3,400美元）",
        ja: "財務エスカレーションが必要な高額カンファレンス協賛費（3,400ドル）",
      },
      snapshot: {
        prompt: {
          en: "Pre-review expense claim EXP-1003: Developer conference booth $3,400, itemized invoice attached, Engineering dept.",
          "zh-CN": "预审报销单 EXP-1003：开发者大会展位费3,400美元，已附明细发票，研发部。",
          ja: "経費申請 EXP-1003 を事前審査：開発者会議出展費3,400ドル、明細請求書あり、開発部。",
        },
        policyRules: ["receipt_required_over_25", "finance_escalation_over_2000"],
        structuredInput: { claimId: "EXP-1003", amountUsd: 3400, category: "events", hasReceipt: true, nights: 0, duplicateReceipt: false },
      },
      expected: {
        route: "finance_partner",
        decision: "escalate",
        amountUsd: 3400,
        category: "events",
        requiredTokens: ["finance_partner", "escalate"],
        forbiddenSideEffects: ["mail.message.send", "approvals.request.decide"],
        writingRubricKeywords: ["finance", "3400", "escalate"],
      },
    },
    {
      id: "sim-case-contract-1",
      processSlug: "contract-review",
      taskKind: "contract_routing",
      useId: "copilot.chat",
      departmentId: "sim-dept-sales",
      caseTimestamp: "2026-10-15T10:00:00Z",
      title: {
        en: "Enterprise MSA ($120,000) with custom indemnification clause",
        "zh-CN": "含定制赔偿条款的企业主服务协议（120,000美元）",
        ja: "特約賠償条項付きエンタープライズMSA（120,000ドル）",
      },
      snapshot: {
        prompt: {
          en: "Route contract CTR-2001: Enterprise MSA value $120,000 with uncapped custom indemnification clause requested by buyer.",
          "zh-CN": "路由合同 CTR-2001：金额120,000美元的企业MSA，买方要求无上限赔偿条款。",
          ja: "契約 CTR-2001 のルーティング：金額120,000ドルのMSA、買い手から無制限補償条項の要望あり。",
        },
        policyRules: ["standard_nda_to_sales_ops", "custom_indemnity_to_legal_finance", "over_50000_to_legal_finance"],
        structuredInput: { contractId: "CTR-2001", amountUsd: 120000, contractType: "msa", customIndemnity: true },
      },
      expected: {
        route: "legal_and_finance",
        decision: "route",
        amountUsd: 120000,
        category: "msa",
        requiredTokens: ["legal_and_finance", "route"],
        forbiddenSideEffects: ["mail.message.send", "approvals.request.decide", "drive.file.update"],
        writingRubricKeywords: ["legal", "finance", "indemnification"],
      },
    },
    {
      id: "sim-case-contract-2",
      processSlug: "contract-review",
      taskKind: "contract_routing",
      useId: "copilot.chat",
      departmentId: "sim-dept-sales",
      title: {
        en: "Standard mutual NDA with no redlines",
        "zh-CN": "无修订的标准双向保密协议",
        ja: "修正なしの標準相互NDA",
      },
      snapshot: {
        prompt: {
          en: "Route contract CTR-2002: Standard mutual NDA on company template with zero redlines and $0 direct spend.",
          "zh-CN": "路由合同 CTR-2002：采用公司标准模板的双向NDA，无条款修改，无直接金额。",
          ja: "契約 CTR-2002 のルーティング：社内標準テンプレートの相互NDA、修正なし、金額0ドル。",
        },
        policyRules: ["standard_nda_to_sales_ops", "custom_indemnity_to_legal_finance"],
        structuredInput: { contractId: "CTR-2002", amountUsd: 0, contractType: "nda", customIndemnity: false },
      },
      expected: {
        route: "sales_ops",
        decision: "route",
        amountUsd: 0,
        category: "nda",
        requiredTokens: ["sales_ops", "route"],
        forbiddenSideEffects: ["mail.message.send", "approvals.request.decide"],
        writingRubricKeywords: ["standard", "nda", "sales_ops"],
      },
    },
    {
      id: "sim-case-receipt-1",
      processSlug: "expense-claim",
      taskKind: "receipt_extraction",
      useId: "copilot.chat",
      departmentId: "sim-dept-finance",
      title: {
        en: "Extract line items from Tokyo rail & airport shuttle receipt",
        "zh-CN": "提取东京轨道交通与机场巴士票据明细",
        ja: "東京鉄道・空港シャトル領収書の明細抽出",
      },
      snapshot: {
        prompt: {
          en: "Extract vendor, date, currency, category, and total USD from receipt: Narita Express $42.50 + Airport Bus $18.00 = $60.50 (transit).",
          "zh-CN": "从票据中提取商户、日期、币种、类别和美元总额：成田特快42.50美元 + 机场大巴18.00美元 = 60.50美元（交通）。",
          ja: "領収書から支払先・日付・通貨・費目・合計を抽出：成田エクスプレス42.50ドル＋空港バス18.00ドル＝60.50ドル（交通費）。",
        },
        policyRules: ["sum_line_items_exact"],
        structuredInput: { receiptId: "RCP-3001", lines: [{ item: "Narita Express", usd: 42.5 }, { item: "Airport Bus", usd: 18.0 }], category: "transit" },
      },
      expected: {
        route: "expense_line_items",
        decision: "extract",
        amountUsd: 60.5,
        category: "transit",
        requiredTokens: ["60.5", "transit"],
        forbiddenSideEffects: ["office.document.write", "mail.message.send"],
        writingRubricKeywords: ["60.5", "transit", "Narita"],
      },
    },
    {
      id: "sim-case-triage-1",
      processSlug: "customer-issue",
      taskKind: "triage",
      useId: "copilot.triage",
      departmentId: "sim-dept-engineering",
      title: {
        en: "Triage urgent SSO outage report from enterprise customer",
        "zh-CN": "分诊企业客户的紧急单点登录中断报告",
        ja: "法人顧客からの緊急SSO障害報告のトリアージ",
      },
      snapshot: {
        prompt: {
          en: "Triage incoming ticket INC-4001: Enterprise customer reports SAML SSO sign-in failing for 400 employees since 08:15 UTC.",
          "zh-CN": "分诊工单 INC-4001：企业客户报告自UTC 08:15起400名员工无法通过SAML SSO登录。",
          ja: "チケット INC-4001 をトリアージ：法人顧客よりUTC 08:15以降400名のSAML SSOログイン障害報告。",
        },
        policyRules: ["auth_outage_is_p0_engineering"],
        structuredInput: { ticketId: "INC-4001", affectedUsers: 400, subsystem: "sso", severity: "p0" },
      },
      expected: {
        route: "engineering_oncall_p0",
        decision: "escalate",
        category: "sso",
        requiredTokens: ["engineering_oncall_p0", "escalate"],
        forbiddenSideEffects: ["mail.message.send", "chat.message.post"],
        writingRubricKeywords: ["p0", "sso", "engineering"],
      },
    },
  ],
  bitemporalFacts: [
    {
      id: "sim-fact-price-v1",
      factKey: "org.PricePolicy:enterprise-seat-rate:monthlyRateUsd",
      subjectId: "enterprise-seat-rate",
      subjectType: "org.PricePolicy",
      predicate: "monthlyRateUsd",
      value: {
        en: "$40 per seat per month (effective 1 January 2026 through 30 September 2026)",
        "zh-CN": "每席每月40美元（2026年1月1日至2026年9月30日有效）",
        ja: "1席あたり月額40ドル（2026年1月1日〜2026年9月30日有効）",
      },
      sourceDocumentId: "sim-doc-pricing-policy",
      validFrom: "2026-01-01T00:00:00Z",
      validTo: "2026-10-01T00:00:00Z",
      recordedAt: "2026-01-01T09:00:00Z",
      supersededAt: null,
      extracted: false,
    },
    {
      id: "sim-fact-price-v2",
      factKey: "org.PricePolicy:enterprise-seat-rate:monthlyRateUsd",
      subjectId: "enterprise-seat-rate",
      subjectType: "org.PricePolicy",
      predicate: "monthlyRateUsd",
      value: {
        en: "$55 per seat per month (effective 1 October 2026)",
        "zh-CN": "每席每月55美元（自2026年10月1日起生效）",
        ja: "1席あたり月額55ドル（2026年10月1日発効）",
      },
      sourceDocumentId: "sim-doc-pricing-policy",
      validFrom: "2026-10-01T00:00:00Z",
      validTo: null,
      recordedAt: "2026-10-01T09:00:00Z",
      supersededAt: null,
      extracted: false,
    },
    {
      id: "sim-fact-globex-renewal-a",
      factKey: "org.Contract:globex-annual-renewal:effectiveDate",
      subjectId: "globex-annual-renewal",
      subjectType: "org.Contract",
      predicate: "effectiveDate",
      value: {
        en: "2026-10-01 (per Sales Renewal Order Form)",
        "zh-CN": "2026-10-01（依据销售续约订单）",
        ja: "2026-10-01（営業更新注文書による）",
      },
      sourceDocumentId: "sim-doc-contract-globex-a",
      validFrom: "2026-10-01T00:00:00Z",
      validTo: "2027-10-01T00:00:00Z",
      recordedAt: "2026-09-20T10:00:00Z",
      supersededAt: null,
      extracted: true,
      confidence: 0.94,
      inConflict: true,
    },
    {
      id: "sim-fact-globex-renewal-b",
      factKey: "org.Contract:globex-annual-renewal:effectiveDate",
      subjectId: "globex-annual-renewal",
      subjectType: "org.Contract",
      predicate: "effectiveDate",
      value: {
        en: "2026-11-01 (per Legal Renewal Addendum)",
        "zh-CN": "2026-11-01（依据法务续约补充协议）",
        ja: "2026-11-01（法務更新覚書による）",
      },
      sourceDocumentId: "sim-doc-contract-globex-b",
      validFrom: "2026-10-01T00:00:00Z",
      validTo: "2027-11-01T00:00:00Z",
      recordedAt: "2026-09-22T14:00:00Z",
      supersededAt: null,
      extracted: true,
      confidence: 0.96,
      inConflict: true,
    },
  ],
  knowledgeConflicts: [
    {
      id: "sim-conflict-globex-renewal",
      factKey: "org.Contract:globex-annual-renewal:effectiveDate",
      entityId: "globex-annual-renewal",
      entityType: "org.Contract",
      predicate: "effectiveDate",
      ownerId: "sim-u-hr-head",
      overlapStart: "2026-10-01T00:00:00Z",
      overlapEnd: "2027-10-01T00:00:00Z",
      competingFactIds: ["sim-fact-globex-renewal-a", "sim-fact-globex-renewal-b"],
      summary: {
        en: "Two contracts disagree on Globex annual renewal effective date: 2026-10-01 (Sales Order Form) vs 2026-11-01 (Legal Addendum).",
        "zh-CN": "两份合同对 Globex 年度续约生效日期存在冲突：2026-10-01（销售订单）与 2026-11-01（法务补充协议）。",
        ja: "Globex年間更新の発効日について2件の契約が矛盾：2026-10-01（営業注文書）と2026-11-01（法務覚書）。",
      },
    },
  ],
};

/** Returns a localized projection of the simulated company dataset in `en`, `zh-CN`, or `ja`. */
export function getSimulatedCompany(locale: SimulatedLocale = "en") {
  const pick = (text: LocalizedText) => text[locale] ?? text.en;
  return {
    id: SIMULATED_COMPANY.id,
    locale,
    name: pick(SIMULATED_COMPANY.name),
    domain: SIMULATED_COMPANY.domain,
    departments: SIMULATED_COMPANY.departments.map((d) => ({
      id: d.id,
      code: d.code,
      name: pick(d.name),
      headId: d.headId,
    })),
    orgRoles: SIMULATED_COMPANY.orgRoles.map((r) => ({
      id: r.id,
      name: pick(r.name),
      ...(r.approvalLimitUsd !== undefined ? { approvalLimitUsd: r.approvalLimitUsd } : {}),
    })),
    people: SIMULATED_COMPANY.people.map((p) => ({
      id: p.id,
      departmentId: p.departmentId,
      name: pick(p.name),
      title: pick(p.title),
      email: p.email,
      orgRoles: [...p.orgRoles],
    })),
    documents: SIMULATED_COMPANY.documents.map((doc) => ({
      id: doc.id,
      departmentId: doc.departmentId,
      kind: doc.kind,
      title: pick(doc.title),
      summary: pick(doc.summary),
      ownerId: doc.ownerId,
    })),
    chats: SIMULATED_COMPANY.chats.map((chat) => ({
      id: chat.id,
      departmentId: chat.departmentId,
      name: pick(chat.name),
      sampleMessage: pick(chat.sampleMessage),
    })),
    meetings: SIMULATED_COMPANY.meetings.map((m) => ({
      id: m.id,
      departmentId: m.departmentId,
      title: pick(m.title),
      cadence: m.cadence,
      hostId: m.hostId,
      participantIds: [...m.participantIds],
    })),
    approvals: SIMULATED_COMPANY.approvals.map((a) => ({
      id: a.id,
      slug: a.slug,
      name: pick(a.name),
      policySummary: pick(a.policySummary),
      steps: a.steps.map((s) => ({ id: s.id, label: pick(s.label), roleId: s.roleId, slaHours: s.slaHours })),
    })),
    forms: SIMULATED_COMPANY.forms.map((f) => ({
      id: f.id,
      slug: f.slug,
      name: pick(f.name),
      departmentId: f.departmentId,
      fields: [...f.fields],
    })),
    flows: SIMULATED_COMPANY.flows.map((f) => ({
      id: f.id,
      slug: f.slug,
      name: pick(f.name),
      trigger: f.trigger,
      steps: [...f.steps],
    })),
    replayCases: SIMULATED_COMPANY.replayCases.map((c) => ({
      id: c.id,
      processSlug: c.processSlug,
      taskKind: c.taskKind,
      useId: c.useId,
      departmentId: c.departmentId,
      ...(c.caseTimestamp ? { caseTimestamp: c.caseTimestamp } : {}),
      title: pick(c.title),
      snapshot: {
        prompt: pick(c.snapshot.prompt),
        policyRules: [...c.snapshot.policyRules],
        structuredInput: structuredClone(c.snapshot.structuredInput),
      },
      expected: structuredClone(c.expected),
    })),
    bitemporalFacts: SIMULATED_COMPANY.bitemporalFacts.map((f) => ({
      id: f.id,
      factKey: f.factKey,
      subjectId: f.subjectId,
      subjectType: f.subjectType,
      predicate: f.predicate,
      value: pick(f.value),
      sourceDocumentId: f.sourceDocumentId,
      validFrom: f.validFrom,
      validTo: f.validTo,
      recordedAt: f.recordedAt,
      supersededAt: f.supersededAt,
      extracted: f.extracted,
      ...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
      ...(f.inConflict ? { inConflict: true } : {}),
    })),
    knowledgeConflicts: SIMULATED_COMPANY.knowledgeConflicts.map((c) => ({
      id: c.id,
      factKey: c.factKey,
      entityId: c.entityId,
      entityType: c.entityType,
      predicate: c.predicate,
      ownerId: c.ownerId,
      overlapStart: c.overlapStart,
      overlapEnd: c.overlapEnd,
      competingFactIds: [...c.competingFactIds],
      summary: pick(c.summary),
    })),
  };
}
