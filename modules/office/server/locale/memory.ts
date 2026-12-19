import type { HiddenStarter } from "@open-workspace/core/document-management";
import type { AiCellProvenanceRecord, DocumentLocaleRecord, DocumentReviewRecord, ExportRecord, LibraryTypeRecord, OfficeRepository, OrgTemplateRecord, SpokenDocumentRecord, WorktreeRecord } from "./repository.ts";

/** The Office repository in memory, for tests of what is built on it. */
export function memoryOffice(): OfficeRepository {
  const locales = new Map<string, DocumentLocaleRecord>();
  const exports = new Map<string, ExportRecord>();
  const reviews = new Map<string, DocumentReviewRecord>();
  const worktrees = new Map<string, WorktreeRecord>();
  const spoken = new Map<string, SpokenDocumentRecord>();
  const provenance = new Map<string, AiCellProvenanceRecord>();
  const hidden = new Map<string, { workspace: string; starter: HiddenStarter }>();
  const types = new Map<string, LibraryTypeRecord>();
  const shared = (entry: OrgTemplateRecord) => entry.typeId && types.get(entry.typeId)?.scope === "deployment";
  const templates = new Map<string, OrgTemplateRecord>();
  const key = (workspace: string, id: string) => `${workspace}\u0000${id}`;
  const copy = <T>(value: T): T => structuredClone(value);
  const repository: OfficeRepository = {
    async locale(workspace, file) { const found = locales.get(key(workspace, file)); return found && copy(found); },
    async fixLocale(record) {
      const at = key(record.workspace, record.file);
      if (!locales.has(at)) locales.set(at, copy(record));
      return copy(locales.get(at)!);
    },
    async updateLocale(record, expectedVersion) {
      const at = key(record.workspace, record.file);
      const kept = locales.get(at);
      if (kept?.version !== expectedVersion) return false;
      // As in the databases, an update changes the settings and their version; what an import kept stays.
      const { contentLanguage, calculationLocale, calculationTimeZone, version, updatedAt, updatedBy } = record;
      locales.set(at, { ...kept, contentLanguage, calculationLocale, calculationTimeZone, version, updatedAt, updatedBy });
      return true;
    },
    async export(workspace, id) { const found = exports.get(key(workspace, id)); return found && copy(found); },
    async exportOf(workspace, file) { const found = [...exports.values()].find((entry) => entry.workspace === workspace && entry.file === file); return found && copy(found); },
    async fixExport(record) {
      const at = key(record.workspace, record.id);
      if (!exports.has(at)) exports.set(at, copy(record));
      return copy(exports.get(at)!);
    },
    async exported(workspace, id, file) { const found = exports.get(key(workspace, id)); if (found) found.file = file; },
    async review(workspace, file) { const found = reviews.get(key(workspace, file)); return found && copy(found); },
    async saveReview(record, expectedVersion) {
      const at = key(record.workspace, record.file);
      if ((reviews.get(at)?.version ?? 0) !== expectedVersion) return false;
      reviews.set(at, copy(record));
      return true;
    },
    async worktree(workspace, id) { const found = worktrees.get(key(workspace, id)); return found && copy(found); },
    async worktrees(workspace, file) {
      return [...worktrees.values()].filter((entry) => entry.workspace === workspace && entry.file === file)
        .sort((left, right) => right.written.at - left.written.at || right.id.localeCompare(left.id)).map(copy);
    },
    async listAllWorktrees(workspace, states) {
      return [...worktrees.values()]
        .filter((entry) => entry.workspace === workspace && (!states || states.length === 0 || states.includes(entry.state)))
        .sort((left, right) => left.written.at - right.written.at || left.id.localeCompare(right.id))
        .map(copy);
    },
    async listWorktreeWorkspaces(states) {
      const seen = new Set<string>();
      for (const entry of worktrees.values()) {
        if (!states || states.length === 0 || states.includes(entry.state)) seen.add(entry.workspace);
      }
      return [...seen].sort();
    },
    async openWorktree(workspace, file, author, scope) {
      const found = [...worktrees.values()].find((entry) => entry.workspace === workspace && entry.file === file && entry.author === author && entry.scope === scope && entry.state === "written");
      return found && copy(found);
    },
    async addWorktree(record) { worktrees.set(key(record.workspace, record.id), copy(record)); },
    async moveWorktree(record, from) {
      const at = key(record.workspace, record.id);
      const kept = worktrees.get(at);
      if (!kept || !from.includes(kept.state)) return false;
      worktrees.set(at, copy(record));
      return true;
    },
    async saveSpokenDocument(record) {
      const at = key(record.workspace, record.id);
      if (!spoken.has(at)) spoken.set(at, copy(record));
      return copy(spoken.get(at)!);
    },
    async latestSpokenDocument(workspace, source) {
      const found = [...spoken.values()]
        .filter((entry) => entry.workspace === workspace && entry.source === source)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))[0];
      return found && copy(found);
    },
    async spokenDocument(workspace, id) {
      const found = spoken.get(key(workspace, id));
      return found && copy(found);
    },
    async saveAiProvenance(record) {
      const at = key(record.workspace, record.id);
      if (!provenance.has(at)) provenance.set(at, copy(record));
      return copy(provenance.get(at)!);
    },
    async listAiProvenance(workspace, file, limit = 50) {
      return [...provenance.values()]
        .filter((entry) => entry.workspace === workspace && entry.file === file)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))
        .slice(0, limit)
        .map(copy);
    },
    async hiddenStarters(workspace) {
      return [...hidden.values()].filter(row => row.workspace === workspace || row.starter.scope === "deployment").map(row => copy(row.starter));
    },
    async setStarterHidden(workspace, starter, hide) {
      const at = JSON.stringify([starter.scope === "deployment" ? "" : workspace, starter.kind, starter.id, starter.scope, starter.departmentId]);
      if (!hide) return hidden.delete(at);
      if (hidden.has(at)) return false;
      hidden.set(at, { workspace, starter: copy(starter) });
      return true;
    },
    async templateTypes(workspace) {
      return [...types.values()].filter(type => type.workspace === workspace || type.scope === "deployment").map(copy);
    },
    async createTemplateType(record) {
      if (types.has(record.id)) throw new Error("A template type with this id already exists.");
      types.set(record.id, copy(record));
    },
    async updateTemplateType(record, expectedVersion) {
      const kept = types.get(record.id);
      if (!kept || kept.workspace !== record.workspace || kept.version !== expectedVersion) return false;
      types.set(record.id, { ...kept, name: record.name, position: record.position, archived: record.archived, version: record.version });
      return true;
    },
    async orgTemplates(workspace, filter = {}) {
      return [...templates.values()]
        .filter((entry) => (entry.workspace === workspace || (filter.includeDeployment && shared(entry)))
          && (!filter.id || entry.id === filter.id) && (!filter.kind || entry.kind === filter.kind)
          && (filter.includeArchived || entry.status === "published"))
        .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
        .map(({ snapshot: _snapshot, ...entry }) => copy(entry));
    },
    async orgTemplate(workspace, id, includeDeployment) {
      const local = templates.get(key(workspace, id));
      if (local) return copy(local);
      if (!includeDeployment) return undefined;
      const found = [...templates.values()].find(entry => entry.id === id && shared(entry));
      return found && copy(found);
    },
    async createOrgTemplate(record) {
      const at = key(record.workspace, record.id);
      if (templates.has(at)) throw new Error("An organization template with this id already exists.");
      templates.set(at, copy(record));
    },
    async updateOrgTemplate(record, expectedVersion) {
      const at = key(record.workspace, record.id);
      const kept = templates.get(at);
      if (!kept || kept.version !== expectedVersion) return false;
      templates.set(at, copy(record));
      return true;
    },
    async deleteOrgTemplate(workspace, id, expectedVersion) {
      const at = key(workspace, id);
      return templates.get(at)?.version === expectedVersion && templates.delete(at);
    },
    atomically: (change) => change(repository),
  };
  return repository;
}
