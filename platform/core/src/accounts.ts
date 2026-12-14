import { API } from "./api.ts";
import { memberPortraitIds, type MemberPortraitId } from "./member-portraits.ts";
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
  /** GET `${avatar}/${userId}`: serves a user's stored avatar image bytes. */
  avatar: `${API}/identity/avatar`,
  /** POST `{ code?, token? }`: looks up a pending one-time activation code or link without consuming it. */
  activateLookup: `${ACCOUNT}/activate/lookup`,
  /** POST `{ code?, token?, employeeId?, name?, password?, credential? }`: activates an invited/imported account once and signs it in. */
  activateComplete: `${ACCOUNT}/activate/complete`,
} as const;

/** Builds the URL for a user's stored avatar image, with an optional cache-busting version token. */
export const avatarUrl = (userId: string, version?: string): string =>
  version
    ? `${API}/identity/avatar/${encodeURIComponent(userId)}?v=${encodeURIComponent(version)}`
    : `${API}/identity/avatar/${encodeURIComponent(userId)}`;

/** Organization settings governing whether members may edit their own display name and avatar. */
export const accountProfileSettings = {
  memberCanEditName: "identity.memberCanEditName",
  memberCanEditAvatar: "identity.memberCanEditAvatar",
  defaultAvatarStyle: "identity.defaultAvatarStyle",
} as const;

export const avatarStyles = ["portraits", "initials"] as const;
export type AvatarStyle = (typeof avatarStyles)[number];

/** Avatar upload constraints: PNG, JPEG, GIF or WebP up to 2 MiB. SVG is strictly rejected to avoid script injection. */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MAX_BASE64_LENGTH = Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 4;
export const avatarMediaTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type AvatarMediaType = (typeof avatarMediaTypes)[number];

export function isAllowedAvatarMediaType(value: string): value is AvatarMediaType {
  return (avatarMediaTypes as readonly string[]).includes(value);
}

/** One-time activation code format & lifecycle constants for CSV/bulk employee onboarding. */
export const ACTIVATION_CODE_LENGTH = 8;
export const activationStatuses = ["pending", "used", "revoked", "expired"] as const;
export type ActivationStatus = (typeof activationStatuses)[number];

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

/* ---- Self-service profile, avatar and activation code contracts ---- */

export const PROFILE_BIO_MAX = 160;

export interface UpdateProfileInput {
  name?: string;
  bio?: string;
}

export interface ProfileView {
  id: string;
  name: string;
  email?: string;
  picture?: string;
  bio?: string;
  nameCustomized: boolean;
  avatarCustomized: boolean;
}

export type SetAvatarInput = { portraitId: MemberPortraitId } | {
  mediaType: AvatarMediaType;
  /** Base64-encoded image bytes (PNG, JPEG, GIF or WebP; max 2 MiB; SVG rejected). */
  dataBase64: string;
};

export interface AvatarView {
  userId: string;
  picture?: string;
  mediaType?: AvatarMediaType;
  sha256?: string;
  updatedAt?: number;
  avatarCustomized: boolean;
}

export interface ActivationBatchItemInput {
  userId: string;
  email: string;
  requireEmployeeId?: boolean;
}

export interface IssueActivationBatchInput {
  items: ActivationBatchItemInput[];
  /** Hours until issued codes expire (server applies its default when omitted). */
  expiresInHours?: number;
  /** Default `requireEmployeeId` applied to batch items that omit it. */
  requireEmployeeId?: boolean;
  /** Whether to also deliver activation emails automatically when outbound mail is configured. */
  sendEmail?: boolean;
}

/** One issued activation entry returned ONCE at issuance; plaintext code and link are never persisted. */
export interface IssuedActivationCode {
  id: string;
  userId: string;
  email: string;
  /** Random one-time 8-character activation code. */
  code: string;
  /** One-time activation URL carrying the link token. */
  link: string;
  requireEmployeeId: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface ActivationEmailDelivery {
  /** Whether automatic email delivery was requested on this batch. */
  requested: boolean;
  /** Whether the organization had a ready outbound mail sender when the batch ran. */
  mailConfigured: boolean;
  /** Number of activation emails accepted by the outbound mail service. */
  sent: number;
  /** Number of activation emails that failed to queue or send. */
  failed: number;
}

export interface IssueActivationBatchOutput {
  issued: IssuedActivationCode[];
  /** Outcome summary when automatic activation email delivery was requested. */
  emailDelivery?: ActivationEmailDelivery;
}

/** Non-secret activation metadata listed for administrators. Never carries codes, links or hashes. */
export interface ActivationSummary {
  id: string;
  workspace: string;
  userId: string;
  email: string;
  requireEmployeeId: boolean;
  status: ActivationStatus;
  issuedBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  revokedAt?: number;
}

export interface ActivationLookupInput {
  code?: string;
  token?: string;
}

export interface ActivationLookupResult {
  workspace: string;
  workspaceName: string;
  email: string;
  name: string;
  requireEmployeeId: boolean;
  expiresAt: number;
}

export interface ActivationCompleteInput {
  code?: string;
  token?: string;
  employeeId?: string;
  name?: string;
  password?: string;
  credential?: PasskeyAttestation;
}

export const updateProfileInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 100, description: "The person's new display name." },
    bio: { type: "string", maxLength: PROFILE_BIO_MAX, description: "The person's short personal bio or signature (empty string clears it)." },
  },
};

