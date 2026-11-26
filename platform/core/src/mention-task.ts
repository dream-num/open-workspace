import { authorizationDetailsSchema, type AuthorizationDetail } from "./grant.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";
import { taskReachSchema, type TaskReach } from "./task.ts";

export const chatTaskStates = ["queued", "running", "waiting_for_input", "completed", "failed", "cancelled"] as const;
export type ChatTaskState = (typeof chatTaskStates)[number];

const waitReasons = ["grant", "input"] as const;

/** One task per workspace, source message and connector (AGP-084, CHAT-102). */
export type MentionTask = {
  id: string;
  workspace: string;
  conversation: string;
  /** The root message, including when the mention itself starts the thread. */
  thread: string;
  message: string;
  author: string;
  connector: string;
  /** File ids named in the source message. */
  files: string[];
  /** The queue's admission snapshot. Targets and uses are bounded by this thread and these files. */
  reach: TaskReach;
} & (
  | { state: "waiting_for_input"; waitReason: (typeof waitReasons)[number] }
  | { state: Exclude<ChatTaskState, "waiting_for_input">; waitReason?: never }
);

const id = { type: "string", minLength: 1 };
export const mentionTaskSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "conversation", "thread", "message", "author", "connector", "files", "reach", "state"],
  properties: {
    id, workspace: id, conversation: id, thread: id, message: id, author: id, connector: id,
    files: { type: "array", uniqueItems: true, items: id }, reach: taskReachSchema,
    state: { enum: chatTaskStates }, waitReason: { enum: waitReasons },
  },
  if: { properties: { state: { const: "waiting_for_input" } } },
  then: { required: ["waitReason"] },
  else: { properties: { waitReason: false } },
} as const;

/** Chat and programs receive this projection under the reader's current access. */
export interface MentionTaskView extends Pick<MentionTask, "id" | "conversation" | "thread" | "state"> {
  author?: string;
  canCancel?: boolean;
  read?: ResourceRef[];
  answer?: string;
  question?: string;
  /** Only the requester receives the id needed to decide this particular approval. */
  ask?: { id: string; question: string };
  reason?: string;
  waitReason?: MentionTask["waitReason"];
  authorization_details?: AuthorizationDetail[];
  grantUrl?: string;
}

export const mentionTaskViewSchema = {
  type: "object", additionalProperties: false, required: ["id", "conversation", "thread", "state"],
  properties: {
    id, conversation: id, thread: id, state: { enum: chatTaskStates }, author: id, canCancel: { type: "boolean" },
    read: { type: "array", items: resourceRefSchema }, answer: { type: "string" }, question: { type: "string" },
    ask: { type: "object", additionalProperties: false, required: ["id", "question"], properties: { id, question: id } },
    reason: id, waitReason: { enum: waitReasons }, authorization_details: authorizationDetailsSchema, grantUrl: id,
  },
} as const;

export type MentionTaskAnswer =
  | { id: string; answer: string }
  | { id: string; ask: string; allow: boolean };

export const mentionTaskAnswerSchema = {
  type: "object", additionalProperties: false, required: ["id"],
  properties: { id, answer: { ...id, maxLength: 4096 }, ask: id, allow: { type: "boolean" } },
  oneOf: [
    { required: ["answer"], not: { anyOf: [{ required: ["ask"] }, { required: ["allow"] }] } },
    { required: ["ask", "allow"], not: { required: ["answer"] } },
  ],
} as const;
