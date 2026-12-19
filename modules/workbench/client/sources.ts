import { callCapability } from "@open-workspace/client-core/capabilities";
import { displayDate, type WorkspaceFile } from "@open-workspace/client-core/model";
import { filePath } from "@open-workspace/client-core/shell";
import type { ApprovalHubItem, ApprovalRequestPage } from "@open-workspace/core/approvals";
import type { EventStorageDays } from "@open-workspace/core/event";
import { isContainer, trashedIds } from "@open-workspace/core/files";
import type { GroupDetail } from "@open-workspace/core/groups";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { ProjectRecord } from "@open-workspace/core/projects";
import { epochMilliseconds, instant } from "@open-workspace/intl/time";
import { myTasks, type Task, type TaskState } from "./activity";
import { pendingAccess } from "./responsibilities";
import type { Activity, DayTotal, Fact, Recorded, WorkWindow } from "./activity";

interface Guest { id: string; name?: string; picture?: string }
interface Invitation {
  hidden?: boolean;
  attendees: Guest[];
  occurrences?: { recurrenceId: string; attendees: Guest[]; excluded?: string[] }[];
}
export interface Row {
  title: string; href: string; detail?: string; overdue?: boolean;
  completedAt?: number;
  at?: number; end?: number; meeting?: string; guests?: Guest[]; count?: number; resource?: string;
}
export interface Project extends Row {
  resources: string[];
  deliverables: string[];
  members: number;
  due?: number;
}
export interface Batch {
  rows: Row[];
  pendingReview?: boolean;
  distribution?: Record<TaskState, Row[]>;
  history?: Activity[];
  daily?: DayTotal[];
  projects?: Project[];
  unread?: number;
  mentions?: number;
  incomplete?: boolean;
  facts?: Fact[];
  retentionDays?: EventStorageDays;
  partial?: Recorded[];
  lookup?: Map<string, Row>;
  messages?: Activity[];
  noMailbox?: boolean;
  canConnect?: boolean;
  truncated?: boolean;
  sendFrom?: string;
}
type Translate = (id: string) => string;
interface Calendar { id: string; owner: { id: string }; access: string }
interface Occurrence {
  calendar: string; event: string; recurrenceId: string; title: string; start: string; end: string;
  time: { kind: string }; invited?: boolean; response?: string; hidden?: boolean; location?: string; conferenceUrl?: string;
}
interface Run { id: string; name?: string; at: number }
interface Room {
  id: string; name: string; lastActivityAt: number; unread: number; mentions: number; threadUnread: number; markedUnread?: boolean;
  last?: { sender: { id?: string; name?: string } }; people: { id?: string; name?: string; state?: string }[];
}
interface Mailbox { state?: string; kind: string; address: string; rights: { read: boolean; sendAs?: boolean } }
interface Message { id: string; subject: string; receivedAt: number; from: string; to: string[]; unread: boolean }

