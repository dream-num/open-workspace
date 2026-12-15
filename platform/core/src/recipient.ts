import type { CapabilityDefinition, JsonSchema } from "./capability.ts";

/*
 * Where a message can go from the workspace (docs/requirements-chat-bridges.md; decision 0071): the places on outside
 * chat platforms a message can be sent to (targets, BRG-002, BRG-003), whatever the one recipient picker offers
 * (recipients, BRG-011), and a conversation's standing instruction to forward its new messages (rules, BRG-030 to
 * BRG-033). Chat's Forward, a conversation's rules and Flows' "Send message" all speak these, and the identity module's
 * connections provide the targets; none of them names another, so the shapes live here.
 *
 * What people and programs see of a target is names: the platform, the workspace on it and the conversation, never a
 * webhook address, a secret or a platform id (BRG-005). What a target can do is said, and only that is offered
 * (BRG-003).
 */

// ---------------------------------------------------------------------------------------------------------------
// Targets.

/** How a target is reached: a webhook that posts to one conversation, or an app installed in the company's account. */
/** Chat owns this action; Flows presents its editor and supplies the trusted source event. */
export const chatFlowSend = "chat.flowmessage.send";
export const chatFlowSource = (event?: string) => event === "chat.message.created" || event === "chat.forwardrule.message";

export const targetConnections = ["webhook", "app"] as const;
export type TargetConnection = (typeof targetConnections)[number];

/**
 * What a target can do (BRG-003): post; post as a reply in a thread; edit a post; receive mentions of the app; receive
 * ordinary messages; write to one person; carry files. The connector declares only what it implements and verified.
 */
export const targetAbilities = ["post", "threadReply", "edit", "mentions", "ordinaryMessages", "directMessages", "files"] as const;
export type TargetAbility = (typeof targetAbilities)[number];
export type TargetAbilities = Record<TargetAbility, boolean>;

/** A target reached through a webhook offers sending alone (BRG-003, BAT-04). */
export const webhookAbilities: Readonly<TargetAbilities> = {
  post: true, threadReply: false, edit: false, mentions: false, ordinaryMessages: false, directMessages: false, files: false,
};

/** A target is one conversation on a platform (a channel, a group, a space) or one person there. */
export const targetKinds = ["conversation", "person"] as const;
export type TargetKind = (typeof targetKinds)[number];

/** How a target is shown: "Univer Slack · #sales". A webhook's target may have no workspace: "Feishu · Sales". */
export interface TargetDisplay {
  /** The platform's name, as people know it: "Slack", "Feishu". */
  platform: string;
  /** The company's workspace, team or tenant on the platform, where it is known. */
  workspace?: string;
  /** The conversation's name, or the person's. */
  conversation: string;
  /** What tells two targets of the same name apart, such as the channel's purpose or who set it up (BRG-002). */
  detail?: string;
}

/** One place on a platform a message can go (BRG-002). */
export interface ChatTarget {
  /** The workspace's own id of the target; never the platform's. */
  id: string;
  /** The connector's platform id, such as `slack` or `feishu`. */
  platform: string;
  connection: TargetConnection;
  kind: TargetKind;
  display: TargetDisplay;
  can: TargetAbilities;
  /** The app offers a private pairing; installation consent and current channel privacy are checked when it is selected. */
  privatePairing?: boolean;
  /** Outgoing posts require a separate administrator grant and a manager's two-way rule. */
  pairedWritesOnly?: boolean;
}

/** The name a target is shown by: its workspace and platform, then the conversation. */
export function targetName(display: TargetDisplay): string {
  return `${display.workspace ? `${display.workspace} ` : ""}${display.platform} · ${display.conversation}`;
}

