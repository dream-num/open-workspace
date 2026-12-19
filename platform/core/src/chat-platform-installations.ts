import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import { platformCredentialFieldSchema, platformLinkSchema, platformManifestSchema, platformSpeakerSchema, platformSupportSchema, type PlatformCredentialField } from "./chat-platform.ts";
import { platformDelegationSchema } from "./chat-platform-grants.ts";
import type { EventDefinition } from "./event.ts";

export const chatEventsRoute = "/workspace-api/chat-platforms/:platform/:installation/events";
export function chatEventsPath(platform: string, installation: string) {
  return `/workspace-api/chat-platforms/${encodeURIComponent(platform)}/${encodeURIComponent(installation)}/events`;
}

/** A credential the platform's connector declared, as an installation shows it: whether it is there, and what it
 * is only when it is not a secret. */
export interface InstallationCredential extends PlatformCredentialField {
  set: boolean;
  value?: string;
}

/**
 * A connection the workspace keeps open to receive from a platform that delivers only that way (BRG-061; Discord's
 * Gateway): `connected` since when; `reconnecting` with the reason it is not, and since when; `off` while the
 * installation is not active. The reasons: `starting` (a worker opens it), `unheld` (no worker holds it: none runs, or
 * the one that held it stopped and another takes it once its lease lapses), `dropped` (it closed and is opened again),
 * `unreachable` (the platform could not be reached), `intents` (the platform refused what the connection asks to
 * receive: the app's settings on the platform allow it), `rate_limited` and `session_limit` (the platform asked to
 * wait), `another_application` (the credentials are another app's than the installation's), `rejected` (the platform
 * refused the connection for another reason).
 */
export const keptConnectionStates = ["connected", "reconnecting", "off"] as const;
export const keptConnectionReasons = ["starting", "unheld", "dropped", "unreachable", "intents", "rate_limited", "session_limit", "another_application", "rejected"] as const;
export type KeptConnectionReason = (typeof keptConnectionReasons)[number];
/** What the platform says of the app that an administrator should know: `public_bot`, anyone with the bot's address
 * may add it to a server of theirs. */
export const keptConnectionNotes = ["public_bot"] as const;
export interface InstallationConnection {
  state: (typeof keptConnectionStates)[number];
  reason?: KeptConnectionReason;
  since?: number;
  notes?: (typeof keptConnectionNotes)[number][];
}

export const installationStates = ["pending", "active", "off"] as const;
export type InstallationState = (typeof installationStates)[number];
export interface ChatInstallation {
  /** Also the dedicated OAuth client for consent to reply to mentions. */
  id: string;
  platform: string;
  /** The platform's id of the installation. Absent until the credential it is taken from is entered (`installationFrom`). */
  installation?: string;
  botUserId?: string;
  state: InstallationState;
  appName: string;
  privateChannelMessages?: boolean;
  /** Opt-in worker connection on a platform that also accepts HTTP callbacks. */
  socketMode?: boolean;
  manifest: Record<string, unknown>;
  /** The address the platform delivers to. Absent while the installation id is not known. */
  requestUrl?: string;
  verifiedAt?: number;
  reason?: "revoked";
  revokedAt?: number;
  /** One entry for each credential the platform declares, in its order. */
  credentials: InstallationCredential[];
  /** On a platform that delivers over a connection the workspace keeps (`keptConnection`), where that connection stands. */
  connection?: InstallationConnection;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

const id = { type: "string", minLength: 1 };
// Dot segments are normalized away in the callback URL. NUL and unpaired surrogates cannot round-trip through both databases.
const installationId = { ...id, pattern: "^(?!\\.{1,2}$)[^\\u0000\\uD800-\\uDFFF]+$" };
/** Whether a value can be an installation's id, by the same rule as the create input, for an id taken from a credential. */
export const validInstallationId = (value: string) => new RegExp(installationId.pattern).test(value);
const flag = { type: "boolean" };
const state = { type: "string", enum: installationStates };
const time = { type: "integer" };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, additionalProperties: false, properties, required });
export const installationConnectionSchema = object({ state: { enum: keptConnectionStates }, reason: { enum: keptConnectionReasons }, since: time,
  notes: { type: "array", items: { enum: keptConnectionNotes } } }, ["state"]);
