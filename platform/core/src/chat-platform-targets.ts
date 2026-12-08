import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { PlatformDelivery, PlatformCredentials, PlatformFailure, PlatformPrivateMessage, PlatformRequest, PlatformResponse } from "./chat-platform.ts";
import type { EventDefinition } from "./event.ts";
import { chatTargetSchema, targetAbilitiesSchema, type ChatTarget, type TargetAbilities } from "./recipient.ts";

/*
 * The connections an organization's administrators make to chat platforms, and the targets they reach (BRG-001 to
 * BRG-006, decision 0071): what a connector declares so that the identity module can keep targets without knowing any
 * platform, and the capabilities administrators manage targets with.
 *
 * A webhook posts to one fixed conversation without an app. Its address is the credential: whoever holds it posts, so
 * it is kept in the secret store, never answered, never logged and never put into an event. A target reached through an
 * installed app names one conversation the app reaches, found from a pasted link or by name.
 */

// ---------------------------------------------------------------------------------------------------------------
// Why a send failed (BRG-004). The same reasons are given wherever a send to a target fails.

export const targetFailures = [
  "not_in_conversation", "may_not_post", "removed", "credentials_refused", "missing_permission", "rate_limited", "connection_off", "unreachable",
  "not_allowed", "unknown",
] as const;
export type TargetFailure = (typeof targetFailures)[number];

/** In English, for programs and logs; the page shows its own words for `why`. */
export const targetFailureReasons: Readonly<Record<TargetFailure, string>> = {
  not_in_conversation: "The app is not in that conversation. Add it to the conversation on the platform, then try again.",
  may_not_post: "The platform does not let it post in that conversation.",
  removed: "The webhook or the conversation was removed on the platform.",
  credentials_refused: "The platform refused the credentials.",
  missing_permission: "The app lacks a permission. Update its scopes on the platform and reinstall it.",
  rate_limited: "The platform limited the rate. Wait a moment, then try again.",
  connection_off: "The app's installation is off or not ready.",
  unreachable: "The platform could not be reached.",
  not_allowed: "Whoever sent it may no longer send to this target.",
  unknown: "Delivery could not be confirmed. Check the original conversation before taking further action.",
};

/** What a send answers: sent, or why not. */
export type TargetSent = { sent: true } | { sent: false; why: TargetFailure; reason: string };

const sourceIssues = ["connection_off", "not_allowed", "not_in_conversation", "credentials_refused", "missing_permission", "unknown", "unreachable", "rate_limited"] as const;
export type SourceAccess = { ready: true } | { ready: false; why: (typeof sourceIssues)[number] };

/** The failure a connector's request names, in the words of a target: a platform that cannot answer now is unreachable. */
export function targetFailureOf(failure: PlatformFailure["failed"]): TargetFailure {
  return failure === "revoked" ? "credentials_refused" : failure === "unavailable" ? "unreachable" : failure;
}

// ---------------------------------------------------------------------------------------------------------------
// What a connector declares for webhooks.

/** How many posts a platform takes in a span of time (BRG-053). */
export interface PostWindow { posts: number; seconds: number }

/** A secret a webhook keeps beside its address: Feishu's signing secret. */
export interface WebhookSecretField { id: string; required: boolean }

/** A request to a webhook. Its address is the secret; the caller sends it at once, never queues, stores or logs it. */
export interface WebhookPost { url: string; headers: Record<string, string>; body: string }

/**
 * One platform's incoming webhook: the address shape it accepts, the post of a text and the reading of the answer.
 * It builds no request for any address but the platform's own (`check`).
 */
