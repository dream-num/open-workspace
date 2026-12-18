import type { DelegationRepository } from "./delegations-repository.ts";
import type { AuthorizationDetail, GrantItem } from "@open-workspace/core/grant";
import type { OrganizationAgentProfile } from "@open-workspace/core/agent-face";
import type { OrganizationAppGrant } from "@open-workspace/core/developer";
import type { OAuthClientPolicyRules, TaskCredential, User } from "@open-workspace/core/api";
import { token } from "@open-workspace/server-core/module";

/*
 * What the workspace as an OAuth authorization server keeps (K1): the apps that registered, each organization's
 * policy for them, the grants people gave them, and the codes and tokens made from those grants. Codes and tokens
 * are kept as SHA-256 hashes, so a copy of the database lets no app in. The SQL lives with each database
 * (platform/database/src/sqlite/apps.ts).
 */

/** An app that registered: a public client, which proves itself with PKCE rather than a secret. */
export interface AppClient {
  taskOnly?: true;
  id: string;
  name: string;
  /** Where the authorization server may send the browser back to, exactly as registered. */
  redirectUris: string[];
  /** The app's home page, when it gave one. */
  uri?: string;
  createdAt: number;
}

/** What an organization says of an app: `trusted` may be used when the organization admits only trusted apps; `blocked` never. */
export type AppPolicy = "trusted" | "blocked";

/** A person's grant to an app in one organization. One per person, app and organization; asking again widens it. */
export interface AppGrant {
  id: string;
  workspace: string;
  userId: string;
  clientId: string;
  /** The scopes granted, `read`, `write` and `administer`. */
  scopes: string[];
  createdAt: number;
  /** When a token of it was last used. */
  usedAt?: number;
  revokedAt?: number;
}

/**
 * A terminal its person trusts (K1): made when they confirm one device sign-in with "Trust this terminal". It holds for
 * the tokens issued for that sign-in and the refreshes of them alone, never for another token of the grant; the
 * organization's longest, read at each call, cuts it from when it started (trust.ts). Ended by "Stop trusting", by
 * another device sign-in of the same app, and with the grant.
 */
export interface TerminalTrust {
  id: string;
  grant: string;
  startedAt: number;
  /** The end the person chose. */
  until: number;
  endedAt?: number;
}

/**
 * A code waiting to be exchanged: an authorization code (`code`), handed to the app's redirect address, or a device
 * code (`device`), which a program polls with while its person approves it elsewhere.
 */
export interface AppCode {
  authorizationDetails?: AuthorizationDetail[];
  /** The SHA-256 of the code. */
  id: string;
  kind: "code" | "device";
  clientId: string;
  scopes: string[];
  /** For a device code: what the person types or confirms, eight letters. */
  userCode?: string;
  /** For an authorization code: the redirect address it was asked with, and the PKCE challenge (S256). */
  redirectUri?: string;
  challenge?: string;
  /** `pending` until the person answers a device code; `approved` with its grant, or `denied`; `used` once exchanged. */
  state: "pending" | "approved" | "denied" | "used";
  grantId?: string;
  createdAt: number;
  expiresAt: number;
  /** For a device code: when the program last asked, so that one asking too often is told to slow down. */
  polledAt?: number;
  /** For a sign-in app's code (K8): the request's `nonce`, put into the ID token as it was given. */
  nonce?: string;
  /** For a sign-in app's code (K8): when the person signed in, the ID token's `auth_time`. */
  authTime?: number;
  /** For a device code: when its person approved it, from when its sign-in counts (BP18). */
  approvedAt?: number;
}

/** A mention task's access token, stored by hash. Ending the task revokes it even before expiresAt. */
export interface StoredTaskCredential extends TaskCredential {
  id: string;
  createdAt: number;
  /** At most the configured access-token lifetime from issuance. */
  expiresAt: number;
  revokedAt?: number;
}

/** What a token stands for, as identifying a request needs it. */
export interface TokenHolder {
  taskScopes?: string[];
  taskRecipient?: string;
  kind: "access" | "refresh" | "task-reference" | "task-access";
  /** Present only for a mention's reference or the access token exchanged for it. */
  task?: string;
  /** The terminal trust the token was issued under, with whether it ended: present only for a device sign-in's tokens. */
  trust?: TerminalTrust;
  expiresAt: number;
  revokedAt?: number;
  /** When the person approved the sign-in this token descends from (BP18, ADP-002). Absent for a token that is no person's sign-in. */
  signedInAt?: number;
  grant: AppGrant;
  client: AppClient;
  user: User;
  /** Set when the token is a service account's own (K6): the account's state and its organization's name, read with the token. */
  service?: { state: StoredServiceAccount["state"]; workspaceName: string };
  /** Set when the token is a sign-in app's (K8): it reaches the user's details and nothing else of the workspace. */
  signIn?: true;
  /** Set when the person's address was verified when they last signed in. */
  emailVerified?: true;
}

