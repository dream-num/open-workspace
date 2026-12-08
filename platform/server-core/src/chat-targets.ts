import type { PlatformPrivateMessage } from "@open-workspace/core/chat-platform";
import type { Actor, ExecutionContext } from "@open-workspace/core/context";
import type { ChatTarget, RecipientPurpose, RecipientRef } from "@open-workspace/core/recipient";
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
  /** Private retry key resolved by the forwarding service for exactly one concrete destination. */
  delivery?: string;
  /** A resolved flow text is scoped to one real file and recipient. The worker checks the same route before posting. */
  flow?: { file: string; recipient: RecipientRef; routingVersion: string; event?: string; mention?: { target: string; event: string; activation: string } };
  /** Chat alone supplies this after matching the original target to the active rule and its ordered event. */
  ruleFlowTarget?: { creator: string; target: string };
  /** One approved concrete destination, re-read by Chat immediately before the outside connection sends. */
  review?: ChatForwardReview;
  /**
   * For a conversation's rule: the rule and the person who created it. Set by the server-side caller that runs the
   * rule (Chat's rule service, Flows), never taken from a client's input. A rule's sends run as the rule itself
   * (`ruleActor`), and each is checked again against its creator: still a member, not a guest, and in the target's
   * rule audience. That the rule is still on and its creator still manages `from` is the caller's to check.
   */
  rule?: { id: string; creator: string };
}

export interface ChatTargetQuery extends ChatTargetUse {
  /** The start of a name, as typed; empty for the caller's most used. */
  text: string;
  limit: number;
}

export interface PrivateChannelAddress { installation: string; conversation: string; writeGrant?: string }
export interface PrivateChannelRule { rule: string; version: number }
export interface ChatPrivateInbox {
  /** The current rule and start of consent. Provider reads additionally recheck the named private space. */
  pollAuthority?(workspace: string, address: PrivateChannelAddress, checkProvider?: boolean): Promise<(PrivateChannelRule & { since: number }) | undefined>;
  /** Whether the app can still resolve the outside author and read this previously projected message. */
  mayRefresh?(workspace: string, address: PrivateChannelAddress, grant: PrivateChannelRule & { installationRevision: number }, original: PlatformPrivateMessage, native: string): Promise<boolean>;
  binding(workspace: string, address: PrivateChannelAddress, sentAt: number, textLength: number): Promise<PrivateChannelRule | undefined>;
  receive(workspace: string, address: PrivateChannelAddress, binding: PrivateChannelRule & { installationRevision: number; platform: string; platformName: string }, message: PlatformPrivateMessage, nativeRoot?: string): Promise<string | undefined>;
}
export const CHAT_PRIVATE_INBOX = token<ChatPrivateInbox>("chat.private-inbox", "opted-in inbound messages for named private channels", "on-use");

export interface RevisePrivateResult {
  sent: boolean;
  platform: string;
  platformName: string;
  reason?: string;
}

export interface ChatTargets {
  /** Current local consent to this installed private channel. Checking a previously received post does not call Slack. */
  privateChannelGrant?(context: ExecutionContext, target: string, route: string): Promise<(PrivateChannelAddress & { since: number }) | undefined>;
  /** Exact previously accepted root, including a thread that continues after the same rule resumes. */
  pairedParent?(workspace: string, address: PrivateChannelAddress, rule: string, native: string): Promise<string | undefined>;
  /** Update only the accepted private copy of a specific native message, under the rule's current authority. */
  revisePrivate?(context: ExecutionContext, target: string, route: string, address: PrivateChannelAddress,
    revision: { rule: string; native: string; event: string; at: number; text?: string }, authorize: () => Promise<void>): Promise<RevisePrivateResult | void>;
  /** Verify the exact installed private channel and, for a received post, its named speaker. */
  privateChannel?(context: ExecutionContext, target: string, route: string, authorize: () => Promise<void>,
    post?: { installationRevision: number; speaker?: never } | { installationRevision: number; speaker: string; message?: string; text: string; textLimit: number }):
    Promise<(PrivateChannelAddress & { name?: string; text?: string }) | undefined>;
  /** A webhook can impose a smaller text or encoded byte limit than native Chat. */
  /** Read one page for a stored standing rule after the caller and its exact source are authorized. */
  ruleMembers?(context: ExecutionContext, target: string, routingVersion: string, cursor: string | undefined, authorizeSource: () => Promise<void>):
    Promise<{ members: string[]; next?: string } | undefined>;
  fits?(target: ChatTarget, text: string): boolean;
  shortenPaired?(target: ChatTarget, text: string, source: string): string | undefined;
  /** Current reason a standing rule lost its previously authorized destination. Only the rule itself can ask. */
  ruleRefusal?(context: ExecutionContext, target: string, use: ChatTargetUse): Promise<"targetRemoved" | "connectionOff" | "policy" | undefined>;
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
  get(context: ExecutionContext, ids: string[], use: ChatTargetUse): Promise<((ChatTarget | OutsidePerson) & { routingVersion?: string })[]>;
  /**
   * Queues a text for each of these targets the caller may send to for this use now, as `get` answers them; the
   * others are left out. Each send is checked again when it runs (who sends, the audience, the connection), and waits
   * within its platform's rate (BRG-053). A rule's send runs as `ruleActor` with `use.rule`; nothing else sends for a
   * rule. Answers each queued send's target and task.
   */
  send(context: ExecutionContext, ids: string[], text: string, use: ChatTargetUse): Promise<QueuedSend[]>;
}

/** A send queued for one target: the target and the task that sends to it. */
export interface QueuedSend { target: string; task: string }

/** The system actor a conversation's rule sends as: it names the rule, never a person. */
export function ruleActor(rule: { id: string; name: string }): Actor {
  return { id: ruleActorId(rule.id), name: rule.name, kind: "system" };
}
export const ruleActorId = (rule: string) => `rule:${rule}`;

/** The identity module provides it once chat platform connections have targets (BR2). */
export const CHAT_TARGETS = token<ChatTargets>("workspace.chat-targets", "the outside chat targets and people a person may send to", "on-use");

export interface ChatForwardReview {
  /** Private standing authority, created only by Chat. A pause, removal, or resume invalidates this version. */
  rule?: { id: string; version: number; position: number };
  conversation: string; message: string; recipient: RecipientRef; copies: string[]; note?: string; fingerprint: string; operation: string;
  files: { id: string; mode: "link" | "copy" }[];
}
export interface ChatForwardFile {
  name: string; size: number; sha256: string;
  /** Opens the exact immutable Drive object pinned by the preview. */
  open(): Promise<AsyncIterable<Uint8Array>>;
}
export interface ChatForwardDispatch {
  /** Revalidates current membership, source, Drive links/copies, target audience and shown content. */
  resolve(context: ExecutionContext, target: string, review: ChatForwardReview): Promise<{ text: string; files?: ChatForwardFile[]; pair?: PrivateChannelAddress & { root?: string } } | undefined>;
  /** Re-read the flow file, source Chat policy and target immediately before delivering the selected text. */
  allowFlow?(context: ExecutionContext, target: string, use: ChatTargetUse, text: string): Promise<boolean>;
  /** A durable terminal delivery lets an ordered rule advance. A lost answer stops the rule without posting twice. */
  finished?(context: ExecutionContext, target: string, review: ChatForwardReview, result: { sent: true } | { sent: false; why: string }): Promise<void>;
}
export const CHAT_FORWARD_DISPATCH = token<ChatForwardDispatch>("workspace.chat-forward-dispatch", "revalidate a reviewed outside forward before delivering it");
