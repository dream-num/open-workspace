import type { ChatPostTarget } from "./chat-posts.ts";
import { token } from "./module.ts";

/** Both connector kinds enter here. Automation resolves the admitted connector by id when dispatching the task. */
export interface MentionTaskStart extends ChatPostTarget {
  message: string;
}

export interface MentionTasks {
  /** Take over a new person's mention once per workspace, message and connector. */
  start(input: MentionTaskStart): Promise<void>;
}

/** Chat checks for this optional service before offering connectors in the picker. */
export const MENTION_TASKS = token<MentionTasks>("workspace.mention-tasks", "start the task for a connector mentioned in Chat");
