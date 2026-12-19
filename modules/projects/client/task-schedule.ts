import { addDays, createTimeService, instant } from "@open-workspace/intl/time";
import type { ProjectItem } from "./project-sources";

export type DragPart = "move" | "start" | "end";
const clock = createTimeService();

// Calendar supplies occurrences in start order. Instant rooms have a link time but no scheduled end.
export function orderDiscussions(items: ProjectItem[], now: number) {
  const active: ProjectItem[] = [], upcoming: ProjectItem[] = [], recent: ProjectItem[] = [];
  for (const item of items) {
    if (item.kind === "meeting") recent.push(item);
    else if (item.start !== undefined && item.start > now) upcoming.push(item);
    else if (item.end !== undefined && item.end > now) active.push(item);
    else recent.push(item);
  }
  const last = (item: ProjectItem) => item.end ?? item.start ?? 0;
  return [...active.reverse(), ...upcoming, ...recent.sort((a, b) => last(b) - last(a))];
}

// Shift calendar dates in the task's original zone, keeping the wall time across DST.
export function shiftBlock(item: ProjectItem, days: number, part: DragPart, zone: string) {
  const timeZone = item.timeZone ?? zone;
  const shift = (at: number, move: boolean) => {
    const local = clock.toLocal(instant(at), timeZone);
    return addDays(local.slice(0, 10), move ? days : 0) + local.slice(10);
  };
  if (item.end && item.start !== undefined) {
    const start = shift(item.start, part !== "end");
    const end = shift(item.end, part !== "start");
    if (end > start) return { start, end, timeZone };
  }
  if (!item.end && item.dueDate && item.start !== undefined) {
    return item.dueAt ? { due: shift(item.start, true), dueTimeZone: timeZone } : { due: addDays(item.dueDate, days) };
  }
}