export const chatInstallationSchema = object({
  id, platform: id, installation: id, botUserId: id, state, appName: id, socketMode: flag, privateChannelMessages: flag, manifest: platformManifestSchema, requestUrl: id,
  verifiedAt: time, reason: { enum: ["revoked"] }, revokedAt: time,
  credentials: { type: "array", items: object({ id, secret: flag, set: flag, value: id }, ["id", "secret", "set"]) },
  connection: installationConnectionSchema, createdAt: time, updatedAt: time, createdBy: id,
}, ["id", "platform", "state", "appName", "manifest", "credentials", "createdAt", "updatedAt", "createdBy"]);

const prefix = "identity.platform";
const base = {
  module: "identity", version: 1, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
  execution: "inline", openWorld: false,
} as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, input: object({}) } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;

export const chatPlatformCapabilities = {
  platforms: {
    ...query, id: `${prefix}.list`,
    acts: [{ act: "read", resource: "workspace.catalog" }],
    description: "Lists the chat platforms registered on this server, the operations each supports and the credentials an installation of each needs, by id and whether it is a secret. keptConnection is true for a platform that delivers over a connection the workspace's workers keep open, which needs no public address.",
    output: { type: "array", items: object({ platform: id, supports: platformSupportSchema, credentials: { type: "array", items: platformCredentialFieldSchema }, installationFrom: id, keptConnection: flag, socketCredentials: { type: "array", items: platformCredentialFieldSchema }, privatePairing: flag },
      ["platform", "supports", "credentials"]) },
  },
  create: {
    ...command, id: `${prefix}.installation.create`,
    acts: [{ act: "create", resource: "identity.app", undo: "identity.platform.installation.remove" }],
    description: "Creates a pending installation and returns the manifest and, once the installation id is known, the public events URL, which a platform with a kept connection has none of. The installation id is given here, except on a platform whose list entry names installationFrom: there it is the value of that credential, entered with update, and is refused here. Set socketMode only for a platform offering socketCredentials to connect from a worker without a public callback. A manual bot user id is accepted only on platforms without token-based identification.",
    input: object({ platform: id, installation: installationId, socketMode: flag, botUserId: id, appName: id }, ["platform"]),
    output: object({ installation: chatInstallationSchema, manifest: platformManifestSchema, requestUrl: id }, ["installation", "manifest"]),
  },
  update: {
    ...command, id: `${prefix}.installation.update`,
    acts: [{ act: "edit", resource: "identity.app" }, { act: "rotate", resource: "identity.app", when: "credentials" }],
    description: "Sets or rotates credentials, given as a map from the ids the platform declares to their values, and turns the installation off or on. Changing socketMode retains shared credentials and removes those for the previous transport. When on, it activates automatically once every declared credential and the bot user id are present. Entering the credential the platform's installationFrom names sets the installation id, which another installation may not already have.",
    input: object({ id, socketMode: flag, privateChannelMessages: flag, state: { enum: ["off", "on"] }, credentials: { type: "object", additionalProperties: id, minProperties: 1 }, botUserId: id }, ["id"]), output: chatInstallationSchema,
  },
  list: {
    ...query, id: `${prefix}.installation.list`,
    acts: [{ act: "read", resource: "identity.app" }],
    description: "Lists the organization's chat installations with their manifest, events URL, which credentials are set, first verified request time and any revocation. On a platform with a kept connection, connection says whether it is connected, or why it is reconnecting, and since when.",
    output: { type: "array", items: chatInstallationSchema },
  },
  remove: {
    ...command, effect: "destructive", id: `${prefix}.installation.remove`,
    acts: [{ act: "delete", resource: "identity.app" }],
    description: "Removes the organization's installation, its saved deliveries and its credentials. Its public address stops accepting deliveries.",
    input: object({ id }), output: object({ removed: flag }),
  },
} satisfies Record<string, CapabilityDefinition>;