export interface ChatWebhook {
  /** The platform's id, as targets name it: `slack`, `teams`, `googlechat`, `discord`, `feishu`, `lark`. */
  readonly platform: string;
  /** The platform's name, as people know it. */
  readonly name: string;
  /** What is kept beside the address, in the order the form asks for it. Every one is a secret. */
  readonly secrets: readonly WebhookSecretField[];
  /**
   * The longest text one post carries, in characters, and where the platform counts its message in bytes, in UTF-8
   * bytes of the text as the post encodes it; and the posts the platform takes per span (BRG-053).
   */
  readonly limits: { text: number; bytes?: number; windows: readonly PostWindow[] };
  /** Whether the rendered post preserves the whole reviewed text and its protected links. */
  fits?(text: string): boolean;
  /** Undefined when the address is this platform's webhook; otherwise why not, in English, without the address. */
  check(address: string): string | undefined;
  /**
   * What the platform counts its rate on, for a checked address: Google Chat's space, whose webhooks share one rate.
   * The address itself where absent. The caller keeps only a hash of it.
   */
  unit?(address: string): string;
  /** The post of a text to a checked address, with the secrets and the caller's clock in Unix milliseconds. */
  post(address: string, text: string, secrets: PlatformCredentials, now: number): WebhookPost;
  /** Reads the platform's answer. Its words stay inside the connector. */
  posted(response: PlatformResponse): TargetSent;
}

// ---------------------------------------------------------------------------------------------------------------
// What a connector declares for targets reached through an installed app.

/**
 * What a pasted link names: the conversation, and the workspace on the platform where the link says it. Nothing a link
 * says is shown: the conversation is read from the platform before it becomes a target.
 */
export interface ConversationLink {
  /** The platform's id of the workspace, team or tenant, where the link carries it. */
  workspace?: string;
  /** The platform's id of the conversation. */
  conversation: string;
}

/** A conversation as the platform names it. */
export interface PlatformConversation { id: string; name: string }

/** A conversation as the app reads it before it becomes a target. */
export interface DescribedConversation {
  /** Its name as people know it, such as "#sales". */
  name: string;
  /** The platform's id of the workspace, team or tenant it belongs to, where the platform says it. */
  workspace?: string;
  /** It is shared with another company (Slack Connect), which a target may not be (requirements-chat-bridges, section 7). */
  sharedOutside?: boolean;
  /** The platform explicitly identifies the roster as internal to its tenant. Required before reading member identities. */
  internalRoster?: boolean;
  /** Exact named private channel the bot is a member of in a single team; absence cannot authorize ingestion. */
  privateChannel?: string;
  /** Tenant authenticated by the connector's app credential, when its installation ID identifies the app rather than the tenant. */
  privateTenant?: string;
}
export type PlatformConversations = { conversations: PlatformConversation[]; next?: string };

/**
 * What an app's connector offers for targets: reading a link to a conversation, and where the app may, asking a
 * conversation's name and listing conversations. Requests are built without credentials, as every other request of
 * the connector is (decision 0070). A platform whose connector declares none has no app targets.
 */
/** Explicit copies for a conversation reached by an installed app. File ids and signed upload URLs stay private. */
export interface ConversationFiles {
  begin(name: string, size: number): PlatformRequest;
  slot(response: PlatformResponse): { id: string; url: string } | PlatformFailure;
  complete(conversation: string, files: { id: string; title: string }[], text: string): PlatformRequest;
  completed(response: PlatformResponse): { sent: true } | PlatformFailure;
}
/** Slack measures the escaped text received by its Web API and incoming webhooks. */
export const slackTextLimit = 40_000;
export const slackText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export const slackTextLength = (text: string) => [...slackText(text)].length;

/** The exact retained message, on providers with an authoritative read by ID. */
export interface PrivateConversationRevision {
  get(message: string, conversation: string): PlatformRequest;
  read(response: PlatformResponse, original: PlatformPrivateMessage): { change?: PlatformPrivateMessage } | PlatformFailure;
}

/** Pages of authoritative events read from an explicitly paired conversation. Event IDs stay inside the receiver. */
export interface PrivateConversationEvents {
  /** Public installation field that identifies the provider tenant of an explicitly named channel. */
  workspace?: { setting: string; of(conversation: string): string | undefined; includes(setting: string, workspace: string): boolean };
  /** Every roster page must establish company-only membership before reading a private post. */
  verifyAllMembers?: boolean;
  current?: PrivateConversationRevision;
  scopes: readonly string[];
  list(conversation: string, start: number, end: number, cursor?: string): PlatformRequest;
  read(response: PlatformResponse, conversation: string, installation: string, settings: PlatformCredentials, page?: { start: number; end: number; cursor?: string }):
    { events: { id: string; at: number; message: PlatformPrivateMessage; threadName?: string }[]; next?: string } | PlatformFailure;
  /** Get the current visible text as that provider speaker, before projecting an outside post. */
  currentText?: {
    get(conversation: string, message: string): PlatformRequest;
    read(response: PlatformResponse, conversation: string, message: string, speaker: string, settings: PlatformCredentials): { text?: string } | PlatformFailure;
  };
  /** Resolve a reply to the actual first message of that thread, where the provider has separate IDs. */
  root?(conversation: string, thread: string): PlatformRequest;
  rootOf?(response: PlatformResponse, conversation: string, thread: string): { message?: string } | PlatformFailure;
}

