import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import type { SsoClaim } from "./sign-in-service.ts";

/*
 * Organization-managed single sign-on (BP18, ADP-060): each organization configures its own company identity
 * providers over OpenID Connect or SAML 2.0 (Service Provider), and manages relying-party SSO apps (K8) with
 * standard client catalog templates.
 *
 * No response shape carries an OIDC client secret. A client secret is accepted only as input on create/update,
 * sealed in the deployment's secret store, and never returned, logged, or put into an event or audit record.
 */

export const ssoRoutes = {
  /** POST `{ email }` or `{ domain }`: discovers enabled SSO providers matching the address's domain alone. */
  discover: `${API}/auth/sso/discover`,
  /** GET `?return=...`: starts an organization-configured OpenID Connect sign-in. */
  oidcStart: (id: string) => `${API}/auth/oidc/${id}/start`,
  /** GET: where an organization-configured OpenID Connect provider returns the browser. */
  oidcCallback: (id: string) => `${API}/auth/oidc/${id}/callback`,
  /** GET `?return=...`: starts a SAML 2.0 SP-initiated sign-in (HTTP-Redirect binding). */
  samlStart: (id: string) => `${API}/auth/saml/${id}/start`,
  /** POST (`application/x-www-form-urlencoded`): SAML 2.0 Assertion Consumer Service (HTTP-POST binding). */
  samlAcs: (id: string) => `${API}/auth/saml/${id}/acs`,
  /** GET: SAML 2.0 Service Provider metadata XML for this provider. */
  samlMetadata: (id: string) => `${API}/auth/saml/${id}/metadata`,
} as const;

export const ssoProtocols = ["oidc", "saml"] as const;
export type SsoProtocol = (typeof ssoProtocols)[number];

/** Resource type for an organization's external identity provider, in events and the audit log. */
export const SSO_PROVIDER_RESOURCE = "identity.ssoprovider";

/** Audit capability names for external SSO sign-in outcomes, filterable in Admin › Reporting › Audit. */
export const SAML_SIGN_IN_SUCCEEDED_AUDIT = "identity.saml.signin.succeeded";
export const SAML_SIGN_IN_FAILED_AUDIT = "identity.saml.signin.failed";
export const OIDC_SIGN_IN_SUCCEEDED_AUDIT = "identity.oidc.signin.succeeded";
export const OIDC_SIGN_IN_FAILED_AUDIT = "identity.oidc.signin.failed";

