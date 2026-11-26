import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Protected files in approved browsers (EN2; ENT-020 to ENT-028, decision 0044). A Team Drive, a folder or a file is
 * protected by an administrator or by the Team Drive's manager; its content then reaches only a browser of the person
 * that an approver approved for that place, with a fresh proof by the browser's key. Protection only adds a condition
 * to what sharing allows: who may read stays the sharing's answer, protection adds where from (AUTH-12).
 *
 * What page and server share: the protection's setting, the browser's key and its approvals, the proof a request
 * carries, the refusal and its reason, and the routes, capabilities and events. The server's ports are in
 * platform/server-core/src/browsers.ts and authorization.ts.
 */

/** What every way in that is not an approved browser answers for protected content (ENT-024). */
export const PROTECTED_REASON = "protected: open it in an approved browser";

/**
 * The header a request for protected content carries: a proof of possession after RFC 9449, a JWT the browser's key
 * signs over the method, the address, the time, a once-only id and a nonce the server gave.
 */
export const PROOF_HEADER = "workspace-proof";
/** The header a refusal or a nonce's answer carries with the nonce to sign next (RFC 9449, section 8). */
export const PROOF_NONCE_HEADER = "workspace-proof-nonce";
/** The proof's own type, as its JWT header names it. */
export const PROOF_TYPE = "dpop+jwt";

/** How long a bound credential lives at most: a proof, a DBSC cookie, an open connection without a new proof (ENT-050). */
export const BOUND_CREDENTIAL_MS = 5 * 60 * 1000;
/** How long a nonce the server gave may be signed. */
export const NONCE_MS = 5 * 60 * 1000;
/** How old a proof may be when it arrives, and how far ahead of the server's clock. */
export const PROOF_AGE_MS = 2 * 60 * 1000;
export const PROOF_SKEW_MS = 30 * 1000;
/** How recent a WebAuthn check must be for an export that asks for one each time (ENT-023). */
export const EXPORT_VERIFICATION_MS = 5 * 60 * 1000;

/** Who approves the browsers of a protected place: the organization's administrators, or also the Team Drive's managers. */
export const approverKinds = ["administrators", "managers"] as const;
export type Approvers = (typeof approverKinds)[number];

/**
 * A protection's setting (ENT-020). The numbers are published defaults an administrator changes: an approval lasts 90
 * days, the period Microsoft Entra recommends for remembering verification on a trusted device (ENT-021); WebAuthn is
 * asked again after 16 hours, Google Cloud's default for signing in again to sensitive services (ENT-023); exporting asks
 * for it every time.
 */
export interface ProtectionSetting {
  approvers: Approvers;
  /** Hours after a WebAuthn check that a key which is not hardware-bound must be verified again, 1 to 24. */
  reverifyHours: number;
  /** Whether each export asks for a WebAuthn check of its own. */
  exportVerify: boolean;
  /** Days an approval lasts, 1 to 365. */
  approvalDays: number;
}
export const DEFAULT_PROTECTION: ProtectionSetting = { approvers: "managers", reverifyHours: 16, exportVerify: true, approvalDays: 90 };

/** A place that is protected: a Team Drive, a folder or a file, with its setting and who set it. */
export interface ProtectedPlace extends ProtectionSetting {
  /** The resource's type, such as `drive.file`, and its id. */
  type: string;
  id: string;
  /** The place's name, where the caller may see it. */
  name?: string;
  /** What the place is: a Team Drive, a folder or a file, where the caller may see it. */
  kind?: string;
  /** The Team Drive the place is in, or is, where it is in one. */
  driveId?: string;
  by: string;
  at: number;
}

/** What content is wanted for: each is checked, and `export` may ask for a new WebAuthn check (ENT-022, ENT-023). */
export const contentUses = ["open", "download", "export", "collaborate", "preview"] as const;
export type ContentUse = (typeof contentUses)[number];

/**
 * A verified proof of a browser's key, as the request that carried it is told: the key's thumbprint (RFC 7638), whether
 * it is bound to hardware (DBSC), and when it was proved. Nothing else of the key leaves the identity module.
 */
export interface BrowserProof {
  key: string;
  hardware: boolean;
  provedAt: number;
}

/** One approval of a browser for a place. */
export interface BrowserApproval {
  id: string;
  workspace: string;
  /** The protected place, by its type and id. */
  place: { type: string; id: string };
  state: "pending" | "approved" | "declined" | "revoked";
  requestedAt: number;
  decidedBy?: string;
  decidedAt?: number;
  /** When an approval lapses (ENT-021). */
  expiresAt?: number;
}

