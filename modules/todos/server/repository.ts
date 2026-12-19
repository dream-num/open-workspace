import type { ScheduleChange } from "@open-workspace/core/projects";
import type { LocalDateTime, PlainDate, PlainTime, TimeZoneId } from "@open-workspace/core/localization";
import { token } from "@open-workspace/server-core/module";

/*
 * Where lists and to-dos are kept (L2; CAL-002, decision 0029): rows in the workspace's own database, each with its
 * organization. A to-do keeps its due date and its planned time apart, as two fields: moving one never moves the
 * other. What a to-do is found by has a column of its own (its list, its owner, its parent, its state, where its
 * planned block falls); the rest is kept whole as JSON text. Who else it involves, its related members and the one it
 * is assigned to, is a table of its own, so that "Shared with me" and a person's pending are found without reading
 * every to-do.
 */

/** A list of to-dos. Every person has "My tasks", made with their first to-do; the others are theirs to make. */
export interface TodoListRecord {
  id: string;
  workspace: string;
  owner: string;
  title: string;
  /** The person's "My tasks": where a to-do without a list goes. It is not deleted. */
  primary: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * When a to-do is due (CAL-024). Without a time it is a date in the owner's zone, which stays that date wherever they
 * are; with a time it is a wall clock in a zone of its own, and keeps its instant.
 */
export type TodoDue = { date: PlainDate } | { date: PlainDate; time: PlainTime; timeZone: TimeZoneId };

/** The block in the calendar when its owner means to work on it: a start and an end on a wall clock in a zone (CAL-021). */
export interface TodoPlanned { start: LocalDateTime; end: LocalDateTime; timeZone: TimeZoneId }

/** How a to-do repeats (CAL-005): an RRULE from the due of the series' first occurrence. */
export interface TodoRepeat {
  rule: string;
  /** The due of the series' first occurrence, as a date or a local date and time: where the rule is counted from. */
  start: string;
  /** The due of the occurrence before this one, when one was done or skipped: the next is the first after it. */
  after?: string;
}

/** What a to-do came from, as a reference under its own access (CAL-013): never copied, asked for when it is read. */
export interface TodoSource {
  type: string;
  id: string;
  /** The place in it: the action item of minutes, a message; `at` is a moment of a recording, in milliseconds. */
  anchor?: { kind: string; id: string; at?: number; thread?: string };
}

/** Who made a to-do: a person, a person's Workspace Agent, or an app working for a person (CAL-002). */
export interface TodoCreator { kind: "person" | "agent" | "app"; id: string; name?: string; for?: string }

export type TodoState = "pending" | "open" | "done" | "dismissed";

export interface TodoAgentWork {
  attempt: string;
  person: string;
  state: "queued" | "working" | "in_review" | "accepted" | "failed";
  requestVersion: number;
  requestText?: string;
  decision: "delegate" | "revise" | "accept";
  instruction?: string;
  feedback?: string;
  run?: string;
  file?: string;
  acceptedDigest?: string;
}

export type TaskRule = "weeklyPlan" | "organizedMeeting";
export interface TaskRuleChange {
  rule: TaskRule;
  agent: { id: string; name: string };
  at: number;
  previous?: { planned: TodoPlanned; from: number; to: number };
}

export interface TodoRecord {
  scheduleChanges?: ScheduleChange[];
  id: string;
  workspace: string;
  list: string;
  /** The person whose list it is in. */
  owner: string;
  title: string;
  notes?: string;
  /**
   * `pending`: proposed and not accepted yet, by its owner or, when it is assigned, by the one it is assigned to;
   * `dismissed`: declined, kept so that the same proposal is not made again (CAL-012, L3).
   */
  state: TodoState;
  due?: TodoDue;
  planned?: TodoPlanned;
  /** Whether its planned block makes its owner busy in free and busy (CAL-023). */
  busy: boolean;
  /** Whether the task is starred for quick access in the Starred filter. */
  starred: boolean;
  repeat?: TodoRepeat;
  /** The first occurrence of the series a repeating to-do belongs to. */
  series?: string;
  /** The to-do it is a step of, one level deep (CAL-006). */
  parent?: string;
  /** Its place among its list's to-dos, or among its parent's steps. */
  position: number;
  /** People added with @, who see it and follow it without owning it (CAL-007). */
  related: string[];
  /** Members who show this space task in My Tasks. Following never grants access. */
  followers?: { person: string; card?: { id: string; thread?: string } }[];
  /** Whether related members may change it, as its owner lets them. */
  membersCanEdit: boolean;
  /** The person it is assigned to, while it waits in their pending. */
  assignedTo?: string;
  /** Who assigned it, who stays a related member once it is confirmed. */
  assignedBy?: string;
  source?: TodoSource;
  /** The last proposal seen at this meeting action; a person's later edits stay theirs. */
  meetingProposal?: { title: string; owner: string; organizer?: string; due?: string; changed?: boolean; confirmed?: boolean; acceptedInMeeting?: boolean };
  /** A commitment proposed from a Chat space message (CA4, AGH-230): deduplicated per message and owner, never re-proposed once dismissed. */
  spaceProposal?: { conversation: string; message: string; owner: string };
  agentWork?: TodoAgentWork;
  /** Decisions on this occurrence. Undo restores one change and keeps the employee's choice on later wakes. */
  ruleChanges?: TaskRuleChange[];
  heldRules?: TaskRule[];
  createdBy: TodoCreator;
  completedAt?: number;
  completedBy?: string;
  /** The instants its planned block runs between, in milliseconds: only to find the blocks of a range. */
  plannedFrom?: number;
  plannedTo?: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface TodoStore {
  listForIndex(workspace: string, after: string, limit: number): Promise<string[]>;
  /** The lists a person owns, "My tasks" first, then by when they were made. */
  lists(workspace: string, owner: string): Promise<TodoListRecord[]>;
  list(workspace: string, id: string): Promise<TodoListRecord | undefined>;
  putList(list: TodoListRecord): Promise<void>;
  /** Removes a list and its to-dos. */
  removeList(workspace: string, id: string): Promise<void>;
  /** The to-dos a person owns, in every state, steps included. */
  owned(workspace: string, owner: string): Promise<TodoRecord[]>;
  /** The to-dos of these lists, in every state, steps included. */
  /** Requested records and their direct steps, scoped to this workspace. */
  itemsAndSteps(workspace: string, ids: string[]): Promise<TodoRecord[]>;
  inLists(workspace: string, lists: string[]): Promise<TodoRecord[]>;
  /** The to-dos a person is a related member of, or that are assigned to them. */
  involving(workspace: string, person: string): Promise<TodoRecord[]>;
  todo(workspace: string, id: string): Promise<TodoRecord | undefined>;
  /** A to-do's steps. */
  steps(workspace: string, parent: string): Promise<TodoRecord[]>;
  /** The open to-dos of these people whose planned block falls between two instants (milliseconds), in no order. */
  planned(workspace: string, owners: string[], from: number, to: number): Promise<TodoRecord[]>;
  /** Open to-dos that carry a due date, across one workspace or all workspaces, for periodic due/overdue attention sweeps. */
  listOpenWithDue(workspace?: string, limit?: number): Promise<TodoRecord[]>;
  /** Adds a to-do or replaces it whole, whom it involves with it. */
  putTodo(todo: TodoRecord): Promise<void>;
  /** Removes a to-do and its steps. */
  removeTodo(workspace: string, id: string): Promise<void>;
  atomically<T>(change: (store: TodoStore) => Promise<T>): Promise<T>;
}

export interface TodoRepository extends TodoStore {
  /** One search page. Ordinary list access is still checked by the service. */
  itemsForIndex?(workspace: string, ids: string[]): Promise<{ item: TodoRecord; list?: TodoListRecord }[]>;
  proposeAtomically<T>(change: (store: TodoStore) => Promise<T>): Promise<T>;
}

/** Whom a to-do involves besides its owner, as they are kept for finding it. */
export const involved = (todo: TodoRecord): { person: string; role: "related" | "assignee" }[] => [
  ...[...new Set(todo.related)].map((person) => ({ person, role: "related" as const })),
  ...(todo.assignedTo && !todo.related.includes(todo.assignedTo) ? [{ person: todo.assignedTo, role: "assignee" as const }] : []),
];

export const TODO_REPOSITORY = token<TodoRepository>("todos.repository", "where lists and to-dos are kept");

/** Every member has a primary list, materialized when its first task is kept. */
export const primaryList = (person: string) => `primary:${person}`;
export const PRIMARY_TITLE = "My tasks";
