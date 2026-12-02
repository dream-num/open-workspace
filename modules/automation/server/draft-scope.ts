import { onCalendarOffset, withCalendarOffset, type CalendarOffset } from "@open-workspace/automation-contracts/calendar";
import { sheetWatch, withSheetWatch } from "@open-workspace/automation-contracts/sheet-ranges";
import type { FlowDocument } from "@open-workspace/automation-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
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
export async function resolveDraftScope(registry: Pick<CapabilityRegistry, "execute">, context: ExecutionContext, definition: FlowDocument) {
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
    if (offset?.calendar && (filter.subject === undefined || typeof filter.subject === "string")) {
      const calendars = await read<(Named & { access: string })[]>("calendar.calendar.list", {});
      const calendar = uniqueId(calendars?.filter(entry => entry.access !== "freeBusy") ?? [], offset.calendar) ?? "";
      return withCalendarOffset(definition, { ...offset, calendar }, filter.subject);
    }
  }
  return definition;
}
