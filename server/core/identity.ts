import type { IncomingMessage } from "node:http";
import type { Principal, SignInKind, SignInMethod } from "../../shared/api.ts";
import type { Config } from "./config.ts";

/*
 * Who is asking. Every way into the server asks here: its HTTP routes, the collaboration transport and the
 * tools MCP clients call. A rule about who may do what is therefore written once, against a `Principal`.
 *
 * Two things are both called "signing in" and are kept apart:
 *  - People sign in to the workspace. The method varies (a password, an OAuth 2.0 provider, OpenID Connect,
 *    SAML) and the outcome does not: a session for a User. `SignInKind` in shared/api.ts lists the methods.
 *  - Programs act for a person: an MCP client, a command-line tool. They do not use those methods. The
 *    workspace itself is the OAuth 2.1 authorization server that gives them a token, as MCP requires of a
 *    server that is reached over HTTP.
 * Both end in `identify`: it turns a request's session cookie or bearer token into a Principal.
 *
 * Today there is one method, `local`: a workspace on one's own machine, with no accounts. Every request is
 * the one local person and may do everything. WORKSPACE_AUTH names the method; the others are refused at
 * start until they are built, so a server never runs open when it was meant to ask for a sign-in.
 */
export interface Identity {
  /** The principal a request acts for, or `undefined` when the caller has to sign in first. */
  identify(request?: IncomingMessage): Principal | undefined;
  /** How people can sign in, for the page that asks them to. */
  methods(): SignInMethod[];
}

// One person uses a local workspace. Accounts replace this fixed user when the workspace is shared.
const localPerson: Principal = { user: { id: "local-user", name: "Local user" }, kind: "person", scopes: ["read", "write"] };

const planned: SignInKind[] = ["password", "oauth2", "oidc", "saml"];

export function createIdentity(config: Config): Identity {
  if (config.auth === "local") {
    return {
      identify: () => localPerson,
      methods: () => [{ id: "local", kind: "local", name: "Local workspace" }],
    };
  }
  throw new Error((planned as string[]).includes(config.auth)
    ? `WORKSPACE_AUTH=${config.auth}: signing in with ${config.auth} is planned and not built yet. Only "local" works today.`
    : `WORKSPACE_AUTH=${config.auth} is not a way of signing in. Use "local".`);
}
