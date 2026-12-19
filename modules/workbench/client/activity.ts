import { EVENT_STORAGE_DAYS, type EventStorageDays } from "@open-workspace/core/event";
import type { Formatters } from "@open-workspace/intl/format";
import { addDays, addMonths, calendarDays, daysBetween, epochMilliseconds, isPlainDate, weekDayOf } from "@open-workspace/intl/time";

export function workDates(from: string, through: string, formats?: Pick<Formatters, "plainDate">) {
  const label = (day: string) => formats?.plainDate(day) ?? day;
  return from === through ? label(from) : label(from) + " – " + label(through);
}

export const categories = ["tasks", "calendar", "drive", "mail", "chat", "approvals"] as const;
export type Category = typeof categories[number];
export const rolling = { seven: 7, thirty: 30, ninety: 90, halfYear: 180, year: 365 } as const;
export type Period = "today" | "week" | "month" | "lastWeek" | "lastMonth" | keyof typeof rolling | { from: string; through: string };
export type Recorded = Exclude<Category, "calendar" | "mail">;
export interface Fact {
  source: Recorded; id: string; at: number; title?: string;
  action: "completed" | "sent" | "created" | "edited" | "submitted" | "decided" | "returned";
}

export interface Activity {
  kind: Category;
  action: Fact["action"] | "scheduled" | "received" | "outgoing" | "conversation";
  title: string;
  href: string;
  at: number;
  resource?: string;
  calendar?: string;
  fileKind?: string;
  person?: string;
  personId?: string;
  unread?: boolean;
  mentions?: number;
}

export interface DayTotal {
  date: string;
  meetingMinutes: number;
  focusMinutes: number;
}

export interface WorkWindow {
  now: number;
  end: number;
  today: string;
  zone: string;
  start: number;
  nextWeek: number;
  dueThrough: string;
  days: { date: string; start: number }[];
}

export function earliestDate(today: string, retentionDays: EventStorageDays) {
  return addDays(today, 1 - retentionDays);
}

export function validDates(from: string, through: string, today: string, days: EventStorageDays = EVENT_STORAGE_DAYS.default) {
  return isPlainDate(from) && isPlainDate(through) && from >= earliestDate(today, days) && through >= from && through <= today;
}

export function workWindow(zone: string, now: number, period: Period = "week", firstDay = 1): WorkWindow {
  const calendar = calendarDays(zone, now);
  const today = calendar.today;
  const week = addDays(today, -((weekDayOf(today) - firstDay + 7) % 7));
  const month = today.slice(0, 8) + "01";
  let from = today;
  let through = today;
  switch (period) {
    case "week": from = week; break;
    case "month": from = month; break;
    case "lastWeek": from = addDays(week, -7); through = addDays(week, -1); break;
    case "lastMonth": from = addMonths(month, -1); through = addDays(month, -1); break;
    case "today": break;
    default:
      if (typeof period === "string") from = addDays(today, 1 - rolling[period]);
      else if (validDates(period.from, period.through, today, 365)) ({ from, through } = period);
  }
  const days = Array.from({ length: daysBetween(from, through) + 1 }, (_, index) => {
    const date = addDays(from, index);
    return { date, start: calendar.start(date) };
  });
  return {
    now, zone, today, start: days[0].start, end: through === today ? now + 1 : calendar.start(addDays(through, 1)),
    // Due dates span the entire selected calendar period. Past activity still stops at now.
    dueThrough: period === "week" ? addDays(week, 6) : period === "month" ? addDays(addMonths(month, 1), -1) : through,
    nextWeek: calendar.start(addDays(today, 7)), days,
  };
}

export const taskStates = ["done", "pending", "overdue"] as const;
export type TaskState = typeof taskStates[number];

export interface Task {
  id: string; title: string; state: string; due?: { date: string; at?: string }; overdue: boolean;
  owner: { id: string }; assignedTo?: { id: string }; completedBy?: string; completedAt?: string;
}

export function myTasks(items: Task[], me: string | undefined, window: WorkWindow) {
  const days = calendarDays(window.zone, window.now);
  const unique = new Map(items.map(task => [task.id, task]));
  const result: { task: Task; due?: number; state: TaskState; inPeriod: boolean }[] = [];
  for (const task of unique.values()) {
    if (task.state === "dismissed" || (me && (task.assignedTo ?? task.owner).id !== me)) continue;
    const due = task.due?.at ? epochMilliseconds(task.due.at) : task.due ? days.start(task.due.date) : undefined;
    const date = due === undefined ? undefined : days.day(due);
    const state = task.state === "done" ? "done" : task.overdue ? "overdue" : "pending";
    result.push({ task, due, state, inPeriod: !!date && date >= window.days[0].date && date <= window.dueThrough });
  }
  return result.sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
}

export function activityByDay(window: WorkWindow, records: Activity[], insights: DayTotal[] = []) {
  const { days } = window;
  const buckets = days.map(day => ({
    ...day, entries: [] as Activity[], insights: insights.find(row => row.date === day.date),
  }));
  const recent = records.filter(item => item.at >= days[0].start && item.at < window.end).sort((a, b) => b.at - a.at);
  let index = buckets.length - 1;
  for (const item of recent) {
    while (index > 0 && item.at < buckets[index].start) index--;
    buckets[index].entries.push({ ...item });
  }
  // Autosaves and individual messages are not units of work. A file or conversation can appear again tomorrow.
  for (const bucket of buckets) {
    const seen = new Map<string, Activity>();
    bucket.entries = bucket.entries.filter(item => {
      if (!item.resource || (item.kind !== "drive" && item.kind !== "chat")) return true;
      const latest = seen.get(item.resource);
      if (!latest) { seen.set(item.resource, item); return true; }
      if (item.action === "created") latest.action = "created";
      return false;
    });
  }
  return { buckets, recent: buckets.slice().reverse().flatMap(bucket => bucket.entries) };
}

export function monthlyBuckets(daily: { date: string; start: number; entries: Activity[] }[]) {
  const months: typeof daily = [];
  for (const row of daily) {
    const date = row.date.slice(0, 7);
    if (months.at(-1)?.date !== date) months.push({ date, start: row.start, entries: [] });
    for (const entry of row.entries) months.at(-1)!.entries.push(entry);
  }
  return months;
}

export function linkedWork<T extends { resources: readonly string[] }>(projects: T[], records: Activity[]) {
  const byResource = new Map<string, Activity[]>();
  for (const record of records) {
    for (const key of [record.resource, record.calendar]) {
      if (!key) continue;
      const items = byResource.get(key) ?? [];
      items.push(record);
      byResource.set(key, items);
    }
  }
  return projects.map(project => {
    // An individual occurrence can also appear through its linked calendar.
    const matching = project.resources.flatMap(id => byResource.get(id) ?? []);
    const entries = [...new Set(matching)].sort((a, b) => b.at - a.at);
    return { project, entries };
  }).sort((a, b) => (b.entries[0]?.at ?? 0) - (a.entries[0]?.at ?? 0));
}