/**
 * A tool an organization's administrators registered as a sign-in app (K8). Its id is also its row of
 * `oauth_clients`, which holds its name, home page and the addresses it returns to after signing in.
 */
export interface StoredSsoApp {
  id: string;
  workspace: string;
  name: string;
  uri?: string;
  redirectUris: string[];
  logoutUris: string[];
  /** The details it may receive: `profile`, `email`, `groups`. */
  claims: string[];
  /** The SHA-256 of its secret, in hex, for a confidential app; none for a public one. */
  secretHash?: string;
  secretSetAt?: number;
  state: "active" | "disabled";
  version: number;
  createdBy: string;
  createdAt: number;
}

/** A sign-in app with how many people allowed it and when it last signed someone in. */
export interface SsoAppEntry extends StoredSsoApp {
  /** The name of its organization, read with it. */
  workspaceName: string;
  people: number;
  usedAt?: number;
}

/** A key that signs ID tokens (K8). Its private half is in the sealed secrets; this row holds only the reference. */
export interface StoredSigningKey {
  kid: string;
  algorithm: string;
  /** The public half, a JSON Web Key as text. */
  publicKey: string;
  /** A reference to the sealed secrets, `secret:<id>`, never the key itself. */
  privateKey: string;
  createdAt: number;
  /** From when it signs. */
  signsFrom: number;
  /** When a newer key took over. */
  retiredAt?: number;
  /** When it was taken out of the published keys. */
  withdrawnAt?: number;
}

/**
 * A service account as it is kept (K6, decision 0056). Its id is also the id of its row among the users, which
 * gives it a name wherever a person's would stand, and of its client, which its tokens hang on through a grant of
 * its own. It has no membership: it belongs to `workspace` by this row alone.
 */
export interface StoredServiceAccount {
  /** Absent for the organization root, including existing accounts. */
  departmentId?: string;
  agentProfile?: OrganizationAgentProfile;
  id: string;
  workspace: string;
  name: string;
  purpose: string;
  /** The member who answers for it. */
  responsible: string;
  /** The scopes it was given: `read`, `write`, `administer`. */
  scopes: string[];
  /** The grant its tokens are made from: revoking it ends them all. */
  grantId: string;
  state: "active" | "disabled";
  version: number;
  createdBy: string;
  createdAt: number;
}

/** A stored account with what is read beside it: names, and when a token of it was last used. */
export interface ServiceAccountEntry extends StoredServiceAccount {
  workspaceName: string;
  responsibleName: string;
  usedAt?: number;
}

/**
 * A credential of a service account. A secret is kept as its SHA-256 and never as itself; a key as its public
 * half. One that was replaced has `expiresAt`, the end of the overlap; one that was revoked has `revokedAt`.
 */
export interface StoredServiceCredential {
  id: string;
  accountId: string;
  kind: "secret" | "key";
  /** For a secret: its SHA-256, in hex. */
  secretHash?: string;
  /** For a key: its public half, a JSON Web Key as text, and the algorithm its signatures use. */
  publicKey?: string;
  algorithm?: string;
  createdBy: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  usedAt?: number;
}

/** How often a credential was presented wrongly under one key: an account, or an address. */
export interface CredentialAttempts { failures: number; lastAt: number; blockedUntil: number }

export interface AppsRepository {
  ensureTaskClient(id: string, now: number): Promise<void>;
  putClient(client: AppClient): Promise<void>;
  client(id: string): Promise<AppClient | undefined>;
  /** Every app that has a grant in the organization or a policy there, for its administrators. Service accounts are not apps and are left out. */
  clientsIn(workspace: string): Promise<{ client: AppClient; policy?: AppPolicy; rules?: OAuthClientPolicyRules; people: number }[]>;
  policy(workspace: string, clientId: string): Promise<AppPolicy | undefined>;
  /** Organization-enforced rules on an outside client (V.8: audience, allowedToolsets, readOnly, blockedSensitivityLabels). */
  policyRules(workspace: string, clientId: string): Promise<OAuthClientPolicyRules | undefined>;
  /** `undefined` takes the organization's word back (when `rules` is also absent, removes the policy row). */
  setPolicy(workspace: string, clientId: string, policy: AppPolicy | undefined, by: string, now: number, rules?: OAuthClientPolicyRules): Promise<void>;