/** An organization's external identity provider as administrators see it: never its OIDC client secret. */
export interface SsoProvider {
  id: string;
  workspace: string;
  protocol: SsoProtocol;
  name: string;
  enabled: boolean;
  /** Normalized lowercase email domains this provider serves (strictly enforced at sign-in). */
  domains: string[];
  /** OIDC issuer URL (when protocol is `oidc`). */
  issuer?: string;
  /** OIDC client ID (when protocol is `oidc`). */
  clientId?: string;
  /** Whether an OIDC client secret is stored in the sealed secret store. Never exposes the secret. */
  hasClientSecret?: boolean;
  /** OIDC scopes requested at sign-in (default: openid, profile, email). */
  scopes?: string[];
  /** Computed OIDC callback URL to configure at the external provider. */
  callbackUrl?: string;
  /** SAML 2.0 IdP Entity ID / Issuer (when protocol is `saml`). */
  idpEntityId?: string;
  /** SAML 2.0 IdP Single Sign-On Service URL (HTTP-Redirect binding). */
  ssoUrl?: string;
  /** SHA-256 fingerprint of the configured IdP X.509 signing certificate. */
  certificateFingerprint?: string;
  /** Expiration timestamp (epoch ms) of the configured IdP X.509 signing certificate, when parsable. */
  certificateValidTo?: number;
  /** Computed SP Entity ID for this SAML provider. */
  spEntityId?: string;
  /** Computed SP Assertion Consumer Service (ACS) URL for this SAML provider. */
  acsUrl?: string;
  /** Computed SP Metadata XML URL for this SAML provider. */
  metadataUrl?: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

/** Minimal public summary returned by domain-based SSO discovery on the sign-in screen. */
export interface PublicSsoProvider {
  id: string;
  protocol: SsoProtocol;
  name: string;
  start: string;
}

/** Standard OIDC relying-party catalog preset for Admin › Security › Single sign-on. */
export interface SsoAppTemplate {
  id: string;
  name: string;
  kind: "confidential" | "public";
  claims: SsoClaim[];
  redirectPlaceholder: string;
  logoutPlaceholder?: string;
}

export const ssoAppTemplates: readonly SsoAppTemplate[] = [
  { id: "gitlab", name: "GitLab", kind: "confidential", claims: ["profile", "email", "groups"], redirectPlaceholder: "https://gitlab.example.com/users/auth/openid_connect/callback" },
  { id: "grafana", name: "Grafana", kind: "confidential", claims: ["profile", "email", "groups"], redirectPlaceholder: "https://grafana.example.com/login/generic_oauth" },
  { id: "gitea", name: "Gitea / Forgejo", kind: "confidential", claims: ["profile", "email", "groups"], redirectPlaceholder: "https://git.example.com/user/oauth2/OpenWorkspace/callback" },
  { id: "outline", name: "Outline", kind: "confidential", claims: ["profile", "email"], redirectPlaceholder: "https://wiki.example.com/auth/oidc.callback" },
  { id: "nextcloud", name: "Nextcloud", kind: "confidential", claims: ["profile", "email", "groups"], redirectPlaceholder: "https://cloud.example.com/apps/user_oidc/code" },
  { id: "sentry", name: "Sentry", kind: "confidential", claims: ["profile", "email"], redirectPlaceholder: "https://sentry.example.com/auth/sso/" },
];

const idSchema: JsonSchema = { type: "string", minLength: 1 };
const domainListSchema: JsonSchema = {
  type: "array", minItems: 1, maxItems: 20, uniqueItems: true,
  items: { type: "string", minLength: 3, maxLength: 253 },
  description: "Email domains served by this identity provider, such as acme.example. Only verified email addresses at these domains are admitted by this provider.",
};
const scopeListSchema: JsonSchema = {
  type: "array", maxItems: 10, uniqueItems: true,
  items: { type: "string", minLength: 1, maxLength: 64 },
  description: "OIDC scopes to request at sign-in (defaults to openid, profile, email).",
};
const providerOutputSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "protocol", "name", "enabled", "domains", "version", "createdAt", "updatedAt"],
  properties: {
    id: idSchema,
    workspace: { type: "string" },
    protocol: { type: "string", enum: [...ssoProtocols] },
    name: { type: "string" },
    enabled: { type: "boolean" },
    domains: { type: "array", items: { type: "string" } },
    issuer: { type: "string" },
    clientId: { type: "string" },
    hasClientSecret: { type: "boolean" },
    scopes: { type: "array", items: { type: "string" } },
    callbackUrl: { type: "string" },
    idpEntityId: { type: "string" },
    ssoUrl: { type: "string" },
    certificateFingerprint: { type: "string" },
    certificateValidTo: { type: "number" },
    spEntityId: { type: "string" },
    acsUrl: { type: "string" },
    metadataUrl: { type: "string" },
    version: { type: "integer" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
};

const common = { version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;

export const ssoProviderCapabilities = {
  list: {
    ...common, id: "identity.sso.provider.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: SSO_PROVIDER_RESOURCE }],
    description: "Lists the external single sign-on identity providers configured for the caller's organization (OpenID Connect and SAML 2.0 Service Provider), including their domains, status, and SP/callback URLs. Never returns OIDC client secrets.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", additionalProperties: false, required: ["providers"], properties: { providers: { type: "array", items: providerOutputSchema } } },
  },
  get: {
    ...common, id: "identity.sso.provider.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: SSO_PROVIDER_RESOURCE }],
    description: "Reads one external single sign-on identity provider of the caller's organization by id, including computed SP Entity ID, ACS URL, metadata URL, or OIDC callback URL. Never returns OIDC client secrets.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { ...idSchema, description: "The SSO provider id." } } },
    output: providerOutputSchema,
  },
  create: {
    ...common, id: "identity.sso.provider.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: SSO_PROVIDER_RESOURCE, undo: "identity.sso.provider.remove" }],
    description: "Creates an external single sign-on identity provider for the caller's organization over OpenID Connect (issuer, clientId, optional sealed clientSecret) or SAML 2.0 (idpEntityId, ssoUrl, public X.509 certificate PEM), scoped to the named email domains.",
    input: {
      type: "object", additionalProperties: false, required: ["protocol", "name", "domains"],
      properties: {
        protocol: { type: "string", enum: [...ssoProtocols], description: "The sign-in protocol: oidc for OpenID Connect or saml for SAML 2.0 Service Provider." },
        name: { type: "string", minLength: 1, maxLength: 100, description: "Display name shown on the sign-in button, such as Okta or Company SSO." },
        domains: domainListSchema,
        enabled: { type: "boolean", description: "Whether people can sign in with this provider now (default true)." },
        issuer: { type: "string", maxLength: 2000, description: "For oidc: the provider's issuer URL (HTTPS, or loopback HTTP for local testing)." },
        clientId: { type: "string", minLength: 1, maxLength: 256, description: "For oidc: the OAuth client ID registered at the external provider." },
        clientSecret: { type: "string", maxLength: 2048, description: "For oidc: optional client secret, sealed in the secret store and never returned." },
        scopes: scopeListSchema,
        idpEntityId: { type: "string", minLength: 1, maxLength: 2000, description: "For saml: the Identity Provider's Entity ID / Issuer URI." },
        ssoUrl: { type: "string", maxLength: 2000, description: "For saml: the IdP Single Sign-On Service URL (HTTP-Redirect binding)." },
        certificate: { type: "string", maxLength: 16384, description: "For saml: the IdP's public X.509 signing certificate in PEM format." },
      },
    },
    output: providerOutputSchema,
  },
  update: {
    ...common, id: "identity.sso.provider.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: SSO_PROVIDER_RESOURCE }],
    description: "Updates an external single sign-on identity provider of the caller's organization against its expected version: changes its name, domains, enabled state, OIDC settings (including replacing or clearing the sealed client secret), or SAML IdP metadata and certificate.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "expectedVersion"],
      properties: {
        id: { ...idSchema, description: "The SSO provider id." },
        expectedVersion: { type: "integer", minimum: 1, description: "The version the provider was read at." },
        name: { type: "string", minLength: 1, maxLength: 100, description: "Updated display name." },
        domains: domainListSchema,
        enabled: { type: "boolean", description: "Enable or disable sign-in through this provider." },
        issuer: { type: "string", maxLength: 2000, description: "Updated OIDC issuer URL." },
        clientId: { type: "string", minLength: 1, maxLength: 256, description: "Updated OIDC client ID." },
        clientSecret: { type: "string", maxLength: 2048, description: "Replacement OIDC client secret, sealed in the secret store and never returned." },
        clearClientSecret: { type: "boolean", description: "When true, removes the stored OIDC client secret so the provider acts as a public PKCE client." },
        scopes: scopeListSchema,
        idpEntityId: { type: "string", minLength: 1, maxLength: 2000, description: "Updated SAML IdP Entity ID." },
        ssoUrl: { type: "string", maxLength: 2000, description: "Updated SAML IdP Single Sign-On URL." },
        certificate: { type: "string", maxLength: 16384, description: "Updated SAML IdP public X.509 signing certificate in PEM format." },
      },
    },
    output: providerOutputSchema,
  },
  remove: {
    ...common, id: "identity.sso.provider.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: SSO_PROVIDER_RESOURCE }],
    description: "Removes an external single sign-on identity provider from the caller's organization and deletes any sealed client secret and replay records belonging to it.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { ...idSchema, description: "The SSO provider id." } } },
    output: { type: "object", additionalProperties: false, required: ["removed"], properties: { removed: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;

export const ssoProviderEvents = {
  created: {
    type: "identity.sso.provider.created", version: 1, resource: SSO_PROVIDER_RESOURCE,
    description: "An administrator configured an external single sign-on identity provider for the organization.",
    data: {
      type: "object", additionalProperties: false, required: ["provider", "protocol"],
      properties: {
        provider: { ...idSchema, description: "The SSO provider id." },
        protocol: { type: "string", enum: [...ssoProtocols], description: "The protocol of the provider (oidc or saml)." },
      },
    },
  },
  changed: {
    type: "identity.sso.provider.changed", version: 1, resource: SSO_PROVIDER_RESOURCE,
    description: "An administrator updated an external single sign-on identity provider for the organization.",
    data: {
      type: "object", additionalProperties: false, required: ["provider", "fields"],
      properties: {
        provider: { ...idSchema, description: "The SSO provider id." },
        fields: { type: "array", items: { type: "string" }, description: "The names of the fields that changed." },
      },
    },
  },
  removed: {
    type: "identity.sso.provider.removed", version: 1, resource: SSO_PROVIDER_RESOURCE,
    description: "An administrator removed an external single sign-on identity provider from the organization.",
    data: {
      type: "object", additionalProperties: false, required: ["provider"],
      properties: { provider: { ...idSchema, description: "The SSO provider id." } },
    },
  },
  samlSignInSucceeded: {
    type: SAML_SIGN_IN_SUCCEEDED_AUDIT, version: 1, resource: SSO_PROVIDER_RESOURCE,
    description: "A member signed in to the organization through a configured SAML 2.0 identity provider.",
    data: {
      type: "object", additionalProperties: false, required: ["provider", "account"],
      properties: {
        provider: { ...idSchema, description: "The SAML provider id." },
        account: { ...idSchema, description: "The workspace account id that signed in." },
      },
    },
  },
  samlSignInFailed: {
    type: SAML_SIGN_IN_FAILED_AUDIT, version: 1, resource: SSO_PROVIDER_RESOURCE,
    description: "A SAML 2.0 sign-in attempt for the organization was refused with a recorded security or policy reason.",
    data: {
      type: "object", additionalProperties: false, required: ["provider", "reason"],
      properties: {
        provider: { ...idSchema, description: "The SAML provider id." },
        reason: { type: "string", description: "Short refusal code explaining why the SAML response was rejected." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
