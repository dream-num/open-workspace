import { randomUUID } from "node:crypto";
import { delegationInForce } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  AUTHORIZATION_DECISION_RIGHTS_EVENTS,
  type AgentDecisionMode,
  type DecisionReversibility,
  type DecisionRightsCondition,
  type DecisionRightsFieldMatcher,
  type DecisionRightsRule,
  type DecisionRightsSubject,
  type DecisionType,
} from "@open-workspace/core/project-records";
import type { AdminScopeTarget } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { AwayDelegatePort, CalendarOooPort } from "@open-workspace/server-core/approvals";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type {
  AgentDecisionDelegationRecord,
  AgentDecisionUsageRecordInput,
  AgentDelegationCheckInput,
  AgentDelegationCheckResult,
  AgentWithoutReviewQuotaInput,
  AgentWithoutReviewQuotaReleaseInput,
  AgentWithoutReviewQuotaResult,
  DecisionRightsPort,
  DecisionRightsQuery,
  ResolvedDecisionRights,
  ResolvedDecisionRightsPerson,
} from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import {
  materializeAgentDelegation,
  materializeDecisionRightsRule,
  type DecisionRightsRepository,
  type StoredAgentDecisionDelegation,
  type StoredDecisionRightsRule,
} from "./decision-rights-repository.ts";

/*
 * Decision Rights Service in Unified Authorization (BP74; Part Z.3, Z.3a, ADR 0076, ADR 0086;
 * DEC-BP-020 to DEC-BP-023, DEC-BP-AT-04, DEC-BP-AT-07a).
 *
 * Generalizes BP57 organization-role approval limits into one workspace-wide RACI/DACI matrix
 * stored inside `modules/authorization` — never a second permission model.
 * Works 100% deterministically with zero AI models configured (Part P.3).
 */

export const DECISION_RIGHTS_RESOURCE = "authorization.decision_rights";
export const DECISION_RIGHTS_MANAGE_PRIVILEGE = "authorization.decisionRights.manage";

const DEFAULT_REOPEN_WINDOW_DAYS = 14;
const MAX_REOPEN_WINDOW_DAYS = 365;
const MAX_CSV_BYTES = 1024 * 1024;
const MAX_CSV_ROWS = 1_000;

const CSV_HEADERS = [
  "id",
  "decision_type_id",
  "name",
  "priority",
  "department_id",
  "include_descendants",
  "amount_min",
  "amount_max",
  "currency",
  "sensitivity_label_ids",
  "reversibilities",
  "field_matchers",
  "deciders",
  "consulted",
  "informed",
  "driver",
  "agent_decision",
  "without_review_max_amount",
  "without_review_daily_cap",
  "without_review_reopen_days",
  "without_review_field_bounds",
] as const;

export type DecisionRightsSubjectInput = {
  kind: DecisionRightsSubject["kind"];
  id?: string;
  label?: string;
};

export interface UpsertDecisionRightsRuleInput {
  id?: string;
  decisionTypeId: string;
  name?: string;
  description?: string;
  priority?: number;
  departmentId?: string | null;
  includeDescendants?: boolean;
  condition?: DecisionRightsCondition;
  deciders: DecisionRightsSubjectInput[];
  consulted?: DecisionRightsSubjectInput[];
  informed?: DecisionRightsSubjectInput[];
  driver?: DecisionRightsSubjectInput | null;
  agentDecision?: AgentDecisionMode;
  agentWithoutReviewLimits?: DecisionType["agentWithoutReviewLimits"] | null;
  expectedVersion?: number;
}

export interface CsvImportRowError {
  row: number;
  message: string;
  code: "forbidden" | "invalid_input";
}

export interface CsvImportResult {
  dryRun: boolean;
  created: number;
  updated: number;
  validCount: number;
  errors: CsvImportRowError[];
  rules: DecisionRightsRule[];
}

export interface GrantAgentDecisionDelegationInput {
  id?: string;
  agentId: string;
  oauthGrantId?: string;
  appointmentId?: string;
  orgRoleId?: string;
  decisionTypeId: string;
  departmentId?: string | null;
  maxAmount?: number;
  currency?: string;
  fieldLimits?: Record<string, unknown>;
  allowWithoutReview?: boolean;
  expiresAt?: string;
}

export interface DecisionRightsServiceOptions {
  repository: DecisionRightsRepository;
  memberships?: Memberships;
  orgRoles: () => OrganizationRolesPort | undefined;
  adminPrivileges: () => AdminPrivilegeService | undefined;
  calendarOoo: () => CalendarOooPort | undefined;
  awayDelegate: () => AwayDelegatePort | undefined;
  agentDelegations: () => AgentDelegations | undefined;
  events?: Events;
  audit?: AuditRepository;
  now?: () => number;
}

type AdminStanding =
  | { mode: "organization" }
  | { mode: "department"; targets: AdminScopeTarget[] };

const VALID_SUBJECT_KINDS = new Set<DecisionRightsSubject["kind"]>([
  "user",
  "group",
  "organization_role",
  "department_head",
  "manager_of_requester",
]);

const VALID_AGENT_MODES = new Set<AgentDecisionMode>(["not_allowed", "with_review", "without_review"]);

const VALID_REVERSIBILITIES = new Set<DecisionReversibility>([
  "reversible",
  "costly_to_reverse",
  "irreversible",
]);

const VALID_OPERATORS = new Set<DecisionRightsFieldMatcher["operator"]>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
]);

