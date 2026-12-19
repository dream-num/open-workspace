import { scheduleChangeSchema, type ScheduleChange } from "@open-workspace/core/projects";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema, localDateTimeSchema, plainDateSchema, plainTimeSchema, timeZoneSchema, type Instant, type LocalDateTime, type PlainDate, type PlainTime, type TimeZoneId } from "@open-workspace/core/localization";
import { mentionCreatedEvent, mentionRemovedEvent } from "@open-workspace/core/mention";
import { todoListSubjectSchema } from "@open-workspace/core/space-todos";
import type { TodoAgentWork, TodoCreator, TodoState, TaskRule } from "./repository.ts";

/*
 * The to-dos as programs and the page see them (L2; CAL-001 to CAL-007, CAL-020 to CAL-032, AGF-001). A to-do's due
 * date goes in as a date, or a date and a time with its zone, and comes out with the instant it falls at; its planned
 * time goes in as a start and an end on a wall clock in a zone and comes out with their instants. Nothing here is
 * worked out from display text.
 */

export const TODO = "todos.item";
export const LIST = "todos.list";

/** What the caller may do with a to-do: everything as its owner, change it, or read it. */
export type TodoAccess = "manage" | "edit" | "read";
/** What the caller may do with a list: everything as its owner, put and change to-dos in it, or read it. */
export type ListAccess = "manage" | "write" | "read";

export interface PersonView { id: string; name?: string }

export interface TodoListView { id: string; title: string; owner: PersonView; primary: boolean; conversation?: string; access: ListAccess; version: number }

export interface DueView { date: PlainDate; time?: PlainTime; timeZone?: TimeZoneId; at?: Instant }
export interface PlannedView { start: LocalDateTime; end: LocalDateTime; timeZone: TimeZoneId; startAt: Instant; endAt: Instant; afterDue: boolean }
export type SourceView = { type: string; id: string; anchor?: { kind: string; id: string; at?: number; thread?: string }; available: true } | { type: string; available: false };

export interface TodoView {
  scheduleChanges?: ScheduleChange[];
  id: string;
  list: string;
  owner: PersonView;
  title: string;
  notes?: string;
  state: TodoState;
  due?: DueView;
  /** Open and past its due date, or its due time, for the viewer's zone. */
  overdue: boolean;
  planned?: PlannedView;
  busy: boolean;
  starred: boolean;
  following?: boolean;
  repeat?: { rule: string };
  series?: string;
  parent?: string;
  position: number;
  steps: { total: number; done: number };
  related: PersonView[];
  membersCanEdit: boolean;
  assignedTo?: PersonView;
  assignedBy?: PersonView;
  source?: SourceView;
  sourceChanged?: boolean;
  /** True when the owner accepted this meeting action item aloud in the meeting; still waits for confirmation (AGH-182). */
  acceptedInMeeting?: boolean;
  ruleChanges?: { rule: TaskRule; agent: PersonView; at: Instant; canUndo: boolean }[];
  canDelegate?: boolean;
  agentWork?: Pick<TodoAgentWork, "state" | "run" | "file" | "acceptedDigest"> & { error?: string; request?: string; acceptedLink?: string };
  createdBy: TodoCreator;
  createdAt: Instant;
  updatedAt: Instant;
  completedAt?: Instant;
  completedBy?: string;
  version: number;
  access: TodoAccess;
}