/** A browser a person asked to have approved, as they and its approvers see it. */
export interface BrowserView {
  /** The key's thumbprint: the browser's id. */
  key: string;
  user: string;
  /** The person's name, for approvers. */
  userName?: string;
  /** What the browser said it is, such as Chrome, and its system, such as Windows. */
  name: string;
  system: string;
  /** Whether its key is bound to the TPM or the Secure Enclave (DBSC), or a WebCrypto key in the browser's storage. */
  hardware: boolean;
  createdAt: number;
  /** The last WebAuthn check with this key. */
  verifiedAt: number;
  /** The last proof with this key. */
  provedAt?: number;
  revokedAt?: number;
  /** This very browser: the request that asks carries its proof. */
  current?: boolean;
  approvals: BrowserApproval[];
}

/** Routes of the page's ceremonies: they need the browser's key and an authenticator, so no program calls them. */
export const browserRoutes = {
  /** A nonce to sign into the next proofs (GET). */
  nonce: "/workspace-api/browser/nonce",
  /** A WebAuthn challenge that carries the key's thumbprint, to tie the person to it (POST). */
  challenge: "/workspace-api/browser/challenge",
  /** Asks for this browser to be approved for protected places (POST). */
  request: "/workspace-api/browser/request",
  /** Verifies the person again with WebAuthn (POST, ENT-023). */
  verify: "/workspace-api/browser/verify",
  /** Revokes one of the person's browsers from another, after signing in again and WebAuthn (POST, ENT-026). */
  revoke: "/workspace-api/browser/revoke",
  /** This browser as the server knows it from the request's proof (GET). */
  current: "/workspace-api/browser/current",
  /** Device Bound Session Credentials (DBSC): registration and refresh, which the browser itself calls. */
  dbscRegistration: "/workspace-api/browser/dbsc/registration",
  dbscRefresh: "/workspace-api/browser/dbsc/refresh",
} as const;

/** What the page sends to have its browser approved: its key's public part, what it is, the places and the WebAuthn answer. */
export interface BrowserRequestBody {
  /** The public JWK of the key, as WebCrypto exports it; for DBSC, absent: the session's own key is used. */
  jwk?: JsonWebKeyLike;
  name: string;
  system: string;
  places: { type: string; id: string }[];
  /** A WebAuthn answer to the challenge: a new authenticator's attestation, or an assertion of a registered one. */
  attestation?: unknown;
  assertion?: unknown;
}
export interface JsonWebKeyLike { kty: string; crv?: string; x?: string; y?: string; [name: string]: unknown }

const placeSchema: JsonSchema = {
  type: "object", required: ["type", "id"], additionalProperties: false,
  properties: { type: { type: "string", description: "The resource's type, such as drive.file." }, id: { type: "string", minLength: 1, description: "The Team Drive's, folder's or file's id." } },
};
const settingProperties: Record<string, JsonSchema> = {
  approvers: { enum: [...approverKinds], description: "Who approves browsers: the organization's administrators, or also the Team Drive's managers." },
  reverifyHours: { type: "integer", minimum: 1, maximum: 24, description: "Hours after a WebAuthn check that a browser without a hardware-bound key must verify again. 16 by default." },
  exportVerify: { type: "boolean", description: "Whether every export asks for a WebAuthn check of its own. On by default." },
  approvalDays: { type: "integer", minimum: 1, maximum: 365, description: "Days an approval lasts. 90 by default." },
};
const protectedPlaceSchema: JsonSchema = {
  type: "object", required: ["type", "id", "approvers", "reverifyHours", "exportVerify", "approvalDays", "by", "at"],
  properties: {
    type: { type: "string", description: "The resource's type, such as drive.file." }, id: { type: "string" }, ...settingProperties, name: { type: "string" }, kind: { type: "string", description: "project for a Team Drive, folder, or the file's kind." },
    driveId: { type: "string", description: "The Team Drive it is in." }, by: { type: "string", description: "Who protected it." }, at: { type: "number" },
  },
};
const approvalSchema: JsonSchema = {
  type: "object", required: ["id", "workspace", "place", "state", "requestedAt"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, place: placeSchema, state: { enum: ["pending", "approved", "declined", "revoked"] },
    requestedAt: { type: "number" }, decidedBy: { type: "string" }, decidedAt: { type: "number" }, expiresAt: { type: "number", description: "When the approval lapses." },
  },
};
export const browserSchema: JsonSchema = {
  type: "object", required: ["key", "user", "name", "system", "hardware", "createdAt", "verifiedAt", "approvals"],
  properties: {
    key: { type: "string", description: "The key's thumbprint (RFC 7638), the browser's id." }, user: { type: "string" }, userName: { type: "string" },
    name: { type: "string", description: "The browser, such as Chrome." }, system: { type: "string", description: "Its system, such as Windows." },
    hardware: { type: "boolean", description: "Whether its key is bound to hardware (DBSC)." }, createdAt: { type: "number" },
    verifiedAt: { type: "number", description: "The last WebAuthn check." }, provedAt: { type: "number" }, revokedAt: { type: "number" },
    current: { type: "boolean", description: "Whether it is the browser that asks." }, approvals: { type: "array", items: approvalSchema },
  },
};