function utcDayKey(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

function normalizeCurrency(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw.trim().toUpperCase();
}

function sanitizeCsvCell(value: string): string {
  const trimmed = value.replace(/\r?\n/g, " ");
  if (/^[=+\-@\t\r]/.test(trimmed)) return `'${trimmed}`;
  return trimmed;
}

function unsanitizeCsvCell(value: string): string {
  return value.replace(/^'([=+\-@\t\r])/, "$1");
}

function escapeCsvCell(raw: string): string {
  if (/[",\r\n]/.test(raw)) return `"${raw.replaceAll('"', '""')}"`;
  return raw;
}

function formatSubjectsCsv(subjects: readonly DecisionRightsSubject[]): string {
  return subjects
    .map((s) => {
      const id = s.id ? s.id.replace(/[;|]/g, "") : "";
      const label = s.label ? `|${s.label.replace(/[;|]/g, "")}` : "";
      return `${s.kind}:${id}${label}`;
    })
    .join(";");
}

function parseSubjectsCsv(raw: string): DecisionRightsSubject[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out: DecisionRightsSubject[] = [];
  for (const part of trimmed.split(";")) {
    const token = part.trim();
    if (!token) continue;
    const colon = token.indexOf(":");
    if (colon <= 0) {
      throw new WorkspaceError("invalid_input", `Invalid subject entry '${token}'. Expected 'kind:id'.`);
    }
    const kind = token.slice(0, colon).trim() as DecisionRightsSubject["kind"];
    if (!VALID_SUBJECT_KINDS.has(kind)) {
      throw new WorkspaceError("invalid_input", `Unsupported subject kind '${kind}'.`);
    }
    const rest = token.slice(colon + 1);
    const pipe = rest.indexOf("|");
    const id = (pipe >= 0 ? rest.slice(0, pipe) : rest).trim();
    const label = pipe >= 0 ? rest.slice(pipe + 1).trim() : undefined;
    if (!id && kind !== "department_head" && kind !== "manager_of_requester") {
      throw new WorkspaceError("invalid_input", `Subject '${token}' requires an id.`);
    }
    out.push({ kind, id, ...(label ? { label } : {}) });
  }
  return out;
}

/** RFC-4180 CSV parser supporting quoted fields, escaped quotes, and CRLF/LF newlines. */
function parseCsvRows(text: string): string[][] {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\r") {
      if (clean[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (inQuotes) throw new WorkspaceError("invalid_input", "Malformed CSV: unterminated quoted field.");
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function compareFieldMatcher(matcher: DecisionRightsFieldMatcher, actual: unknown): boolean {
  if (actual === undefined || actual === null) return false;
  const expected = matcher.value;
  switch (matcher.operator) {
    case "eq":
      if (typeof actual === "string" && typeof expected === "string") {
        return actual.trim().toLowerCase() === expected.trim().toLowerCase();
      }
      if (typeof actual === "number" || typeof expected === "number") {
        const na = Number(actual);
        const ne = Number(expected);
        if (!Number.isNaN(na) && !Number.isNaN(ne)) return na === ne;
      }
      return actual === expected;
    case "neq":
      return !compareFieldMatcher({ ...matcher, operator: "eq" }, actual);
    case "gt": {
      const na = Number(actual);
      const ne = Number(expected);
      return Number.isFinite(na) && Number.isFinite(ne) && na > ne;
    }
    case "gte": {
      const na = Number(actual);
      const ne = Number(expected);
      return Number.isFinite(na) && Number.isFinite(ne) && na >= ne;
    }
    case "lt": {
      const na = Number(actual);
      const ne = Number(expected);
      return Number.isFinite(na) && Number.isFinite(ne) && na < ne;
    }
    case "lte": {
      const na = Number(actual);
      const ne = Number(expected);
      return Number.isFinite(na) && Number.isFinite(ne) && na <= ne;
    }
    case "in": {
      const list = Array.isArray(expected)
        ? expected
        : typeof expected === "string"
          ? expected.split(",").map((s) => s.trim())
          : [expected];
      return list.some((item) => compareFieldMatcher({ field: matcher.field, operator: "eq", value: item }, actual));
    }
    case "contains": {
      if (Array.isArray(actual)) {
        return actual.some((item) => compareFieldMatcher({ field: matcher.field, operator: "eq", value: expected }, item));
      }
      return String(actual).toLowerCase().includes(String(expected ?? "").toLowerCase());
    }
    default:
      return false;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function checkFieldLimits(
  limits: Record<string, unknown> | undefined,
  fields: Record<string, unknown> | undefined,
): { ok: boolean; reason?: string } {
  if (!limits || !Object.keys(limits).length) return { ok: true };
  for (const [key, bound] of Object.entries(limits)) {
    const actual = fields?.[key];
    if (bound !== null && typeof bound === "object" && !Array.isArray(bound)) {
      const obj = bound as Record<string, unknown>;
      if (typeof obj.max === "number") {
        if (!isFiniteNumber(actual) || actual > obj.max) {
          return { ok: false, reason: `Field '${key}' (${String(actual)}) is missing, non-numeric, or exceeds allowed maximum ${obj.max}.` };
        }
      }
      if (typeof obj.min === "number") {
        if (!isFiniteNumber(actual) || actual < obj.min) {
          return { ok: false, reason: `Field '${key}' (${String(actual)}) is missing, non-numeric, or below allowed minimum ${obj.min}.` };
        }
      }
      if (Array.isArray(obj.allowed) && obj.allowed.length > 0) {
        if (actual === undefined || !obj.allowed.includes(actual)) {
          return { ok: false, reason: `Field '${key}' (${String(actual)}) is missing or outside allowed values.` };
        }
      }
    } else if (typeof bound === "number") {
      if (!isFiniteNumber(actual) || actual > bound) {
        return { ok: false, reason: `Field '${key}' (${String(actual)}) is missing, non-numeric, or exceeds limit ${bound}.` };
      }
    } else if (Array.isArray(bound) && bound.length > 0) {
      if (actual === undefined || !bound.includes(actual)) {
        return { ok: false, reason: `Field '${key}' (${String(actual)}) is missing or outside allowed values.` };
      }
    } else if (bound !== undefined && actual !== bound) {
      return { ok: false, reason: `Field '${key}' does not match delegated constraint.` };
    }
  }
  return { ok: true };
}

function normalizeCondition(
  raw: DecisionRightsCondition | undefined,
  departmentId: string | null,
  includeDescendants: boolean,
): DecisionRightsCondition {
  const src = raw ?? {};
  const minAmount = src.minAmount ?? src.amountMin;
  const maxAmount = src.maxAmount ?? src.amountMax;
  if (minAmount !== undefined && (!Number.isFinite(minAmount) || minAmount < 0)) {
    throw new WorkspaceError("invalid_input", "Minimum amount must be a non-negative number.");
  }
  if (maxAmount !== undefined && (!Number.isFinite(maxAmount) || maxAmount < 0)) {
    throw new WorkspaceError("invalid_input", "Maximum amount must be a non-negative number.");
  }
  if (minAmount !== undefined && maxAmount !== undefined && minAmount > maxAmount) {
    throw new WorkspaceError("invalid_input", "Minimum amount cannot exceed maximum amount.");
  }
  const currency = normalizeCurrency(src.currency);
  const sensitivityLabelIds = src.sensitivityLabelIds
    ? [...new Set(src.sensitivityLabelIds.map((s) => s.trim()).filter(Boolean))]
    : undefined;
  const reversibilities = src.reversibilities
    ? [...new Set(src.reversibilities.filter((r) => VALID_REVERSIBILITIES.has(r)))]
    : undefined;
  let fieldMatchers: DecisionRightsFieldMatcher[] | undefined;
  if (src.fieldMatchers?.length) {
    fieldMatchers = src.fieldMatchers.map((m) => {
      const field = m.field.trim();
      if (!field) throw new WorkspaceError("invalid_input", "Field matcher requires a non-empty field name.");
      if (!VALID_OPERATORS.has(m.operator)) {
        throw new WorkspaceError("invalid_input", `Unsupported field matcher operator '${m.operator}'.`);
      }
      return { field, operator: m.operator, value: m.value };
    });
  }
  const legacyField = src.field?.trim();
  if (legacyField && src.operator && !VALID_OPERATORS.has(src.operator)) {
    throw new WorkspaceError("invalid_input", `Unsupported condition operator '${src.operator}'.`);
  }
  return {
    ...(departmentId ? { departmentId, includeDescendants } : {}),
    ...(minAmount !== undefined ? { minAmount, amountMin: minAmount } : {}),
    ...(maxAmount !== undefined ? { maxAmount, amountMax: maxAmount } : {}),
    ...(currency ? { currency } : {}),
    ...(sensitivityLabelIds?.length ? { sensitivityLabelIds } : {}),
    ...(reversibilities?.length ? { reversibilities } : {}),
    ...(fieldMatchers?.length ? { fieldMatchers } : {}),
    ...(legacyField ? { field: legacyField, operator: src.operator ?? "eq", value: src.value } : {}),
  };
}

function validateSubjects(subjects: readonly DecisionRightsSubjectInput[] | undefined, fieldName: string): DecisionRightsSubject[] {
  if (!subjects) return [];
  const out: DecisionRightsSubject[] = [];
  for (const s of subjects) {
    if (!VALID_SUBJECT_KINDS.has(s.kind)) {
      throw new WorkspaceError("invalid_input", `Invalid subject kind '${s.kind}' in ${fieldName}.`);
    }
    const id = (s.id ?? "").trim();
    if (!id && s.kind !== "department_head" && s.kind !== "manager_of_requester") {
      throw new WorkspaceError("invalid_input", `Subject of kind '${s.kind}' in ${fieldName} requires an id.`);
    }
    const label = s.label?.trim();
    out.push({ kind: s.kind, id, ...(label ? { label } : {}) });
  }
  return out;
}

function normalizeWithoutReviewLimits(
  limits: DecisionType["agentWithoutReviewLimits"] | null | undefined,
): DecisionType["agentWithoutReviewLimits"] {
  if (!limits) {
    throw new WorkspaceError(
      "invalid_input",
      "Enabling agentDecision 'without_review' requires explicit agentWithoutReviewLimits with a positive dailyCap and either maxAmount or fieldBounds.",
    );
  }
  const dailyCap = limits.dailyCap;
  if (typeof dailyCap !== "number" || !Number.isInteger(dailyCap) || dailyCap < 1) {
    throw new WorkspaceError(
      "invalid_input",
      "agentWithoutReviewLimits.dailyCap must be a positive integer (>= 1).",
    );
  }
  const maxAmount = limits.maxAmount;
  if (maxAmount !== undefined && (!Number.isFinite(maxAmount) || maxAmount <= 0)) {
    throw new WorkspaceError("invalid_input", "agentWithoutReviewLimits.maxAmount must be a positive number.");
  }
  const hasFieldBounds =
    (limits.fieldBounds && Object.keys(limits.fieldBounds).length > 0) ||
    (limits.fieldLimits && Object.keys(limits.fieldLimits).length > 0);
  if (maxAmount === undefined && !hasFieldBounds) {
    throw new WorkspaceError(
      "invalid_input",
      "agentWithoutReviewLimits must specify an explicit maxAmount or non-empty fieldBounds.",
    );
  }
  const reopenDaysRaw = limits.reopenWindowDays ?? limits.reviewReopenDays ?? DEFAULT_REOPEN_WINDOW_DAYS;
  if (!Number.isInteger(reopenDaysRaw) || reopenDaysRaw < 1 || reopenDaysRaw > MAX_REOPEN_WINDOW_DAYS) {
    throw new WorkspaceError(
      "invalid_input",
      `agentWithoutReviewLimits.reopenWindowDays must be an integer between 1 and ${MAX_REOPEN_WINDOW_DAYS}.`,
    );
  }
  const currency = normalizeCurrency(limits.currency);
  return {
    ...(maxAmount !== undefined ? { maxAmount } : {}),
    ...(currency ? { currency } : {}),
    dailyCap,
    reopenWindowDays: reopenDaysRaw,
    reviewReopenDays: reopenDaysRaw,
    ...(limits.fieldBounds && Object.keys(limits.fieldBounds).length > 0 ? { fieldBounds: limits.fieldBounds } : {}),
    ...(limits.fieldLimits && Object.keys(limits.fieldLimits).length > 0 ? { fieldLimits: limits.fieldLimits } : {}),
  };
}

function strictestAgentMode(a: AgentDecisionMode, b: AgentDecisionMode): AgentDecisionMode {
  const rank: Record<AgentDecisionMode, number> = { not_allowed: 0, with_review: 1, without_review: 2 };
  return rank[a] <= rank[b] ? a : b;
}

function mergeFieldBoundEntry(a: unknown, b: unknown): unknown {
  if (typeof a === "number" && typeof b === "number") return Math.min(a, b);
  if (Array.isArray(a) && Array.isArray(b)) return a.filter((v) => b.includes(v));
  if (a !== null && typeof a === "object" && !Array.isArray(a) && b !== null && typeof b === "object" && !Array.isArray(b)) {
    const oa = a as Record<string, unknown>;
    const ob = b as Record<string, unknown>;
    const out: Record<string, unknown> = { ...oa, ...ob };
    if (typeof oa.max === "number" && typeof ob.max === "number") out.max = Math.min(oa.max, ob.max);
    else if (typeof oa.max === "number") out.max = oa.max;
    else if (typeof ob.max === "number") out.max = ob.max;
    if (typeof oa.min === "number" && typeof ob.min === "number") out.min = Math.max(oa.min, ob.min);
    else if (typeof oa.min === "number") out.min = oa.min;
    else if (typeof ob.min === "number") out.min = ob.min;
    if (Array.isArray(oa.allowed) && Array.isArray(ob.allowed)) {
      out.allowed = oa.allowed.filter((v) => (ob.allowed as unknown[]).includes(v));
    } else if (Array.isArray(oa.allowed)) {
      out.allowed = oa.allowed;
    } else if (Array.isArray(ob.allowed)) {
      out.allowed = ob.allowed;
    }
    return out;
  }
  return b;
}

function mergeWithoutReviewLimits(
  list: Array<NonNullable<DecisionType["agentWithoutReviewLimits"]>>,
): DecisionType["agentWithoutReviewLimits"] | undefined {
  if (!list.length) return undefined;
  let dailyCap = list[0].dailyCap ?? 1;
  let maxAmount = list[0].maxAmount;
  let currency = normalizeCurrency(list[0].currency);
  let reopenWindowDays = list[0].reopenWindowDays ?? list[0].reviewReopenDays ?? DEFAULT_REOPEN_WINDOW_DAYS;
  const fieldBounds: Record<string, unknown> = { ...(list[0].fieldBounds ?? {}), ...(list[0].fieldLimits ?? {}) };

  for (let i = 1; i < list.length; i += 1) {
    const item = list[i];
    if (typeof item.dailyCap === "number") {
      dailyCap = Math.min(dailyCap, item.dailyCap);
    }
    if (item.maxAmount !== undefined) {
      maxAmount = maxAmount === undefined ? item.maxAmount : Math.min(maxAmount, item.maxAmount);
    }
    const itemCurrency = normalizeCurrency(item.currency);
    if (itemCurrency) {
      if (currency && currency !== itemCurrency) {
        // Conflicting currencies across matched without_review rules: fail closed to with_review.
        return undefined;
      }
      currency = itemCurrency;
    }
    const days = item.reopenWindowDays ?? item.reviewReopenDays ?? DEFAULT_REOPEN_WINDOW_DAYS;
    reopenWindowDays = Math.min(reopenWindowDays, days);
    const nextBounds = { ...(item.fieldBounds ?? {}), ...(item.fieldLimits ?? {}) };
    for (const [key, val] of Object.entries(nextBounds)) {
      fieldBounds[key] = key in fieldBounds ? mergeFieldBoundEntry(fieldBounds[key], val) : val;
    }
  }
  const hasFieldBounds = Object.keys(fieldBounds).length > 0;
  return {
    ...(maxAmount !== undefined ? { maxAmount } : {}),
    ...(currency ? { currency } : {}),
    dailyCap,
    reopenWindowDays,
    reviewReopenDays: reopenWindowDays,
    ...(hasFieldBounds ? { fieldBounds, fieldLimits: fieldBounds } : {}),
  };
}

export function createDecisionRightsService(options: DecisionRightsServiceOptions) {
  const { repository, memberships, orgRoles, adminPrivileges, calendarOoo, awayDelegate, agentDelegations, events, audit } = options;
  const clock = options.now ?? Date.now;

  async function resolveAdminStanding(context: ExecutionContext): Promise<AdminStanding | undefined> {
    if (isUnrestrictedOrgAdmin(context)) return { mode: "organization" };
    const privs = adminPrivileges();
    if (privs) {
      // Authoritative BP57 privilege check: narrowed department roles lacking `authorization.decisionRights.manage`
      // return `undefined` and must NEVER fall back to generic department scopes.
      return privs.scopeForPrivileges(context, [DECISION_RIGHTS_MANAGE_PRIVILEGE]);
    }
    // Isolated unit-test fallback ONLY when `ADMIN_PRIVILEGES` service is absent and caller is an undelegated full department_admin.
    if (!context.delegation && context.actor.kind === "person" && memberships?.adminScopesFor) {
      const scopes = await memberships.adminScopesFor(context.workspace, context.actor.id);
      const targets = scopes.filter((s) => s.role === "department_admin").flatMap((s) => s.scopes);
      if (targets.length > 0) {
        return {
          mode: "department",
          targets,
        };
      }
    }
    return undefined;
  }

  async function requireAdminStanding(context: ExecutionContext): Promise<AdminStanding> {
    const standing = await resolveAdminStanding(context);
    if (!standing) {
      throw new WorkspaceError(
        "forbidden",
        "Managing decision rights requires an organization administrator or a scoped department administrator.",
      );
    }
    return standing;
  }

  async function departmentCoveredByTargets(
    workspace: string,
    departmentId: string | null,
    targets: readonly AdminScopeTarget[],
    requireDescendants: boolean,
  ): Promise<boolean> {
    if (!departmentId) return false;
    const chain = (await memberships?.departmentChain?.(workspace, { department: departmentId })) ?? [departmentId];
    for (const target of targets) {
      if (target.departmentId === departmentId) {
        if (!requireDescendants || target.includeDescendants) return true;
      }
      if (target.includeDescendants && chain.includes(target.departmentId)) {
        return true;
      }
    }
    return false;
  }

  async function recordAudit(
    context: ExecutionContext,
    capability: string,
    outcome: "done" | "forbidden" | "invalid_input",
    resourceId: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    if (!audit) return;
    await audit
      .add({
        id: randomUUID(),
        workspace: context.workspace,
        at: clock(),
        actor: context.actor,
        channel: context.channel,
        capability,
        outcome,
        requestId: context.requestId,
        ...(context.delegation ? { delegation: context.delegation } : {}),
        operation: {
          service: "authorization",
          resource: { workspace: context.workspace, type: DECISION_RIGHTS_RESOURCE, id: resourceId },
          ...extra,
        },
      })
      .catch(() => undefined);
  }

  async function listRules(
    context: ExecutionContext,
    filter: { decisionTypeId?: string; departmentId?: string } = {},
  ): Promise<DecisionRightsRule[]> {
    const standing = await requireAdminStanding(context);
    if (standing.mode === "department" && filter.departmentId) {
      const covered = await departmentCoveredByTargets(context.workspace, filter.departmentId, standing.targets, false);
      if (!covered) {
        throw new WorkspaceError(
          "forbidden",
          "Department administrators can only view decision rights rules inside their assigned department scope.",
        );
      }
    }
    const stored = await repository.listRules(context.workspace, filter);
    if (standing.mode === "organization") {
      return stored.map(materializeDecisionRightsRule);
    }
    const visible: DecisionRightsRule[] = [];
    for (const row of stored) {
      if (row.departmentId && (await departmentCoveredByTargets(context.workspace, row.departmentId, standing.targets, false))) {
        visible.push(materializeDecisionRightsRule(row));
      }
    }
    return visible;
  }

  async function getRule(context: ExecutionContext, id: string): Promise<DecisionRightsRule> {
    const standing = await requireAdminStanding(context);
    const stored = await repository.getRule(context.workspace, id);
    if (!stored) throw new WorkspaceError("not_found", `Decision rights rule '${id}' not found.`);
    if (standing.mode === "department") {
      const covered = await departmentCoveredByTargets(context.workspace, stored.departmentId, standing.targets, false);
      if (!covered) {
        throw new WorkspaceError(
          "forbidden",
          "Department administrators can only inspect decision rights rules inside their assigned department scope.",
        );
      }
    }
    return materializeDecisionRightsRule(stored);
  }

  async function validateAndPrepareRule(
    context: ExecutionContext,
    standing: AdminStanding,
    input: UpsertDecisionRightsRuleInput,
  ): Promise<{ stored: StoredDecisionRightsRule; isUpdate: boolean }> {
    const decisionTypeId = input.decisionTypeId?.trim();
    if (!decisionTypeId) {
      throw new WorkspaceError("invalid_input", "decisionTypeId is required.");
    }
    const rawDept = input.condition?.departmentId ?? input.departmentId ?? null;
    const departmentId = rawDept && rawDept.trim() ? rawDept.trim() : null;
    const includeDescendants = input.condition?.includeDescendants ?? input.includeDescendants ?? true;

    const existing = input.id ? await repository.getRule(context.workspace, input.id) : undefined;
    if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      throw new WorkspaceError("conflict", `Decision rights rule '${existing.id}' has changed; reload and try again.`);
    }

    const agentDecision: AgentDecisionMode = input.agentDecision ?? existing?.agentDecision ?? "not_allowed";
    if (!VALID_AGENT_MODES.has(agentDecision)) {
      throw new WorkspaceError("invalid_input", `Unsupported agentDecision mode '${agentDecision}'.`);
    }

    // Department admin boundaries (DEC-BP-020, DEC-BP-023, ADR 0086):
    // - Cannot create or modify org-wide rules or rules outside their assigned department scope.
    // - Cannot enable `without_review` (privileged org-wide admin opt-in only).
    if (standing.mode === "department") {
      if (existing) {
        const existingCovered = await departmentCoveredByTargets(context.workspace, existing.departmentId, standing.targets, false);
        if (!existingCovered) {
          throw new WorkspaceError(
            "forbidden",
            "Department administrators cannot modify decision rights rules outside their assigned department scope.",
          );
        }
      }
      if (!departmentId) {
        throw new WorkspaceError(
          "forbidden",
          "Department administrators cannot create or edit organization-wide decision rights rules; specify a department inside your scope.",
        );
      }
      const targetCovered = await departmentCoveredByTargets(context.workspace, departmentId, standing.targets, includeDescendants);
      if (!targetCovered) {
        throw new WorkspaceError(
          "forbidden",
          `Department '${departmentId}' is outside your assigned department administrator scope.`,
        );
      }
      if (agentDecision === "without_review") {
        throw new WorkspaceError(
          "forbidden",
          "Enabling agent decisions without review requires an organization-wide privileged administrator.",
        );
      }
    }

    if (departmentId && memberships?.departmentExists) {
      const exists = await memberships.departmentExists(context.workspace, departmentId);
      if (!exists) {
        throw new WorkspaceError("invalid_input", `Department '${departmentId}' does not exist in this workspace.`);
      }
    }

    const deciders = validateSubjects(input.deciders, "deciders");
    if (!deciders.length) {
      throw new WorkspaceError("invalid_input", "At least one decider subject is required.");
    }
    const consulted = validateSubjects(input.consulted, "consulted");
    const informed = validateSubjects(input.informed, "informed");
    const driverList = input.driver ? validateSubjects([input.driver], "driver") : [];
    const driver = driverList[0];

    const condition = normalizeCondition(input.condition, departmentId, includeDescendants);

    let agentWithoutReviewLimits: DecisionType["agentWithoutReviewLimits"] | undefined;
    if (agentDecision === "without_review") {
      const rawLimits = input.agentWithoutReviewLimits ?? existing?.agentWithoutReviewLimits;
      agentWithoutReviewLimits = normalizeWithoutReviewLimits(rawLimits);
    } else if (input.agentWithoutReviewLimits) {
      // Limits are only carried when without_review is active; ignore stale null/empty objects cleanly.
      agentWithoutReviewLimits = undefined;
    }

    const priority = input.priority ?? existing?.priority ?? 100;
    if (!Number.isInteger(priority) || priority < 0 || priority > 100_000) {
      throw new WorkspaceError("invalid_input", "priority must be an integer between 0 and 100000.");
    }

    const at = clock();
    const id = input.id?.trim() || existing?.id || `dr-${randomUUID()}`;
    const stored: StoredDecisionRightsRule = {
      id,
      workspaceId: context.workspace,
      decisionTypeId,
      ...(input.name?.trim() ? { name: input.name.trim() } : existing?.name ? { name: existing.name } : {}),
      ...(input.description?.trim() ? { description: input.description.trim() } : existing?.description ? { description: existing.description } : {}),
      priority,
      departmentId,
      includeDescendants,
      condition,
      deciders,
      consulted,
      informed,
      ...(driver ? { driver } : {}),
      agentDecision,
      ...(agentWithoutReviewLimits ? { agentWithoutReviewLimits } : {}),
      createdBy: existing?.createdBy ?? context.actor.id,
      updatedBy: context.actor.id,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      version: (existing?.version ?? 0) + 1,
    };

    return { stored, isUpdate: Boolean(existing) };
  }

  async function upsertRule(context: ExecutionContext, input: UpsertDecisionRightsRuleInput): Promise<DecisionRightsRule> {
    const standing = await requireAdminStanding(context);
    const { stored, isUpdate } = await validateAndPrepareRule(context, standing, input);
    await repository.putRule(stored);
    const materialized = materializeDecisionRightsRule(stored);
    await events?.publish(
      context,
      AUTHORIZATION_DECISION_RIGHTS_EVENTS.updated,
      {
        ruleId: stored.id,
        decisionTypeId: stored.decisionTypeId,
        departmentId: stored.departmentId,
        agentDecision: stored.agentDecision,
        version: stored.version,
        action: isUpdate ? "updated" : "created",
      },
      { subject: stored.id },
    );
    await recordAudit(context, "authorization.decisionRights.upsert", "done", stored.id, {
      decisionTypeId: stored.decisionTypeId,
      departmentId: stored.departmentId,
      agentDecision: stored.agentDecision,
      version: stored.version,
    });
    return materialized;
  }

  async function deleteRule(context: ExecutionContext, id: string): Promise<{ deleted: boolean; id: string }> {
    const standing = await requireAdminStanding(context);
    const existing = await repository.getRule(context.workspace, id);
    if (!existing) throw new WorkspaceError("not_found", `Decision rights rule '${id}' not found.`);
    if (standing.mode === "department") {
      const covered = await departmentCoveredByTargets(context.workspace, existing.departmentId, standing.targets, false);
      if (!covered) {
        throw new WorkspaceError(
          "forbidden",
          "Department administrators cannot delete decision rights rules outside their assigned department scope.",
        );
      }
    }
    const deleted = await repository.deleteRule(context.workspace, id);
    if (deleted) {
      await events?.publish(
        context,
        AUTHORIZATION_DECISION_RIGHTS_EVENTS.deleted,
        {
          ruleId: existing.id,
          decisionTypeId: existing.decisionTypeId,
          departmentId: existing.departmentId,
        },
        { subject: existing.id },
      );
      await recordAudit(context, "authorization.decisionRights.delete", "done", existing.id, {
        decisionTypeId: existing.decisionTypeId,
        departmentId: existing.departmentId,
      });
    }
    return { deleted, id };
  }

  async function exportCsv(
    context: ExecutionContext,
    filter: { decisionTypeId?: string; departmentId?: string } = {},
  ): Promise<{ csv: string; rowCount: number; filename: string }> {
    const rules = await listRules(context, filter);
    const lines: string[] = [CSV_HEADERS.join(",")];
    for (const rule of rules) {
      const minAmount = rule.condition.minAmount ?? rule.condition.amountMin;
      const maxAmount = rule.condition.maxAmount ?? rule.condition.amountMax;
      const matchers: DecisionRightsFieldMatcher[] = [
        ...(rule.condition.fieldMatchers ?? []),
        ...(rule.condition.field && !rule.condition.fieldMatchers?.length
          ? [{ field: rule.condition.field, operator: rule.condition.operator ?? "eq", value: rule.condition.value }]
          : []),
      ];
      const wrFieldBounds =
        rule.agentWithoutReviewLimits?.fieldBounds ?? rule.agentWithoutReviewLimits?.fieldLimits;
      const cells: string[] = [
        rule.id,
        rule.decisionTypeId,
        rule.name ?? "",
        String(rule.priority),
        rule.condition.departmentId ?? "",
        rule.condition.departmentId ? String(rule.condition.includeDescendants !== false) : "",
        minAmount !== undefined ? String(minAmount) : "",
        maxAmount !== undefined ? String(maxAmount) : "",
        rule.condition.currency ?? "",
        (rule.condition.sensitivityLabelIds ?? []).join(";"),
        (rule.condition.reversibilities ?? []).join(";"),
        matchers.length ? JSON.stringify(matchers) : "",
        formatSubjectsCsv(rule.deciders),
        formatSubjectsCsv(rule.consulted),
        formatSubjectsCsv(rule.informed),
        rule.driver ? formatSubjectsCsv([rule.driver]) : "",
        rule.agentDecision ?? "not_allowed",
        rule.agentWithoutReviewLimits?.maxAmount !== undefined ? String(rule.agentWithoutReviewLimits.maxAmount) : "",
        rule.agentWithoutReviewLimits?.dailyCap !== undefined ? String(rule.agentWithoutReviewLimits.dailyCap) : "",
        rule.agentWithoutReviewLimits?.reopenWindowDays !== undefined
          ? String(rule.agentWithoutReviewLimits.reopenWindowDays)
          : rule.agentWithoutReviewLimits?.reviewReopenDays !== undefined
            ? String(rule.agentWithoutReviewLimits.reviewReopenDays)
            : "",
        wrFieldBounds && Object.keys(wrFieldBounds).length > 0 ? JSON.stringify(wrFieldBounds) : "",
      ];
      lines.push(cells.map((cell) => escapeCsvCell(sanitizeCsvCell(cell))).join(","));
    }
    const day = utcDayKey(clock());
    await recordAudit(context, "authorization.decisionRights.exportCsv", "done", context.workspace, {
      rowCount: rules.length,
    });
    return {
      csv: `${lines.join("\n")}\n`,
      rowCount: rules.length,
      filename: `decision-rights-${day}.csv`,
    };
  }

  async function importCsv(
    context: ExecutionContext,
    input: { csv: string; dryRun?: boolean },
  ): Promise<CsvImportResult> {
    const standing = await requireAdminStanding(context);
    if (!input.csv || Buffer.byteLength(input.csv, "utf8") > MAX_CSV_BYTES) {
      throw new WorkspaceError("invalid_input", "CSV content must be non-empty and under 1 MB.");
    }
    const rows = parseCsvRows(input.csv);
    if (rows.length < 2) {
      throw new WorkspaceError("invalid_input", "CSV must include a header row and at least one data row.");
    }
    if (rows.length - 1 > MAX_CSV_ROWS) {
      throw new WorkspaceError("invalid_input", `CSV import supports at most ${MAX_CSV_ROWS} rules per batch.`);
    }

    const header = rows[0].map((h) => h.trim().toLowerCase());
    const idx = (name: string) => header.indexOf(name);
    if (idx("decision_type_id") < 0 || idx("deciders") < 0) {
      throw new WorkspaceError("invalid_input", "CSV header must include 'decision_type_id' and 'deciders'.");
    }
    const cellOf = (row: string[], name: string): string => {
      const i = idx(name);
      return i >= 0 && i < row.length ? unsanitizeCsvCell(row[i].trim()) : "";
    };

    const errors: CsvImportRowError[] = [];
    const prepared: { stored: StoredDecisionRightsRule; isUpdate: boolean }[] = [];

    for (let r = 1; r < rows.length; r += 1) {
      const row = rows[r];
      const rowNum = r + 1;
      try {
        const id = cellOf(row, "id") || undefined;
        const decisionTypeId = cellOf(row, "decision_type_id");
        const rawName = cellOf(row, "name");
        const priorityRaw = cellOf(row, "priority");
        const priority = priorityRaw ? Number(priorityRaw) : 100;
        const departmentId = cellOf(row, "department_id") || null;
        const includeDescRaw = cellOf(row, "include_descendants").toLowerCase();
        const includeDescendants = includeDescRaw === "" ? true : includeDescRaw !== "false" && includeDescRaw !== "0";
        const amountMinRaw = cellOf(row, "amount_min");
        const amountMaxRaw = cellOf(row, "amount_max");
        const minAmount = amountMinRaw ? Number(amountMinRaw) : undefined;
        const maxAmount = amountMaxRaw ? Number(amountMaxRaw) : undefined;
        const currency = cellOf(row, "currency") || undefined;
        const sensitivityLabelIds = cellOf(row, "sensitivity_label_ids")
          ? cellOf(row, "sensitivity_label_ids").split(";").map((s) => s.trim()).filter(Boolean)
          : undefined;
        const reversibilities = cellOf(row, "reversibilities")
          ? (cellOf(row, "reversibilities").split(";").map((s) => s.trim()).filter(Boolean) as DecisionReversibility[])
          : undefined;
        const matchersRaw = cellOf(row, "field_matchers");
        let fieldMatchers: DecisionRightsFieldMatcher[] | undefined;
        if (matchersRaw) {
          const parsed = JSON.parse(matchersRaw);
          if (!Array.isArray(parsed)) throw new WorkspaceError("invalid_input", "field_matchers must be a JSON array.");
          fieldMatchers = parsed as DecisionRightsFieldMatcher[];
        }
        const deciders = parseSubjectsCsv(cellOf(row, "deciders"));
        const consulted = parseSubjectsCsv(cellOf(row, "consulted"));
        const informed = parseSubjectsCsv(cellOf(row, "informed"));
        const driverList = parseSubjectsCsv(cellOf(row, "driver"));
        const agentDecision = (cellOf(row, "agent_decision") || "not_allowed") as AgentDecisionMode;
        const wrMaxRaw = cellOf(row, "without_review_max_amount");
        const wrCapRaw = cellOf(row, "without_review_daily_cap");
        const wrReopenRaw = cellOf(row, "without_review_reopen_days");
        const wrFieldBoundsRaw = cellOf(row, "without_review_field_bounds");
        let wrFieldBounds: Record<string, unknown> | undefined;
        if (wrFieldBoundsRaw) {
          const parsed = JSON.parse(wrFieldBoundsRaw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new WorkspaceError("invalid_input", "without_review_field_bounds must be a JSON object.");
          }
          wrFieldBounds = parsed as Record<string, unknown>;
        }
        const agentWithoutReviewLimits =
          agentDecision === "without_review"
            ? {
                ...(wrMaxRaw ? { maxAmount: Number(wrMaxRaw) } : {}),
                ...(currency ? { currency } : {}),
                dailyCap: wrCapRaw ? Number(wrCapRaw) : 0,
                ...(wrReopenRaw ? { reopenWindowDays: Number(wrReopenRaw) } : {}),
                ...(wrFieldBounds && Object.keys(wrFieldBounds).length > 0 ? { fieldBounds: wrFieldBounds } : {}),
              }
            : undefined;

        const item = await validateAndPrepareRule(context, standing, {
          ...(id ? { id } : {}),
          decisionTypeId,
          ...(rawName ? { name: rawName } : {}),
          priority,
          departmentId,
          includeDescendants,
          condition: {
            ...(departmentId ? { departmentId, includeDescendants } : {}),
            ...(minAmount !== undefined ? { minAmount } : {}),
            ...(maxAmount !== undefined ? { maxAmount } : {}),
            ...(currency ? { currency } : {}),
            ...(sensitivityLabelIds?.length ? { sensitivityLabelIds } : {}),
            ...(reversibilities?.length ? { reversibilities } : {}),
            ...(fieldMatchers?.length ? { fieldMatchers } : {}),
          },
          deciders,
          consulted,
          informed,
          ...(driverList[0] ? { driver: driverList[0] } : {}),
          agentDecision,
          ...(agentWithoutReviewLimits ? { agentWithoutReviewLimits } : {}),
        });
        prepared.push(item);
      } catch (err) {
        if (err instanceof WorkspaceError && err.code === "forbidden") {
          errors.push({ row: rowNum, message: err.message, code: "forbidden" });
        } else {
          errors.push({ row: rowNum, message: err instanceof Error ? err.message : String(err), code: "invalid_input" });
        }
      }
    }

    if (input.dryRun) {
      return {
        dryRun: true,
        created: 0,
        updated: 0,
        validCount: prepared.length,
        errors,
        rules: prepared.map((p) => materializeDecisionRightsRule(p.stored)),
      };
    }

    const forbiddenError = errors.find((e) => e.code === "forbidden");
    if (forbiddenError) {
      throw new WorkspaceError("forbidden", `Row ${forbiddenError.row}: ${forbiddenError.message}`);
    }
    if (errors.length > 0) {
      throw new WorkspaceError(
        "invalid_input",
        `CSV import failed with ${errors.length} validation error(s): Row ${errors[0].row}: ${errors[0].message}`,
        { detail: { errors: errors.map((e) => ({ row: e.row, message: e.message, code: e.code })) } },
      );
    }

    let created = 0;
    let updated = 0;
    const saved: DecisionRightsRule[] = [];
    await repository.atomically(async (store) => {
      for (const item of prepared) {
        await store.putRule(item.stored);
      }
    });
    for (const item of prepared) {
      if (item.isUpdate) updated += 1;
      else created += 1;
      const mat = materializeDecisionRightsRule(item.stored);
      saved.push(mat);
      await events?.publish(
        context,
        AUTHORIZATION_DECISION_RIGHTS_EVENTS.updated,
        {
          ruleId: item.stored.id,
          decisionTypeId: item.stored.decisionTypeId,
          departmentId: item.stored.departmentId,
          agentDecision: item.stored.agentDecision,
          version: item.stored.version,
          action: item.isUpdate ? "updated" : "created",
        },
        { subject: item.stored.id },
      );
    }

    await recordAudit(context, "authorization.decisionRights.importCsv", "done", context.workspace, {
      created,
      updated,
    });
    return {
      dryRun: false,
      created,
      updated,
      validCount: saved.length,
      errors: [],
      rules: saved,
    };
  }

  function ruleMatchesQuery(
    rule: StoredDecisionRightsRule,
    query: DecisionRightsQuery,
    effectiveDepartmentId: string | null,
    deptChain: readonly string[],
    amount: number | undefined,
    currency: string | undefined,
  ): boolean {
    if (rule.departmentId) {
      if (!effectiveDepartmentId) return false;
      if (rule.includeDescendants) {
        if (!deptChain.includes(rule.departmentId)) return false;
      } else if (effectiveDepartmentId !== rule.departmentId) {
        return false;
      }
    }

    const minAmount = rule.condition.minAmount ?? rule.condition.amountMin;
    const maxAmount = rule.condition.maxAmount ?? rule.condition.amountMax;
    if (minAmount !== undefined) {
      if (!isFiniteNumber(amount) || amount < minAmount) return false;
    }
    if (maxAmount !== undefined) {
      if (!isFiniteNumber(amount) || amount > maxAmount) return false;
    }
    if (rule.condition.currency) {
      if (!currency || currency.toUpperCase() !== rule.condition.currency.toUpperCase()) return false;
    }

    if (rule.condition.sensitivityLabelIds?.length) {
      if (!query.sensitivityLabelId || !rule.condition.sensitivityLabelIds.includes(query.sensitivityLabelId)) {
        return false;
      }
    }

    if (rule.condition.reversibilities?.length) {
      if (!query.reversibility || !rule.condition.reversibilities.includes(query.reversibility)) {
        return false;
      }
    }

    const matchers: DecisionRightsFieldMatcher[] = [...(rule.condition.fieldMatchers ?? [])];
    if (rule.condition.field && !rule.condition.fieldMatchers?.length) {
      matchers.push({
        field: rule.condition.field,
        operator: rule.condition.operator ?? "eq",
        value: rule.condition.value,
      });
    }
    for (const matcher of matchers) {
      const actual = query.fields?.[matcher.field] ?? (matcher.field === "amount" ? amount : undefined);
      if (!compareFieldMatcher(matcher, actual)) return false;
    }
    return true;
  }

  async function resolveSubjectUsers(
    workspace: string,
    subject: DecisionRightsSubject,
    effectiveDepartmentId: string | null,
    requesterUserId: string,
    amount: number | undefined,
    currency: string | undefined,
    roleLimitNotes: string[],
  ): Promise<string[]> {
    switch (subject.kind) {
      case "user":
        return subject.id ? [subject.id] : [];
      case "group":
        return (await memberships?.groupMemberUsers?.(workspace, subject.id)) ?? [];
      case "organization_role": {
        const port = orgRoles();
        if (!port) return [];
        const resolved = await port.resolveHolders(workspace, subject.id, effectiveDepartmentId);
        if (!resolved || !resolved.holders.length) return [];
        // Generalize BP57 org-role approval limits into unified decision rights (ADR 0076):
        // fail closed when amount or currency is missing, currency mismatches, or amount exceeds approvalLimit.
        if (resolved.approvalLimit) {
          if (!isFiniteNumber(amount) || amount < 0) {
            roleLimitNotes.push(
              `${resolved.role.name} approval limit (${resolved.approvalLimit.amount} ${resolved.approvalLimit.currency}) requires an explicit non-negative amount`,
            );
            return [];
          }
          if (!currency || currency.toUpperCase() !== resolved.approvalLimit.currency.toUpperCase()) {
            roleLimitNotes.push(
              `${resolved.role.name} approval limit currency (${resolved.approvalLimit.currency}) does not match ${currency ?? "unspecified currency"}`,
            );
            return [];
          }
          if (amount > resolved.approvalLimit.amount) {
            roleLimitNotes.push(
              `${resolved.role.name} approval limit (${resolved.approvalLimit.amount} ${resolved.approvalLimit.currency}) exceeded`,
            );
            return [];
          }
        }
        return resolved.holders.map((h) => h.userId);
      }
      case "department_head": {
        const dept = subject.id || effectiveDepartmentId;
        if (!dept) return [];
        return (await memberships?.departmentHeadsOf?.(workspace, dept)) ?? [];
      }
      case "manager_of_requester": {
        const managerId = await memberships?.managerOf?.(workspace, requesterUserId);
        return managerId ? [managerId] : [];
      }
      default:
        return [];
    }
  }

  async function isActiveNonGuestMember(workspace: string, userId: string): Promise<boolean> {
    if (memberships?.membership) {
      const m = await memberships.membership(workspace, userId);
      return Boolean(m && m.state === "active" && m.role !== "guest");
    }
    if (memberships?.roles) {
      const rolesMap = await memberships.roles(workspace, [userId]);
      const role = rolesMap.get(userId);
      return Boolean(role && role !== "guest");
    }
    return true;
  }

  async function whoDecides(
    context: ExecutionContext,
    query: DecisionRightsQuery,
    listing?: {
      rules: Map<string, StoredDecisionRightsRule[]>;
      profiles?: Awaited<ReturnType<NonNullable<Memberships["memberProfiles"]>>>;
    },
  ): Promise<ResolvedDecisionRights> {
    if (context.actor.kind !== "system" && (context.role === "guest" || context.actor.kind === "service")) {
      throw new WorkspaceError("forbidden", "Guests and service accounts cannot query workspace decision rights.");
    }
    const decisionTypeId = query.decisionTypeId?.trim();
    if (!decisionTypeId) {
      throw new WorkspaceError("invalid_input", "decisionTypeId is required.");
    }
    if (query.amount !== undefined && (!isFiniteNumber(query.amount) || query.amount < 0)) {
      throw new WorkspaceError("invalid_input", "amount must be a finite non-negative number.");
    }
    const fieldAmount = query.fields?.amount;
    if (fieldAmount !== undefined && fieldAmount !== null && (!isFiniteNumber(fieldAmount) || fieldAmount < 0)) {
      throw new WorkspaceError("invalid_input", "fields.amount must be a finite non-negative number.");
    }
    if (query.amount !== undefined && isFiniteNumber(fieldAmount) && query.amount !== fieldAmount) {
      throw new WorkspaceError("invalid_input", "query.amount conflicts with fields.amount.");
    }
    const amount = query.amount ?? (isFiniteNumber(fieldAmount) ? fieldAmount : undefined);

    const queryCurrency = normalizeCurrency(query.currency);
    const fieldCurrency = typeof query.fields?.currency === "string" ? normalizeCurrency(query.fields.currency) : undefined;
    if (queryCurrency && fieldCurrency && queryCurrency !== fieldCurrency) {
      throw new WorkspaceError("invalid_input", "query.currency conflicts with fields.currency.");
    }
    const currency = queryCurrency ?? fieldCurrency;

    const requesterUserId = query.requesterUserId?.trim() || context.actor.id;
    const at = clock();

    const ruleKey = decisionTypeId.toLowerCase();
    let candidateRules = listing?.rules.get(ruleKey);
    if (!candidateRules) {
      candidateRules = await repository.listRules(context.workspace, { decisionTypeId });
      listing?.rules.set(ruleKey, candidateRules);
    }
    let effectiveDepartmentId: string | null = query.departmentId?.trim() || null;
    let deptChain: string[] = [];
    if (candidateRules.length && effectiveDepartmentId) {
      deptChain = (await memberships?.departmentChain?.(context.workspace, { department: effectiveDepartmentId })) ?? [effectiveDepartmentId];
    } else if (candidateRules.length && memberships?.departmentChain) {
      deptChain = await memberships.departmentChain(context.workspace, { user: requesterUserId });
      effectiveDepartmentId = deptChain.length > 0 ? deptChain[deptChain.length - 1] : null;
    }

    const matchedRules = candidateRules.filter((rule) =>
      ruleMatchesQuery(rule, query, effectiveDepartmentId, deptChain, amount, currency),
    );

    const profiles = matchedRules.length
      ? listing?.profiles ?? await memberships?.memberProfiles?.(context.workspace)
      : undefined;
    if (listing && profiles) listing.profiles = profiles;
    const nameOf = (userId: string) => profiles?.get(userId)?.name ?? userId;

    const deciderMap = new Map<string, ResolvedDecisionRightsPerson>();
    const consultedMap = new Map<string, ResolvedDecisionRightsPerson>();
    const informedMap = new Map<string, ResolvedDecisionRightsPerson>();
    const driverMap = new Map<string, ResolvedDecisionRightsPerson>();
    const roleLimitNotes: string[] = [];

    const addBucket = async (
      target: Map<string, ResolvedDecisionRightsPerson>,
      rule: StoredDecisionRightsRule,
      subjects: readonly DecisionRightsSubject[],
      applyOooDelegation: boolean,
    ) => {
      for (const subject of subjects) {
        const userIds = await resolveSubjectUsers(
          context.workspace,
          subject,
          effectiveDepartmentId,
          requesterUserId,
          amount,
          currency,
          roleLimitNotes,
        );
        for (const rawUserId of userIds) {
          let effectiveUserId = rawUserId;
          let delegatedFromUserId: string | undefined;
          if (applyOooDelegation) {
            const away = await awayDelegate()?.getActiveDelegate(context.workspace, rawUserId, at);
            const ooo = !away ? await calendarOoo()?.isOutOfOffice(context.workspace, rawUserId, at) : undefined;
            if (
              away &&
              away.delegateUserId &&
              away.delegateUserId !== rawUserId &&
              (await isActiveNonGuestMember(context.workspace, away.delegateUserId))
            ) {
              effectiveUserId = away.delegateUserId;
              delegatedFromUserId = rawUserId;
            } else if (ooo?.outOfOffice) {
              // Calendar OOO detected with no configured eligible away delegate; keep rawUserId.
            }
          }
          if (!target.has(effectiveUserId)) {
            target.set(effectiveUserId, {
              userId: effectiveUserId,
              name: nameOf(effectiveUserId),
              sourceRuleId: rule.id,
              viaSubject: subject,
              ...(delegatedFromUserId ? { delegatedFromUserId } : {}),
            });
          }
        }
      }
    };

    for (const rule of matchedRules) {
      await addBucket(deciderMap, rule, rule.deciders, true);
      await addBucket(consultedMap, rule, rule.consulted, false);
      await addBucket(informedMap, rule, rule.informed, false);
      if (rule.driver) {
        await addBucket(driverMap, rule, [rule.driver], false);
      }
    }

    const deciders = [...deciderMap.values()];
    const consulted = [...consultedMap.values()];
    const informed = [...informedMap.values()];
    const drivers = [...driverMap.values()];

    let agentDecision: AgentDecisionMode = "not_allowed";
    let agentWithoutReviewLimits: DecisionType["agentWithoutReviewLimits"] | undefined;
    if (matchedRules.length > 0) {
      agentDecision = matchedRules[0].agentDecision;
      for (let i = 1; i < matchedRules.length; i += 1) {
        agentDecision = strictestAgentMode(agentDecision, matchedRules[i].agentDecision);
      }
      if (agentDecision === "without_review") {
        const limitsList = matchedRules
          .map((r) => r.agentWithoutReviewLimits)
          .filter((l): l is NonNullable<DecisionType["agentWithoutReviewLimits"]> => Boolean(l));
        agentWithoutReviewLimits = mergeWithoutReviewLimits(limitsList);
        if (!agentWithoutReviewLimits) {
          // Fail closed if any matched rule lacked valid limits.
          agentDecision = "with_review";
        }
      }
    }

    const callerMayDecide = deciders.some((d) => d.userId === requesterUserId);

    const formatPerson = (p: ResolvedDecisionRightsPerson): string => {
      const base = p.name && p.name !== p.userId ? p.name : p.viaSubject?.label ?? p.userId;
      if (p.delegatedFromUserId) {
        const orig = nameOf(p.delegatedFromUserId);
        return `${base} (out-of-office delegate for ${orig})`;
      }
      return base;
    };

    let explanation: string;
    if (matchedRules.length === 0) {
      explanation = "No decision-rights rule matches this request; explicit deciders on the decision apply.";
    } else if (callerMayDecide && deciders.length === 1) {
      const self = deciders[0];
      explanation = self.delegatedFromUserId
        ? `You may decide this yourself (acting as out-of-office delegate for ${nameOf(self.delegatedFromUserId)}).`
        : "You may decide this yourself.";
    } else if (callerMayDecide && deciders.length > 1) {
      const others = deciders.filter((d) => d.userId !== requesterUserId).map(formatPerson).join(" and ");
      explanation = `You may decide alongside ${others}.`;
    } else if (deciders.length > 0) {
      explanation = `This needs ${deciders.map(formatPerson).join(" and ")} to decide.`;
    } else if (roleLimitNotes.length > 0) {
      explanation = `No eligible decider matched: ${roleLimitNotes.join("; ")}.`;
    } else {
      explanation = "Matched rules require a decider, but no active holder is assigned to the configured role or department.";
    }

    return {
      decisionTypeId,
      matchedRuleIds: matchedRules.map((r) => r.id),
      deciders,
      consulted,
      informed,
      drivers,
      agentDecision,
      ...(agentWithoutReviewLimits ? { agentWithoutReviewLimits } : {}),
      callerMayDecide,
      explanation,
    };
  }

  async function canUserDecide(
    context: ExecutionContext,
    userId: string,
    query: DecisionRightsQuery,
  ): Promise<boolean> {
    const resolved = await whoDecides(context, { ...query, requesterUserId: userId });
    return resolved.deciders.some((d) => d.userId === userId);
  }

  async function agentDecisionMode(
    context: ExecutionContext,
    query: DecisionRightsQuery,
  ): Promise<{ mode: AgentDecisionMode; limits?: DecisionType["agentWithoutReviewLimits"] }> {
    const resolved = await whoDecides(context, query);
    return {
      mode: resolved.agentDecision,
      ...(resolved.agentWithoutReviewLimits ? { limits: resolved.agentWithoutReviewLimits } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // AX1 Agent Decision Delegations (DEC-BP-022, DEC-BP-023, ADR 0086)
  // ---------------------------------------------------------------------------

  async function grantDelegation(
    context: ExecutionContext,
    input: GrantAgentDecisionDelegationInput,
  ): Promise<AgentDecisionDelegationRecord> {
    // Hard security invariant (ADR 0086, AGP-052): an agent, delegated app, flow step, guest, or service account
    // can NEVER grant or modify decision authority.
    if (
      context.actor.kind !== "person" ||
      context.role === "guest" ||
      Boolean(context.actor.agent) ||
      Boolean(context.delegation) ||
      Boolean(context.flowStep) ||
      context.channel === "mcp" ||
      context.channel === "automation"
    ) {
      throw new WorkspaceError(
        "forbidden",
        "Only a signed-in non-guest person may grant or modify an agent decision delegation.",
      );
    }
    const agentId = input.agentId?.trim();
    const decisionTypeId = input.decisionTypeId?.trim();
    if (!agentId || !decisionTypeId) {
      throw new WorkspaceError("invalid_input", "agentId and decisionTypeId are required.");
    }
    if (input.maxAmount !== undefined && (!Number.isFinite(input.maxAmount) || input.maxAmount <= 0)) {
      throw new WorkspaceError("invalid_input", "maxAmount must be a positive number.");
    }
    let expiresAt: number | undefined;
    if (input.expiresAt) {
      const parsed = Date.parse(input.expiresAt);
      if (Number.isNaN(parsed)) {
        throw new WorkspaceError("invalid_input", "expiresAt must be a valid ISO-8601 timestamp.");
      }
      expiresAt = parsed;
    }
    const at = clock();
    const appointmentId = input.appointmentId?.trim();
    if (appointmentId) {
      const appt = await agentDelegations()?.get(context.workspace, appointmentId);
      if (
        !appt ||
        !delegationInForce(appt, at) ||
        appt.appointedBy !== context.actor.id ||
        (agentId !== "*" && appt.agent.id !== agentId)
      ) {
        throw new WorkspaceError(
          "forbidden",
          `AX1 appointment '${appointmentId}' is missing, not in force, or does not belong to you and agent '${agentId}'.`,
        );
      }
    }
    const id = input.id?.trim() || `dr-del-${randomUUID()}`;
    const existing = await repository.getDelegation(context.workspace, id);
    if (existing && existing.delegatingUserId !== context.actor.id) {
      throw new WorkspaceError("forbidden", "You can only update your own agent decision delegations.");
    }
    const stored: StoredAgentDecisionDelegation = {
      id,
      workspaceId: context.workspace,
      delegatingUserId: existing?.delegatingUserId ?? context.actor.id,
      agentId,
      ...(input.oauthGrantId?.trim() ? { oauthGrantId: input.oauthGrantId.trim() } : {}),
      ...(appointmentId ? { appointmentId } : {}),
      ...(input.orgRoleId?.trim() ? { orgRoleId: input.orgRoleId.trim() } : {}),
      decisionTypeId,
      departmentId: input.departmentId?.trim() || null,
      ...(input.maxAmount !== undefined ? { maxAmount: input.maxAmount } : {}),
      ...(normalizeCurrency(input.currency) ? { currency: normalizeCurrency(input.currency) } : {}),
      ...(input.fieldLimits && Object.keys(input.fieldLimits).length > 0 ? { fieldLimits: input.fieldLimits } : {}),
      allowWithoutReview: Boolean(input.allowWithoutReview),
      status: "active",
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      version: (existing?.version ?? 0) + 1,
    };
    await repository.putDelegation(stored);
    await recordAudit(context, "authorization.decisionRights.delegation.grant", "done", stored.id, {
      agentId: stored.agentId,
      decisionTypeId: stored.decisionTypeId,
      maxAmount: stored.maxAmount,
      allowWithoutReview: stored.allowWithoutReview,
    });
    return materializeAgentDelegation(stored);
  }

  async function listDelegations(
    context: ExecutionContext,
    filter: { delegatingUserId?: string; agentId?: string; decisionTypeId?: string; status?: "active" | "revoked" | "expired" } = {},
  ): Promise<AgentDecisionDelegationRecord[]> {
    if (context.actor.kind !== "system" && (context.role === "guest" || context.actor.kind === "service")) {
      throw new WorkspaceError("forbidden", "Guests and service accounts cannot list agent decision delegations.");
    }
    const isAdmin = (await resolveAdminStanding(context))?.mode === "organization";
    const effectiveFilter = {
      ...filter,
      ...(!isAdmin ? { delegatingUserId: context.actor.id } : {}),
    };
    const rows = await repository.listDelegations(context.workspace, effectiveFilter);
    return rows.map(materializeAgentDelegation);
  }

  async function revokeDelegation(
    context: ExecutionContext,
    id: string,
  ): Promise<{ revoked: boolean; id: string }> {
    if (
      context.actor.kind !== "person" ||
      context.role === "guest" ||
      Boolean(context.actor.agent) ||
      Boolean(context.delegation) ||
      Boolean(context.flowStep) ||
      context.channel === "mcp" ||
      context.channel === "automation"
    ) {
      throw new WorkspaceError("forbidden", "Only a signed-in non-guest person may revoke an agent decision delegation.");
    }
    const existing = await repository.getDelegation(context.workspace, id);
    if (!existing) throw new WorkspaceError("not_found", `Agent decision delegation '${id}' not found.`);
    if (existing.delegatingUserId !== context.actor.id && !isUnrestrictedOrgAdmin(context)) {
      throw new WorkspaceError("forbidden", "You can only revoke your own agent decision delegations.");
    }
    const revoked = await repository.revokeDelegation(context.workspace, id, context.actor.id, clock());
    await recordAudit(context, "authorization.decisionRights.delegation.revoke", "done", id, { revoked });
    return { revoked, id };
  }

  async function hasActiveAgentDelegation(
    context: ExecutionContext,
    input: { agentId: string; delegatingUserId: string; delegationId?: string; oauthGrantId?: string },
  ): Promise<boolean> {
    const at = clock();
    const candidates: StoredAgentDecisionDelegation[] = [];
    if (input.delegationId) {
      const single = await repository.getDelegation(context.workspace, input.delegationId);
      if (single) candidates.push(single);
    } else {
      const list = await repository.listDelegations(context.workspace, {
        delegatingUserId: input.delegatingUserId,
        agentId: input.agentId,
        status: "active",
      });
      candidates.push(...list);
    }
    for (const candidate of candidates) {
      if (candidate.status !== "active") continue;
      if (candidate.expiresAt !== undefined && candidate.expiresAt <= at) continue;
      if (candidate.delegatingUserId !== input.delegatingUserId) continue;
      if (candidate.agentId !== input.agentId && candidate.agentId !== "*") continue;
      if (candidate.oauthGrantId && (!input.oauthGrantId || candidate.oauthGrantId !== input.oauthGrantId)) continue;
      if (candidate.appointmentId) {
        const appt = await agentDelegations()?.get(context.workspace, candidate.appointmentId);
        if (
          !appt ||
          !delegationInForce(appt, at) ||
          appt.appointedBy !== candidate.delegatingUserId ||
          (candidate.agentId !== "*" && appt.agent.id !== candidate.agentId)
        ) {
          continue;
        }
      }
      return true;
    }
    return false;
  }

  async function checkAgentDelegation(
    context: ExecutionContext,
    input: AgentDelegationCheckInput,
  ): Promise<AgentDelegationCheckResult> {
    const at = clock();
    let candidate: StoredAgentDecisionDelegation | undefined;
    if (input.delegationId) {
      candidate = await repository.getDelegation(context.workspace, input.delegationId);
      if (!candidate) {
        return { valid: false, reason: `Delegation '${input.delegationId}' was not found.` };
      }
      if (candidate.delegatingUserId !== input.delegatingUserId) {
        return { valid: false, reason: "Delegation does not belong to the specified delegating person." };
      }
      if (candidate.agentId !== input.agentId && candidate.agentId !== "*") {
        return { valid: false, reason: "Delegation is not issued for the calling agent." };
      }
    } else {
      const list = await repository.listDelegations(context.workspace, {
        delegatingUserId: input.delegatingUserId,
        agentId: input.agentId,
        decisionTypeId: input.decisionTypeId,
        status: "active",
      });
      candidate = list.find((d) => !d.expiresAt || d.expiresAt > at);
      if (!candidate) {
        return { valid: false, reason: "No active agent decision delegation covers this agent and decision type." };
      }
    }

    const materialized = materializeAgentDelegation(candidate);
    if (candidate.status !== "active") {
      return { valid: false, reason: `Delegation '${candidate.id}' is ${candidate.status}.`, delegation: materialized };
    }
    if (candidate.expiresAt !== undefined && candidate.expiresAt <= at) {
      return { valid: false, reason: `Delegation '${candidate.id}' has expired.`, delegation: materialized };
    }
    if (
      candidate.decisionTypeId !== "*" &&
      candidate.decisionTypeId.toLowerCase() !== input.decisionTypeId.toLowerCase()
    ) {
      return {
        valid: false,
        reason: `Delegation '${candidate.id}' covers '${candidate.decisionTypeId}', not '${input.decisionTypeId}'.`,
        delegation: materialized,
      };
    }
    if (candidate.oauthGrantId && (!input.oauthGrantId || candidate.oauthGrantId !== input.oauthGrantId)) {
      return {
        valid: false,
        reason: "Delegation requires a matching OAuth grant.",
        delegation: materialized,
      };
    }
    if (candidate.appointmentId) {
      const appt = await agentDelegations()?.get(context.workspace, candidate.appointmentId);
      if (
        !appt ||
        !delegationInForce(appt, at) ||
        appt.appointedBy !== candidate.delegatingUserId ||
        (candidate.agentId !== "*" && appt.agent.id !== candidate.agentId)
      ) {
        return {
          valid: false,
          reason: `Linked AX1 appointment '${candidate.appointmentId}' is no longer in force or does not match delegator and agent.`,
          delegation: materialized,
        };
      }
    }
    if (candidate.departmentId) {
      const targetDept = input.departmentId ?? null;
      if (!targetDept) {
        return {
          valid: false,
          reason: `Delegation '${candidate.id}' is scoped to department '${candidate.departmentId}'.`,
          delegation: materialized,
        };
      }
      const chain = (await memberships?.departmentChain?.(context.workspace, { department: targetDept })) ?? [targetDept];
      if (!chain.includes(candidate.departmentId)) {
        return {
          valid: false,
          reason: `Decision department '${targetDept}' is outside delegated department '${candidate.departmentId}'.`,
          delegation: materialized,
        };
      }
    }

    // Check currency, monetary, and field limits (FAIL CLOSED) — exceeding or missing required bounded fields
    // returns `exceededLimit: true` so the decision service refuses deciding and records strictly as a recommendation (DEC-BP-AT-07a).
    if (candidate.currency) {
      if (!input.currency || candidate.currency.toUpperCase() !== input.currency.toUpperCase()) {
        return {
          valid: true,
          exceededLimit: true,
          reason: `Decision currency '${input.currency ?? "unspecified"}' does not match delegated currency '${candidate.currency}'.`,
          delegation: materialized,
        };
      }
    }
    if (candidate.maxAmount !== undefined) {
      if (!isFiniteNumber(input.amount) || input.amount < 0) {
        return {
          valid: true,
          exceededLimit: true,
          reason: `Decision requires an explicit non-negative amount within the member's delegation limit of ${candidate.maxAmount}${candidate.currency ? ` ${candidate.currency}` : ""}.`,
          delegation: materialized,
        };
      }
      if (input.amount > candidate.maxAmount) {
        return {
          valid: true,
          exceededLimit: true,
          reason: `Amount ${input.amount} exceeds the member's delegation limit of ${candidate.maxAmount}${candidate.currency ? ` ${candidate.currency}` : ""}.`,
          delegation: materialized,
        };
      }
    }

    const fieldCheck = checkFieldLimits(candidate.fieldLimits, input.fields);
    if (!fieldCheck.ok) {
      return {
        valid: true,
        exceededLimit: true,
        reason: fieldCheck.reason,
        delegation: materialized,
      };
    }

    return { valid: true, delegation: materialized };
  }

  async function resolveQuotaScopeKey(
    workspaceId: string,
    input: AgentWithoutReviewQuotaInput,
  ): Promise<{ scopeKey: string; governingRuleId?: string }> {
    const candidateIds = input.matchedRuleIds?.length
      ? input.matchedRuleIds
      : input.ruleId
        ? [input.ruleId]
        : [];
    if (candidateIds.length > 0) {
      const rules = (
        await Promise.all(candidateIds.map((id) => repository.getRule(workspaceId, id)))
      ).filter((r): r is StoredDecisionRightsRule => Boolean(r));
      if (rules.length > 0) {
        // Governing rule = tightest dailyCap (preferring wildcard '*' on tie so a wildcard rule shares ONE cap across all types).
        rules.sort((a, b) => {
          const capA = a.agentWithoutReviewLimits?.dailyCap ?? Number.POSITIVE_INFINITY;
          const capB = b.agentWithoutReviewLimits?.dailyCap ?? Number.POSITIVE_INFINITY;
          if (capA !== capB) return capA - capB;
          const wildA = a.decisionTypeId === "*" ? 0 : 1;
          const wildB = b.decisionTypeId === "*" ? 0 : 1;
          if (wildA !== wildB) return wildA - wildB;
          return a.priority - b.priority || a.id.localeCompare(b.id);
        });
        const governing = rules[0];
        return {
          scopeKey: `rule:${governing.id}::${input.delegatingUserId}`,
          governingRuleId: governing.id,
        };
      }
    }
    return {
      scopeKey: `type:${input.decisionTypeId.trim().toLowerCase()}::${input.delegatingUserId}`,
      governingRuleId: input.ruleId,
    };
  }

  async function consumeAgentWithoutReviewQuota(
    context: ExecutionContext,
    input: AgentWithoutReviewQuotaInput,
  ): Promise<AgentWithoutReviewQuotaResult> {
    const at = clock();
    const dayKey = utcDayKey(at);
    const { scopeKey, governingRuleId } = await resolveQuotaScopeKey(context.workspace, input);
    const usageId = `dru-${randomUUID()}`;
    return repository.atomically((store) =>
      store.consumeWithoutReviewDailyCap({
        workspaceId: context.workspace,
        scopeKey,
        dayKey,
        dailyCap: input.dailyCap,
        usage: {
          id: usageId,
          workspaceId: context.workspace,
          decisionId: input.decisionId,
          decisionTypeId: input.decisionTypeId,
          ...(governingRuleId ? { ruleId: governingRuleId } : {}),
          scopeKey,
          dayKey,
          mode: "without_review",
          agentId: input.agentId,
          delegatingUserId: input.delegatingUserId,
          delegationId: input.delegationId,
          ...(input.amount !== undefined ? { amount: input.amount } : {}),
          ...(input.currency ? { currency: normalizeCurrency(input.currency) } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
          createdAt: at,
        },
      }),
    );
  }

  async function releaseAgentWithoutReviewQuota(
    context: ExecutionContext,
    input: AgentWithoutReviewQuotaReleaseInput,
  ): Promise<void> {
    const at = clock();
    await repository.atomically((store) =>
      store.releaseWithoutReviewDailyCap({
        workspaceId: context.workspace,
        scopeKey: input.scopeKey,
        dayKey: input.dayKey,
        ...(input.usageId ? { usageId: input.usageId } : {}),
        releasedAt: at,
      }),
    );
  }

  async function recordAgentDecisionUsage(
    context: ExecutionContext,
    input: AgentDecisionUsageRecordInput,
  ): Promise<{ id: string; dayKey: string }> {
    const at = clock();
    const dayKey = utcDayKey(at);
    const id = `dru-${randomUUID()}`;
    const scopeKey = input.ruleId
      ? `rule:${input.ruleId}::${input.delegatingUserId}`
      : `type:${input.decisionTypeId.trim().toLowerCase()}::${input.delegatingUserId}`;
    await repository.recordUsage({
      id,
      workspaceId: context.workspace,
      decisionId: input.decisionId,
      decisionTypeId: input.decisionTypeId,
      ...(input.ruleId ? { ruleId: input.ruleId } : {}),
      scopeKey,
      dayKey,
      mode: input.mode,
      agentId: input.agentId,
      delegatingUserId: input.delegatingUserId,
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
      ...(input.currency ? { currency: normalizeCurrency(input.currency) } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: at,
    });
    return { id, dayKey };
  }

  const port: DecisionRightsPort = {
    whoDecides,
    forListing(context) {
      const listing = { rules: new Map<string, StoredDecisionRightsRule[]>() };
      const results = new Map<string, ResolvedDecisionRights>();
      return async (query) => {
        const key = JSON.stringify(query);
        const previous = results.get(key);
        if (previous) return previous;
        const result = await whoDecides(context, query, listing);
        if (results.size >= 200) results.clear();
        results.set(key, result);
        return result;
      };
    },
    canUserDecide,
    agentDecisionMode,
    checkAgentDelegation,
    hasActiveAgentDelegation,
    consumeAgentWithoutReviewQuota,
    releaseAgentWithoutReviewQuota,
    recordAgentDecisionUsage,
  };

  return {
    port,
    listRules,
    getRule,
    upsertRule,
    deleteRule,
    exportCsv,
    importCsv,
    whoDecides,
    canUserDecide,
    agentDecisionMode,
    grantDelegation,
    listDelegations,
    revokeDelegation,
    checkAgentDelegation,
    hasActiveAgentDelegation,
    consumeAgentWithoutReviewQuota,
    releaseAgentWithoutReviewQuota,
    recordAgentDecisionUsage,
  };
}

export type DecisionRightsService = ReturnType<typeof createDecisionRightsService>;
