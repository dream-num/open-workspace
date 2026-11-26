import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * The workspace as a sign-in service for the company's other tools (K8, decision 0059; ACC-009): an OpenID Connect
 * provider on the authorization server the workspace already is for its apps (decision 0023). An organization's
 * administrators register each tool as a sign-in app, say where it may come back to and which of a person's details it
 * receives; the tool then signs the organization's members in with the authorization code flow and PKCE, and gets an
 * ID token and the user's details for what was allowed and nothing more.
 *
 * Nothing here carries a secret but `SsoAppIssue.secret`, which only the answers that make an app or rotate its
 * secret hold, once. A signing key's private half never appears in any of these shapes.
 */

/** Where a tool finds the provider: the discovery document, the published keys, the user's details and signing out. */
export const signInServiceRoutes = {
  /** GET: OpenID Connect Discovery 1.0. */
  discovery: "/.well-known/openid-configuration",
  /** GET: the public keys ID tokens are signed with, as a JSON Web Key Set. */
  jwks: `${API}/oauth/jwks`,
  /** GET or POST with the access token a sign-in app was given: the claims of the scopes it was granted. */
  userinfo: `${API}/oauth/userinfo`,
  /** GET or POST: RP-Initiated Logout 1.0. The page's own POST, `{ confirm: true, … }`, carries the person's answer. */
  logout: `${API}/oauth/logout`,
} as const;

/** The scope every sign-in asks for. */
export const OPENID_SCOPE = "openid";
/** The details an administrator lets a sign-in app receive, each a scope of OpenID Connect Core 1.0 (5.4) or, for groups, of this workspace. */
export const ssoClaims = ["profile", "email", "groups"] as const;
export type SsoClaim = (typeof ssoClaims)[number];
/** The type of the resource a sign-in app is, in events and the audit. */
export const SSO_APP_RESOURCE = "identity.ssoapp";
/** The audit's name for a person's sign-in to a tool, which is not a capability. */
export const SSO_SIGN_IN_AUDIT = "identity.ssoapp.signin";

/** A sign-in app as administrators see it: never its secret. */
export interface SsoApp {
  /** Its client id. */
  id: string;
  name: string;
  /** Its home page. */
  uri?: string;
  /** Where it may come back to after signing in, compared exactly. */
  redirectUris: string[];
  /** Where it may come back to after signing out, compared exactly. */
  logoutUris: string[];
  /** The details it may receive besides `sub`. */
  claims: SsoClaim[];
  /** `confidential`: a server that proves itself with a secret. `public`: it keeps none and proves itself with PKCE alone. */
  kind: "confidential" | "public";
  /** When its secret was last set, for a confidential app. */
  secretSetAt?: number;
  /** A disabled app signs nobody in and its tokens are refused; its people's grants stay. */
  state: "active" | "disabled";
  version: number;
  createdAt: number;
  /** How many people allowed it, and when it last signed someone in. */
  people: number;
  usedAt?: number;
}

/** The answer that makes an app or rotates its secret: the secret, shown here and never again, and what to give the tool. */
export interface SsoAppIssue {
  app: SsoApp;
  secret?: string;
  /** The issuer, whose discovery document names every endpoint. */
  issuer: string;
  discovery: string;
}

/** A signing key as a deployment's administrators see it: its id and times, never its private half. */
export interface SigningKey {
  kid: string;
  algorithm: "RS256";
  createdAt: number;
  /** From when it signs. A key made ahead of its time is published first, so that tools fetch it before it is used. */
  signsFrom: number;
  /** When a newer key took over; it stays published a while for the ID tokens it signed. */
  retiredAt?: number;
  /** Whether it signs now. */
  current: boolean;
}

