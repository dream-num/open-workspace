import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionException, DecisionPolicyPin, DecisionScope } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { FileLabelsPort } from "@open-workspace/server-core/data-sync";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { BitemporalKnowledgePort, IndexedSource } from "@open-workspace/server-core/knowledge";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import {
  POLICY_RESOURCE,
  POLICY_UPDATED_ATTENTION_KIND,
  type ProjectPoliciesRepository,
  type PolicyStatus,
  type StoredDecisionPolicyPin,
  type StoredWorkspacePolicy,
} from "./policy-repository.ts";
import type { ProjectRecordsRepository, StoredDecision } from "./repository.ts";
import { ADMIN_PROJECT_GOVERNANCE_PRIVILEGE } from "./types-service.ts";

/*
 * BP84-Lite — Policies in Force Service (DEC-BP-080 to 083, DEC-BP-AT-26 to 29).
 *
 * Implements the 4-piece lean Policies suite:
 *   1. Approved locked policy versions linked to Drive files ("Policy" label) with strict
 *      `effectiveFrom` / `effectiveUntil` windows and post-lock immutability.
 *   2. "My policies" scoped to caller's organization + department memberships, highlighting
 *      versions updated since last opened and emitting light P2 update notices.
 *   3. Date-aware policy resolution & deterministic secretary Q&A (`answerForDate`) backed by
 *      BP68 bitemporal knowledge facts (works 100% with zero models configured, P.3).
 *   4. Decision policy pinning & one-off exception tagging (`this_case_only` = "one-off: this case only")
 *      plus `PROJECT_RECORDS_PORT.listPoliciesInForce` wiring for BP75 Decision Briefs.
 */

export const POLICY_DRAFT_PRIVILEGE = "projects.policies.draft";

export const POLICY_EVENTS = {
  policyApproved: "projects.policy.approved",
  policyPinned: "projects.policy.pinned",
  policyExceptionRecorded: "projects.policy.excepted",
} as const;

export const POLICY_LABEL_NAME = "Policy";

const DAY_MS = 86_400_000;
const STRICT_ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

const MONTHS: Readonly<Record<string, number>> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

export interface PolicyView {
  id: string;
  workspaceId: string;
  slug: string;
  title: string;
  category: string;
  driveFileId?: string;
  pinnedFileVersion?: string;
  versionNumber: number;
  summary: string;
  rulesText: string;
  policyLimits: Record<string, unknown>;
  status: PolicyStatus;
  effectiveFrom?: string;
  effectiveUntil?: string;
  supersedesPolicyId?: string;
  ownerUserId: string;
  departmentIds: string[];
  decisionTypeIds: string[];
  approvedBy?: string;
  approvedAt?: string;
  approvalRequestId?: string;
  inForceAsOf?: boolean;
  updatedSinceLastOpened?: boolean;
  lastSeenVersion?: number;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionPolicyPinView {
  id: string;
  workspaceId: string;
  decisionId: string;
  policyId: string;
  policyVersionNumber: number;
  policyTitle: string;
  policyEffectiveFrom: string;
  pinnedFileVersion?: string;
  isException: boolean;
  exceptionReason?: string;
  exceptionScope?: DecisionScope;
  exceptionScopeLabel?: string;
  approvedByUserId?: string;
  pinnedBy: string;
  pinnedAt: string;
}

export interface PolicyAnswerCitation {
  policyId: string;
  slug: string;
  title: string;
  versionNumber: number;
  effectiveFrom: string;
  effectiveUntil?: string;
  driveFileId?: string;
  pinnedFileVersion?: string;
  matchedClause?: string;
  matchedLimits?: Record<string, unknown>;
}

export interface PolicyAnswerResult {
  asOf: string;
  answered: boolean;
  answer: string;
  policy?: PolicyView;
  citations: PolicyAnswerCitation[];
  bitemporalFactIds: string[];
}

export interface CreatePolicyDraftInput {
  slug?: string;
  title: string;
  category?: string;
  driveFileId?: string;
  pinnedFileVersion?: string;
  summary?: string;
  rulesText: string;
  policyLimits?: Record<string, unknown>;
  effectiveFrom?: string | number;
  supersedesPolicyId?: string;
  departmentIds?: string[];
  decisionTypeIds?: string[];
  approvalRequestId?: string;
}

export interface UpdatePolicyDraftInput {
  policyId: string;
  title?: string;
  category?: string;
  driveFileId?: string | null;
  pinnedFileVersion?: string | null;
  summary?: string;
  rulesText?: string;
  policyLimits?: Record<string, unknown>;
  effectiveFrom?: string | number | null;
  departmentIds?: string[];
  decisionTypeIds?: string[];
}

export interface ApproveAndLockPolicyInput {
  policyId: string;
  effectiveFrom?: string | number;
  pinnedFileVersion?: string;
  approvalRequestId?: string;
  notifyApplicable?: boolean;
}

export interface PoliciesInForceInput {
  asOf?: string | number;
  slug?: string;
  departmentId?: string;
  decisionTypeId?: string;
  query?: string;
}

export interface MyPoliciesInput {
  asOf?: string | number;
  query?: string;
}

export interface PinPolicyToDecisionInput {
  decisionId: string;
  policyId?: string;
  policySlug?: string;
  asOf?: string | number;
  isException?: boolean;
  exceptionReason?: string;
  exceptionScope?: DecisionScope;
  approvedByUserId?: string;
}

export interface RecordPolicyExceptionInput {
  decisionId: string;
  policyId?: string;
  policySlug?: string;
  asOf?: string | number;
  reason: string;
  scope?: DecisionScope;
  approvedByUserId?: string;
}

export interface AnswerPolicyForDateInput {
  question: string;
  asOf?: string | number;
  slug?: string;
  departmentId?: string;
}

export interface PolicyServiceOptions {
  policiesRepository: ProjectPoliciesRepository;
  projectRecordsRepository: ProjectRecordsRepository;
  events: Events;
  memberships?: Memberships;
  notifications?: Notifications;
  documents?: () => Documents | undefined;
  fileLabels?: () => FileLabelsPort | undefined;
  bitemporalKnowledge?: () => BitemporalKnowledgePort | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  assertNotUnderLegalHold?: (context: ExecutionContext, decision: StoredDecision, action: string) => Promise<void>;
  requireReadableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  requireEditableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  now?: () => number;
}

function utcDay(year: number, month: number, day: number): number | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  return ms;
}

export function parsePolicyDate(value: string | number, mode: "start" | "query", fieldName = "date"): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new WorkspaceError("invalid_input", `${fieldName} must be a non-negative timestamp.`);
    }
    return Math.trunc(value);
  }
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const start = utcDay(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
    if (start === undefined) {
      throw new WorkspaceError("invalid_input", `Invalid calendar date for ${fieldName}: "${value}".`);
    }
    return mode === "query" ? start + DAY_MS - 1 : start;
  }
  const isoMatch = STRICT_ISO_DATETIME.exec(trimmed);
  if (!isoMatch || utcDay(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3])) === undefined) {
    throw new WorkspaceError("invalid_input", `Invalid ISO-8601 timestamp for ${fieldName}: "${value}".`);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new WorkspaceError("invalid_input", `Invalid ISO-8601 timestamp for ${fieldName}: "${value}".`);
  }
  return parsed;
}

