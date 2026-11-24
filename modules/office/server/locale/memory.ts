import type { DocumentLocaleRecord, ExportRecord, OfficeRepository } from "./repository.ts";

/** The Office repository in memory, for tests of what is built on it. */
export function memoryOffice(): OfficeRepository {
  const locales = new Map<string, DocumentLocaleRecord>();
  const exports = new Map<string, ExportRecord>();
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
    atomically: (change) => change(repository),
  };
  return repository;
}
