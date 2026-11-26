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

/** Declare optional and find when offering or delivering a mention. Without a task provider Chat offers no connector. */
export const MENTION_TASKS = token<MentionTasks>("workspace.mention-tasks", "start the task for a connector mentioned in Chat", "on-use");
