import { scheduleProjectId } from "@open-workspace/core/projects";
import type { ProjectSchedule, ProjectSchedules } from "@open-workspace/server-core/projects";
import { randomUUID, createHash } from "node:crypto";
import type { Role } from "@open-workspace/core/access";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { MentionCreated, MentionRemoved } from "@open-workspace/core/mention";
import type { ResolvedCard, ResolvedCardReader } from "@open-workspace/core/resource-links";
import { administers } from "@open-workspace/core/organization";
import { spaceIdOfTodoList, spaceTodoListId, type TodoListSubject } from "@open-workspace/core/space-todos";
import { localOccurrences, parseRecurrence } from "@open-workspace/intl/recurrence";
import {
  addLocal, dateOf, daysBetween, epochMilliseconds, icalendarDstPolicy, instant, isLocalDateTime, isPlainDate, localDateTime, parseLocalDateTime, parsePlainDate, plainDate, timeOf,
  type ITimeService,
} from "@open-workspace/intl/time";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { BusySource } from "@open-workspace/server-core/busy";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { SharedPlaces } from "@open-workspace/server-core/directory";
import type { Events } from "@open-workspace/server-core/events";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { LearningCapturePort } from "@open-workspace/server-core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { ResourceLinkResolveItem } from "@open-workspace/server-core/resource-links";
import type { CreateTaskFromSourceInput, SpaceTodoItem, SpaceTodoProposal, SpaceTodos } from "@open-workspace/server-core/space-todos";
import { LIST, TODO, todoEvents, todoOperations, type ListAccess, type PersonView, type TodoAccess, type TodoListView, type TodoView } from "./definitions.ts";
import { meetingTodos } from "./meeting-todos.ts";
import { requireAccepted, type DelegateInput, type ReviewInput, type todoAgentWork } from "./agent-work.ts";
import { primaryList, PRIMARY_TITLE, type TodoCreator, type TodoDue, type TodoListRecord, type TodoPlanned, type TodoRecord, type TodoRepeat, type TodoRepository, type TodoSource, type TodoStore } from "./repository.ts";

/*
 * Lists and to-dos (L2): what the page and programs both call, under the same checks (CAL-001 to CAL-007, CAL-020 to
 * CAL-032). Who may see what:
 *
 * - A list is its owner's and of those it is shared with, by grants on `todos.list` in the authorization service: a
 *   viewer reads its to-dos, an editor also puts and changes them.
 * - A to-do is seen by its owner (whose list it is in), by those its list is shared with, by its related members, and
 *   by the one it is assigned to while it waits in their pending (CAL-032). Related members change it only when its
 *   owner lets them. A step goes by its parent.
 * - Its source is a reference under its own access: asked of the authorization service, and so of the source's
 *   module, each time the to-do is read. Adding someone to a to-do grants them nothing of it (CAL-007, CAL-013).
 *
 * A due date without a time is a date in its owner's zone; with a time, and a planned block, it is a wall clock in a
 * zone that keeps its instant (CAL-024). The two are never moved together (decision 0029).
 */

const DAY = 86_400_000;
/** The longest range the calendar reads at once, as calendar.event.list allows. */
const LONGEST_RANGE = 400 * DAY;
/** How far a repetition is looked through for its next occurrence: a yearly rule on the 29th of February needs years. */
const LOOKAHEAD = 2000;
/** The reminder's lead when the setting is not there, as Google Calendar's default notification: 30 minutes before. */
export const DEFAULT_REMINDER_MINUTES = 30;

type ListView = "all" | "open" | "pending" | "overdue" | "today" | "upcoming" | "undated" | "assigned" | "shared" | "starred" | "done";

interface ConfirmInput { item: string; title?: string; due?: string | null; dueTimeZone?: TimeZoneId; list?: string; expectedVersion?: number; message?: string }
interface FollowInput { item: string; following: boolean; message?: string }

interface ItemInput {
  projectAssignee?: string;
  title?: string; notes?: string; list?: string; due?: string | null; dueTimeZone?: TimeZoneId; planned?: { start: string; end: string; timeZone?: TimeZoneId } | null;
  repeat?: string | null; busy?: boolean; starred?: boolean; parent?: string | null; related?: string[]; source?: TodoSource; proposed?: boolean; position?: number;
  membersCanEdit?: boolean; expectedVersion?: number;
}

function invalid(message: string, guidance?: ConstructorParameters<typeof WorkspaceError>[2]): never {
  throw new WorkspaceError("invalid_input", message, guidance);
}
const notFound = () => new WorkspaceError("not_found", "There is no such to-do, or you cannot see it. todos.item.list lists the ones you can.", { hintCapabilities: ["todos.item.list"] });
const listNotFound = () => new WorkspaceError("not_found", "There is no such list, or it is not shared with you. todos.list.list names yours.", { hintCapabilities: ["todos.list.list"] });

const primaryOwner = (id: string) => id.startsWith("primary:") ? id.slice("primary:".length) : undefined;

const rank = { read: 0, edit: 1, manage: 2 } as const;
const higher = (left: TodoAccess | undefined, right: TodoAccess | undefined) => !left ? right : !right ? left : rank[left] >= rank[right] ? left : right;
const listLevelOf = (role: Role | undefined): ListAccess | undefined =>
  role === "manager" || role === "editor" ? "write" : role === "viewer" || role === "commenter" ? "read" : undefined;

export interface TodoService {
  capabilities: Capability[];
  readableTodo(context: ExecutionContext, id: string): Promise<TodoRecord>;
  indexRevisions(context: ExecutionContext, ids: string[]): Promise<Map<string, string | undefined>>;
  meetingTodos: ReturnType<typeof meetingTodos>;
  /** A Chat space's shared task board and commitment proposals (CA4, AGH-230 to AGH-234). */
  spaceTodos: SpaceTodos;
  /** The open planned blocks that make people busy, for the calendar's free and busy. */
  busy: BusySource;
  /** The people a person shares a to-do with, for the directory. */
  places: SharedPlaces;
  /** Sends a reminder of a to-do due at an instant, if it is still open and still due then. */
  remind(input: { item: string; at: number }, context: ExecutionContext): Promise<{ told: string[] }>;
  /** Surfaces a task due today or overdue into the Part K Attention inbox (P1 by default; P0 for process deadlines). */
  notifyDueAttention(context: ExecutionContext, before: TodoRecord | undefined, after: TodoRecord): Promise<boolean>;
  /** Sweeps open tasks with due dates and surfaces any that rolled into due-today or overdue (idempotent per day). */
  sweepDueAttention(workspace?: string): Promise<{ checked: number; notified: number }>;
  /** Batch-resolves `todos.item` resource links for one caller under Todos' real access rules (LK2; CHAT-129). */
  resolveResourceLinks(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]>;
}