export const profileViewSchema: JsonSchema = {
  type: "object",
  required: ["id", "name", "nameCustomized", "avatarCustomized"],
  additionalProperties: false,
  properties: {
    id: { type: "string", description: "The account's user id." },
    name: { type: "string", description: "The account's display name." },
    email: { type: "string", description: "The account's email address, when present." },
    picture: { type: "string", description: "The account's avatar URL, when set." },
    bio: { type: "string", description: "The account's short personal bio or signature, when set." },
    nameCustomized: { type: "boolean", description: "Whether the member customized their display name so IdP syncs preserve it." },
    avatarCustomized: { type: "boolean", description: "Whether the member customized their avatar so IdP syncs preserve it." },
  },
};

export const setAvatarInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  if: { required: ["portraitId"] },
  then: { properties: { mediaType: false, dataBase64: false } },
  else: { required: ["mediaType", "dataBase64"] },
  additionalProperties: false,
  properties: {
    portraitId: { type: "integer", enum: [...memberPortraitIds], description: "A built-in member portrait id. Send this alone to choose a portrait." },
    mediaType: { enum: [...avatarMediaTypes], description: "Allowed raster image media type (PNG, JPEG, GIF, or WebP; SVG is rejected)." },
    dataBase64: { type: "string", minLength: 1, maxLength: AVATAR_MAX_BASE64_LENGTH, description: "Base64-encoded image bytes, at most 2 MiB decoded." },
  },
};

export const avatarViewSchema: JsonSchema = {
  type: "object",
  required: ["userId", "avatarCustomized"],
  additionalProperties: false,
  properties: {
    userId: { type: "string", description: "The account's user id." },
    picture: { type: "string", description: "The served avatar URL, absent when removed." },
    mediaType: { enum: [...avatarMediaTypes], description: "Stored avatar image media type." },
    sha256: { type: "string", description: "SHA-256 hex digest of the stored image bytes." },
    updatedAt: { type: "number", description: "Epoch milliseconds when the avatar was stored." },
    avatarCustomized: { type: "boolean", description: "Whether a custom avatar is active." },
  },
};

export const issueActivationBatchInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  required: ["items"],
  additionalProperties: false,
  properties: {
    items: {
      type: "array",
      minItems: 1,
      maxItems: 500,
      description: "Members to issue one-time activation codes and links for.",
      items: {
        type: "object",
        required: ["userId", "email"],
        additionalProperties: false,
        properties: {
          userId: { type: "string", minLength: 1, description: "The member's user id." },
          email: { type: "string", minLength: 3, maxLength: 320, description: "The member's email address." },
          requireEmployeeId: { type: "boolean", description: "Whether claiming this activation code requires confirming the member's employee id." },
        },
      },
    },
    expiresInHours: { type: "integer", minimum: 1, maximum: 720, description: "Hours until the activation codes expire (1 to 720)." },
    requireEmployeeId: { type: "boolean", description: "Default employee-id verification requirement for items that omit it." },
    sendEmail: { type: "boolean", description: "Whether to send activation emails automatically when outbound mail is configured." },
  },
};

export const issueActivationBatchOutputSchema: JsonSchema = {
  type: "object",
  required: ["issued"],
  additionalProperties: false,
  properties: {
    issued: {
      type: "array",
      description: "Issued activation entries shown once in this response.",
      items: {
        type: "object",
        required: ["id", "userId", "email", "code", "link", "requireEmployeeId", "createdAt", "expiresAt"],
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          userId: { type: "string" },
          email: { type: "string" },
          code: { type: "string", minLength: ACTIVATION_CODE_LENGTH, maxLength: ACTIVATION_CODE_LENGTH, description: "One-time random 8-character activation code." },
          link: { type: "string", description: "One-time activation URL carrying the activation link token." },
          requireEmployeeId: { type: "boolean" },
          createdAt: { type: "number" },
          expiresAt: { type: "number" },
        },
      },
    },
    emailDelivery: {
      type: "object",
      description: "Delivery summary when sendEmail was requested on the batch.",
      required: ["requested", "mailConfigured", "sent", "failed"],
      additionalProperties: false,
      properties: {
        requested: { type: "boolean", description: "Whether automatic email delivery was requested." },
        mailConfigured: { type: "boolean", description: "Whether outbound mail was ready for the organization." },
        sent: { type: "integer", minimum: 0, description: "Number of activation emails accepted for delivery." },
        failed: { type: "integer", minimum: 0, description: "Number of activation emails that failed to send." },
      },
    },
  },
};

export const activationSummarySchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "userId", "email", "requireEmployeeId", "status", "issuedBy", "createdAt", "expiresAt"],
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    userId: { type: "string" },
    email: { type: "string" },
    requireEmployeeId: { type: "boolean" },
    status: { enum: [...activationStatuses] },
    issuedBy: { type: "string" },
    createdAt: { type: "number" },
    expiresAt: { type: "number" },
    usedAt: { type: "number" },
    revokedAt: { type: "number" },
  },
};

