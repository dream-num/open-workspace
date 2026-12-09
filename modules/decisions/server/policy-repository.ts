import type { DecisionScope } from "@open-workspace/core/decisions";
import { token } from "@open-workspace/server-core/module";

/*
 * BP84-Lite — Policies in Force Repository Contract & In-Memory Implementation
 * (DEC-BP-080 to 083, DEC-BP-AT-26 to 29; migrations 820–821).
 *
 * Stores:
 *   1. `workspace_policies` — versioned organization/department policies linked to Drive files
 *      with immutable `approved_locked` versions and `effective_from` / `effective_until` windows.
 *   2. `decision_policy_pins` — pinned in-force policy versions on working decisions and
 *      explicit above-limit exceptions (`this_case_only` / `until_date` / `standing`).
 *   3. `policy_user_views` — per-user last opened version per policy slug so "My policies"
 *      surfaces "Updated since you last opened" without mandatory compliance tracking.
 */

export const POLICY_RESOURCE = "decisions.policy";
export const POLICY_UPDATED_ATTENTION_KIND = "decisions.policy.updated";

export const POLICY_STATUSES = ["draft", "approved_locked", "superseded", "retired"] as const;
export type PolicyStatus = (typeof POLICY_STATUSES)[number];

export interface StoredWorkspacePolicy {
  id: string;
  workspaceId: string;
  slug: string;
  title: string;
  category: string;
  driveFileId: string | null;
  pinnedFileVersion: string | null;
  versionNumber: number;
  summary: string;
  rulesText: string;
  policyLimits: Record<string, unknown>;
  status: PolicyStatus;
  effectiveFrom: number | null;
  effectiveUntil: number | null;
  supersedesPolicyId: string | null;
  ownerUserId: string;
  /** Empty array means organization-wide; non-empty restricts visibility/applicability to those departments. */
  departmentIds: string[];
  /** Empty array means applicable across all decision types. */
  decisionTypeIds: string[];
  approvedBy: string | null;
  approvedAt: number | null;
  approvalRequestId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredDecisionPolicyPin {
  id: string;
  workspaceId: string;
  decisionId: string;
  policyId: string;
  policyVersionNumber: number;
  policyTitle: string;
  policyEffectiveFrom: number;
  pinnedFileVersion: string | null;
  isException: boolean;
  exceptionReason: string | null;
  exceptionScope: DecisionScope | null;
  approvedByUserId: string | null;
  pinnedBy: string;
  pinnedAt: number;
}

export interface StoredPolicyUserView {
  workspaceId: string;
  policySlug: string;
  userId: string;
  lastSeenVersion: number;
  lastSeenAt: number;
}

export interface PolicyListFilter {
  slug?: string;
  status?: PolicyStatus | readonly PolicyStatus[];
  driveFileId?: string;
  /** Filters to rows whose `[effectiveFrom, effectiveUntil)` window covers `asOfMs`. */
  asOfMs?: number;
  /** Keyset pagination cursor on `id > afterId` (orders by `id ASC` when set). */
  afterId?: string;
  limit?: number;
}

export interface DecisionsPoliciesRepository {
  atomically<T>(work: (repo: DecisionsPoliciesRepository) => Promise<T>): Promise<T>;

  putPolicy(policy: StoredWorkspacePolicy): Promise<void>;
  /** Atomically transitions a `draft` policy to `approved_locked`; returns `false` if already locked/changed. */
  lockDraftPolicy(policy: StoredWorkspacePolicy): Promise<boolean>;
  getPolicy(workspaceId: string, id: string): Promise<StoredWorkspacePolicy | undefined>;
  listPolicies(workspaceId: string, filter?: PolicyListFilter): Promise<StoredWorkspacePolicy[]>;
  /** Reads all policy versions for `slug` with row-level `FOR UPDATE` lock inside an active PG transaction. */
  listPoliciesForSlugForUpdate(workspaceId: string, slug: string): Promise<StoredWorkspacePolicy[]>;
  nextVersionNumber(workspaceId: string, slug: string): Promise<number>;

  putDecisionPin(pin: StoredDecisionPolicyPin): Promise<void>;
  getDecisionPin(workspaceId: string, id: string): Promise<StoredDecisionPolicyPin | undefined>;
  listDecisionPins(workspaceId: string, decisionId: string): Promise<StoredDecisionPolicyPin[]>;
  listPinsByPolicy(workspaceId: string, policyId: string, limit?: number): Promise<StoredDecisionPolicyPin[]>;