const text = (description: string, extra: Record<string, unknown> = {}): JsonSchema => ({ type: "string", minLength: 1, description, ...extra });
const flag = (description: string): JsonSchema => ({ type: "boolean", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema & { type: "object" } =>
  ({ type: "object", additionalProperties: false, properties, required });

export const targetDisplaySchema = object({
  platform: text("The platform's name as people know it, such as Slack or Feishu."),
  workspace: text("The company's workspace, team or tenant on the platform, where it is known."),
  conversation: text("The conversation's name, or the person's."),
  detail: text("What tells two targets of the same name apart, such as the channel's purpose."),
}, ["platform", "conversation"]);

export const targetAbilitiesSchema = object({
  post: flag("Posts a message."),
  threadReply: flag("Posts as a reply in a thread."),
  edit: flag("Changes a post after it was sent."),
  mentions: flag("Receives mentions of the workspace's app."),
  ordinaryMessages: flag("Receives the conversation's ordinary messages, for a two-way sync."),
  directMessages: flag("Writes to one person."),
  files: flag("Carries a file's copy."),
});

export const chatTargetSchema = object({
  privatePairing: { type: "boolean" }, pairedWritesOnly: { type: "boolean" },
  id: text("The workspace's own id of the target; never the platform's."),
  platform: text("The connector's platform id, such as slack or feishu."),
  connection: { enum: [...targetConnections], description: "How it is reached: a webhook for one conversation, or an installed app." },
  kind: { enum: [...targetKinds], description: "A conversation on the platform (a channel, group or space) or one person." },
  display: targetDisplaySchema,
  can: targetAbilitiesSchema,
}, ["id", "platform", "connection", "kind", "display", "can"]);

// ---------------------------------------------------------------------------------------------------------------
// Recipients.

/**
 * What a recipient is picked for, which decides what may be offered: forwarding one message (BRG-010), a
 * conversation's rule (BRG-030), or Flows' "Send message" (BRG-041). Me is offered for a forward and for a personal
 * flow, never for a rule or a flow shared in the organization, which names fixed recipients (BRG-041); a target an
 * administrator keeps for rules alone is offered only for a rule (BRG-006).
 */
export const recipientPurposes = ["forward", "rule", "flow"] as const;
export type RecipientPurpose = (typeof recipientPurposes)[number];

/** Whether Me may be offered for a purpose: never in a rule, nor in a flow shared in the organization. */
export const offersMe = (purpose: RecipientPurpose = "forward", shared = false) => purpose === "forward" || (purpose === "flow" && !shared);

/**
 * What the picker offers (BRG-011): the caller themselves; a member of the organization; a conversation in Chat (a
 * group conversation or a space; a direct message is offered as its other person); a target; an outside person a
 * platform lets the app write to.
 */
export const recipientKinds = ["me", "member", "conversation", "target", "outsidePerson"] as const;
export type RecipientKind = (typeof recipientKinds)[number];

/**
 * A recipient as a forward, a rule or a flow names it. `me` alone is the caller's conversation with themselves in
 * Chat (BRG-012); `me` with a target is the caller's own account on a platform that allows direct messages, chosen
 * explicitly ("Me on Feishu").
 */
export type RecipientRef =
  | { kind: "me"; target?: string }
  | { kind: "member" | "conversation" | "target" | "outsidePerson"; id: string };

/** The sections of the picker, in their order. */
export const recipientSections = ["me", "inside", "outsideConversations", "outsidePeople"] as const;
export type RecipientSection = (typeof recipientSections)[number];

/** The section a recipient is shown in: Me, People and conversations, Outside conversations, Outside people. */
export function recipientSection(recipient: Pick<RecipientRef, "kind">): RecipientSection {
  switch (recipient.kind) {
    case "me": return "me";
    case "member": case "conversation": return "inside";
    case "target": return "outsideConversations";
    case "outsidePerson": return "outsidePeople";
  }
}

/** Why a recipient is shown and cannot be chosen: in English, and as `why`, a stable name the page translates. */
export interface RecipientRefusal { why: string; reason: string }

/** Kinds of conversation a recipient of kind `conversation` is. */
export const recipientConversationKinds = ["self", "direct", "group", "space"] as const;

/** A recipient as the picker shows it (BRG-011). */
export interface Recipient {
  kind: RecipientKind;
  /**
   * What it is, by kind: a member's user id, a conversation's id, a target's id, an outside person's id. For `me`,
   * absent for the conversation with oneself, and the target's id for "Me on <platform>".
   */
  id?: string;
  /** The name shown: the caller's own for `me`, a person's, a space's, a group conversation's people, a target's (targetName). */
  name: string;
  /** What is shown under the name: an address, what kind of conversation and how many are in it, the exact account reached. */
  detail?: string;
  picture?: string;
  /** A member who is a guest of the organization, or a conversation a guest is in. */
  external?: boolean;
  /** For a conversation: which kind it is. */
  conversationKind?: (typeof recipientConversationKinds)[number];
  /** Display-only tiles in join order for a conversation without a custom picture. */
  avatarPeople?: { id: string; name: string; picture?: string }[];
  /** For a conversation: how many people are in it. */
  memberCount?: number;
  /** For a target, and for "Me on <platform>": the target. */
  target?: ChatTarget;
  /** For an outside person: the exact account it reaches, shown before sending (BRG-011). */
  account?: string;
  /** Shown and not offered, with the reason: an outside recipient for an encrypted conversation's message (BRG-014). */
  unavailable?: RecipientRefusal;
}

const placeRefSchema = object({
  kind: { enum: ["member", "conversation", "target", "outsidePerson"] },
  id: text("A member's user id, a conversation's id, a target's id or an outside person's id, as chat.recipient.search gives it."),
});

export const recipientRefSchema: JsonSchema = {
  oneOf: [
    object({ kind: { const: "me" }, target: text("The target of the caller's own account on a platform: \"Me on Feishu\". Absent for their conversation with themselves.") }, ["kind"]),
    placeRefSchema,
  ],
};

const refusalSchema = object({
  why: text("A stable name of the reason, which a page translates."),
  reason: text("The reason, in English."),
});

const shownProperties: Record<string, JsonSchema> = {
  name: text("The name shown."),
  detail: { type: "string", description: "What is shown under the name." },
  picture: { type: "string", description: "A picture's address." },
  unavailable: refusalSchema,
};
const shown = (kind: RecipientKind, properties: Record<string, JsonSchema>, required: string[]) =>
  object({ kind: { const: kind }, ...shownProperties, ...properties }, ["kind", "name", ...required]);

/** One schema per kind: each names what it is by `id`, Me only when it is the caller's account on a platform. */
export const recipientSchema: JsonSchema = {
  oneOf: [
    shown("me", { id: text("For Me on a platform, the target's id; absent for the caller's conversation with themselves."), target: chatTargetSchema }, []),
    shown("member", { id: text("The member's user id."), external: flag("A guest of the organization.") }, ["id"]),
    shown("conversation", {
      id: text("The conversation's id."), external: flag("A guest is in it."),
      conversationKind: { enum: [...recipientConversationKinds], description: "self, direct, group or space." },
      avatarPeople: { type: "array", items: object({
        id: text("A member's user id."), name: { type: "string" }, picture: { type: "string" },
      }, ["id", "name"]) },
      memberCount: { type: "integer", minimum: 0, description: "How many people are in it." },
    }, ["id", "conversationKind"]),
    shown("target", { id: text("The target's id."), target: chatTargetSchema }, ["id", "target"]),
    shown("outsidePerson", { id: text("The outside person's id."), account: text("The exact account it reaches."), target: chatTargetSchema }, ["id", "account"]),
  ],
};

// ---------------------------------------------------------------------------------------------------------------
// Rules.

/** A rule forwards one way; a sync also brings the target's messages and replies back (BRG-052). */
export const ruleDirections = ["one-way", "two-way", "incoming"] as const;
export type RuleDirection = (typeof ruleDirections)[number];

/** A rule runs, is paused by its managers or an administrator, or was stopped with its reason (BRG-032). */
export const ruleStates = ["active", "paused", "stopped"] as const;
export type RuleState = (typeof ruleStates)[number];

/**
 * Why a rule stopped (BRG-032), a fixed set a page translates: its target was removed, its connection turned off,
 * the conversation became encrypted, it gained guests where the policy refuses them, the organization's policy no
 * longer allows it, or another reason the English `reason` says.
 */
export const ruleStopReasons = ["targetRemoved", "connectionOff", "encrypted", "guests", "policy", "other"] as const;
export type RuleStopReason = (typeof ruleStopReasons)[number];

/** Where a rule sends: anything the picker offers but Me, since a rule is the conversation's, not one person's (BRG-041). */
export type RuleRecipient = Extract<RecipientRef, { id: string }>;

/**
 * What of a message a rule sends (BRG-043): its text, its author's name, the conversation it was written in, its time,
 * its files (as links unless copies are allowed, BRG-013, BRG-035) and a link back to it.
 */
export const ruleFields = ["text", "author", "conversation", "time", "files", "link"] as const;
export type RuleField = (typeof ruleFields)[number];

/** A conversation's standing instruction to forward its new messages (BRG-030), the same rule whether set in Chat or customized in Flows (BRG-033). */
export interface ForwardingRule {
  id: string;
  /** The conversation in Chat whose new messages it forwards. */
  source: { conversation: string };
  recipients: RuleRecipient[];
  direction: RuleDirection;
  state: RuleState;
  /** Who paused a paused rule, and when: one of its managers or an administrator (BRG-032). */
  paused?: { by: string; at: number };
  /** Why a stopped rule stopped, present exactly when its state is `stopped` (BRG-032). */
  stopped?: { why: RuleStopReason; reason: string; at: number };
  fields: RuleField[];
  /** Once customized in Flows, the flow that is the rule from then on (BRG-033). */
  flow?: string;
  createdBy: string;
  createdAt: number;
  changedAt: number;
}

const ruleProperties = {
  id: text("The rule's id."),
  source: object({ conversation: text("The conversation in Chat whose new messages it forwards.") }),
  recipients: { type: "array", minItems: 1, items: placeRefSchema, description: "Where it forwards to: never Me, since a rule is the conversation's." },
  direction: { enum: [...ruleDirections], description: "one-way forwards, two-way also receives messages, and incoming reads only from the approved target." },
  paused: object({ by: text("Who paused it, by user id."), at: { type: "integer", description: "When, in milliseconds since 1970." } }),
  stopped: object({
    why: { enum: [...ruleStopReasons], description: "Why it stopped, a fixed name a page translates." },
    reason: text("The reason, in English."),
    at: { type: "integer", description: "When it stopped, in milliseconds since 1970." },
  }),
  fields: { type: "array", minItems: 1, uniqueItems: true, items: { enum: [...ruleFields] }, description: "What of a message it sends." },
  flow: text("The flow that is the rule, once customized in Flows."),
  createdBy: text("Who made it, by user id."),
  createdAt: { type: "integer", description: "When it was made, in milliseconds since 1970." },
  changedAt: { type: "integer", description: "When it last changed, in milliseconds since 1970." },
} satisfies Record<string, JsonSchema>;
const ruleRequired = ["id", "source", "recipients", "direction", "state", "fields", "createdBy", "createdAt", "changedAt"];
const ruleIn = (state: RuleState, extra: string[], without: string[]) => ({
  ...object({ ...ruleProperties, state: { const: state, description: "active, paused, or stopped with its reason." } }, [...ruleRequired, ...extra]),
  ...(without.length ? { not: { anyOf: without.map((name) => ({ required: [name] })) } } : {}),
});

/** A rule's state and its reason go together: a stopped rule says why, and only a stopped one; a paused one says who paused it. */
export const forwardingRuleSchema: JsonSchema = {
  oneOf: [ruleIn("active", [], ["paused", "stopped"]), ruleIn("paused", ["paused"], ["stopped"]), ruleIn("stopped", ["stopped"], [])],
};

// ---------------------------------------------------------------------------------------------------------------
// Finding recipients.

export interface RecipientSearchInput {
  /** What was typed; empty offers Me and the caller's most recent conversations. */
  query?: string;
  /** What the place accepts; every kind when absent. */
  kinds?: RecipientKind[];
  /** What the recipient is picked for; a forward when absent. */
  purpose?: RecipientPurpose;
  /** For a flow: whether it is shared in the organization, which never sends to Me (BRG-041). */
  shared?: boolean;
  /** The conversation the message comes from, whose rules decide what may be offered (BRG-014, BRG-034). */
  from?: string;
  /** For a forward: the message forwarded, in `from`; a bridged message goes outside only to its own platform (BRG-014). */
  message?: string;
  /** What the reader's language calls Me, such as "我", so that typing it finds Me too. */
  meName?: string;
  /** At most this many, up to RECIPIENT_SEARCH_LIMIT; 20 when absent. */
  limit?: number;
}

export interface RecipientSearchResult {
  /** In the picker's order: Me, people and conversations, outside conversations, outside people. */
  results: Recipient[];
  /** Whether more matched than were returned. */
  more: boolean;
}

/** The most recipients one search answers with. */
export const RECIPIENT_SEARCH_LIMIT = 50;

export const recipientCapabilities = {
  search: {
    id: "chat.recipient.search", version: 1, module: "chat", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "chat.conversation" }, { act: "read", resource: "organization.directory" }],
    description: "Finds where the caller may send a message, by the start of a name: Me (the caller's conversation with themselves in Chat, and their own account on a platform that allows direct messages), members of the organization, the caller's group conversations and spaces, outside conversations the caller may send to, and outside people a platform lets the app write to. Only what the caller may send to is answered; a guest is offered only what a guest may reach. Answers in the picker's order with whether more matched.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: 200, description: "What was typed. Empty offers Me and the caller's most recent conversations." },
        kinds: { type: "array", uniqueItems: true, items: { enum: [...recipientKinds] }, description: "What the place accepts; every kind when absent." },
        purpose: { enum: [...recipientPurposes], description: "What the recipient is picked for: forward (the default), rule or flow. A rule, and a shared flow, are never offered Me. A rule needs from, a conversation the caller manages; only a rule is offered the targets kept for rules." },
        shared: { type: "boolean", description: "For a flow: it is shared in the organization, so it names fixed recipients and never Me." },
        from: { type: "string", minLength: 1, description: "The conversation the message comes from, as chat.conversation.list gives it: its rules decide what may be offered." },
        message: { type: "string", minLength: 1, description: "For a forward: the message forwarded, in from. A message bridged from a platform goes outside only to that platform." },
        meName: { type: "string", maxLength: 40, description: "What the reader's language calls Me, such as 我, so that typing it finds Me as typing me does." },
        limit: { type: "integer", minimum: 1, maximum: RECIPIENT_SEARCH_LIMIT, description: "At most this many; 20 when absent." },
      },
    },
    output: { type: "object", required: ["results", "more"], additionalProperties: false, properties: { results: { type: "array", items: recipientSchema }, more: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;
