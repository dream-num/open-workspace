import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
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
  /**
   * POST `{ code }`: for a session that owes its organization the second step its account already has (BP18), a code
   * from the authenticator or a recovery code. The session counts from then on. POST `{ securityKey: true }` to
   * `passkeyCreation` asks for a key that is carried rather than synced.
   */
  presentSecondStep: `${ACCOUNT}/second-step/present`,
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
  /** The organization requires a second step or a security key the account already has: sign in again and present it (BP18). */
  | "sign-in-again"
  /** The account is bound to the company's provider, and its organization signs its members in there. */
  | "provider";

/** Why a password is not taken. */
/** `short` and `long` are against the organization's policy (BP18); `reused`, a password the person used before where the policy refuses that. */
export type PasswordProblem = "short" | "long" | "common" | "personal" | "reused";
/** The fewest and most characters a password may have under any policy: Google's least, 8, and the workspace's most. */
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

/** An error answer of these routes. `provider` names the provider to sign in with instead. */
export interface AccountError {
  message: string;
  reason?: AccountRefusal | PasswordProblem | "wrong" | "used" | "exists";
  provider?: string;
}

/**
 * Signed in, and the organization the session works in requires more before the session counts (BP18, ADP-010 and
 * ADP-011). The session reaches nothing until then but the steps that enroll what is required, and signing out.
 */
export interface SignInOwed {
  /** `second-step`: a code from an authenticator app, or a passkey. `security-key`: a passkey that cannot be synced. */
  /** `password-change`: the organization's password policy asks for a new password, expired or too short or long (BP18). */
  requirement: "second-step" | "security-key" | "password-change";
  /** Who is signed in, to show them. */
  name: string;
  email?: string;
  /** The organization that requires it. */
  organization: string;
  /**
   * What the person does next. `present`: the account has a second step this session has not given, and a code from
   * the authenticator, or a recovery code, is asked for. `enroll`: the account has nothing stronger than what the
   * session gave, and sets up what is required. `sign-in`: the account has a passkey or security key the session did
   * not use; the person signs in again with it, so that a password alone never adds a way in beside a stronger one.
   */
  next: "present" | "enroll" | "sign-in" | "change";
  /** Why a password change is asked: `expired`, or `policy` for one whose length the organization no longer allows. */
  because?: "expired" | "policy";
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
  /** `authenticatorAttachment` is `cross-platform` when a security key is asked for (BP18): a key that is carried, not one a device syncs. */
  authenticatorSelection: { residentKey: "required"; requireResidentKey: true; userVerification: "required"; authenticatorAttachment?: "cross-platform" };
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
  passkeyRemoved: event("passkey.removed", "An administrator removed a member's passkey, for one that was lost: it no longer signs in, and the member was signed out.", {
    passkey: { type: "string", description: "The passkey's id." },
  }),
  secondStepReset: event("secondstep.reset", "An administrator took a member's second step off, for someone who lost their authenticator and their recovery codes: the member's sessions ended, and they set a second step up again where their organization requires one."),
} satisfies Record<string, EventDefinition>;

const memberInput = { userId: { type: "string", minLength: 1, description: "The member's user id, as organization.member.list gives it." } } as const;
/**
 * A member's passkeys, for an administrator (BP18, ADP-011): to see who has a security key before requiring one, and
 * to remove one that was lost, so that its member can add another where a security key is required.
 */
