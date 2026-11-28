import { API } from "./api.ts";
import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import type { WorkspaceRole } from "./organization.ts";

/*
 * Accounts of the workspace's own (K7, decision 0059; ACC-001 to ACC-008): passkeys first, a password as the other
 * way with a one-time code as its second step, accounts made from links, recovery, and binding to a company's
 * provider. The page and the server meet here.
 *
 * Nothing here carries a password, a code, a recovery code, a link's token or a private key back out of the server,
 * but the three answers that make one and show it once: the second step's key, the recovery codes and a link.
 */

/** The way of signing in, in a session's `methods`, that stands for the workspace's own accounts. It has no `start`. */
export const OWN_ACCOUNTS = "account";

const ACCOUNT = `${API}/account`;

export const accountRoutes = {
  /** POST `{}`: a passkey's challenge to sign in with, as `PasskeyRequest`. No address is asked: the passkey names its account. */
  passkeyOptions: `${ACCOUNT}/sign-in/passkey/options`,
  /** POST `{ credential }` (`PasskeyAssertion`): signs in. Answers an `AccountStep`. */
  passkey: `${ACCOUNT}/sign-in/passkey`,
  /** POST `{ email, password }`: signs in, or asks for the code. Answers an `AccountStep`. */
  password: `${ACCOUNT}/sign-in/password`,
  /** POST `{ ticket, code }`: the second step, with a code from the authenticator or a recovery code. Answers an `AccountStep`. */
  code: `${ACCOUNT}/sign-in/code`,
  /** POST `{ email }`: sends a recovery link where the workspace can send mail. Answers 202 alike for every address. */
  recover: `${ACCOUNT}/recover`,
  /** POST `{ token }`: what a link is, without using it, as a `LinkSummary`. */
  link: `${ACCOUNT}/link`,
  /** POST `{ token }`: signs in with a recovery link, which is then used. Answers an `AccountStep`. */
  linkSignIn: `${ACCOUNT}/link/sign-in`,
  /** POST `{ token?, name? }`: a passkey's creation options, for a new account by its link or, signed in, for one's own. */
  passkeyCreation: `${ACCOUNT}/passkey/options`,
  /** POST `{ token, name, password }` or `{ token, name, credential }`: makes the account a link is for, and signs it in. */
  create: `${ACCOUNT}/create`,
  /** POST `{ token }`: someone signed in joins the organization an invitation link is from. Answers `{ workspace }`. */
  join: `${ACCOUNT}/join`,
  /** POST `{ name, credential }`: adds a passkey to the account signed in. */
  passkeys: `${ACCOUNT}/passkeys`,
  /** PUT `{ password, current?, reset? }`: chooses or changes the account's password; `current` when it has one, or the `reset` ticket a recovery link gave. */
  setPassword: `${ACCOUNT}/password`,
  /** POST `{}`: starts the second step, answering its key once as `SecondStepSetup`; PUT `{ code }` confirms it and answers `{ recoveryCodes }` once. */
  secondStep: `${ACCOUNT}/second-step`,
} as const;

/**
 * The answer of a step of signing in. `done`: a session was started; after a recovery link it carries `reset`, a
 * ticket that lets the person choose a new password once without the old one. `code`: the second step is asked, with
 * its ticket.
 */
/** Only an account just created from an invitation receives the joined organization for its short welcome. */
export type AccountStep = { step: "done"; reset?: string; joinedWorkspace?: string } | { step: "code"; ticket: string };

/** Why signing in with the account's own ways is refused, beside a wrong password, which says nothing more. */
export type AccountRefusal =
  /** Too many attempts: wait `retryAfter` seconds. The same whether or not the account exists. */
  | "slow-down"
  /** The account is bound to the company's provider, and its organization signs its members in there. */
  | "provider";

/** Why a password is not taken. */
export type PasswordProblem = "short" | "long" | "common" | "personal";
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/** An error answer of these routes. `provider` names the provider to sign in with instead. */
export interface AccountError {
  message: string;
  reason?: AccountRefusal | PasswordProblem | "wrong" | "used" | "exists";
  provider?: string;
}

