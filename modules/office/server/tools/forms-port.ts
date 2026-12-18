import { BaseFieldType, createDefaultBaseTableSnapshot, getBasesEmptySnapshot, type BaseCellValue, type IBaseSnapshot } from "@univerjs/core";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, type WorkspaceFile } from "@open-workspace/core/files";
import { callerOf, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type {
  BaseFieldKind,
  BaseRecordLocks,
  BaseSchemaSyncResult,
  DesiredBaseField,
  LinkedSheetSyncRequest,
  OfficeFormsPort,
  ScopedBaseRecordDelete,
  ScopedBaseRecordWrite,
} from "@open-workspace/server-core/office-tables";
import type { Collaboration } from "../collaboration.ts";
import { fieldView, openBase, previewOf as basePreview, writeRecords, type Table } from "./bases.ts";
import { kinds } from "./define.ts";
import { officeEvents } from "./events.ts";
import { keepResources, withUnitTurn, withUniver } from "./headless.ts";
import { ofUnit, onLatest, recorded, visibleFile } from "./session.ts";
import { openWorkbook, previewOf as sheetPreview, writeRows } from "./sheets.ts";

/*
 * Implementation of `OFFICE_FORMS_PORT` (BP56):
 * - Maps form questions 1:1 to Univer Bases fields (`syncBaseFields`)
 * - Performs scoped write-only record append/update (`writeRecordScoped`) on behalf of the form owner so
 *   respondents NEVER gain read permission on the bound smart table
 * - Locks submitted response records read-only using Univer Bases record permissions (`record.getPermission().setReadOnly()`)
 *   and persists `OPEN_WORKSPACE_BASE_RECORD_LOCKS` resource metadata on the Base snapshot so subsequent
 *   `office.base.write` calls refuse edits/deletes on locked records while keeping reads untouched
 * - Syncs linked Drive spreadsheets (`syncLinkedSheet`) in step with form responses
 */

export const RECORD_LOCKS_RESOURCE = "OPEN_WORKSPACE_BASE_RECORD_LOCKS";

export type LockedRecordsMap = Record<string, string[]>;

const OPTION_COLORS = ["blue", "green", "orange", "purple", "red", "yellow", "cyan", "pink", "gray"];

const BASE_TYPE_MAP: Record<BaseFieldKind, BaseFieldType> = {
  text: BaseFieldType.Text,
  number: BaseFieldType.Number,
  currency: BaseFieldType.Currency,
  progress: BaseFieldType.Progress,
  rating: BaseFieldType.Rating,
  checkbox: BaseFieldType.Checkbox,
  date: BaseFieldType.Date,
  singleSelect: BaseFieldType.SingleSelect,
  multiSelect: BaseFieldType.MultiSelect,
  link: BaseFieldType.Link,
  email: BaseFieldType.Email,
  phone: BaseFieldType.Phone,
};

/** Drive can hold an empty file without content. Keep its primary field stable until the first save. */
function initialFormBase(fileId: string, snapshot: unknown): IBaseSnapshot {
  if (snapshot) return snapshot as IBaseSnapshot;
  const base = getBasesEmptySnapshot(fileId);
  const id = base.tableOrder[0];
  base.tables[id] = createDefaultBaseTableSnapshot({ id, name: base.tables[id].name, primaryFieldId: "field-1" });
  return base;
}

/** Never fall back to another table or a same-named column after a concurrent schema change. */
function checkLinkedFields(table: Table | null | undefined, tableId: string | undefined, linked: DesiredBaseField[]) {
  const changed = () => new WorkspaceError("conflict", "A linked field has changed. The form editor needs to select it again.", {
    detail: { reason: "linked_field_changed" },
  });
  if (!table || table.getId() !== tableId) throw changed();
  for (const item of linked) {
    const field = item.fieldId && table.getFieldById(item.fieldId);
    if (!field || field.getType() !== BASE_TYPE_MAP[item.type]) throw changed();
    if (!item.options?.length) continue;
    const labels = new Set(fieldView(table, field).options);
    if (!item.options.every((label) => labels.has(label))) throw changed();
  }
}

/** Reads persisted record-lock IDs from a Base snapshot's resources (never restricts reading). */
export function readLockedRecords(snapshot: unknown): LockedRecordsMap {
  const resources = (snapshot as { resources?: { name: string; data: string }[] } | undefined)?.resources;
  if (!Array.isArray(resources)) return {};
  const entry = resources.find((item) => item.name === RECORD_LOCKS_RESOURCE);
  if (!entry?.data) return {};
  try {
    const parsed = JSON.parse(entry.data) as Record<string, unknown>;
    const out: LockedRecordsMap = {};
    for (const [tableId, ids] of Object.entries(parsed)) {
      if (Array.isArray(ids)) out[tableId] = ids.filter((id): id is string => typeof id === "string");
    }
    return out;
  } catch {
    return {};
  }
}

/** Attaches updated `OPEN_WORKSPACE_BASE_RECORD_LOCKS` resource to a Base snapshot. */
export function withLockedRecords<S extends { resources?: { name: string; data: string }[] }>(snapshot: S, locks: LockedRecordsMap): S {
  const rest = (snapshot.resources ?? []).filter((entry) => entry.name !== RECORD_LOCKS_RESOURCE);
  const cleaned = Object.fromEntries(Object.entries(locks).filter(([, ids]) => ids.length > 0));
  if (!Object.keys(cleaned).length) return { ...snapshot, resources: rest };
  return { ...snapshot, resources: [...rest, { name: RECORD_LOCKS_RESOURCE, data: JSON.stringify(cleaned) }] };
}

/** Returns any locked record IDs targeted by an `office.base.write` call. */
export function findLockedTargetRecords(
  snapshot: unknown,
  tableId: string,
  records: { id?: string }[] = [],
  remove: string[] = [],
): string[] {
  const locks = readLockedRecords(snapshot)[tableId];
  if (!locks?.length) return [];
  const locked = new Set(locks);
  const touched = [
    ...records.map((r) => r.id).filter((id): id is string => typeof id === "string"),
    ...remove,
  ];
  return touched.filter((id) => locked.has(id));
}

const MAX_AUTO_SELECT_OPTIONS = 250;

function ownerContextOf(workspace: string, ownerId: string, source: ExecutionContext): ExecutionContext {
  return {
    workspace,
    actor: { id: ownerId, name: ownerId, kind: "person" },
    role: "member",
    scopes: ["read", "write"],
    channel: source.channel,
    requestId: source.requestId,
    ...(source.correlationId ? { correlationId: source.correlationId } : {}),
    ...(source.causationId ? { causationId: source.causationId } : {}),
  };
}

const EPOCH = Date.UTC(1899, 11, 30);
const DAY = 86_400_000;

function toBaseCellValue(
  field: { getType(): string; getConfig(): Record<string, unknown> },
  value: unknown,
): BaseCellValue {
  if (value === null || value === undefined || value === "") return null;
  const type = field.getType();
  const options = ((field.getConfig() as { options?: ({ id: string; name: string } | string)[] }).options ?? [])
    .map((o) => typeof o === "string" ? { id: o, name: o } : o);
  const resolveOption = (given: unknown): string | null => {
    const text = String(given).trim();
    if (!text) return null;
    const found = options.find((o) => o.name === text)
      ?? options.find((o) => o.id === text || o.name.toLowerCase() === text.toLowerCase());
    return found ? found.id : text;
  };
  switch (type) {
    case BaseFieldType.Number:
    case BaseFieldType.Currency:
    case BaseFieldType.Progress:
    case BaseFieldType.Rating: {
      if (typeof value === "object" && value !== null && "amount" in value) {
        const amt = Number((value as { amount: unknown }).amount);
        return Number.isFinite(amt) ? amt : null;
      }
      const n = typeof value === "number" ? value : Number(String(value).trim());
      return Number.isFinite(n) ? n : null;
    }
    case BaseFieldType.Checkbox:
      return Boolean(value);
    case BaseFieldType.Date: {
      if (typeof value === "number") return value;
      const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(String(value).trim());
      if (!m) return null;
      const [, y, mo, d, h = "0", mi = "0", s = "0"] = m;
      return (Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) - EPOCH) / DAY;
    }
    case BaseFieldType.SingleSelect:
      return resolveOption(value);
    case BaseFieldType.MultiSelect: {
      const list = Array.isArray(value) ? value : [value];
      const ids = list.map(resolveOption).filter((id): id is string => Boolean(id));
      return ids as unknown as BaseCellValue;
    }
    case BaseFieldType.Link:
      if (typeof value === "object" && value !== null && "url" in value) return value as unknown as BaseCellValue;
      return { text: String(value), url: String(value) } as unknown as BaseCellValue;
    default:
      if (typeof value === "object") return JSON.stringify(value);
      return String(value);
  }
}

