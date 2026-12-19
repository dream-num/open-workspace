import type { AuthorizationDetail, GrantDuration, TrustDuration } from "./grant.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { organizationAgentProfileSchema, type OrganizationAgentProfile } from "./agent-face.ts";

/*
 * Service accounts (decision 0056; AGF-031): an organization's own caller, for a program that works for the
 * organization and for no person. Its administrators create it with a name, what it is for and who answers for it.
 * It is a principal of the kind `service`, belongs to that one organization, takes no member's seat, cannot sign in
 * to the page, and has only what it is given by name: grants on resources, and the scopes read and write.
 * `administer` counts only where an administrator gave it and the organization opened administration to programs.
 *
 * It signs in with the OAuth client credentials grant, by a secret or by a key whose public half is registered.
 * A secret appears once, in the answer that creates or rotates it; the workspace keeps its hash. Nothing here
 * carries a secret but `IssuedCredential`, which only those two answers hold.
 */

/** The type of the resource a service account is, in events and the audit. */
export const SERVICE_ACCOUNT_RESOURCE = "identity.serviceaccount";

/** What a service account may be given. `administer` is held back until the organization opens administration to programs. */
export const serviceScopes = ["read", "write", "administer"] as const;
export type ServiceScope = (typeof serviceScopes)[number];

/** The signature algorithms a registered key may use: EdDSA with Ed25519, and ECDSA with P-256 (RFC 7518). */
export const serviceKeyAlgorithms = ["EdDSA", "ES256"] as const;
export type ServiceKeyAlgorithm = (typeof serviceKeyAlgorithms)[number];

/** How a client proves itself with a key: a signed assertion (RFC 7523). */
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** A credential as it is listed: never the secret, and of a key only its public half's algorithm. */
export interface ServiceCredential {
  id: string;
  kind: "secret" | "key";
  algorithm?: ServiceKeyAlgorithm;
  createdAt: number;
  /** Set when a newer credential replaced it: it is good until then and no longer. */
  expiresAt?: number;
  usedAt?: number;
}

/** A credential in the one answer that makes it. `secret` is shown here and nowhere again. */
export interface IssuedCredential extends ServiceCredential {
  secret?: string;
}

export interface ServiceAccount {
  departmentId?: string;
  agentProfile?: OrganizationAgentProfile;
  /** Its id, which is also the `client_id` it signs in with and the subject a grant names it by (`{ kind: "user", id }`). */
  id: string;
  name: string;
  /** What it is for, in its administrators' words. */
  purpose: string;
  /** The member who answers for it. */
  responsible: { id: string; name: string };
  /** The scopes it was given. */
  scopes: ServiceScope[];
  /** Whether `administer`, when given, counts now: only while the organization opens administration to programs. */
  administers: boolean;
  /** A disabled account keeps its grants and is refused every call. */
  state: "active" | "disabled";
  /** Changes save against this. */
  version: number;
  createdAt: number;
  /** When it last called. */
  usedAt?: number;
  /** Its credentials that are still good, newest first. */
  credentials: ServiceCredential[];
}

/** The answer that creates an account or rotates its credential. */
export interface ServiceAccountIssue {
  account: ServiceAccount;
  credential: IssuedCredential;
  /** Where the program asks for a token with the credential. */
  tokenEndpoint: string;
  /** For a rotation: until when the credentials it replaced still work. */
  previousValidUntil?: number;
}

