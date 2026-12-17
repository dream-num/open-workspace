import type {
  AgentDecisionMode,
  DecisionRightsCondition,
  DecisionRightsRule,
  DecisionRightsSubject,
  DecisionType,
} from "@open-workspace/core/project-records";
import type { AgentDecisionDelegationRecord } from "@open-workspace/server-core/projects";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for Decision Rights, AX1 Agent Decision Delegations, and Atomic Daily Usage Caps
 * inside `modules/authorization` (BP74; Z.3, Z.3a, ADR 0076, ADR 0086; migrations 720–721).
 * Implemented in SQLite and PostgreSQL by `platform/database/src/authorization-decision-rights.ts`
 * and in-memory below for isolated unit tests.
 */

export type AgentDecisionUsageMode =
  | "with_review"
  | "without_review"
  | "recommended_only"
  | "refused_outside_content";

export interface StoredDecisionRightsRule {
  id: string;
  workspaceId: string;
  decisionTypeId: string;
  name?: string;
  description?: string;
  priority: number;
  departmentId: string | null;
  includeDescendants: boolean;
  condition: DecisionRightsCondition;
  deciders: DecisionRightsSubject[];
  consulted: DecisionRightsSubject[];
  informed: DecisionRightsSubject[];
  driver?: DecisionRightsSubject;
  agentDecision: AgentDecisionMode;
  agentWithoutReviewLimits?: DecisionType["agentWithoutReviewLimits"];
  createdBy: string;
  updatedBy: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface StoredAgentDecisionUsage {
  id: string;
  workspaceId: string;
  decisionId: string;
  decisionTypeId: string;
  ruleId?: string;
  scopeKey: string;
  dayKey: string;
  mode: AgentDecisionUsageMode;
  agentId: string;
  delegatingUserId: string;
  delegationId?: string;
  amount?: number;
  currency?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface StoredAgentDecisionDelegation {
  id: string;
  workspaceId: string;
  delegatingUserId: string;
  agentId: string;
  oauthGrantId?: string;
  appointmentId?: string;
  orgRoleId?: string;
  decisionTypeId: string;
  departmentId: string | null;
  maxAmount?: number;
  currency?: string;
  fieldLimits?: Record<string, unknown>;
  allowWithoutReview: boolean;
  status: "active" | "revoked" | "expired";
  expiresAt?: number;
  revokedAt?: number;
  revokedBy?: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface ConsumeDailyCapInput {
  workspaceId: string;
  scopeKey: string;
  dayKey: string;
  dailyCap: number;
  usage: StoredAgentDecisionUsage;
}

export interface ConsumeDailyCapResult {
  allowed: boolean;
  usedToday: number;
  dailyCap: number;
  dayKey: string;
  scopeKey: string;
  usageId?: string;
}

export interface ReleaseDailyCapInput {
  workspaceId: string;
  scopeKey: string;
  dayKey: string;
  usageId?: string;
  releasedAt: number;
}

export interface DecisionRightsRepository {
  atomically<T>(work: (store: DecisionRightsRepository) => Promise<T>): Promise<T>;

  listRules(workspaceId: string, filter?: { decisionTypeId?: string; departmentId?: string }): Promise<StoredDecisionRightsRule[]>;
  getRule(workspaceId: string, id: string): Promise<StoredDecisionRightsRule | undefined>;
  putRule(rule: StoredDecisionRightsRule): Promise<void>;
  deleteRule(workspaceId: string, id: string): Promise<boolean>;

  /**
   * Atomically increments the daily cap counter for `(workspaceId, scopeKey, dayKey)` iff `used_count < dailyCap`
   * and records the corresponding audit usage row in the same database transaction.
   * Safe under concurrent calls on both SQLite and PostgreSQL.
   */
  consumeWithoutReviewDailyCap(input: ConsumeDailyCapInput): Promise<ConsumeDailyCapResult>;
  releaseWithoutReviewDailyCap(input: ReleaseDailyCapInput): Promise<void>;
  getDailyCapUsed(workspaceId: string, scopeKey: string, dayKey: string): Promise<number>;
  recordUsage(usage: StoredAgentDecisionUsage): Promise<void>;
  listUsage(
    workspaceId: string,
    filter?: { decisionTypeId?: string; decisionId?: string; dayKey?: string; limit?: number },
  ): Promise<StoredAgentDecisionUsage[]>;

  putDelegation(delegation: StoredAgentDecisionDelegation): Promise<void>;
  getDelegation(workspaceId: string, id: string): Promise<StoredAgentDecisionDelegation | undefined>;
  listDelegations(
    workspaceId: string,
    filter?: { delegatingUserId?: string; agentId?: string; decisionTypeId?: string; status?: "active" | "revoked" | "expired" },
  ): Promise<StoredAgentDecisionDelegation[]>;
  revokeDelegation(workspaceId: string, id: string, revokedBy: string, revokedAt: number): Promise<boolean>;
}

export const DECISION_RIGHTS_REPOSITORY = token<DecisionRightsRepository>(
  "authorization.decision-rights.repository",
  "persistent store for unified authorization decision-rights rules, agent delegations, and atomic daily caps",
);

export function materializeDecisionRightsRule(stored: StoredDecisionRightsRule): DecisionRightsRule {
  const condition: DecisionRightsCondition = {
    ...stored.condition,
    ...(stored.departmentId ? { departmentId: stored.departmentId, includeDescendants: stored.includeDescendants } : {}),
  };
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionTypeId: stored.decisionTypeId,
    ...(stored.name ? { name: stored.name } : {}),
    ...(stored.description ? { description: stored.description } : {}),
    priority: stored.priority,
    condition,
    deciders: stored.deciders,
    consulted: stored.consulted,
    informed: stored.informed,
    ...(stored.driver ? { driver: stored.driver } : {}),
    agentDecision: stored.agentDecision,
    ...(stored.agentWithoutReviewLimits ? { agentWithoutReviewLimits: stored.agentWithoutReviewLimits } : {}),
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
    version: stored.version,
  };
}

export function materializeAgentDelegation(stored: StoredAgentDecisionDelegation): AgentDecisionDelegationRecord {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    delegatingUserId: stored.delegatingUserId,
    agentId: stored.agentId,
    ...(stored.oauthGrantId ? { oauthGrantId: stored.oauthGrantId } : {}),
    ...(stored.appointmentId ? { appointmentId: stored.appointmentId } : {}),
    ...(stored.orgRoleId ? { orgRoleId: stored.orgRoleId } : {}),
    decisionTypeId: stored.decisionTypeId,
    departmentId: stored.departmentId,
    ...(stored.maxAmount !== undefined ? { maxAmount: stored.maxAmount } : {}),
    ...(stored.currency ? { currency: stored.currency } : {}),
    ...(stored.fieldLimits ? { fieldLimits: stored.fieldLimits } : {}),
    allowWithoutReview: stored.allowWithoutReview,
    status: stored.status,
    ...(stored.expiresAt !== undefined ? { expiresAt: new Date(stored.expiresAt).toISOString() } : {}),
    ...(stored.revokedAt !== undefined ? { revokedAt: new Date(stored.revokedAt).toISOString() } : {}),
    ...(stored.revokedBy ? { revokedBy: stored.revokedBy } : {}),
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
    version: stored.version,
  };
}

export function memoryDecisionRightsRepository(): DecisionRightsRepository {
  const rules = new Map<string, StoredDecisionRightsRule>();
  const caps = new Map<string, number>();
  const usages = new Map<string, StoredAgentDecisionUsage>();
  const delegations = new Map<string, StoredAgentDecisionDelegation>();
  const key = (ws: string, id: string) => `${ws}\u0000${id}`;
  const capKey = (ws: string, scopeKey: string, dayKey: string) => `${ws}\u0000${scopeKey}\u0000${dayKey}`;

  const repo: DecisionRightsRepository = {
    async atomically<T>(work: (store: DecisionRightsRepository) => Promise<T>): Promise<T> {
      return work(repo);
    },
    async listRules(workspaceId, filter = {}) {
      let rows = [...rules.values()].filter((r) => r.workspaceId === workspaceId);
      if (filter.decisionTypeId) {
        const needle = filter.decisionTypeId.trim().toLowerCase();
        rows = rows.filter((r) => r.decisionTypeId.toLowerCase() === needle || r.decisionTypeId === "*");
      }
      if (filter.departmentId !== undefined) {
        rows = rows.filter((r) => r.departmentId === filter.departmentId);
      }
      rows.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
      return rows.map((r) => structuredClone(r));
    },
    async getRule(workspaceId, id) {
      const row = rules.get(key(workspaceId, id));
      return row ? structuredClone(row) : undefined;
    },
    async putRule(rule) {
      rules.set(key(rule.workspaceId, rule.id), structuredClone(rule));
    },
    async deleteRule(workspaceId, id) {
      return rules.delete(key(workspaceId, id));
    },
    async consumeWithoutReviewDailyCap(input) {
      const ck = capKey(input.workspaceId, input.scopeKey, input.dayKey);
      const current = caps.get(ck) ?? 0;
      if (current >= input.dailyCap) {
        return { allowed: false, usedToday: current, dailyCap: input.dailyCap, dayKey: input.dayKey, scopeKey: input.scopeKey };
      }
      const next = current + 1;
      caps.set(ck, next);
      usages.set(key(input.usage.workspaceId, input.usage.id), structuredClone(input.usage));
      return { allowed: true, usedToday: next, dailyCap: input.dailyCap, dayKey: input.dayKey, scopeKey: input.scopeKey, usageId: input.usage.id };
    },
    async releaseWithoutReviewDailyCap(input) {
      const ck = capKey(input.workspaceId, input.scopeKey, input.dayKey);
      const current = caps.get(ck) ?? 0;
      if (current > 0) caps.set(ck, current - 1);
      if (input.usageId) usages.delete(key(input.workspaceId, input.usageId));
    },
    async getDailyCapUsed(workspaceId, scopeKey, dayKey) {
      return caps.get(capKey(workspaceId, scopeKey, dayKey)) ?? 0;
    },
    async recordUsage(usage) {
      usages.set(key(usage.workspaceId, usage.id), structuredClone(usage));
    },
    async listUsage(workspaceId, filter = {}) {
      let rows = [...usages.values()].filter((u) => u.workspaceId === workspaceId);
      if (filter.decisionTypeId) rows = rows.filter((u) => u.decisionTypeId === filter.decisionTypeId);
      if (filter.decisionId) rows = rows.filter((u) => u.decisionId === filter.decisionId);
      if (filter.dayKey) rows = rows.filter((u) => u.dayKey === filter.dayKey);
      rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      return rows.slice(0, filter.limit ?? 200).map((u) => structuredClone(u));
    },
    async putDelegation(delegation) {
      delegations.set(key(delegation.workspaceId, delegation.id), structuredClone(delegation));
    },
    async getDelegation(workspaceId, id) {
      const row = delegations.get(key(workspaceId, id));
      return row ? structuredClone(row) : undefined;
    },
    async listDelegations(workspaceId, filter = {}) {
      let rows = [...delegations.values()].filter((d) => d.workspaceId === workspaceId);
      if (filter.delegatingUserId) rows = rows.filter((d) => d.delegatingUserId === filter.delegatingUserId);
      if (filter.agentId) rows = rows.filter((d) => d.agentId === filter.agentId || d.agentId === "*");
      if (filter.decisionTypeId) {
        const needle = filter.decisionTypeId.toLowerCase();
        rows = rows.filter((d) => d.decisionTypeId.toLowerCase() === needle || d.decisionTypeId === "*");
      }
      if (filter.status) rows = rows.filter((d) => d.status === filter.status);
      rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return rows.map((d) => structuredClone(d));
    },
    async revokeDelegation(workspaceId, id, revokedBy, revokedAt) {
      const existing = delegations.get(key(workspaceId, id));
      if (!existing || existing.status !== "active") return false;
      delegations.set(key(workspaceId, id), {
        ...existing,
        status: "revoked",
        revokedAt,
        revokedBy,
        updatedAt: revokedAt,
        version: existing.version + 1,
      });
      return true;
    },
  };

  return repo;
}
