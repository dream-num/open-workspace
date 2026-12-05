import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";

/*
 * Security posture recommendations (BP31):
 * evaluates live deployment and organization security controls (2-Step/passkey enforcement, SSO,
 * password policy, encrypted connections/TLS, session lifetimes, external sharing/trusted domains,
 * mail security, retention/legal holds, and admin privilege hygiene) and returns a weighted posture
 * score with prioritized recommendations and Admin deep links.
 */

export const SECURITY_POSTURE_RESOURCE = "admin.security.posture";

export const postureSeverities = ["high", "medium", "low"] as const;
export type PostureSeverity = (typeof postureSeverities)[number];

export const postureStatuses = ["pass", "action_needed", "not_applicable"] as const;
export type PostureStatus = (typeof postureStatuses)[number];

export const postureCategories = ["authentication", "transport", "sharing", "mail", "governance", "directory"] as const;
export type PostureCategory = (typeof postureCategories)[number];

export const postureGrades = ["strong", "good", "needs_attention", "at_risk"] as const;
export type PostureGrade = (typeof postureGrades)[number];

export interface SecurityPostureCheck {
  id: string;
  category: PostureCategory;
  severity: PostureSeverity;
  status: PostureStatus;
  title: string;
  summary: string;
  recommendation: string;
  currentValue: string;
  remediationHref: string;
  remediationCapability?: string;
  settingKey?: string;
  weight: number;
}

export interface SecurityPostureSummary {
  total: number;
  passed: number;
  actionNeeded: number;
  notApplicable: number;
  highRiskOpen: number;
  mediumRiskOpen: number;
  lowRiskOpen: number;
}

export interface SecurityPostureReport {
  workspace: string;
  evaluatedAt: number;
  score: number;
  grade: PostureGrade;
  summary: SecurityPostureSummary;
  checks: SecurityPostureCheck[];
}

export function gradeForPostureScore(score: number): PostureGrade {
  if (score >= 85) return "strong";
  if (score >= 65) return "good";
  if (score >= 40) return "needs_attention";
  return "at_risk";
}

const checkSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "category", "severity", "status", "title", "summary", "recommendation", "currentValue", "remediationHref", "weight"],
  properties: {
    id: { type: "string" },
    category: { type: "string", enum: [...postureCategories] },
    severity: { type: "string", enum: [...postureSeverities] },
    status: { type: "string", enum: [...postureStatuses] },
    title: { type: "string" },
    summary: { type: "string" },
    recommendation: { type: "string" },
    currentValue: { type: "string" },
    remediationHref: { type: "string" },
    remediationCapability: { type: "string" },
    settingKey: { type: "string" },
    weight: { type: "integer", minimum: 1 },
  },
};

export const securityPostureCapability: CapabilityDefinition = {
  id: "admin.security.posture.get",
  version: 1,
  module: "admin",
  kind: "query",
  effect: "none",
  idempotent: true,
  openWorld: false,
  administrative: true,
  audited: true,
  execution: "inline",
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: SECURITY_POSTURE_RESOURCE }],
  description: "Evaluates live organization and deployment security controls (2-Step/passkey enforcement, SSO, password strength, HTTPS/TLS transport, session lifetimes, external sharing defaults, mail filtering, retention/legal-hold readiness, and administrator hygiene) and returns a weighted security posture score with prioritized remediation links and capabilities.",
  input: {
    type: "object",
    additionalProperties: false,
    properties: {
      category: { type: "string", enum: [...postureCategories], description: "Optional category filter." },
      severity: { type: "string", enum: [...postureSeverities], description: "Optional severity filter." },
    },
  },
  output: {
    type: "object",
    additionalProperties: false,
    required: ["workspace", "evaluatedAt", "score", "grade", "summary", "checks"],
    properties: {
      workspace: { type: "string" },
      evaluatedAt: { type: "number" },
      score: { type: "integer", minimum: 0, maximum: 100 },
      grade: { type: "string", enum: [...postureGrades] },
      summary: {
        type: "object",
        additionalProperties: false,
        required: ["total", "passed", "actionNeeded", "notApplicable", "highRiskOpen", "mediumRiskOpen", "lowRiskOpen"],
        properties: {
          total: { type: "integer" },
          passed: { type: "integer" },
          actionNeeded: { type: "integer" },
          notApplicable: { type: "integer" },
          highRiskOpen: { type: "integer" },
          mediumRiskOpen: { type: "integer" },
          lowRiskOpen: { type: "integer" },
        },
      },
      checks: { type: "array", items: checkSchema },
    },
  },
};