/** What a link is for, before it is used. */
export type LinkSummary =
  | { kind: "invitation"; email: string; workspaceName: string; invitedByName: string; role: WorkspaceRole; accountExists: boolean }
  | { kind: "setup"; email: string; accountExists: boolean }
  | { kind: "recovery"; name: string };

/** The second step's key, shown once: as text to type, and as an address an authenticator app opens. */
export interface SecondStepSetup { secret: string; uri: string }

/* ---- WebAuthn, as JSON: binary values are base64url ---- */

export interface PasskeyRequest {
  challenge: string;
  rpId: string;
  timeout: number;
  userVerification: "required";
  allowCredentials: { type: "public-key"; id: string }[];
}
export interface PasskeyCreation {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  authenticatorSelection: { residentKey: "required"; requireResidentKey: true; userVerification: "required" };
  attestation: "none";
  excludeCredentials: { type: "public-key"; id: string }[];
  timeout: number;
}
/** A passkey's answer to `navigator.credentials.create`. */
export interface PasskeyAttestation {
  id: string;
  type: "public-key";
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
}
/** A passkey's answer to `navigator.credentials.get`. */
export interface PasskeyAssertion {
  id: string;
  type: "public-key";
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

/* ---- what a person sees of their own ways in ---- */

export interface PasskeyEntry { id: string; name: string; createdAt: number; usedAt?: number }
export interface WaysIn {
  email: string;
  passkeys: PasskeyEntry[];
  password: { changedAt: number } | null;
  secondStep: { since: number; recoveryCodesLeft: number } | null;
  /** The company's provider this account is bound to, by name, when it is. */
  boundTo?: string;
}

/** The link an administrator issues once. */
export interface RecoveryLink { link: string; expiresAt: number }

const none: JsonSchema & { type: "object" } = { type: "object", additionalProperties: false, properties: {} };
const id: JsonSchema = { type: "string", minLength: 1, maxLength: 1024, description: "The passkey's id, as identity.account.get gives it." };
const passkey: JsonSchema = {
  type: "object", required: ["id", "name", "createdAt"], additionalProperties: false,
  properties: { id: { type: "string" }, name: { type: "string" }, createdAt: { type: "number" }, usedAt: { type: "number" } },
};
const waysIn: JsonSchema = {
  type: "object", required: ["email", "passkeys", "password", "secondStep"], additionalProperties: false,
  properties: {
    email: { type: "string", description: "The address the account signs in with." },
    passkeys: { type: "array", items: passkey },
    password: { type: ["object", "null"], description: "When the password was last chosen; null without one.", properties: { changedAt: { type: "number" } } },
    secondStep: { type: ["object", "null"], description: "Since when the second step is on and how many recovery codes are left; null when off.", properties: { since: { type: "number" }, recoveryCodesLeft: { type: "integer" } } },
    boundTo: { type: "string", description: "The company's provider the account is bound to." },
  },
};

/**
 * A person's own ways in are the person's, on the workspace's own page. A program acting for them could lock them out
 * or keep a way in for itself; a flow runs without them.
 */
const ownWays = {
  mcp: "A person's ways of signing in are changed only by that person on the workspace's own page, never by an app or agent acting for them.",
  cli: "A person's ways of signing in are changed only on the workspace's own page; the command line acts through an app's grant.",
  automation: "A flow runs without the person, and a person's ways of signing in are changed only by that person on the page.",
} as const;
const own = { version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http"], leftOut: ownWays } as const;

export const accountCapabilities = {
  get: {
    ...own, id: "identity.account.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.account" }],
    description: "The caller's own ways of signing in to an account of the workspace's own: its address, its passkeys by name, whether it has a password, whether the second step is on and how many recovery codes are left. Never a password, a key or a code.",
    input: none, output: waysIn,
  },
  renamePasskey: {
    ...own, id: "identity.passkey.rename", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.credential" }],
    description: "Renames one of the caller's passkeys, so that the person can tell their devices apart. Answers the caller's ways of signing in as identity.account.get does.",
    input: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id, name: { type: "string", minLength: 1, maxLength: 100, description: "The passkey's new name, such as Ada's phone." } } },
    output: waysIn,
  },
  removePasskey: {
    ...own, id: "identity.passkey.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "identity.credential" }],
    description: "Removes one of the caller's passkeys: it no longer signs in. The last way in, a passkey or a password, cannot be removed. Answers the caller's ways of signing in.",
    input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
    output: waysIn,
  },
  removePassword: {
    ...own, id: "identity.password.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "identity.credential" }],
    description: "Removes the caller's password, and with it the second step, which only a password needs: the account signs in with its passkeys alone. Refused when it has none. Answers the caller's ways of signing in.",
    input: none, output: waysIn,
  },
  disableSecondStep: {
    ...own, id: "identity.secondstep.disable", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "disable", resource: "identity.credential" }],
    description: "Turns the second step off for the caller's password and forgets its key and recovery codes. Answers the caller's ways of signing in.",
    input: none, output: waysIn,
  },
  recoveryLink: {
    version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, oneTimeResult: true,
    id: "identity.account.recoverylink", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "issue_recovery_link", resource: "identity.account" }],
    description: "Issues a link that signs a member of the caller's organization in once, for someone who lost their passkey or password where the workspace cannot send mail. The link is shown in this answer only, works once and ends after the deployment's administratorLinkHours; issuing and using it are in the audit log. An organization's administrator may issue one for a member of theirs who belongs to no other organization and is not a deployment administrator; an owner only by an owner.",
    input: { type: "object", required: ["userId"], additionalProperties: false, properties: { userId: { type: "string", minLength: 1, description: "The member's user id, as organization.member.list gives it." } } },
    output: { type: "object", required: ["link", "expiresAt"], additionalProperties: false, properties: { link: { type: "string", description: "The address to give the person, shown only here." }, expiresAt: { type: "number" } } },
    channels: ["http"],
    leftOut: {
      mcp: "A recovery link signs someone in. It is issued by an administrator on the workspace's own page, never by an app or agent.",
      cli: "A recovery link signs someone in. It is issued on the workspace's own page; the last owner recovers on the server's machine with its own command.",
      automation: "A recovery link signs someone in, so no flow issues one: an administrator does, on the page, and it is audited.",
    },
  },
} satisfies Record<string, CapabilityDefinition>;

