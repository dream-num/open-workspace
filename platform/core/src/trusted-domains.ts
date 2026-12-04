import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Trusted partner domains (BP18; ADP-040): an organization's allowlist of external domains. When the organization turns
 * on `organization.trustedDomainsOnly`, sharing a file with a guest, inviting a guest and messaging outside (Mail and
 * Chat) are allowed only for addresses at the organization's own verified domains, internal members, or a domain listed
 * here.
 */

/** The resource kind for trusted partner domains in grants, events and the audit. */
export const TRUSTED_DOMAIN_RESOURCE = "organization.trusteddomain";

/** The organization setting drawn by Admin › Security › Trusted domains. */
export const trustedDomainSettingKeys = {
  only: "organization.trustedDomainsOnly",
} as const;

export interface TrustedDomain {
  domain: string;
  note?: string;
  addedBy: string;
  addedAt: number;
}

export interface TrustedDomainsView {
  /** Whether external sharing, guest invitations and outside messaging are restricted to the organization's domains and this list. */
  only: boolean;
  /** The organization's trusted partner domains, sorted by domain name. */
  domains: TrustedDomain[];
}

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/;
const FORBIDDEN_ADDRESS_CHARS = /[\s<>,;"\u0000-\u001f\u007f]/;

/** Normalizes and validates an external domain name, returning undefined when invalid. */
export function normalizeTrustedDomain(input: string): string | undefined {
  const cleaned = input.trim().toLowerCase();
  if (!cleaned || !DOMAIN.test(cleaned)) return undefined;
  return cleaned;
}

/** Extracts the normalized domain part of a single bare email address, or undefined when absent or malformed. */
export function domainOfAddress(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const trimmed = address.trim().toLowerCase();
  if (!trimmed || FORBIDDEN_ADDRESS_CHARS.test(trimmed)) return undefined;
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1 || trimmed.indexOf("@") !== at) return undefined;
  const domain = trimmed.slice(at + 1);
  return DOMAIN.test(domain) ? domain : undefined;
}

const common = {
  version: 1, module: "organization", execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;

const domainEntrySchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["domain", "addedBy", "addedAt"],
  properties: {
    domain: { type: "string", description: "The trusted external domain name in lower case, such as partner.example." },
    note: { type: "string", description: "An optional note naming the partner or reason this domain is trusted." },
    addedBy: { type: "string", description: "The user id of the administrator who added or updated this entry." },
    addedAt: { type: "number", description: "Milliseconds since the epoch when this entry was added or updated." },
  },
};

export const trustedDomainCapabilities = {
  list: {
    ...common, id: "organization.trusteddomain.list", kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: TRUSTED_DOMAIN_RESOURCE }],
    description: "Lists the organization's trusted partner domains and whether external sharing, guest invitations and outside messaging are currently limited to them. For the organization's administrators. Use organization.trusteddomain.add and organization.trusteddomain.remove to manage the allowlist, and admin.setting.change on organization.trustedDomainsOnly to enforce it.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["only", "domains"],
      properties: {
        only: { type: "boolean", description: "Whether external sharing, guest invitations and outside messaging are limited to trusted domains." },
        domains: { type: "array", items: domainEntrySchema },
      },
    },
  },
  add: {
    ...common, id: "organization.trusteddomain.add", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: TRUSTED_DOMAIN_RESOURCE }],
    description: "Adds a partner domain to the organization's trusted domains allowlist, or updates its note if already listed. When organization.trustedDomainsOnly is on, external sharing, guest invitations and outside messaging are permitted for addresses at listed domains as well as the organization's own verified domains. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["domain"],
      properties: {
        domain: { type: "string", minLength: 3, maxLength: 253, description: "The external domain name to trust, such as partner.example." },
        note: { type: "string", maxLength: 200, description: "An optional short note describing the partner." },
      },
    },
    output: domainEntrySchema,
  },
  remove: {
    ...common, id: "organization.trusteddomain.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: TRUSTED_DOMAIN_RESOURCE }],
    description: "Removes a partner domain from the organization's trusted domains allowlist. When organization.trustedDomainsOnly is on, new external sharing, guest invitations and outside messaging to addresses at that domain are refused at once. Existing file grants and memberships stay until revoked separately. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["domain"],
      properties: {
        domain: { type: "string", minLength: 3, maxLength: 253, description: "The trusted domain name to remove." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["removed"],
      properties: { removed: { type: "string", description: "The normalized domain name that was removed." } },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const trustedDomainEvents = {
  changed: {
    type: "organization.trusteddomain.changed", version: 1, resource: TRUSTED_DOMAIN_RESOURCE,
    description: "An administrator added or removed a domain on the organization's trusted partner domains allowlist.",
    data: {
      type: "object", additionalProperties: false, required: ["domain", "action"],
      properties: {
        domain: { type: "string", description: "The normalized external domain name." },
        action: { type: "string", enum: ["added", "removed"], description: "Whether the domain was added to or removed from the allowlist." },
        note: { type: "string", description: "The optional note recorded when the domain was added." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
