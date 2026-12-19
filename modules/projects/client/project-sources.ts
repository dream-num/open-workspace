import { callCapability } from "@open-workspace/client-core/capabilities";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { PROJECT_RESOURCE_TYPE, scheduleProjectId, type ProjectRecord, type GoalBinding, type GoalBindingRole } from "@open-workspace/core/projects";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { TaskState } from "@open-workspace/core/task";
import type { EventTime } from "@open-workspace/intl/recurrence";
import { addDays, createTimeService, epochMilliseconds, icalendarDstPolicy } from "@open-workspace/intl/time";
import { projectApi } from "./project-api";

export const sources = {
  meeting: [["meet", "meeting"].join("."), "meeting"],
  conversation: ["chat.conversation", "chat_space"],
  calendar: ["calendar.calendar", "supporting"],
  event: [["calendar", "event"].join("."), "supporting"],
  task: ["todos.item", "supporting"],
  flow: ["automation.flow", "supporting"],
  dependency: [PROJECT_RESOURCE_TYPE, "supporting"],
  reference: [PROJECT_RESOURCE_TYPE, "policy"],
} as const satisfies Record<string, readonly [string, GoalBindingRole]>;

export type Source = keyof typeof sources;
type Binding = { resource: ResourceRef; bindingRole: GoalBindingRole };
interface EventLinks {
  attendees?: { id: string }[];
  attachments?: { type: string; id: string }[];
}
interface Booking { id: string; name: string; status: "accepted" | "declined" }
export type ProjectItem = EventLinks & {
  editable?: boolean;
  version?: number;
  projectList?: string;
  occurrence?: string;
  meeting?: boolean;
  assignee?: string;
  assigneeId?: string;
  dueDate?: string;
  dueAt?: string;
  timeZone?: string;
  resources?: Booking[];
  updatedAt?: string;
  kind: Source;
  id: string;
  title: string;
  href: string;
  status?: string;
  notes?: string;
  overdue?: boolean;
  space?: { people: { id: string; name: string; picture?: string }[]; mayPost: boolean };
  start?: number;
  end?: number;
  allDay?: boolean;
  due?: number;
  lastRun?: { at: number; state: TaskState | "suppressed" };
};

export function sourceBinding(workspace: string, kind: Source, id: string): Binding {
  const [type, bindingRole] = sources[kind];
  return { resource: { workspace, type, id }, bindingRole };
}

export function projectBindings(workspace: string, options: { referenceId?: string; calendarId?: string }): Binding[] {
  const bindings: Binding[] = [];
  if (options.referenceId) bindings.push(sourceBinding(workspace, "reference", options.referenceId));
  if (options.calendarId) bindings.push(sourceBinding(workspace, "calendar", options.calendarId));
  return bindings;
}

export function sourceKind(binding: Binding): Source | undefined {
  return (Object.keys(sources) as Source[]).find((kind) => {
    const [type, role] = sources[kind];
    return type === binding.resource.type && binding.bindingRole === role;
  });
}

// Store only a reference. Every viewer resolves it through the original app, including after an access change.
interface Calendar { id: string; name: string; access: string }
interface Occurrence extends EventLinks { meeting?: boolean; resources?: Booking[]; event: string; calendar: string; recurrenceId: string; title: string; start: string; end: string; time: EventTime; hidden?: boolean }
export interface Task {
  projectList?: string; list?: string;
  access?: string; owner?: { id?: string; name?: string }; assignedTo?: { id?: string; name?: string };
  editable?: boolean; version?: number; assignee?: { id?: string; name?: string };
  id: string; title: string; state: "pending" | "open" | "done" | "dismissed";
  overdue: boolean; notes?: string; updatedAt?: string;
  due?: { date: string; at?: string; timeZone?: string }; planned?: { startAt: string; endAt: string; timeZone?: string };
}
interface Flow { id: string; name: string; enabled: boolean; lastRun?: ProjectItem["lastRun"] }
interface Meeting { id: string; title?: string; code: string; start?: number; end?: number }
interface Conversation {
  id: string; kind: string; name: string; may: { post: { allowed: boolean } };
  people: Array<{ id: string; name: string; picture?: string; state?: string }>;
}
interface EventRecord extends EventLinks { updatedAt?: string; resources?: Booking[]; id: string; calendar: string; title: string; time: EventTime; hidden?: boolean; recurrence?: string; rdates?: string[] }