const id = { type: "string", minLength: 1 };
const uris = (what: string): JsonSchema => ({
  type: "array", maxItems: 10, uniqueItems: true, items: { type: "string", maxLength: 2000 },
  description: `${what}, each compared exactly as given: HTTPS, or HTTP at a loopback address (127.0.0.1, [::1], localhost) for a tool on the same machine. No fragment.`,
});
const claims: JsonSchema = {
  type: "array", uniqueItems: true, items: { type: "string", enum: [...ssoClaims] },
  description: "The details the app may receive besides the account's id: profile (name and picture), email (address and whether it is verified), groups (the ids of the organization's groups the person is in).",
};
const app: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "redirectUris", "logoutUris", "claims", "kind", "state", "version", "createdAt", "people"],
  properties: {
    id: { ...id, description: "Its client id." }, name: { type: "string" }, uri: { type: "string" },
    redirectUris: { type: "array", items: { type: "string" } }, logoutUris: { type: "array", items: { type: "string" } },
    claims: { type: "array", items: { type: "string", enum: [...ssoClaims] } }, kind: { enum: ["confidential", "public"] },
    secretSetAt: { type: "number" }, state: { enum: ["active", "disabled"] }, version: { type: "integer" }, createdAt: { type: "number" },
    people: { type: "integer", description: "How many people allowed it." }, usedAt: { type: "number", description: "When it last signed someone in." },
  },
};
const issue: JsonSchema = {
  type: "object", additionalProperties: false, required: ["app", "issuer", "discovery"],
  properties: {
    app, secret: { type: "string", description: "The client secret, shown in this answer and never again. The workspace keeps only its hash." },
    issuer: { type: "string", description: "The issuer to configure in the tool." }, discovery: { type: "string", description: "The address of the discovery document." },
  },
};
const signingKey: JsonSchema = {
  type: "object", additionalProperties: false, required: ["kid", "algorithm", "createdAt", "signsFrom", "current"],
  properties: {
    kid: { type: "string" }, algorithm: { enum: ["RS256"] }, createdAt: { type: "number" }, signsFrom: { type: "number" }, retiredAt: { type: "number" }, current: { type: "boolean" },
  },
};
const name = { type: "string", minLength: 1, maxLength: 100, description: "What people are shown when the app asks to sign them in." };
const home = { type: "string", maxLength: 2000, description: "The app's home page, HTTPS. Empty to take it away." };