const id = (description: string): JsonSchema => ({ type: "string", minLength: 1, maxLength: 200, description });
const itemId = id("The to-do's id, as todos.item.list gives it.");
const listId = id("The list's id, as todos.list.list gives it.");
const person: JsonSchema = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" }, name: { type: "string" } } };
const title = { type: "string", minLength: 1, maxLength: 1024, description: "What is to be done, in a line." };
const notes = { type: "string", maxLength: 8192, description: "More about it, in the person's words." };
const dueInput: JsonSchema = {
  type: ["string", "null"],
  description: "When it is due: a date such as 2026-11-27, which stays that date wherever its owner is, or a local date and time such as 2026-11-27T17:00, in dueTimeZone. null takes the due date away.",
};
const dueTimeZone = { ...timeZoneSchema, description: "The zone a due time is in. Left out: the caller's own time zone. Not for a due date without a time." };
const plannedInput: JsonSchema = {
  type: ["object", "null"], additionalProperties: false, required: ["start", "end"],
  description: "The block in the calendar when its owner means to work on it, on a wall clock in timeZone. It is not the due date, and changing one never changes the other. null takes it away.",
  properties: {
    start: { ...localDateTimeSchema, description: "Where the block starts, such as 2026-11-26T14:00." },
    end: { ...localDateTimeSchema, description: "Where it ends, after its start." },
    timeZone: { ...timeZoneSchema, description: "The zone of start and end. Left out: the caller's own time zone." },
  },
};
const repeatInput: JsonSchema = {
  type: ["string", "null"], maxLength: 500,
  description: "How it repeats, as an RRULE counted from its due date, such as FREQ=WEEKLY;BYDAY=FR, with UNTIL or COUNT to end it. Needs a due date. null stops it repeating.",
};
const taskCardMessage = { type: "string", minLength: 1, description: "The message containing the task card to return to when the task has no other source." };
const sourceInput: JsonSchema = {
  type: "object", additionalProperties: false, required: ["type", "id"],
  description: "What it came from, kept as a reference: a file, minutes, a message. Whoever reads the to-do sees it only if they may read it themselves.",
  properties: {
    type: { type: "string", minLength: 1, description: "The resource's type, such as drive.file." },
    id: { type: "string", minLength: 1, description: "The resource's id." },
    anchor: {
      type: "object", additionalProperties: false, required: ["kind", "id"], description: "The place in it, such as the action item of minutes.",
      properties: { kind: { type: "string", minLength: 1 }, id: { type: "string", minLength: 1 }, at: { type: "integer", minimum: 0, description: "A moment of a recording, in milliseconds." }, thread: { type: "string", minLength: 1, description: "The root when the original Chat message is a reply." } },
    },
  },
};
const people = { type: "array", maxItems: 100, items: { type: "string", minLength: 1 }, description: "People of the organization by user id, as organization.people.search gives them." };

const dueSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["date"],
  properties: { date: plainDateSchema, time: plainTimeSchema, timeZone: timeZoneSchema, at: { ...instantSchema, description: "The instant a due time falls at." } },
};
const plannedSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["start", "end", "timeZone", "startAt", "endAt", "afterDue"],
  properties: {
    start: localDateTimeSchema, end: localDateTimeSchema, timeZone: timeZoneSchema, startAt: instantSchema, endAt: instantSchema,
    afterDue: { type: "boolean", description: "The block is after the due date or time: allowed, and marked." },
  },
};
export const todoSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "list", "owner", "title", "state", "overdue", "busy", "starred", "position", "steps", "related", "membersCanEdit", "createdBy", "createdAt", "updatedAt", "version", "access"],
  properties: {
    id: { type: "string" }, list: { type: "string" }, owner: person, title: { type: "string" }, notes: { type: "string" },
    state: { type: "string", enum: ["pending", "open", "done", "dismissed"], description: "pending waits for its owner, or the one it is assigned to, to confirm it." },
    scheduleChanges: { type: "array", items: scheduleChangeSchema },
    due: dueSchema, overdue: { type: "boolean" }, planned: plannedSchema, busy: { type: "boolean", description: "Whether its planned block counts as busy in free and busy." },
    starred: { type: "boolean", description: "Whether the to-do is starred for quick access." },
    following: { type: "boolean", description: "Whether the caller follows this space task in My Tasks." },
    repeat: { type: "object", additionalProperties: false, required: ["rule"], properties: { rule: { type: "string" } } },
    series: { type: "string", description: "The first to-do of the series a repeating one belongs to." },
    parent: { type: "string", description: "The to-do it is a step of." }, position: { type: "number" },
    steps: { type: "object", additionalProperties: false, required: ["total", "done"], properties: { total: { type: "integer" }, done: { type: "integer" } } },
    related: { type: "array", items: person }, membersCanEdit: { type: "boolean" }, assignedTo: person, assignedBy: person,
    source: {
      type: "object", required: ["type", "available"], description: "What it came from; available is false, with nothing of it, when the caller may not read it.",
      properties: { type: { type: "string" }, id: { type: "string" }, anchor: { type: "object", description: "The place in it." }, available: { type: "boolean" } },
    },
    sourceChanged: { type: "boolean", description: "The meeting action changed since it was first proposed. Review the pending task before confirming." },
    acceptedInMeeting: { type: "boolean", description: "The owner accepted this action item aloud in the meeting; it still waits for their confirmation (AGH-182)." },
    ruleChanges: { type: "array", items: { type: "object", additionalProperties: false, required: ["rule", "agent", "at", "canUndo"], properties: { rule: { enum: ["weeklyPlan", "organizedMeeting"] }, agent: person, at: instantSchema, canUndo: { type: "boolean" } } } },
    canDelegate: { type: "boolean", description: "The owner may ask their personal agent for a private editable draft." },
    agentWork: { type: "object", additionalProperties: false, required: ["state"], properties: {
      state: { type: "string", enum: ["queued", "working", "in_review", "accepted", "failed"] }, run: { type: "string" }, file: { type: "string" }, error: { type: "string" }, request: { type: "string" },
      acceptedDigest: { type: "string", pattern: "^[a-f0-9]{64}$", description: "SHA-256 of the UTF-8 document text the employee accepted." },
      acceptedLink: { type: "string", description: "The report link with the employee's accepted content digest, available to its owner while they can read the file." },
    } },
    createdBy: {
      type: "object", required: ["kind", "id"], description: "Who made it: a person, a person's Workspace Agent, or an app working for a person.",
      properties: { kind: { type: "string", enum: ["person", "agent", "app"] }, id: { type: "string" }, name: { type: "string" }, for: { type: "string" } },
    },
    createdAt: instantSchema, updatedAt: instantSchema, completedAt: instantSchema, completedBy: { type: "string" }, version: { type: "integer" },
    access: { type: "string", enum: ["manage", "edit", "read"], description: "What the caller may do with it." },
  },
};
const listSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "title", "owner", "primary", "access", "version"],
  properties: {
    id: { type: "string" }, title: { type: "string" }, owner: person, primary: { type: "boolean", description: "The owner's \"My tasks\", which is not deleted." },
    conversation: { type: "string", description: "The Chat space this list belongs to, when it is a space's shared task board." },
    access: { type: "string", enum: ["manage", "write", "read"] }, version: { type: "integer" },
  },
};
const subject: JsonSchema = todoListSubjectSchema;
const accessListSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["list", "entries"],
  properties: {
    list: { type: "string" },
    entries: { type: "array", items: { type: "object", required: ["subject", "level"], properties: { subject, level: { type: "string", enum: ["read", "write"] }, name: { type: "string" } } } },
  },
};

