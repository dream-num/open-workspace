import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * After the meeting (MA9; requirements-agent-host, AGH-180 to AGH-183, section 8, section 10 items 9 & 10;
 * HAT-61 to HAT-64):
 *
 * - Linking a meeting to a Chat conversation/thread and posting the ONE set of minutes (WSA-056) back once as a
 *   standard Drive file card granting conversation members "can view" (default) or "can edit" access following
 *   membership (CHAT-040, CHAT-041), directly by default or after host review when "show me first" is set.
 * - Tracking action items from hosted meetings until done, dismissed, muted by the owner (WSA-031), or past the
 *   follow-up window (default 30 days after due, section 8): private pre-due reminder to the owner, live status at
 *   the next occurrence's opening, and overdue notice to the host.
 * - All capability inputs are flat objects with no top-level oneOf/anyOf/allOf so MCP tools stay portable.
 */

export const minutesShareRoles = ["viewer", "commenter", "editor"] as const;
export type MinutesShareRole = (typeof minutesShareRoles)[number];

export const meetingMinutesPostStates = ["pending_review", "posted", "failed", "skipped"] as const;
export type MeetingMinutesPostState = (typeof meetingMinutesPostStates)[number];

export const actionFollowupStates = ["following", "completed", "dismissed", "muted", "expired", "stopped"] as const;
export type ActionFollowupState = (typeof actionFollowupStates)[number];

/** Defaults from docs/requirements-agent-host.md section 8, changeable by administrators. */
export const AFTER_MEETING_DEFAULTS = {
  /** Following an action item until 30 days after it is due (section 8). */
  followUpDays: 30,
  /** Hours before a due date/time at which the owner receives a private pre-due reminder (AGH-183). */
  reminderLeadHours: 24,
} as const;

/** Chat conversation and optional thread a meeting belongs to (AGH-180, AGH-251). */
export interface MeetingConversationLink {
  id: string;
  thread?: string;
}

/** Host's settings for posting meeting minutes back to the linked conversation (Owner Decision #10). */
export interface MeetingPostMinutesSettings {
  /** When true ("show me first"), holds minutes for the host's in-person approval before posting. Default false. */
  reviewBeforePost?: boolean;
  /** Access granted to conversation members on the posted minutes Drive card: "viewer" (default), "commenter" or "editor". */
  share?: MinutesShareRole;
}

export interface MeetingMinutesPostPreview {
  title: string;
  decisions: string[];
  actionItems: { text: string; owner?: string; ownerName?: string; dueDate?: string; acceptedInMeeting?: boolean }[];
  parkedItems?: { text: string; raisedByName?: string }[];
  openQuestions?: { question: string; askedByName?: string }[];
}

export interface MeetingMinutesPostView {
  summary: string;
  meeting: string;
  call: string;
  conversation: string;
  thread?: string;
  host: string;
  state: MeetingMinutesPostState;
  share: MinutesShareRole;
  reviewBeforePost: boolean;
  file?: string;
  message?: string;
  summaryRevision: number;
  preview?: MeetingMinutesPostPreview;
  error?: string;
  createdAt: number;
  updatedAt: number;
  postedAt?: number;
}

export interface ActionFollowupView {
  id: string;
  meeting: string;
  call: string;
  summary: string;
  todoId: string;
  host: string;
  owner: string;
  ownerName?: string;
  title: string;
  dueDate?: string;
  state: ActionFollowupState;
  todoState?: "pending" | "open" | "done" | "dismissed";
  overdue?: boolean;
  remindedBeforeAt?: number;
  overdueNotifiedAt?: number;
  followUntil?: number;
  createdAt: number;
  updatedAt: number;
}

const id = { type: "string", minLength: 1, maxLength: 200 } as const;
const time = { type: "integer", minimum: 0 } as const;

export const meetingConversationLinkSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  description: "The Chat conversation (and optional thread root message) this meeting belongs to.",
  properties: {
    id: { ...id, description: "The Chat conversation or space id." },
    thread: { ...id, description: "Optional thread root message id inside the conversation." },
  },
} as const satisfies JsonSchema;

export const meetingPostMinutesSettingsSchema = {
  type: "object",
  additionalProperties: false,
  description: "How meeting minutes are posted back to the meeting's linked conversation (AGH-180).",
  properties: {
    reviewBeforePost: { type: "boolean", description: "When true ('show me first'), hold minutes for the host's review before posting. False posts automatically (default)." },
    share: { type: "string", enum: [...minutesShareRoles], description: "Access granted to conversation members on the minutes card: 'viewer' (default), 'commenter' or 'editor'." },
  },
} as const satisfies JsonSchema;

export const meetingMinutesPostPreviewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "decisions", "actionItems"],
  properties: {
    title: { type: "string" },
    decisions: { type: "array", items: { type: "string" } },
    actionItems: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string" },
          owner: { type: "string" },
          ownerName: { type: "string" },
          dueDate: { type: "string" },
          acceptedInMeeting: { type: "boolean" },
        },
      },
    },
    parkedItems: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: { text: { type: "string" }, raisedByName: { type: "string" } },
      },
    },
    openQuestions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question"],
        properties: { question: { type: "string" }, askedByName: { type: "string" } },
      },
    },
  },
} as const satisfies JsonSchema;

export const meetingMinutesPostViewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "meeting", "call", "conversation", "host", "state", "share", "reviewBeforePost", "summaryRevision", "createdAt", "updatedAt"],
  properties: {
    summary: id,
    meeting: id,
    call: id,
    conversation: id,
    thread: id,
    host: id,
    state: { type: "string", enum: [...meetingMinutesPostStates] },
    share: { type: "string", enum: [...minutesShareRoles] },
    reviewBeforePost: { type: "boolean" },
    file: id,
    message: id,
    summaryRevision: { type: "integer", minimum: 1 },
    preview: meetingMinutesPostPreviewSchema,
    error: { type: "string" },
    createdAt: time,
    updatedAt: time,
    postedAt: time,
  },
} as const satisfies JsonSchema;

export const actionFollowupViewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "meeting", "call", "summary", "todoId", "host", "owner", "title", "state", "createdAt", "updatedAt"],
  properties: {
    id,
    meeting: id,
    call: id,
    summary: id,
    todoId: id,
    host: id,
    owner: id,
    ownerName: { type: "string" },
    title: { type: "string" },
    dueDate: { type: "string" },
    state: { type: "string", enum: [...actionFollowupStates] },
    todoState: { type: "string", enum: ["pending", "open", "done", "dismissed"] },
    overdue: { type: "boolean" },
    remindedBeforeAt: time,
    overdueNotifiedAt: time,
    followUntil: time,
    createdAt: time,
    updatedAt: time,
  },
} as const satisfies JsonSchema;

const allChannels = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "meet", version: 1, execution: "inline" } as const;