/** Routing facts extracted only after the provider callback has passed its token and origin checks. */
export interface ChannelWriteProof {
  target: string; nonce: string; route: string; tenant: string; channel: string; team?: string;
  message: string; user: string; at: number;
}

export interface ChannelWriteBinding {
  activity(delivery: PlatformDelivery, bot: string): ChannelWriteProof | undefined;
  matches(conversation: string, proof: ChannelWriteProof): boolean;
  get(conversation: string, message: string): PlatformRequest;
  /** A successful write may return the exact activity to check with the independent read credential. */
  accepted(response: PlatformResponse, conversation: string, thread?: string): { id?: string } | PlatformFailure;
  verifiesReceipt(response: PlatformResponse, conversation: string, id: string, bot: string, marker: string): boolean;
  proved(response: PlatformResponse, conversation: string, proof: ChannelWriteProof, bot: string): boolean;
  /** Validate the identity and location of an accepted original before editing or removing its copy. */
  owned(response: PlatformResponse, conversation: string, message: string, bot: string): "own" | "deleted" | undefined;
}

export interface ChatConversations {
  privateEvents?: PrivateConversationEvents;
  /** Whether this app can post the exact reviewed text, including a file upload's accompanying comment. */
  fits?(text: string): boolean;
  files?: ConversationFiles;
  /** Read back an ambiguous paired post using a marker chosen before the single write. */
  pairedText?: {
    /** Providers needing a separately verified Bot write route keep all reads on the private-channel credential. */
    binding?: ChannelWriteBinding;
    /** Shorten an oversized paired text with the authorized workspace message's URL, within native limits. */
    shorten?(text: string, source: string): string | undefined;
    acceptsMessage(id: string, conversation?: string): boolean;
    post(conversation: string, text: string, marker: string, thread?: string, route?: string): PlatformRequest;
    revise(conversation: string, message: string, text?: string, route?: string): PlatformRequest;
    /** An edit to an already removed copy is final and has no successful delivery receipt. A non-retriable platform refusal on recall carries `reason`. */
    revised(response: PlatformResponse, conversation: string, message: string, removed: boolean): { sent: boolean; reason?: string } | PlatformFailure;
    /** Read the parent's actual thread before creating a paired provider reply. */
    thread?: { get(conversation: string, message: string): PlatformRequest; read(response: PlatformResponse, conversation: string, message: string): { thread?: string } | PlatformFailure };
    history?(conversation: string, thread?: string, cursor?: string, marker?: string): PlatformRequest;
    receipt?(response: PlatformResponse, bot: string, marker: string, thread?: string, conversation?: string): { message?: string; next?: string } | PlatformFailure;
    /** The provider guarantees that repeating the same operation key within this interval cannot create a second message. */
    deduplicationMs?: number;
    /** An installed app whose provider omits an edit event may re-read one accepted human post by its original ID. */
    current?: PrivateConversationRevision;
  };
  /** Presentation of the speaker and literal person references from a private conversation. */
  privateSpeaker?: {
    personReferences?(text: string): { user: string; start: number; end: number }[];
    get(user: string): PlatformRequest;
    read(response: PlatformResponse, user: string, team: string): { name: string } | PlatformFailure;
  };
  /** Private channel member pages contain both stable user IDs and authoritative display names. */
  privateRosterNames?: boolean;
  members?: {
    /** A provider that accepts the ordinary app grant for its roster can keep the event grant restricted to its own endpoints. */
    usesAppBearer?: true;
    /** Person tokens in the current message that can be labelled directly from this roster. */
    personReferences?(text: string): { user: string; start: number; end: number }[];
    list(conversation: string, cursor?: string): PlatformRequest;
    read(response: PlatformResponse, settings?: PlatformCredentials): { members: string[]; next?: string; people?: { id: string; name: string }[] } | PlatformFailure;
  };
  /** The platform's name, as people know it. */
  readonly name: string;
  /** What a target reached through this app can do, only what the connector implements and verified (BRG-003, AGP-090). */
  readonly can: Readonly<TargetAbilities>;
  /** The conversation a pasted link names, or nothing when it is not one of this platform's conversation links. */
  link(url: string): ConversationLink | undefined;
  /** Whether the id can identify one of this app's named conversations. */
  accepts(conversation: string): boolean;
  /** The request to read a conversation, which every app target is read with before it is added. */
  describe(conversation: string): PlatformRequest;
  described(response: PlatformResponse, requested?: string): DescribedConversation | PlatformFailure;
  /** A source governed by several explicitly configured company workspaces and the linked speaker's channel permission. */
  mentionAccess?: {
    workspaceSetting: string;
    includes(setting: string, workspace: string): boolean;
    member(conversation: string, speaker: string): PlatformRequest;
    checked(response: PlatformResponse): { visible: boolean } | PlatformFailure;
  };
  /** Where the app may list conversations: the request for one page of them. */
  list?(cursor?: string): PlatformRequest;
  listed?(response: PlatformResponse): PlatformConversations | PlatformFailure;
}

