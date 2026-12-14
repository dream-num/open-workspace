import type { AvatarMediaType } from "@open-workspace/core/accounts";
import type { User } from "@open-workspace/core/api";
import type { PersonalOnboardingState, PersonalOnboardingStep } from "@open-workspace/core/setup";
import { token } from "@open-workspace/server-core/module";
import type { BrowsersRepository } from "./browsers-repository.ts";
import type { ScimRepository } from "./scim-repository.ts";
import type { SsoProvidersRepository } from "./sso-repository.ts";

/*
 * What the identity module asks of a database. The SQL that answers it lives with each database
 * (platform/database/src/sqlite/accounts.ts). Every answer is a promise, as in the files module's repository.
 */

/** Someone a way of signing in vouches for: `subject` is that person's name with `issuer`, and it never changes. */
export interface ExternalIdentity {
  issuer: string;
  subject: string;
  name: string;
  email?: string;
  /** Whether the issuer says it checked that the address belongs to the person. */
  emailVerified: boolean;
  picture?: string;
}

/** The person a session is, as identifying a request needs them. */
export interface SessionHolder {
  /** Only for a fresh web lookup. The sign-out applies to the session's
   * named workspace. A different organization needs its own lookup. */
  webAccess?: { workspace: string; administrator: boolean; signedOutAt?: number };
  user: User;
  /** Whether their address was verified when they last signed in. */
  emailVerified: boolean;
  /** The organization the session chose, when it chose one. */
  workspace?: string;
  /** When the session started, which is when its person signed in: an ID token's `auth_time` (K8). */
  signedInAt?: number;
  /** When the session was last noted as used (BP18): kept to within a few minutes, so that reading costs no write. */
  seenAt?: number;
  /** How its person signed in (BP18, ADP-010): absent for a session begun before sessions kept it, which satisfies no requirement. */
  method?: SignInWay;
}

/**
 * How a session's person signed in, for an organization's requirements (BP18): `password` alone; `code`, a password
 * with the second step or a recovery code; `passkey`, one that verified its person and may be synced; `key`, a passkey
 * whose authenticator said it cannot be backed up, a security key; `provider`, the company's sign-in service, which
 * answers for how its people sign in; `link`, a recovery link without a second step; `setup`, the set-up link.
 */
export type SignInWay = "password" | "code" | "passkey" | "key" | "provider" | "link" | "setup";

/** A session as it is kept, for the list an administrator reads (BP18, ADP-003). `id` is the SHA-256 of its token. */
export interface StoredSession {
  id: string;
  workspace?: string;
  createdAt: number;
  expiresAt: number;
  /** The User-Agent header of the request that signed in, shortened. */
  userAgent?: string;
  seenAt?: number;
  method?: string;
}

/** A sign-in that has left for the provider and not come back yet. */
export interface SignInAttempt {
  /** The unguessable value the provider hands back, which ties its answer to this attempt. */
  state: string;
  method: string;
  /** What the way of signing in needs to check the answer, in its own words. */
  memo: string;
  /** The page address to end on, as `#/…`, or empty. */
  returnTo: string;
  createdAt: number;
}

/** `length` in characters, kept since BP18 and at the next sign-in for an older password: what the policy and its report compare. */
export interface StoredPassword { hash: string; changedAt: number; length?: number }
export interface StoredPasskey {
  /** The credential's id, base64url. */
  id: string;
  userId: string;
  name: string;
  /** The public key as a JSON Web Key. */
  publicKey: string;
  /** Its COSE algorithm. */
  algorithm: number;
  signCount: number;
  transports: string[];
  createdAt: number;
  usedAt?: number;
  /** Whether its authenticator said, when it was made, that the key may be backed up and synced (WebAuthn's BE flag). Absent for one made before this was kept. */
  backupEligible?: boolean;
}
/** The second step's key is kept as a reference to the sealed secrets, never in this table itself. */
export interface StoredSecondStep { secret: string; confirmedAt?: number; lastStep: number }
/** A link that signs in or makes an account once, kept by the SHA-256 of its token. */
export interface StoredLink {
  id: string;
  /** `install`: the set-up link the server prints while the deployment has no administrator (FR1), for the local person. */
  kind: "setup" | "recovery" | "install";
  /** The account a recovery link is for. */
  userId?: string;
  /** The address a set-up link makes an account for. */
  email?: string;
  /** Who issued it: an administrator's id, `mail` or `machine`. */
  issuedBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
}
/**
 * A person's Workspace Agent as an account (decision 0032): bound to one member of one organization, named, and
 * holding no credential. `personName` is read with it, for "Mochi · Ada's agent".
 */
