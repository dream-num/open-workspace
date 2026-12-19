import { callCapability } from "@open-workspace/client-core/capabilities";
import type { Instant, LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { conversationRoute, documentRoute } from "@open-workspace/core/navigation";
import { capability } from "./api";

/*
 * What Open Calendar asks the to-dos module (L2): its capabilities, the same programs call, never its tables
 * (decision 0029). The shapes are those its schemas say (modules/todos/server/definitions.ts); they are repeated
 * here until the module has contracts a client can import.
 */

export type TodoState = "pending" | "open" | "done" | "dismissed";
export interface PersonRef { id: string; name?: string }
export interface TodoList { id: string; title: string; owner: PersonRef; primary: boolean; access: "manage" | "write" | "read"; version: number }
export interface Todo {
  scheduleChanges?: import("@open-workspace/core/projects").ScheduleChange[];
  id: string; list: string; owner: PersonRef; title: string; notes?: string; state: TodoState;
  due?: { date: PlainDate; time?: string; timeZone?: TimeZoneId; at?: Instant }; overdue: boolean;
  planned?: { start: LocalDateTime; end: LocalDateTime; timeZone: TimeZoneId; startAt: Instant; endAt: Instant; afterDue: boolean };
  busy: boolean; starred: boolean; following?: boolean; repeat?: { rule: string }; series?: string; parent?: string; position: number; steps: { total: number; done: number };
  related: PersonRef[]; membersCanEdit: boolean; assignedTo?: PersonRef; assignedBy?: PersonRef;
  source?: { type: string; id?: string; anchor?: { kind: string; id: string; at?: number; thread?: string }; available: boolean };
  sourceChanged?: boolean;
  acceptedInMeeting?: boolean;
  ruleChanges?: { rule: TaskRule; agent: { id: string; name: string }; at: Instant; canUndo: boolean }[];
  canDelegate?: boolean;
  agentWork?: { state: "queued" | "working" | "in_review" | "accepted" | "failed"; run?: string; file?: string; acceptedDigest?: string; acceptedLink?: string; error?: string; request?: string };
  createdBy: { kind: "person" | "agent" | "app"; id: string; name?: string; for?: string }; version: number; access: "manage" | "edit" | "read";
}
export type TodoView = "all" | "open" | "pending" | "overdue" | "today" | "upcoming" | "undated" | "assigned" | "shared" | "starred" | "done";
export interface TodoSourceInput {
  type: string;
  id: string;
  anchor?: { kind: string; id: string; at?: number; thread?: string };
}

export interface TodoChanges {
  title?: string; notes?: string; list?: string; due?: string | null; dueTimeZone?: TimeZoneId; repeat?: string | null; busy?: boolean; starred?: boolean; position?: number;
  related?: string[]; membersCanEdit?: boolean; parent?: string | null; expectedVersion?: number; source?: TodoSourceInput;
}

export type TaskRule = "weeklyPlan" | "organizedMeeting";
export interface RuleSettings { enabled: TaskRule[]; allowed: TaskRule[]; version: number }
export interface RuleProposal { item: string; expectedVersion: number; rule: TaskRule; start?: string; end?: string }

export const todosApi = {
  rules: () => callCapability<RuleSettings>("todos.rules.settings"),
  configureRules: (enabled: TaskRule[], expectedVersion: number) => callCapability<RuleSettings>("todos.rules.configure", { enabled, expectedVersion }),
  suggest: (item: string) => callCapability<{ proposal?: RuleProposal }>("todos.rules.suggest", { item }),
  acceptRule: (proposal: RuleProposal) => callCapability<{ applied: boolean }>("todos.rules.accept", { ...proposal }),
  undoRule: (item: string, expectedVersion: number, rule: TaskRule) => callCapability<{ undone: boolean }>("todos.rules.undo", { item, expectedVersion, rule }),
  lists: () => callCapability<TodoList[]>("todos.list.list"),
  createList: (title: string) => callCapability<TodoList>("todos.list.create", { title }),
  renameList: (list: string, title: string, expectedVersion: number) => callCapability<TodoList>("todos.list.update", { list, title, expectedVersion }),
  deleteList: (list: string) => callCapability<{ deleted: boolean }>("todos.list.delete", { list }),
  items: (input: { list?: string; view?: TodoView; starred?: boolean; from?: Instant; to?: Instant; timeZone?: TimeZoneId }) =>
    callCapability<{ items?: Todo[] }>("todos.item.list", input).then((answer) => Array.isArray(answer?.items) ? answer.items : []),
  get: (item: string) => callCapability<Todo>("todos.item.get", { item }),
  create: (input: TodoChanges & { title: string; planned?: { start: string; end: string; timeZone?: TimeZoneId }; proposed?: boolean }) => callCapability<Todo>("todos.item.create", input),
  update: (item: string, changes: TodoChanges) => callCapability<Todo>("todos.item.update", { item, ...changes }),
  schedule: (item: string, start: string, end: string, timeZone: TimeZoneId) => callCapability<Todo>("todos.item.schedule", { item, start, end, timeZone }),
  unschedule: (item: string) => callCapability<Todo>("todos.item.unschedule", { item }),
  /** Keeps the refusal's detail: with open steps, the server asks whether to finish them too (CAL-006). */
  complete: (item: string, options: { steps?: "complete" | "leave"; skip?: boolean } = {}) => capability<{ item: Todo; next?: Todo }>("todos.item.complete", { item, ...options }),
  reopen: (item: string) => callCapability<Todo>("todos.item.reopen", { item }),
  confirm: (item: string, changes: Pick<TodoChanges, "title" | "list" | "due" | "dueTimeZone" | "expectedVersion"> = {}) => callCapability<Todo>("todos.item.confirm", { item, ...changes }),
  dismiss: (item: string) => callCapability<Todo>("todos.item.dismiss", { item }),
  delegate: (item: string, expectedVersion: number, instruction?: string) => callCapability<Todo>("todos.item.delegate", { item, expectedVersion, ...(instruction && { instruction }) }),
  review: (item: string, expectedVersion: number, decision: "revise" | "accept", feedback?: string) => callCapability<Todo>("todos.item.review", { item, expectedVersion, decision, ...(feedback && { feedback }) }),
  unfollow: (item: string) => callCapability<Todo>("todos.item.follow", { item, following: false }),
  assign: (item: string, to: string) => callCapability<Todo>("todos.item.assign", { item, to }),
  remove: (item: string) => callCapability<{ deleted: boolean }>("todos.item.delete", { item }),
};

/** Resource kind for a Mail mailbox source attached to a task from the Tasks side panel (Part T). */
export const MAILBOX_SOURCE_TYPE = ["mail", "mailbox"].join(".");

/** The address of a to-do's source, for the kinds of resource the page opens; none for the others. */
export function sourceLink(source: Todo["source"]): string | undefined {
  if (!source?.available || !source.id) return undefined;
  if (source.type === "minutes.summary" && source.anchor?.kind === "action" && /^\d+$/.test(source.anchor.id))
    return `#/meet/minutes/${encodeURIComponent(source.id)}/${source.anchor.id}`;
  if (source.type === "chat.conversation" && source.anchor?.kind === "message")
    return "#" + conversationRoute(source.id, source.anchor.thread, source.anchor.id);
  if (source.type === "chat.conversation") return "#" + conversationRoute(source.id);
  if (source.type === MAILBOX_SOURCE_TYPE) {
    const mailbox = encodeURIComponent(source.id);
    return source.anchor?.kind === "message" && source.anchor.id
      ? `#/mail/message/${encodeURIComponent(source.anchor.id)}?mailbox=${mailbox}`
      : `#/mail/${mailbox}/inbox`;
  }
  if (source.type === FILE_RESOURCE) {
    const base = "#" + documentRoute(source.id);
    return source.anchor?.id ? `${base}?anchor=${encodeURIComponent(source.anchor.id)}` : base;
  }
  return undefined;
}

/** A due date as the server takes it: a date, or a date and a time on the wall clock. */
export const dueInput = (date: PlainDate, time?: string) => time ? `${date}T${time}` : date;