  /** The person's grant to the app in the organization, revoked or not. */
  grantOf(workspace: string, userId: string, clientId: string): Promise<AppGrant | undefined>;
  grant(id: string): Promise<AppGrant | undefined>;
  /** Adds a grant, or replaces the one with the same id. */
  putGrantItem(item: GrantItem, once?: boolean): Promise<void>;
  grantItems(grantId: string): Promise<GrantItem[]>;
  grantItemsOf(userId: string, workspace?: string, app?: string): Promise<GrantItem[]>;
  revokeGrantItem(id: string, now: number): Promise<boolean>;
  /** A single use records the operation, root task and acts that actually consumed the item. */
  recordGrantReceipt(id: string, acts: string[], operation: string, task?: string): Promise<void>;
  bindGrantReceipts(grant: string, operation: string, task: string): Promise<void>;
  grantReceipts(grant: string, operation: string, root?: string, inheritedOperation?: string): Promise<Map<string, string[]>>;
  touchGrantItem(id: string, now: number): Promise<boolean>;
  narrowGrantItem(id: string, acts: string[], expiresAt: number | undefined, confirm: boolean): Promise<void>;
  putGrant(grant: AppGrant): Promise<void>;
  /** A person's grants that stand, with their apps and the name of the organization each is for. */
  grantsOf(userId: string): Promise<{ grant: AppGrant; client: AppClient; workspaceName?: string; trust?: TerminalTrust }[]>;
  /** Active grants to one app in this organization, ordered by grant ID. Includes former members. */
  grantsIn(workspace: string, app: string, after: string, limit: number): Promise<OrganizationAppGrant[]>;
  /** Keeps a trust a person gave on the device sign-in of `code`, the SHA-256 of its device code, for the tokens issued for it. */
  putTrust(trust: TerminalTrust, code: string): Promise<void>;
  /** The trust given on a device sign-in, by its code's id, for issuing its tokens. */
  trustOfCode(code: string): Promise<TerminalTrust | undefined>;
  trust(id: string): Promise<TerminalTrust | undefined>;
  /** Ends every trust of the grant not ended yet, and answers them as they were before. */
  endTrusts(grantId: string, now: number): Promise<TerminalTrust[]>;
  /**
   * Ends every trust not ended yet of the organization's grants, and answers them as they were before, each with its app.
   * It takes part in the transaction it is called in, a setting's change turning trust off.
   */
  endTrustsIn(workspace: string, now: number): Promise<(TerminalTrust & { app: string })[]>;
  /** Takes the grant back, and every token made from it, and ends every trust in its terminals. */
  revokeGrant(id: string, now: number): Promise<void>;

  putCode(code: AppCode): Promise<void>;
  code(id: string): Promise<AppCode | undefined>;
  codeByUserCode(userCode: string): Promise<AppCode | undefined>;
  /** Changes a code's state, only from the state it is expected in, and answers whether it did. */
  moveCode(id: string, from: AppCode["state"], to: AppCode["state"], grantId?: string, approvedAt?: number): Promise<boolean>;
  pollCode(id: string, now: number): Promise<void>;

  /** `credentialId` ties a service account's token to the credential it was asked with, so that revoking the credential ends it. */
  /** `trust` is the terminal trust the token is issued under: a device sign-in's, carried on by its refreshes. */
  /** `signedInAt` is when the person approved the sign-in the token descends from, carried on by its refreshes (BP18, ADP-002); a service account's token has none. */
  putToken(id: string, grantId: string, kind: "access" | "refresh", now: number, expiresAt: number, credentialId?: string, trust?: string, signedInAt?: number): Promise<void>;
  taskDecision(workspace: string, task: string): Promise<"approved" | "ended" | undefined>;
  approveTaskOnce(workspace: string, task: string): Promise<boolean>;
  /** Return the nonce of the standing dispatch, renewing only an expired, unspent reference. Use inside atomically. */
  putTaskReference(id: string, grantId: string, task: string, now: number, expiresAt: number, nonce: string, recipient: string): Promise<string | undefined>;
  /** Replace the hash and lifetime of a live, unused reference in one write. */
  exchangeTaskReference(referenceId: string, tokenId: string, now: number, expiresAt: number, scopes: string[]): Promise<boolean>;
  revokeTaskCredentials(workspace: string, task: string, now: number): Promise<void>;
  /** What a token stands for, by its hash, whether or not it is still good: the caller checks. */
  token(id: string): Promise<TokenHolder | undefined>;
  revokeToken(id: string, now: number): Promise<void>;
  /** Notes that a grant was used, at most once a minute's worth of precision. */
  touchGrant(id: string, now: number): Promise<void>;

  /* ---- service accounts (K6) ---- */