export const revokeActivationInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  required: ["id"],
  additionalProperties: false,
  properties: {
    id: { type: "string", minLength: 1, description: "The activation record id to revoke, from identity.account.activation.list." },
  },
};

export const listActivationsInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  additionalProperties: false,
  properties: {
    userId: { type: "string", minLength: 1, description: "Optional user id filter." },
    status: { enum: [...activationStatuses], description: "Optional status filter." },
  },
};

export const listActivationsOutputSchema: JsonSchema = {
  type: "object",
  required: ["activations"],
  additionalProperties: false,
  properties: {
    activations: { type: "array", items: activationSummarySchema },
  },
};

export const activationLookupInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string", minLength: 1, maxLength: 32, description: "The 8-character activation code." },
    token: { type: "string", minLength: 1, maxLength: 256, description: "The one-time activation link token." },
  },
};

export const activationCompleteInputSchema: JsonSchema & { type: "object" } = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string", minLength: 1, maxLength: 32, description: "The 8-character activation code." },
    token: { type: "string", minLength: 1, maxLength: 256, description: "The one-time activation link token." },
    employeeId: { type: "string", minLength: 1, maxLength: 128, description: "The member's employee id when requireEmployeeId is enabled." },
    name: { type: "string", minLength: 1, maxLength: 100, description: "Optional updated display name." },
    password: { type: "string", minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX, description: "Initial workspace account password." },
    credential: { type: "object", description: "WebAuthn passkey attestation when activating with a passkey." },
  },
};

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
  updateProfile: {
    version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli", "automation"],
    id: "identity.account.profile.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.account" }],
    description: "Updates the signed-in person's display name (when allowed by the organization's identity.memberCanEditName setting, preserving it across identity provider syncs) and/or personal bio/signature, and returns the updated profile.",
    input: updateProfileInputSchema,
    output: profileViewSchema,
  },
  setAvatar: {
    version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli", "automation"],
    id: "identity.account.avatar.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.account" }],
    description: "Selects a built-in portrait by id or uploads a raster profile photo up to 2 MiB for the signed-in person. Requires identity.memberCanEditAvatar and preserves the choice across organization default changes.",
    input: setAvatarInputSchema,
    output: avatarViewSchema,
  },
  removeAvatar: {
    version: 1, module: "identity", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli", "automation"],
    id: "identity.account.avatar.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "identity.account" }],
    description: "Removes the signed-in person's chosen portrait or uploaded photo when allowed by identity.memberCanEditAvatar, restores the organization default, and returns the updated avatar state.",
    input: none,
    output: avatarViewSchema,
  },
  issueActivationBatch: {
    version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, audited: true, oneTimeResult: true,
    channels: ["http", "cli"], leftOut: administrationLeftOut,
    id: "identity.account.activation.batch", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "identity.credential" }],
    description: "Issues one-time 8-character activation codes and single-use activation links for a batch of pre-created organization members (such as from CSV import), storing only cryptographic hashes and returning plaintext codes and links once for administrator distribution.",
    input: issueActivationBatchInputSchema,
    output: issueActivationBatchOutputSchema,
  },
  revokeActivation: {
    version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true, audited: true,
    channels: ["http", "cli"], leftOut: administrationLeftOut,
    id: "identity.account.activation.revoke", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: "identity.credential", target: "id" }],
    description: "Revokes a pending account activation code and its companion link in the caller's organization so they can no longer be claimed. Returns whether an active pending activation record was revoked.",
    input: revokeActivationInputSchema,
    output: { type: "object", required: ["revoked"], additionalProperties: false, properties: { revoked: { type: "boolean", description: "Whether a pending activation record was revoked." } } },
  },
  listActivations: {
    version: 1, module: "identity", execution: "inline", openWorld: false, administrative: true,
    channels: ["http", "cli"], leftOut: administrationLeftOut,
    id: "identity.account.activation.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.credential" }],
    description: "Lists account activation records issued for members of the caller's organization with their lifecycle status (pending, used, revoked, or expired) and timestamps. Never exposes activation codes, links, or hashes.",
    input: listActivationsInputSchema,
    output: listActivationsOutputSchema,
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
  profileChanged: event("profile.changed", "A person updated their own profile display name, personal bio, or avatar image.", {
    fields: { type: "array", items: { enum: ["name", "bio", "avatar"] }, description: "Which profile fields changed." },
  }),
  activationIssued: event("activation.issued", "An administrator issued a one-time account activation code and link for a member. Carries metadata only, never the code or link.", {
    activationId: { type: "string", description: "The activation record id." },
    expiresAt: { type: "number", description: "When the activation code expires, in epoch milliseconds." },
    requireEmployeeId: { type: "boolean", description: "Whether claiming requires verifying the member's employee id." },
  }),
  activationClaimed: event("activation.claimed", "A member claimed a one-time account activation code or link and registered their sign-in credential.", {
    activationId: { type: "string", description: "The activation record id." },
    way: { enum: ["passkey", "password"], description: "How the activated account signs in." },
  }),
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
