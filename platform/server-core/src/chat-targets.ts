import type { ExecutionContext } from "@open-workspace/core/context";
import type { ChatTarget, RecipientPurpose } from "@open-workspace/core/recipient";
import { token } from "./module.ts";

/*
 * The outside places a person may send a message to (BRG-002, BRG-006, BRG-011; decision 0071), for the recipient
 * picker that Chat's Forward, a conversation's rules and Flows' "Send message" share. The identity module keeps the
 * connections to chat platforms, their targets and who may use each, and answers this; Chat asks it. Neither imports
 * the other, so the port is here.
 *
 * Every answer is for the caller in `context`, and holds only what they may send to: a target an administrator lets
 * them use, an outside person the platform lets the app write to with a connection authorized for it. A guest is
 * answered nothing (BRG-006). Without a provider, or before anything is connected, every answer is empty: the picker
 * then shows no outside section and no error.
 */

/** An outside person a platform lets the app write to, with the exact account it reaches (BRG-011). */
export interface OutsidePerson {
  /** The workspace's own id of the person, as a recipient names it. */
  id: string;
  name: string;
  /** The account it reaches, shown before sending: an address, a handle on the platform. */
  account: string;
  picture?: string;
  /** The target that writes to them: the platform and connection that reach them. */
  target: ChatTarget;
}

/**
 * What the recipients are asked for, so that the provider applies who may use which target (BRG-006: a target kept
 * for rules alone is offered only for a rule), which targets a conversation may reach (BRG-034), and where a bridged
 * message may go (BRG-014: outside only to its own platform).
 */
export interface ChatTargetUse {
  /** Forwarding one message, a conversation's rule, or a flow's "Send message". */
  purpose: RecipientPurpose;
  /** The conversation in Chat the message comes from, where there is one. */
  from?: string;
  /** For a forward: the message forwarded, in `from`. */
  message?: string;
}

export interface ChatTargetQuery extends ChatTargetUse {
  /** The start of a name, as typed; empty for the caller's most used. */
  text: string;
  limit: number;
}

export interface ChatTargets {
  /** The caller's own accounts on platforms that allow a direct message to them, linked by signing in: "Me on Feishu". */
  mine(context: ExecutionContext, use: ChatTargetUse): Promise<ChatTarget[]>;
  /** Outside conversations the caller may send to whose names match. */
  conversations(context: ExecutionContext, query: ChatTargetQuery): Promise<ChatTarget[]>;
  /** Outside people the caller may write to whose names or accounts match. */
  people(context: ExecutionContext, query: ChatTargetQuery): Promise<OutsidePerson[]>;
  /**
   * The targets and outside people of these ids the caller may send to for this use now, as sending checks them
   * again (BR3): an id the caller may not use, or that is gone, is left out, as an unknown one is.
   */
  get(context: ExecutionContext, ids: string[], use: ChatTargetUse): Promise<(ChatTarget | OutsidePerson)[]>;
}

/** The identity module provides it once chat platform connections have targets (BR2). */
export const CHAT_TARGETS = token<ChatTargets>("workspace.chat-targets", "the outside chat targets and people a person may send to", "on-use");
