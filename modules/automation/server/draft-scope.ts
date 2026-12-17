import type { CatalogEntry } from "@open-workspace/core/capability";
import { isExpression } from "@open-workspace/automation-contracts/expression";
import { readFlow, walk } from "@open-workspace/automation-contracts/tree";
import { onCalendarOffset, withCalendarOffset, type CalendarOffset } from "@open-workspace/automation-contracts/calendar";
import { sheetWatch, withSheetWatch } from "@open-workspace/automation-contracts/sheet-ranges";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { clarify } from "./draft-clarification.ts";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";

interface Named { id: string; name: string }
interface Ranges { sheets: Named[]; names: (Named & { sheet: string | null })[] }

function uniqueId(entries: Named[], reference: string) {
  if (entries.some(entry => entry.id === reference)) return reference;
  const matches = entries.filter(entry => entry.name === reference);
  return matches.length === 1 ? matches[0].id : undefined;
}

/** Resolve only the references in this proposal. Product lookups use the employee's current identity. */
export async function resolveDraftScope(registry: Pick<CapabilityRegistry, "execute">, context: ExecutionContext, definition: FlowDocument, ownCalendar = false) {
  async function read<T>(id: string, input: object): Promise<T | undefined> {
    try { return await registry.execute(id, input, { ...context, idempotencyKey: undefined }) as T; }
    catch (error) {
      if (isWorkspaceError(error) && ["invalid_input", "not_found", "forbidden", "unauthenticated", "not_enabled", "not_configured", "unsupported"].includes(error.code)) return;
      throw error;
    }
  }
  const filter = definition.schedule?.on?.one?.with;
  const watch = sheetWatch(definition);
  if (filter && watch?.file) {
    let file = watch.file;
    let ranges = await read<Ranges>("office.range.list", { id: file });
    if (!ranges) {
      const page = await read<{ files: (Named & { kind: string })[]; nextCursor?: string }>("drive.file.search", { query: file, limit: 100 });
      // A truncated result may hide a second workbook with the same name. Let the person choose it.
      file = page && !page.nextCursor ? uniqueId(page.files.filter(entry => entry.kind === "sheet"), file) ?? "" : "";
      if (file) ranges = await read<Ranges>("office.range.list", { id: file });
    }
    const sheet = ranges ? uniqueId(ranges.sheets, watch.sheet) : undefined;
    const name = watch.name && ranges && sheet ? uniqueId(ranges.names.filter(entry => entry.sheet === sheet), watch.name) ?? watch.name : watch.name;
    return withSheetWatch(definition, filter.type, { ...watch, file, sheet: sheet ?? "", name });
  }
  if (filter && onCalendarOffset(definition)) {
    const offset = definition.document.metadata?.calendarOffset as Partial<CalendarOffset> | undefined;
    if (offset && (ownCalendar || offset.calendar) && (filter.subject === undefined || typeof filter.subject === "string")) {
      const calendars = await read<(Named & { access: string; primary: boolean; owner: { id: string } })[]>("calendar.calendar.list", {});
      const readable = calendars?.filter(entry => entry.access !== "freeBusy") ?? [];
      // Shared primary calendars belong to their owners. Never fall back to the first calendar or a name match.
      let calendar = "";
      if (ownCalendar) {
        const own = readable.filter(entry => entry.primary && entry.owner.id === context.actor.id);
        if (own.length === 1) calendar = own[0].id;
      } else if (offset.calendar) {
        calendar = uniqueId(readable, offset.calendar) ?? "";
      }
      return withCalendarOffset(definition, { ...offset, calendar }, filter.subject);
    }
  }
  return definition;
}

/** Only reference fields with a complete, caller-scoped directory. Do not treat titles or free text as IDs. */
const directories = [
  { calls: /^todos\.item\./, field: "list", lookup: "todos.list.list", name: "title" },
  { calls: /^calendar\.event\./, field: "calendar", lookup: "calendar.calendar.list", name: "name" },
  { calls: /^knowledge\.notebook\.get$/, field: "id", lookup: "knowledge.notebook.list", collection: "notebooks", name: "title" },
  { calls: /^contacts\.contact\.list$/, field: "labelId", lookup: "contacts.label.list", collection: "labels", name: "name" },
  { calls: /^forms\.form\.get$/, field: "id", lookup: "forms.form.list", collection: "forms", name: "title" },
];

export function draftResources(registry: Pick<CapabilityRegistry, "execute">, context: ExecutionContext, available: ReadonlyMap<string, CatalogEntry>) {
  const cache = new Map<string, unknown>();
  return async (definition: FlowDocument, description: string) => {
    const problems: string[] = [];
    for (const node of walk(readFlow(definition))) {
      if (node.kind !== "call" || !("with" in node.task) || !node.task.with) continue;
      const id = node.function.split(":")[0];
      const directory = directories.find(d => d.calls.test(id));
      if (!directory) continue;
      const { field, lookup, collection, name } = directory;
      if (!Object.hasOwn(available.get(id)?.input.properties ?? {}, field)) continue;
      const reference = node.task.with[field];
      if (typeof reference !== "string" || !reference || isExpression(reference)) continue;
      const reader = available.get(lookup);
      if (reader?.effect === "none" && !cache.has(lookup)) {
        try {
          cache.set(lookup, await registry.execute(lookup, {}, { ...context, idempotencyKey: undefined }));
        } catch (error) {
          if (!isWorkspaceError(error)) throw error;
          cache.set(lookup, undefined);
        }
      }
      const result = cache.get(lookup);
      const rows = collection ? (result as Record<string, unknown> | undefined)?.[collection] : result;
      const visible = Array.isArray(rows) ? rows.filter(row => row && typeof row.id === "string" && row.access !== "freeBusy") : [];
      const target = uniqueId(visible.map(row => ({ id: row.id, name: row[name] })), reference);
      const supplied = description.includes(reference);
      if (target && supplied) {
        node.task.with[field] = target;
      } else if (supplied) {
        // Retrying without a named target could silently broaden a read or redirect a write to a default.
        clarify("target", `Choose one accessible resource for ${node.name}.${field} by its ID or unique name.`);
      } else if (visible.some(row => row.id === target && row.primary && row.owner?.id === context.actor.id)
          && !(available.get(id)?.input.required as string[] | undefined)?.includes(field)) {
        // Omitting the field keeps the ordinary runtime default, including the current runner's own primary list.
        delete node.task.with[field];
      } else {
        problems.push(`${node.name}.${field} must reference exactly one accessible resource supplied in the request. Use the requested name or ID, a bound variable or omit an unspecified optional field. Never invent a default.`);
      }
    }
    return problems;
  };
}
