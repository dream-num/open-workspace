import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Port for delivering a forwarded workspace item (such as a Chat message) into the caller's own workspace
 * mailbox (LK0/LK5; CHAT-144). Implemented by `modules/mail`; looked up on-use by `modules/chat` so neither
 * module imports the other. Always delivers strictly to the caller's own mailbox — no other recipient may be named.
 */

export interface InboxForwardMessage {
  subject: string;
  text: string;
  html?: string;
  link?: string;
}

export interface InboxForward {
  /** Whether the caller currently has a workspace mailbox that can receive forwarded items. */
  available(context: ExecutionContext): Promise<boolean>;
  /** Puts the forwarded message directly into the caller's own workspace mailbox. */
  deliver(context: ExecutionContext, message: InboxForwardMessage): Promise<{ id?: string }>;
}

/** Looked up on-use because Mail and Chat are independent modules. */
export const INBOX_FORWARD = token<InboxForward>(
  "workspace.inbox-forward",
  "deliver a forwarded workspace message into the caller's own mailbox",
  "on-use",
);