// ---------------------------------------------------------------------------------------------------------------
// Targets as administrators manage them.

/**
 * Who may send to a target (BRG-006): everyone, members of chosen groups, or nobody but a conversation's rules. A guest
 * never. "Rules only" is offered for no forward and no flow: a rule to it is made by someone who manages the source
 * conversation and is in its rule audience, the groups named (every member where none is), and runs as the rule.
 */
export const targetAudiences = ["everyone", "groups", "rules"] as const;
export type TargetAudienceKind = (typeof targetAudiences)[number];
export interface TargetAudience { who: TargetAudienceKind; /** With groups: who may send; with rules: who may make a rule to it. */ groups?: string[] }

/** The last "Send test message" (BRG-004). */
export interface TargetTest { at: number; sent: boolean; why?: TargetFailure; reason?: string }

/** A target as an administrator sees it. A webhook's address and secrets are said to be set, never shown. */
export const writeStates = ["off", "waiting", "received", "checking", "ready", "expired"] as const;
export interface TargetWriteStatus { state: (typeof writeStates)[number]; challenge?: string }

export interface AdministeredTarget extends ChatTarget {
  writeStatus?: TargetWriteStatus;
  sourceScopes?: string[];
  /** For a target reached through an app: the installation, by the workspace's id. */
  installation?: string;
  audience: TargetAudience;
  /** For a webhook: its address and each secret its platform declares, whether set. */
  secrets?: { id: string; set: boolean }[];
  tested?: TargetTest;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

/** The id under which a webhook's address is kept beside the secrets its platform declares. */
export const WEBHOOK_ADDRESS = "address";

const id = { type: "string", minLength: 1 } as const;
const label = (description: string): JsonSchema => ({ type: "string", minLength: 1, maxLength: 80, description });
const time = { type: "integer" } as const;
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, additionalProperties: false, properties, required });

export const targetAudienceSchema = object({
  who: { enum: [...targetAudiences], description: "everyone in the organization but guests; members of the groups named; or nobody but a conversation's rules." },
  groups: { type: "array", uniqueItems: true, maxItems: 50, items: id, description: "With who=groups: the groups, by id, whose members may send to it. With who=rules: the groups whose members may make a rule to it; every member when absent." },
}, ["who"]);

const failure = { enum: [...targetFailures], description: "Why it was not sent: not_in_conversation, may_not_post, removed, credentials_refused, missing_permission (the app lacks a scope: update it and reinstall), rate_limited, connection_off, unreachable, not_allowed (the sender may no longer send to it) or unknown." };
export const targetTestSchema = object({ at: time, sent: { type: "boolean" }, why: failure, reason: { type: "string" } }, ["at", "sent"]);
export const targetSentSchema: JsonSchema = {
  oneOf: [object({ sent: { const: true } }), object({ sent: { const: false }, why: failure, reason: { type: "string", description: "Why, in English." } })],
};