export interface StoredAgentAccount { workspace: string; id: string; person: string; name: string; personName?: string; createdAt: number; updatedAt: number; pausedAt?: number }

/** A user's profile with self-service customization flags preserved across IdP syncs (migrations 695 & 702). */
export interface StoredUserProfile {
  id: string;
  name: string;
  email?: string;
  picture?: string;
  bio?: string;
  nameCustomized: boolean;
  avatarCustomized: boolean;
}

/** A user's uploaded raster avatar bytes stored in the database (migration 695). */
export interface StoredUserAvatar {
  userId: string;
  mediaType: AvatarMediaType;
  data: Uint8Array;
  sha256: string;
  updatedAt: number;
}

/** Per-organization personal onboarding progress for one member (migration 696). */
export interface StoredPersonalOnboarding {
  workspace: string;
  userId: string;
  state: PersonalOnboardingState;
  completedSteps: PersonalOnboardingStep[];
  updatedAt: number;
}

/** One-time activation code & link hashes issued for a pre-created organization member (migration 697). */
export interface StoredActivationCode {
  id: string;
  workspace: string;
  userId: string;
  email: string;
  codeHash: string;
  linkHash: string;
  requireEmployeeId: boolean;
  issuedBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  revokedAt?: number;
}

export interface AccountsRepository {
  /**
   * How many people have signed in: users an identity is bound to, and accounts of the workspace's own. The local
   * person of a workspace without accounts is neither, until the first account takes it over.
   */
  countSignedIn(): Promise<number>;
  /** Whether a user is stored, including the local person before accounts are enabled. */
  hasUser(id: string): Promise<boolean>;
  /** The user an identity belongs to, when it has signed in before. */
  userOf(issuer: string, subject: string): Promise<User | undefined>;
  /**
   * Adds a user, or replaces the name, address and picture of the one with the same id. `emailVerified` is whether
   * the provider vouched for the address at this sign-in.
   */
  putUser(user: User, now: number, emailVerified?: boolean): Promise<void>;
  /**
   * The accounts that hold each of these addresses verified, by the address in lower case; an address none holds
   * verified is left out. Whose an address is, for a grant limited to the organization (`ACCOUNT_ADDRESSES`).
   */
  verifiedAccounts(addresses: string[]): Promise<Map<string, string[]>>;
  /** Says that an identity is this user. */
  link(issuer: string, subject: string, userId: string): Promise<void>;

  /** `id` is the SHA-256 of the session's token, so a copy of the database signs nobody in. `userAgent` names the browser that signed in. */
  putSession(id: string, userId: string, now: number, expiresAt: number, userAgent?: string, method?: SignInWay): Promise<void>;
  /** Says how a session's person has signed in by now: after they enrolled the factor their organization requires. */
  setSessionMethod(id: string, method: SignInWay): Promise<void>;
  /**
   * Records that an administrator signed a member out of an organization at `at` (BP18, ADP-003): every sign-in of
   * theirs that began at or before it stops counting there. A later time replaces an earlier one, never the reverse.
   */
  signOut(workspace: string, userId: string, at: number): Promise<void>;
  /** When an administrator last signed the member out of the organization, if ever. */
  signedOutAt(workspace: string, userId: string): Promise<number | undefined>;
  /** Notes that a session was used at `now`. */
  touchSession(id: string, now: number): Promise<void>;
  /** A person's sessions that have not ended, the newest first. */
  sessionsOf(userId: string, now: number): Promise<StoredSession[]>;
  /** Whose session this is, unless it has ended, and the organization it chose to work in. */
  session(id: string, now: number, includeAccess?: boolean): Promise<SessionHolder | undefined>;
  /** The organization a session works in from now on. */
  setSessionWorkspace(id: string, workspace: string): Promise<void>;
  removeSession(id: string): Promise<void>;

  putAttempt(attempt: SignInAttempt): Promise<void>;
  /** Reads an attempt without removing it: for checking a one-time ticket before rejecting on input validation. */
  attempt(state: string): Promise<SignInAttempt | undefined>;
  /** Hands an attempt out once: it is gone afterwards. */
  takeAttempt(state: string): Promise<SignInAttempt | undefined>;