const time = createTimeService();
const encode = encodeURIComponent;

export async function projectCalendars(): Promise<Array<{ id: string; name: string }>> {
  const calendars = await callCapability<Calendar[]>("calendar.calendar.list");
  return calendars.filter((calendar) => calendar.access !== "freeBusy");
}

export function projectWindow(offset: number) {
  const zone = displayTimeZone();
  const first = addDays(time.today(zone), offset * 120 - 30);
  return { from: time.dayBounds(first, zone).start, to: time.dayBounds(addDays(first, 120), zone).start, timeZone: zone };
}

const meeting = (row: Meeting): ProjectItem => ({
  kind: "meeting", id: row.id, title: row.title || row.code, href: "#/meet/" + encode(row.code), start: row.start, end: row.end,
});
const conversation = (row: Conversation): ProjectItem => ({
  kind: "conversation", id: row.id, href: "#" + conversationRoute(row.id),
  space: row.kind === "space" || row.kind === "group"
    ? { people: row.people.filter(person => person.name && person.state !== "erased"), mayPost: row.may.post.allowed } : undefined,
  title: row.name || row.people.filter((person) => person.state !== "erased").map((person) => person.name).filter(Boolean).join(", "),
});
const flow = (row: Flow): ProjectItem => ({
  kind: "flow", id: row.id, title: row.name, href: "#/flows/f/" + encode(row.id),
  status: row.enabled ? "enabled" : "disabled", lastRun: row.lastRun,
});
const project = (kind: "dependency" | "reference", row: ProjectRecord): ProjectItem => ({
  kind, id: row.id, title: row.title, href: "#/projects/p/" + encode(row.id), status: row.state,
});
export const task = (row: Task): ProjectItem => {
  const due = row.due?.at ?? (row.due && time.dayBounds(row.due.date, displayTimeZone()).start);
  const start = row.planned?.startAt ?? due;
  const assignee = row.assignee ?? row.assignedTo ?? row.owner;
  return {
    timeZone: row.planned?.timeZone ?? row.due?.timeZone,
    editable: row.editable ?? (row.access === "manage" || row.access === "edit"),
    projectList: row.projectList ?? (row.list && scheduleProjectId(row.list) ? row.list : undefined),
    version: row.version, assignee: assignee?.name, assigneeId: assignee?.id, dueDate: row.due?.date, dueAt: row.due?.at,
    kind: "task", id: row.id, title: row.title, updatedAt: row.updatedAt, status: row.state, notes: row.notes, overdue: row.overdue, href: "#/tasks/item/" + encode(row.id),
    due: row.due ? (row.due.at ? epochMilliseconds(row.due.at) : epochMilliseconds(time.dayBounds(addDays(row.due.date, 1), displayTimeZone()).start) - 1) : undefined,
    allDay: !row.planned && !row.due?.at,
    start: start ? epochMilliseconds(start) : undefined, end: row.planned && epochMilliseconds(row.planned.endAt),
  };
};

function eventHref(calendar: string, event: string, occurrence?: string) {
  const params = new URLSearchParams({ calendar, event, anchor: "1" });
  if (occurrence) params.set("occurrence", occurrence);
  return "#/calendar?" + params.toString();
}