export function extractDateFromQuestion(question: string, defaultYear: number): number | undefined {
  const iso = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(question);
  if (iso) {
    const start = utcDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (start !== undefined) return start + DAY_MS - 1;
  }
  const dmyFull = /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{4})\b/i.exec(question);
  if (dmyFull) {
    const m = MONTHS[dmyFull[2]!.toLowerCase()];
    if (m) {
      const start = utcDay(Number(dmyFull[3]), m, Number(dmyFull[1]));
      if (start !== undefined) return start + DAY_MS - 1;
    }
  }
  const mdyFull = /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(question);
  if (mdyFull) {
    const m = MONTHS[mdyFull[1]!.toLowerCase()];
    if (m) {
      const start = utcDay(Number(mdyFull[3]), m, Number(mdyFull[2]));
      if (start !== undefined) return start + DAY_MS - 1;
    }
  }
  const dmyShort = /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b/i.exec(question);
  if (dmyShort) {
    const m = MONTHS[dmyShort[2]!.toLowerCase()];
    if (m) {
      const start = utcDay(defaultYear, m, Number(dmyShort[1]));
      if (start !== undefined) return start + DAY_MS - 1;
    }
  }
  const mdyShort = /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{1,2})\b/i.exec(question);
  if (mdyShort) {
    const m = MONTHS[mdyShort[1]!.toLowerCase()];
    if (m) {
      const start = utcDay(defaultYear, m, Number(mdyShort[2]));
      if (start !== undefined) return start + DAY_MS - 1;
    }
  }
  const zhFull = /(\d{4})\s*\u5e74\s*(\d{1,2})\s*\u6708\s*(\d{1,2})\s*\u65e5/.exec(question);
  if (zhFull) {
    const start = utcDay(Number(zhFull[1]), Number(zhFull[2]), Number(zhFull[3]));
    if (start !== undefined) return start + DAY_MS - 1;
  }
  const zhShort = /(\d{1,2})\s*\u6708\s*(\d{1,2})\s*\u65e5/.exec(question);
  if (zhShort) {
    const start = utcDay(defaultYear, Number(zhShort[1]), Number(zhShort[2]));
    if (start !== undefined) return start + DAY_MS - 1;
  }
  return undefined;
}

function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (!cleaned) {
    throw new WorkspaceError("invalid_input", "Policy slug or title must contain alphanumeric characters.");
  }
  return cleaned;
}

function cleanIdList(ids?: readonly string[]): string[] {
  if (!ids?.length) return [];
  return [...new Set(ids.map((v) => v.trim()).filter(Boolean))];
}

function formatIsoDateOnly(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function scopeLabelOf(scope: DecisionScope | null | undefined): string | undefined {
  if (!scope) return undefined;
  if (scope === "this_case_only") return "one-off: this case only";
  if (scope === "until_date") return "exception until date";
  return "standing";
}

function isPolicyInForceAt(policy: StoredWorkspacePolicy, asOfMs: number): boolean {
  if (policy.status !== "approved_locked" && policy.status !== "superseded") return false;
  if (policy.effectiveFrom === null) return false;
  if (policy.effectiveFrom > asOfMs) return false;
  if (policy.effectiveUntil !== null && asOfMs >= policy.effectiveUntil) return false;
  return true;
}

function tokenize(text: string): string[] {
  const stop = new Set([
    "the", "and", "for", "with", "what", "when", "how", "is", "are", "was", "were",
    "can", "our", "this", "that", "from", "into", "about", "does", "policy", "policies",
    "january", "february", "march", "april", "may", "june", "july", "august", "september",
    "october", "november", "december", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
  ]);
  return [...new Set(
    text
      .toLowerCase()
      .split(/[\s,.;:!?/\\()[\]{}"'_-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2 && !/^\d+$/.test(t) && !stop.has(t)),
  )];
}

function projectPolicy(
  stored: StoredWorkspacePolicy,
  extras?: { inForceAsOf?: boolean; updatedSinceLastOpened?: boolean; lastSeenVersion?: number },
): PolicyView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    slug: stored.slug,
    title: stored.title,
    category: stored.category,
    ...(stored.driveFileId ? { driveFileId: stored.driveFileId } : {}),
    ...(stored.pinnedFileVersion ? { pinnedFileVersion: stored.pinnedFileVersion } : {}),
    versionNumber: stored.versionNumber,
    summary: stored.summary,
    rulesText: stored.rulesText,
    policyLimits: stored.policyLimits,
    status: stored.status,
    ...(stored.effectiveFrom !== null ? { effectiveFrom: new Date(stored.effectiveFrom).toISOString() } : {}),
    ...(stored.effectiveUntil !== null ? { effectiveUntil: new Date(stored.effectiveUntil).toISOString() } : {}),
    ...(stored.supersedesPolicyId ? { supersedesPolicyId: stored.supersedesPolicyId } : {}),
    ownerUserId: stored.ownerUserId,
    departmentIds: stored.departmentIds,
    decisionTypeIds: stored.decisionTypeIds,
    ...(stored.approvedBy ? { approvedBy: stored.approvedBy } : {}),
    ...(stored.approvedAt !== null ? { approvedAt: new Date(stored.approvedAt).toISOString() } : {}),
    ...(stored.approvalRequestId ? { approvalRequestId: stored.approvalRequestId } : {}),
    ...(extras?.inForceAsOf !== undefined ? { inForceAsOf: extras.inForceAsOf } : {}),
    ...(extras?.updatedSinceLastOpened !== undefined ? { updatedSinceLastOpened: extras.updatedSinceLastOpened } : {}),
    ...(extras?.lastSeenVersion !== undefined ? { lastSeenVersion: extras.lastSeenVersion } : {}),
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
  };
}

function projectPin(stored: StoredDecisionPolicyPin): DecisionPolicyPinView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionId: stored.decisionId,
    policyId: stored.policyId,
    policyVersionNumber: stored.policyVersionNumber,
    policyTitle: stored.policyTitle,
    policyEffectiveFrom: new Date(stored.policyEffectiveFrom).toISOString(),
    ...(stored.pinnedFileVersion ? { pinnedFileVersion: stored.pinnedFileVersion } : {}),
    isException: stored.isException,
    ...(stored.exceptionReason ? { exceptionReason: stored.exceptionReason } : {}),
    ...(stored.exceptionScope ? { exceptionScope: stored.exceptionScope } : {}),
    ...(stored.exceptionScope ? { exceptionScopeLabel: scopeLabelOf(stored.exceptionScope) } : {}),
    ...(stored.approvedByUserId ? { approvedByUserId: stored.approvedByUserId } : {}),
    pinnedBy: stored.pinnedBy,
    pinnedAt: new Date(stored.pinnedAt).toISOString(),
  };
}

function toCorePolicyPin(policy: StoredWorkspacePolicy, pinnedAtMs: number): DecisionPolicyPin {
  return {
    policyId: policy.id,
    fileId: policy.driveFileId ?? policy.id,
    title: policy.title,
    version: `v${policy.versionNumber}`,
    effectiveFrom: new Date(policy.effectiveFrom ?? policy.createdAt).toISOString(),
    ...(policy.effectiveUntil !== null ? { effectiveUntil: new Date(policy.effectiveUntil).toISOString() } : {}),
    pinnedAt: new Date(pinnedAtMs).toISOString(),
  };
}