const base = { version: 1, module: "todos", execution: "inline", openWorld: false } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;
const query = { ...everywhere, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...everywhere, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;
const expectedVersion = { type: "integer", minimum: 1, description: "The version the change was made from, as the to-do last read said: a later one refuses the change. Left out: no check." };

export const todoOperations = {
  listLists: {
    ...query, id: "todos.list.list",
    acts: [{ act: "read", resource: "todos.list" }],
    description: "Lists the caller's lists of to-dos, \"My tasks\" first, then the lists others shared with them, each with what the caller may do with it. Use the ids with todos.item.list and todos.item.create.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "array", items: listSchema },
  },
  createList: {
    ...command, id: "todos.list.create",
    acts: [{ act: "create", resource: "todos.list", undo: "todos.list.delete" }],
    description: "Makes a list of to-dos of the caller's own, beside \"My tasks\", and answers with it. To-dos are put in it with todos.item.create or moved there with todos.item.update.",
    input: { type: "object", additionalProperties: false, required: ["title"], properties: { title: { type: "string", minLength: 1, maxLength: 200, description: "The list's name." } } },
    output: listSchema,
  },
  updateList: {
    ...command, id: "todos.list.update",
    acts: [{ act: "edit", resource: "todos.list", target: "list", reaches: ["people"] }],
    description: "Renames one of the caller's lists. Give expectedVersion, the version todos.list.list showed, so that a change made meanwhile is not overwritten.",
    input: { type: "object", additionalProperties: false, required: ["list", "title"], properties: { list: listId, title: { type: "string", minLength: 1, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 0 } } },
    output: listSchema,
  },
  deleteList: {
    ...command, effect: "destructive", id: "todos.list.delete",
    acts: [{ act: "delete", resource: "todos.list", target: "list" }],
    description: "Deletes one of the caller's own lists with every to-do in it, for good. \"My tasks\" is not deleted. Move to-dos out first with todos.item.update to keep them.",
    input: { type: "object", additionalProperties: false, required: ["list"], properties: { list: listId } },
    output: { type: "object", additionalProperties: false, required: ["list", "deleted"], properties: { list: { type: "string" }, deleted: { type: "boolean" } } },
  },
  listAccess: {
    ...query, id: "todos.list.access",
    acts: [{ act: "read", resource: "todos.list", target: "list" }],
    description: "Says whom one of the caller's lists is shared with and at which level: read sees its to-dos, write also puts and changes to-dos in it. Only its owner asks.",
    input: { type: "object", additionalProperties: false, required: ["list"], properties: { list: listId } },
    output: accessListSchema,
  },
  shareList: {
    ...command, idempotent: true, id: "todos.list.share",
    acts: [{ act: "share", resource: "todos.list", target: "list", reaches: ["people"] }],
    description: "Shares one of the caller's lists with a person, a group or a Chat conversation: read to see its to-dos, write to also add and change them. Sharing with a conversation follows its membership. Sharing again changes the level. Answers who it is shared with now.",
    input: { type: "object", additionalProperties: false, required: ["list", "subject", "level"], properties: { list: listId, subject, level: { type: "string", enum: ["read", "write"] } } },
    output: accessListSchema,
  },
  unshareList: {
    ...command, idempotent: true, id: "todos.list.unshare",
    acts: [{ act: "revoke", resource: "todos.list", target: "list" }],
    description: "Stops sharing a list with a person, a group or a Chat conversation; someone it is shared with may also leave it themselves. The to-dos in it stay. Answers who it is shared with now.",
    input: { type: "object", additionalProperties: false, required: ["list", "subject"], properties: { list: listId, subject } },
    output: accessListSchema,
  },
  listItems: {
    ...query, id: "todos.item.list",
    acts: [{ act: "read", resource: "todos.todo" }],
    description: "Lists the to-dos the caller may see: their own, those shared with them and those in lists shared with them, steps included with their parent. view narrows them as the Tasks view's filters do; from and to keep only those due or planned between two instants, as the calendar draws them, pending ones left out.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        ids: { type: "array", items: itemId, maxItems: 1000,
          description: "Read these specific items with the same visibility as individual reads, including the owner's dismissed items. May be combined only with timeZone." },
        list: { ...listId, description: "Only this list's to-dos." },
        view: {
          type: "string", enum: ["all", "open", "pending", "overdue", "today", "upcoming", "undated", "assigned", "shared", "starred", "done"],
          description: "all (the default; everything but dismissed), open, pending (waiting for the caller to confirm), overdue, today, upcoming, undated (open without a due date), assigned (to the caller by someone), shared (with the caller as a related member), starred (open starred to-dos), done.",
        },
        starred: { type: "boolean", description: "When given, keeps only starred (true) or unstarred (false) to-dos." },
        from: { ...instantSchema, description: "With to: only to-dos due or planned from this instant." },
        to: { ...instantSchema, description: "With from: only to-dos due or planned before this instant." },
        timeZone: { ...timeZoneSchema, description: "The zone today, overdue and a due date are read in. Left out: the caller's own." },
      },
    },
    output: { type: "object", additionalProperties: false, required: ["timeZone", "items"], properties: { timeZone: timeZoneSchema, items: { type: "array", items: todoSchema } } },
  },
  followItem: {
    ...command, idempotent: true, id: "todos.item.follow",
    acts: [{ act: "read", resource: "todos.todo", target: "item" }],
    description: "Shows or hides another member's space task in the caller's My Tasks. Ownership and access stay the same.",
    input: {
      type: "object", additionalProperties: false, required: ["item", "following"],
      properties: {
        item: itemId, following: { type: "boolean", description: "Show the task in My Tasks while the caller can read it." },
        message: taskCardMessage,
      },
    },
    output: todoSchema,
  },
  getItem: {
    ...query, id: "todos.item.get",
    acts: [{ act: "read", resource: "todos.todo", target: "item" }],
    description: "Reads one to-do the caller may see, with its due date, planned time, repetition, steps counted, related members and its source, which shows only if the caller may read it now.",
    input: { type: "object", additionalProperties: false, required: ["item"], properties: { item: itemId, timeZone: { ...timeZoneSchema, description: "The zone overdue is read in." } } },
    output: todoSchema,
  },
  delegateItem: {
    ...command, id: "todos.item.delegate",
    acts: [{ act: "edit", resource: "todos.todo", target: "item" }, { act: "run_once", resource: "copilot.agent" }, { act: "spend", resource: "models.use" }],
    description: "The owner gives an open to-do to their personal agent to prepare a private editable draft. Read the task for progress, the run and the resulting file.",
    input: { type: "object", additionalProperties: false, required: ["item", "expectedVersion"], properties: { item: itemId, expectedVersion, instruction: notes } },
    output: todoSchema,
  },
  reviewItem: {
    ...command, id: "todos.item.review",
    acts: [{ act: "edit", resource: "todos.todo", target: "item" }],
    description: "The owner accepts the delivered draft or asks for a revision with feedback. Acceptance leaves the to-do open for the owner to mark completed.",
    input: { type: "object", additionalProperties: false, required: ["item", "expectedVersion", "decision"], properties: {
      item: itemId, expectedVersion, decision: { type: "string", enum: ["revise", "accept"] }, feedback: notes,
    } }, output: todoSchema,
  },
  createItem: {
    ...command, id: "todos.item.create",
    acts: [{ act: "create", resource: "todos.todo", reaches: ["people"], undo: "todos.item.delete" }],
    description: "Makes a to-do as the caller, in their \"My tasks\" or a list they may write to, and answers with it. One the person asked for goes straight into the list; set proposed when an agent or a program suggests it on its own, and it waits in the person's pending. Give parent to make a step of another to-do.",
    input: {
      type: "object", additionalProperties: false, required: ["title"],
      properties: {
        title, notes, list: { ...listId, description: "The list. Left out: the caller's \"My tasks\", or the parent's list for a step." },
        projectAssignee: { type: "string", description: "A member responsible for a new shared project task." },
        due: dueInput, dueTimeZone, planned: plannedInput, repeat: repeatInput,
        busy: { type: "boolean", description: "Whether its planned block makes its owner busy. Defaults to free for a shared project task and busy otherwise." },
        starred: { type: "boolean", description: "Whether the to-do starts starred. Default false." },
        parent: { ...itemId, description: "The to-do this is a step of, one level deep." },
        related: { ...people, description: "People to add as related members, as picking them with @ does: they see it and follow it, and are told." },
        source: sourceInput,
        proposed: { type: "boolean", description: "true when it is suggested rather than asked for: it waits in its owner's pending until they confirm it." },
      },
    },
    output: todoSchema,
  },
  updateItem: {
    ...command, id: "todos.item.update",
    acts: [{ act: "edit", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Changes a to-do: its title, notes, due date, repetition, list, place, starred state, related members, whether they may change it, or whose step it is. A field left out stays; null takes a due date, a repetition or a parent away. The planned time is changed with todos.item.schedule.",
    input: {
      type: "object", additionalProperties: false, required: ["item"],
      properties: {
        item: itemId, expectedVersion, title, notes, due: dueInput, dueTimeZone, repeat: repeatInput,
        list: { ...listId, description: "Moves it, with its steps, to another list the caller may write to." },
        position: { type: "number", description: "Its place among its list's to-dos or its parent's steps: smaller comes first." },
        busy: { type: "boolean", description: "Whether its planned block makes its owner busy." },
        starred: { type: "boolean", description: "Stars or unstars the to-do." },
        related: { ...people, description: "Its related members, all of them: those added are told, as with @." },
        membersCanEdit: { type: "boolean", description: "Whether related members may change it. Only its owner sets it." },
        parent: { type: ["string", "null"], description: "Makes it a step of another to-do, or with null a to-do of its own again." },
      },
    },
    output: todoSchema,
  },
  scheduleItem: {
    ...command, id: "todos.item.schedule",
    acts: [{ act: "edit", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Plans a time to work on a to-do: a block in its owner's calendar, which makes them busy unless busy is false. Moving or stretching the block is planning it again. The due date never changes with it.",
    input: {
      type: "object", additionalProperties: false, required: ["item", "start", "end"],
      properties: {
        item: itemId, expectedVersion,
        start: { ...localDateTimeSchema, description: "Where the block starts, such as 2026-11-26T14:00." },
        end: { ...localDateTimeSchema, description: "Where it ends, after its start." },
        timeZone: { ...timeZoneSchema, description: "The zone of start and end. Left out: the caller's own." },
      },
    },
    output: todoSchema,
  },
  unscheduleItem: {
    ...command, idempotent: true, id: "todos.item.unschedule",
    acts: [{ act: "edit", resource: "todos.todo", target: "item" }],
    description: "Removes a to-do's planned block from the calendar and nothing else: the to-do stays in its list with its due date, to be planned again with todos.item.schedule.",
    input: { type: "object", additionalProperties: false, required: ["item"], properties: { item: itemId } },
    output: todoSchema,
  },
  completeItem: {
    ...command, id: "todos.item.complete",
    acts: [{ act: "edit", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Finishes a to-do, in every view at once. With open steps, say what becomes of them with steps: complete or leave. A repeating to-do makes its next occurrence, its planned block moved by the same step; skip moves it to the next occurrence without finishing this one.",
    input: {
      type: "object", additionalProperties: false, required: ["item"],
      properties: {
        item: itemId,
        steps: { type: "string", enum: ["complete", "leave"], description: "With open steps: finish them too, or leave them open." },
        skip: { type: "boolean", description: "For a repeating to-do: skip this occurrence, leaving the others." },
      },
    },
    output: { type: "object", additionalProperties: false, required: ["item"], properties: { item: todoSchema, next: todoSchema } },
  },
  reopenItem: {
    ...command, idempotent: true, id: "todos.item.reopen",
    acts: [{ act: "edit", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Undoes finishing a to-do: it is open again in every view. A repeating to-do's next occurrence, made when it was finished, stays.",
    input: { type: "object", additionalProperties: false, required: ["item"], properties: { item: itemId } },
    output: todoSchema,
  },
  confirmItem: {
    ...command, id: "todos.item.confirm",
    acts: [{ act: "approve", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Accepts a pending to-do, one proposed to the caller or assigned to them, with any change to its title, due date or list. It needs no date. An assigned one becomes the caller's, the one who assigned it staying a related member.",
    input: { type: "object", additionalProperties: false, required: ["item"], properties: { item: itemId, title, due: dueInput, dueTimeZone, list: listId, message: taskCardMessage, expectedVersion } },
    output: todoSchema,
  },
  dismissItem: {
    ...command, idempotent: true, id: "todos.item.dismiss",
    acts: [{ act: "decline", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Declines a pending to-do. One proposed to the caller is dismissed and not proposed again; one assigned to them goes back, open, to whoever assigned it.",
    input: { type: "object", additionalProperties: false, required: ["item"], properties: { item: itemId } },
    output: todoSchema,
  },
  assignItem: {
    ...command, id: "todos.item.assign",
    acts: [{ act: "assign", resource: "todos.todo", target: "item", reaches: ["people"] }],
    description: "Gives one of the caller's to-dos to another member: it waits in their pending until they confirm it, and becomes theirs then. It grants them that to-do and nothing else, not its source.",
    input: { type: "object", additionalProperties: false, required: ["item", "to"], properties: { item: itemId, to: { type: "string", minLength: 1, description: "The member's user id, as organization.people.search gives it." } } },
    output: todoSchema,
  },
  deleteItem: {
    ...command, effect: "destructive", id: "todos.item.delete",
    acts: [{ act: "delete", resource: "todos.todo", target: "item" }],
    description: "Deletes a to-do of the caller's, with its steps, for good. Finishing it with todos.item.complete keeps it as done instead.",
    input: { type: "object", additionalProperties: false, required: ["item"], properties: { item: itemId } },
    output: { type: "object", additionalProperties: false, required: ["item", "deleted"], properties: { item: { type: "string" }, deleted: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;

const itemData = (extra: Record<string, JsonSchema> = {}, required: string[] = []): JsonSchema & { type: "object" } => ({
  type: "object", additionalProperties: false, required: ["item", "list", ...required],
  properties: { item: { type: "string", description: "The to-do's id." }, list: { type: "string", description: "The list it is in." }, ...extra },
});
const changedItem = (type: string, description: string, data = itemData()): EventDefinition => ({ type, version: 1, resource: TODO, description, data });
const listData: JsonSchema & { type: "object" } = { type: "object", additionalProperties: false, required: ["list"], properties: { list: { type: "string", description: "The list's id." } } };

/** Each change of a to-do is an event about it (CAL-031), carrying ids and the names of fields, never titles or dates. */
export const todoEvents = {
  rulesConfigured: { type: "todos.rules.configured", version: 1, resource: TODO, description: "An employee changed which task rules their personal agent can apply.",
    data: { type: "object", additionalProperties: false, required: ["person"], properties: { person: { type: "string" } } } },
  created: changedItem("todos.item.created", "A to-do was made, by a person, their agent or an app, in a list or as a step; state says whether it waits in pending.",
    itemData({ state: { type: "string", enum: ["pending", "open"] }, parent: { type: "string" }, by: { type: "string", enum: ["person", "agent", "app"] } }, ["state"])),
  confirmed: changedItem("todos.item.confirmed", "A pending to-do was accepted by its owner, or by the one it was assigned to, who owns it now."),
  dismissed: changedItem("todos.item.dismissed", "A pending to-do was declined: dismissed, or given back to whoever assigned it."),
  changed: changedItem("todos.item.changed", "A to-do's title, notes, due date, repetition, list, place, starred state, related members or parent changed; fields names them.",
    itemData({ fields: { type: "array", items: { type: "string" } } }, ["fields"])),
  following: { ...changedItem("todos.item.following", "A person added or removed a space task in My Tasks.",
    itemData({ following: { type: "boolean" } }, ["following"])), audience: "actor", flowSubjectRead: true } satisfies EventDefinition,
  scheduled: changedItem("todos.item.scheduled", "A to-do's planned block was put in the calendar, moved or stretched. Its due date did not change."),
  unscheduled: changedItem("todos.item.unscheduled", "A to-do's planned block was removed from the calendar; the to-do stays with its due date."),
  completed: changedItem("todos.item.completed", "A to-do was finished, or a repeating one's occurrence skipped; next names the occurrence it made.",
    itemData({ next: { type: "string", description: "The next occurrence of a repeating to-do." }, skipped: { type: "boolean" } })),
  reopened: changedItem("todos.item.reopened", "A finished to-do was opened again."),
  assigned: { ...changedItem("todos.item.assigned", "A to-do was given to a member; it waits in their pending.", itemData({ to: { type: "string" } }, ["to"])),
    attention: { people: ["to"], read: { capability: "todos.item.get", argument: "item", people: ["assignedTo"] } } },
  deleted: { type: "todos.item.deleted", version: 1, resource: LIST, description: "A to-do was deleted, with its steps, from a list.", data: itemData() } satisfies EventDefinition,
  listCreated: { type: "todos.list.created", version: 1, resource: LIST, description: "A person made a list of to-dos.", data: listData } satisfies EventDefinition,
  listChanged: { type: "todos.list.changed", version: 1, resource: LIST, description: "A list of to-dos was renamed by its owner.", data: listData } satisfies EventDefinition,
  listDeleted: { type: "todos.list.deleted", version: 1, resource: LIST, description: "A list of to-dos was deleted with its to-dos.", data: listData } satisfies EventDefinition,
  listShared: {
    type: "todos.list.shared", version: 1, resource: LIST, description: "A list was shared with someone, at another level, or no longer.",
    data: { type: "object", additionalProperties: false, required: ["list", "subject"], properties: { list: { type: "string" }, subject: { type: "object", description: "Whom: kind user or group, with its id." }, level: { type: "string", description: "The level now; absent when it is no longer shared with them." } } },
  } satisfies EventDefinition,
  mention: mentionCreatedEvent("todos", TODO, "Someone was added to a to-do as a related member with @: the person by id, the to-do, who added them, and whether they could read it."),
  mentionRemoved: mentionRemovedEvent("todos", TODO, "Someone is no longer a related member of a to-do, or the to-do was deleted: the person by id and the to-do. Whoever was not told of being added yet is not told (MN1)."),
} satisfies Record<string, EventDefinition>;
