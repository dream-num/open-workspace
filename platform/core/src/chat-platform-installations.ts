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

export const installationStates = ["pending", "active", "off"] as const;
export type InstallationState = (typeof installationStates)[number];
export interface ChatInstallation {
  /** Also the dedicated OAuth client for consent to reply to mentions. */
  id: string;
  platform: string;
  installation: string;
  botUserId?: string;
  state: InstallationState;
  appName: string;
  manifest: Record<string, unknown>;
  requestUrl: string;
  verifiedAt?: number;
  reason?: "revoked";
  revokedAt?: number;
  /** One entry for each credential the platform declares, in its order. */
  credentials: InstallationCredential[];
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

const id = { type: "string", minLength: 1 };
// Dot segments are normalized away in the callback URL. NUL and unpaired surrogates cannot round-trip through both databases.
const installationId = { ...id, pattern: "^(?!\\.{1,2}$)[^\\u0000\\uD800-\\uDFFF]+$" };
const flag = { type: "boolean" };
const state = { type: "string", enum: installationStates };
const time = { type: "integer" };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, additionalProperties: false, properties, required });
export const chatInstallationSchema = object({
  id, platform: id, installation: id, botUserId: id, state, appName: id, manifest: platformManifestSchema, requestUrl: id,
  verifiedAt: time, reason: { enum: ["revoked"] }, revokedAt: time,
  credentials: { type: "array", items: object({ id, secret: flag, set: flag, value: id }, ["id", "secret", "set"]) }, createdAt: time, updatedAt: time, createdBy: id,
}, ["id", "platform", "installation", "state", "appName", "manifest", "requestUrl", "credentials", "createdAt", "updatedAt", "createdBy"]);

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
    description: "Lists the chat platforms registered on this server, the operations each supports and the credentials an installation of each needs, by id and whether it is a secret.",
    output: { type: "array", items: object({ platform: id, supports: platformSupportSchema, credentials: { type: "array", items: platformCredentialFieldSchema } }) },
  },
  create: {
    ...command, id: `${prefix}.installation.create`,
    acts: [{ act: "create", resource: "identity.app", undo: "identity.platform.installation.remove" }],
    description: "Creates a pending installation and returns the manifest and public events URL. A manual bot user id is accepted only on platforms without token-based identification.",
    input: object({ platform: id, installation: installationId, botUserId: id, appName: id }, ["platform", "installation"]),
    output: object({ installation: chatInstallationSchema, manifest: platformManifestSchema, requestUrl: id }),
  },
  update: {
    ...command, id: `${prefix}.installation.update`,
    acts: [{ act: "edit", resource: "identity.app" }, { act: "rotate", resource: "identity.app", when: "credentials" }],
    description: "Sets or rotates credentials, given as a map from the ids the platform declares to their values, and turns the installation off or on. When on, it activates automatically once every declared credential and the bot user id are present.",
    input: object({ id, state: { enum: ["off", "on"] }, credentials: { type: "object", additionalProperties: id, minProperties: 1 }, botUserId: id }, ["id"]), output: chatInstallationSchema,
  },
  list: {
    ...query, id: `${prefix}.installation.list`,
    acts: [{ act: "read", resource: "identity.app" }],
    description: "Lists the organization's chat installations with their manifest, events URL, which credentials are set, first verified request time and any revocation.",
    output: { type: "array", items: chatInstallationSchema },
  },
  remove: {
    ...command, effect: "destructive", id: `${prefix}.installation.remove`,
    acts: [{ act: "delete", resource: "identity.app" }],
    description: "Removes the organization's installation, its saved deliveries and its credentials. Its public address stops accepting deliveries.",
    input: object({ id }), output: object({ removed: flag }),
  },
} satisfies Record<string, CapabilityDefinition>;

export const chatPlatformEvents = {
  changed: {
    type: `${prefix}.installation.changed`, version: 1, description: "A chat installation was created, updated or removed, including automatic activation, first verified contact and token revocation.",
    data: object({ id, platform: id, installation: id, change: { enum: ["created", "updated", "removed"] } }),
  },
  mention: {
    type: `${prefix}.mention.received`, version: 1, description: "A signed platform mention was stored for hand-over. Its text stays in the delivery store.",
    data: { ...object({ installation: id, speaker: platformSpeakerSchema, conversation: id, deliveryId: id, account: id, delegation: platformDelegationSchema },
      ["installation", "speaker", "conversation", "deliveryId"]), dependencies: { delegation: ["account"] } },
  },
} satisfies Record<string, EventDefinition>;

const links = { type: "array", items: platformLinkSchema };
const personal = { module: "identity", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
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