export const memberPasskeys = {
  list: {
    version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
    id: "identity.member.passkey.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.credential" }],
    description: "Lists the passkeys of a member of the caller's organization who has an account of the workspace's own: each one's id, name, when it was added and last used, and whether it is a security key, one whose authenticator says it cannot be synced. Never a key. For the organization's administrators.",
    input: { type: "object", required: ["userId"], additionalProperties: false, properties: memberInput },
    output: { type: "object", required: ["passkeys"], additionalProperties: false, properties: { passkeys: { type: "array", items: {
      type: "object", required: ["id", "name", "createdAt", "securityKey"], additionalProperties: false,
      properties: { id: { type: "string" }, name: { type: "string" }, createdAt: { type: "number" }, lastUsedAt: { type: "number" }, securityKey: { type: "boolean" } },
    } } } },
  },
  remove: {
    version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, audited: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
    id: "identity.member.passkey.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "identity.credential" }],
    description: "Removes a passkey of a member of the caller's organization, for one that was lost: it no longer signs in, and the member is signed out of each of their organizations, their apps included, as identity.session.ended says. Where a security key is required, they add another at their next sign-in; where it was their only way in, issue them a recovery link. The same administrators who take a second step off may; it cannot be undone. Answers whether a passkey was removed.",
    input: { type: "object", required: ["userId", "id"], additionalProperties: false, properties: { ...memberInput, id: { type: "string", minLength: 1, maxLength: 1024, description: "The passkey's id, as identity.member.passkey.list gives it." } } },
    output: { type: "object", required: ["removed"], additionalProperties: false, properties: { removed: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;

/**
 * The settings of an organization's password policy (BP18, ADP-020): the server declares them and Admin's page edits
 * them, and both name them from here.
 */
export const passwordPolicyKeys = {
  minLength: "identity.passwordMinLength", maxLength: "identity.passwordMaxLength", reuse: "identity.passwordReuse",
  expiryDays: "identity.passwordExpiryDays", enforceAtNextSignIn: "identity.passwordEnforceNextSignIn",
  strong: "identity.passwordStrong", history: "identity.passwordHistory",
} as const;
/** `strong`: common, trivial and personal passwords are refused. `history`: how many passwords, the current one included, reuse is refused against. */
export interface PasswordPolicy { minLength: number; maxLength: number; reuse: boolean; expiryDays: number; enforceAtNextSignIn: boolean; strong: boolean; history: number }
/** One account of the report: never a password, a hash or a key. `length` compares the kept length with the policy. */
export interface PasswordReportRow {
  userId: string; name: string; email: string;
  password: boolean;
  length?: "compliant" | "short" | "long" | "unknown";
  changedAt?: number;
  expired: boolean;
  secondStep: boolean;
  securityKey: boolean;
  passkeys: number;
}

/** Password monitoring (BP18, ADP-021): the organization's accounts of the workspace's own against its password policy. */
export const passwordReport = {
  version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, audited: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
  id: "identity.password.report", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: "identity.account" }],
  description: "Reports, for the caller's organization's administrators, each member who signs in with an account of the workspace's own against the organization's password policy: whether they have a password, whether its length is within the policy (as kept when it was chosen or last used, or unknown), when it was changed and whether it has expired, and whether the second step and a security key are on, with how many passkeys. Never a password, a hash, a key or a code. Members who sign in through the company's sign-in service are the service's and are not listed. Answers the policy in effect with the accounts.",
  input: { type: "object", additionalProperties: false, properties: {} },
  output: {
    type: "object", required: ["policy", "accounts"], additionalProperties: false,
    properties: {
      policy: { type: "object", required: ["minLength", "maxLength", "reuse", "expiryDays", "enforceAtNextSignIn", "strong", "history"], additionalProperties: false,
        properties: { minLength: { type: "integer" }, maxLength: { type: "integer" }, reuse: { type: "boolean" }, expiryDays: { type: "integer", description: "0: passwords do not expire." }, enforceAtNextSignIn: { type: "boolean" },
          strong: { type: "boolean", description: "Whether common, trivial and personal passwords are refused." }, history: { type: "integer", description: "How many passwords, the current one included, a new one may not repeat where reuse is refused." } } },
      accounts: { type: "array", items: { type: "object", required: ["userId", "name", "email", "password", "expired", "secondStep", "securityKey", "passkeys"], additionalProperties: false,
        properties: {
          userId: { type: "string" }, name: { type: "string" }, email: { type: "string" }, password: { type: "boolean" },
          length: { enum: ["compliant", "short", "long", "unknown"] }, changedAt: { type: "number" }, expired: { type: "boolean" },
          secondStep: { type: "boolean" }, securityKey: { type: "boolean" }, passkeys: { type: "integer" },
        } } },
    },
  },
} satisfies CapabilityDefinition;

/**
 * The settings by which an organization, or a group of it, requires a second step or a security key (BP18, ADP-010,
 * ADP-011): the server declares them and Admin's page edits them, and both name them from here.
 */
export const signInRequirementKeys = {
  secondStep: "identity.secondStep", from: "identity.secondStepFrom", enrollmentDays: "identity.secondStepEnrollmentDays", securityKey: "identity.securityKey",
  /** Off for a group: its members are not asked the second step the organization requires, as Google lets a group's setting override. */
  secondStepApplies: "identity.secondStepApplies",
} as const;

/**
 * An administrator's help for a member locked out by a required second step (BP18, ADP-010). It is administration,
 * served like the rest of it; unlike a recovery link, its answer signs nobody in.
 */
export const secondStepReset = {
  version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
  id: "identity.secondstep.reset", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
  acts: [{ act: "revoke", resource: "identity.credential" }],
  description: "Takes the second step off the workspace account of a member of the caller's organization, for someone who lost their authenticator and their recovery codes: its key and recovery codes are forgotten, and the member is signed out of each of their organizations, every session and their apps' tokens, published as identity.session.ended. Where no second step was on, nothing changes and nobody is signed out. The member signs in with their password and, where their organization requires a second step, sets one up before anything else. It does not sign anyone in and shows no secret. Their passkeys stay. Answers whether a second step was on.",
  input: { type: "object", required: ["userId"], additionalProperties: false, properties: { userId: { type: "string", minLength: 1, description: "The member's user id, as organization.member.list gives it." } } },
  output: { type: "object", required: ["reset"], additionalProperties: false, properties: { reset: { type: "boolean", description: "Whether a second step was on and is now off." } } },
} satisfies CapabilityDefinition;
