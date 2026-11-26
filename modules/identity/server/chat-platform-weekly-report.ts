import { routes } from "@open-workspace/core/api";
import type { PlatformAnswer } from "@open-workspace/core/chat-platform";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isContainer, type WorkspaceFile } from "@open-workspace/core/files";
import type { Instant, LocalizationContext } from "@open-workspace/core/localization";
import { formatters } from "@open-workspace/intl/format";
import { formatMessage, loadMessageRuntime } from "@open-workspace/intl/messages";
import { byCodeUnit } from "@open-workspace/intl/text";
import { addDays, dateOf, epochMilliseconds, weekDayOf, type ITimeService } from "@open-workspace/intl/time";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export type ListedFile = Pick<WorkspaceFile, "id" | "kind" | "parentId" | "driveId" | "modifiedAt">;
type ReportFile = Pick<WorkspaceFile, "id" | "name" | "createdAt" | "modifiedAt">;

export function reportWeek(time: ITimeService, occurrence: Instant, locale: LocalizationContext) {
  const day = dateOf(time.toLocal(occurrence, locale.timeZone));
  const next = addDays(day, -((weekDayOf(day) - locale.firstDayOfWeek + 7) % 7));
  const first = addDays(next, -7);
  return { first, last: addDays(next, -1), start: epochMilliseconds(time.dayBounds(first, locale.timeZone).start),
    end: epochMilliseconds(time.dayBounds(next, locale.timeZone).start) };
}

// Only descend through folders present in the caller's admitted listing.
export async function reportFiles(visible: ListedFile[], sourceId: string, since: number, documents: Pick<Documents, "allowed" | "find">, caller: Caller) {
  const source = visible.find(file => file.id === sourceId);
  if (!source || !isContainer(source.kind) || !await documents.allowed(caller, sourceId, "read")) return;
  const children = new Map<string, string[]>();
  for (const file of visible) {
    if (!file.parentId || !isContainer(file.kind)) continue;
    const siblings = children.get(file.parentId);
    if (siblings) siblings.push(file.id);
    else children.set(file.parentId, [file.id]);
  }
  const folders = new Set([sourceId]);
  for (const folder of folders) {
    for (const child of children.get(folder) ?? []) folders.add(child);
  }
  const inside = (file: Pick<WorkspaceFile, "parentId" | "driveId">) =>
    (file.parentId !== null && folders.has(file.parentId)) || (source.kind === "project" && file.driveId === sourceId);
  const files: ReportFile[] = [];
  for (const entry of visible) {
    if (isContainer(entry.kind) || entry.modifiedAt < since || !inside(entry)) continue;
    const file = await documents.find(caller, entry.id);
    if (!file || !inside(file) || !await documents.allowed(caller, file.id, "read")) continue;
    const { id, name, createdAt, modifiedAt } = file;
    files.push({ id, name, createdAt, modifiedAt });
  }
  return files;
}

export async function weeklyReport(files: readonly ReportFile[], week: ReturnType<typeof reportWeek>, locale: LocalizationContext,
  supportsLinks: boolean, workspaceUrl?: string): Promise<Pick<PlatformAnswer, "text" | "links">> {
  await loadMessageRuntime();
  const catalog = locale.uiLocale === "zh-CN" ? chinese : english;
  const format = formatters(locale);
  const dates = { start: format.plainDate(week.first, { dateStyle: "medium" }), end: format.plainDate(week.last, { dateStyle: "medium" }) };
  const inWeek = (at: number) => at >= week.start && at < week.end;
  const recent = [];
  let added = 0;
  for (const file of files) {
    const created = inWeek(file.createdAt), changed = inWeek(file.modifiedAt);
    if (!created && !changed) continue;
    if (created) added++;
    recent.push({ file, at: changed ? file.modifiedAt : file.createdAt });
  }
  if (!recent.length) return { text: formatMessage(locale.uiLocale, catalog["identity.platformSchedule.quiet"], dates) };
  recent.sort((a, b) => b.at - a.at || byCodeUnit(a.file.id, b.file.id));
  const lines = [formatMessage(locale.uiLocale, catalog["identity.platformSchedule.summary"],
    { ...dates, added: format.number(added), changed: format.number(recent.length - added) })];
  const shown = recent.slice(0, 10).map(({ file }) => ({ id: file.id, text: file.name.replace(/[\r\n\u0085\u2028\u2029]+/g, " ") }));
  if (!supportsLinks) lines.push(...shown.map(file => file.text));
  if (recent.length > 10) lines.push(formatMessage(locale.uiLocale, catalog["identity.platformSchedule.more"], { count: format.number(recent.length - 10) }));
  lines.push(catalog["identity.platformSchedule.stillPresent"]);
  const text = lines.join("\n");
  if (!supportsLinks) return { text };
  const address = workspaceUrl ? URL.parse(workspaceUrl) : null;
  if (address?.protocol !== "https:") throw new WorkspaceError("not_configured", "A public HTTPS workspace URL is required for weekly report links.");
  return { text, links: shown.map(file => ({ text: file.text, url: address.origin + routes.fileLink(encodeURIComponent(file.id)) })) };
}