const writeStatus = object({ state: { enum: [...writeStates] }, challenge: id }, ["state"]);

export const administeredTargetSchema: JsonSchema = {
  ...chatTargetSchema,
  properties: {
    ...(chatTargetSchema.properties as Record<string, JsonSchema>), writeStatus,
    installation: { ...id, description: "For a target reached through an app: the installation, as identity.platform.installation.list gives it." },
    audience: targetAudienceSchema,
    sourceScopes: { type: "array", items: id },
    secrets: { type: "array", items: object({ id, set: { type: "boolean" } }), description: "For a webhook: its address and its platform's secrets, whether each is set. Never their values." },
    tested: targetTestSchema,
    createdAt: time, updatedAt: time, createdBy: id,
  },
  required: [...chatTargetSchema.required as string[], "audience", "createdAt", "updatedAt", "createdBy"],
};

const prefix = "identity.platform.target";
const base = { module: "identity", version: 1, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut, execution: "inline" } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, openWorld: false, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: false, openWorld: false, requires: { scopes: ["write"] } } as const;
const address = { type: "string", minLength: 1, maxLength: 2048, description: "The webhook's address, as the platform gave it. Kept in the secret store and never answered again." } as const;
const secrets = { type: "object", additionalProperties: { type: "string", minLength: 1, maxLength: 512 }, description: "The secrets the webhook's platform declares beside its address, by id: Feishu's and Lark's signingSecret. Kept in the secret store and never answered again." } as const;

