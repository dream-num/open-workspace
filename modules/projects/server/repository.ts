import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  ContextCompleteness,
  DecisionAction,
  DecisionActionKind,
  DecisionAssumption,
  DecisionChoice,
  DecisionException,
  DecisionMaterial,
  DecisionMaterialKind,
  DecisionOption,
  DecisionPolicyPin,
  DecisionRecommendation,
  DecisionReversibility,
  DecisionScope,
  DecisionSource,
  DecisionSourcePath,
  DecisionState,
  DecisionTimeFields,
  GradedOutcomeState,
  OptionVersion,
  OutcomeStepState,
  WorkDriver,
  WorkFailureClass,
} from "@open-workspace/core/project-records";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import type { DecisionProposalOptionInput, DecisionSourceKind } from "@open-workspace/server-core/projects";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for `modules/projects` (BP73; migrations 705-707).
 * Implemented in SQLite and PostgreSQL by `platform/database` and in-memory below for unit tests.
 */

export interface StoredDecision {
  id: string;
  workspaceId: string;
  question: string;
  typeId: string | null;
  state: DecisionState;
  sourcePath: DecisionSourcePath;
  source: DecisionSource;
  ownerId: string;
  deciderIds: string[];
  consultedIds: string[];
  informedIds: string[];
  deadlineAt: string | null;
  chosenOptionId: string | null;
  chosenOptionVersion: number | null;
  decidedBy: string | null;
  decidedByKind: "person" | "agent" | null;
  decidedAt: string | null;
  rationale: string | null;
  rationaleDraftedByAi: boolean;
  conditions: string[];
  scope: DecisionScope;
  reversibility: DecisionReversibility;
  departmentId: string | null;
  projectId: string | null;
  sensitivityLabelId: string | null;
  expectedOutcome: string | null;
  time: DecisionTimeFields;
  contextCompleteness: ContextCompleteness;
  reopenCount: number;
  recommendations: DecisionRecommendation[];
  agentDecision: DecisionChoice["agentDecision"] | null;
  policiesApplied: DecisionPolicyPin[];
  exceptions: DecisionException[];
  assumptions: DecisionAssumption[];
  dependsOnIds: string[];
  outcomeSteps: OutcomeStepState[];
  fields: Record<string, unknown> | null;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredDecisionOption {
  id: string;
  workspaceId: string;
  decisionId: string;
  title: string;
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredDecisionOptionVersion {
  id: string;
  workspaceId: string;
  decisionId: string;
  optionId: string;
  version: number;
  summary: string;
  risks?: string[];
  cost?: string;
  needs?: string[];
  closesAt?: string;
  proposedByEvidenceId?: string;
  createdAt: number;
}

export interface StoredDecisionMaterial {
  id: string;
  workspaceId: string;
  decisionId: string;
  kind: DecisionMaterialKind;
  title: string;
  pinned?: PinnedAnchor;
  knownAt?: string;
  sourceResourceType?: string;
  sourceResourceId?: string;
  externalRecord?: ExternalRecordReference;
  sourcePath?: DecisionSourcePath;
  stale: boolean;
  driftSummary?: string;
  addedBy: string;
  addedAt: number;
}

export interface StoredDecisionAction {
  id: string;
  workspaceId: string;
  decisionId: string;
  kind: DecisionActionKind;
  title: string;
  resource?: ResourceRef;
  externalRecord?: ExternalRecordReference;
  driver: WorkDriver;
  driverName?: string;
  status: DecisionAction["status"];
  gradedOutcome: GradedOutcomeState;
  failureClass?: WorkFailureClass;
  correlationId?: string;
  linkedBy: string;
  linkedAt: number;
  completedAt?: number;
}

export interface StoredDecisionSourceLink {
  id: string;
  workspaceId: string;
  decisionId: string;
  sourceKind: DecisionSourceKind;
  sourceModule: string;
  sourceType: string;
  sourceId: string;
  externalSourceKey?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export type DecisionProposalStatus = "pending" | "confirmed" | "declined";

export interface StoredDecisionProposal {
  id: string;
  workspaceId: string;
  status: DecisionProposalStatus;
  sourceKind: DecisionSourceKind;
  sourceModule: string;
  sourcePath: DecisionSourcePath;
  sourceRef: ResourceRef;
  externalSourceKey?: string;
  question: string;
  typeId?: string;
  ownerId: string;
  deciderIds: string[];
  consultedIds: string[];
  informedIds: string[];
  participantIds: string[];
  options: DecisionProposalOptionInput[];
  materials: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">[];
  anchor?: PinnedAnchor;
  rationale?: string;
  agentId?: string;
  onBehalfOf?: string;
  confirmAsDecided: boolean;
  decisionId?: string;
  decidedBy?: string;
  decidedAt?: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredDecisionFilter {
  ownerId?: string;
  states?: readonly DecisionState[];
  typeId?: string;
  projectId?: string;
  departmentId?: string;
  sourcePath?: DecisionSourcePath;
  deadlineBefore?: string;
  beforeUpdatedAt?: number;
  beforeId?: string;
  limit?: number;
}

export interface StoredProposalFilter {
  status?: DecisionProposalStatus;
  sourceKind?: DecisionSourceKind;
  beforeCreatedAt?: number;
  beforeId?: string;
  limit?: number;
}

export interface ProjectRecordsRepository {
  atomically<T>(work: (repository: ProjectRecordsRepository) => Promise<T>): Promise<T>;

  putDecision(decision: StoredDecision): Promise<void>;
  getDecision(workspaceId: string, id: string): Promise<StoredDecision | undefined>;
  listDecisionIdsForIndex(workspaceId: string, after: string, limit: number): Promise<string[]>;
  listDecisions(workspaceId: string, filter?: StoredDecisionFilter): Promise<StoredDecision[]>;

  putOption(option: StoredDecisionOption): Promise<void>;
  getOption(workspaceId: string, optionId: string): Promise<StoredDecisionOption | undefined>;
  listOptions(workspaceId: string, decisionId: string | readonly string[]): Promise<StoredDecisionOption[]>;
  deleteOption(workspaceId: string, decisionId: string, optionId: string): Promise<boolean>;

  putOptionVersion(version: StoredDecisionOptionVersion): Promise<void>;
  listOptionVersions(workspaceId: string, decisionId: string | readonly string[]): Promise<StoredDecisionOptionVersion[]>;

  putMaterial(material: StoredDecisionMaterial): Promise<void>;
  getMaterial(workspaceId: string, decisionId: string, materialId: string): Promise<StoredDecisionMaterial | undefined>;
  listMaterials(workspaceId: string, decisionId: string | readonly string[]): Promise<StoredDecisionMaterial[]>;
  deleteMaterial(workspaceId: string, decisionId: string, materialId: string): Promise<boolean>;

  putAction(action: StoredDecisionAction): Promise<void>;
  listActions(workspaceId: string, decisionId: string | readonly string[]): Promise<StoredDecisionAction[]>;

  putSourceLink(link: StoredDecisionSourceLink): Promise<void>;
  getSourceLinkByRef(workspaceId: string, sourceType: string, sourceId: string): Promise<StoredDecisionSourceLink | undefined>;
  listSourceLinksForDecision(workspaceId: string, decisionId: string): Promise<StoredDecisionSourceLink[]>;

  putProposal(proposal: StoredDecisionProposal): Promise<void>;
  claimProposal(
    workspaceId: string,
    id: string,
    nextStatus: "confirmed" | "declined",
    decidedBy: string,
    decidedAt: number,
    rationale?: string,
  ): Promise<boolean>;
  getProposal(workspaceId: string, id: string): Promise<StoredDecisionProposal | undefined>;
  findProposalByExternalKey(workspaceId: string, externalSourceKey: string): Promise<StoredDecisionProposal | undefined>;
  listProposals(workspaceId: string, filter?: StoredProposalFilter): Promise<StoredDecisionProposal[]>;
}

export const PROJECT_RECORDS_REPOSITORY = token<ProjectRecordsRepository>(
  "projects.repository",
  "stores working decisions, versioned options, pinned materials, actions, source links, and pending decision proposals",
);

export function materializeOptions(
  options: readonly StoredDecisionOption[],
  versions: readonly StoredDecisionOptionVersion[],
): DecisionOption[] {
  const byOption = new Map<string, OptionVersion[]>();
  for (const v of versions) {
    const list = byOption.get(v.optionId) ?? [];
    list.push({
      id: v.id,
      optionId: v.optionId,
      version: v.version,
      summary: v.summary,
      ...(v.risks?.length ? { risks: v.risks } : {}),
      ...(v.cost !== undefined ? { cost: v.cost } : {}),
      ...(v.needs?.length ? { needs: v.needs } : {}),
      ...(v.closesAt ? { closesAt: v.closesAt } : {}),
      ...(v.proposedByEvidenceId ? { proposedByEvidenceId: v.proposedByEvidenceId } : {}),
      createdAt: new Date(v.createdAt).toISOString(),
    });
    byOption.set(v.optionId, list);
  }
  return options.map((opt) => {
    const optVersions = (byOption.get(opt.id) ?? []).sort((a, b) => a.version - b.version);
    return {
      id: opt.id,
      decisionId: opt.decisionId,
      title: opt.title,
      currentVersion: opt.currentVersion,
      versions: optVersions,
    };
  });
}

export function materializeMaterial(stored: StoredDecisionMaterial): DecisionMaterial {
  return {
    id: stored.id,
    decisionId: stored.decisionId,
    kind: stored.kind,
    title: stored.title,
    ...(stored.sourceResourceType && stored.sourceResourceId ? { sourceResourceType: stored.sourceResourceType, sourceResourceId: stored.sourceResourceId } : {}),
    ...(stored.pinned ? { pinned: stored.pinned } : {}),
    ...(stored.knownAt ? { knownAt: stored.knownAt } : {}),
    ...(stored.externalRecord ? { externalRecord: stored.externalRecord } : {}),
    ...(stored.sourcePath ? { sourcePath: stored.sourcePath } : {}),
    addedBy: stored.addedBy,
    addedAt: new Date(stored.addedAt).toISOString(),
    ...(stored.stale ? { stale: true } : {}),
    ...(stored.driftSummary ? { driftSummary: stored.driftSummary } : {}),
  };
}

export function materializeAction(stored: StoredDecisionAction): DecisionAction {
  return {
    id: stored.id,
    decisionId: stored.decisionId,
    kind: stored.kind,
    title: stored.title,
    ...(stored.resource ? { resource: stored.resource } : {}),
    ...(stored.externalRecord ? { externalRecord: stored.externalRecord } : {}),
    driver: stored.driver,
    ...(stored.driverName ? { driverName: stored.driverName } : {}),
    status: stored.status,
    gradedOutcome: stored.gradedOutcome,
    ...(stored.failureClass ? { failureClass: stored.failureClass } : {}),
    ...(stored.correlationId ? { correlationId: stored.correlationId } : {}),
    linkedBy: stored.linkedBy,
    linkedAt: new Date(stored.linkedAt).toISOString(),
    ...(stored.completedAt !== undefined ? { completedAt: new Date(stored.completedAt).toISOString() } : {}),
  };
}

export function memoryProjectRecordsRepository(): ProjectRecordsRepository {
  const decisions = new Map<string, StoredDecision>();
  const options = new Map<string, StoredDecisionOption>();
  const versions = new Map<string, StoredDecisionOptionVersion>();
  const materials = new Map<string, StoredDecisionMaterial>();
  const actions = new Map<string, StoredDecisionAction>();
  const sourceLinks = new Map<string, StoredDecisionSourceLink>();
  const proposals = new Map<string, StoredDecisionProposal>();
  const key = (ws: string, id: string) => `${ws}\u0000${id}`;

  const repo: ProjectRecordsRepository = {
    async atomically<T>(work: (r: ProjectRecordsRepository) => Promise<T>): Promise<T> {
      return work(repo);
    },
    async putDecision(decision) {
      decisions.set(key(decision.workspaceId, decision.id), structuredClone(decision));
    },
    async getDecision(workspaceId, id) {
      const row = decisions.get(key(workspaceId, id));
      return row ? structuredClone(row) : undefined;
    },
    async listDecisionIdsForIndex(workspaceId, after, limit) {
      return [...decisions.values()].filter(row => row.workspaceId === workspaceId && row.id > after)
        .map(row => row.id).sort().slice(0, limit);
    },
    async listDecisions(workspaceId, filter = {}) {
      let rows = [...decisions.values()].filter((d) => d.workspaceId === workspaceId);
      if (filter.ownerId !== undefined) rows = rows.filter((d) => d.ownerId === filter.ownerId);
      if (filter.states?.length) rows = rows.filter((d) => filter.states!.includes(d.state));
      if (filter.typeId) rows = rows.filter((d) => d.typeId === filter.typeId);
      if (filter.projectId) rows = rows.filter((d) => d.projectId === filter.projectId);
      if (filter.departmentId) rows = rows.filter((d) => d.departmentId === filter.departmentId);
      if (filter.sourcePath) rows = rows.filter((d) => d.sourcePath === filter.sourcePath);
      if (filter.deadlineBefore) rows = rows.filter((d) => d.deadlineAt !== null && d.deadlineAt <= filter.deadlineBefore!);
      if (filter.beforeUpdatedAt !== undefined && filter.beforeId !== undefined) {
        rows = rows.filter(
          (d) => d.updatedAt < filter.beforeUpdatedAt! || (d.updatedAt === filter.beforeUpdatedAt! && d.id > filter.beforeId!),
        );
      }
      rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return rows.slice(0, filter.limit ?? 200).map((r) => structuredClone(r));
    },

    async putOption(option) {
      options.set(key(option.workspaceId, option.id), structuredClone(option));
    },
    async getOption(workspaceId, optionId) {
      const row = options.get(key(workspaceId, optionId));
      return row ? structuredClone(row) : undefined;
    },
    async listOptions(workspaceId, decisionId) {
      const ids = new Set(typeof decisionId === "string" ? [decisionId] : decisionId);
      return [...options.values()]
        .filter((o) => o.workspaceId === workspaceId && ids.has(o.decisionId))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((r) => structuredClone(r));
    },
    async deleteOption(workspaceId, decisionId, optionId) {
      const existing = options.get(key(workspaceId, optionId));
      if (!existing || existing.decisionId !== decisionId) return false;
      options.delete(key(workspaceId, optionId));
      for (const [k, v] of versions) {
        if (v.workspaceId === workspaceId && v.optionId === optionId) versions.delete(k);
      }
      return true;
    },

    async putOptionVersion(version) {
      versions.set(key(version.workspaceId, version.id), structuredClone(version));
    },
    async listOptionVersions(workspaceId, decisionId) {
      const ids = new Set(typeof decisionId === "string" ? [decisionId] : decisionId);
      return [...versions.values()]
        .filter((v) => v.workspaceId === workspaceId && ids.has(v.decisionId))
        .sort((a, b) => a.version - b.version || a.createdAt - b.createdAt)
        .map((r) => structuredClone(r));
    },

    async putMaterial(material) {
      materials.set(key(material.workspaceId, material.id), structuredClone(material));
    },
    async getMaterial(workspaceId, decisionId, materialId) {
      const row = materials.get(key(workspaceId, materialId));
      return row && row.decisionId === decisionId ? structuredClone(row) : undefined;
    },
    async listMaterials(workspaceId, decisionId) {
      const ids = new Set(typeof decisionId === "string" ? [decisionId] : decisionId);
      return [...materials.values()]
        .filter((m) => m.workspaceId === workspaceId && ids.has(m.decisionId))
        .sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id))
        .map((r) => structuredClone(r));
    },
    async deleteMaterial(workspaceId, decisionId, materialId) {
      const existing = materials.get(key(workspaceId, materialId));
      if (!existing || existing.decisionId !== decisionId) return false;
      materials.delete(key(workspaceId, materialId));
      return true;
    },

    async putAction(action) {
      actions.set(key(action.workspaceId, action.id), structuredClone(action));
    },
    async listActions(workspaceId, decisionId) {
      const ids = new Set(typeof decisionId === "string" ? [decisionId] : decisionId);
      return [...actions.values()]
        .filter((a) => a.workspaceId === workspaceId && ids.has(a.decisionId))
        .sort((a, b) => a.linkedAt - b.linkedAt || a.id.localeCompare(b.id))
        .map((r) => structuredClone(r));
    },

    async putSourceLink(link) {
      for (const [k, existing] of sourceLinks) {
        if (existing.workspaceId === link.workspaceId && existing.sourceType === link.sourceType && existing.sourceId === link.sourceId) {
          sourceLinks.delete(k);
        }
      }
      sourceLinks.set(key(link.workspaceId, link.id), structuredClone(link));
    },
    async getSourceLinkByRef(workspaceId, sourceType, sourceId) {
      for (const link of sourceLinks.values()) {
        if (link.workspaceId === workspaceId && link.sourceType === sourceType && link.sourceId === sourceId) {
          return structuredClone(link);
        }
      }
      return undefined;
    },
    async listSourceLinksForDecision(workspaceId, decisionId) {
      return [...sourceLinks.values()]
        .filter((l) => l.workspaceId === workspaceId && l.decisionId === decisionId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((r) => structuredClone(r));
    },

    async putProposal(proposal) {
      proposals.set(key(proposal.workspaceId, proposal.id), structuredClone(proposal));
    },
    async claimProposal(workspaceId, id, nextStatus, decidedBy, decidedAt, rationale) {
      const existing = proposals.get(key(workspaceId, id));
      if (!existing || existing.status !== "pending") return false;
      proposals.set(key(workspaceId, id), {
        ...existing,
        status: nextStatus,
        decidedBy,
        decidedAt,
        ...(rationale !== undefined ? { rationale } : {}),
        updatedAt: decidedAt,
      });
      return true;
    },
    async getProposal(workspaceId, id) {
      const row = proposals.get(key(workspaceId, id));
      return row ? structuredClone(row) : undefined;
    },
    async findProposalByExternalKey(workspaceId, externalSourceKey) {
      for (const p of proposals.values()) {
        if (p.workspaceId === workspaceId && p.externalSourceKey === externalSourceKey) {
          return structuredClone(p);
        }
      }
      return undefined;
    },
    async listProposals(workspaceId, filter = {}) {
      let rows = [...proposals.values()].filter((p) => p.workspaceId === workspaceId);
      if (filter.status) rows = rows.filter((p) => p.status === filter.status);
      if (filter.sourceKind) rows = rows.filter((p) => p.sourceKind === filter.sourceKind);
      if (filter.beforeCreatedAt !== undefined && filter.beforeId !== undefined) {
        rows = rows.filter(
          (p) => p.createdAt < filter.beforeCreatedAt! || (p.createdAt === filter.beforeCreatedAt! && p.id > filter.beforeId!),
        );
      }
      rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      return rows.slice(0, filter.limit ?? 200).map((r) => structuredClone(r));
    },
  };

  return repo;
}