export const ownMentionReceived = "identity.platform.ownmention.received";
export interface OwnMentionSource { id: string; platform: string; name: string }
const source = object({ id, platform: id, name: id });

export const chatPlatformEvents = {
  changed: {
    type: `${prefix}.installation.changed`, version: 1, description: "A chat installation was created, updated or removed, including automatic activation, first verified contact and token revocation.",
    data: object({ id, platform: id, installation: id, change: { enum: ["created", "updated", "removed"] } }, ["id", "platform", "change"]),
  },
  connection: {
    type: `${prefix}.connection.changed`, version: 1,
    description: "A connection the workers keep for an installation was connected, or is reconnecting with its reason. Every change of its state, not each message it carries.",
    data: object({ id, platform: id, installation: id, state: { enum: keptConnectionStates }, reason: { enum: keptConnectionReasons } }, ["id", "platform", "installation", "state"]),
  },
  privateMessage: {
    type: "identity.platform.privatechannel.received", version: 1,
    description: "A signed ordinary private-channel message was admitted to an explicitly paired Chat room. Its text and speaker stay in the private delivery store.",
    data: object({ installation: id, delivery: id }),
  },
  ownMention: {
    type: ownMentionReceived, version: 1, resource: "identity.account",
    description: "A linked person mentioned an installed chat app. Flows must match the stored receipt against their selected source. The event contains no message or grant.",
    data: object({ receipt: id }),
  },
  mention: {
    type: `${prefix}.mention.received`, version: 1, description: "A signed platform mention was stored for hand-over. Its text stays in the delivery store.",
    data: { ...object({ installation: id, speaker: platformSpeakerSchema, conversation: id, deliveryId: id, account: id, delegation: platformDelegationSchema },
      ["installation", "speaker", "conversation", "deliveryId"]), dependencies: { delegation: ["account"] } },
  },
} satisfies Record<string, EventDefinition>;

const links = { type: "array", items: platformLinkSchema };
const personal = { module: "identity", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
export const ownMentionCapabilities = {
  list: {
    ...personal, id: "identity.platform.mentionsource.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.account" }],
    description: "Lists the names of connected app conversations where your own verified mentions can start a saved Flow.",
    input: object({}), output: { type: "array", items: source },
  },
  get: {
    ...personal, id: "identity.platform.mentionsource.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "chat.target", target: "target" }],
    description: "Reads one named connected conversation available as a personal mention source under your current account and grants.",
    input: object({ target: id }), output: source,
  },
  match: {
    ...personal, id: "identity.platform.mentionsource.match", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "chat.target", target: "target" }],
    description: "Checks whether your own signed mention still matches the selected named source and optional words. Returns only the match.",
    input: object({ target: id, event: id, contains: { ...id, maxLength: 512 } }, ["target", "event"]), output: object({ matched: flag }),
  },
} satisfies Record<string, CapabilityDefinition>;

export const platformLinkCapabilities = {
  list: {
    ...personal, id: "identity.platform.link.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.account" }],
    description: "Lists the signed-in person's chat account links in the current organization, including creation, usage and revocation times.",
    input: object({}), output: links,
  },
  remove: {
    ...personal, id: "identity.platform.link.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "disconnect", resource: "identity.account" }],
    description: "Revokes the signed-in person's link to the specified chat speaker in the current organization.",
    input: object({ speaker: platformSpeakerSchema }), output: object({ removed: flag }),
  },
  adminList: {
    ...query, id: "identity.platform.link.admin.list",
    acts: [{ act: "read", resource: "identity.account" }],
    description: "Lists the chat speakers linked to accounts in the administrator's organization, with their link and usage times.",
    output: links,
  },
} satisfies Record<string, CapabilityDefinition>;

export const platformLinkEvents = {
  created: { type: "identity.platform.link.created", version: 1, description: "A signed-in person confirmed a link to a chat speaker in this organization.",
    data: object({ speaker: platformSpeakerSchema, account: id }) },
  removed: { type: "identity.platform.link.removed", version: 1, description: "A person revoked the link between their account and a chat speaker.",
    data: object({ speaker: platformSpeakerSchema, account: id }) },
} satisfies Record<string, EventDefinition>;