const text = (description: string, maxLength = 200): JsonSchema => ({ type: "string", minLength: 1, maxLength, description });
const id = { type: "string", minLength: 1 };
const scopes: JsonSchema = {
  type: "array", uniqueItems: true, items: { type: "string", enum: [...serviceScopes] },
  description: "What it may do at all: read, write, and administer. administer counts only while the organization opens administration to programs.",
};
const publicKey: JsonSchema = {
  type: "object", description: "The public half of a key the program keeps, as a JSON Web Key: an Ed25519 key (kty OKP, crv Ed25519) or a P-256 key (kty EC, crv P-256). Given instead of asking for a secret. A private key is refused.",
};
const credential: JsonSchema = {
  type: "object", required: ["id", "kind", "createdAt"], additionalProperties: false,
  properties: {
    id, kind: { enum: ["secret", "key"] }, algorithm: { enum: [...serviceKeyAlgorithms] }, createdAt: { type: "number" },
    expiresAt: { type: "number", description: "Until when a replaced credential still works." }, usedAt: { type: "number" },
  },
};
const issued: JsonSchema = {
  ...credential,
  properties: { ...(credential.properties as Record<string, JsonSchema>), secret: { type: "string", description: "The secret, shown in this answer and never again. The workspace keeps only its hash." } },
};
const account: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "name", "purpose", "responsible", "scopes", "administers", "state", "version", "createdAt", "credentials"],
  properties: {
    id, departmentId: id, name: { type: "string" }, purpose: { type: "string" }, agentProfile: organizationAgentProfileSchema,
    responsible: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id, name: { type: "string" } } },
    scopes: { type: "array", items: { type: "string", enum: [...serviceScopes] } }, administers: { type: "boolean" },
    state: { enum: ["active", "disabled"] }, version: { type: "integer" }, createdAt: { type: "number" }, usedAt: { type: "number" },
    credentials: { type: "array", items: credential },
  },
};
const issue: JsonSchema = {
  type: "object", required: ["account", "credential", "tokenEndpoint"], additionalProperties: false,
  properties: {
    account, credential: issued, tokenEndpoint: { type: "string" },
    previousValidUntil: { type: "number", description: "Until when the credentials this one replaced still work." },
  },
};

const common = { version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut } as const;

/** A service's business configuration. Credentials, caller privileges and personal agents are separate. */
export const SHARED_AGENT = "identity.sharedagent";
export interface SharedAgent {
  id: string;
  name: string;
  purpose: string;
  state: ServiceAccount["state"];
  version: number;
  departmentId?: string;
  departmentName?: string;
  responsible: { id: string; name: string; active: boolean };
  maintainers?: { id: string; name: string }[];
  /** A personal maintenance assignment, independent of the caller's wider administrative scope. */
  isMaintainer?: true;
  agentProfile?: OrganizationAgentProfile;
  canManage: boolean;
  canDisable: boolean;
  usedAt?: number;
}
export interface SharedAgents {
  organization: boolean;
  departments: { id: string; name: string }[];
  accounts: SharedAgent[];
}
export interface SharedAgentUpdate {
  id: string;
  expectedVersion: number;
  name?: string;
  purpose?: string;
  agentProfile?: OrganizationAgentProfile;
  responsible?: string;
  state?: ServiceAccount["state"];
  addMaintainer?: string;
  removeMaintainer?: string;
}
const named: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name"], properties: { id, name: { type: "string" } },
};
const sharedAccount: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "name", "purpose", "state", "version", "responsible", "canManage", "canDisable"],
  properties: {
    id, name: { type: "string" }, purpose: { type: "string" }, state: { enum: ["active", "disabled"] },
    version: { type: "integer" }, departmentId: id, departmentName: { type: "string" }, usedAt: { type: "number" },
    responsible: { type: "object", additionalProperties: false, required: ["id", "name", "active"],
      properties: { id, name: { type: "string" }, active: { type: "boolean" } } },
    maintainers: { type: "array", items: named }, agentProfile: organizationAgentProfileSchema,
    isMaintainer: { enum: [true] },
    canManage: { type: "boolean" }, canDisable: { type: "boolean" },
  },
};
const shared = {
  version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli"],
  leftOut: { automation: "Only a signed-in person can maintain a shared agent. A flow cannot act as its maintainer." },
} as const;
const profile = { name: text("Display name.", 100), purpose: text("What it is for.", 500), agentProfile: organizationAgentProfileSchema };
export const sharedAgentCapabilities = {
  list: {
    ...shared, id: "identity.sharedagent.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: SHARED_AGENT }],
    description: "Lists only the organization and department agents this person maintains and the units in which they can create one. Never returns credentials.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", additionalProperties: false, required: ["accounts", "organization", "departments"],
      properties: { accounts: { type: "array", items: sharedAccount }, organization: { type: "boolean" }, departments: { type: "array", items: named } } },
  },
  create: {
    ...shared, id: "identity.sharedagent.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: SHARED_AGENT }],
    description: "Creates a shared agent and its service identity in an authorized department or the organization. Issues no credentials and grants no resource access.",
    input: { type: "object", additionalProperties: false, required: ["name", "purpose", "responsible"],
      properties: { ...profile, responsible: id, departmentId: id } },
    output: named,
  },
  update: {
    ...shared, id: "identity.sharedagent.update", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: SHARED_AGENT, target: "id" }],
    description: "Saves a shared profile or performs one maintainer, handover or state change. No credentials, personal settings or service privileges are accepted.",
    input: { type: "object", additionalProperties: false, required: ["id", "expectedVersion"], properties: {
      ...profile, id, expectedVersion: { type: "integer", minimum: 1 }, responsible: id, addMaintainer: id, removeMaintainer: id,
      state: { enum: ["active", "disabled"] },
    } },
    output: named,
  },
} satisfies Record<string, CapabilityDefinition>;