const common = { version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;

export const ssoAppCapabilities = {
  list: {
    ...common, id: "identity.ssoapp.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.ssoapp" }],
    description: "Lists the sign-in apps of the caller's organization for its administrators: the tools that sign the organization's members in with their workspace account over OpenID Connect, each with where it may return to, the details it may receive, whether it keeps a secret, its state, how many people allowed it and when it last signed someone in. Never a secret.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", required: ["apps", "issuer"], additionalProperties: false, properties: { apps: { type: "array", items: app }, issuer: { type: "string" } } },
  },
  create: {
    ...common, id: "identity.ssoapp.create", kind: "command", effect: "write", idempotent: false, oneTimeResult: true, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "identity.ssoapp", undo: "identity.ssoapp.remove" }],
    description: "Registers a tool of the company as a sign-in app of the caller's organization, so that it can sign the organization's members in with OpenID Connect. Answers the app with its client id and, for a confidential app, its client secret, shown only in this answer, and the issuer to configure in the tool. Only the organization's active members can sign in to it, and it receives only the details named here.",
    input: {
      type: "object", required: ["name", "redirectUris"], additionalProperties: false,
      properties: {
        name, uri: home, redirectUris: { ...uris("Where the app may come back to after signing in, at least one"), minItems: 1 },
        logoutUris: uris("Where the app may come back to after signing out"), claims,
        kind: { enum: ["confidential", "public"], description: "confidential (the default): a server that keeps the client secret. public: an app in a browser or on a device, which proves itself with PKCE alone." },
      },
    },
    output: issue,
  },
  update: {
    ...common, id: "identity.ssoapp.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.ssoapp" }],
    description: "Changes a sign-in app against the version it was read at: its name, home page, the addresses it may return to, the details it may receive, or disables and enables it. Narrowing the details holds at once for the user details endpoint; a disabled app signs nobody in and its tokens are refused. Answers the app.",
    input: {
      type: "object", required: ["id", "expectedVersion"], additionalProperties: false,
      properties: {
        id: { ...id, description: "The app's client id, as identity.ssoapp.list gives it." }, expectedVersion: { type: "integer", description: "The version the app was read at." },
        name, uri: home, redirectUris: { ...uris("Where the app may come back to after signing in"), minItems: 1 }, logoutUris: uris("Where the app may come back to after signing out"), claims,
        state: { enum: ["active", "disabled"], description: "disabled signs nobody in and refuses its tokens at once; active lets it sign people in again." },
      },
    },
    output: app,
  },
  rotate: {
    ...common, id: "identity.ssoapp.rotate", kind: "command", effect: "write", idempotent: false, oneTimeResult: true, requires: { scopes: ["write"] },
    acts: [{ act: "rotate", resource: "identity.ssoapp" }],
    description: "Gives a confidential sign-in app a new client secret and ends the one it had at once: change it in the tool as you rotate. Answers the new secret, shown only here.",
    input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { ...id, description: "The app's client id." } } },
    output: issue,
  },
  remove: {
    ...common, id: "identity.ssoapp.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "identity.ssoapp" }],
    description: "Removes a sign-in app from the organization: it signs nobody in again, its tokens stop working, and what people allowed it goes with it. Registering the tool again gives it a new client id.",
    input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { ...id, description: "The app's client id." } } },
    output: { type: "object", required: ["removed"], additionalProperties: false, properties: { removed: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;

// Not `administrative`: that would open them to MCP wherever an organization opens administration, and these are the deployment's.
const deployment = {
  ...common, administrative: false, channels: ["http", "cli"],
  leftOut: {
    mcp: "The keys that sign ID tokens are the deployment's, kept by its administrators on the page or the command line; no app or agent changes them.",
    automation: "The keys that sign ID tokens are the deployment's: a flow does not rotate them.",
  },
} as const;

export const signingKeyCapabilities = {
  list: {
    ...deployment, id: "identity.signingkey.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.signingkey" }],
    description: "Lists the keys the workspace signs ID tokens with, for the deployment's administrators: each key's id, when it was made, from when it signs, when a newer one took over and which signs now. Never a private key.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", required: ["keys"], additionalProperties: false, properties: { keys: { type: "array", items: signingKey } } },
  },
  rotate: {
    ...deployment, id: "identity.signingkey.rotate", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "rotate", resource: "identity.signingkey" }],
    description: "Makes a new key that signs ID tokens from now on, for the deployment's administrators. The previous keys stay published for the ID tokens they signed, unless withdraw is true, which takes them out of the published keys at once, for a key that may have leaked: tools then refuse what they signed. Answers the new key.",
    input: {
      type: "object", additionalProperties: false,
      properties: { withdraw: { type: "boolean", description: "Take the previous keys out of the published set at once. Use it when a key may have leaked." } },
    },
    output: signingKey,
  },
} satisfies Record<string, CapabilityDefinition>;

const event = (verb: string, description: string, more: Record<string, JsonSchema> = {}): EventDefinition => ({
  type: `identity.ssoapp.${verb}`, version: 1, resource: SSO_APP_RESOURCE, description,
  data: { type: "object", additionalProperties: false, required: ["app"], properties: { app: { ...id, description: "The sign-in app's client id." }, ...more } },
});

/** What happens to sign-in apps and signing keys. No event carries a secret, a hash or a key. */
export const signInServiceEvents = {
  created: event("created", "An administrator registered a tool as a sign-in app of the organization."),
  changed: event("changed", "An administrator changed a sign-in app: its name, addresses, the details it receives, or whether it is disabled.", {
    fields: { type: "array", items: { type: "string" }, description: "The names of what changed." },
  }),
  rotated: event("rotated", "A sign-in app was given a new client secret; the previous one stopped working."),
  removed: event("removed", "An administrator removed a sign-in app; it signs nobody in and its tokens stopped working."),
  keyRotated: {
    type: "identity.signingkey.rotated", version: 1, resource: "identity.signingkey",
    description: "A deployment's administrator made a new key for signing ID tokens, and perhaps withdrew the previous ones.",
    data: {
      type: "object", additionalProperties: false, required: ["kid", "withdrawn"],
      properties: { kid: { type: "string", description: "The new key's id." }, withdrawn: { type: "array", items: { type: "string" }, description: "The ids of the keys taken out of the published set." } },
    },
  },
} satisfies Record<string, EventDefinition>;
