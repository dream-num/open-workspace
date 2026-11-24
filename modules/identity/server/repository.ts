import type { User } from "@open-workspace/core/api";
import { token } from "@open-workspace/server-core/module";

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
  user: User;
  /** Whether their address was verified when they last signed in. */
  emailVerified: boolean;
  /** The organization the session chose, when it chose one. */
  workspace?: string;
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

/**
 * A person's Workspace Agent as an account (decision 0032): bound to one member of one organization, named, and
 * holding no credential. `personName` is read with it, for "Mochi · Ada's agent".
 */
export interface StoredAgentAccount { workspace: string; id: string; person: string; name: string; personName?: string; createdAt: number; updatedAt: number }

export interface AccountsRepository {
  /**
   * How many people have signed in: users an identity is bound to. The local person of a workspace without accounts
   * is a user no identity is bound to, until the first account takes it over.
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
  /** Says that an identity is this user. */
  link(issuer: string, subject: string, userId: string): Promise<void>;

  /** `id` is the SHA-256 of the session's token, so a copy of the database signs nobody in. */
  putSession(id: string, userId: string, now: number, expiresAt: number): Promise<void>;
  /** Whose session this is, unless it has ended, and the organization it chose to work in. */
  session(id: string, now: number): Promise<SessionHolder | undefined>;
  /** The organization a session works in from now on. */
  setSessionWorkspace(id: string, workspace: string): Promise<void>;
  removeSession(id: string): Promise<void>;

  putAttempt(attempt: SignInAttempt): Promise<void>;
  /** Hands an attempt out once: it is gone afterwards. */
  takeAttempt(state: string): Promise<SignInAttempt | undefined>;

  /**
   * The deployment's administrators (ENV-05), by the address they sign in with. The first is added by the
   * deployment's command; an address becomes its person's when they first sign in with it verified.
   */
  administrators(): Promise<{ email: string; userId?: string; addedAt: number }[]>;
  addAdministrator(email: string, now: number): Promise<void>;
  /** Ties an administrator's address to the person who signed in with it, once. */
  claimAdministrator(email: string, userId: string): Promise<void>;
  isAdministrator(userId: string): Promise<boolean>;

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
  /** Whether an active member of the organization goes by this name, or by it as their first word, in any case. */
  memberNamed(workspace: string, name: string): Promise<boolean>;

  /** Drops the sessions that ended and the attempts begun before `attemptsBefore`. */
  sweep(now: number, attemptsBefore: number): Promise<void>;
  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: AccountsRepository) => Promise<T>): Promise<T>;
}

/** The store of accounts and sessions. The server entry binds the database layer's answer to it. */
export const ACCOUNTS_REPOSITORY = token<AccountsRepository>("identity.accounts-repository", "the store of accounts and sessions");