  upsertUserView(view: StoredPolicyUserView): Promise<void>;
  getUserView(workspaceId: string, policySlug: string, userId: string): Promise<StoredPolicyUserView | undefined>;
  listUserViews(workspaceId: string, userId: string): Promise<StoredPolicyUserView[]>;
}

export const DECISIONS_POLICIES_REPOSITORY = token<DecisionsPoliciesRepository>(
  "decisions.policies.repository",
  "workspace policies in force, decision policy pins and exceptions, and per-user opened policy versions",
);

function clonePolicy(p: StoredWorkspacePolicy): StoredWorkspacePolicy {
  return {
    ...p,
    policyLimits: structuredClone(p.policyLimits),
    departmentIds: [...p.departmentIds],
    decisionTypeIds: [...p.decisionTypeIds],
  };
}

function clonePin(p: StoredDecisionPolicyPin): StoredDecisionPolicyPin {
  return { ...p };
}

function cloneView(v: StoredPolicyUserView): StoredPolicyUserView {
  return { ...v };
}

export function memoryDecisionsPoliciesRepository(): DecisionsPoliciesRepository {
  const policies = new Map<string, StoredWorkspacePolicy>();
  const pins = new Map<string, StoredDecisionPolicyPin>();
  const views = new Map<string, StoredPolicyUserView>();

  const pKey = (workspaceId: string, id: string) => `${workspaceId}\0${id}`;
  const vKey = (workspaceId: string, slug: string, userId: string) => `${workspaceId}\0${slug}\0${userId}`;

  const repo: DecisionsPoliciesRepository = {
    async atomically<T>(work: (store: DecisionsPoliciesRepository) => Promise<T>): Promise<T> {
      return work(repo);
    },

    async putPolicy(policy) {
      policies.set(pKey(policy.workspaceId, policy.id), clonePolicy(policy));
    },

    async lockDraftPolicy(policy) {
      const key = pKey(policy.workspaceId, policy.id);
      const current = policies.get(key);
      if (!current || current.status !== "draft") return false;
      policies.set(key, clonePolicy(policy));
      return true;
    },

    async getPolicy(workspaceId, id) {
      const found = policies.get(pKey(workspaceId, id));
      return found ? clonePolicy(found) : undefined;
    },

    async listPolicies(workspaceId, filter) {
      const statuses = filter?.status
        ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
        : undefined;
      let items = [...policies.values()].filter((p) => {
        if (p.workspaceId !== workspaceId) return false;
        if (filter?.slug && p.slug !== filter.slug) return false;
        if (filter?.driveFileId && p.driveFileId !== filter.driveFileId) return false;
        if (statuses && !statuses.has(p.status)) return false;
        if (filter?.asOfMs !== undefined) {
          if (p.effectiveFrom === null || p.effectiveFrom > filter.asOfMs) return false;
          if (p.effectiveUntil !== null && filter.asOfMs >= p.effectiveUntil) return false;
        }
        if (filter?.afterId !== undefined && p.id <= filter.afterId) return false;
        return true;
      });
      if (filter?.afterId !== undefined) {
        items.sort((a, b) => a.id.localeCompare(b.id));
      } else {
        items.sort(
          (a, b) =>
            a.slug.localeCompare(b.slug) ||
            b.versionNumber - a.versionNumber ||
            b.createdAt - a.createdAt,
        );
      }
      if (filter?.limit !== undefined) {
        items = items.slice(0, Math.max(0, filter.limit));
      }
      return items.map(clonePolicy);
    },

    async listPoliciesForSlugForUpdate(workspaceId, slug) {
      return repo.listPolicies(workspaceId, { slug });
    },

    async nextVersionNumber(workspaceId, slug) {
      let max = 0;
      for (const p of policies.values()) {
        if (p.workspaceId === workspaceId && p.slug === slug && p.versionNumber > max) {
          max = p.versionNumber;
        }
      }
      return max + 1;
    },

    async putDecisionPin(pin) {
      pins.set(pKey(pin.workspaceId, pin.id), clonePin(pin));
    },

    async getDecisionPin(workspaceId, id) {
      const found = pins.get(pKey(workspaceId, id));
      return found ? clonePin(found) : undefined;
    },

    async listDecisionPins(workspaceId, decisionId) {
      return [...pins.values()]
        .filter((p) => p.workspaceId === workspaceId && p.decisionId === decisionId)
        .sort((a, b) => b.pinnedAt - a.pinnedAt || a.id.localeCompare(b.id))
        .map(clonePin);
    },

    async listPinsByPolicy(workspaceId, policyId, limit = 100) {
      return [...pins.values()]
        .filter((p) => p.workspaceId === workspaceId && p.policyId === policyId)
        .sort((a, b) => b.pinnedAt - a.pinnedAt || a.id.localeCompare(b.id))
        .slice(0, Math.max(0, limit))
        .map(clonePin);
    },

    async upsertUserView(view) {
      views.set(vKey(view.workspaceId, view.policySlug, view.userId), cloneView(view));
    },

    async getUserView(workspaceId, policySlug, userId) {
      const found = views.get(vKey(workspaceId, policySlug, userId));
      return found ? cloneView(found) : undefined;
    },

    async listUserViews(workspaceId, userId) {
      return [...views.values()]
        .filter((v) => v.workspaceId === workspaceId && v.userId === userId)
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .map(cloneView);
    },
  };

  return repo;
}
