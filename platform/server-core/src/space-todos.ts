import type { ExecutionContext } from "@open-workspace/core/context";
import type { Instant, PlainDate, PlainTime, TimeZoneId } from "@open-workspace/core/localization";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * The port between Chat and Todos for a space's shared task board and commitment proposals (CA4; requirements-agent-host,
 * AGH-230 to AGH-234). Todos implements it and Chat looks it up when used so neither module imports the other.
 *
 * - A space's task list is a regular `todos.list` (`space:<conversation>`) granted to `{ kind: "chat.conversation", id }`,
 *   so access follows conversation membership (AGH-231).
 * - Proposing a commitment always creates a `pending` to-do owned by the member who made it; nothing appears on the
 *   space's board until that owner confirms it via `todos.item.confirm` (AGH-230, HAT-84).
 * - Completing a space to-do is always done through `todos.item.complete` as the owner (AGH-234).
 */

export interface SpaceTodoItem {
  id: string;
  list: string;
  owner: { id: string; name?: string };
  title: string;
  notes?: string;
  state: "pending" | "open" | "done" | "dismissed";
  due?: { date: PlainDate; time?: PlainTime; timeZone?: TimeZoneId; at?: Instant };
  overdue: boolean;
  source?: { type: string; id: string; anchor?: { kind: string; id: string; at?: number; thread?: string }; available: true } | { type: string; available: false };
  createdBy: { kind: "person" | "agent" | "app"; id: string; name?: string; for?: string };
  version: number;
  access: "manage" | "edit" | "read";
}

export interface SpaceTodoProposal {
  workspace: string;
  conversation: string;
  spaceTitle: string;
  /** The member who made the commitment: they own the pending to-do and must confirm it. */
  owner: string;
  title: string;
  due?: PlainDate;
  /** The source message and optional thread root in the space (CAL-013). */
  message: string;
  thread?: string;
}

/** Input for creating a personal task in the caller's default list from another module's resource (LK0/LK5; CHAT-145). */
export interface CreateTaskFromSourceInput {
  title: string;
  notes?: string;
  link?: string;
  source: ResourceRef;
}

export interface SpaceTodos {
  /** Ensures the space's shared list exists and is granted to the conversation (AGH-231). */
  ensureSpaceList(context: ExecutionContext, conversation: string, title: string): Promise<{ id: string; title: string }>;
  /** Keeps the space's shared list title in line when a space is renamed. */
  renameSpaceList?(workspace: string, conversation: string, title: string): Promise<void>;
  /** Removes the space's shared list when a space is deleted. */
  deleteSpaceList?(workspace: string, conversation: string): Promise<void>;
  /**
   * Proposes a pending to-do to its owner from a commitment in a space message (AGH-230, HAT-84). Idempotent per
   * `(workspace, conversation, message, owner)`: if a proposal was already made (including confirmed or dismissed),
   * returns `{ created: false, item }` and does not re-propose a dismissed commitment.
   */
  propose(context: ExecutionContext, proposal: SpaceTodoProposal): Promise<{ created: boolean; item: SpaceTodoItem }>;
  /** Lists open to-dos on a space's shared board, for scheduled reminders and weekly summaries (system read). */
  listOpen(workspace: string, conversation: string, timeZone: TimeZoneId): Promise<SpaceTodoItem[]>;
  /** Reads a single to-do by id for reminder verification and check-mark completion matching (system read). */
  getSystem(workspace: string, id: string, timeZone: TimeZoneId): Promise<SpaceTodoItem | undefined>;
  /** Creates a task in the caller's default personal Tasks list linked back to `source` (CHAT-145, LK5). */
  createFromSource?(context: ExecutionContext, input: CreateTaskFromSourceInput): Promise<{ id: string; list: string; title: string }>;
}

/** Looked up on-use because Todos and Chat are independent modules. */
export const SPACE_TODOS = token<SpaceTodos>("workspace.space-todos", "a Chat space's shared task board and commitment proposals", "on-use");
