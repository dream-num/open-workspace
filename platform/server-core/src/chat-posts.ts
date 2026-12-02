import type { ExecutionContext } from "@open-workspace/core/context";
import type { AgentFace, AgentPersona } from "@open-workspace/core/agent-face";
import type { OrganizationGoalReceipt } from "@open-workspace/core/mention";
import type { AnswerKept, ChatTaskState } from "@open-workspace/core/mention-task";
import { token } from "./module.ts";

export type { ChatTaskState } from "@open-workspace/core/mention-task";

/** Delivers a personal agent report to one named member after the employee’s current rule is checked at the provider. */
export interface PersonalReportChat {
  available(workspace: string): Promise<boolean>;
  send(context: ExecutionContext, input: { recipient: string; id: string; text: string; face: AgentFace }, authorize: () => Promise<void>): Promise<{ id: string; conversation: string }>;
}
export const PERSONAL_REPORT_CHAT = token<PersonalReportChat>("workspace.personal-report-chat", "an authorized personal agent report in a direct Chat", "on-use");

export interface ChatPostTarget {
  workspace: string;
  conversation: string;
  /** The root message of the thread. */
  thread: string;
  /** The app posting, by connector id. */
  connector: string;
  /** The person who caused the post, for the admission check and audit. */
  requester: string;
}

/**
 * Who a post may reach, as the item that lets the app reply says, and the files it was made from (CHAT-103): Chat posts
 * only where every member of the conversation is within `audience` and may open each of `files`, and otherwise refuses
 * with `forbidden`, `detail.reason` `outside_audience` and `detail.kept` the reason (`audience` or `files`), saying why.
 */
export interface ChatPostReach {
  audience?: "organization" | string[];
  files?: string[];
}
export const outsideAudience = "outside_audience";

export interface ChatPosts {
  /** Post as the app and return the message id. A retry can carry the same message id. */
  post(input: ChatPostTarget & ChatPostReach & { text: string; id?: string; task?: string }): Promise<string>;
  /** Return the task's state message id. Only a higher sequence changes it. Send a nonnegative safe integer and reuse it on retry. */
  setState(input: ChatPostTarget & { task: string; state: ChatTaskState; sequence: number; kept?: AnswerKept }): Promise<string>;
}

/** Declare optional and find when posting. If Chat is absent, the task fails with that reason. */
export const CHAT_POSTS = token<ChatPosts>("workspace.chat-posts", "post as an admitted app in a Chat thread", "on-use");

/** Internal handoff from the durable human review step. Chat checks the same recipient snapshot just before sending. */
export interface AnnouncementDestination { conversation: string; name: string; members: string[]; service: string }
export interface ChatAnnouncements {
  available(workspace: string): Promise<boolean>;
  destination(context: ExecutionContext, conversation: string): Promise<AnnouncementDestination>;
  /** Read only the addressed message, checking current membership, signed selection and live service access. */
  goal(context: ExecutionContext, receipt: OrganizationGoalReceipt): Promise<string | undefined>;
  publish(context: ExecutionContext, destination: AnnouncementDestination, text: string, decision: { id: string; by: string }, authorize?: () => Promise<void>): Promise<string>;
}
export const CHAT_ANNOUNCEMENTS = token<ChatAnnouncements>("workspace.chat-announcements", "publish a reviewed service account announcement in an explicitly authorized space", "on-use");

/** Only current, unambiguous service flow revisions for this space are offered in the Chat picker. */
export interface OrganizationGoals {
  offers(workspace: string, conversation: string): Promise<{ id: string; name: string; face?: AgentFace }[]>;
  /** Resolve the current space address to the service identity. The account id is never taken from a client. */
  resolve(workspace: string, conversation: string, address: string): Promise<{ id: string; name: string; persona?: AgentPersona } | undefined>;
  home(workspace: string, conversation: string, account: string): Promise<{ address: string; name: string; face: AgentFace } | undefined>;
}
export const ORGANIZATION_GOALS = token<OrganizationGoals>(
  "workspace.organization-goals", "find the organization's approved goal recipients in one Chat space", "on-use");