export const serviceAccountCapabilities = {
  list: {
    ...common, id: "identity.serviceaccount.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.serviceaccount" }],
    description: "Lists the service accounts of the caller's organization for its administrators: name, purpose, who answers for it, scopes, state, its credentials without any secret, and when it last called. What it was given a role on is authorization.grant.list's to say.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", required: ["accounts"], additionalProperties: false, properties: { accounts: { type: "array", items: account } } },
  },
  create: {
    ...common, id: "identity.serviceaccount.create", kind: "command", effect: "write", idempotent: false, oneTimeResult: true, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "identity.serviceaccount" }],
    description: "Creates a service account in the caller's organization, for a program that works for the organization and for no person. Answers the account and its first credential: a secret shown only in this answer, or the registered key. The account reaches nothing until it is given a role on a resource by name.",
    input: {
      type: "object", required: ["name", "purpose", "responsible"], additionalProperties: false,
      properties: {
        name: text("What administrators and the audit call it, such as Invoices import.", 100), purpose: text("What it is for.", 500),
        responsible: { ...id, description: "The id of the member who answers for it." }, scopes, publicKey,
      },
    },
    output: issue,
  },
  update: {
    ...common, id: "identity.serviceaccount.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.serviceaccount" }],
    description: "Changes a service account's name, purpose, organization agent profile, responsible member, scopes or enabled state against its observed version. A disabled account is refused at its next call and keeps its grants. Returns the account.",
    input: {
      type: "object", required: ["id", "expectedVersion"], additionalProperties: false,
      properties: {
        id: { ...id, description: "The account, as identity.serviceaccount.list gives it." }, expectedVersion: { type: "integer", description: "The version the account was read at." },
        name: text("Its new name.", 100), purpose: text("What it is for.", 500), responsible: { ...id, description: "The id of the member who answers for it." },
        agentProfile: { anyOf: [organizationAgentProfileSchema, { type: "null" }], description: "The organization agent's appearance, writing style and optional company home space. Null removes the profile." },
        scopes, state: { enum: ["active", "disabled"], description: "disabled refuses every call at once; active lets it call again." },
      },
    },
    output: account,
  },
  rotate: {
    ...common, id: "identity.serviceaccount.rotate", kind: "command", effect: "write", idempotent: false, oneTimeResult: true, requires: { scopes: ["write"] },
    acts: [{ act: "rotate", resource: "identity.serviceaccount" }],
    description: "Gives a service account a new credential and sets an end to the ones it had: they keep working for the overlap, which is bounded by the organization's setting, and stop then. Answers the new credential, its secret shown only here, and until when the previous ones work.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { ...id, description: "The account, as identity.serviceaccount.list gives it." },
        overlapSeconds: { type: "integer", minimum: 0, description: "How long the previous credentials keep working, in seconds. At most the organization's setting, which is also the default; 0 ends them at once." },
        publicKey,
      },
    },
    output: issue,
  },
  revoke: {
    ...common, id: "identity.serviceaccount.revoke", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: "identity.serviceaccount" }],
    description: "Revokes a service account's credentials at once: the one named, or all of them. Every token made with a revoked credential stops working at the next call. The account and its grants stay; rotate gives it a credential again.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { ...id, description: "The account, as identity.serviceaccount.list gives it." },
        credential: { ...id, description: "One credential, by its id. Left out: every credential of the account." },
      },
    },
    output: { type: "object", required: ["revoked"], additionalProperties: false, properties: { revoked: { type: "integer", description: "How many credentials were revoked." } } },
  },
} satisfies Record<string, CapabilityDefinition>;