const encode = encodeURIComponent;
const date = (at: number, locale: string, allDay = false) => displayDate(at, locale, allDay
  ? { month: "short", day: "numeric" }
  : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function fileActivity(files: WorkspaceFile[]) {
  const trash = trashedIds(files);
  const visible = files.filter(file => !isContainer(file.kind) && !trash.has(file.id));
  const recent = visible.filter(file => file.openedAt && !(file.openedAt === file.modifiedAt
    && (file.firstDaySample || (file.templateId && file.id === "sample-" + file.templateId)))).sort((a, b) => b.openedAt! - a.openedAt!).slice(0, 3);
  return { recent, lookup: new Map(visible.map(file => [file.id, file])) };
}

export function recordedActivity(data: Results, files: Map<string, WorkspaceFile>): Activity[] {
  const result: Activity[] = [];
  for (const { source: kind, id, at, action, title } of data.evidence?.facts ?? []) {
    if (kind === "drive") {
      const file = files.get(id);
      if (file) result.push({ kind, action, at, title: file.name, href: filePath(file), fileKind: file.kind, resource: "drive.file/" + id });
    } else if (kind === "approvals") {
      if (title) result.push({ kind, action, at, title, href: "#/approvals/" + encode(id), resource: "approvals.request/" + id });
    } else {
      const row = data[kind]?.lookup?.get(id);
      if (row) result.push({ title: row.title, href: row.href, resource: row.resource, kind, action, at });
    }
  }
  return result;
}

function taskBatch(items: Task[], me: string | undefined, window: WorkWindow, locale: string, t: Translate): Batch {
  const distribution: Record<TaskState, Row[]> = { done: [], pending: [], overdue: [] };
  const lookup = new Map<string, Row>();
  const rows: Row[] = [];
  for (const item of items) {
    const base = { title: item.title, href: "#/tasks/item/" + encode(item.id), resource: "todos.item/" + item.id };
    const completedAt = item.state === "done" && item.completedAt && (!me || item.completedBy === me)
      ? epochMilliseconds(item.completedAt) : undefined;
    lookup.set(item.id, { ...base, completedAt });
  }
  for (const { task, due, state, inPeriod } of myTasks(items, me, window)) {
    const row = { ...lookup.get(task.id)!, at: due, overdue: task.overdue, detail: due === undefined ? undefined
      : (task.overdue ? t("workbench.overdue") + " · " : "") + date(due, locale, !task.due?.at) };
    if (inPeriod) distribution[state].push(row);
    if (state !== "done") rows.push(row);
  }
  return { rows, distribution, lookup };
}

function calendarBatch(occurrences: Occurrence[], calendars: Calendar[], me: string | undefined, window: WorkWindow, t: Translate) {
  const own = new Set(calendars.filter(item => me ? item.owner.id === me : item.access === "manage").map(item => item.id));
  const visible = occurrences.filter(item => !item.hidden && item.event && item.response !== "declined"
    && (own.has(item.calendar) || item.invited)).sort((a, b) => epochMilliseconds(a.start) - epochMilliseconds(b.start));
  const history: Activity[] = [];
  const rows: Row[] = [];
  let first: Occurrence | undefined;
  for (const item of visible) {
    const at = epochMilliseconds(item.start);
    const end = epochMilliseconds(item.end);
    const base = {
      title: item.title || t("workbench.untitled"), at, resource: "calendar.event/" + item.event,
      href: "#/calendar?" + new URLSearchParams({ calendar: item.calendar, event: item.event, anchor: "1", occurrence: item.recurrenceId }),
    };
    if (at >= window.start && at < window.end) history.push({ ...base, kind: "calendar", action: "scheduled", calendar: "calendar.calendar/" + item.calendar });
    if (end <= window.now || at >= window.nextWeek) continue;
    first ??= item;
    rows.push({ ...base, detail: item.location, end: item.time.kind === "allDay" ? undefined : end,
      meeting: item.conferenceUrl && /^https:\/\//i.test(item.conferenceUrl) ? item.conferenceUrl : undefined });
  }
  return { first, history, rows };
}

// Read through each app under the current principal. No background model or copy of message content is needed.
export function readers(window: WorkWindow, me: string | undefined, locale: string, t: Translate, signal: AbortSignal, sources: Recorded[]) {
  const timeZone = window.zone;
  const capability = <T>(id: string, input = {}) => callCapability<T>(id, input, { signal });
  let calendarList: Promise<Calendar[]> | undefined;
  const ownedCalendars = () => calendarList ??= capability<Calendar[]>("calendar.calendar.list");
  let mailboxes: Promise<Mailbox[]> | undefined;
  let available: Promise<boolean> | undefined;
  async function mail(folder: "inbox" | "sent"): Promise<Batch> {
    mailboxes ??= capability<{ mailboxes: Mailbox[] }>("mail.mailbox.list")
      .then(answer => answer.mailboxes.filter(box => box.kind === "personal" && box.state !== "reconnect" && box.rights.read));
    const boxes = await mailboxes;
    if (!boxes.length) {
      available ??= capability<{ connect?: { available: boolean }[] }>("mail.status.get")
        .then(status => !!status.connect?.some(option => option.available), () => false);
      return { rows: [], history: [], noMailbox: true, canConnect: await available };
    }
    const history: Activity[] = [];
    let incomplete = false;
    for (const box of boxes) {
      const seen = new Set<string>();
      let position = 0;
      let expected: number | undefined;
      do {
        const { messages, total } = await capability<{ messages: Message[]; total: number }>("mail.message.search", {
          mailbox: box.address, folder, after: window.start, before: window.end, position, limit: 50,
        });
        expected ??= total;
        if (total !== expected) incomplete = true;
        const previous = seen.size;
        for (const message of messages) {
          if (seen.has(message.id) || message.receivedAt < window.start || message.receivedAt >= window.end) {
            incomplete = true;
            continue;
          }
          seen.add(message.id);
          history.push({
            kind: "mail", action: folder === "sent" ? "outgoing" : "received",
            title: message.subject || t("workbench.untitled"), at: message.receivedAt,
            unread: folder === "inbox" && message.unread, person: folder === "inbox" ? message.from : message.to.join(", "),
            resource: "mail.message/" + JSON.stringify([box.address, message.id]),
            href: "#/mail/" + encode(box.address) + "/all/" + encode(message.id),
          });
        }
        position += messages.length;
        if (seen.size === previous) break;
      } while (position < expected);
      if (seen.size !== expected) incomplete = true;
    }
    return { rows: history, history, incomplete, sendFrom: boxes.find(box => box.rights.sendAs)?.address };
  }
  return {
    async evidence(): Promise<Batch> {
      const result = await capability<{ facts: Fact[]; partial: Recorded[]; retentionDays: EventStorageDays }>("workbench.activity.list", {
        from: window.start, to: window.end, sources,
      });
      return { rows: [], ...result };
    },
    async tasks(): Promise<Batch> {
      const { items } = await capability<{ items: Task[] }>("todos.item.list", { view: "all", timeZone });
      return taskBatch(items, me, window, locale, t);
    },
    async calendar(): Promise<Batch> {
      const calendars = await ownedCalendars();
      const { occurrences } = await capability<{ occurrences: Occurrence[] }>("calendar.event.list", {
        from: instant(window.start), to: instant(window.end), timeZone,
      });
      return { rows: [], history: calendarBatch(occurrences, calendars, me, window, t).history };
    },
    async agenda(): Promise<Batch> {
      const calendars = await ownedCalendars();
      const { occurrences } = await capability<{ occurrences: Occurrence[] }>("calendar.event.list", {
        from: instant(window.now), to: instant(window.nextWeek), timeZone,
      });
      const { first, rows } = calendarBatch(occurrences, calendars, me, window, t);
      if (first) {
        const invitation = await capability<Invitation>("calendar.event.get", { event: first.event }).catch(() => undefined);
        const exception = invitation?.occurrences?.find(entry => entry.recurrenceId === first.recurrenceId);
        if (invitation && !invitation.hidden) {
          const guests = new Map<string, Guest>();
          for (const person of [...(invitation.attendees ?? []), ...(exception?.attendees ?? [])]) {
            if (person.name && !exception?.excluded?.includes(person.id)) guests.set(person.id, person);
          }
          rows[0].guests = [...guests.values()];
        }
      }
      return { rows };
    },
    async insights(): Promise<Batch> {
      // Calendar accepts 90 elapsed days. Split longer ranges at a local midnight, leaving room for DST.
      const daily: DayTotal[] = [];
      for (let i = 0; i < window.days.length; i += 89) {
        const part = await capability<{ daily: DayTotal[] }>("calendar.insights.get", {
          from: instant(window.days[i].start), to: instant(window.days[i + 89]?.start ?? window.end), timeZone,
        });
        daily.push(...part.daily);
      }
      return { rows: [], daily };
    },
    async approvals(): Promise<Batch> {
      const { items } = await capability<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "awaiting_me", state: "pending", limit: 51 });
      return { truncated: items.length > 50, rows: items.slice(0, 50).map(item => ({ title: item.title, href: item.link, detail: item.requester.name })) };
    },
    async approved(): Promise<Batch> {
      // The approval may have been submitted before this period and resolved by someone else.
      const { items, hasMore } = await capability<ApprovalRequestPage>("approvals.request.list", {
        view: "sent", state: "approved", completedFrom: window.start, completedBefore: window.end, limit: 200,
      });
      const rows: Row[] = [];
      for (const item of items) {
        if (item.status !== "approved" || (me && item.requester.id !== me) || item.completedAt == null) continue;
        if (item.completedAt < window.start || item.completedAt >= window.end) continue;
        rows.push({ title: item.title, href: item.link, at: item.completedAt, resource: "approvals.request/" + item.id });
      }
      return { rows: rows.sort((a, b) => b.at! - a.at!), truncated: hasMore };
    },
    async sent(): Promise<Batch> {
      const { items } = await capability<{ items: ApprovalHubItem[] }>("approvals.hub.list", { view: "sent", state: "pending", limit: 6 });
      return { truncated: items.length > 5, rows: items.slice(0, 5).map(item => ({ title: item.title, href: item.link, detail: item.currentStepLabel || item.templateName })) };
    },
    async projects(): Promise<Batch> {
      const { goals } = await capability<{ goals: ProjectRecord[] }>("projects.project.list", { state: "active", scope: "mine", limit: 200 });
      const projects = goals.map(goal => ({
        title: goal.title, href: "#/projects/p/" + encode(goal.id), at: epochMilliseconds(goal.updatedAt),
        members: goal.participants.length, due: goal.deadlineAt ? epochMilliseconds(goal.deadlineAt) : undefined,
        deliverables: goal.bindings.filter(item => item.bindingRole === "primary_artifact").map(item => item.resource.type + "/" + item.resource.id),
        resources: goal.bindings.map(item => item.resource.type + "/" + item.resource.id),
      }));
      return { rows: projects, projects };
    },
    async flows(): Promise<Batch> {
      const runs = await capability<Run[]>("automation.run.list", { format: "document", state: "running", limit: 6 });
      return { truncated: runs.length > 5, rows: runs.slice(0, 5).map(run => ({ title: run.name || t("workbench.untitled"), href: "#/flows/r/" + encode(run.id), detail: date(run.at, locale) })) };
    },
    async groups(): Promise<Batch> {
      const groups = await capability<GroupDetail[]>("organization.group.browse", { filter: "my_groups" });
      return { rows: groups.map(group => ({ title: group.name, href: "#/groups/" + encode(group.id), count: group.memberCount })),
        pendingReview: groups.some(group => (group.myRole === "manager" || group.myRole === "owner")
          && Boolean(group.pendingJoinRequestsCount || group.pendingModerationCount)) };
    },
    async requests(): Promise<Batch> {
      return { rows: [], pendingReview: (await pendingAccess(signal)).pending.length > 0 };
    },
    async chat(): Promise<Batch> {
      const rooms = await capability<Room[]>("chat.conversation.list");
      const history: Activity[] = rooms.map(room => ({
        kind: "chat", action: "conversation", resource: "chat.conversation/" + room.id,
        title: room.name || room.people.filter(p => p.state !== "erased" && (!me || p.id !== me)).map(p => p.name).filter(Boolean).join(", ") || t("workbench.untitled"),
        href: "#" + conversationRoute(room.id), at: room.lastActivityAt, person: room.last?.sender?.name, personId: room.last?.sender?.id,
        unread: room.unread > 0 || room.threadUnread > 0 || !!room.markedUnread || room.mentions > 0, mentions: room.mentions,
      }));
      return {
        rows: history, messages: history, lookup: new Map(rooms.map((room, i) => [room.id, history[i]])), unread: history.filter(item => item.unread).length,
        mentions: rooms.reduce((sum, room) => sum + room.mentions, 0),
      };
    },
    mail: () => mail("inbox"),
    outbox: () => mail("sent"),
  };
}
export type Source = keyof ReturnType<typeof readers>;
export type Results = Partial<Record<Source, Batch | null>>;