  /**
   * The deployment's administrators (ENV-05), by the address they sign in with. The first is added by the
   * deployment's command; an address becomes its person's when they first sign in with it verified.
   */
  administrators(): Promise<{ email: string; userId?: string; addedAt: number }[]>;
  /** Whether at least one administrator has an external sign-in or a configured local password or passkey. */
  hasAdministratorSignIn(): Promise<boolean>;
  addAdministrator(email: string, now: number): Promise<void>;
  /** Ties an administrator's address to the person who signed in with it, once. */
  claimAdministrator(email: string, userId: string): Promise<void>;
  isAdministrator(userId: string): Promise<boolean>;

  /* ---- accounts of the workspace's own (K7) ---- */

  /** The account that signs in with this address, compared in lower case. */
  ownAccount(email: string): Promise<{ userId: string; email: string } | undefined>;
  /** The address an account of the workspace's own signs in with. */
  ownAccountOf(userId: string): Promise<string | undefined>;
  /** When an account of the workspace's own was made: from when a new member's enrollment period counts (BP18). */
  ownAccountSince(userId: string): Promise<number | undefined>;
  /** Gives a user an address to sign in with. Answers false when the address is someone else's already. */
  createOwnAccount(email: string, userId: string, now: number): Promise<boolean>;
  /** Moves an account of the workspace's own to another address; false when the address is another account's (FR1). */
  readdressOwnAccount(userId: string, email: string): Promise<boolean>;
  /** Takes an address off the deployment's administrators (FR1: the set-up's address replaced before it could sign in). */
  removeAdministrator(email: string): Promise<void>;
  /** The identities a provider vouches for that are bound to this user. */
  identitiesOf(userId: string): Promise<{ issuer: string; subject: string }[]>;
  /** Removes a user and everything that hangs on them: for an account whose making could not be finished. */
  removeUser(id: string): Promise<void>;
  /** Ends every session of a user but `except`. */
  removeSessionsOf(userId: string, except?: string): Promise<void>;

  password(userId: string): Promise<StoredPassword | undefined>;
  /**
   * Keeps a password's hash, set at `now`, with its length when known. A password that replaces another of a different
   * time sends the one before into the history; a rehash of the same password, given its own time, does not.
   */
  putPassword(userId: string, hash: string, now: number, length?: number): Promise<void>;
  /** Keeps the length of the password a person just signed in with, for one set before lengths were kept. */
  notePasswordLength(userId: string, length: number): Promise<void>;
  /** The hashes of the passwords a person used before, the latest first, at most as many as the policy compares. */
  passwordHistory(userId: string): Promise<string[]>;
  /** Removes the password, retiring its hash into the history at `now` so removing and setting it again cannot bypass reuse. */
  removePassword(userId: string, now?: number): Promise<void>;

  passkeys(userId: string): Promise<StoredPasskey[]>;
  passkey(id: string): Promise<StoredPasskey | undefined>;
  putPasskey(passkey: StoredPasskey): Promise<void>;
  /** Answers whether the user had that passkey. */
  renamePasskey(userId: string, id: string, name: string): Promise<boolean>;
  removePasskey(userId: string, id: string): Promise<boolean>;
  /** Keeps a passkey's new signature counter and when it signed in. */
  usePasskey(id: string, signCount: number, now: number): Promise<void>;

  secondStep(userId: string): Promise<StoredSecondStep | undefined>;
  /** Keeps a new key, not confirmed until `confirmedAt`. */
  putSecondStep(userId: string, secret: string, confirmedAt: number | undefined): Promise<void>;
  /** Takes a code's time step once: answers false when that step or a later one was taken already. */
  takeStep(userId: string, step: number): Promise<boolean>;
  removeSecondStep(userId: string): Promise<void>;
  /** Replaces the recovery codes with these, by their hashes. */
  putRecoveryCodes(userId: string, hashes: string[]): Promise<void>;
  /** Uses a recovery code once: answers whether it was there and unused. */
  useRecoveryCode(userId: string, hash: string, now: number): Promise<boolean>;
  recoveryCodesLeft(userId: string): Promise<number>;