const people = { version: 1, execution: "inline", openWorld: false } as const;
/** Why an approver's work stays on the workspace's page: approving a browser vouches for a person's device. */
const approverLeftOut = {
  mcp: "Approving, declining and revoking browsers vouches for a person's device: it is done by a person on the workspace's page, never by an app or an agent.",
  automation: "Approving a browser vouches for a person's device, so no flow does it: an approver does, on the page, and it is audited.",
} as const;
const placeInput = { resource: placeSchema };

/** The capabilities of protection and approvals (EN2). Settings and approvals are the authorization module's; a person's own browsers are the identity module's. */
export const protectionCapabilities = {
  list: {
    ...people, module: "authorization", id: "authorization.protection.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: "authorization.protection" }],
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "Protection is read to manage it; a flow does not manage protection. A flow that reads a protected file is refused it with the reason." },
    description: "Lists the protected places the caller manages: for the organization's administrators every Team Drive, folder and file that is protected, for a Team Drive's manager those in their Drives. Each has its setting: who approves browsers, how often a person verifies again, whether exports ask for it, and how long an approval lasts.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", required: ["places"], properties: { places: { type: "array", items: protectedPlaceSchema } } },
  },
  set: {
    ...people, module: "authorization", id: "authorization.protection.set", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "manage_access", resource: "authorization.protection" }],
    channels: ["http", "cli"], requires: { scopes: ["write"] },
    leftOut: {
      mcp: "Protection keeps content away from programs and agents, so none of them turns it on or changes it: people do, on the page or the command line.",
      automation: "Protection keeps content away from flows, so no flow turns it on or changes it.",
    },
    description: "Protects a Team Drive, a folder or a file, or changes its protection (ENT-020): its content then opens only in a browser of the person that an approver approved for it, with a fresh proof of the browser's key. Who may read stays the sharing's answer. For the organization's administrators, and for a Team Drive's manager within their Drive. Answers the place with its setting.",
    input: { type: "object", required: ["resource"], additionalProperties: false, properties: { ...placeInput, ...settingProperties } },
    output: protectedPlaceSchema,
  },
  remove: {
    ...people, module: "authorization", id: "authorization.protection.remove", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "delete", resource: "authorization.protection" }],
    channels: ["http", "cli"], requires: { scopes: ["write"] },
    leftOut: {
      mcp: "Taking protection off would open content to programs and agents, so none of them does it: people do, on the page or the command line.",
      automation: "Taking protection off would open content to flows, so no flow does it.",
    },
    description: "Takes protection off a Team Drive, a folder or a file. Approvals for it lapse with it. For the organization's administrators, and for a Team Drive's manager within their Drive. Answers whether it was protected.",
    input: { type: "object", required: ["resource"], additionalProperties: false, properties: placeInput },
    output: { type: "object", required: ["removed"], properties: { removed: { type: "boolean" } } },
  },
  approvals: {
    ...people, module: "authorization", id: "authorization.approval.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: "authorization.approval" }],
    channels: ["http", "cli"], requires: { scopes: ["read"] }, leftOut: approverLeftOut,
    description: "Lists the browsers waiting for approval and the approved ones, for the places the caller approves for: an administrator's every protected place, a Team Drive manager's those in their Drives where managers approve (EAT-12). Each browser names its person, what it is, whether its key is hardware-bound, when it asked, and its approvals for those places only.",
    input: { type: "object", additionalProperties: false, properties: { state: { enum: ["pending", "approved"], description: "Only browsers with approvals in this state." } } },
    output: { type: "object", required: ["browsers"], properties: { browsers: { type: "array", items: browserSchema } } },
  },
  approve: {
    ...people, module: "authorization", id: "authorization.approval.approve", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "approve", resource: "authorization.approval", reaches: ["people"] }],
    channels: ["http", "cli"], requires: { scopes: ["write"] }, leftOut: approverLeftOut,
    description: "Approves a person's browser for protected places it asked for, for the protection's approval lifetime (90 days by default). Only places the caller approves for. Answers the browser as the caller sees it.",
    input: {
      type: "object", required: ["key", "user"], additionalProperties: false,
      properties: { key: { type: "string", description: "The browser's key thumbprint." }, user: { type: "string", description: "The person's id." }, places: { type: "array", items: placeSchema, description: "The places to approve it for; all it asked for that the caller approves for when absent." } },
    },
    output: browserSchema,
  },
  decline: {
    ...people, module: "authorization", id: "authorization.approval.decline", kind: "command", effect: "write", idempotent: true,
    acts: [{ act: "decline", resource: "authorization.approval" }],
    channels: ["http", "cli"], requires: { scopes: ["write"] }, leftOut: approverLeftOut,
    description: "Declines a person's request to have a browser approved for protected places. Only places the caller approves for. Answers the browser as the caller sees it.",
    input: {
      type: "object", required: ["key", "user"], additionalProperties: false,
      properties: { key: { type: "string" }, user: { type: "string" }, places: { type: "array", items: placeSchema, description: "The places to decline; all pending ones the caller approves for when absent." } },
    },
    output: browserSchema,
  },
  revoke: {
    ...people, module: "authorization", id: "authorization.approval.revoke", kind: "command", effect: "destructive", idempotent: true,
    acts: [{ act: "revoke", resource: "authorization.approval" }],
    channels: ["http", "cli"], requires: { scopes: ["write"] }, leftOut: approverLeftOut,
    description: "Revokes a person's browser (ENT-026). An organization's administrator revokes the browser altogether: every approval and bound credential of its key ends and its collaboration connections close within five seconds. A Team Drive's manager revokes only its approvals for places in their Drives; the browser keeps its approvals for other places (EAT-12). Answers the browser as the caller sees it.",
    input: { type: "object", required: ["key", "user"], additionalProperties: false, properties: { key: { type: "string" }, user: { type: "string" } } },
    output: browserSchema,
  },
  browsers: {
    ...people, module: "identity", id: "identity.browser.list", kind: "query", effect: "none", idempotent: true,
    acts: [{ act: "read", resource: "identity.browser" }],
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "A person's browsers are theirs to look after on the account's security page; a flow has no use for them." },
    description: "Lists the caller's own browsers that asked to open protected files: what each is, whether its key is hardware-bound, when it was last verified, whether it is the browser that asks, and its approvals with when each lapses. Names no key material.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", required: ["browsers"], properties: { browsers: { type: "array", items: browserSchema } } },
  },
} satisfies Record<string, CapabilityDefinition>;

