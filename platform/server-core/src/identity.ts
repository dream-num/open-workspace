import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";
import type { Principal, Session, SignInMethod, User } from "@open-workspace/core/api";
import type { WorkspaceSummary } from "@open-workspace/core/organization";
import { token } from "./module.ts";

/** Independent live credentials are being checked together. Stores may combine simultaneous primary reads. */
export const checkingLiveCredentials = new AsyncLocalStorage<true | "delivery" | "refresh" | "audience">();

/*
 * Who is asking. Every way into the server asks here: its HTTP routes, the collaboration transport and the
 * tools MCP clients call. A rule about who may do what is therefore written once, against a `Principal`.
 *
 * Two things are both called "signing in" and are kept apart:
 *  - People sign in to the workspace. The method varies (a password, an OAuth 2.0 provider, OpenID Connect,
 *    SAML) and the outcome does not: a session for a User. `SignInKind` in platform/core/src/api.ts lists the methods.
 *  - Programs act for a person: an MCP client, a command-line tool. They do not use those methods. The
 *    workspace itself is the OAuth 2.1 authorization server that gives them a token, as MCP requires of a
 *    server that is reached over HTTP.
 * Both end in `identify`: it turns a request's session cookie or bearer token into a Principal.
 *
 * WORKSPACE_AUTH names how people sign in, and apps/api/src/server.ts picks the Identity for it. `local`, below, is a
 * workspace on one's own machine with no accounts. With accounts, the identity module (modules/identity/server)
 * keeps users and sessions and answers from them.
 */
export interface Identity {
  /** The principal a request acts for, or `undefined` when the caller has to sign in first. */
  identify(request?: IncomingMessage): Promise<Principal | undefined>;
  /** Rechecks a specific person's deployment role for pending administrative work. */
  isDeploymentAdministrator?(user: string): Promise<boolean>;
  /** How people can sign in, for the page that asks them to. */
  methods(): SignInMethod[];
  /** What the page is told of the caller: who they are, their organizations and the invitations waiting for them. */
  session(request?: IncomingMessage): Promise<Session>;
  /**
   * Who an app's grant lets it act as now, for work it asked for that runs later (AG-04): `null` once the grant was
   * taken back, the app blocked, or the person left. Absent where nobody signs in with apps. `trust` is the terminal
   * trust the work was asked for under (`Delegation.trust`): it is in the answer only while it still holds. `since` is
   * when the work, or the session it opened, was made: one made at or before an administrator signed the person out
   * of the organization is `null` from then on, even once the app is signed in again (BP18).
   */
  delegation?(grant: string, user: User, trust?: string, since?: number): Promise<Principal | null>;
}

/**
 * The one person of a workspace without accounts. When accounts are turned on, the first person to sign in
 * is given this id, so what the local workspace held is theirs.
 */
export const LOCAL_USER = "local-user";

/**
 * Every request is the one local person and may do everything, in the organization `workspace` names: the
 * deployment's first, with its name as an administrator set it.
 */
export function localIdentity(workspace: () => Promise<WorkspaceSummary>): Identity {
  // A workspace of one's own has one person, who is also the one who administers it.
  const user = { id: LOCAL_USER, name: "Local user" };
  const methods: SignInMethod[] = [{ id: "local", kind: "local", name: "Local workspace" }];
  const identify = async (): Promise<Principal> => ({ user, kind: "person", scopes: ["read", "write", "admin"], workspace: await workspace() });
  return {
    identify,
    isDeploymentAdministrator: async id => id === LOCAL_USER,
    methods: () => methods,
    async session() {
      const principal = await identify();
      return { principal, methods, workspaces: principal.workspace ? [principal.workspace] : [], invitations: [] };
    },
  };
}

/** Who is asking: the identity module provides it when there are accounts, and the server entry binds `localIdentity` otherwise. */
export const IDENTITY = token<Identity>("workspace.identity", "who is asking");