  /** Adds a service account: its row, its name among the users, its client and the grant its tokens hang on, together. */
  createServiceAccount(account: StoredServiceAccount): Promise<void>;
  /**
   * Stores a changed account when its version is `expectedVersion`, with the version after it, and answers whether
   * it did. The name and the scopes follow among the users, the client and the grant.
   */
  updateServiceAccount(account: StoredServiceAccount, expectedVersion: number): Promise<boolean>;
  serviceAccount(id: string): Promise<ServiceAccountEntry | undefined>;
  /** An organization's service accounts, by name. */
  serviceAccountsIn(workspace: string): Promise<ServiceAccountEntry[]>;
  putServiceCredential(credential: StoredServiceCredential): Promise<void>;
  /** An account's credentials that were not revoked, newest first; the caller checks whether one has run out. */
  serviceCredentials(accountId: string): Promise<StoredServiceCredential[]>;
  /**
   * Sets an end to an account's credentials other than `except`, and to the tokens made with them: none of them
   * is good after `at`. One that ends sooner already keeps its end.
   */
  expireServiceCredentials(accountId: string, except: string, at: number): Promise<void>;
  /** Revokes one credential of an account, or all of them, with every token made with them, and answers which. */
  revokeServiceCredentials(accountId: string, credentialId: string | undefined, now: number): Promise<string[]>;
  /** Notes that a credential was used, at most once a minute's worth of precision. */
  touchServiceCredential(id: string, now: number): Promise<void>;
  /** Ends every token of a grant without ending the grant, as disabling a service account does. */
  revokeTokensOf(grantId: string, now: number): Promise<void>;
  /**
   * Ends a grant's tokens as if their time had run out, and answers how many it ended (BP18, ADP-003). Unlike a
   * revocation, a refresh token ended this way is not taken for a copied one when its app presents it: the app is told
   * to sign in again and the grant stands.
   */
  expireTokensOf(grantId: string, now: number): Promise<number>;
  /** Notes that a person signed the grant's app in at `at` (BP18). A later time replaces an earlier one, never the reverse. */
  noteSignIn(grantId: string, at: number): Promise<void>;
  /**
   * The latest sign-in of the grant's app (BP18): what work the app queued, or a session it opened for a WebView,
   * stands on once its tokens are gone. `undefined` for a grant nobody signed in through.
   */
  lastSignInOf(grantId: string): Promise<number | undefined>;

  /** The failed attempts counted under a key. */
  credentialAttempts(key: string): Promise<CredentialAttempts | undefined>;
  /** Counts one more failed attempt, starting again at one when the last was before `resetBefore`, and answers the count. */
  failCredentialAttempt(key: string, now: number, resetBefore: number): Promise<number>;
  /** Refuses the key's attempts until `until`. */
  blockCredentialAttempts(key: string, until: number): Promise<void>;
  clearCredentialAttempts(key: string): Promise<void>;
  /** Remembers a signed assertion's id until it runs out, and answers false when it was presented before. */
  useAssertion(id: string, expiresAt: number): Promise<boolean>;

  /* ---- sign-in apps and signing keys (K8) ---- */

  /** Adds a sign-in app: its client and its own row, together. */
  createSsoApp(app: StoredSsoApp): Promise<void>;
  /** Stores a changed app when its version is `expectedVersion`, with the version after it, and answers whether it did. Its client follows. */
  updateSsoApp(app: StoredSsoApp, expectedVersion: number): Promise<boolean>;
  ssoApp(id: string): Promise<SsoAppEntry | undefined>;
  /** An organization's sign-in apps, by name. */
  ssoAppsIn(workspace: string): Promise<SsoAppEntry[]>;
  /** Removes an app with its client, its people's grants, its codes and its tokens. Answers whether it was there. */
  removeSsoApp(id: string): Promise<boolean>;
  /** The signing keys not withdrawn, the one that signs from the earliest first. */
  signingKeys(): Promise<StoredSigningKey[]>;
  putSigningKey(key: StoredSigningKey): Promise<void>;
  /** Marks the keys other than `except` that sign from `at` or before, and were not retired, as retired at `at`. */
  retireSigningKeys(except: string, at: number): Promise<void>;
  /** Takes every key but `except` out of the published set at `at`, and answers their ids. */
  withdrawSigningKeys(except: string, at: number): Promise<string[]>;
  /** Drops the keys withdrawn, and those retired at `retiredBefore` or before, and answers the references of their private halves. */
  dropSigningKeys(retiredBefore: number): Promise<string[]>;

  /** Drops codes that ran out and tokens that ended long ago. */
  sweep(now: number): Promise<void>;
  /** Deletes stale ungranted dynamically registered clients older than `olderThan` (S3-H3). */
  pruneUnusedClients(olderThan: number): Promise<number>;
  /** Counts ungranted dynamically registered clients currently retained in `oauth_clients` (S3-H3). */
  countUnusedClients(): Promise<number>;
  atomically<T>(change: (store: AppsRepository) => Promise<T>): Promise<T>;
  /**
   * Agents' appointments to one place (AX1), where the store keeps them: beside the grants, with transactions of
   * their own. Without it nobody is appointed. Absent on the store a transaction is handed.
   */
  delegations?: DelegationRepository;
}

export const APPS_REPOSITORY = token<AppsRepository>("identity.apps-repository", "the store of apps, their grants and tokens");