export const callAfterMeetingCapabilities = {
  postMinutes: {
    ...allChannels,
    id: "meet.minutes.post",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["read", "write"] },
    acts: [
      { act: "post", resource: "chat.conversation", target: "conversation", reaches: ["people"], when: "conversation" },
      { act: "share", resource: "drive.file", reaches: ["people"] },
      { act: "export", resource: "minutes.summary", target: "summary", when: "summary" },
    ],
    description: "Posts or approves posting a meeting's minutes back to its linked Chat conversation as a Drive file card labeled as the host's agent, granting conversation members viewer (default), commenter or editor access following membership. Idempotent: repeating after posting returns the existing post without duplicating. When 'show me first' held the post for review, only the host in person may approve and post it.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        meeting: { ...id, description: "The meeting id." },
        call: { ...id, description: "Optional call id; resolves the latest minutes post for that call." },
        summary: { ...id, description: "The minutes summary id to post." },
        conversation: { ...id, description: "Optional Chat conversation id overriding or supplying the meeting's linked conversation." },
        thread: { ...id, description: "Optional thread root message id inside the conversation." },
        share: { type: "string", enum: [...minutesShareRoles], description: "Access granted to conversation members on the minutes card: 'viewer' (default), 'commenter' or 'editor'." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["post"],
      properties: { post: meetingMinutesPostViewSchema },
    },
  },
  minutesStatus: {
    ...allChannels,
    id: "meet.minutes.status",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "meet.meeting", target: "meeting", when: "meeting" }],
    description: "Lists the minutes post-back status (pending host review, posted with Drive file card and message id, failed or skipped) for a meeting, call, or summary.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        meeting: { ...id, description: "The meeting id." },
        call: { ...id, description: "Optional call id filter." },
        summary: { ...id, description: "Optional minutes summary id filter." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["posts"],
      properties: { posts: { type: "array", items: meetingMinutesPostViewSchema } },
    },
  },
  followupList: {
    ...allChannels,
    id: "meet.followup.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "meet.meeting", target: "meeting", when: "meeting" }],
    description: "Lists action-item follow-ups tracked by the hosting agent for a meeting, a call, or the caller (as host or owner), including live to-do status, reminder timestamps, and follow-up window expiry.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        meeting: { ...id, description: "Optional meeting id to filter by." },
        call: { ...id, description: "Optional call id to filter by." },
        state: { type: "string", enum: [...actionFollowupStates], description: "Optional follow-up state filter." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["followups"],
      properties: { followups: { type: "array", items: actionFollowupViewSchema } },
    },
  },
  followupCheck: {
    ...allChannels,
    id: "meet.followup.check",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["read", "write"] },
    acts: [{ act: "notify", resource: "meet.meeting", target: "meeting", reaches: ["people"], when: "meeting" }],
    description: "Evaluates tracked action-item follow-ups for a meeting or call against the workspace clock and current to-do states: sends due-soon private reminders to owners, notifies the host of overdue items, and stops following completed, dismissed, muted, or expired items.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        meeting: { ...id, description: "Optional meeting id to evaluate." },
        call: { ...id, description: "Optional call id to evaluate." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["checked", "reminded", "overdue", "ended"],
      properties: {
        checked: { type: "integer", minimum: 0 },
        reminded: { type: "integer", minimum: 0 },
        overdue: { type: "integer", minimum: 0 },
        ended: { type: "integer", minimum: 0 },
      },
    },
  },
  followupMute: {
    ...allChannels,
    id: "meet.followup.mute",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "meet.meeting", target: "meeting", when: "meeting" }],
    description: "Stops action-item follow-up reminders for one tracked item or for all items of a meeting: an owner tells the host's agent to stop reminding them (WSA-031, notifying the host), or the host stops following an item.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        followup: { ...id, description: "A specific follow-up id to mute or stop." },
        meeting: { ...id, description: "A meeting id to mute all your reminders for (or stop all follow-ups as host)." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["stopped"],
      properties: { stopped: { type: "integer", minimum: 0 } },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

const event = (
  type: string,
  description: string,
  resource: string,
  required: string[],
  properties: Record<string, unknown>,
  extra?: { flowSubjectRead?: true },
): EventDefinition =>
  ({ type, version: 1, description, resource, ...extra, data: { type: "object", required, properties } });

export const callAfterMeetingEvents: EventDefinition[] = [
  event("meet.minutes.held", "A meeting's minutes are ready and held for the host's review before posting to the linked Chat conversation ('show me first').", "meet.meeting", ["meeting", "call", "summary", "conversation"], {
    meeting: { type: "string", description: "The meeting's id." },
    call: { type: "string", description: "The call's id." },
    summary: { type: "string", description: "The minutes summary id." },
    conversation: { type: "string", description: "The target Chat conversation id." },
    thread: { type: "string", description: "The target thread root message id, when linked to a thread." },
  }, { flowSubjectRead: true }),
  event("meet.minutes.posted", "The hosting agent posted a meeting's minutes back to its linked Chat conversation as a shared Drive file card.", "meet.meeting", ["meeting", "call", "summary", "conversation", "message", "file", "share"], {
    meeting: { type: "string", description: "The meeting's id." },
    call: { type: "string", description: "The call's id." },
    summary: { type: "string", description: "The minutes summary id." },
    conversation: { type: "string", description: "The Chat conversation id." },
    thread: { type: "string", description: "The thread root message id, if posted in a thread." },
    message: { type: "string", description: "The posted Chat message id." },
    file: { type: "string", description: "The shared Drive minutes document id." },
    share: { type: "string", enum: [...minutesShareRoles], description: "Access granted to conversation members." },
  }),
  event("meet.followup.reminded", "The hosting agent sent an action-item owner a private reminder before its due date.", "meet.meeting", ["followup", "meeting", "todoId", "owner"], {
    followup: { type: "string" },
    meeting: { type: "string" },
    todoId: { type: "string" },
    owner: { type: "string" },
  }, { flowSubjectRead: true }),
  event("meet.followup.overdue", "The hosting agent notified the meeting host that a tracked action item is overdue.", "meet.meeting", ["followup", "meeting", "todoId", "host", "owner"], {
    followup: { type: "string" },
    meeting: { type: "string" },
    todoId: { type: "string" },
    host: { type: "string" },
    owner: { type: "string" },
  }, { flowSubjectRead: true }),
  event("meet.followup.stopped", "Follow-up on a meeting action item ended (completed, dismissed, muted by owner, expired, or stopped).", "meet.meeting", ["followup", "meeting", "todoId", "reason"], {
    followup: { type: "string" },
    meeting: { type: "string" },
    todoId: { type: "string" },
    reason: { type: "string", enum: ["completed", "dismissed", "muted", "expired", "stopped"] },
  }),
];
