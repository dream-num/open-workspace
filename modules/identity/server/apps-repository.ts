import type { OrganizationAppGrant } from "@open-workspace/core/developer";
import type { User } from "@open-workspace/core/api";
import { token } from "@open-workspace/server-core/module";

/*
 * What the workspace as an OAuth authorization server keeps (K1): the apps that registered, each organization's
 * policy for them, the grants people gave them, and the codes and tokens made from those grants. Codes and tokens
 * are kept as SHA-256 hashes, so a copy of the database lets no app in. The SQL lives with each database
 * (platform/database/src/sqlite/apps.ts).
 */

/** An app that registered: a public client, which proves itself with PKCE rather than a secret. */
export interface AppClient {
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
  /** The scopes granted, `read`, `write` and `admin`. */
  scopes: string[];
  createdAt: number;
  /** When a token of it was last used. */
  usedAt?: number;
  revokedAt?: number;
}

/**
 * A code waiting to be exchanged: an authorization code (`code`), handed to the app's redirect address, or a device
 * code (`device`), which a program polls with while its person approves it elsewhere.
 */
export interface AppCode {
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
}

/** What a token stands for, as identifying a request needs it. */
export interface TokenHolder {
  kind: "access" | "refresh";
  expiresAt: number;
  revokedAt?: number;
  grant: AppGrant;
  client: AppClient;
  user: User;
}

export interface AppsRepository {
  putClient(client: AppClient): Promise<void>;
  client(id: string): Promise<AppClient | undefined>;
  /** Every app that has a grant in the organization or a policy there, for its administrators. */
  clientsIn(workspace: string): Promise<{ client: AppClient; policy?: AppPolicy; people: number }[]>;
  policy(workspace: string, clientId: string): Promise<AppPolicy | undefined>;
  /** `undefined` takes the organization's word back. */
  setPolicy(workspace: string, clientId: string, policy: AppPolicy | undefined, by: string, now: number): Promise<void>;

  /** The person's grant to the app in the organization, revoked or not. */
  grantOf(workspace: string, userId: string, clientId: string): Promise<AppGrant | undefined>;
  grant(id: string): Promise<AppGrant | undefined>;
  /** Adds a grant, or replaces the one with the same id. */
  putGrant(grant: AppGrant): Promise<void>;
  /** A person's grants that stand, with their apps. */
  grantsOf(userId: string): Promise<{ grant: AppGrant; client: AppClient }[]>;
  /** Active grants to one app in this organization, ordered by grant ID. Includes former members. */
  grantsIn(workspace: string, app: string, after: string, limit: number): Promise<OrganizationAppGrant[]>;
  /** Takes the grant back, and every token made from it. */
  revokeGrant(id: string, now: number): Promise<void>;

  putCode(code: AppCode): Promise<void>;
  code(id: string): Promise<AppCode | undefined>;
  codeByUserCode(userCode: string): Promise<AppCode | undefined>;
  /** Changes a code's state, only from the state it is expected in, and answers whether it did. */
  moveCode(id: string, from: AppCode["state"], to: AppCode["state"], grantId?: string): Promise<boolean>;
  pollCode(id: string, now: number): Promise<void>;

  putToken(id: string, grantId: string, kind: "access" | "refresh", now: number, expiresAt: number): Promise<void>;
  /** What a token stands for, by its hash, whether or not it is still good: the caller checks. */
  token(id: string): Promise<TokenHolder | undefined>;
  revokeToken(id: string, now: number): Promise<void>;
  /** Notes that a grant was used, at most once a minute's worth of precision. */
  touchGrant(id: string, now: number): Promise<void>;

  /** Drops codes that ran out and tokens that ended long ago. */
  sweep(now: number): Promise<void>;
  atomically<T>(change: (store: AppsRepository) => Promise<T>): Promise<T>;
}

export const APPS_REPOSITORY = token<AppsRepository>("identity.apps-repository", "the store of apps, their grants and tokens");
