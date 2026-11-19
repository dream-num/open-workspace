import type { User } from "../../../shared/api.ts";

/*
 * What the identity module asks of a database. The SQL that answers it lives with each database
 * (server/db/sqlite/accounts.ts).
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

export interface AccountsRepository {
  countUsers(): number;
  /** The user an identity belongs to, when it has signed in before. */
  userOf(issuer: string, subject: string): User | undefined;
  /** Adds a user, or replaces the name, address and picture of the one with the same id. */
  putUser(user: User, now: number): void;
  /** Says that an identity is this user. */
  link(issuer: string, subject: string, userId: string): void;

  /** `id` is the SHA-256 of the session's token, so a copy of the database signs nobody in. */
  putSession(id: string, userId: string, now: number, expiresAt: number): void;
  /** Whose session this is, unless it has ended. */
  sessionUser(id: string, now: number): User | undefined;
  removeSession(id: string): void;

  putAttempt(attempt: SignInAttempt): void;
  /** Hands an attempt out once: it is gone afterwards. */
  takeAttempt(state: string): SignInAttempt | undefined;

  /** Drops the sessions that ended and the attempts begun before `attemptsBefore`. */
  sweep(now: number, attemptsBefore: number): void;
  /** Runs `change` so that either all of what it stores is kept or none of it. */
  atomically<T>(change: () => T): T;
}