async function events(range: ReturnType<typeof projectWindow>, calendar?: string, signal?: AbortSignal): Promise<ProjectItem[]> {
  const input = { ...range, ...(calendar ? { calendars: [calendar] } : {}) };
  const { occurrences } = await callCapability<{ occurrences: Occurrence[] }>("calendar.event.list", input, { signal });
  return occurrences.filter((row) => !row.hidden && row.event).map((row) => ({
    kind: "event", id: row.event, meeting: row.meeting, occurrence: row.recurrenceId, title: row.title, resources: row.resources, attendees: row.attendees, attachments: row.attachments, href: eventHref(row.calendar, row.event, row.recurrenceId),
    start: epochMilliseconds(row.start), end: epochMilliseconds(row.end), allDay: row.time.kind === "allDay",
  }));
}

export function reminderInstant(value: string) {
  const local = value.length === 16 ? value + ":00" : value;
  return time.toInstant(local, displayTimeZone(), icalendarDstPolicy).instant;
}

export function eventDate(value: EventTime, edge: "start" | "end"): number | undefined {
  const local = value[edge];
  if (value.kind === "instant") return epochMilliseconds(local);
  if (value.kind === "allDay") return epochMilliseconds(time.dayBounds(local, displayTimeZone()).start);
  const zoned = value.kind === "zoned"
    ? time.toInstant(local, value.timeZone, value.dst)
    : time.toInstant(local, displayTimeZone(), icalendarDstPolicy);
  return zoned.instant ? epochMilliseconds(zoned.instant) : undefined;
}

export async function sourceOptions(kind: Source, goal: ProjectRecord, offset: number): Promise<ProjectItem[]> {
  switch (kind) {
    case "meeting": return (await callCapability<{ meetings: Meeting[] }>("meet.meeting.list", { limit: 100 })).meetings.map(meeting);
    case "conversation": return (await callCapability<Conversation[]>("chat.conversation.list")).map(conversation);
    case "task": return (await callCapability<{ items: Task[] }>("todos.item.list", { view: "all" })).items.map(task);
    case "flow": return (await callCapability<Flow[]>("automation.flow.list", { format: "document" })).map(flow);
    case "calendar": return (await projectCalendars()).map((row) => ({ kind, id: row.id, title: row.name, href: "#/calendar" }));
    case "event": {
      const rows = await events(projectWindow(offset));
      // A single binding refers to the whole series.
      return Array.from(new Map(rows.reverse().map((row) => [row.id, row])).values()).reverse();
    }
    case "dependency":
    case "reference": {
      const { goals } = await projectApi.listGoals({ limit: 200, ...(kind === "reference" && { state: "archived" }) });
      return goals.filter((other) => other.id !== goal.id && (kind === "reference" ||
        !other.bindings.some((binding) => sourceKind(binding) === "dependency" && binding.resource.id === goal.id)))
        .map((other) => project(kind, other));
    }
  }
}

export interface ProjectRow {
  kind: Source;
  binding: GoalBinding;
  item?: ProjectItem;
  occurrences?: ProjectItem[];
}

// The same occurrence can be linked directly and through its calendar.
export function scheduledItems(rows: ProjectRow[]) {
  // Calendar expansion uses iCalendar second precision, while a direct event may retain milliseconds.
  const visible = new Map<string, ProjectItem>();
  for (const row of rows) {
    for (const item of row.occurrences ?? (row.item ? [row.item] : [])) {
      if (item.start === undefined) continue;
      const key = [item.kind, item.id, Math.floor(item.start / 1000)].join("/");
      if (!visible.has(key) || row.occurrences) visible.set(key, item);
    }
  }
  return [...visible.values()].sort((a, b) => a.start! - b.start!);
}