/** The type of the resource a browser's key is, in events and the audit. */
export const BROWSER_RESOURCE = "identity.browser";

const browserEvent = (verb: string, description: string, more: Record<string, JsonSchema> = {}): EventDefinition => ({
  type: `identity.browser.${verb}`, version: 1, resource: BROWSER_RESOURCE, description,
  data: {
    type: "object", additionalProperties: false, required: ["key", "user"],
    properties: { key: { type: "string", description: "The browser key's thumbprint." }, user: { type: "string", description: "The person's id." }, ...more },
  },
});
const places: JsonSchema = { type: "array", items: placeSchema, description: "The protected places concerned." };

/** What happens to a browser's approvals (ENT-027). No event carries key material, a proof or a WebAuthn answer. */
export const browserEvents = {
  requested: browserEvent("requested", "A person asked for a browser to be approved for protected places, after a WebAuthn check tied them to its key.", { places, hardware: { type: "boolean" } }),
  approved: browserEvent("approved", "An approver approved a person's browser for protected places.", { places, expiresAt: { type: "number" } }),
  declined: browserEvent("declined", "An approver declined a person's request to have a browser approved.", { places }),
  revoked: browserEvent("revoked", "A browser's approvals were revoked: by its person from another browser, or by an administrator or a Team Drive's manager.", {
    places, whole: { type: "boolean", description: "The whole browser, every approval and bound credential, rather than some places." },
  }),
} satisfies Record<string, EventDefinition>;

/** What the protection of a place did, for the authorization module's event. */
export const protectionEvent: EventDefinition = {
  type: "authorization.protection.changed", version: 1, description: "A Team Drive, a folder or a file was protected, its protection changed, or protection was taken off it.",
  data: {
    type: "object", additionalProperties: false, required: ["type", "resource", "protected"],
    properties: { type: { type: "string" }, resource: { type: "string" }, protected: { type: "boolean", description: "Whether the place is protected now." } },
  },
};

/** The audit's names for what reaches protected content and what is refused it (ENT-015, ENT-027). */
export const PROTECTED_OPENED = "authorization.protected.open";
export const PROTECTED_REFUSED = "authorization.protected.refuse";

/** The detail a refusal of protected content carries, so that the page can offer to request approval. */
export interface ProtectedRefusal {
  protected: true;
  /** The protected places the content is under, nearest first. */
  places: { type: string; id: string }[];
  /** What is missing: an approved browser, a fresh proof, a new WebAuthn check, or another way in than a browser. */
  need: "browser" | "approval" | "proof" | "verification";
}

/** The RFC 7638 thumbprint input of an EC P-256 key: its required members in lexical order. */
export const thumbprintInput = (jwk: JsonWebKeyLike) => JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