export function createOfficeFormsPort(options: {
  documents: Documents;
  collaboration: Collaboration | undefined;
  events: Events | undefined;
  license: string;
  baseRecordLocks?: () => BaseRecordLocks | undefined;
}): OfficeFormsPort {
  const { documents, collaboration, events, license, baseRecordLocks } = options;

  async function authoritativeLockedSet(workspace: string, baseFileId: string, tableId: string, snapshot: unknown): Promise<Set<string>> {
    const snapIds = readLockedRecords(snapshot)[tableId] ?? [];
    const dbIds = await baseRecordLocks?.()?.lockedRecordIds(workspace, baseFileId, tableId) ?? [];
    return new Set([...snapIds, ...dbIds]);
  }

  async function readSnapshot(caller: Caller, fileId: string): Promise<{ snapshot: unknown; revision: number }> {
    if (collaboration) {
      try {
        return await collaboration.read(caller, fileId);
      } catch {
        // Fallback to Drive snapshot when collaboration session has not initialized this unit yet.
      }
    }
    return documents.read(caller, fileId);
  }

  async function saveSnapshot(
    caller: Caller,
    file: WorkspaceFile,
    snapshot: object,
    preview: string,
    revision: number,
    capability: string,
    context?: ExecutionContext,
  ): Promise<void> {
    const saved = await documents.save(caller, file.id, { snapshot, preview }, revision, async (entry) => {
      if (context && events) {
        await events.publish(context, officeEvents.changed.type, {
          id: entry.id,
          kind: entry.kind,
          capability,
          revision: contentRevision(entry),
        }, { subject: entry.id });
      }
    });
    // Keep collaboration snapshot in sync if collaboration is active and unit was already opened.
    void saved;
  }

  function optionEntries(names: string[], existing: { id: string; name: string; color?: string }[]) {
    const deduped = names.map((n) => n.trim()).filter(Boolean)
      .filter((n, idx, arr) => arr.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === idx);
    const merged = [...existing];
    for (const label of deduped) {
      if (merged.some((o) => o.name.toLowerCase() === label.toLowerCase())) continue;
      merged.push({
        id: `opt-${Math.random().toString(36).slice(2, 10)}`,
        name: label,
        color: OPTION_COLORS[merged.length % OPTION_COLORS.length],
      });
    }
    return merged;
  }

  function sanitizeFieldName(name: string, existingNames: Set<string>): string {
    const base = name.trim().replace(/[\r\n\t]+/g, " ").slice(0, 80) || "Question";
    if (!existingNames.has(base.toLowerCase())) {
      existingNames.add(base.toLowerCase());
      return base;
    }
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base.slice(0, 74)} (${i})`;
      if (!existingNames.has(candidate.toLowerCase())) {
        existingNames.add(candidate.toLowerCase());
        return candidate;
      }
    }
    return `${base.slice(0, 70)} ${Date.now()}`;
  }

  return {
    async readBaseSchema(caller, baseFileId, tableId) {
      const context = caller.context;
      const file = context
        ? await visibleFile(documents, context, baseFileId)
        : await documents.find(caller, baseFileId);
      if (!file) throw new WorkspaceError("not_found", "Bound smart table not found or inaccessible.");
      if (file.kind !== "base") throw new WorkspaceError("invalid_input", `${file.name} is a ${file.kind} file; forms bind to smart tables (base).`);
      const { snapshot } = await readSnapshot(caller, file.id);
      return withUniver(license, { id: file.id, type: kinds.base }, (_api) => {
        const base = openBase(_api, file.id, file.name, initialFormBase(file.id, snapshot));
        const tables = base.getTables();
        const table = tableId ? base.getTableById(tableId) : tables[0];
        if (!table) throw new WorkspaceError("not_found", "The selected table is unavailable.");
        return {
          name: file.name,
          tables: tables.map((entry) => ({ id: entry.getId(), name: entry.getName() })),
          tableId: table.getId(), tableName: table.getName(),
          fields: table.getFields().map((field) => fieldView(table, field)),
        };
      });
    },

    async syncBaseFields(caller, baseFileId, tableId, desired, mappedFieldsOnly): Promise<BaseSchemaSyncResult> {
      const file = await documents.find(caller, baseFileId);
      if (!file) throw new WorkspaceError("not_found", "Bound smart table not found.");
      if (file.kind !== "base") throw new WorkspaceError("invalid_input", `${file.name} is not a smart table (base).`);
      if (!await documents.allowed(caller, file.id, "edit")) {
        throw new WorkspaceError("forbidden", "Editing a form requires edit permission on its bound smart table.");
      }
      const runSync = async (
        api: Parameters<typeof openBase>[0],
        before: unknown,
        revision: number,
        useCollab: boolean,
      ): Promise<BaseSchemaSyncResult> => {
        const initial = initialFormBase(file.id, before);
        const base = openBase(api, file.id, file.name, initial);
        const applyWork = () => {
          let table = tableId ? (base.getTableById(tableId) ?? base.getTableByName(tableId)) : base.getTables()[0];
          const linked = desired.filter((item) => item.linkedField);
          if (mappedFieldsOnly) checkLinkedFields(table, tableId, linked);
          if (!table) table = base.insertTable("Responses");

          const fieldIds: Record<string, string> = {};
          const usedFieldIds = new Set(desired.map((item) => item.fieldId).filter(Boolean));
          const existingNames = new Set(table.getFields().map((f) => f.getName().toLowerCase()));

          for (const item of desired) {
            if (item.linkedField && item.fieldId) {
              fieldIds[item.questionId] = item.fieldId;
              continue;
            }
            let field = item.fieldId ? table.getFieldById(item.fieldId) : undefined;
            if (!field && !mappedFieldsOnly) {
              const byName = table.getFields().find(
                (f) => !usedFieldIds.has(f.getId()) && f.getName().toLowerCase() === item.name.trim().toLowerCase(),
              );
              if (byName) field = byName;
            }
            if (field) {
              usedFieldIds.add(field.getId());
              const wantedName = item.name.trim().slice(0, 80);
              if (wantedName && field.getName() !== wantedName && !table.getFields().some((f) => f.getId() !== field!.getId() && f.getName().toLowerCase() === wantedName.toLowerCase())) {
                try {
                  existingNames.delete(field.getName().toLowerCase());
                  field.setName(wantedName);
                  existingNames.add(wantedName.toLowerCase());
                } catch { /* keep existing valid name if SDK rejects rename */ }
              }
              const desiredType = BASE_TYPE_MAP[item.type] ?? BaseFieldType.Text;
              const isDesiredSelect = desiredType === BaseFieldType.SingleSelect || desiredType === BaseFieldType.MultiSelect;
              if (field.getType() !== desiredType && field.getId() !== table.getPrimaryFieldId()) {
                try {
                  const nextConfig = isDesiredSelect
                    ? { options: optionEntries(item.options ?? [], []).slice(0, MAX_AUTO_SELECT_OPTIONS) }
                    : undefined;
                  field.changeType(desiredType as Exclude<BaseFieldType, BaseFieldType.Formula>, nextConfig);
                } catch { /* keep existing compatible field type if SDK refuses conversion */ }
              }
              if ((field.getType() === BaseFieldType.SingleSelect || field.getType() === BaseFieldType.MultiSelect) && item.options?.length) {
                const currentOpts = ((field.getConfig() as { options?: ({ id: string; name: string; color?: string } | string)[] }).options ?? [])
                  .map((o) => typeof o === "string" ? { id: o, name: o } : o);
                const merged = optionEntries(item.options, currentOpts).slice(0, MAX_AUTO_SELECT_OPTIONS);
                field.setConfig({ ...field.getConfig(), options: merged });
              }
              fieldIds[item.questionId] = field.getId();
              continue;
            }
            const fieldType = BASE_TYPE_MAP[item.type] ?? BaseFieldType.Text;
            const uniqueName = sanitizeFieldName(item.name, existingNames);
            const isSelect = fieldType === BaseFieldType.SingleSelect || fieldType === BaseFieldType.MultiSelect;
            const added = table.addField(
              uniqueName,
              fieldType as BaseFieldType.Text,
              isSelect ? { field: { config: { options: optionEntries(item.options ?? [], []).slice(0, MAX_AUTO_SELECT_OPTIONS) } } } : {},
            );
            usedFieldIds.add(added.getId());
            fieldIds[item.questionId] = added.getId();
          }

          const fields = table.getFields().map((field) => fieldView(table, field));
          return { tableId: table.getId(), tableName: table.getName(), fieldIds, fields };
        };

        if (useCollab && collaboration) {
          const { result, mutations } = await recorded(api, applyWork);
          const changes = ofUnit(mutations, file.id);
          if (changes.length) {
            await collaboration.submit(caller, file.id, changes, revision, { capability: "office.base.reshape", kind: file.kind });
          }
          return result;
        }
        const result = applyWork();
        if (before && desired.length && desired.every((item) => item.linkedField)) return result;
        const savedSnap = keepResources(base.save(), before);
        await saveSnapshot(caller, file, savedSnap, basePreview(base), revision, "office.base.reshape", caller.context);
        return result;
      };

      if (collaboration) {
        return withUniver(license, { id: file.id, type: kinds.base }, async (api) => {
          const { snapshot: before, revision } = await collaboration.read(caller, file.id);
          return runSync(api, before, revision, true);
        });
      }
      return onLatest(() => withUniver(license, { id: file.id, type: kinds.base }, async (api) => {
        const { snapshot: before, revision } = await documents.read(caller, file.id);
        return runSync(api, before, revision, false);
      }));
    },

    async writeRecordScoped(input: ScopedBaseRecordWrite) {
      const ownerCtx = ownerContextOf(input.workspace, input.ownerId, input.context);
      const ownerCaller = callerOf(ownerCtx);
      const file = await documents.find(ownerCaller, input.baseFileId);
      if (!file || file.kind !== "base") {
        throw new WorkspaceError("not_found", "Bound smart table for this form is unavailable.");
      }

      const runWrite = async (
        api: Parameters<typeof openBase>[0],
        before: unknown,
      ) => {
        const base = openBase(api, file.id, file.name, before);
        const table = base.getTableById(input.tableId) ?? base.getTableByName(input.tableId) ?? base.getTables()[0];
        if (!table) throw new WorkspaceError("not_found", "Bound smart table has no target table.");
        const linked = input.linkedFields ?? [];
        if (input.linkedFields) checkLinkedFields(table, input.tableId, linked);
        const linkedIds = new Set(linked.map((field) => field.fieldId));

        if (input.recordId) {
          const lockedSet = await authoritativeLockedSet(input.workspace, file.id, table.getId(), before);
          if (lockedSet.has(input.recordId)) {
            throw new WorkspaceError("forbidden", "This response record is locked read-only and cannot be edited.");
          }
        }

        const applyWork = () => {
          const cellValues: Record<string, BaseCellValue> = {};
          for (const [fieldId, raw] of Object.entries(input.valuesByFieldId)) {
            const field = table.getFieldById(fieldId);
            if (!field) continue;
            // Auto-add custom "Other" options up to MAX_AUTO_SELECT_OPTIONS to prevent unbounded schema bloat.
            if (!linkedIds.has(fieldId) && (field.getType() === BaseFieldType.SingleSelect || field.getType() === BaseFieldType.MultiSelect) && raw !== null && raw !== undefined) {
              const labels = Array.isArray(raw) ? raw.map(String) : [String(raw)];
              const existing = ((field.getConfig() as { options?: ({ id: string; name: string; color?: string } | string)[] }).options ?? [])
                .map((o) => typeof o === "string" ? { id: o, name: o } : o);
              if (existing.length < MAX_AUTO_SELECT_OPTIONS) {
                const missing = labels
                  .map((l) => l.trim().slice(0, 200))
                  .filter((l) => l && !existing.some((o) => o.id === l || o.name.toLowerCase() === l.toLowerCase()));
                if (missing.length) {
                  const merged = optionEntries(missing, existing).slice(0, MAX_AUTO_SELECT_OPTIONS);
                  field.setConfig({ ...field.getConfig(), options: merged });
                }
              }
            }
            cellValues[field.getId()] = toBaseCellValue(field, raw);
          }

          const primaryFieldId = table.getPrimaryFieldId();
          if (!input.linkedFields && primaryFieldId && !(primaryFieldId in cellValues)) {
            const primaryField = table.getFieldById(primaryFieldId);
            if (primaryField && primaryField.getType() === BaseFieldType.Text) {
              const firstSummary = Object.values(input.valuesByFieldId)
                .map((v) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : ""))
                .find((s) => s.length > 0);
              cellValues[primaryFieldId] = (firstSummary ? firstSummary.replace(/[\r\n]+/g, " ").slice(0, 80) : `Response ${new Date().toISOString().slice(0, 16).replace("T", " ")}`) as BaseCellValue;
            }
          }

          let recordId: string;
          if (input.recordId) {
            const existing = table.getRecordById(input.recordId);
            if (!existing) throw new WorkspaceError("not_found", "Response record no longer exists in the bound smart table.");
            existing.setValues(cellValues);
            recordId = existing.getId();
          } else {
            const created = table.addRecord(cellValues);
            recordId = created.getId();
          }
          return { recordId, tableName: table.getName() };
        };

        if (collaboration) {
          const { result, mutations } = await recorded(api, applyWork);
          return { result, changes: ofUnit(mutations, file.id) };
        }
        const result = applyWork();
        const savedSnap = keepResources(base.save(), before);
        return { result, savedSnap, preview: basePreview(base) };
      };

      const attempt = () => withUnitTurn(file.id, async open => {
        const { snapshot, revision } = await (collaboration ?? documents).read(ownerCaller, file.id);
        const edit = await open(license, { id: file.id, type: kinds.base }, api => runWrite(api, snapshot));
        if (edit.changes) {
          if (edit.changes.length) {
            await collaboration!.submit(ownerCaller, file.id, edit.changes, revision, { capability: "office.base.write", kind: file.kind });
          }
        } else {
          await saveSnapshot(ownerCaller, file, edit.savedSnap, edit.preview, revision, "office.base.write", ownerCtx);
        }
        return edit.result;
      });
      return collaboration ? attempt() : onLatest(attempt);
    },

    async deleteRecordScoped(input: ScopedBaseRecordDelete) {
      const ownerCtx = ownerContextOf(input.workspace, input.ownerId, input.context);
      const ownerCaller = callerOf(ownerCtx);
      const file = await documents.find(ownerCaller, input.baseFileId);
      if (!file || file.kind !== "base") return;

      const runDelete = async (
        api: Parameters<typeof openBase>[0],
        before: unknown,
        revision: number,
        useCollab: boolean,
      ) => {
        const base = openBase(api, file.id, file.name, before);
        const table = base.getTableById(input.tableId) ?? base.getTableByName(input.tableId) ?? base.getTables()[0];
        if (!table) return;
        const lockedSet = await authoritativeLockedSet(input.workspace, file.id, table.getId(), before);
        if (lockedSet.has(input.recordId)) {
          throw new WorkspaceError("forbidden", "This response record is locked read-only and cannot be deleted.");
        }
        const existing = table.getRecordById(input.recordId);
        if (!existing) return;

        if (useCollab && collaboration) {
          const { mutations } = await recorded(api, () => writeRecords(base, table.getId(), [], [input.recordId]));
          const changes = ofUnit(mutations, file.id);
          if (changes.length) {
            await collaboration.submit(ownerCaller, file.id, changes, revision, { capability: "office.base.write", kind: file.kind });
          }
          return;
        }
        writeRecords(base, table.getId(), [], [input.recordId]);
        const locks = readLockedRecords(before);
        if (locks[table.getId()]) {
          locks[table.getId()] = locks[table.getId()].filter((id) => id !== input.recordId);
        }
        const savedSnap = withLockedRecords(keepResources(base.save(), before), locks);
        await saveSnapshot(ownerCaller, file, savedSnap, basePreview(base), revision, "office.base.write", ownerCtx);
      };

      if (collaboration) {
        await withUniver(license, { id: file.id, type: kinds.base }, async (api) => {
          const { snapshot: before, revision } = await collaboration.read(ownerCaller, file.id);
          await runDelete(api, before, revision, true);
        });
        return;
      }
      await onLatest(() => withUniver(license, { id: file.id, type: kinds.base }, async (api) => {
        const { snapshot: before, revision } = await documents.read(ownerCaller, file.id);
        await runDelete(api, before, revision, false);
      }));
    },

    async setRecordsReadOnly(caller, baseFileId, tableId, recordIds, readOnly) {
      if (!recordIds.length) return { updated: 0, lockedIds: [] };
      const file = await documents.find(caller, baseFileId);
      if (!file || file.kind !== "base") {
        throw new WorkspaceError("not_found", "Bound smart table not found.");
      }
      if (!await documents.allowed(caller, file.id, "edit")) {
        throw new WorkspaceError("forbidden", "Locking response records requires edit permission on the bound smart table.");
      }

      const runLock = async (
        api: Parameters<typeof openBase>[0],
        before: unknown,
        revision: number,
        useCollab: boolean,
      ) => {
        const base = openBase(api, file.id, file.name, before);
        const table = base.getTableById(tableId) ?? base.getTableByName(tableId) ?? base.getTables()[0];
        if (!table) throw new WorkspaceError("not_found", "Bound table not found.");

        const locks = readLockedRecords(before);
        const currentSet = new Set(locks[table.getId()] ?? []);
        let updated = 0;

        const applyPerms = async () => {
          for (const recId of recordIds) {
            const rec = table.getRecordById(recId);
            if (!rec) continue;
            try {
              const perm = rec.getPermission();
              if (readOnly) await perm.setReadOnly();
              else await perm.setEditable(true);
            } catch {
              // Headless environments without remote Authz enforce locks via BASE_RECORD_LOCKS & snapshot metadata.
            }
            if (readOnly) {
              if (!currentSet.has(recId)) updated += 1;
              currentSet.add(recId);
            } else {
              if (currentSet.delete(recId)) updated += 1;
            }
          }
        };

        if (useCollab && collaboration) {
          const { mutations } = await recorded(api, applyPerms);
          const changes = ofUnit(mutations, file.id);
          if (changes.length) {
            await collaboration.submit(caller, file.id, changes, revision, { capability: "office.base.write", kind: file.kind });
          }
          return { updated, lockedIds: [...currentSet] };
        }
        await applyPerms();
        locks[table.getId()] = [...currentSet];
        const savedSnap = withLockedRecords(keepResources(base.save(), before), locks);
        await saveSnapshot(caller, file, savedSnap, basePreview(base), revision, "office.base.write", caller.context);
        return { updated, lockedIds: locks[table.getId()] };
      };

      if (collaboration) {
        return withUniver(license, { id: file.id, type: kinds.base }, async (api) => {
          const { snapshot: before, revision } = await collaboration.read(caller, file.id);
          return runLock(api, before, revision, true);
        });
      }
      return onLatest(() => withUniver(license, { id: file.id, type: kinds.base }, async (api) => {
        const { snapshot: before, revision } = await documents.read(caller, file.id);
        return runLock(api, before, revision, false);
      }));
    },

    async syncLinkedSheet(input: LinkedSheetSyncRequest) {
      const ownerCtx = ownerContextOf(input.workspace, input.ownerId, input.context);
      const ownerCaller = callerOf(ownerCtx);
      const file = await documents.find(ownerCaller, input.sheetFileId);
      if (!file || file.kind !== "sheet") {
        throw new WorkspaceError("not_found", "Linked spreadsheet not found.");
      }

      const runSheet = async (api: Parameters<typeof openWorkbook>[0], before: unknown) => {
        const workbook = openWorkbook(api, file.id, file.name, before);
        const allRows: (string | number | boolean | null)[][] = [input.headers, ...input.rows];
        const desired = input.sheetName ?? "Form Responses";
        const applyWork = async () => {
          let targetSheet = workbook.getSheetByName(desired) ?? workbook.getSheets()[0];
          if (!targetSheet) {
            targetSheet = workbook.create(desired, Math.max(100, allRows.length + 20), Math.max(26, input.headers.length + 4));
          }
          await writeRows(api, workbook, targetSheet.getSheetName(), "A1", allRows);
          return { rowCount: input.rows.length };
        };
        if (collaboration) {
          const { result, mutations } = await recorded(api, applyWork);
          return { result, changes: ofUnit(mutations, file.id) };
        }
        const result = await applyWork();
        return { result, savedSnap: keepResources(workbook.save(), before), preview: sheetPreview(workbook) };
      };

      const attempt = () => withUnitTurn(file.id, async open => {
        const { snapshot, revision } = await (collaboration ?? documents).read(ownerCaller, file.id);
        const edit = await open(license, { id: file.id, type: kinds.sheet }, api => runSheet(api, snapshot));
        if (edit.changes) {
          if (edit.changes.length) {
            await collaboration!.submit(ownerCaller, file.id, edit.changes, revision, { capability: "office.sheet.write", kind: file.kind });
          }
        } else {
          await saveSnapshot(ownerCaller, file, edit.savedSnap, edit.preview, revision, "office.sheet.write", ownerCtx);
        }
        return edit.result;
      });
      return collaboration ? attempt() : onLatest(attempt);
    },
  };
}
