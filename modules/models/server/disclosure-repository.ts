import {
  defaultDisclosurePolicy,
  normalizeStyles,
  type AiContentKind,
  type AiDisclosurePolicy,
  type AiDisclosureRecord,
  type AiDisclosureUserPreferences,
  type AiSourceOrigin,
  type AiTextMark,
} from "@open-workspace/core/ai-disclosure";
import { token } from "@open-workspace/server-core/module";

/*
 * Persistence contract for AI-generated content disclosure policies, provenance records,
 * per-user own-view badge preferences, and editor AI text marks (BP65 Requirement W;
 * migrations 675-676).
 *
 * Privacy invariant: `AiDisclosureRecord` and `AiTextMark` contain ZERO user identifiers.
 */

export interface AiDisclosureAuditFilter {
  modelUse?: string;
  contentKind?: AiContentKind;
  sourceOrigin?: AiSourceOrigin;
  resourceType?: string;
  resourceId?: string;
  from?: number;
  to?: number;
  limit?: number;
}

export interface AiDisclosureRepository {
  getPolicy(workspace: string): Promise<AiDisclosurePolicy | undefined>;
  putPolicy(policy: AiDisclosurePolicy): Promise<void>;

  getUserPreferences(workspace: string, userId: string): Promise<AiDisclosureUserPreferences | undefined>;
  putUserPreferences(prefs: AiDisclosureUserPreferences): Promise<void>;

  putRecord(record: AiDisclosureRecord): Promise<void>;
  getRecord(workspace: string, id: string): Promise<AiDisclosureRecord | undefined>;
  listRecords(workspace: string, filter?: AiDisclosureAuditFilter): Promise<AiDisclosureRecord[]>;
  listRecordsForResources(workspace: string, resourceType: string, resourceIds: readonly string[]): Promise<AiDisclosureRecord[]>;
  markRecordsHumanEdited(workspace: string, resourceType: string, resourceId: string, updatedAt: number): Promise<number>;

  putTextMark(workspace: string, mark: AiTextMark, timestamps: { createdAt: number; updatedAt: number }): Promise<void>;
  listTextMarks(workspace: string, fileId: string): Promise<AiTextMark[]>;
  markTextMarksHumanEdited(workspace: string, fileId: string, blockKey: string | undefined, editedAtIso: string, updatedAt: number): Promise<AiTextMark[]>;
  atomically<T>(work: (repository: AiDisclosureRepository) => Promise<T>): Promise<T>;
}

export const AI_DISCLOSURE_REPOSITORY = token<AiDisclosureRepository>(
  "models.ai-disclosure.repository",
  "AI disclosure policies, privacy-safe provenance audit records, own-view preferences, and editor text marks",
);

export function memoryAiDisclosure(): AiDisclosureRepository {
  const policies = new Map<string, AiDisclosurePolicy>();
  const userPrefs = new Map<string, AiDisclosureUserPreferences>();
  const records = new Map<string, AiDisclosureRecord>();
  const textMarks = new Map<string, { workspace: string; mark: AiTextMark; createdAt: number; updatedAt: number }>();

  const prefKey = (workspace: string, userId: string) => `${workspace}\0${userId}`;
  const recKey = (workspace: string, id: string) => `${workspace}\0${id}`;
  const markKey = (workspace: string, id: string) => `${workspace}\0${id}`;

  const store: AiDisclosureRepository = {
    async getPolicy(workspace) {
      const found = policies.get(workspace);
      return found ? { ...found, styles: normalizeStyles(found.styles) } : undefined;
    },
    async putPolicy(policy) {
      policies.set(policy.workspace, { ...policy, styles: normalizeStyles(policy.styles) });
    },

    async getUserPreferences(workspace, userId) {
      const found = userPrefs.get(prefKey(workspace, userId));
      return found ? { ...found } : undefined;
    },
    async putUserPreferences(prefs) {
      userPrefs.set(prefKey(prefs.workspace, prefs.userId), { ...prefs });
    },

    async putRecord(record) {
      records.set(recKey(record.workspace, record.id), {
        ...record,
        standards: [...record.standards],
        ...(record.details ? { details: structuredClone(record.details) } : {}),
      });
    },
    async getRecord(workspace, id) {
      const found = records.get(recKey(workspace, id));
      return found ? { ...found, standards: [...found.standards], ...(found.details ? { details: structuredClone(found.details) } : {}) } : undefined;
    },
    async listRecords(workspace, filter = {}) {
      const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
      return [...records.values()]
        .filter((row) => row.workspace === workspace
          && (!filter.modelUse || row.modelUse === filter.modelUse)
          && (!filter.contentKind || row.contentKind === filter.contentKind)
          && (!filter.sourceOrigin || row.sourceOrigin === filter.sourceOrigin)
          && (!filter.resourceType || row.resourceType === filter.resourceType)
          && (!filter.resourceId || row.resourceId === filter.resourceId)
          && (filter.from === undefined || row.createdAt >= filter.from)
          && (filter.to === undefined || row.createdAt <= filter.to))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((row) => ({ ...row, standards: [...row.standards], ...(row.details ? { details: structuredClone(row.details) } : {}) }));
    },
    async listRecordsForResources(workspace, resourceType, resourceIds) {
      if (!resourceIds.length) return [];
      const wanted = new Set(resourceIds);
      return [...records.values()]
        .filter((row) => row.workspace === workspace && row.resourceType === resourceType && wanted.has(row.resourceId))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map((row) => ({ ...row, standards: [...row.standards], ...(row.details ? { details: structuredClone(row.details) } : {}) }));
    },
    async markRecordsHumanEdited(workspace, resourceType, resourceId, updatedAt) {
      let count = 0;
      for (const row of records.values()) {
        if (row.workspace === workspace && row.resourceType === resourceType && row.resourceId === resourceId && !row.humanEdited) {
          row.humanEdited = true;
          row.updatedAt = updatedAt;
          count++;
        }
      }
      return count;
    },

    async putTextMark(workspace, mark, timestamps) {
      textMarks.set(markKey(workspace, mark.id), { workspace, mark: { ...mark }, ...timestamps });
    },
    async listTextMarks(workspace, fileId) {
      return [...textMarks.values()]
        .filter((entry) => entry.workspace === workspace && entry.mark.fileId === fileId)
        .sort((a, b) => b.createdAt - a.createdAt || a.mark.id.localeCompare(b.mark.id))
        .map((entry) => ({ ...entry.mark }));
    },
    async markTextMarksHumanEdited(workspace, fileId, blockKey, editedAtIso, updatedAt) {
      const updated: AiTextMark[] = [];
      for (const entry of textMarks.values()) {
        if (entry.workspace !== workspace || entry.mark.fileId !== fileId) continue;
        if (blockKey !== undefined && entry.mark.blockKey !== blockKey) continue;
        if (!entry.mark.humanEdited) {
          entry.mark = { ...entry.mark, humanEdited: true, humanEditedAt: editedAtIso };
          entry.updatedAt = updatedAt;
        }
        updated.push({ ...entry.mark });
      }
      return updated.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt) || a.id.localeCompare(b.id));
    },
    async atomically(work) {
      return work(store);
    },
  };
  return store;
}

export { defaultDisclosurePolicy };
