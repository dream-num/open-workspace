import { approvalStarterTemplates, type ApprovalChainNode, type ApprovalChainSpec, type ApprovalFormField, type ApprovalFormSchema, type ApprovalStarterTemplate } from "./approvals.ts";
import { starterLabels } from "./approval-starters.zh-CN.ts";

// Shared with provisioning so displaying existing requests does not load entire organization packs.
export const industryApprovalSummaries = {
  "engagement-signoff-discount": {
    name: { en: "Engagement Sign-off & Discount Approval", "zh-CN": "项目立项与折扣审批" },
    description: {
      en: "Approve new client SOWs, fixed-fee commitments, and non-standard rate-card discounts before sending to the client.",
      "zh-CN": "在向客户发出正式报价或工作说明书前，审批新项目立项、固定总价承诺及非标费率折扣。",
    },
  },
  "campaign-budget-release": {
    name: { en: "Campaign Budget & External Release Approval", "zh-CN": "营销预算与对外发布审批" },
    description: {
      en: "Approve paid campaign budgets, creative assets, and press or social releases prior to external launch.",
      "zh-CN": "在活动上线或对外发布前审批营销投放预算、核心创意物料及公关/社媒发布内容。",
    },
  },
  "carrier-emergency-freight": {
    name: { en: "Carrier Onboarding & Emergency Freight Approval", "zh-CN": "承运商准入与加急运费审批" },
    description: {
      en: "Approve new logistics carriers or expedited air/dedicated-truck freight spend above standard lane budgets.",
      "zh-CN": "审批新承运商准入或超出标准干线预算的加急空运/专车运费申请。",
    },
  },
  "variation-order-payment-cert": {
    name: { en: "Variation Order & Progress Payment Certificate", "zh-CN": "工程变更签证与进度款支付审批" },
    description: {
      en: "Approve construction variation orders and subcontractor interim progress payment certificates after QS verification.",
      "zh-CN": "在造价工程师核量后，审批工程变更签证（VO）及分包商阶段进度款支付证书。",
    },
  },
  "medical-supply-requisition": {
    name: { en: "Medical Supply Requisition", "zh-CN": "医疗耗材与药品请购审批" },
    description: {
      en: "Request replenishment of clinical consumables, vaccines, or diagnostic reagents with cold-chain and urgency routing.",
      "zh-CN": "发起临床耗材、疫苗或检验试剂补货请购，按金额、冷链要求与紧急程度自动路由审批。",
    },
  },
  "clinical-incident-review": {
    name: { en: "Clinical Incident Review", "zh-CN": "临床不良事件复核审批" },
    description: {
      en: "Log and route de-identified clinical safety or near-miss incidents for Medical Director and quality review.",
      "zh-CN": "登记并路由脱敏后的临床安全事件或未遂事件，由医疗总监与质控负责人完成闭环复核。",
    },
  },
  "course-launch-approval": {
    name: { en: "New Course Launch Approval", "zh-CN": "新课程立项与开班审批" },
    description: {
      en: "Review and approve a new course syllabus, instructor staffing, and target enrollment before opening admissions.",
      "zh-CN": "在启动对外招生前审批新课程大纲、授课讲师安排与预期招生容量。",
    },
  },
  "scholarship-refund-approval": {
    name: { en: "Scholarship & Refund Approval", "zh-CN": "奖学金与退费审批" },
    description: {
      en: "Approve merit/need scholarships and student tuition refunds in line with the institutional refund schedule.",
      "zh-CN": "按机构奖学金口径与阶梯退费制度审批奖学金发放及学员退费申请。",
    },
  },
} as const;

function labelsFor(slug: string, locale?: string) {
  return locale?.toLowerCase().startsWith("zh") && Object.hasOwn(starterLabels, slug) ? starterLabels[slug] : undefined;
}

export function starterText(slug: string, key: string, original: string, locale?: string) {
  const labels = labelsFor(slug, locale);
  const pair = labels?.[key];
  const legacy = labels?.[`${key}.legacy`];
  if (legacy && original === legacy[0]) return legacy[1];
  return pair && original === pair[0] ? pair[1] : original;
}

/** Choice labels are stored answers and may also be routing operands. Translate only the visible text. */
export function starterChoice(slug: string, field: ApprovalFormField, value: string, locale?: string) {
  const labels = labelsFor(slug, locale);
  if (!labels || !field.options) return value;
  const key = `field.${field.id}.option.`;
  for (let i = 0; labels[key + i]; i++) {
    const [original, translated] = labels[key + i];
    if (original === value) return translated;
  }
  return value;
}

export function starterSchema(slug: string, source: ApprovalFormSchema, locale?: string) {
  if (!labelsFor(slug, locale)) return source;
  const schema = structuredClone(source);
  for (const field of schema.fields ?? []) {
    const key = `field.${field.id}`;
    field.label = starterText(slug, key, field.label, locale);
    if (field.placeholder) field.placeholder = starterText(slug, `${key}.placeholder`, field.placeholder, locale);
    if (field.description) field.description = starterText(slug, `${key}.description`, field.description, locale);
    for (const column of field.columns ?? []) {
      column.label = starterText(slug, `${key}.column.${column.id}`, column.label, locale);
    }
  }
  return schema;
}

export function starterChain(slug: string, source: ApprovalChainSpec, locale?: string) {
  if (!labelsFor(slug, locale)) return source;
  const chain = structuredClone(source);
  function translateNodes(nodes: ApprovalChainNode[]) {
    for (const node of nodes) {
      if (node.label) node.label = starterText(slug, `node.${node.id}`, node.label, locale);
      if (node.kind !== "branch") continue;
      for (const branch of node.branches) {
        branch.label = starterText(slug, `branch.${branch.id}`, branch.label, locale);
        translateNodes(branch.steps);
      }
      translateNodes(node.defaultSteps);
    }
  }
  translateNodes(chain.nodes);
  return chain;
}

export function starterSummary(starter: ApprovalStarterTemplate, locale?: string) {
  return locale?.toLowerCase().startsWith("zh")
    ? { name: starter.nameZh, description: starter.descriptionZh }
    : { name: starter.name, description: starter.description };
}

// A saved template may have been renamed or given an organization-specific description.
export function savedStarterText(slug: string, key: "name" | "description", text: string, locale?: string) {
  if (!labelsFor(slug, locale)) return text;
  const source = approvalStarterTemplates.find(starter => starter.slug === slug);
  if (source) {
    const legacy = starterLabels[slug][`${key}.legacy`];
    if (source[key] === text || legacy?.includes(text)) return starterSummary(source, locale)[key];
  }
  if (Object.hasOwn(industryApprovalSummaries, slug)) {
    const summary = industryApprovalSummaries[slug as keyof typeof industryApprovalSummaries][key];
    if (summary.en === text) return summary["zh-CN"];
  }
  return text;
}