export function todoService(options: {
  projects?: () => ProjectSchedules | undefined;
  repository: TodoRepository; events: Events; time: ITimeService; authorization?: Authorization; memberships?: Memberships; notifications?: Notifications;
  localization?: LocalizationService;
  checkMinutes?: (context: ExecutionContext, id: string) => Promise<void>;
  canReadMessage?: (context: ExecutionContext, conversation: string, message: string, thread?: string) => Promise<boolean>;
  taskCard?: (context: ExecutionContext, conversation: string, message: string, item: string) => Promise<{ id: string; thread?: string } | undefined>;
  canReadMailbox?: (context: ExecutionContext, mailbox: string) => Promise<boolean>;
  learningCapture?: () => LearningCapturePort | undefined;
  agentWork?: ReturnType<typeof todoAgentWork>;
  /** Asks for a reminder at an instant (milliseconds), as a task. Without tasks there are no reminders. */
  schedule?: (context: ExecutionContext, item: string, dueAt: number) => Promise<void>;
}): TodoService {
  const { repository, events, time, authorization, memberships, notifications, schedule } = options;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const now = () => epochMilliseconds(time.now());
  const ref = (workspace: string, type: string, id: string) => ({ workspace, type, id });

  /* ---- Who people are. ---- */
  async function names(workspace: string, ids: string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids)];
    if (!memberships || !wanted.length) return new Map(wanted.map((id) => [id, id]));
    return new Map((await memberships.people(workspace, wanted)).map((person) => [person.id, person.name]));
  }
  async function members(workspace: string, ids: string[]): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (!memberships || !unique.length) return unique;
    const found = await names(workspace, unique);
    const missing = unique.filter((id) => !found.has(id));
    if (missing.length) invalid(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in this organization: only its members are added to a to-do. organization.people.search finds them.`, { hintCapabilities: ["organization.people.search"] });
    return unique;
  }
  const personView = (id: string, known: Map<string, string>): PersonView => ({ id, ...(known.get(id) ? { name: known.get(id) } : {}) });
  function creatorOf(context: ExecutionContext): TodoCreator {
    if (context.delegation) return { kind: "app", id: context.delegation.client, name: context.delegation.name, for: context.actor.id };
    if (context.actor.agent) return { kind: "agent", id: context.actor.agent.id, name: context.actor.agent.name, for: context.actor.id };
    if (context.actor.kind === "agent") return { kind: "agent", id: context.actor.id, name: context.actor.name };
    return { kind: "person", id: context.actor.id, name: context.actor.name };
  }

  function track(context: ExecutionContext, next: TodoRecord, fields: string[], previous?: TodoRecord) {
    const span = (item?: TodoRecord) => item?.planned ? item.planned.start + " – " + item.planned.end : item?.due?.date;
    const changed = span(previous) !== span(next) && previous;
    // Older records have an authoritative creator but no edit trail before tracking began.
    const history = previous?.scheduleChanges ?? (previous ? [{
      by: previous.createdBy.id, name: previous.createdBy.name, at: instant(previous.createdAt), fields: ["created"],
    }] : []);
    next.scheduleChanges = [...history, {
      by: context.actor.id, name: context.actor.name, at: instant(next.updatedAt), fields,
      ...(changed && { from: span(previous), to: span(next) }),
    }];
  }

  /* ---- Times. ---- */
  const zoneOf = (given: TimeZoneId | undefined, context: ExecutionContext): TimeZoneId => {
    const zone = given ?? context.localization?.timeZone;
    if (!zone) invalid("Name the time zone: the caller has none of their own here.");
    if (!time.isZone(zone)) invalid(`"${zone}" is not a time zone this server knows. calendar.timezone.list names them.`, { hintCapabilities: ["calendar.timezone.list"] });
    return zone;
  };
  const at = (local: LocalDateTime, zone: TimeZoneId) => epochMilliseconds(time.toInstant(local, zone, icalendarDstPolicy).instant!);
  function dueOf(value: string, zone: TimeZoneId | undefined, context: ExecutionContext): TodoDue {
    if (isPlainDate(value)) {
      if (zone !== undefined) invalid("dueTimeZone is for a due time: a due date without a time is a date wherever its owner is.");
      return { date: plainDate(parsePlainDate(value)) };
    }
    if (!isLocalDateTime(value)) invalid("due is a date such as 2026-11-27, or a local date and time such as 2026-11-27T17:00, with no zone or offset.");
    const local = localDateTime(parseLocalDateTime(value));
    return { date: dateOf(local), time: timeOf(local), timeZone: zoneOf(zone, context) };
  }
  const dueLocal = (due: TodoDue): LocalDateTime => "time" in due ? `${due.date}T${due.time}` as LocalDateTime : `${due.date}T00:00:00` as LocalDateTime;
  const dueKey = (due: TodoDue): string => "time" in due ? dueLocal(due) : due.date;
  const dueAt = (due: TodoDue | undefined) => due && "time" in due ? at(dueLocal(due), due.timeZone) : undefined;
  function plannedOf(input: { start: string; end: string; timeZone?: TimeZoneId }, context: ExecutionContext) {
    if (!isLocalDateTime(input.start) || !isLocalDateTime(input.end)) invalid("A planned block's start and end are local dates and times, such as 2026-11-26T14:00, with no zone or offset.");
    const planned: TodoPlanned = { start: localDateTime(parseLocalDateTime(input.start)), end: localDateTime(parseLocalDateTime(input.end)), timeZone: zoneOf(input.timeZone, context) };
    const from = at(planned.start, planned.timeZone), to = at(planned.end, planned.timeZone);
    if (to <= from) invalid("A planned block ends after it starts.");
    return { planned, plannedFrom: from, plannedTo: to };
  }
  function checkedRule(rule: string): string {
    const text = rule.trim().replace(/^RRULE:/i, "");
    try { parseRecurrence(text); } catch (problem) { invalid(`The repetition is not an RRULE this server reads: ${(problem as Error).message}`); }
    return text;
  }
  /** The first occurrence of a series after a due, as a due of the same kind; none when the rule has ended. */
  function nextDue(repeat: TodoRepeat, after: string, like: TodoDue): TodoDue | undefined {
    const zone = "time" in like ? like.timeZone : "UTC";
    const local = (key: string) => (isPlainDate(key) ? `${key}T00:00:00` : key) as LocalDateTime;
    const start = local(repeat.start), past = local(after);
    let seen = 0;
    for (const occurrence of localOccurrences({ start, recurrence: repeat.rule }, (value) => at(value, zone))) {
      if (++seen > LOOKAHEAD) return undefined;
      if (occurrence <= past) continue;
      return "time" in like ? { date: dateOf(occurrence), time: timeOf(occurrence), timeZone: like.timeZone } : { date: dateOf(occurrence) };
    }
    return undefined;
  }
  /** A planned block moved by as many days as its to-do's due date moved: a repeating one's next occurrence (CAL-005). */
  function shifted(record: TodoRecord, from: TodoDue, to: TodoDue): Pick<TodoRecord, "planned" | "plannedFrom" | "plannedTo"> {
    if (!record.planned) return {};
    const days = daysBetween(from.date, to.date);
    const planned = { ...record.planned, start: addLocal(record.planned.start, days * DAY), end: addLocal(record.planned.end, days * DAY) };
    return { planned, plannedFrom: at(planned.start, planned.timeZone), plannedTo: at(planned.end, planned.timeZone) };
  }

  /* ---- Lists and who reaches them. ---- */
  function projectList(workspace: string, item: Omit<ProjectSchedule, "members">): TodoListRecord {
    return { workspace, id: item.id, title: item.title, owner: item.owner, primary: false, version: 0, createdAt: 0, updatedAt: 0 };
  }
  async function listRecord(workspace: string, id: string, context?: ExecutionContext): Promise<TodoListRecord | undefined> {
    if (context && scheduleProjectId(id)) {
      const scope = await options.projects?.()?.get(context, id);
      if (!scope) return;
      const stored = await repository.list(workspace, id);
      return stored ? { ...stored, title: scope.title, owner: scope.owner } : projectList(workspace, scope);
    }
    const kept = await repository.list(workspace, id);
    if (kept) return kept;
    const owner = primaryOwner(id);
    if (!owner) return undefined;
    return { id, workspace, owner, title: PRIMARY_TITLE, primary: true, version: 0, createdAt: 0, updatedAt: 0 };
  }
  const roleOn = (context: ExecutionContext, type: string, id: string) =>
    authorization ? authorization.check(context, ref(context.workspace, type, id), "read").then((reach) => reach.role, () => undefined) : Promise.resolve(undefined);
  async function listLevel(context: ExecutionContext, list: TodoListRecord): Promise<ListAccess | undefined> {
    if (context.actor.kind === "system") return undefined;
    // A space's shared list follows conversation membership strictly via authorization (AGH-231): even the person who
    // triggered its creation loses access once they leave the space.
    if (scheduleProjectId(list.id)) return (await options.projects?.()?.get(context, list.id))?.access;
    if (spaceIdOfTodoList(list.id)) return listLevelOf(await roleOn(context, LIST, list.id));
    if (list.owner === context.actor.id) return "manage";
    return listLevelOf(await roleOn(context, LIST, list.id));
  }
  async function requireList(context: ExecutionContext, id: string, needed: ListAccess) {
    const list = await listRecord(context.workspace, id, context);
    const level = list && await listLevel(context, list);
    if (!list || !level) throw listNotFound();
    if (needed !== "read" && level === "read") throw new WorkspaceError("forbidden", "This list is shared with you to read: you cannot add or change its to-dos. Ask its owner.");
    if (needed === "manage" && level !== "manage") throw new WorkspaceError("forbidden", "Only the list's owner changes it and whom it is shared with.");
    return { list, level };
  }
  /** A list kept once something is put in it or changed about it. */
  async function keptList(store: TodoStore, list: TodoListRecord): Promise<TodoListRecord> {
    if (list.version > 0) return list;
    const stamp = now();
    const kept = { ...list, version: 1, createdAt: stamp, updatedAt: stamp };
    await store.putList(kept);
    return kept;
  }
  async function listView(context: ExecutionContext, list: TodoListRecord, level: ListAccess, known?: Map<string, string>): Promise<TodoListView> {
    const owners = known ?? await names(context.workspace, [list.owner]);
    const conversation = spaceIdOfTodoList(list.id);
    return { id: list.id, title: list.title, owner: personView(list.owner, owners), primary: list.primary, ...(conversation ? { conversation } : {}), access: level, version: list.version };
  }
  async function reachableLists(context: ExecutionContext): Promise<{ list: TodoListRecord; level: ListAccess }[]> {
    const own = (await repository.lists(context.workspace, context.actor.id)).filter((list) => !spaceIdOfTodoList(list.id) && !scheduleProjectId(list.id));
    const found: { list: TodoListRecord; level: ListAccess }[] = [];
    if (!own.some((list) => list.primary)) found.push({ list: (await listRecord(context.workspace, primaryList(context.actor.id)))!, level: "manage" });
    for (const list of own) found.push({ list, level: "manage" });
    const shared = await sharedLists(context, new Set(found.map((entry) => entry.list.id)));
    return [...found, ...shared.sort((left, right) => left.list.title.localeCompare(right.list.title))];
  }
  async function sharedLists(context: ExecutionContext, seen?: Set<string>) {
    const shared: { list: TodoListRecord; level: ListAccess }[] = [];
    for (const scope of await options.projects?.()?.list(context) ?? []) {
      if (!seen?.has(scope.id)) shared.push({ list: projectList(context.workspace, scope), level: scope.access });
    }
    for (const id of authorization ? await authorization.sharedWith(context, LIST) : []) {
      if (scheduleProjectId(id)) continue;
      if (seen?.has(id)) continue;
      const list = await listRecord(context.workspace, id, context);
      const level = list && await listLevel(context, list);
      if (list && level && level !== "manage") shared.push({ list, level });
    }
    return shared;
  }

  /* ---- To-dos and who reaches them. ---- */
  /** What someone may do with a to-do by its own rules, a step by its parent's: owner, list, related member, assignee. */
  async function levelOf(context: ExecutionContext, record: TodoRecord, checked?: { list: TodoListRecord; level?: ListAccess }): Promise<TodoAccess | undefined> {
    if (context.actor.kind === "system") return undefined;
    const holder = record.parent ? await repository.todo(record.workspace, record.parent) ?? record : record;
    const me = context.actor.id;
    if (scheduleProjectId(holder.list)) {
      const level = checked ? checked.level : (await options.projects?.()?.get(context, holder.list))?.access;
      return level === "write" ? "edit" : level;
    }
    if (holder.owner === me) return "manage";
    let level: TodoAccess | undefined;
    if (holder.related.includes(me)) level = holder.membersCanEdit ? "edit" : "read";
    if (holder.assignedTo === me && holder.state === "pending") level = higher(level, "read");
    const list = checked ? checked.list : await listRecord(record.workspace, holder.list);
    const onList = checked ? checked.level : list && await listLevel(context, list);
    // On a space's shared task board, pending proposals stay private to their owner (or assignee/assigner) until
    // confirmed (AGH-230, HAT-84), while every member sees open and done items and only the owner changes them (AGH-231, AGH-234).
    if (list && spaceIdOfTodoList(list.id)) {
      if (holder.state === "pending") return holder.assignedTo === me || holder.assignedBy === me ? "read" : undefined;
      if (onList) level = higher(level, "read");
      return level;
    }
    if (onList === "write") level = higher(level, "edit");
    else if (onList === "read") level = higher(level, "read");
    return level;
  }
  /** The to-do and what the caller may do with it; not found when they may not see it. A person's agent is held to its own rules too. */
  async function reach(context: ExecutionContext, id: string, needed: TodoAccess = "read") {
    const record = await repository.todo(context.workspace, id);
    if (!record || !visibleState(context, record)) throw notFound();
    const level = await levelOf(context, record);
    if (!level) throw notFound();
    if (context.actor.agent && authorization) await authorization.check(context, ref(context.workspace, TODO, id), needed === "read" ? "read" : "edit");
    if (rank[level] < rank[needed]) {
      throw new WorkspaceError("forbidden", needed === "manage" ? "Only the to-do's owner does that." : "You may see this to-do and not change it: its owner has not let related members change it.");
    }
    return { record, level };
  }

  if (authorization) {
    authorization.register({
      type: LIST,
      reviewActions: ["read", "create_child", "manage_access"],
      async reviewResources(context, id) {
        if (id) {
          const list = await listRecord(context.workspace, id, context);
          return new Map(list ? [[id, list.title]] : []);
        }
        const reachable = await reachableLists(context);
        return new Map(reachable.map(({ list }) => [list.id, list.title]));
      },
      async resolve(workspace, ids, context) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          if (scheduleProjectId(id)) {
            const scope = await options.projects?.()?.get(context, id);
            if (scope) placed.set(id, { owner: "", parents: [], boundary: { id, role: scope.access === "write" ? "editor" : "viewer" } });
            continue;
          }
          const list = await listRecord(workspace, id);
          if (!list) continue;
          // Once a space list's initial conversation grant is recorded (version >= 1), a boundary without a fixed role
          // removes the creator's lasting owner bypass so access follows conversation membership strictly (AGH-231).
          placed.set(id, spaceIdOfTodoList(list.id) && list.version >= 1
            ? { owner: list.owner, parents: [], boundary: { id: list.id } }
            : { owner: list.owner, parents: [] });
        }
        return placed;
      },
    });
    authorization.register({
      type: TODO,
      reviewActions: ["read", "edit"],
      async reviewCatalog(context, id, _departments, source, readable) {
        const { workspace, actor } = context;
        const candidates = id ? [await repository.todo(workspace, id)] : [
          ...await repository.inLists(workspace, await readable(LIST)),
          ...await repository.owned(workspace, actor.id),
          ...await repository.involving(workspace, actor.id),
        ];
        const names = new Map<string, string>();
        const origins = new Map<string, string>();
        const placements = new Map<string, Placement>();
        const lists = new Map<string, TodoListRecord>();
        for (const record of candidates) {
          if (!record || names.has(record.id) || !visibleState(context, record)) continue;
          const list = lists.get(record.list) ?? await listRecord(workspace, record.list);
          if (!list) continue;
          lists.set(list.id, list);
          const parent = await source(LIST, list.id);
          const level = list.owner === actor.id && !spaceIdOfTodoList(list.id) && !scheduleProjectId(list.id) ? "manage" : listLevelOf(parent.role);
          placements.set(record.id, await itemPlacement(context, record, { list, level }));
          names.set(record.id, record.title);
          if (level) origins.set(record.id, list.title);
        }
        return { placements, names, origins };
      },
      async resolve(workspace, ids, context) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          const record = await repository.todo(workspace, id);
          if (record && visibleState(context, record)) placed.set(id, await itemPlacement(context, record));
        }
        return placed;
      },
    });
  }

  function visibleState(context: ExecutionContext, record: TodoRecord) {
    return record.state !== "dismissed" || record.owner === context.actor.id;
  }

  async function itemPlacement(context: ExecutionContext, record: TodoRecord, checked?: { list: TodoListRecord; level?: ListAccess }): Promise<Placement> {
    const holder = record.parent ? await repository.todo(record.workspace, record.parent) ?? record : record;
    const level = await levelOf(context, record, checked);
    const role: Role | undefined = level === "manage" ? "manager" : level === "edit" ? "editor" : level === "read" ? "viewer" : undefined;
    const me = context.actor.id;
    const assigned = holder.related.includes(me) || holder.assignedTo === me || holder.assignedBy === me;
    return { owner: scheduleProjectId(holder.list) ? "" : holder.owner, parents: [], boundary: {
      ...(scheduleProjectId(holder.list) && !role && { hidden: true }),
      id: `todos:${record.list}`, reviewSource: holder.owner === me ? "owner" : assigned ? "assignment" : "parent",
      ...(role ? { role } : {}), actions: { trash: false, move: false, share: false },
    } };
  }

  /* ---- To-dos as they are shown. ---- */
  async function sourceView(context: ExecutionContext, record: TodoRecord, source: TodoSource, cache: Map<string, boolean>): Promise<TodoView["source"]> {
    const message = source.type === "chat.conversation" && source.anchor?.kind === "message" ? source.anchor : undefined;
    const key = JSON.stringify([source.type, source.id, message?.thread, message?.id]);
    let open = cache.get(key);
    if (open === undefined) {
      if (message) open = !!options.canReadMessage && await options.canReadMessage(context, source.id, message.id, message.thread);
      else if (source.type === "mail.mailbox") open = !!options.canReadMailbox && await options.canReadMailbox(context, source.id);
      else open = source.type === "minutes.summary" ? !!options.checkMinutes && await options.checkMinutes(context, source.id).then(() => true, () => false) : authorization
        ? await authorization.check(context, ref(context.workspace, source.type, source.id), "read").then(() => true, () => false)
        : record.createdBy.for === context.actor.id || record.createdBy.id === context.actor.id;
      cache.set(key, open);
    }
    return open ? { type: source.type, id: source.id, ...(source.anchor ? { anchor: source.anchor } : {}), available: true } : { type: source.type, available: false };
  }
  function overdue(record: TodoRecord, zone: TimeZoneId): boolean {
    if (record.state !== "open" || !record.due) return false;
    const due = dueAt(record.due);
    return due !== undefined ? due < now() : record.due.date < time.today(zone);
  }
  function afterDue(record: TodoRecord): boolean {
    if (!record.planned || !record.due || record.plannedFrom === undefined) return false;
    const due = dueAt(record.due);
    return due !== undefined ? record.plannedFrom > due : dateOf(record.planned.start) > record.due.date;
  }
  /** The to-dos as shown. `steps` are every step of them, when the caller read them already; else they are read here. */
  async function views(context: ExecutionContext, records: { record: TodoRecord; level: TodoAccess }[], zone: TimeZoneId, steps?: TodoRecord[], detail = false): Promise<TodoView[]> {
    const stepsOf = new Map<string, TodoRecord[]>();
    for (const { record } of records) if (!record.parent) stepsOf.set(record.id, []);
    if (steps) {
      for (const step of steps) if (step.parent) stepsOf.get(step.parent)?.push(step);
    } else {
      for (const parent of stepsOf.keys()) stepsOf.set(parent, await repository.steps(context.workspace, parent));
    }
    const known = await names(context.workspace, records.flatMap(({ record }) => [record.owner, ...record.related, ...record.assignedTo ? [record.assignedTo] : [], ...record.assignedBy ? [record.assignedBy] : []]));
    const sources = new Map<string, boolean>();
    const shown: TodoView[] = [];
    const agentView = options.agentWork?.viewsFor(context);
    for (const { record, level } of records) {
      const own = (stepsOf.get(record.id) ?? []).filter((step) => step.state !== "dismissed");
      const due = record.due && dueAt(record.due);
      const latestRules = new Map(record.ruleChanges?.map(change => [change.rule, change]));
      const follower = record.followers?.find(entry => entry.person === context.actor.id);
      const space = spaceIdOfTodoList(record.list);
      // The card is a private shortcut for this reader. A real source always wins.
      const origin = record.source ?? (space && follower?.card
        ? { type: "chat.conversation", id: space, anchor: { kind: "message", ...follower.card } }
        : undefined);
      const source = origin && await sourceView(context, record, origin, sources);
      shown.push({
        id: record.id, list: record.list, owner: personView(record.owner, known), title: record.title, ...(record.notes ? { notes: record.notes } : {}), state: record.state,
        ...(record.due ? { due: { ...record.due, ...(due !== undefined ? { at: instant(due) } : {}) } } : {}), overdue: overdue(record, zone),
        ...(record.planned && record.plannedFrom !== undefined && record.plannedTo !== undefined
          ? { planned: { ...record.planned, startAt: instant(record.plannedFrom), endAt: instant(record.plannedTo), afterDue: afterDue(record) } } : {}),
        busy: record.busy, starred: Boolean(record.starred), ...(record.repeat ? { repeat: { rule: record.repeat.rule } } : {}), ...(record.series ? { series: record.series } : {}),
        ...(follower && { following: true }),
        ...(record.parent ? { parent: record.parent } : {}), position: record.position,
        steps: { total: own.length, done: own.filter((step) => step.state === "done").length },
        related: record.related.map((id) => personView(id, known)), membersCanEdit: record.membersCanEdit,
        ...(record.assignedTo ? { assignedTo: personView(record.assignedTo, known) } : {}), ...(record.assignedBy ? { assignedBy: personView(record.assignedBy, known) } : {}),
        ...(source ? { source } : {}), ...(record.state === "pending" && record.meetingProposal?.changed && { sourceChanged: true }),
        ...(record.meetingProposal?.acceptedInMeeting && { acceptedInMeeting: true }),
        ...(latestRules.size > 0 && record.owner === context.actor.id && { ruleChanges: [...latestRules.values()].map(change => ({ rule: change.rule, agent: change.agent, at: instant(change.at),
          canUndo: record.state === "open" && !(change.rule === "organizedMeeting" && record.agentWork) })) }),
        ...(agentView && await agentView(record)),
        ...(detail && { scheduleChanges: record.scheduleChanges ?? [{
          by: record.createdBy.id, name: record.createdBy.name, at: instant(record.createdAt), fields: ["created"],
        }] }),
        createdBy: record.createdBy, createdAt: instant(record.createdAt), updatedAt: instant(record.updatedAt),
        ...(record.completedAt !== undefined ? { completedAt: instant(record.completedAt) } : {}), ...(record.completedBy ? { completedBy: record.completedBy } : {}),
        version: record.version, access: level,
      });
    }
    return shown;
  }
  const one = async (context: ExecutionContext, record: TodoRecord, level: TodoAccess, zone?: TimeZoneId) =>
    (await views(context, [{ record, level }], zone ?? context.localization?.timeZone ?? "UTC", undefined, true))[0];

  /* ---- Changes. ---- */
  const publish = (context: ExecutionContext, type: string, record: TodoRecord, data: object = {}) =>
    events.publish(context, type, { item: record.id, list: record.list, ...data }, { subject: record.id });
  /** Related members are told when a to-do is done, opened again or its dates change, by whoever did it (CAL-007). */
  async function tell(store: TodoStore, context: ExecutionContext, record: TodoRecord, what: "done" | "reopened" | "dates") {
    const holder = record.parent ? await store.todo(record.workspace, record.parent) ?? record : record;
    const recipients = [...new Set([holder.owner, ...holder.related])].filter((id) => id !== context.actor.id);
    if (!notifications || !recipients.length) return;
    await notifications.notify(context, {
      recipients, app: "todos", category: "change", key: `todos:${record.id}:${what}:${record.version}`, actor: context.actor.id,
      link: `/#/calendar/tasks/item/${record.id}`, resource: { type: TODO, id: record.id },
      title: { id: `todos.notify.${what}`, params: { actor: { person: context.actor.id }, title: record.title } },
    });
  }
  async function mentioned(context: ExecutionContext, record: TodoRecord, added: string[]) {
    for (const person of added) {
      const data: MentionCreated = {
        mention: { kind: "person", id: person, resource: ref(context.workspace, TODO, record.id) },
        author: { id: context.actor.id, kind: context.actor.kind, ...(context.actor.agent ? { for: context.actor.id } : {}) }, readable: true,
      };
      await events.publish(context, todoEvents.mention.type, data, { subject: record.id });
    }
  }
  /**
   * Whoever is no longer related, or was related to a to-do that is deleted: one who was not told of being added yet
   * is not told any more, since the notifications module holds a mention for the organization's delay (MN1).
   */
  async function unmentioned(context: ExecutionContext, record: TodoRecord, removed: string[]) {
    for (const person of removed) {
      const data: MentionRemoved = { mention: { kind: "person", id: person, resource: ref(context.workspace, TODO, record.id) } };
      await events.publish(context, todoEvents.mentionRemoved.type, data, { subject: record.id });
    }
  }
  async function remindLater(context: ExecutionContext, before: TodoRecord | undefined, after: TodoRecord) {
    const due = after.state === "open" ? dueAt(after.due) : undefined;
    if (schedule && due !== undefined && !(before && before.state === "open" && dueAt(before.due) === due)) {
      await schedule(context, after.id, due).catch(() => undefined);
    }
    await notifyDueAttention(context, before, after);
  }
  /** Surfaces tasks due today or overdue into the Part K Attention inbox (P1 by default; P0 for process deadlines). */
  async function notifyDueAttention(context: ExecutionContext, before: TodoRecord | undefined, after: TodoRecord): Promise<boolean> {
    if (!notifications || after.state !== "open" || !after.due) return false;
    const zone = context.localization?.timeZone
      ?? (await options.localization?.resolve({ workspace: after.workspace, user: after.owner }).catch(() => undefined))?.timeZone
      ?? "UTC";
    const today = time.today(zone);
    const isOverdue = overdue(after, zone);
    const isDueToday = after.due.date === today;
    if (!isOverdue && !isDueToday) return false;
    if (before && before.state === "open" && before.due?.date === after.due.date && dueAt(before.due) === dueAt(after.due)) return false;
    const isProcessDeadline = after.source?.type === "approvals.request" || after.source?.type === "forms.form" || after.source?.type === "automation.run";
    const deadlineAt = dueAt(after.due) ?? Date.parse(`${after.due.date}T23:59:59.000Z`);
    const keyDate = isOverdue ? today : after.due.date;
    const fingerprint = createHash("sha256").update(`todos.item.complete:${after.id}:${after.version}`).digest("hex").slice(0, 16);
    const delivered = await notifications.notify(context, {
      recipients: [after.owner],
      includeActor: true,
      app: "todos",
      category: "reminder",
      key: `todos:${after.id}:due:${keyDate}`,
      link: `/#/calendar/tasks/item/${after.id}`,
      resource: { type: TODO, id: after.id },
      title: isOverdue
        ? { id: "todos.notify.overdue", params: { title: after.title, date: after.due.date } }
        : { id: "todos.notify.dueToday", params: { title: after.title } },
      urgency: isProcessDeadline ? "high" : "normal",
      attention: {
        kind: "todos.task.due",
        level: isProcessDeadline ? "P0" : "P1",
        levelReason: isProcessDeadline
          ? "Process deadline task due today or overdue"
          : isOverdue
            ? `Task overdue since ${after.due.date}`
            : "Task due today",
        decision: true,
        deadlineAt,
        actions: [
          {
            id: "complete",
            label: "Mark completed",
            capability: "todos.item.complete",
            input: { item: after.id },
            fingerprint,
            primary: true,
          },
        ],
        account: after.notes ?? `Task "${after.title}" is ${isOverdue ? "overdue" : "due today"} (${after.due.date}).`,
        secondLevelLinks: [{ kind: "task", label: "Open in Tasks", href: `/#/calendar/tasks/item/${after.id}` }],
        canUndo: true,
      },
    }).catch(() => ({ told: [] as string[] }));
    return delivered.told.length > 0;
  }
  function checkVersion(record: TodoRecord, expected: number | undefined) {
    if (expected !== undefined && record.version !== expected) throw new WorkspaceError("conflict", `This to-do is at version ${record.version}. Read it again and make the change from there.`);
  }
  async function positionIn(store: TodoStore, record: Pick<TodoRecord, "workspace" | "list" | "owner" | "parent">): Promise<number> {
    if (record.parent) {
      const steps = await store.steps(record.workspace, record.parent);
      return steps.length ? Math.max(...steps.map((step) => step.position)) + 1 : 0;
    }
    // A new to-do goes at the top of its list, as Google Tasks puts it.
    const top = (await store.inLists(record.workspace, [record.list])).filter((todo) => !todo.parent);
    return top.length ? Math.min(...top.map((todo) => todo.position)) - 1 : 0;
  }
  async function checkedSource(context: ExecutionContext, source: TodoSource): Promise<TodoSource> {
    if (source.type === "chat.conversation" && source.anchor?.kind === "message" && !await options.canReadMessage?.(context, source.id, source.anchor.id, source.anchor.thread))
      throw new WorkspaceError("not_found", "The source message is no longer readable.");
    if (source.type === "mail.mailbox") {
      if (!await options.canReadMailbox?.(context, source.id)) {
        throw new WorkspaceError("not_found", "There is no such mailbox, or you cannot read it: a to-do keeps only a source its maker may read.");
      }
      return { type: source.type, id: source.id, ...(source.anchor ? { anchor: source.anchor } : {}) };
    }
    if (authorization) {
      await authorization.check(context, ref(context.workspace, source.type, source.id), "read").catch(() => {
        throw new WorkspaceError("not_found", "There is no such source, or you cannot read it: a to-do keeps only a source its maker may read.");
      });
    }
    return { type: source.type, id: source.id, ...(source.anchor ? { anchor: source.anchor } : {}) };
  }
  async function checkedParent(context: ExecutionContext, parent: string, self?: TodoRecord) {
    const { record } = await reach(context, parent, "edit");
    if (record.parent) invalid("Steps go one level deep: that to-do is a step itself.");
    if (self && record.id === self.id) invalid("A to-do is not a step of itself.");
    if (self && (await repository.steps(context.workspace, self.id)).length) invalid("This to-do has steps of its own, and steps go one level deep.");
    if (self?.repeat) invalid("A repeating to-do is not made a step; stop its repetition first.");
    return record;
  }

  async function complete(context: ExecutionContext, input: { item: string; steps?: "complete" | "leave"; skip?: boolean }) {
    const { record, level } = await reach(context, input.item, "edit");
    if (spaceIdOfTodoList(record.list) && record.owner !== context.actor.id) {
      throw new WorkspaceError("forbidden", "Only the to-do's owner can mark it done.");
    }
    if (record.state !== "open") {
      if (record.state === "done") return { item: await one(context, record, level) };
      throw new WorkspaceError("conflict", "Only an open to-do is finished: confirm a pending one first.", { hintCapabilities: ["todos.item.confirm"] });
    }
    if (input.skip && !record.repeat) invalid("Only an occurrence of a repeating to-do is skipped.");
    const open = record.parent ? [] : (await repository.steps(context.workspace, record.id)).filter((step) => step.state === "open");
    if (open.length && !input.skip && !input.steps) {
      invalid(`This to-do has ${open.length} open ${open.length === 1 ? "step" : "steps"}. Say whether to finish ${open.length === 1 ? "it" : "them"} too: steps complete or leave.`, { detail: { openSteps: open.length, choices: ["complete", "leave"] } });
    }
    const stamp = now();
    const next = record.repeat && record.due ? nextDue(record.repeat, dueKey(record.due), record.due) : undefined;
    const result = await repository.atomically(async (store) => {
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again.");
      requireAccepted(context, current);
      if (input.skip) {
        if (!next) invalid("This is the repetition's last occurrence: there is no next one to skip to.");
        const moved: TodoRecord = { ...current, due: next, ...shifted(current, current.due!, next), repeat: { ...current.repeat!, after: dueKey(current.due!) }, version: current.version + 1, updatedAt: stamp };
        delete moved.agentWork;
        delete moved.ruleChanges;
        delete moved.heldRules;
        track(context, moved, ["skipped"], current);
        await store.putTodo(moved);
        await publish(context, todoEvents.completed.type, moved, { skipped: true });
        return { item: moved };
      }
      const done: TodoRecord = { ...current, state: "done", completedAt: stamp, completedBy: context.actor.id, version: current.version + 1, updatedAt: stamp };
      track(context, done, ["done"], current);
      await store.putTodo(done);
      if (input.steps === "complete") {
        for (const step of (await store.steps(context.workspace, current.id)).filter(step => step.state === "open")) {
          requireAccepted(context, step);
          const completed: TodoRecord = { ...step, state: "done", completedAt: stamp, completedBy: context.actor.id, version: step.version + 1, updatedAt: stamp };
          track(context, completed, ["done"], step);
          await store.putTodo(completed);
        }
      }
      let made: TodoRecord | undefined;
      if (next && current.due) {
        const id = randomUUID();
        made = {
          ...current, id, due: next, ...shifted(current, current.due, next), repeat: { ...current.repeat!, after: dueKey(current.due) }, series: current.series ?? current.id,
          position: current.position, version: 1, createdAt: stamp, updatedAt: stamp,
        };
        delete made.completedAt;
        delete made.completedBy;
        delete made.followers;
        delete made.agentWork;
        delete made.ruleChanges;
        delete made.heldRules;
        track(context, made, ["created"]);
        await store.putTodo(made);
        // Its steps come along open, as titles to do again.
        let position = 0;
        for (const step of (await store.steps(context.workspace, current.id)).sort((left, right) => left.position - right.position)) {
          await store.putTodo({ id: randomUUID(), workspace: step.workspace, list: made.list, owner: made.owner, title: step.title, state: "open", busy: step.busy, starred: false, parent: id, position: position++, related: [], membersCanEdit: false, createdBy: step.createdBy, version: 1, createdAt: stamp, updatedAt: stamp });
        }
        await publish(context, todoEvents.created.type, made, { state: "open", by: creatorOf(context).kind });
      }
      await publish(context, todoEvents.completed.type, done, made ? { next: made.id } : {});
      await tell(store, context, done, "done");
      return { item: done, ...(made ? { next: made } : {}) };
    });
    if (result.next) await remindLater(context, undefined, result.next);
    if (input.skip) await remindLater(context, record, result.item);
    if (!input.skip) {
      const zone = context.localization?.timeZone ?? "UTC";
      const onTime = !overdue(record, zone);
      if (onTime) {
        await options.learningCapture?.()?.recordAiOutcome(context, {
          app: "todos",
          outcome: "accepted",
          capabilityIds: ["todos.item.complete"],
          objectTypes: [TODO, ...(record.source ? [record.source.type] : [])],
          sourceResourceType: record.source?.type ?? TODO,
          sourceResourceId: record.source?.id ?? record.id,
        }).catch(() => undefined);
      }
    }
    return { item: await one(context, result.item, level), ...(result.next ? { next: await one(context, result.next, level) } : {}) };
  }

  async function create(context: ExecutionContext, input: ItemInput & { title: string }) {
    if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "A to-do is a person's: an agent or a program makes one for the person it acts for.");
    const title = input.title.trim();
    if (!title) invalid("A to-do needs a title.");
    const parent = input.parent ? await checkedParent(context, input.parent) : undefined;
    if (parent && input.list && input.list !== parent.list) invalid("A step is in its parent's list.");
    if (parent && input.repeat) invalid("A step does not repeat; its parent may.");
    const { list } = await requireList(context, parent?.list ?? input.list ?? primaryList(context.actor.id), "write");
    const due = input.due ? dueOf(input.due, input.dueTimeZone, context) : undefined;
    if (!due && input.dueTimeZone) invalid("dueTimeZone is for a due time.");
    const repeat = input.repeat ? checkedRule(input.repeat) : undefined;
    if (repeat && !due) invalid("A repeating to-do needs a due date: its repetition is counted from it.");
    const planned = input.planned ? plannedOf(input.planned, context) : undefined;
    const project = scheduleProjectId(list.id) ? await options.projects?.()?.get(context, list.id) : undefined;
    if (input.projectAssignee && (!project || !project.members.includes(input.projectAssignee))) invalid("Choose a project member.");
    if (project && (input.proposed || input.related?.length || input.repeat)) invalid("Shared project tasks follow project membership and cannot be proposals or repeat.");
    const itemOwner = project ? input.projectAssignee ?? parent?.owner ?? context.actor.id : spaceIdOfTodoList(list.id) ? context.actor.id : list.owner;
    const related = (await members(context.workspace, input.related ?? [])).filter((id) => id !== itemOwner);
    const source = input.source ? await checkedSource(context, input.source) : undefined;
    const pending = Boolean(input.proposed) && !parent;
    const stamp = now();
    const made = await repository.atomically(async (store) => {
      await keptList(store, list);
      const record: TodoRecord = {
        id: randomUUID(), workspace: context.workspace, list: list.id, owner: itemOwner, title, ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        state: pending ? "pending" : "open", ...(due ? { due } : {}), ...(planned ?? {}), busy: input.busy ?? !project, starred: Boolean(input.starred),
        ...(repeat && due ? { repeat: { rule: repeat, start: dueKey(due) } } : {}), ...(parent ? { parent: parent.id } : {}),
        position: await positionIn(store, { workspace: context.workspace, list: list.id, owner: itemOwner, ...(parent ? { parent: parent.id } : {}) }),
        related, membersCanEdit: false, ...(source ? { source } : {}), createdBy: creatorOf(context), version: 1, createdAt: stamp, updatedAt: stamp,
      };
      track(context, record, ["created"]);
      await store.putTodo(record);
      if (project && !parent) await options.projects?.()?.link(context, list.id, "todos.item", record.id);
      await publish(context, todoEvents.created.type, record, { state: record.state, ...(parent ? { parent: parent.id } : {}), by: record.createdBy.kind });
      await mentioned(context, record, related);
      return record;
    });
    await remindLater(context, undefined, made);
    return one(context, made, (await levelOf(context, made)) ?? "read");
  }

  async function update(context: ExecutionContext, input: ItemInput & { item: string }) {
    const managing = input.list !== undefined || input.related !== undefined || input.membersCanEdit !== undefined || input.parent !== undefined;
    const { record, level } = await reach(context, input.item, managing ? "manage" : "edit");
    checkVersion(record, input.expectedVersion);
    const changes: Partial<TodoRecord> = {};
    const removed: (keyof TodoRecord)[] = [];
    const fields: string[] = [];
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) invalid("A to-do needs a title.");
      if (title !== record.title) { changes.title = title; fields.push("title"); }
    }
    if (input.notes !== undefined) {
      const notes = input.notes.trim();
      if (notes) changes.notes = notes; else removed.push("notes");
      fields.push("notes");
    }
    if (input.due !== undefined) {
      if (input.due === null) {
        if (record.repeat && input.repeat !== null) invalid("A repeating to-do keeps its due date; stop its repetition with repeat: null to take it away.");
        removed.push("due");
      } else changes.due = dueOf(input.due, input.dueTimeZone, context);
      fields.push("due");
    } else if (input.dueTimeZone !== undefined) invalid("dueTimeZone goes with due.");
    if (input.repeat !== undefined) {
      if (input.repeat === null) removed.push("repeat");
      else {
        if (scheduleProjectId(record.list)) invalid("Shared project tasks cannot repeat.");
        if (record.parent) invalid("A step does not repeat; its parent may.");
        const due = changes.due ?? (removed.includes("due") ? undefined : record.due);
        if (!due) invalid("A repeating to-do needs a due date: its repetition is counted from it.");
        const rule = checkedRule(input.repeat);
        const repeat: TodoRepeat = { rule, start: record.repeat?.start ?? dueKey(due), ...(record.repeat?.after ? { after: record.repeat.after } : {}) };
        changes.repeat = repeat;
        // Changing the rule moves the occurrence still to come: the first of the new rule after the last one done (CAL-005, LAT-15).
        if (repeat.after && changes.due === undefined && record.state === "open") {
          const moved = nextDue(repeat, repeat.after, due);
          if (moved && dueKey(moved) !== dueKey(due)) { changes.due = moved; Object.assign(changes, shifted(record, due, moved)); fields.push("due"); }
        }
      }
      fields.push("repeat");
    } else if (changes.due && record.repeat && !record.repeat.after) changes.repeat = { ...record.repeat, start: dueKey(changes.due) };
    if (input.busy !== undefined) { changes.busy = input.busy; fields.push("busy"); }
    if (input.starred !== undefined) { changes.starred = input.starred; fields.push("starred"); }
    if (input.position !== undefined) { changes.position = input.position; fields.push("position"); }
    if (input.membersCanEdit !== undefined) { changes.membersCanEdit = input.membersCanEdit; fields.push("membersCanEdit"); }
    let added: string[] = [];
    let dropped: string[] = [];
    if (input.related !== undefined) {
      const related = (await members(context.workspace, input.related)).filter((id) => id !== record.owner);
      added = related.filter((id) => !record.related.includes(id));
      dropped = record.related.filter((id) => !related.includes(id));
      changes.related = related;
      fields.push("related");
    }
    let moveSteps: string | undefined;
    let target: TodoListRecord | undefined;
    if (input.list !== undefined && input.list !== record.list) {
      if (record.parent) invalid("A step is in its parent's list: move its parent, or make it a to-do of its own first.");
      const { list } = await requireList(context, input.list, "write");
      if (scheduleProjectId(list.id)) invalid("Link a personal task to a project without changing its access.");
      if (list.owner !== record.owner) invalid("A to-do moves between its owner's lists. To give it to someone, assign it with todos.item.assign.", { hintCapabilities: ["todos.item.assign"] });
      changes.list = list.id;
      moveSteps = list.id;
      target = list;
      fields.push("list");
    }
    if (input.parent !== undefined) {
      if (input.parent === null) {
        if (record.parent) { removed.push("parent"); fields.push("parent"); }
      } else if (input.parent !== record.parent) {
        const parent = await checkedParent(context, input.parent, record);
        if (scheduleProjectId(parent.list)) invalid("A personal task cannot move to a project list.");
        if (parent.owner !== record.owner) invalid("A to-do becomes a step of another of its owner's to-dos.");
        changes.parent = parent.id;
        changes.list = parent.list;
        fields.push("parent");
      }
    }
    const stamp = now();
    const saved = await repository.atomically(async (store) => {
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again and make the change from there.");
      const next = { ...current, ...changes, version: current.version + 1, updatedAt: stamp } as TodoRecord;
      for (const field of removed) delete next[field];
      if (changes.list || changes.parent) delete next.followers;
      if (fields.includes("parent")) next.position = await positionIn(store, next);
      if (moveSteps) {
        if (target) await keptList(store, target);
        next.position = await positionIn(store, next);
        for (const step of await store.steps(context.workspace, current.id)) {
          const moved = { ...step, list: moveSteps, version: step.version + 1, updatedAt: stamp };
          track(context, moved, ["list"], step);
          await store.putTodo(moved);
        }
      }
      track(context, next, fields, current);
      await store.putTodo(next);
      await publish(context, todoEvents.changed.type, next, { fields });
      await mentioned(context, next, added);
      await unmentioned(context, next, dropped);
      if (fields.includes("due")) await tell(store, context, next, "dates");
      return next;
    });
    await remindLater(context, record, saved);
    return one(context, saved, level);
  }

  async function plan(context: ExecutionContext, input: { item: string; start?: string; end?: string; timeZone?: TimeZoneId; expectedVersion?: number }, remove: boolean) {
    const { record, level } = await reach(context, input.item, "edit");
    checkVersion(record, input.expectedVersion);
    if (remove && !record.planned) return one(context, record, level);
    const block = remove ? undefined : plannedOf({ start: input.start!, end: input.end!, ...(input.timeZone ? { timeZone: input.timeZone } : {}) }, context);
    const stamp = now();
    const saved = await repository.atomically(async (store) => {
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again.");
      const next: TodoRecord = { ...current, ...(block ?? {}), version: current.version + 1, updatedAt: stamp };
      next.ruleChanges = current.ruleChanges?.filter(change => change.rule !== "weeklyPlan");
      if (remove && current.ruleChanges?.some(change => change.rule === "weeklyPlan")) next.heldRules = [...new Set([...(current.heldRules ?? []), "weeklyPlan" as const])];
      if (remove) { delete next.planned; delete next.plannedFrom; delete next.plannedTo; }
      track(context, next, ["planned"], current);
      await store.putTodo(next);
      await publish(context, remove ? todoEvents.unscheduled.type : todoEvents.scheduled.type, next);
      return next;
    });
    return one(context, saved, level);
  }

  async function cardFor(context: ExecutionContext, record: TodoRecord, message?: string) {
    if (!message || record.source) return undefined;
    const conversation = spaceIdOfTodoList(record.list);
    const card = conversation && await options.taskCard?.(context, conversation, message, record.id);
    if (!card) throw notFound();
    return card;
  }

  async function confirm(context: ExecutionContext, input: ConfirmInput) {
    const record = await repository.todo(context.workspace, input.item);
    if (!record || record.state !== "pending") {
      if (record && (await levelOf(context, record))) throw new WorkspaceError("conflict", "This to-do is not pending: it was confirmed or declined already.");
      throw notFound();
    }
    const mine = record.assignedTo ? record.assignedTo === context.actor.id : record.owner === context.actor.id;
    if (!mine) {
      if (await levelOf(context, record)) throw new WorkspaceError("forbidden", record.assignedTo ? "Only the person it is assigned to confirms it." : "Only its owner confirms it.");
      throw notFound();
    }
    checkVersion(record, input.expectedVersion);
    if (context.actor.agent && authorization) await authorization.check(context, ref(context.workspace, TODO, record.id), "edit");
    const owner = context.actor.id;
    // Keep a shared task in its space when the recipient accepts from Calendar or Chat.
    // An assignee without access to the original list still receives it in their own list.
    let destination = input.list ?? record.list;
    if (record.assignedTo && !input.list) {
      const space = spaceIdOfTodoList(record.list) && await listRecord(context.workspace, record.list);
      if (!space || !["write", "manage"].includes(await listLevel(context, space) ?? "")) destination = primaryList(owner);
    }
    const { list } = await requireList(context, destination, "write");
    if (list.owner !== owner && !spaceIdOfTodoList(list.id)) invalid("A confirmed to-do goes into one of your own lists.");
    const title = input.title?.trim();
    if (input.title !== undefined && !title) invalid("A to-do needs a title.");
    const due = input.due ? dueOf(input.due, input.dueTimeZone, context) : undefined;
    const card = await cardFor(context, record, input.message);
    const space = spaceIdOfTodoList(record.list);
    const stamp = now();
    const saved = await repository.atomically(async (store) => {
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again.");
      await keptList(store, list);
      const next: TodoRecord = {
        ...current, state: "open", list: list.id, owner, ...(title ? { title } : {}), ...(due ? { due } : {}),
        related: [...new Set([...current.related, ...(current.assignedBy && current.assignedBy !== owner ? [current.assignedBy] : [])])].filter((id) => id !== owner),
        version: current.version + 1, updatedAt: stamp,
      };
      if (input.due === null) delete next.due;
      if (space && card) next.source = { type: "chat.conversation", id: space, anchor: { kind: "message", ...card } };
      if (next.meetingProposal) next.meetingProposal = { ...next.meetingProposal, confirmed: true };
      delete next.assignedTo;
      if (next.followers) next.followers = next.followers.filter(entry => entry.person !== owner);
      if (list.id !== current.list) {
        delete next.followers;
        next.position = await positionIn(store, next);
        for (const step of await store.steps(context.workspace, current.id)) {
          const nextStep = { ...step, list: list.id, owner, version: step.version + 1, updatedAt: stamp };
          if (owner !== step.owner) { delete nextStep.agentWork; delete nextStep.ruleChanges; delete nextStep.heldRules; }
          track(context, nextStep, ["list"], step);
          await store.putTodo(nextStep);
        }
      }
      track(context, next, ["confirmed"], current);
      await store.putTodo(next);
      await publish(context, todoEvents.confirmed.type, next);
      return next;
    });
    await remindLater(context, undefined, saved);
    return one(context, saved, "manage");
  }

  async function dismiss(context: ExecutionContext, input: { item: string }) {
    const record = await repository.todo(context.workspace, input.item);
    if (!record) throw notFound();
    const canWithdrawProposal = Boolean(record.spaceProposal && context.actor.kind === "person" && !context.actor.agent && !context.delegation && (
      record.createdBy.for === context.actor.id || record.createdBy.id === context.actor.id || administers(context.role)
    ));
    if (record.state === "dismissed" && (record.owner === context.actor.id || canWithdrawProposal)) return one(context, record, "manage");
    const mine = record.state === "pending" && ((record.assignedTo ? record.assignedTo === context.actor.id : record.owner === context.actor.id) || canWithdrawProposal);
    if (!mine) {
      if (await levelOf(context, record)) throw new WorkspaceError("conflict", "Only a pending to-do is declined, by whoever it waits for.");
      throw notFound();
    }
    if (context.actor.agent && authorization) await authorization.check(context, ref(context.workspace, TODO, record.id), "edit");
    const stamp = now();
    const saved = await repository.atomically(async (store) => {
      // Given back to whoever assigned it, open; or kept as dismissed so it is not proposed again (CAL-012).
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again.");
      const giveBack = record.assignedTo && (!record.meetingProposal || record.meetingProposal.confirmed);
      const next: TodoRecord = { ...current, state: giveBack ? "open" : "dismissed", version: record.version + 1, updatedAt: stamp };
      delete next.assignedTo;
      track(context, next, ["dismissed"], current);
      await store.putTodo(next);
      await publish(context, todoEvents.dismissed.type, next);
      return next;
    });
    return one(context, saved, (await levelOf(context, saved)) ?? "read");
  }

  async function assign(context: ExecutionContext, input: { item: string; to: string }) {
    const { record, level } = await reach(context, input.item, "manage");
    if (record.parent) invalid("A step goes with its parent; assign the parent, or make the step a to-do of its own first.");
    if (input.to === record.owner) invalid("That person owns it already.");
    await members(context.workspace, [input.to]);
    if (record.state === "done" || record.state === "dismissed") throw new WorkspaceError("conflict", "Only an open or pending to-do is assigned.");
    const stamp = now();
    const saved = await repository.atomically(async (store) => {
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again.");
      const next: TodoRecord = { ...current, state: "pending", assignedTo: input.to, assignedBy: context.actor.id, related: record.related.filter((id) => id !== input.to), version: record.version + 1, updatedAt: stamp };
      delete next.agentWork;
      delete next.ruleChanges;
      delete next.heldRules;
      track(context, next, ["assigned"], current);
      await store.putTodo(next);
      await publish(context, todoEvents.assigned.type, next, { to: input.to });
      if (notifications) {
        await notifications.notify(context, {
          recipients: [input.to], app: "todos", category: "assignment", key: `todos:${record.id}:assigned:${next.version}`, actor: context.actor.id,
          link: `/#/calendar/tasks/item/${record.id}`, resource: { type: TODO, id: record.id },
          title: { id: "todos.notify.assigned", params: { actor: { person: context.actor.id }, title: record.title } },
        });
      }
      return next;
    });
    return one(context, saved, level);
  }

  async function follow(context: ExecutionContext, input: FollowInput) {
    const { record, level } = await reach(context, input.item);
    const me = context.actor.id;
    if (context.actor.kind !== "person" || context.role === "guest") throw new WorkspaceError("forbidden", "Only members can follow space tasks.");
    const conversation = spaceIdOfTodoList(record.list);
    if (!conversation || record.parent || record.owner === me) invalid("Follow another member's space task.");
    // A former member can still read a related task and must be able to remove their own shortcut.
    if (input.following) await requireList(context, record.list, "read");
    const card = input.following ? await cardFor(context, record, input.message) : undefined;
    const saved = await repository.atomically(async store => {
      const current = await store.todo(context.workspace, record.id);
      if (!current || current.list !== record.list || current.parent || current.owner !== record.owner ||
        (current.state !== "open" && current.state !== "done")) throw notFound();
      const followers = current.followers ?? [];
      if (followers.some(entry => entry.person === me) === input.following) return current;
      // This is the reader's preference. Leave the task's version and modification time alone.
      const next = { ...current,
        followers: input.following ? [...followers, { person: me, ...(card && { card }) }] : followers.filter(entry => entry.person !== me) };
      await store.putTodo(next);
      await publish(context, todoEvents.following.type, next, { following: input.following });
      return next;
    });
    return one(context, saved, level);
  }

  // An explicit selection is a batch of individual reads. Count steps from the same
  // snapshot, but never include a step just because its parent was requested.
  async function selectedItems(context: ExecutionContext, ids: string[], zone: TimeZoneId) {
    const wanted = new Set(ids);
    const rows = await repository.itemsAndSteps(context.workspace, [...wanted]);
    const lists = new Map<string, { list: TodoListRecord; level?: ListAccess }>();
    const selected: { record: TodoRecord; level: TodoAccess }[] = [];
    for (const record of rows) {
      if (!wanted.has(record.id) || !visibleState(context, record)) continue;
      // A step inherits access from its current parent, never a cached list.
      if (!record.parent && (record.owner !== context.actor.id || scheduleProjectId(record.list)) && !lists.has(record.list)) {
        const list = await listRecord(context.workspace, record.list);
        if (list) lists.set(record.list, { list, level: await listLevel(context, list) });
      }
      const level = await levelOf(context, record, record.parent ? undefined : lists.get(record.list));
      if (!level) continue;
      if (context.actor.agent && authorization &&
        !await authorization.check(context, ref(context.workspace, TODO, record.id), "read").catch(() => undefined)) continue;
      selected.push({ record, level });
    }
    return { timeZone: zone, items: await views(context, selected, zone, rows) };
  }

  async function itemList(context: ExecutionContext, input: { ids?: string[]; list?: string; view?: ListView; starred?: boolean; from?: Instant; to?: Instant; timeZone?: TimeZoneId }) {
    const zone = zoneOf(input.timeZone, context);
    if (input.ids) {
      if (Object.keys(input).some(key => key !== "ids" && key !== "timeZone")) invalid("Select ids with timeZone only.");
      return selectedItems(context, input.ids, zone);
    }
    const me = context.actor.id;
    if ((input.from === undefined) !== (input.to === undefined)) invalid("Give from and to together.");
    const range = input.from !== undefined ? { from: epochMilliseconds(input.from), to: epochMilliseconds(input.to!) } : undefined;
    if (range && range.to <= range.from) invalid("A range ends after it starts: to is later than from.");
    if (range && range.to - range.from > LONGEST_RANGE) invalid("Ask for at most 400 days at a time.");
    const found = new Map<string, { record: TodoRecord; level: TodoAccess }>();
    const add = async (records: TodoRecord[], fixed?: TodoAccess) => {
      for (const record of records) {
        if (found.has(record.id)) continue;
        const level = fixed ?? await levelOf(context, record);
        if (level) found.set(record.id, { record, level });
      }
    };
    if (input.list) {
      const { list, level } = await requireList(context, input.list, "read");
      await add(await repository.inLists(context.workspace, [list.id]), spaceIdOfTodoList(list.id) ? undefined : (level === "manage" ? "manage" : level === "write" ? "edit" : "read"));
    } else {
      // The owner's rows already cover every personal list, including the implicit primary list.
      const [owned, lists, involving] = await Promise.all([
        repository.owned(context.workspace, me), sharedLists(context), repository.involving(context.workspace, me),
      ]);
      await add(owned.filter(item => !scheduleProjectId(item.list)), "manage");
      const shared = lists.map((entry) => entry.list.id);
      if (shared.length) {
        const levels = new Map(lists.map(({ list, level }) => [list.id, level]));
        for (const item of await repository.inLists(context.workspace, shared)) {
          if (scheduleProjectId(item.list)) found.set(item.id, { record: item, level: levels.get(item.list) === "write" ? "edit" : "read" });
          else await add([item]);
        }
      }
      await add(involving);
      for (const record of involving) await add(await repository.steps(context.workspace, record.id));
    }
    if (context.actor.agent && authorization) {
      for (const [id] of found) await authorization.check(context, ref(context.workspace, TODO, id), "read").catch(() => found.delete(id));
    }
    const today = input.view === "today" || input.view === "upcoming" ? time.today(zone) : "";
    const dateIn = (record: TodoRecord) => record.due && ("time" in record.due ? dateOf(time.toLocal(instant(dueAt(record.due)!), zone)) : record.due.date);
    const view = input.view ?? "all";
    const keep = ({ record }: { record: TodoRecord }) => {
      if (record.state === "dismissed") return false;
      if (input.starred !== undefined && Boolean(record.starred) !== input.starred) return false;
      const waitsForMe = record.state === "pending" && (record.assignedTo ? record.assignedTo === me : record.owner === me);
      switch (view) {
        case "all": return true;
        case "open": return record.state === "open";
        case "pending": return waitsForMe;
        case "overdue": return overdue(record, zone);
        case "today": return record.state === "open" && dateIn(record) === today;
        case "upcoming": return record.state === "open" && (dateIn(record) ?? "") > today;
        case "undated": return record.state === "open" && !record.due && !record.parent;
        case "assigned": return record.assignedTo === me || (record.owner === me && Boolean(record.assignedBy) && record.assignedBy !== me);
        case "shared": return record.owner !== me && record.related.includes(me);
        case "starred": return record.state === "open" && Boolean(record.starred);
        case "done": return record.state === "done";
      }
    };
    const inRange = ({ record }: { record: TodoRecord }) => {
      if (!range) return true;
      // Pending to-dos are nowhere in the calendar until they are confirmed (CAL-010).
      if (record.state !== "open" && record.state !== "done") return false;
      if (record.plannedFrom !== undefined && record.plannedTo !== undefined && record.plannedFrom < range.to && record.plannedTo > range.from) return true;
      if (!record.due) return false;
      const due = dueAt(record.due);
      if (due !== undefined) return due >= range.from && due < range.to;
      const { start, end } = time.dayBounds(record.due.date, zone);
      return epochMilliseconds(start) < range.to && epochMilliseconds(end) > range.from;
    };
    const chosen = [...found.values()].filter((entry) => keep(entry) && inRange(entry))
      .sort((left, right) => left.record.position - right.record.position || left.record.createdAt - right.record.createdAt || left.record.id.localeCompare(right.record.id));
    // Every step of what was found was read with it: owned, in a list, or a shared to-do's.
    const steps = [...found.values()].map((entry) => entry.record).filter((record) => record.parent);
    return { timeZone: zone, items: await views(context, chosen, zone, steps) };
  }

  const ops = todoOperations;
  const capabilities: Capability[] = [
    capability<Record<string, never>>(ops.listLists, async (_input, context) => {
      const found = await reachableLists(context);
      const known = await names(context.workspace, found.map((entry) => entry.list.owner));
      return Promise.all(found.map((entry) => listView(context, entry.list, entry.level, known)));
    }),
    capability<{ title: string }>(ops.createList, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "A list is a person's: a program makes one for the person it acts for.");
      const title = input.title.trim();
      if (!title) invalid("A list needs a name.");
      const stamp = now();
      const list: TodoListRecord = { id: `l-${randomUUID()}`, workspace: context.workspace, owner: context.actor.id, title, primary: false, version: 1, createdAt: stamp, updatedAt: stamp };
      await repository.atomically(async (store) => {
        await store.putList(list);
        await events.publish(context, todoEvents.listCreated.type, { list: list.id }, { subject: list.id });
      });
      return listView(context, list, "manage");
    }),
    capability<{ list: string; title: string; expectedVersion?: number }>(ops.updateList, async (input, context) => {
      const { list } = await requireList(context, input.list, "manage");
      if (input.expectedVersion !== undefined && input.expectedVersion !== list.version) throw new WorkspaceError("conflict", `${list.title} is at version ${list.version}. Read it again and make the change from there.`);
      const title = input.title.trim();
      if (!title) invalid("A list needs a name.");
      const saved = await repository.atomically(async (store) => {
        const current = await store.list(context.workspace, list.id) ?? list;
        if (current.version !== list.version) throw new WorkspaceError("conflict", "This list changed meanwhile. Read it again.");
        const stamp = now();
        const next = { ...current, title, version: current.version + 1, createdAt: current.createdAt || stamp, updatedAt: stamp };
        await store.putList(next);
        await events.publish(context, todoEvents.listChanged.type, { list: list.id }, { subject: list.id });
        return next;
      });
      return listView(context, saved, "manage");
    }),
    capability<{ list: string }>(ops.deleteList, async (input, context) => {
      const { list } = await requireList(context, input.list, "manage");
      if (list.primary) throw new WorkspaceError("forbidden", "\"My tasks\" is not deleted. Delete its to-dos instead.");
      if (spaceIdOfTodoList(list.id)) throw new WorkspaceError("forbidden", "A space's task list belongs to its space and is removed with the space.");
      await repository.atomically(async (store) => {
        await store.removeList(context.workspace, list.id);
        await events.publish(context, todoEvents.listDeleted.type, { list: list.id }, { subject: list.id });
      });
      await authorization?.forget(context.workspace, LIST, [list.id]);
      return { list: list.id, deleted: true };
    }),
    capability<{ list: string }>(ops.listAccess, async (input, context) => accessList(context, (await requireList(context, input.list, "manage")).list)),
    capability<{ list: string; subject: TodoListSubject; level: "read" | "write" }>(ops.shareList, async (input, context) => {
      const { list } = await requireList(context, input.list, "manage");
      if (!authorization) throw new WorkspaceError("unavailable", "Sharing lists needs the authorization module, which this server does not run.");
      if (input.subject.kind === "user" && input.subject.id === list.owner) throw new WorkspaceError("conflict", "That is the list's owner, who has every access already.");
      if (input.subject.kind === "user") await members(context.workspace, [input.subject.id]);
      if (input.subject.kind === "chat.conversation") {
        await authorization.check(context, ref(context.workspace, "chat.conversation", input.subject.id), "read").catch(() => {
          throw new WorkspaceError("not_found", "There is no such conversation, or you are not in it.");
        });
      }
      const kept = await repository.atomically((store) => keptList(store, list));
      await authorization.grant(context, ref(context.workspace, LIST, kept.id), input.subject, input.level === "write" ? "editor" : "viewer");
      await events.publish(context, todoEvents.listShared.type, { list: list.id, subject: input.subject, level: input.level }, { subject: list.id });
      return accessList(context, kept);
    }),
    capability<{ list: string; subject: TodoListSubject }>(ops.unshareList, async (input, context) => {
      const own = input.subject.kind === "user" && input.subject.id === context.actor.id;
      const list = own ? await listRecord(context.workspace, input.list) : (await requireList(context, input.list, "manage")).list;
      if (!list || !authorization) throw listNotFound();
      await authorization.revoke(context, ref(context.workspace, LIST, list.id), input.subject).catch((problem: unknown) => { if (!own) throw problem; });
      await events.publish(context, todoEvents.listShared.type, { list: list.id, subject: input.subject }, { subject: list.id });
      return own ? { list: list.id, entries: [] } : accessList(context, list);
    }),
    capability<{ ids?: string[]; list?: string; view?: ListView; starred?: boolean; from?: Instant; to?: Instant; timeZone?: TimeZoneId }>(ops.listItems, (input, context) => itemList(context, input)),
    capability<{ item: string; timeZone?: TimeZoneId }>(ops.getItem, async (input, context) => {
      const { record, level } = await reach(context, input.item);
      return one(context, record, level, input.timeZone ? zoneOf(input.timeZone, context) : undefined);
    }),
    capability<ItemInput & { title: string }>(ops.createItem, (input, context) => create(context, input)),
    ...([ops.delegateItem, ops.reviewItem].map(operation => capability<DelegateInput | ReviewInput>(operation, async (input, context) => {
      if (!options.agentWork) throw new WorkspaceError("not_configured", "Your personal agent is unavailable.");
      return one(context, await options.agentWork.decide(context, input), "manage");
    }))),
    capability<FollowInput>(ops.followItem, (input, context) => follow(context, input)),
    capability<ItemInput & { item: string }>(ops.updateItem, (input, context) => update(context, input)),
    capability<{ item: string; start: string; end: string; timeZone?: TimeZoneId; expectedVersion?: number }>(ops.scheduleItem, (input, context) => plan(context, input, false)),
    capability<{ item: string }>(ops.unscheduleItem, (input, context) => plan(context, input, true)),
    capability<{ item: string; steps?: "complete" | "leave"; skip?: boolean }>(ops.completeItem, (input, context) => complete(context, input)),
    capability<{ item: string }>(ops.reopenItem, async (input, context) => {
      const { record, level } = await reach(context, input.item, "edit");
      if (spaceIdOfTodoList(record.list) && record.owner !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the to-do's owner can reopen it.");
      }
      if (record.state !== "done") return one(context, record, level);
      const saved = await repository.atomically(async (store) => {
        const current = await store.todo(context.workspace, record.id);
        if (!current || current.version !== record.version) throw new WorkspaceError("conflict", "This to-do changed meanwhile. Read it again.");
        const next: TodoRecord = { ...current, state: "open", version: current.version + 1, updatedAt: now() };
        delete next.completedAt;
        delete next.completedBy;
        track(context, next, ["reopened"], record);
        await store.putTodo(next);
        await publish(context, todoEvents.reopened.type, next);
        await tell(store, context, next, "reopened");
        return next;
      });
      await remindLater(context, record, saved);
      return one(context, saved, level);
    }),
    capability<ConfirmInput>(ops.confirmItem, (input, context) => confirm(context, input)),
    capability<{ item: string }>(ops.dismissItem, (input, context) => dismiss(context, input)),
    capability<{ item: string; to: string }>(ops.assignItem, (input, context) => assign(context, input)),
    capability<{ item: string }>(ops.deleteItem, async (input, context) => {
      const { record, level } = await reach(context, input.item, "edit");
      if (level !== "manage") {
        const project = scheduleProjectId(record.list) && await options.projects?.()?.get(context, record.list);
        if (!project || project.access !== "write" || (record.createdBy.id !== context.actor.id && project.owner !== context.actor.id)) {
          throw new WorkspaceError("forbidden", "Only the task manager, or its creator or owner in an editable project, can delete this task.");
        }
      }
      await repository.atomically(async (store) => {
        await store.removeTodo(context.workspace, record.id);
        if (scheduleProjectId(record.list)) await options.projects?.()?.unlink(context, record.list, "todos.item", record.id);
        // About the list, so those who read it hear of it: the to-do itself is gone.
        await events.publish(context, todoEvents.deleted.type, { item: record.id, list: record.list }, { subject: record.list });
        await unmentioned(context, record, record.related);
      });
      return { item: record.id, deleted: true };
    }),
  ];

  async function accessList(context: ExecutionContext, list: TodoListRecord) {
    if (!authorization || list.version === 0) return { list: list.id, entries: [] };
    const listed = await authorization.access(context, ref(context.workspace, LIST, list.id));
    const entries = listed.grants.filter((grant) => !grant.inherited && (grant.subject.kind === "user" || grant.subject.kind === "group" || grant.subject.kind === "chat.conversation"))
      .map((grant) => ({ subject: { kind: grant.subject.kind as TodoListSubject["kind"], id: (grant.subject as { id: string }).id }, level: listLevelOf(grant.role) === "write" ? "write" as const : "read" as const }));
    const known = await names(context.workspace, entries.filter((entry) => entry.subject.kind === "user").map((entry) => entry.subject.id));
    return { list: list.id, entries: entries.map((entry) => ({ ...entry, ...(entry.subject.kind === "user" && known.get(entry.subject.id) ? { name: known.get(entry.subject.id) } : {}) })) };
  }

  /** Space-shared list and commitment proposals for Chat spaces (CA4, AGH-230 to AGH-234). */
  async function toSpaceItem(record: TodoRecord, zone: TimeZoneId, known: Map<string, string>, access: TodoAccess): Promise<SpaceTodoItem> {
    const due = record.due && dueAt(record.due);
    return {
      id: record.id, list: record.list, owner: personView(record.owner, known), title: record.title,
      ...(record.notes ? { notes: record.notes } : {}), state: record.state,
      ...(record.due ? { due: { ...record.due, ...(due !== undefined ? { at: instant(due) } : {}) } } : {}),
      overdue: overdue(record, zone),
      ...(record.source ? { source: { ...record.source, available: true as const } } : {}),
      createdBy: record.createdBy, version: record.version, access,
    };
  }
  const spaceTodosPort: SpaceTodos = {
    async ensureSpaceList(context, conversation, title) {
      const id = spaceTodoListId(conversation);
      const cleanTitle = title.trim().slice(0, 200) || "Space tasks";
      const existing = await repository.list(context.workspace, id);
      if (existing && existing.version >= 1) return { id: existing.id, title: existing.title };
      const stamp = now();
      const bootstrapOwner = context.actor.kind === "person" ? context.actor.id : existing?.owner || "space-bootstrap";
      const state = await repository.atomically(async (store) => {
        const current = await store.list(context.workspace, id);
        if (current && current.version >= 1) return { ready: true as const, list: current };
        const owner = current?.owner ?? bootstrapOwner;
        await store.putList({
          id, workspace: context.workspace, owner, title: cleanTitle,
          primary: false, version: 0, createdAt: current?.createdAt ?? stamp, updatedAt: stamp,
        });
        return { ready: false as const, owner };
      });
      if (state.ready) return { id: state.list.id, title: state.list.title };
      if (authorization) {
        // Grant the list to the conversation while version is 0 (before the boundary seals out owner bypass).
        const grantContext: ExecutionContext = {
          workspace: context.workspace, role: "member", actor: { id: state.owner, name: state.owner, kind: "person" },
          scopes: ["read", "write"], channel: "automation", requestId: randomUUID(),
        };
        try {
          await authorization.grant(grantContext, ref(context.workspace, LIST, id), { kind: "chat.conversation", id: conversation }, "editor");
        } catch (error) {
          // Another concurrent caller may have finished the grant and sealed version >= 1 while we raced.
          const latest = await repository.list(context.workspace, id);
          if (latest && latest.version >= 1) return { id: latest.id, title: latest.title };
          throw error;
        }
      }
      await repository.atomically(async (store) => {
        const current = await store.list(context.workspace, id);
        if (current && current.version === 0) {
          await store.putList({ ...current, title: cleanTitle, version: 1, updatedAt: now() });
        }
      });
      return { id, title: cleanTitle };
    },
    async renameSpaceList(workspace, conversation, title) {
      const id = spaceTodoListId(conversation);
      const cleanTitle = title.trim().slice(0, 200);
      if (!cleanTitle) return;
      await repository.atomically(async (store) => {
        const current = await store.list(workspace, id);
        if (!current || current.title === cleanTitle) return;
        await store.putList({ ...current, title: cleanTitle, version: current.version + 1, updatedAt: now() });
      });
    },
    async deleteSpaceList(workspace, conversation) {
      const id = spaceTodoListId(conversation);
      await repository.atomically(async (store) => {
        const current = await store.list(workspace, id);
        if (current) await store.removeList(workspace, id);
      });
      await authorization?.forget(workspace, LIST, [id]);
    },
    async propose(context, proposal: SpaceTodoProposal) {
      const title = proposal.title.trim().slice(0, 1024);
      if (!title) invalid("A proposed to-do needs a title.");
      // Ensure the space's shared list exists using the commitment owner as bootstrap actor if needed.
      const bootstrap: ExecutionContext = {
        workspace: proposal.workspace, role: "member", actor: { id: proposal.owner, name: proposal.owner, kind: "person" },
        scopes: ["read", "write"], channel: "automation", requestId: randomUUID(),
      };
      const list = await spaceTodosPort.ensureSpaceList(bootstrap, proposal.conversation, proposal.spaceTitle);
      const proposalId = "space-todo-" + createHash("sha256")
        .update(`${proposal.workspace}\0${proposal.conversation}\0${proposal.message}\0${proposal.owner}`)
        .digest("hex")
        .slice(0, 32);
      const zone = context.localization?.timeZone ?? "UTC";
      const result = await repository.proposeAtomically(async (store) => {
        const existing = await store.todo(proposal.workspace, proposalId);
        if (existing) return { created: false, record: existing };
        const stamp = now();
        const due: TodoDue | undefined = proposal.due ? { date: plainDate(parsePlainDate(proposal.due)) } : undefined;
        const source: TodoSource = {
          type: "chat.conversation",
          id: proposal.conversation,
          anchor: { kind: "message", id: proposal.message, ...(proposal.thread ? { thread: proposal.thread } : {}) },
        };
        const record: TodoRecord = {
          id: proposalId,
          workspace: proposal.workspace,
          list: list.id,
          owner: proposal.owner,
          title,
          state: "pending",
          ...(due ? { due } : {}),
          busy: true,
          starred: false,
          position: await positionIn(store, { workspace: proposal.workspace, list: list.id, owner: proposal.owner }),
          related: [],
          membersCanEdit: false,
          source,
          spaceProposal: { conversation: proposal.conversation, message: proposal.message, owner: proposal.owner },
          createdBy: creatorOf(context),
          version: 1,
          createdAt: stamp,
          updatedAt: stamp,
        };
        await store.putTodo(record);
        await events.publish(context, todoEvents.created.type, { item: record.id, list: record.list, state: "pending", by: record.createdBy.kind }, { subject: record.id });
        if (notifications) {
          await notifications.notify(context, {
            recipients: [proposal.owner], includeActor: true, app: "todos", category: "assignment",
            key: `space-todo:${record.id}:pending`, resource: { type: TODO, id: record.id },
            link: `/#/calendar/tasks/item/${record.id}`,
            title: { id: "todos.notify.spaceProposed", params: { title: record.title } },
          });
        }
        return { created: true, record };
      });
      const known = await names(proposal.workspace, [result.record.owner]);
      return { created: result.created, item: await toSpaceItem(result.record, zone, known, "manage") };
    },
    async listOpen(workspace, conversation, timeZone) {
      const id = spaceTodoListId(conversation);
      const records = (await repository.inLists(workspace, [id]))
        .filter((record) => record.state === "open" && !record.parent)
        .sort((left, right) => left.position - right.position || left.createdAt - right.createdAt || left.id.localeCompare(right.id));
      const known = await names(workspace, records.map((record) => record.owner));
      return Promise.all(records.map((record) => toSpaceItem(record, timeZone, known, "read")));
    },
    async getSystem(workspace, id, timeZone) {
      const record = await repository.todo(workspace, id);
      if (!record) return undefined;
      const known = await names(workspace, [record.owner]);
      return toSpaceItem(record, timeZone, known, "read");
    },
    async createFromSource(context, input: CreateTaskFromSourceInput) {
      if (context.actor.kind !== "person") {
        throw new WorkspaceError("forbidden", "A to-do is a person's: an agent or a program makes one for the person it acts for.");
      }
      const title = input.title.trim().replace(/\s+/g, " ").slice(0, 120);
      if (!title) invalid("A to-do needs a title.");
      const { list } = await requireList(context, primaryList(context.actor.id), "write");
      const rawNotes = (input.notes ?? "").trim();
      const rawLink = (input.link ?? "").trim();
      const notes = rawLink
        ? rawNotes
          ? rawNotes.includes(rawLink) ? rawNotes : `${rawNotes}\n\n${rawLink}`
          : rawLink
        : rawNotes || undefined;
      const source: TodoSource = input.source.type === "chat.conversation" && input.source.source?.id
        ? {
            type: "chat.conversation",
            id: input.source.id,
            anchor: {
              kind: "message",
              id: input.source.source.id,
              ...(input.source.source.connection ? { thread: input.source.source.connection } : {}),
            },
          }
        : { type: input.source.type, id: input.source.id };
      const stamp = now();
      const made = await repository.atomically(async (store) => {
        await keptList(store, list);
        const record: TodoRecord = {
          id: randomUUID(),
          workspace: context.workspace,
          list: list.id,
          owner: context.actor.id,
          title,
          ...(notes ? { notes } : {}),
          state: "open",
          busy: false,
          starred: false,
          position: await positionIn(store, { workspace: context.workspace, list: list.id, owner: context.actor.id }),
          related: [],
          membersCanEdit: false,
          source,
          createdBy: creatorOf(context),
          version: 1,
          createdAt: stamp,
          updatedAt: stamp,
        };
        await store.putTodo(record);
        await publish(context, todoEvents.created.type, record, { state: record.state, by: record.createdBy.kind });
        return record;
      });
      return { id: made.id, list: made.list, title: made.title };
    },
  };

  return {
    capabilities,
    async readableTodo(context: ExecutionContext, id: string) { return (await reach(context, id)).record; },
    async indexRevisions(context, ids) {
      const checked = new Map<string, string | undefined>();
      if (!repository.itemsForIndex || !authorization || ids.length < 2 || context.actor.kind !== "person" || context.actor.agent) return checked;
      const rows = await repository.itemsForIndex(context.workspace, ids);
      // Only ordinary lists have this placement. Steps inherit their parent's
      // rules and space boards have a conversation boundary. Use reach for both.
      const ordinary = rows.filter((entry): entry is { item: TodoRecord; list: TodoListRecord } =>
        !!entry.list && !entry.item.parent && !spaceIdOfTodoList(entry.list.id) && !scheduleProjectId(entry.list.id));
      if (!ordinary.length) return checked;
      const placements = new Map(ordinary.map(({ list }) => [list.id, { owner: list.owner, parents: [] }]));
      const access = await authorization.reach(context, LIST, placements);
      for (const { item, list } of ordinary) {
        const grant = access.get(list.id);
        const level = list.owner === context.actor.id ? "manage" : grant?.capabilities.canRead ? listLevelOf(grant.role) : undefined;
        const visible = item.state !== "dismissed" && await levelOf(context, item, { list, level });
        checked.set(item.id, visible ? String(item.version) : undefined);
      }
      return checked;
    },
    spaceTodos: spaceTodosPort,
    meetingTodos: meetingTodos({ repository, memberships, events, notifications, now, dueAt, creatorOf, keptList, positionIn,
      canRead: async (context, id) => {
        const row = await repository.todo(context.workspace, id);
        return !!row && row.state !== "dismissed" && !!await levelOf(context, row) &&
          (!context.actor.agent || !!await authorization?.check(context, ref(context.workspace, TODO, id), "read").then(() => true, () => false));
      } }),
    busy: {
      module: "todos",
      async busy(context, people, range) {
        const spans = new Map<string, { start: Instant; end: Instant }[]>();
        const records = await repository.planned(context.workspace, people, epochMilliseconds(range.from), epochMilliseconds(range.to));
        for (const record of records) {
          if (record.owner === context.actor.id && record.id === range.excludeOwnTask) continue;
          if (!record.busy || record.plannedFrom === undefined || record.plannedTo === undefined) continue;
          const list = spans.get(record.owner) ?? [];
          list.push({ start: instant(record.plannedFrom), end: instant(record.plannedTo) });
          spans.set(record.owner, list);
        }
        return spans;
      },
    },
    places: {
      module: "todos",
      async peopleSharedWith(workspace, userId) {
        const people = new Set<string>();
        for (const record of await repository.owned(workspace, userId)) for (const id of [...record.related, ...record.assignedTo ? [record.assignedTo] : []]) people.add(id);
        for (const record of await repository.involving(workspace, userId)) for (const id of [record.owner, ...record.related]) people.add(id);
        people.delete(userId);
        return [...people];
      },
    },
    async remind(input, context) {
      const record = await repository.todo(context.workspace, input.item);
      if (!record || record.state !== "open" || dueAt(record.due) !== input.at || !notifications) return { told: [] };
      const due = record.due as { date: PlainDate; time: string; timeZone: TimeZoneId };
      const isProcessDeadline = record.source?.type === "approvals.request" || record.source?.type === "forms.form" || record.source?.type === "automation.run";
      const fingerprint = createHash("sha256").update(`todos.item.complete:${record.id}:${record.version}`).digest("hex").slice(0, 16);
      return notifications.notify(context, {
        recipients: [record.owner], app: "todos", category: "reminder", key: `todos:${record.id}:reminder:${input.at}`, includeActor: true,
        link: `/#/calendar/tasks/item/${record.id}`, resource: { type: TODO, id: record.id },
        title: { id: "todos.notify.reminder", params: { title: record.title, at: { instant: instant(input.at), timeZone: due.timeZone, style: "time" } } },
        urgency: isProcessDeadline ? "high" : "normal",
        attention: {
          kind: "todos.task.due",
          level: isProcessDeadline ? "P0" : "P1",
          levelReason: isProcessDeadline ? "Process deadline task reminder" : "Task due reminder",
          decision: true,
          deadlineAt: input.at,
          actions: [
            {
              id: "complete",
              label: "Mark completed",
              capability: "todos.item.complete",
              input: { item: record.id },
              fingerprint,
              primary: true,
            },
          ],
          account: record.notes ?? `Task "${record.title}" is due soon.`,
          secondLevelLinks: [{ kind: "task", label: "Open in Tasks", href: `/#/calendar/tasks/item/${record.id}` }],
          canUndo: true,
        },
      });
    },
    notifyDueAttention,
    async sweepDueAttention(workspace) {
      if (!notifications) return { checked: 0, notified: 0 };
      const openWithDue = await repository.listOpenWithDue(workspace, 500);
      let notified = 0;
      for (const record of openWithDue) {
        const ctx: ExecutionContext = {
          workspace: record.workspace,
          actor: SYSTEM_ACTOR,
          scopes: [],
          channel: "automation",
          requestId: randomUUID(),
        };
        if (await notifyDueAttention(ctx, undefined, record)) notified += 1;
      }
      return { checked: openWithDue.length, notified };
    },
    async resolveResourceLinks(context, items) {
      const restrictedOf = (item: ResourceLinkResolveItem): ResolvedCard => ({
        ref: item.ref,
        ...(item.target ? { target: item.target } : {}),
        ...(item.url ? { url: item.url } : {}),
        state: "restricted",
      });
      const readerFor = (level: TodoAccess): ResolvedCardReader => {
        if (level === "manage") return { role: "manager", canShare: true, canManage: true };
        if (level === "edit") return { role: "editor", canShare: false, canManage: false };
        return { role: "viewer", canShare: false, canManage: false };
      };
      const results: ResolvedCard[] = [];
      for (const item of items) {
        if (item.ref.type !== TODO || (item.ref.workspace && item.ref.workspace !== context.workspace)) {
          results.push(restrictedOf(item));
          continue;
        }
        const reached = await reach(context, item.ref.id, "read").catch(() => undefined);
        if (!reached) {
          results.push(restrictedOf(item));
          continue;
        }
        const { record, level } = reached;
        const known = await names(context.workspace, [record.owner]);
        const ownerId = record.owner || "unknown";
        results.push({
          ref: item.ref,
          ...(item.target ? { target: item.target } : {}),
          ...(item.url ? { url: item.url } : {}),
          state: "ok",
          kind: "task",
          name: record.title,
          owner: {
            id: ownerId,
            name: known.get(ownerId) ?? ownerId,
            isCaller: ownerId === context.actor.id,
          },
          activity: {
            savedAt: Math.max(0, Math.floor(record.updatedAt || record.createdAt || 0)),
          },
          reader: readerFor(level),
          summarize: false,
          details: {
            state: record.state,
            listId: record.list,
            ...(spaceIdOfTodoList(record.list) && !record.parent && {
              version: record.version,
              following: record.followers?.some(entry => entry.person === context.actor.id) ?? false,
              canFollow: context.role !== "guest" && record.owner !== context.actor.id && (record.state === "open" || record.state === "done"),
              canConfirm: record.state === "pending" && record.assignedTo === context.actor.id,
              ...(record.assignedTo && { assignedTo: record.assignedTo }),
            }),
            starred: record.starred,
            ...(record.due ? { due: record.due } : {}),
            ...(record.planned ? { planned: record.planned } : {}),
            ...(record.completedAt ? { completedAt: record.completedAt } : {}),
          },
        });
      }
      return results;
    },
  };
}