  putAccountLink(link: StoredLink): Promise<void>;
  /** A link while it is unused and has not ended, without using it. */
  accountLink(id: string, now: number): Promise<StoredLink | undefined>;
  /** Uses a link once: answers it when it was unused and had not ended, in one statement. */
  takeAccountLink(id: string, now: number): Promise<StoredLink | undefined>;
  /** The links of a kind for a user or an address that are unused and have not ended. */
  openAccountLinks(kind: StoredLink["kind"], who: { userId?: string; email?: string }, now: number): Promise<StoredLink[]>;
  /** An organization's agent account by its id. */
  agentAccount(workspace: string, id: string): Promise<StoredAgentAccount | undefined>;
  /** The person's agent account in the organization. */
  agentAccountOf(workspace: string, person: string): Promise<StoredAgentAccount | undefined>;
  /** The organization's agent accounts, the first made first. */
  agentAccounts(workspace: string): Promise<StoredAgentAccount[]>;
  /**
   * Makes the account, or renames the one with this id and person. Answers false, keeping nothing, when the person
   * has another agent or the id is another person's.
   */
  putAgentAccount(account: StoredAgentAccount): Promise<boolean>;
  /**
   * Pauses the person's agent at `pausedAt`, or resumes it when none is given (AGP-041). Answers false when it has
   * none, or it stands that way already.
   */
  pauseAgentAccount(workspace: string, person: string, pausedAt: number | undefined, now: number): Promise<boolean>;
  /** Whether an active member of the organization goes by this name, or by it as their first word, in any case. */
  memberNamed(workspace: string, name: string): Promise<boolean>;

  /* ---- Self-service profile, avatars, personal onboarding & activation codes (migrations 695-697) ---- */

  /** Reads a user's profile and customization flags. */
  userProfile(userId: string): Promise<StoredUserProfile | undefined>;
  /** Updates a user's display name and marks `name_customized` (defaults to true). Returns whether the user exists. */
  updateUserName(userId: string, name: string, customized?: boolean): Promise<boolean>;
  /** Updates a user's display name (marking `name_customized`, defaults to true) and/or personal bio/signature. Returns whether the user exists. */
  updateUserProfile(userId: string, patch: { name?: string; nameCustomized?: boolean; bio?: string }): Promise<boolean>;
  /** Reads a user's stored custom avatar bytes and metadata. */
  userAvatar(userId: string): Promise<StoredUserAvatar | undefined>;
  /** Stores a user's custom avatar, sets `users.picture` to `pictureUrl`, and marks `avatar_customized`. */
  putUserAvatar(avatar: StoredUserAvatar, pictureUrl: string): Promise<boolean>;
  /** Removes uploaded bytes and either selects a built-in portrait or restores the organization default. */
  removeUserAvatar(userId: string, portraitUrl?: string): Promise<boolean>;

  /** Reads one member's personal onboarding progress in an organization. */
  personalOnboarding(workspace: string, userId: string): Promise<StoredPersonalOnboarding | undefined>;
  /** Saves one member's personal onboarding progress in an organization. */
  putPersonalOnboarding(entry: StoredPersonalOnboarding): Promise<void>;

  /** Stores a newly issued one-time activation code & link hash pair. */
  putActivationCode(entry: StoredActivationCode): Promise<void>;
  /** Reads an activation code record by id within an organization. */
  activationCodeById(workspace: string, id: string): Promise<StoredActivationCode | undefined>;
  /** Looks up an activation code record by the SHA-256 hash of its 8-character code. */
  activationCodeByCodeHash(codeHash: string): Promise<StoredActivationCode | undefined>;
  /** Looks up an activation code record by the SHA-256 hash of its one-time link token. */
  activationCodeByLinkHash(linkHash: string): Promise<StoredActivationCode | undefined>;
  /** Lists activation code records for an organization (optionally filtered to one user), newest first. */
  activationCodes(workspace: string, userId?: string): Promise<StoredActivationCode[]>;
  /** Atomically claims a pending, unexpired activation code once; returns the claimed record or undefined. */
  claimActivationCode(id: string, now: number): Promise<StoredActivationCode | undefined>;
  /** Revokes a pending activation code so it can no longer be claimed. Returns whether it was pending and revoked. */
  revokeActivationCode(workspace: string, id: string, now: number): Promise<boolean>;

  /** Drops the sessions that ended and the attempts begun before `attemptsBefore`. */
  sweep(now: number, attemptsBefore: number): Promise<void>;
  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: AccountsRepository) => Promise<T>): Promise<T>;
  /** People's approved browsers (EN2), where the store keeps them. Without it, no browser can be approved. */
  browsers?: BrowsersRepository;
  /** Organization-managed external SSO providers (OIDC and SAML 2.0 SP) and assertion replay cache (BP18, ADP-060). */
  sso?: SsoProvidersRepository;
  /** Organization-scoped inbound SCIM 2.0 bearer tokens and externalId mappings (BP31; migration 485). */
  scim?: ScimRepository;
}

/** The store of accounts and sessions. The server entry binds the database layer's answer to it. */
export const ACCOUNTS_REPOSITORY = token<AccountsRepository>("identity.accounts-repository", "the store of accounts and sessions");
