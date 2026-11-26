import type { ChatTaskState } from "@open-workspace/core/mention-task";
import { token } from "./module.ts";

export type { ChatTaskState } from "@open-workspace/core/mention-task";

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

export interface ChatPosts {
  /** Post as the app and return the message id. A retry can carry the same message id. */
  post(input: ChatPostTarget & { text: string; id?: string; task?: string }): Promise<string>;
  /** Return the task's state message id. Only a higher sequence changes it. Send a nonnegative safe integer and reuse it on retry. */
  setState(input: ChatPostTarget & { task: string; state: ChatTaskState; sequence: number }): Promise<string>;
}

/** Declare optional and find when posting. If Chat is absent, the task fails with that reason. */
export const CHAT_POSTS = token<ChatPosts>("workspace.chat-posts", "post as an admitted app in a Chat thread", "on-use");
