import type { ChatPostTarget } from "./chat-posts.ts";
import { token } from "./module.ts";

export interface MentionTasks {
  /** Take over a new person's mention once per workspace, message and connector. */
  start(input: ChatPostTarget & { message: string }): Promise<void>;
}

/** Chat checks for this optional service before offering connectors in the picker. */
export const MENTION_TASKS = token<MentionTasks>("workspace.mention-tasks", "start the task for a connector mentioned in Chat");