export function createPoliciesService(options: PolicyServiceOptions) {
  const {
    policiesRepository,
    projectRecordsRepository,
    events,
    memberships,
    notifications,
    requireReadableDecision,
    requireEditableDecision,
  } = options;
  const now = options.now ?? Date.now;

  function assertMember(context: ExecutionContext) {
    if (context.actor.kind === "system") return;
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access workspace policies.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member policy workflows.");
    }
  }

  async function hasPolicyAdminAccess(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.role === "guest" || (context.actor.kind === "service" && !context.scopes.includes("admin"))) {
      return false;
    }
    if (isUnrestrictedOrgAdmin(context)) return true;
    const privs = options.adminPrivileges?.();
    if (!privs) return false;
    try {
      if (await privs.isUnrestrictedAdmin(context)) return true;
      const scope = await privs.scopeForPrivileges(context, [ADMIN_PROJECT_GOVERNANCE_PRIVILEGE]);
      return scope?.mode === "organization";
    } catch {
      return false;
    }
  }

  // A delegated author can work on their own drafts in the assigned scope. This never
  // expands read access to another author's drafts or confers approval authority.
  async function mayDraftFor(context: ExecutionContext, departments: string[], own: Set<string>): Promise<boolean> {
    if (!departments.length) return false;
    if (departments.every(id => own.has(id))) return true;
    if (context.delegation && !context.delegation.administer) return false;
    const scope = await options.adminPrivileges?.()?.scopeForPrivileges(context, [POLICY_DRAFT_PRIVILEGE]).catch(() => undefined);
    if (!scope || !memberships?.departmentChain) return false;
    for (const department of departments) {
      const chain: readonly string[] = await memberships.departmentChain(context.workspace, { department }).catch(() => []);
      if (!chain.includes(department)) return false;
      if (scope.mode !== "organization" && !scope.targets.some(target =>
        target.departmentId === department || target.includeDescendants && chain.includes(target.departmentId))) return false;
    }
    return true;
  }

  async function userDepartmentSet(workspaceId: string, userId: string): Promise<Set<string>> {
    const result = new Set<string>();
    if (!memberships) return result;
    if (memberships.departmentChain) {
      try {
        const chain = await memberships.departmentChain(workspaceId, { user: userId });
        for (const id of chain) result.add(id);
      } catch {
        // Fail closed to empty chain.
      }
    }
    if (memberships.listMembersForReview) {
      try {
        const members = await memberships.listMembersForReview(workspaceId);
        const me = members.find((m) => m.userId === userId && m.state === "active");
        if (me) {
          if (me.primaryDepartmentId) {
            result.add(me.primaryDepartmentId);
            if (memberships.departmentChain) {
              const chain = await memberships.departmentChain(workspaceId, { department: me.primaryDepartmentId });
              for (const id of chain) result.add(id);
            }
          }
          for (const sec of me.secondaryDepartmentIds ?? []) {
            result.add(sec);
            if (memberships.departmentChain) {
              const chain = await memberships.departmentChain(workspaceId, { department: sec });
              for (const id of chain) result.add(id);
            }
          }
        }
      } catch {
        // Fail closed.
      }
    }
    return result;
  }

  async function canReadPolicy(
    context: ExecutionContext,
    policy: StoredWorkspacePolicy,
    cachedUserDepts?: Set<string>,
    cachedIsAdmin?: boolean,
  ): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest" || context.actor.kind === "service") return false;
    if (policy.workspaceId !== context.workspace) return false;
    const isAdmin = cachedIsAdmin ?? (await hasPolicyAdminAccess(context));
    // Drafts are only visible to their owner or policy admins.
    if (policy.status === "draft") {
      if (policy.ownerUserId !== context.actor.id && !isAdmin) return false;
    } else if (policy.departmentIds.length > 0 && policy.ownerUserId !== context.actor.id && !isAdmin) {
      const depts = cachedUserDepts ?? (await userDepartmentSet(context.workspace, context.actor.id));
      if (!policy.departmentIds.some((d) => depts.has(d))) return false;
    }
    // Live Drive file read ACL enforcement (BP84-Lite / ADR 0081): revoking Drive read hides the policy everywhere.
    if (policy.driveFileId) {
      const docs = options.documents?.();
      if (docs) {
        try {
          const allowed = await docs.allowed(callerOf(context), policy.driveFileId, "read");
          if (!allowed) return false;
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  async function canReadPolicyById(context: ExecutionContext, policyId: string): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest" || context.actor.kind === "service") return false;
    const policy = await policiesRepository.getPolicy(context.workspace, policyId);
    if (!policy) return false;
    return canReadPolicy(context, policy);
  }

  async function verifyAndTagDriveFile(
    context: ExecutionContext,
    driveFileId: string,
    explicitPinnedVersion?: string,
  ): Promise<string | null> {
    const docs = options.documents?.();
    let pinnedVersion = explicitPinnedVersion?.trim() || null;
    if (docs) {
      const caller = callerOf(context);
      const entry = await docs.find(caller, driveFileId);
      if (!entry) {
        throw new WorkspaceError("not_found", "Linked Drive file not found or not readable.");
      }
      const canRead = await docs.allowed(caller, driveFileId, "read");
      const canEdit = await docs.allowed(caller, driveFileId, "edit");
      if (!canRead || !canEdit) {
        throw new WorkspaceError("forbidden", "Read and edit access to the linked Drive file is required.");
      }
      if (!pinnedVersion) {
        try {
          const snap = await docs.read(caller, driveFileId);
          pinnedVersion = String(snap.revision || 1);
        } catch {
          pinnedVersion = "1";
        }
      }
    } else if (!pinnedVersion) {
      pinnedVersion = "1";
    }

    // Attach the "Policy" organization classification label if defined in Drive.
    const labels = options.fileLabels?.();
    if (labels) {
      try {
        const defs = await labels.listDefinitions(context.workspace);
        const policyLabel = defs.find((d) => d.name.trim().toLowerCase() === POLICY_LABEL_NAME.toLowerCase());
        if (policyLabel) {
          const existing = labels.fileLabels ? await labels.fileLabels(context.workspace, driveFileId) : [];
          if (!existing.some((e) => e.labelId === policyLabel.id)) {
            await labels.attachLabel(callerOf(context), driveFileId, policyLabel.id);
          }
        }
      } catch {
        // Best-effort tagging when label is present; never weakens Drive ACL verification above.
      }
    }

    return pinnedVersion;
  }

  async function createDraft(context: ExecutionContext, input: CreatePolicyDraftInput): Promise<PolicyView> {
    assertMember(context);
    const title = input.title?.trim();
    if (!title) throw new WorkspaceError("invalid_input", "Policy title is required.");
    const rulesText = input.rulesText?.trim();
    if (!rulesText) throw new WorkspaceError("invalid_input", "Policy rulesText is required.");

    const isAdmin = await hasPolicyAdminAccess(context);
    const userDepts = isAdmin ? undefined : await userDepartmentSet(context.workspace, context.actor.id);
    const departmentIds = cleanIdList(input.departmentIds);
    if (!isAdmin) {
      if (departmentIds.length === 0) {
        throw new WorkspaceError("forbidden", "Only a policy administrator may create an organization-wide policy draft.");
      }
      if (!await mayDraftFor(context, departmentIds, userDepts!)) {
        throw new WorkspaceError("forbidden", "Choose departments within your policy drafting scope.");
      }
    }

    let slug = input.slug?.trim() ? normalizeSlug(input.slug) : normalizeSlug(title);
    let supersedesPolicyId: string | null = null;
    if (input.supersedesPolicyId?.trim()) {
      const prior = await policiesRepository.getPolicy(context.workspace, input.supersedesPolicyId.trim());
      if (!prior || !(await canReadPolicy(context, prior, userDepts, isAdmin))) {
        throw new WorkspaceError("not_found", "The superseded policy version was not found.");
      }
      if (prior.status !== "approved_locked" && prior.status !== "superseded") {
        throw new WorkspaceError("conflict", "Only an approved locked or superseded policy version can be superseded.");
      }
      supersedesPolicyId = prior.id;
      if (!input.slug?.trim()) slug = prior.slug;
      else if (slug !== prior.slug) {
        throw new WorkspaceError("invalid_input", "Superseding policy version must share the same slug.");
      }
    }

    // Prevent slug squatting and version-number leakage across restricted departments.
    const existingForSlug = await policiesRepository.listPolicies(context.workspace, { slug });
    for (const sibling of existingForSlug) {
      if (!(await canReadPolicy(context, sibling, userDepts, isAdmin))) {
        throw new WorkspaceError("forbidden", "That policy slug is not available in your department scope.");
      }
    }

    const driveFileId = input.driveFileId?.trim() || null;
    let pinnedFileVersion: string | null = input.pinnedFileVersion?.trim() || null;
    if (!driveFileId && pinnedFileVersion) {
      throw new WorkspaceError("invalid_input", "pinnedFileVersion requires a linked driveFileId.");
    }
    if (driveFileId) {
      pinnedFileVersion = await verifyAndTagDriveFile(context, driveFileId, input.pinnedFileVersion);
    }

    const effectiveFrom =
      input.effectiveFrom !== undefined ? parsePolicyDate(input.effectiveFrom, "start", "effectiveFrom") : null;
    const at = now();

    const created = await policiesRepository.atomically(async (store) => {
      const versionNumber = await store.nextVersionNumber(context.workspace, slug);
      const row: StoredWorkspacePolicy = {
        id: randomUUID(),
        workspaceId: context.workspace,
        slug,
        title,
        category: input.category?.trim() || "general",
        driveFileId,
        pinnedFileVersion,
        versionNumber,
        summary: input.summary?.trim() || rulesText.slice(0, 240),
        rulesText,
        policyLimits: input.policyLimits && typeof input.policyLimits === "object" && !Array.isArray(input.policyLimits)
          ? { ...input.policyLimits }
          : {},
        status: "draft",
        effectiveFrom,
        effectiveUntil: null,
        supersedesPolicyId,
        ownerUserId: context.actor.id,
        departmentIds,
        decisionTypeIds: cleanIdList(input.decisionTypeIds),
        approvedBy: null,
        approvedAt: null,
        approvalRequestId: input.approvalRequestId?.trim() || null,
        createdAt: at,
        updatedAt: at,
      };
      await store.putPolicy(row);
      return row;
    });

    return projectPolicy(created);
  }

  async function updateDraft(context: ExecutionContext, input: UpdatePolicyDraftInput): Promise<PolicyView> {
    assertMember(context);
    const existing = await policiesRepository.getPolicy(context.workspace, input.policyId);
    const isAdmin = await hasPolicyAdminAccess(context);
    const userDepts = isAdmin ? undefined : await userDepartmentSet(context.workspace, context.actor.id);
    if (!existing || !(await canReadPolicy(context, existing, userDepts, isAdmin))) {
      throw new WorkspaceError("not_found", "Policy not found.");
    }
    if (existing.ownerUserId !== context.actor.id && !isAdmin) {
      throw new WorkspaceError("forbidden", "Only the policy owner or a policy administrator may edit a draft policy.");
    }
    if (existing.status !== "draft") {
      throw new WorkspaceError(
        "conflict",
        "Approved locked policy versions are immutable; create a new version superseding this policy.",
      );
    }

    if (!isAdmin && !await mayDraftFor(context, existing.departmentIds, userDepts!)) {
      throw new WorkspaceError("forbidden", "This draft is outside your current department scope.");
    }
    if (input.departmentIds !== undefined && !isAdmin) {
      const nextDepts = cleanIdList(input.departmentIds);
      if (nextDepts.length === 0) {
        throw new WorkspaceError("forbidden", "Only a policy administrator may assign a policy to organization-wide scope.");
      }
      if (!await mayDraftFor(context, nextDepts, userDepts!)) {
        throw new WorkspaceError("forbidden", "Choose departments within your policy drafting scope.");
      }
    }

    let driveFileId = existing.driveFileId;
    let pinnedFileVersion = existing.pinnedFileVersion;
    if (input.driveFileId !== undefined) {
      if (input.driveFileId === null || !input.driveFileId.trim()) {
        if (input.pinnedFileVersion && input.pinnedFileVersion.trim()) {
          throw new WorkspaceError("invalid_input", "pinnedFileVersion cannot be set when driveFileId is cleared.");
        }
        driveFileId = null;
        pinnedFileVersion = null;
      } else {
        driveFileId = input.driveFileId.trim();
        pinnedFileVersion = await verifyAndTagDriveFile(
          context,
          driveFileId,
          input.pinnedFileVersion === null ? undefined : input.pinnedFileVersion,
        );
      }
    } else if (input.pinnedFileVersion !== undefined) {
      const nextPinned = input.pinnedFileVersion?.trim() || null;
      if (nextPinned && !driveFileId) {
        throw new WorkspaceError("invalid_input", "pinnedFileVersion cannot be set without a linked driveFileId.");
      }
      pinnedFileVersion = nextPinned;
    }

    const effectiveFrom =
      input.effectiveFrom === undefined
        ? existing.effectiveFrom
        : input.effectiveFrom === null
          ? null
          : parsePolicyDate(input.effectiveFrom, "start", "effectiveFrom");

    const updated: StoredWorkspacePolicy = {
      ...existing,
      title: input.title !== undefined ? input.title.trim() || existing.title : existing.title,
      category: input.category !== undefined ? input.category.trim() || existing.category : existing.category,
      driveFileId,
      pinnedFileVersion,
      summary: input.summary !== undefined ? input.summary.trim() : existing.summary,
      rulesText: input.rulesText !== undefined ? input.rulesText.trim() || existing.rulesText : existing.rulesText,
      policyLimits: input.policyLimits !== undefined ? { ...input.policyLimits } : existing.policyLimits,
      effectiveFrom,
      departmentIds: input.departmentIds !== undefined ? cleanIdList(input.departmentIds) : existing.departmentIds,
      decisionTypeIds: input.decisionTypeIds !== undefined ? cleanIdList(input.decisionTypeIds) : existing.decisionTypeIds,
      updatedAt: now(),
    };
    await policiesRepository.putPolicy(updated);
    return projectPolicy(updated);
  }

  async function emitPolicyBitemporalFacts(
    context: ExecutionContext,
    policy: StoredWorkspacePolicy,
    hasPrior: boolean,
  ): Promise<void> {
    const knowledge = options.bitemporalKnowledge?.();
    if (!knowledge?.recordFact || policy.effectiveFrom === null) return;
    const source: ResourceRef = { workspace: context.workspace, type: POLICY_RESOURCE, id: policy.id };
    const subject = { type: "Policy", id: `policy:${policy.slug}`, name: policy.title };
    const mode = hasPrior ? "supersede_valid" : "assert";
    const effectiveDateStr = formatIsoDateOnly(policy.effectiveFrom);

    try {
      await knowledge.recordFact(context, {
        subject,
        predicate: "policy.rules",
        value: `${policy.title} (v${policy.versionNumber}, effective ${effectiveDateStr}): ${policy.rulesText}`,
        valueJson: {
          policyId: policy.id,
          slug: policy.slug,
          title: policy.title,
          versionNumber: policy.versionNumber,
          effectiveFrom: new Date(policy.effectiveFrom).toISOString(),
          ...(policy.pinnedFileVersion ? { pinnedFileVersion: policy.pinnedFileVersion } : {}),
          policyLimits: policy.policyLimits,
        },
        source,
        sourceModule: "projects",
        quote: policy.summary || policy.rulesText.slice(0, 240),
        validFrom: policy.effectiveFrom,
        mode,
      });

      for (const [limitKey, limitVal] of Object.entries(policy.policyLimits)) {
        const cleanKey = limitKey.trim();
        if (!cleanKey) continue;
        const textVal = typeof limitVal === "string" || typeof limitVal === "number" || typeof limitVal === "boolean"
          ? String(limitVal)
          : JSON.stringify(limitVal);
        await knowledge.recordFact(context, {
          subject,
          predicate: `policy.limit.${cleanKey}`,
          value: textVal,
          valueJson: {
            policyId: policy.id,
            slug: policy.slug,
            title: policy.title,
            versionNumber: policy.versionNumber,
            effectiveFrom: new Date(policy.effectiveFrom).toISOString(),
            limitKey: cleanKey,
            limitValue: limitVal,
          },
          source,
          sourceModule: "projects",
          quote: `${policy.title} v${policy.versionNumber} (effective ${effectiveDateStr}): ${cleanKey} = ${textVal}`,
          validFrom: policy.effectiveFrom,
          mode,
        });
      }
    } catch {
      // Never block policy lock if optional knowledge indexing is unavailable.
    }
  }

  async function notifyPolicyUpdate(
    context: ExecutionContext,
    policy: StoredWorkspacePolicy,
    at: number,
  ): Promise<void> {
    if (!notifications || !memberships) return;
    if (policy.effectiveFrom === null || policy.effectiveFrom > at) return;
    if (policy.versionNumber <= 1 && !policy.supersedesPolicyId) return;

    try {
      let recipientIds: string[] = [];
      if (policy.departmentIds.length === 0) {
        if (memberships.memberIds) {
          recipientIds = await memberships.memberIds(context.workspace);
        }
      } else if (memberships.departmentMemberUserIds) {
        const union = new Set<string>();
        for (const deptId of policy.departmentIds) {
          const members = await memberships.departmentMemberUserIds(context.workspace, deptId, true);
          for (const id of members) union.add(id);
        }
        recipientIds = [...union];
      }
      const filtered = [...new Set(recipientIds)].filter((id) => id && id !== context.actor.id);
      if (!filtered.length) return;

      const effectiveDate = formatIsoDateOnly(policy.effectiveFrom);
      await notifications.notify(context, {
        recipients: filtered,
        app: "projects",
        category: "policy",
        key: `projects.policy.updated:${policy.id}`,
        title: { id: "projects.notify.policyUpdated", params: { title: policy.title, version: policy.versionNumber } },
        body: { id: "projects.notify.policyUpdatedBody", params: { effectiveFrom: effectiveDate, summary: policy.summary } },
        link: "/#/projects/policies",
        resource: { type: POLICY_RESOURCE, id: policy.id },
        actor: context.actor.id,
        attention: {
          kind: POLICY_UPDATED_ATTENTION_KIND,
          level: "P2",
          levelReason: `Policy ${policy.title} v${policy.versionNumber} took effect on ${effectiveDate}.`,
          decision: false,
        },
      });
    } catch {
      // Best-effort P2 update notice.
    }
  }

  async function approveAndLock(context: ExecutionContext, input: ApproveAndLockPolicyInput): Promise<PolicyView> {
    assertMember(context);
    if (!(await hasPolicyAdminAccess(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Only a policy administrator or organization admin may approve and lock a policy version.",
      );
    }

    const preCheck = await policiesRepository.getPolicy(context.workspace, input.policyId);
    if (!preCheck) {
      throw new WorkspaceError("not_found", "Policy not found.");
    }
    if (preCheck.status !== "draft") {
      throw new WorkspaceError(
        "conflict",
        "Policy version is already locked and immutable; create a new version superseding this policy.",
      );
    }
    if (preCheck.driveFileId) {
      await verifyAndTagDriveFile(context, preCheck.driveFileId, input.pinnedFileVersion ?? preCheck.pinnedFileVersion ?? undefined);
    } else if (input.pinnedFileVersion?.trim()) {
      throw new WorkspaceError("invalid_input", "pinnedFileVersion requires a linked driveFileId.");
    }

    const at = now();
    const result = await policiesRepository.atomically(async (store) => {
      const siblings = await store.listPoliciesForSlugForUpdate(context.workspace, preCheck.slug);
      const existing = siblings.find((s) => s.id === input.policyId) ?? (await store.getPolicy(context.workspace, input.policyId));
      if (!existing) {
        throw new WorkspaceError("not_found", "Policy not found.");
      }
      if (existing.status !== "draft") {
        throw new WorkspaceError(
          "conflict",
          "Policy version is already locked and immutable; create a new version superseding this policy.",
        );
      }

      const rawEffectiveFrom = input.effectiveFrom ?? existing.effectiveFrom;
      if (rawEffectiveFrom === null || rawEffectiveFrom === undefined) {
        throw new WorkspaceError("invalid_input", "effectiveFrom is required when approving and locking a policy.");
      }
      const effectiveFromMs = parsePolicyDate(rawEffectiveFrom, "start", "effectiveFrom");

      const priorLocked = siblings
        .filter((s) => s.id !== existing.id && (s.status === "approved_locked" || s.status === "superseded") && s.effectiveFrom !== null)
        .sort((a, b) => (b.effectiveFrom! - a.effectiveFrom!) || (b.versionNumber - a.versionNumber));

      const latestPrior = priorLocked[0];
      if (existing.supersedesPolicyId) {
        if (!latestPrior || existing.supersedesPolicyId !== latestPrior.id) {
          throw new WorkspaceError(
            "conflict",
            "This draft supersedes an outdated or non-active policy version; create a new draft superseding the latest locked version.",
          );
        }
      }

      const prior = latestPrior;
      if (prior) {
        if (prior.effectiveFrom === null || effectiveFromMs <= prior.effectiveFrom) {
          throw new WorkspaceError(
            "invalid_input",
            "effectiveFrom must be strictly after the prior locked policy version's effectiveFrom.",
          );
        }
        const priorUpdated: StoredWorkspacePolicy = {
          ...prior,
          effectiveUntil: effectiveFromMs,
          // Keep prior as approved_locked until the new version's effectiveFrom arrives; mark superseded once past.
          status: effectiveFromMs <= at ? "superseded" : "approved_locked",
          updatedAt: at,
        };
        await store.putPolicy(priorUpdated);
      }

      const locked: StoredWorkspacePolicy = {
        ...existing,
        status: "approved_locked",
        effectiveFrom: effectiveFromMs,
        effectiveUntil: null,
        supersedesPolicyId: prior ? prior.id : existing.supersedesPolicyId,
        pinnedFileVersion: input.pinnedFileVersion?.trim() || existing.pinnedFileVersion,
        approvalRequestId: input.approvalRequestId?.trim() || existing.approvalRequestId,
        approvedBy: context.actor.id,
        approvedAt: at,
        updatedAt: at,
      };
      const lockedOk = await store.lockDraftPolicy(locked);
      if (!lockedOk) {
        throw new WorkspaceError(
          "conflict",
          "Policy version was already locked concurrently; create a new version superseding it.",
        );
      }
      return { locked, prior };
    });

    await emitPolicyBitemporalFacts(context, result.locked, Boolean(result.prior));

    await events.publish(
      context,
      POLICY_EVENTS.policyApproved,
      {
        policyId: result.locked.id,
        slug: result.locked.slug,
        title: result.locked.title,
        versionNumber: result.locked.versionNumber,
        effectiveFrom: new Date(result.locked.effectiveFrom!).toISOString(),
        ...(result.locked.supersedesPolicyId ? { supersedesPolicyId: result.locked.supersedesPolicyId } : {}),
        ...(result.locked.driveFileId ? { driveFileId: result.locked.driveFileId } : {}),
        ...(result.locked.pinnedFileVersion ? { pinnedFileVersion: result.locked.pinnedFileVersion } : {}),
        departmentIds: result.locked.departmentIds,
        approvedBy: context.actor.id,
      },
      { subject: result.locked.id },
    );

    if (input.notifyApplicable !== false) {
      await notifyPolicyUpdate(context, result.locked, at);
    }

    return projectPolicy(result.locked, {
      inForceAsOf: isPolicyInForceAt(result.locked, at),
    });
  }

  async function resolveInForceStored(
    context: ExecutionContext,
    input: PoliciesInForceInput & { restrictToMyDepartments?: boolean } = {},
  ): Promise<{ asOfMs: number; policies: StoredWorkspacePolicy[] }> {
    assertMember(context);
    const asOfMs = input.asOf !== undefined ? parsePolicyDate(input.asOf, "query", "asOf") : now();
    const all = await policiesRepository.listPolicies(context.workspace, {
      ...(input.slug?.trim() ? { slug: normalizeSlug(input.slug) } : {}),
      status: ["approved_locked", "superseded"],
      asOfMs,
    });

    const isAdmin = await hasPolicyAdminAccess(context);
    const userDepts = await userDepartmentSet(context.workspace, context.actor.id);
    const q = input.query?.trim().toLowerCase() ?? "";
    const terms = q ? tokenize(q) : [];

    // Pick at most one in-force version per slug at `asOfMs`.
    const bySlug = new Map<string, StoredWorkspacePolicy>();
    for (const policy of all) {
      if (!isPolicyInForceAt(policy, asOfMs)) continue;

      if (input.restrictToMyDepartments) {
        if (policy.departmentIds.length > 0 && !policy.departmentIds.some((d) => userDepts.has(d))) {
          continue;
        }
      }
      if (!(await canReadPolicy(context, policy, userDepts, isAdmin))) continue;

      if (input.departmentId?.trim()) {
        const targetDept = input.departmentId.trim();
        if (policy.departmentIds.length > 0 && !policy.departmentIds.includes(targetDept)) continue;
      }
      if (input.decisionTypeId?.trim()) {
        const targetType = input.decisionTypeId.trim();
        if (policy.decisionTypeIds.length > 0 && !policy.decisionTypeIds.includes(targetType)) continue;
      }
      if (q) {
        const hay = `${policy.title} ${policy.slug} ${policy.category} ${policy.summary} ${policy.rulesText} ${JSON.stringify(policy.policyLimits)}`.toLowerCase();
        const matches = hay.includes(q) || (terms.length > 0 && terms.every((t) => hay.includes(t)));
        if (!matches) continue;
      }

      const prev = bySlug.get(policy.slug);
      if (
        !prev ||
        (policy.effectiveFrom ?? 0) > (prev.effectiveFrom ?? 0) ||
        ((policy.effectiveFrom ?? 0) === (prev.effectiveFrom ?? 0) && policy.versionNumber > prev.versionNumber)
      ) {
        bySlug.set(policy.slug, policy);
      }
    }

    const sorted = [...bySlug.values()].sort((a, b) => a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug));
    return { asOfMs, policies: sorted };
  }

  async function inForce(context: ExecutionContext, input: PoliciesInForceInput = {}): Promise<{ asOf: string; policies: PolicyView[] }> {
    const { asOfMs, policies } = await resolveInForceStored(context, input);
    return {
      asOf: new Date(asOfMs).toISOString(),
      policies: policies.map((p) => projectPolicy(p, { inForceAsOf: true })),
    };
  }

  async function mine(context: ExecutionContext, input: MyPoliciesInput = {}): Promise<{ asOf: string; policies: PolicyView[] }> {
    const { asOfMs, policies } = await resolveInForceStored(context, {
      asOf: input.asOf,
      query: input.query,
      restrictToMyDepartments: true,
    });
    const views = await policiesRepository.listUserViews(context.workspace, context.actor.id);
    const seenBySlug = new Map(views.map((v) => [v.policySlug, v]));

    return {
      asOf: new Date(asOfMs).toISOString(),
      policies: policies.map((p) => {
        const seen = seenBySlug.get(p.slug);
        const updatedSinceLastOpened = seen ? p.versionNumber > seen.lastSeenVersion : p.versionNumber > 1;
        return projectPolicy(p, {
          inForceAsOf: true,
          updatedSinceLastOpened,
          ...(seen ? { lastSeenVersion: seen.lastSeenVersion } : {}),
        });
      }),
    };
  }

  async function markOpened(context: ExecutionContext, policyId: string): Promise<{ policy: PolicyView; lastSeenVersion: number }> {
    assertMember(context);
    const policy = await policiesRepository.getPolicy(context.workspace, policyId);
    if (!policy || !(await canReadPolicy(context, policy))) {
      throw new WorkspaceError("not_found", "Policy not found.");
    }
    const at = now();
    await policiesRepository.upsertUserView({
      workspaceId: context.workspace,
      policySlug: policy.slug,
      userId: context.actor.id,
      lastSeenVersion: policy.versionNumber,
      lastSeenAt: at,
    });
    const saved = await policiesRepository.getUserView(context.workspace, policy.slug, context.actor.id);
    const lastSeenVersion = saved?.lastSeenVersion ?? policy.versionNumber;
    return {
      policy: projectPolicy(policy, {
        inForceAsOf: isPolicyInForceAt(policy, at),
        updatedSinceLastOpened: policy.versionNumber > lastSeenVersion,
        lastSeenVersion,
      }),
      lastSeenVersion,
    };
  }

  async function getPolicy(context: ExecutionContext, policyId: string): Promise<PolicyView> {
    assertMember(context);
    const policy = await policiesRepository.getPolicy(context.workspace, policyId);
    if (!policy || !(await canReadPolicy(context, policy))) {
      throw new WorkspaceError("not_found", "Policy not found.");
    }
    const at = now();
    const seen = await policiesRepository.getUserView(context.workspace, policy.slug, context.actor.id);
    const updatedSinceLastOpened = seen ? policy.versionNumber > seen.lastSeenVersion : policy.versionNumber > 1;
    return projectPolicy(policy, {
      inForceAsOf: isPolicyInForceAt(policy, at),
      updatedSinceLastOpened,
      ...(seen ? { lastSeenVersion: seen.lastSeenVersion } : {}),
    });
  }

  async function pinToDecision(context: ExecutionContext, input: PinPolicyToDecisionInput): Promise<DecisionPolicyPinView> {
    assertMember(context);
    const decision = await requireEditableDecision(context, input.decisionId);
    if (decision.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Cannot pin policies or record exceptions on a withdrawn decision.");
    }
    const isException = Boolean(input.isException);
    if (options.assertNotUnderLegalHold) {
      await options.assertNotUnderLegalHold(
        context,
        decision,
        isException ? "record a policy exception" : "pin a policy",
      );
    }

    const at = now();
    const asOfMs = input.asOf !== undefined ? parsePolicyDate(input.asOf, "query", "asOf") : at;

    let policy: StoredWorkspacePolicy | undefined;
    if (input.policyId?.trim()) {
      policy = await policiesRepository.getPolicy(context.workspace, input.policyId.trim());
      if (!policy || !(await canReadPolicy(context, policy))) {
        throw new WorkspaceError("not_found", "Policy not found.");
      }
      if (!isPolicyInForceAt(policy, asOfMs)) {
        throw new WorkspaceError(
          "conflict",
          "Only an approved locked policy version currently in force as of the target date can be pinned onto a decision.",
        );
      }
    } else if (input.policySlug?.trim()) {
      const { policies } = await resolveInForceStored(context, { slug: input.policySlug.trim(), asOf: asOfMs });
      policy = policies[0];
      if (!policy) {
        throw new WorkspaceError("not_found", "No readable in-force policy version found for that slug and date.");
      }
    } else {
      throw new WorkspaceError("invalid_input", "Provide either policyId or policySlug.");
    }

    const exceptionReason = input.exceptionReason?.trim() || null;
    const exceptionScope: DecisionScope | null = isException ? (input.exceptionScope ?? "this_case_only") : null;
    if (isException && !exceptionReason) {
      throw new WorkspaceError("invalid_input", "exceptionReason is required when recording a policy exception.");
    }

    const requestedApprover = input.approvedByUserId?.trim();
    if (requestedApprover && requestedApprover !== context.actor.id) {
      const isAdmin = await hasPolicyAdminAccess(context);
      if (!isAdmin) {
        throw new WorkspaceError(
          "forbidden",
          "Only a policy administrator may record an exception approval on behalf of another user.",
        );
      }
    }

    const pin: StoredDecisionPolicyPin = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: decision.id,
      policyId: policy.id,
      policyVersionNumber: policy.versionNumber,
      policyTitle: policy.title,
      policyEffectiveFrom: policy.effectiveFrom!,
      pinnedFileVersion: policy.pinnedFileVersion,
      isException,
      exceptionReason,
      exceptionScope,
      approvedByUserId: requestedApprover || (isException ? context.actor.id : null),
      pinnedBy: context.actor.id,
      pinnedAt: at,
    };

    await policiesRepository.putDecisionPin(pin);

    // Sync onto the decision record's `policiesApplied` and `exceptions` arrays so `projects.decision.get` and briefs show it.
    const corePin = toCorePolicyPin(policy, at);
    const nextPoliciesApplied = [
      ...decision.policiesApplied.filter((p) => p.policyId !== policy.id),
      corePin,
    ];
    const nextExceptions: DecisionException[] = [...decision.exceptions];
    if (isException && exceptionReason && exceptionScope) {
      nextExceptions.push({
        id: pin.id,
        policyId: policy.id,
        policyVersion: `v${policy.versionNumber}`,
        scope: exceptionScope,
        reason: exceptionReason,
        grantedBy: pin.approvedByUserId ?? context.actor.id,
        grantedAt: new Date(at).toISOString(),
      });
    }
    const updatedDecision: StoredDecision = {
      ...decision,
      policiesApplied: nextPoliciesApplied,
      exceptions: nextExceptions,
      version: decision.version + 1,
      updatedAt: at,
    };
    await projectRecordsRepository.putDecision(updatedDecision);

    await events.publish(
      context,
      POLICY_EVENTS.policyPinned,
      {
        pinId: pin.id,
        decisionId: decision.id,
        policyId: policy.id,
        policySlug: policy.slug,
        policyVersionNumber: policy.versionNumber,
        policyEffectiveFrom: new Date(policy.effectiveFrom!).toISOString(),
        isException: pin.isException,
        ...(pin.exceptionScope ? { exceptionScope: pin.exceptionScope } : {}),
        pinnedBy: context.actor.id,
      },
      { subject: decision.id },
    );

    if (pin.isException) {
      await events.publish(
        context,
        POLICY_EVENTS.policyExceptionRecorded,
        {
          pinId: pin.id,
          decisionId: decision.id,
          policyId: policy.id,
          policySlug: policy.slug,
          policyVersionNumber: policy.versionNumber,
          exceptionScope: pin.exceptionScope!,
          exceptionScopeLabel: scopeLabelOf(pin.exceptionScope!)!,
          exceptionReason: pin.exceptionReason!,
          approvedByUserId: pin.approvedByUserId ?? context.actor.id,
        },
        { subject: decision.id },
      );
    }

    return projectPin(pin);
  }

  async function recordException(context: ExecutionContext, input: RecordPolicyExceptionInput): Promise<DecisionPolicyPinView> {
    return pinToDecision(context, {
      decisionId: input.decisionId,
      policyId: input.policyId,
      policySlug: input.policySlug,
      asOf: input.asOf,
      isException: true,
      exceptionReason: input.reason,
      exceptionScope: input.scope ?? "this_case_only",
      approvedByUserId: input.approvedByUserId,
    });
  }

  async function listPins(context: ExecutionContext, decisionId: string): Promise<DecisionPolicyPinView[]> {
    assertMember(context);
    const decision = await requireReadableDecision(context, decisionId);
    const pins = await policiesRepository.listDecisionPins(context.workspace, decision.id);
    // Filter out any pin whose policy is department-restricted from this reader.
    const isAdmin = await hasPolicyAdminAccess(context);
    const userDepts = await userDepartmentSet(context.workspace, context.actor.id);
    const visible: DecisionPolicyPinView[] = [];
    for (const pin of pins) {
      const policy = await policiesRepository.getPolicy(context.workspace, pin.policyId);
      if (policy && !(await canReadPolicy(context, policy, userDepts, isAdmin))) continue;
      visible.push(projectPin(pin));
    }
    return visible;
  }

  async function answerForDate(context: ExecutionContext, input: AnswerPolicyForDateInput): Promise<PolicyAnswerResult> {
    assertMember(context);
    const question = input.question?.trim();
    if (!question) {
      throw new WorkspaceError("invalid_input", "question is required.");
    }
    const at = now();
    const defaultYear = new Date(at).getUTCFullYear();
    const asOfMs =
      input.asOf !== undefined
        ? parsePolicyDate(input.asOf, "query", "asOf")
        : (extractDateFromQuestion(question, defaultYear) ?? at);

    const { policies } = await resolveInForceStored(context, {
      asOf: asOfMs,
      slug: input.slug,
      departmentId: input.departmentId,
    });

    const asOfIso = new Date(asOfMs).toISOString();
    const asOfDateLabel = formatIsoDateOnly(asOfMs);

    if (!policies.length) {
      return {
        asOf: asOfIso,
        answered: false,
        answer: `No readable policy is in force as of ${asOfDateLabel} matching your request.`,
        citations: [],
        bitemporalFactIds: [],
      };
    }

    const qTokens = tokenize(question);
    const scored = policies.map((policy) => {
      const limitsText = Object.entries(policy.policyLimits)
        .map(([k, v]) => `${k.replace(/[_-]+/g, " ")} ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ");
      const hay = `${policy.title} ${policy.slug} ${policy.category} ${policy.summary} ${policy.rulesText} ${limitsText}`.toLowerCase();
      let score = input.slug ? 10 : 0;
      for (const tok of qTokens) {
        if (policy.title.toLowerCase().includes(tok) || policy.slug.toLowerCase().includes(tok)) score += 3;
        if (limitsText.toLowerCase().includes(tok)) score += 4;
        if (hay.includes(tok)) score += 1;
      }
      return { policy, score };
    });

    scored.sort((a, b) => b.score - a.score || b.policy.versionNumber - a.policy.versionNumber);
    const best = scored[0]!;
    if (!input.slug && qTokens.length > 0 && best.score === 0) {
      return {
        asOf: asOfIso,
        answered: false,
        answer: `No readable policy in force on ${asOfDateLabel} matched "${question}".`,
        citations: [],
        bitemporalFactIds: [],
      };
    }

    const policy = best.policy;
    const matchedLimits: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(policy.policyLimits)) {
      const keyHay = `${k} ${k.replace(/[_-]+/g, " ")} ${String(v)}`.toLowerCase();
      if (!qTokens.length || qTokens.some((tok) => keyHay.includes(tok))) {
        matchedLimits[k] = v;
      }
    }
    const limitsToReport = Object.keys(matchedLimits).length ? matchedLimits : policy.policyLimits;

    // Extract best matching sentence/clause from rulesText
    const sentences = policy.rulesText
      .split(/(?<=[.!?\u3002\uff01\uff1f])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let matchedClause = sentences[0] ?? policy.summary;
    let bestSentenceScore = -1;
    for (const sentence of sentences) {
      const lower = sentence.toLowerCase();
      let sScore = 0;
      for (const tok of qTokens) {
        if (lower.includes(tok)) sScore += 1;
      }
      if (sScore > bestSentenceScore) {
        bestSentenceScore = sScore;
        matchedClause = sentence;
      }
    }

    // Also pull matching bitemporal facts as of `asOfMs` from BP68 knowledge if bound.
    const bitemporalFactIds: string[] = [];
    const knowledge = options.bitemporalKnowledge?.();
    if (knowledge) {
      try {
        const res = await knowledge.searchAsKnown(context, {
          query: `${policy.title} ${question}`,
          asOf: asOfMs,
          knownAt: at,
          limit: 10,
        });
        for (const fact of res.facts) {
          if (fact.subjectType === "Policy" && fact.subjectId === `policy:${policy.slug}`) {
            bitemporalFactIds.push(fact.id);
          }
        }
      } catch {
        // Optional enrichment.
      }
    }

    const effectiveDateLabel = formatIsoDateOnly(policy.effectiveFrom!);
    const limitFragments = Object.entries(limitsToReport).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
    const fileNote = policy.pinnedFileVersion ? `, file version ${policy.pinnedFileVersion}` : "";
    const answerParts = [
      `As of ${asOfDateLabel}, ${policy.title} (version ${policy.versionNumber}, effective ${effectiveDateLabel}${fileNote}) applies.`,
    ];
    if (limitFragments.length) {
      answerParts.push(`Limits: ${limitFragments.join("; ")}.`);
    }
    if (matchedClause) {
      answerParts.push(matchedClause);
    }

    const citation: PolicyAnswerCitation = {
      policyId: policy.id,
      slug: policy.slug,
      title: policy.title,
      versionNumber: policy.versionNumber,
      effectiveFrom: new Date(policy.effectiveFrom!).toISOString(),
      ...(policy.effectiveUntil !== null ? { effectiveUntil: new Date(policy.effectiveUntil).toISOString() } : {}),
      ...(policy.driveFileId ? { driveFileId: policy.driveFileId } : {}),
      ...(policy.pinnedFileVersion ? { pinnedFileVersion: policy.pinnedFileVersion } : {}),
      matchedClause,
      ...(Object.keys(limitsToReport).length ? { matchedLimits: limitsToReport } : {}),
    };

    return {
      asOf: asOfIso,
      answered: true,
      answer: answerParts.join(" "),
      policy: projectPolicy(policy, { inForceAsOf: true }),
      citations: [citation],
      bitemporalFactIds,
    };
  }

  async function listPoliciesInForceForPort(
    context: ExecutionContext,
    filter?: { decisionTypeId?: string; departmentId?: string; asOf?: string },
  ): Promise<DecisionPolicyPin[]> {
    const { policies } = await resolveInForceStored(context, {
      asOf: filter?.asOf,
      departmentId: filter?.departmentId,
      decisionTypeId: filter?.decisionTypeId,
    });
    const at = now();
    return policies.map((p) => toCorePolicyPin(p, at));
  }

  function createPolicyPassageSource(): IndexedSource {
    return {
      module: "projects",
      events: [POLICY_EVENTS.policyApproved],
      async readableRevisions(context, resources, _mode, entityType) {
        if (context.role === "guest" || context.actor.kind === "service") {
          return resources.map(() => undefined);
        }
        const out: (string | undefined)[] = [];
        const isAdmin = await hasPolicyAdminAccess(context);
        const userDepts = await userDepartmentSet(context.workspace, context.actor.id);
        for (const res of resources) {
          if (res.workspace !== context.workspace || res.type !== POLICY_RESOURCE || res.source) {
            out.push(undefined);
            continue;
          }
          const policy = await policiesRepository.getPolicy(context.workspace, res.id);
          if (policy && (entityType !== "Policy" || isPolicyInForceAt(policy, now())) && (await canReadPolicy(context, policy, userDepts, isAdmin))) {
            out.push(String(policy.versionNumber));
          } else {
            out.push(undefined);
          }
        }
        return out;
      },
      async editableResources(context, resources) {
        const out = new Set<string>();
        if (context.role === "guest" || context.actor.kind === "service") return out;
        if (!(await hasPolicyAdminAccess(context))) return out;
        for (const res of resources) {
          if (res.workspace !== context.workspace || res.type !== POLICY_RESOURCE || res.source) continue;
          const policy = await policiesRepository.getPolicy(context.workspace, res.id);
          if (policy) out.add(res.id);
        }
        return out;
      },
      async read(resource) {
        const policy = await policiesRepository.getPolicy(resource.workspace, resource.id);
        if (!policy || policy.status === "draft") return undefined;
        return {
          resource,
          revision: String(policy.versionNumber),
          updatedAt: policy.updatedAt,
          places: policy.driveFileId ? [{ workspace: resource.workspace, type: "drive.file", id: policy.driveFileId }] : [],
          passages: [
            {
              key: `policy:${policy.id}:rules`,
              language: "en",
              text: `${policy.title} v${policy.versionNumber} (effective ${formatIsoDateOnly(policy.effectiveFrom ?? policy.createdAt)}): ${policy.summary}\n${policy.rulesText}`,
              anchor: { kind: "source", href: `#/projects/policies?policy=${encodeURIComponent(policy.id)}` },
            },
          ],
        };
      },
      async affected(event) {
        const data = event.data as Record<string, unknown>;
        const id = typeof data?.policyId === "string" ? data.policyId : undefined;
        return id ? [{ workspace: event.workspace, type: POLICY_RESOURCE, id }] : [];
      },
      async existing(workspace, after, limit) {
        const rows = await policiesRepository.listPolicies(workspace, {
          status: ["approved_locked", "superseded"],
          afterId: after ?? "",
          limit: Math.max(1, limit) + 1,
        });
        const page = rows.slice(0, limit);
        return {
          resources: page.map((p) => ({ workspace, type: POLICY_RESOURCE, id: p.id })),
          ...(rows.length > limit ? { nextCursor: page.at(-1)?.id } : {}),
        };
      },
    };
  }

  return {
    createDraft,
    updateDraft,
    approveAndLock,
    inForce,
    mine,
    markOpened,
    getPolicy,
    pinToDecision,
    recordException,
    listPins,
    answerForDate,
    listPoliciesInForceForPort,
    canReadPolicyById,
    createPolicyPassageSource,
  };
}

export type PoliciesService = ReturnType<typeof createPoliciesService>;