export const chatTargetCapabilities = {
  webhooks: {
    ...query, id: `${prefix}.webhook.list`, input: object({}),
    acts: [{ act: "read", resource: "workspace.catalog" }],
    description: "Lists the chat platforms whose incoming webhooks this server can post to: each platform's id and name, the secrets a webhook of it keeps beside its address, and what a webhook target can do (post only).",
    output: { type: "array", items: object({ platform: id, name: id, secrets: { type: "array", items: object({ id, required: { type: "boolean" } }) }, can: targetAbilitiesSchema }) },
  },
  conversations: {
    ...query, id: `${prefix}.conversation.search`, openWorld: true,
    acts: [{ act: "read", resource: "identity.app" }],
    description: "Finds conversations an installed app may list on its platform whose names start with the text, for adding them as targets. Answers each conversation's platform id and name; a platform whose app may not list conversations is refused as unsupported.",
    input: object({ installation: { ...id, description: "The installation, as identity.platform.installation.list gives it." }, query: { type: "string", maxLength: 80, description: "The start of the conversation's name; empty for the first ones." } }, ["installation"]),
    output: object({ conversations: { type: "array", items: object({ id, name: id }) } }),
  },
  list: {
    ...query, id: `${prefix}.list`, input: object({}),
    acts: [{ act: "read", resource: "identity.app" }],
    description: "Lists the organization's chat targets: webhooks and conversations reached through installed apps, each with its platform, workspace and conversation names, what it can do, who may send to it and its last test. A webhook's address and secrets are never answered.",
    output: { type: "array", items: administeredTargetSchema },
  },
  get: {
    ...query, id: `${prefix}.get`,
    acts: [{ act: "read", resource: "identity.app", target: "id" }],
    description: "Answers one of the organization's chat targets, as identity.platform.target.list does.",
    input: object({ id: { ...id, description: "The target's id." } }), output: administeredTargetSchema,
  },
  create: {
    ...command, id: `${prefix}.create`,
    acts: [{ act: "create", resource: "identity.app", undo: `${prefix}.remove` }],
    description: "Adds a chat target. A webhook (connection=webhook) takes the platform, its address and the secrets its platform declares, and the conversation's name to show (\"Sales\" shows as \"Feishu · Sales\"); the address must be that platform's own HTTPS webhook address, and the target can only post. A conversation reached through an installed app (connection=app) takes the installation and either a pasted link to the conversation or its id from identity.platform.target.conversation.search; the app reads the conversation first, which must be in the installation's workspace and not shared with another company (Slack Connect), and its name is the platform's unless given. One address, and one conversation, is one target. Names shown must differ within the organization. Who may send to it defaults to everyone.",
    input: object({
      platform: { ...id, description: "The platform's id, as identity.platform.target.webhook.list or identity.platform.list gives it." },
      connection: { enum: ["webhook", "app"], description: "webhook for one conversation's incoming webhook; app for a conversation an installed app reaches." },
      address, secrets,
      installation: { ...id, description: "With connection=app: the installation, as identity.platform.installation.list gives it." },
      link: { type: "string", minLength: 1, maxLength: 2048, description: "With connection=app: a link to the conversation copied from the platform." },
      conversationId: { ...id, maxLength: 200, description: "With connection=app: the conversation's platform id, as identity.platform.target.conversation.search gives it." },
      conversation: label("The conversation's name to show. Required for a webhook; for an app, read from the platform when absent."),
      workspace: label("The name of the company's workspace on the platform to show, such as Univer in \"Univer Slack · #sales\"."),
      audience: targetAudienceSchema,
    }, ["platform", "connection"]),
    output: administeredTargetSchema,
  },
  update: {
    ...command, id: `${prefix}.update`,
    acts: [{ act: "edit", resource: "identity.app", target: "id" }, { act: "rotate", resource: "identity.app", when: "address" }],
    description: "Changes a chat target: the names it is shown by, who may send to it, and for a webhook its address or secrets, which replace those kept and are never answered. An empty workspace name removes it.",
    input: {
      ...object({ id: { ...id, description: "The target's id." }, address, secrets, conversation: label("The conversation's name to show."),
        workspace: { type: "string", maxLength: 80, description: "The workspace's name to show; empty to show none." }, audience: targetAudienceSchema }, ["id"]),
      minProperties: 2,
    },
    output: administeredTargetSchema,
  },
  remove: {
    ...command, effect: "destructive", idempotent: true, id: `${prefix}.remove`,
    acts: [{ act: "delete", resource: "identity.app", target: "id" }],
    description: "Removes a chat target. A webhook's address and secrets are forgotten; nobody can send to it any more.",
    input: object({ id: { ...id, description: "The target's id." } }), output: object({ removed: { type: "boolean" } }),
  },
  pairedWrite: {
    ...command, id: `${prefix}.paired.write`,
    acts: [{ act: "edit", resource: "identity.app", target: "id" }],
    description: "For a named private-channel target, begin a separate Bot sending challenge, verify its exact channel and one test post or disable sending. Checking an unknown test receipt reads the original and never repeats the post. Existing receiving rules stay inbound.",
    input: object({ id, action: { enum: ["begin", "check", "disable"] } }), output: writeStatus,
  },
  sourceCheck: {
    ...query, id: `${prefix}.source.check`, openWorld: true,
    acts: [{ act: "read", resource: "identity.app", target: "id" }],
    description: "Check current administrator consent, private space ownership, membership visibility and permission to read ordinary chat events at this installed target. Reads provider metadata without returning its content.",
    input: object({ id }), output: object({ ready: { type: "boolean" }, why: { enum: sourceIssues } }, ["ready"]),
  },
  test: {
    ...command, effect: "external", openWorld: true, id: `${prefix}.test`,
    acts: [{ act: "send_external", resource: "identity.app", target: "id" }],
    description: "Sends a short test message to the target, which a person there can recognize, and answers whether it was sent or why not in words: the app is not in the conversation, it may not post there, the webhook was removed, the credentials were refused, the platform limited the rate. The outcome is kept as the target's last test.",
    input: object({ id: { ...id, description: "The target's id." } }), output: targetSentSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const chatTargetEvents = {
  changed: {
    type: `${prefix}.changed`, version: 1,
    description: "A chat target was added, changed, removed or tested. It names the target and what happened, never an address, a secret or a platform id.",
    data: object({ id, platform: id, connection: { enum: ["webhook", "app"] }, change: { enum: ["created", "updated", "removed", "tested"] }, sent: { type: "boolean" } },
      ["id", "platform", "connection", "change"]),
  },
} satisfies Record<string, EventDefinition>;