export async function readSource(kind: Source, id: string): Promise<ProjectItem | undefined> {
  switch (kind) {
    case "meeting": return meeting((await callCapability<{ meeting: Meeting }>("meet.meeting.get", { meeting: id })).meeting);
    case "conversation": return conversation(await callCapability<Conversation>("chat.conversation.get", { conversation: id }));
    case "task": return task(await callCapability<Task>("todos.item.get", { item: id, timeZone: displayTimeZone() }));
    case "flow": return flow(await callCapability<Flow>("automation.flow.get", { id }));
    case "calendar": {
      const row = (await projectCalendars()).find((entry) => entry.id === id);
      return row && { kind, id, title: row.name, href: "#/calendar" };
    }
    case "event": {
      const row = await callCapability<EventRecord>("calendar.event.get", { event: id });
      if (row.hidden) return;
      return {
        kind, id, title: row.title, updatedAt: row.updatedAt, resources: row.resources, attendees: row.attendees, attachments: row.attachments, href: eventHref(row.calendar, id),
        status: row.recurrence || row.rdates?.length ? "series" : undefined, allDay: row.time.kind === "allDay",
        start: eventDate(row.time, "start"), end: eventDate(row.time, "end"),
      };
    }
    case "dependency":
    case "reference": return project(kind, await projectApi.getGoal(id));
  }
}

// A projection reload can take longer for calendars than for Tasks. Keep the
// current authorized task rows in place while resolving those external sources.
export function projectionRows(goal: ProjectRecord, kinds: readonly Source[]) {
  const rows: ProjectRow[] = [];
  for (const binding of goal.bindings) {
    const kind = sourceKind(binding);
    if (!kind || !kinds.includes(kind)) continue;
    const { title, taskSchedule, eventSchedule, space, resource: { id } } = binding;
    let item: ProjectItem | undefined;
    if (kind === "task" && title && taskSchedule) item = task({ id, title, ...taskSchedule });
    if (kind === "conversation" && space) item = { id, kind, title: space.name, space, href: "#" + conversationRoute(id) };
    if (kind === "event" && eventSchedule) {
      const { calendar, startAt, endAt, ...details } = eventSchedule;
      item = { id, kind, ...details, href: eventHref(calendar, id), start: epochMilliseconds(startAt), end: epochMilliseconds(endAt) };
    }
    rows.push({ kind, binding, item });
  }
  return rows;
}

export async function projectRows(goal: ProjectRecord, kinds: readonly Source[], offset: number, signal: AbortSignal, range = projectWindow(offset)): Promise<ProjectRow[]> {
  const rows = projectionRows(goal, kinds);
  const unresolved = rows.filter(row => !row.item);
  let series: Promise<ProjectItem[]> | undefined;
  // Bound the number of simultaneous reads even for long-running projects.
  for (let index = 0; index < unresolved.length && !signal.aborted; index += 4) {
    await Promise.all(unresolved.slice(index, index + 4).map(async (row) => {
      const id = row.binding.resource.id;
      try {
        row.item = await readSource(row.kind, id);
        if (!row.item || signal.aborted) return;
        if (row.kind === "calendar") row.occurrences = await events(range, id, signal);
        if (row.kind === "event" && row.item.status === "series") {
          // Use Calendar's occurrence-level visibility, including single invitations and moved dates.
          series ??= events(range, undefined, signal);
          row.occurrences = (await series).filter(item => item.id === id);
        }
      } catch {
        // A removed or restricted source remains detachable without exposing its previous title.
        row.item = undefined;
      }
    }));
  }
  return rows;
}

export async function openProjectRoom(title: string, invitees: string[]) {
  const { meeting: room } = await callCapability<{ meeting: Meeting }>("meet.meeting.create", {
    title, invitees, calendarEvent: false,
  });
  return meeting(room);
}

export async function createProjectTask(title: string, list: string | undefined, projectAssignee: string, busy: boolean, due?: string, planned?: { start: string; end: string; timeZone: string }): Promise<ProjectItem> {
  return task(await callCapability<Task>("todos.item.create", { title, list, projectAssignee: projectAssignee || undefined, busy, planned, ...(due && { due }) }));
}

// Use Studio's own copy operation. New flows are disabled until a person reviews and enables them in Studio.
export async function copyProjectFlow(id: string, name: string): Promise<ProjectItem> {
  const original = await callCapability<{ definition: unknown }>("automation.flow.get", { id });
  return flow(await callCapability<Flow>("automation.flow.create", { definition: original.definition, name }));
}
