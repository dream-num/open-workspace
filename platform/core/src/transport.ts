import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";

/*
 * Encrypted connections policy (BP18; ADP-030): an organization can require every sign-in and API call to arrive over
 * TLS, directly or through a reverse proxy the deployment explicitly trusts (WORKSPACE_TRUSTED_PROXIES).
 */

/** The resource kind for transport security policy in grants and the audit. */
export const TRANSPORT_RESOURCE = "identity.transport";

/** The organization setting drawn by Admin › Security › Encrypted connections. */
export const transportSettingKeys = {
  requireEncrypted: "identity.requireEncryptedConnections",
} as const;

/** Refusal message when an organization requires encrypted connections and a request arrived without TLS. */
export const ENCRYPTED_CONNECTION_REQUIRED = "Your organization requires encrypted connections (HTTPS). Connect over TLS and try again.";

export type TransportChannel = "tls" | "trusted_proxy" | "none";

export interface TransportPosture {
  /** Whether the organization currently requires encrypted connections. */
  required: boolean;
  /** How the request that asked this arrived at the server. */
  currentRequest: { encrypted: boolean; via: TransportChannel };
  /** The reverse proxy addresses or CIDR ranges this deployment trusts for X-Forwarded-Proto. */
  trustedProxies: string[];
}

const common = {
  version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;

const postureSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["required", "currentRequest", "trustedProxies"],
  properties: {
    required: { type: "boolean", description: "Whether the organization requires sign-in and API requests to arrive over TLS." },
    currentRequest: {
      type: "object", additionalProperties: false, required: ["encrypted", "via"],
      properties: {
        encrypted: { type: "boolean", description: "Whether the request that made this call arrived over an encrypted connection." },
        via: { type: "string", enum: ["tls", "trusted_proxy", "none"], description: "Whether encryption came from direct TLS, a trusted reverse proxy, or was absent." },
      },
    },
    trustedProxies: {
      type: "array", items: { type: "string" },
      description: "IP addresses or CIDR ranges configured in WORKSPACE_TRUSTED_PROXIES whose X-Forwarded-Proto header this server trusts.",
    },
  },
};

export const transportCapabilities = {
  get: {
    ...common, id: "identity.transport.get", kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: TRANSPORT_RESOURCE }],
    description: "Reports the organization's encrypted connection requirement, whether the current request arrived over TLS or through a trusted proxy, and the deployment's trusted proxy ranges. For the organization's administrators. Change the requirement with admin.setting.change on identity.requireEncryptedConnections.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: postureSchema,
  },
} satisfies Record<string, CapabilityDefinition>;
