import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import { platformLinkSchema, platformManifestSchema, platformSpeakerSchema, platformSupportSchema } from "./chat-platform.ts";
import type { EventDefinition } from "./event.ts";

export const chatEventsRoute = "/workspace-api/chat-platforms/:platform/:installation/events";
export function chatEventsPath(platform: string, installation: string) {
  return `/workspace-api/chat-platforms/${encodeURIComponent(platform)}/${encodeURIComponent(installation)}/events`;
}

export const installationStates = ["pending", "active", "off"] as const;
export type InstallationState = (typeof installationStates)[number];
export interface ChatInstallation {
  id: string;
  platform: string;
  installation: string;
  botUserId?: string;
  state: InstallationState;
  signingSecretSet: boolean;
  botTokenSet: boolean;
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
  id, platform: id, installation: id, botUserId: id, state, signingSecretSet: flag, botTokenSet: flag, createdAt: time, updatedAt: time, createdBy: id,
}, ["id", "platform", "installation", "state", "signingSecretSet", "botTokenSet", "createdAt", "updatedAt", "createdBy"]);

const prefix = "identity.platform";
const base = {
  module: "identity", version: 1, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
  execution: "inline", openWorld: false,
} as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, input: object({}) } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;

export const chatPlatformCapabilities = {
  platforms: {
    ...query, id: `${prefix}.list`, description: "Lists the chat platforms registered on this server and the operations each supports, so an administrator can choose which platform to install.",
    output: { type: "array", items: object({ platform: id, supports: platformSupportSchema }) },
  },
  create: {
    ...command, id: `${prefix}.installation.create`, description: "Creates a pending installation and returns the manifest and public events URL. A manual bot user id is accepted only on platforms without token-based identification.",
    input: object({ platform: id, installation: installationId, botUserId: id, appName: id }, ["platform", "installation"]),
    output: object({ installation: chatInstallationSchema, manifest: platformManifestSchema, requestUrl: id }),
  },
  update: {
    ...command, id: `${prefix}.installation.update`, description: "Sets or rotates credentials and changes the installation state. Where supported, entering a bot token looks up its user id. Activation requires the bot user id, signing secret and bot token.",
    input: object({ id, state, signingSecret: id, botToken: id, botUserId: id }, ["id"]), output: chatInstallationSchema,
  },
  list: {
    ...query, id: `${prefix}.installation.list`, description: "Lists the administrator's organization's chat platform installations, their state and which credentials have been supplied.",
    output: { type: "array", items: chatInstallationSchema },
  },
  remove: {
    ...command, effect: "destructive", id: `${prefix}.installation.remove`, description: "Removes the organization's installation, its saved deliveries and its credentials. Its public address stops accepting deliveries.",
    input: object({ id }), output: object({ removed: flag }),
  },
} satisfies Record<string, CapabilityDefinition>;

export const chatPlatformEvents = {
  changed: {
    type: `${prefix}.installation.changed`, version: 1, description: "An administrator created, updated or removed the organization's installation of a chat platform.",
    data: object({ id, platform: id, installation: id, change: { enum: ["created", "updated", "removed"] } }),
  },
  mention: {
    type: `${prefix}.mention.received`, version: 1, description: "A signed platform mention was stored for hand-over. Its text stays in the delivery store.",
    data: object({ installation: id, speaker: platformSpeakerSchema, conversation: id, deliveryId: id, account: id },
      ["installation", "speaker", "conversation", "deliveryId"]),
  },
} satisfies Record<string, EventDefinition>;

const links = { type: "array", items: platformLinkSchema };
const personal = { module: "identity", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
export const platformLinkCapabilities = {
  list: {
    ...personal, id: "identity.platform.link.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    description: "Lists the signed-in person's chat account links in the current organization, including creation, usage and revocation times.",
    input: object({}), output: links,
  },
  remove: {
    ...personal, id: "identity.platform.link.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    description: "Revokes the signed-in person's link to the specified chat speaker in the current organization.",
    input: object({ speaker: platformSpeakerSchema }), output: object({ removed: flag }),
  },
  adminList: {
    ...query, id: "identity.platform.link.admin.list", description: "Lists the chat speakers linked to accounts in the administrator's organization, with their link and usage times.",
    output: links,
  },
} satisfies Record<string, CapabilityDefinition>;

export const platformLinkEvents = {
  created: { type: "identity.platform.link.created", version: 1, description: "A signed-in person confirmed a link to a chat speaker in this organization.",
    data: object({ speaker: platformSpeakerSchema, account: id }) },
  removed: { type: "identity.platform.link.removed", version: 1, description: "A person revoked the link between their account and a chat speaker.",
    data: object({ speaker: platformSpeakerSchema, account: id }) },
} satisfies Record<string, EventDefinition>;