/** The type of the resource an account is, in events and the audit. */
export const ACCOUNT_RESOURCE = "identity.account";

const event = (verb: string, description: string, more: Record<string, JsonSchema> = {}): EventDefinition => ({
  type: `identity.account.${verb}`, version: 1, resource: ACCOUNT_RESOURCE, description,
  data: { type: "object", additionalProperties: false, required: ["account"], properties: { account: { type: "string", description: "The account's user id." }, ...more } },
});

/** What happens to an account of the workspace's own. No event carries a password, a code, a key or a token. */
export const accountEvents = {
  created: event("created", "Someone made an account of the workspace's own from a link of the organization.", {
    way: { enum: ["passkey", "password"], description: "How the account signs in." },
  }),
  changed: event("changed", "A person changed their own ways of signing in: a passkey, their password or the second step.", {
    change: { enum: ["passkey.added", "passkey.renamed", "passkey.removed", "password.set", "password.removed", "secondstep.enabled", "secondstep.disabled"], description: "What changed." },
  }),
  bound: event("bound", "An account of the workspace's own was bound to the company's provider at its first sign-in there, by the organization's rule.", {
    issuer: { type: "string", description: "The provider's issuer." },
  }),
  recovered: event("recovered", "Someone signed in with a recovery link: from mail, from an administrator, or from the server's machine.", {
    by: { enum: ["mail", "administrator", "machine"], description: "Where the link came from." },
  }),
} satisfies Record<string, EventDefinition>;
