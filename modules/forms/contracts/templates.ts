import type { FormTemplateDefinition } from "./types.ts";

/*
 * Built-in Forms starter template gallery (BP56 C.2).
 */

export const formTemplates: readonly FormTemplateDefinition[] = [
  {
    id: "event-registration",
    name: "Event registration",
    zhName: "活动报名表",
    description: "Collect attendee details, session choices, dietary notes, and conditional attendance branching.",
    zhDescription: "收集参会人信息、分会场选择、饮食偏好与参会方式分支。",
    category: "events",
    theme: { accentColor: "#673ab7", backgroundColor: "#f0ebf8", fontStyle: "default" },
    sections: [
      { id: "sec-main", title: "Attendee details", description: "Tell us who is joining.", order: 0, nextAction: { kind: "continue" } },
      { id: "sec-inperson", title: "In-person logistics", description: "Dietary and badge preferences.", order: 1, nextAction: { kind: "submit" } },
      { id: "sec-remote", title: "Remote stream details", description: "Receive calendar & stream link.", order: 2, nextAction: { kind: "submit" } },
    ],
    questions: [
      { id: "q-name", sectionId: "sec-main", order: 0, type: "short_answer", title: "Full name", required: true },
      { id: "q-email", sectionId: "sec-main", order: 1, type: "email", title: "Email address", required: true },
      {
        id: "q-mode", sectionId: "sec-main", order: 2, type: "multiple_choice", title: "How will you attend?", required: true,
        options: [
          { id: "opt-inperson", label: "In person", branch: { kind: "goto", sectionId: "sec-inperson" } },
          { id: "opt-remote", label: "Remote", branch: { kind: "goto", sectionId: "sec-remote" } },
        ],
      },
      {
        id: "q-diet", sectionId: "sec-inperson", order: 0, type: "checkboxes", title: "Dietary restrictions", required: false,
        options: [
          { id: "opt-none", label: "None" },
          { id: "opt-veg", label: "Vegetarian" },
          { id: "opt-vegan", label: "Vegan" },
          { id: "opt-gf", label: "Gluten-free" },
        ],
        allowOther: true,
      },
      { id: "q-tz", sectionId: "sec-remote", order: 0, type: "short_answer", title: "Preferred time zone", required: true },
    ],
    quizConfig: { enabled: false, releaseMode: "immediately", showMissedQuestions: true, showCorrectAnswers: true, showPointValues: true, lockRecordsOnGrade: true },
    postSubmit: { confirmationMessage: "You are registered! We look forward to seeing you.", sendCopyToRespondent: true, showSubmitAnother: false },
  },
  {
    id: "customer-feedback",
    name: "Customer feedback",
    zhName: "客户满意度调研",
    description: "Measure satisfaction with rating, linear scale, grid ratings, and open comments.",
    zhDescription: "通过评分、线性量表、矩阵单选和开放意见收集客户反馈。",
    category: "feedback",
    theme: { accentColor: "#00897b", backgroundColor: "#e0f2f1", fontStyle: "default" },
    sections: [
      { id: "sec-feedback", title: "Your experience", description: "Help us improve our product and support.", order: 0, nextAction: { kind: "submit" } },
    ],
    questions: [
      { id: "q-rating", sectionId: "sec-feedback", order: 0, type: "rating", title: "Overall satisfaction", required: true, ratingMax: 5, ratingIcon: "star" },
      { id: "q-nps", sectionId: "sec-feedback", order: 1, type: "linear_scale", title: "How likely are you to recommend us?", required: true, scaleMin: 1, scaleMax: 10, scaleMinLabel: "Not likely", scaleMaxLabel: "Very likely" },
      {
        id: "q-areas", sectionId: "sec-feedback", order: 2, type: "multiple_choice_grid", title: "Rate each area", required: false,
        gridRows: [{ id: "r1", label: "Ease of use" }, { id: "r2", label: "Performance" }, { id: "r3", label: "Support" }],
        gridColumns: [{ id: "c1", label: "Poor" }, { id: "c2", label: "Good" }, { id: "c3", label: "Excellent" }],
      },
      { id: "q-comments", sectionId: "sec-feedback", order: 3, type: "paragraph", title: "What could we do better?", required: false },
    ],
    quizConfig: { enabled: false, releaseMode: "immediately", showMissedQuestions: true, showCorrectAnswers: true, showPointValues: true, lockRecordsOnGrade: true },
    postSubmit: { confirmationMessage: "Thank you for sharing your feedback!", sendCopyToRespondent: false, showSubmitAnother: true },
  },
  {
    id: "expense-request",
    name: "Expense & purchase order",
    zhName: "费用与采购申请表",
    description: "Collect department, requester, date, and itemized line items with server-recomputed totals.",
    zhDescription: "收集部门、申请人、日期与自动核算合计的明细行项目。",
    category: "operations",
    theme: { accentColor: "#1a73e8", backgroundColor: "#e8f0fe", fontStyle: "formal" },
    sections: [
      { id: "sec-order", title: "Purchase details", description: "Provide cost center and itemized expenses.", order: 0, nextAction: { kind: "submit" } },
    ],
    questions: [
      { id: "q-dept", sectionId: "sec-order", order: 0, type: "department", title: "Department", required: true },
      { id: "q-date", sectionId: "sec-order", order: 1, type: "date", title: "Expense date", required: true },
      {
        id: "q-items", sectionId: "sec-order", order: 2, type: "line_items", title: "Expense line items", required: true,
        lineItemCurrency: "USD",
        lineItemColumns: [
          { id: "description", label: "Item description", type: "text", required: true },
          { id: "quantity", label: "Qty", type: "number", required: true },
          { id: "unitPrice", label: "Unit price", type: "currency", required: true },
          { id: "amount", label: "Amount", type: "currency", required: false },
        ],
        lineItemQuantityColumn: "quantity",
        lineItemUnitPriceColumn: "unitPrice",
        lineItemAmountColumn: "amount",
      },
      { id: "q-notes", sectionId: "sec-order", order: 3, type: "paragraph", title: "Business justification", required: false },
    ],
    quizConfig: { enabled: false, releaseMode: "immediately", showMissedQuestions: true, showCorrectAnswers: true, showPointValues: true, lockRecordsOnGrade: true },
    postSubmit: { confirmationMessage: "Your request has been logged to the tracker.", sendCopyToRespondent: true, showSubmitAnother: true },
  },
  {
    id: "knowledge-quiz",
    name: "Knowledge assessment quiz",
    zhName: "知识考核测验",
    description: "Auto-graded multiple choice combined with an open-ended essay graded manually before releasing scores.",
    zhDescription: "自动判分的选择题与人工批改的简答题结合，支持审核后统一发布成绩。",
    category: "education",
    theme: { accentColor: "#e37400", backgroundColor: "#fef7e0", fontStyle: "default" },
    sections: [
      { id: "sec-quiz", title: "Assessment", description: "Answer every question carefully.", order: 0, nextAction: { kind: "submit" } },
    ],
    questions: [
      {
        id: "q-mc1", sectionId: "sec-quiz", order: 0, type: "multiple_choice", title: "Which protocol exposes Open Workspace capabilities to AI assistants?", required: true,
        options: [
          { id: "opt-mcp", label: "MCP" },
          { id: "opt-ftp", label: "FTP" },
          { id: "opt-smtp", label: "SMTP" },
        ],
        quiz: { points: 5, correctAnswers: ["MCP"], correctFeedback: "Correct! MCP serves workspace capabilities.", incorrectFeedback: "Review the agent protocols guide." },
      },
      {
        id: "q-essay", sectionId: "sec-quiz", order: 1, type: "paragraph", title: "Explain why form respondents never receive read access to the bound smart table.", required: true,
        quiz: { points: 5, manualGrading: true },
      },
    ],
    quizConfig: { enabled: true, releaseMode: "after_review", showMissedQuestions: true, showCorrectAnswers: true, showPointValues: true, defaultPoints: 5, lockRecordsOnGrade: true },
    postSubmit: { confirmationMessage: "Assessment submitted! Scores will be released after instructor review.", sendCopyToRespondent: false, showSubmitAnother: false },
  },
  {
    id: "employee-pulse",
    name: "Anonymous employee pulse",
    zhName: "匿名员工脉搏调研",
    description: "Internal survey collecting honest team sentiment with one-response-per-person HMAC deduplication.",
    zhDescription: "面向组织成员的匿名调研，按人去重但对查看者完全隐藏提交者身份。",
    category: "hr",
    theme: { accentColor: "#8430ce", backgroundColor: "#f3e8fd", fontStyle: "default" },
    sections: [
      { id: "sec-pulse", title: "Monthly team pulse", description: "Responses are anonymous to readers.", order: 0, nextAction: { kind: "submit" } },
    ],
    questions: [
      { id: "q-mood", sectionId: "sec-pulse", order: 0, type: "linear_scale", title: "How energized do you feel about your work this month?", required: true, scaleMin: 1, scaleMax: 5, scaleMinLabel: "Low", scaleMaxLabel: "High" },
      { id: "q-blocker", sectionId: "sec-pulse", order: 1, type: "paragraph", title: "What is one thing leadership should unblock?", required: false },
    ],
    quizConfig: { enabled: false, releaseMode: "immediately", showMissedQuestions: false, showCorrectAnswers: false, showPointValues: false, lockRecordsOnGrade: true },
    publishing: { anonymousInternal: true, limitOneResponse: true, collectIdentity: "do_not_collect" },
    postSubmit: { confirmationMessage: "Thank you for sharing anonymously.", sendCopyToRespondent: false, showSubmitAnother: false },
  },
];

export function templateById(id: string): FormTemplateDefinition | undefined {
  return formTemplates.find((tpl) => tpl.id === id);
}