const event = (verb: string, description: string, more: Record<string, JsonSchema> = {}): EventDefinition => ({
  type: `identity.serviceaccount.${verb}`, version: 1, resource: SERVICE_ACCOUNT_RESOURCE, description,
  data: { type: "object", additionalProperties: false, required: ["account"], properties: { account: { ...id, description: "The service account's id." }, ...more } },
});

/** What happens to a service account. No event carries a secret, a hash or a key. */
export const serviceAccountEvents = {
  created: event("created", "An administrator created a service account in the organization.", { credential: { ...id, description: "The id of its first credential." } }),
  changed: event("changed", "An administrator changed a service account: its name, purpose, who answers for it, its scopes or whether it is disabled.", {
    fields: { type: "array", items: { type: "string" }, description: "The names of what changed." },
  }),
  rotated: event("rotated", "A service account was given a new credential; the previous ones end when the overlap does.", {
    credential: { ...id, description: "The id of the new credential." }, previousValidUntil: { type: "number", description: "Until when the previous credentials work." },
  }),
  revoked: event("revoked", "An administrator revoked credentials of a service account; tokens made with them stopped working.", {
    credentials: { type: "array", items: { type: "string" }, description: "The ids of the credentials revoked." },
  }),
} satisfies Record<string, EventDefinition>;

/**
 * What the page is told of an app's request before the person answers it (AGF-030): the account that is signed in,
 * the organization the grant would be for, and the person's other organizations to choose from.
 */
export interface ConsentRequestView {
  /** Each requested item with the durations offered by the organization and the initial choice. */
  items?: {
    detail: AuthorizationDetail;
    /** Display name resolved in the selected organization when visible to the person answering. */
    resourceName?: string;
    confirm: boolean;
    choices: readonly GrantDuration[];
    duration: GrantDuration;
  }[];
  /**
   * Set for a request for scopes alone, which names no item: approved, it is given one item for everything its scopes
   * allow (`scopeWideDetail` in grant.ts), for one of these durations. The page shows it as a box of its own, ticked,
   * with how wide it is; unticked, the app is connected with no item. Absent for a request that names its items and
   * for a sign-in.
   */
  everything?: { choices: readonly GrantDuration[]; duration: GrantDuration };
  /**
   * Set only for a device sign-in, a program in a terminal (RFC 8628): the person may trust this terminal for one of
   * these durations, `duration` offered first. The box starts empty. Absent for an app that signs in in a browser.
   */
  trust?: { choices: readonly TrustDuration[]; duration: TrustDuration };
  app: { id: string; name: string; uri?: string };
  /** The organization the grant would be for. */
  workspace: { id: string; name: string };
  /** The organizations the person may give the grant in instead. */
  workspaces: { id: string; name: string }[];
  /** The account that is signed in. `id` goes back with the answer, so that an answer is for the account it was shown for. */
  person: { id: string; name: string; email?: string };
  scopes: string[];
  refusal?: string;
  /**
   * Set for a tool an administrator registered as a sign-in app (K8): it asks to sign the person in and receive the
   * details in `scopes`, in the one organization it is registered for, which `workspaces` alone holds.
   */
  signIn?: boolean;
  /** The person allowed this already: the page answers for them unless the tool asked to be asked again. */
  granted?: boolean;
  /** The tool asks for a sign-in more recent than the session's: the page signs the person out and back in to this request. */
  reauthenticate?: boolean;
}
