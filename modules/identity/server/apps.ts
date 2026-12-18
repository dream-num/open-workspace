import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply } from "fastify";
import { routes, TASK_REFERENCE_TOKEN_TYPE, TASK_TOKEN_EXCHANGE, type OAuthClientPolicyRules, type Principal, type Scope, type User } from "@open-workspace/core/api";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { authorizationDetailType, isScopeWide, scopeWideDetail, validAuthorizationDetails, type AuthorizationDetail } from "@open-workspace/core/grant";
import { developerCapabilities, organizationGrantRevoked } from "@open-workspace/core/developer";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { administers, type WorkspaceRole, type WorkspaceSummary } from "@open-workspace/core/organization";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import { OPENID_SCOPE, ssoClaims } from "@open-workspace/core/sign-in-service";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { AuditRecord, AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { taskCredentialLifetime } from "@open-workspace/server-core/config";
import type { AuthenticateTaskBearer, ReadMentionTask } from "@open-workspace/server-core/task-credentials";
import { BoundedRateLimiter, clientIpAddress, parseTrustedProxies, type TransportRequest } from "@open-workspace/server-core/transport";
import { chosen, type Memberships } from "@open-workspace/server-core/memberships";
import type { AppClient, AppCode, AppGrant, AppPolicy, AppsRepository, TerminalTrust, TokenHolder } from "./apps-repository.ts";
import { sessionLifetimes, type AppFacts } from "./session-control.ts";
import type { AccountsRepository, SessionHolder } from "./repository.ts";
import { approvedItems, grantOffers, grantRevoked, recordGrants, revokeAppGrant } from "./grants.ts";
import { basicCredentials, CredentialsError, serviceAccounts } from "./service-accounts.ts";
import { signedInAfter, signInParameters, SignInRefusal, signInScopes, signInService, SigningUnavailable, type SignInParameters } from "./openid.ts";
import type { SsoAppEntry } from "./apps-repository.ts";
import { isDeepStrictEqual } from "node:util";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { taskConsent, taskConsentDigest } from "./task-consent.ts";
import { mentionGrantDetails } from "@open-workspace/server-core/task-credentials";
import { taskTokens } from "./task-tokens.ts";
import { answerTrust, chosenTrust, heldUntil, mayBeTrusted, trustLongest, trustOffer } from "./trust.ts";

/*
 * The workspace as an OAuth 2.1 authorization server for apps and programs (K1; docs/design/clients.md). An app
 * registers itself (RFC 7591) as a public client, which proves itself with PKCE rather than a secret, and sends its
 * person's browser to the authorization endpoint; the page shows who asks for what, in which organization, and the
 * person approves or declines. A program without a browser of its own, such as the command line, asks for a device
 * code instead (RFC 8628) and the person approves it on the page. Either way the person gives the app a grant in
 * one organization, and the app gets tokens for it: an access token for an hour and a refresh token that is replaced
 * each time it is used. Tokens and codes are kept as hashes.
 *
 * What an app may do is what its person may do, narrowed by the grant (AG-02): read, write, and administration
 * only when the grant says `administer`. Every call asks again: whether the grant stands, whether the person still
 * belongs to the organization, and whether the organization allows the app. Taking a grant back, in the person's
 * account page or by an administrator blocking the app, stops its next call (AT-13).
 *
 * The page names the account that is signed in and the organization the grant is for, and the person may give it in
 * another of their organizations instead (K6, AGF-030, decision 0056). An approval carries both back, so that it is
 * for the account and the organization the person was shown; nothing in an app's request chooses either or stands
 * in for the answer. A grant reaches its own organization alone: a person in two approves twice.
 *
 * A service account, an organization's own caller, signs in at the same token endpoint with the client credentials
 * grant (service-accounts.ts). It is not an app: no person can sign in through its client.
 *
 * A sign-in app, a tool an organization's administrators registered, signs people in here with OpenID Connect (K8,
 * openid.ts): the same authorization endpoint, page and token endpoint, with what is its own asked of openid.ts. It
 * comes back only to an address it registered, compared exactly, signs in only its organization's members, and its
 * token reaches the user's details and nothing else.
 */

/** What a grant can name. `administer` lets an app use what its person may administer; nothing does without it. */
export const appScopes = ["read", "write", "administer"] as const;
/** Audit capability names for interactive OAuth consent and token exchanges, which are not capabilities. */
export const OAUTH_CONSENT_AUDIT = "identity.oauth.consent";
export const OAUTH_TOKEN_AUDIT = "identity.oauth.token";
const ACCESS_LIFE = 60 * 60 * 1000;
const REFRESH_LIFE = 30 * 24 * 60 * 60 * 1000;
const CODE_LIFE = 5 * 60 * 1000;
const DEVICE_LIFE = 10 * 60 * 1000;
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const DEVICE_INTERVAL = 5;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
// Letters that cannot be mistaken for one another, as RFC 8628 suggests.
const USER_CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const bearerOf = (header: string) => /^Bearer\s+([\w\-.~+/]+=*)$/i.exec(header)?.[1];
const secret = () => randomBytes(32).toString("base64url");
const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** The organization settings for apps (ADM-06): whether any app may be used, or only those the administrators trust. */
export const appSettings: ConfigDefinition[] = [{
  key: "identity.appAccess", version: 1, type: "enum", options: ["any", "trusted"], label: "Apps people may use",
  description: "any: people may give any app access to their account, apart from apps the administrators blocked. trusted: only apps the administrators trust.",
  default: "any", scopes: ["organization"], effect: "live",
}, taskCredentialLifetime];

/** A redirect address an app may register: HTTPS, a loopback address over HTTP, or a scheme of its own (RFC 8252). */
export function acceptableRedirect(uri: string) {
  if (!URL.canParse(uri)) return false;
  const address = new URL(uri);
  if (address.hash) return false;
  if (address.protocol === "https:") return true;
  if (address.protocol === "http:") return loopback.has(address.hostname);
  return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(address.protocol);
}

/** Whether a redirect address is one the app registered. A loopback address may come back on any port (RFC 8252, section 7.3). */
function registered(client: AppClient, uri: string) {
  if (client.redirectUris.includes(uri)) return true;
  if (!URL.canParse(uri)) return false;
  const asked = new URL(uri);
  if (asked.protocol !== "http:" || !loopback.has(asked.hostname)) return false;
  return client.redirectUris.some((entry) => {
    const known = new URL(entry);
    return known.protocol === "http:" && known.hostname === asked.hostname && known.pathname === asked.pathname && known.search === asked.search;
  });
}

/** Every scope a grant can hold, in the order a grant keeps them: an app's, then a sign-in's (K8). */
const grantOrder: string[] = [...appScopes, OPENID_SCOPE, ...ssoClaims];

/** The scopes asked for, in their order; the default is reading and writing. */
function scopesOf(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") return ["read", "write"];
  if (typeof value !== "string") return undefined;
  const asked = [...new Set(value.split(" ").filter(Boolean))];
  return asked.every((scope) => (appScopes as readonly string[]).includes(scope)) ? appScopes.filter((scope) => asked.includes(scope)) : undefined;
}

/** An OAuth error answer (RFC 6749, section 5.2). */
class OAuthError extends Error {
  readonly error: string;
  readonly status: number;
  constructor(error: string, description: string, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

/** An authorization request as the page hands it back with the person's answer. */
export interface AuthorizationRequest {
  authorization_details?: string;
  response_type?: string; client_id?: string; redirect_uri?: string; scope?: string; state?: string;
  code_challenge?: string; code_challenge_method?: string; resource?: string;
  /** OpenID Connect's, for a sign-in app (K8). `auth_after` is the authorization endpoint's own, made from `prompt=login`. */
  nonce?: string; prompt?: string; max_age?: string; auth_after?: string;
}
/** The parameters of an authorization request the page is handed: whatever else an app adds to its address is dropped. */
const requestParameters = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource", "authorization_details", "nonce", "prompt", "max_age", "auth_after"] as const;
/** The parameters only a sign-in app's request carries (K8): an app's request reaches the page without them. */
const signInOnly: readonly string[] = ["nonce", "prompt", "max_age", "auth_after"];

/** Use the person's visible metadata once for the whole page, including after they switch organizations. */
async function nameConsentResources(items: NonNullable<ConsentRequestView["items"]>, workspace: WorkspaceSummary,
  context: ExecutionContext, catalog?: CapabilityRegistry) {
  const driveKind = (kind: string) => kind === "drive.file" || kind === "drive.folder";
  const names = new Map<string, { name: string; kind: string }>();
  if (catalog && items.some(({ detail }) => detail.resource.id && driveKind(detail.resource.kind))) {
    try {
      const visible = await catalog.execute("drive.file.list", {}, context) as { id: string; name: string; kind: string }[];
      for (const file of visible) names.set(file.id, file);
    } catch (error) {
      if (!(error instanceof WorkspaceError && ["not_found", "forbidden", "not_enabled"].includes(error.code))) throw error;
    }
  }
  for (const item of items) {
    const { kind, id } = item.detail.resource;
    if (kind === "organization.organization" && id === workspace.id) item.resourceName = workspace.name;
    if (id && driveKind(kind)) {
      const file = names.get(id);
      if (file && (kind === "drive.file" || file.kind === "folder")) item.resourceName = file.name;
    }
  }
}

export interface AppsOptions {
  catalog?: CapabilityRegistry;
  /** The page's address: the issuer, and where the person answers. */
  page: URL;
  repository: AppsRepository;
  accounts: AccountsRepository;
  memberships: Memberships;
  configuration?: ConfigurationService;
  readTask?: ReadMentionTask;
  taskKey: () => Buffer;
  mentionable?: () => Mentionable | undefined;
  authorization?: () => Authorization | undefined;
  events?: Events;
  /** Where a service account's sign-ins and refusals are recorded. */
  audit?: AuditRepository;
  /** The person a request's session is, for the page's own steps. */
  holderOf(request: IncomingMessage): Promise<SessionHolder | undefined>;
  /**
   * Whether the session owes `organization` a second step or a security key it did not give (BP18, ADP-010): the
   * session counts where it works, but an app is approved for the organization the request names. Absent: nothing owed.
   */
  owes?(holder: SessionHolder, organization: string): Promise<boolean>;
  /**
   * Whether the person's account itself has nothing that meets what `organization` requires, as at a refresh, where no
   * session is at hand: an app approved before the requirement, or in an enrollment period, stops then (BP18).
   */
  accountOwes?(user: string, organization: string): Promise<boolean>;
  /** Where the private halves of the keys that sign ID tokens are sealed (K8). */
  secrets?: SecretStore;
  /** Ends the session of a request's browser, for signing out from a tool, and answers the cookie that forgets it (K8). */
  endSession(request: IncomingMessage): Promise<string>;
  /** Enforces the organization's encrypted connection policy (BP18, ADP-030). */
  requireEncrypted?(workspace: string, request: TransportRequest | undefined): Promise<void>;
  /** Configured trusted proxy CIDRs for client IP extraction on unauthenticated OAuth endpoints (S3-H3). */
  trustedProxies?: readonly string[];
  /** Upper bound on ungranted dynamically registered clients retained simultaneously (default 500; S3-H3). */
  maxUngrantedDynamicClients?: number;
}

/** The person's grant to the app in their organization, made or widened to `scopes`. */
export async function grantTo(store: AppsRepository, user: string, workspace: string, client: string, scopes: string[], now: number) {
  const known = await store.grantOf(workspace, user, client);
  const kept = known && !known.revokedAt ? known.scopes : [];
  const grant: AppGrant = {
    id: known?.id ?? randomUUID(), workspace, userId: user, clientId: client,
    scopes: grantOrder.filter((scope) => kept.includes(scope) || scopes.includes(scope)), createdAt: known && !known.revokedAt ? known.createdAt : now,
  };
  await store.putGrant(grant);
  // The person approved it now, on the page or for a platform: that is a sign-in of the grant's (BP18).
  await store.noteSignIn(grant.id, now);
  return grant;
}

export function appsServer(options: AppsOptions) {
  const { page, repository, accounts, memberships, configuration } = options;
  const issuer = page.origin;
  function requestedDetails(raw: unknown): AuthorizationDetail[] {
    if (raw === undefined) return [];
    let value = raw;
    if (typeof raw === "string") {
      try { value = JSON.parse(raw); } catch { throw new OAuthError("invalid_authorization_details", "Expected a JSON array of grant requests."); }
    }
    if (!validAuthorizationDetails(value)) throw new OAuthError("invalid_authorization_details", "Invalid open_workspace_grant request.");
    const declarations = options.catalog?.definitions().flatMap(definition => definition.acts ?? []) ?? [];
    for (const detail of value) {
      if (detail.locations?.some(location => location !== issuer && location !== `${issuer}${routes.mcp}`)) {
        throw new OAuthError("invalid_authorization_details", "A location must identify this workspace or its MCP resource.");
      }
      for (const action of detail.actions) {
        const matches = declarations.filter(act => act.act === action && act.resource === detail.resource.kind);
        if (!matches.length) throw new OAuthError("invalid_authorization_details", `No declared act ${action} on ${detail.resource.kind}.`);
        if (matches.some(act => act.reaches?.includes("people")) && !detail.audience) throw new OAuthError("invalid_authorization_details", "This action needs an audience.");
      }
    }
    return value;
  }
  const services = serviceAccounts({
    repository, memberships, configuration, events: options.events, audit: options.audit,
    authorization: options.authorization,
    audiences: [issuer, `${issuer}${routes.oauthToken}`], tokenEndpoint: `${issuer}${routes.oauthToken}`,
    requireEncrypted: options.requireEncrypted,
  });
  /** An app by its id. A service account's client is not one: nobody signs in through it. */
  const appClient = async (id: string | undefined) => {
    if (!id || await repository.serviceAccount(id)) return;
    const client = await repository.client(id);
    return client?.taskOnly ? undefined : client;
  };
  // The workspace as a sign-in service for tools (K8, openid.ts).
  const sso = signInService({
    page, repository, memberships, configuration, secrets: options.secrets, events: options.events, audit: options.audit, holderOf: options.holderOf, endSession: options.endSession,
    requireEncrypted: options.requireEncrypted,
  });
  /** The sign-in app a client is, when an organization's administrators registered it. */
  const ssoApp = async (id: string | undefined) => id ? repository.ssoApp(id) : undefined;
  /** Whether a client may come back to this address: a sign-in app only to one it registered, compared exactly. */
  const returnsTo = async (client: AppClient, uri: string) => await ssoApp(client.id) ? client.redirectUris.includes(uri) : registered(client, uri);

  /** Whether the organization lets people use the app now. */
  async function admitted(workspace: string, clientId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const policy = await repository.policy(workspace, clientId);
    if (policy === "blocked") return { ok: false, reason: "Your organization's administrators have blocked this app." };
    const access = await configuration?.value<string>("identity.appAccess", { organization: workspace }) ?? "any";
    if (access === "trusted" && policy !== "trusted") return { ok: false, reason: "Your organization lets people use only the apps its administrators trust, and this is not one of them." };
    return { ok: true };
  }

  /** Whether `userId` is within an outside client's configured audience rules (V.8). */
  async function inClientAudience(workspace: string, userId: string, rules: OAuthClientPolicyRules | undefined): Promise<boolean> {
    const audience = rules?.audience;
    if (!audience || audience.everyone) return true;
    const users = audience.users ?? [];
    const groups = audience.groups ?? [];
    const departments = audience.departments ?? [];
    if (users.includes(userId)) return true;
    if (groups.length) {
      const mine = new Set(await memberships.groupsOf(workspace, userId).catch(() => []));
      if (groups.some((group) => mine.has(group))) return true;
    }
    if (departments.length) {
      if (memberships.departmentMemberUserIds) {
        for (const deptId of departments) {
          const members: string[] = await memberships.departmentMemberUserIds(workspace, deptId, true).catch(() => [] as string[]);
          if (members.includes(userId)) return true;
        }
      } else if (memberships.departmentChain) {
        const chain = new Set(await memberships.departmentChain(workspace, { user: userId }).catch(() => []));
        if (departments.some((dept) => chain.has(dept))) return true;
      }
    }
    return false;
  }

  async function admittedForUser(workspace: string, clientId: string, userId: string): Promise<{ ok: true; rules?: OAuthClientPolicyRules } | { ok: false; reason: string }> {
    const baseAdmission = await admitted(workspace, clientId);
    if (!baseAdmission.ok) return baseAdmission;
    const rules = await repository.policyRules(workspace, clientId);
    if (!await inClientAudience(workspace, userId, rules)) {
      return { ok: false, reason: "Your organization restricts this outside app or agent to specific people, groups, or departments." };
    }
    return { ok: true, ...(rules ? { rules } : {}) };
  }

  /** An administrator's role in an organization counts for an app only when the grant says `administer`. */
  const roleFor = (role: WorkspaceRole, grant: string[]): WorkspaceRole => administers(role) && !grant.includes("administer") ? "member" : role;

  /** The principal a bearer token stands for: `null` for a token that is not (or no longer) good. */
  async function identify(request: IncomingMessage): Promise<Principal | null | undefined> {
    const header = request.headers.authorization;
    if (!header) return undefined;
    const bearer = bearerOf(header);
    if (!bearer) return null;
    const now = Date.now();
    const held = await repository.token(hash(bearer));
    // A task bearer needs its reach checked by admission. Scope-only routes cannot accept it.
    if (!held || held.kind !== "access" || held.revokedAt || held.expiresAt <= now) return null;
    // A sign-in app's token reaches the user's details alone, never the API or MCP (K8).
    if (held.signIn) return null;
    // The sign-in it descends from has outlived its organization's longest, or that cannot be told: nobody (ADP-002).
    if (await signInOutlived(held, now)) return null;
    // A service account's token is its own: it stands for the account, never for a person.
    const principal = held.service ? await services.standing(held.grant, held.client, held.user, held.service) : await standing(held.grant, held.client, held.user, held.trust);
    if (principal) await repository.touchGrant(held.grant.id, now);
    return principal;
  }

  /**
   * Who a grant lets the app act as now: membership, the organization's word on the app and the person's own rights,
   * read afresh each time. `null` once any of them no longer holds. `trust` is the terminal trust of the token the call
   * holds, or of the work it queued: only that, never the grant's, and only while it holds now (trust.ts).
   */
  async function standing(grant: AppGrant, client: AppClient, user: User, trust?: TerminalTrust): Promise<Principal | null> {
    if (grant.revokedAt) return null;
    const workspace = (await memberships.of(user.id)).find((entry) => entry.id === grant.workspace);
    if (!workspace || !(await admitted(grant.workspace, client.id)).ok) return null;
    const rules = await repository.policyRules(grant.workspace, client.id);
    const audienceOk = await inClientAudience(grant.workspace, user.id, rules);
    const effectiveGrantScopes = rules?.readOnly
      ? grant.scopes.filter((scope) => scope === "read")
      : grant.scopes;
    const scopes: Scope[] = (["read", "write"] as const).filter((scope) => effectiveGrantScopes.includes(scope));
    if (effectiveGrantScopes.includes("administer") && await accounts.isAdministrator(user.id)) scopes.push("admin");
    // A terminal its person trusts is read afresh too, cut to the organization's longest as it is now: "Stop trusting"
    // and a shorter longest hold from the next call (trust.ts).
    const trusted = trust && trust.grant === grant.id && mayBeTrusted(client) ? trust : undefined;
    const trustedUntil = trusted ? heldUntil(trusted, await trustLongest(configuration, grant.workspace), Date.now()) : undefined;
    return {
      user, kind: "person", scopes, workspace: { ...workspace, role: roleFor(workspace.role, effectiveGrantScopes) },
      via: {
        client: client.id, name: client.name, grant: grant.id,
        ...(effectiveGrantScopes.includes("administer") ? { administer: true as const } : {}),
        ...(trusted && trustedUntil ? { trust: trusted.id, trustedUntil } : {}),
        ...(rules ? { rules } : {}),
        ...(!audienceOk ? { audienceRefused: true as const } : {}),
      },
    };
  }

  /**
   * What an app's grant lets it do now as `user`, for work it asked for that runs later (AG-04, AT-13). `trust` is the
   * terminal trust the work was asked for under, read again: the work is trusted only while it holds.
   */
  async function delegation(grantId: string, user: User, trustId?: string, since?: number): Promise<Principal | null> {
    const grant = await repository.grant(grantId);
    if (!grant || grant.userId !== user.id) return null;
    const client = await repository.client(grant.clientId);
    if (!client || await repository.ssoApp(grant.clientId)) return null;
    // Work a service account asked for runs while the account stands, as an app's does while its grant stands.
    const account = await repository.serviceAccount(grant.clientId);
    if (account) return account.grantId === grant.id ? services.standing(grant, client, user, { state: account.state, workspaceName: account.workspaceName }) : null;
    if (client.taskOnly && (await options.mentionable?.()?.get(grant.workspace, user.id, "chat", client.id))?.kind !== "agent") return null;
    // What an app holds without a token, work it queued or a session it opened for a WebView, stands on the app's
    // latest sign-in: an administrator's sign-out ends it, and for an app that administers so does the app length
    // (ADP-002, ADP-003). A grant nobody signs in through, such as a delegation to a chat platform, is not asked.
    // A grant that does not say when its app was signed in is taken for ended. What was made at or before an
    // administrator's sign-out ends with it, even once the app is signed in again.
    const signedInAt = await repository.lastSignInOf(grant.id);
    if (signedInAt === undefined || await lifetimes.delegated({ signedInAt, grant }, factsOf(grant, client), Date.now())) return null;
    if (since !== undefined && await signedOutOf(grant.workspace, user.id, since)) return null;
    return standing(grant, client, user, trustId ? await repository.trust(trustId) : undefined);
  }

  const lifetimes = sessionLifetimes(configuration);
  /** Whether the sign-in a person's token descends from has outlived its organization's longest, or cannot be told (ADP-002). */
  const factsOf = (grant: AppGrant, client: AppClient): AppFacts => ({
    trusted: async () => await repository.policy(grant.workspace, client.id) === "trusted",
    signedOutAt: () => accounts.signedOutAt(grant.workspace, grant.userId),
  });
  const signInOutlived = (held: TokenHolder, now: number) => lifetimes.app(held, factsOf(held.grant, held.client), now);
  /**
   * Whether a sign-in that began at `signedInAt` ended for `user` in `workspace` by an administrator's sign-out (ADP-003).
   * A sign-out that cannot be read, or a sign-in that does not say when it began, is taken for ended.
   */
  async function signedOutOf(workspace: string, user: string, signedInAt: number | undefined) {
    if (signedInAt === undefined) return true;
    const out = await accounts.signedOutAt(workspace, user).catch(() => Number.POSITIVE_INFINITY);
    return out !== undefined && signedInAt <= out;
  }
  const SIGN_IN_AGAIN = () => new OAuthError("login_required", "Sign in again to continue.", 401);
  const STRONGER_SIGN_IN = (organization: string) =>
    new OAuthError("login_required", `${organization} requires 2-Step Verification or a security key that this session did not give. Sign in to ${organization} with it first.`, 401);

  /** Refuses to mint tokens that would be dead at once: from a sign-in an administrator ended since, or past its length. */
  async function exchangeable(grant: AppGrant, signedInAt: number, now: number) {
    const client = await repository.client(grant.clientId);
    const refusal = client && await lifetimes.appRefusal({ signedInAt, grant }, factsOf(grant, client), now);
    if (!client || refusal) throw new OAuthError("invalid_grant", refusal ?? "There is no app with this id.");
    const admission = await admittedForUser(grant.workspace, grant.clientId, grant.userId);
    if (!admission.ok) throw new OAuthError("invalid_grant", admission.reason);
  }

  /**
   * Tokens for a grant: the access token and the refresh token that replaces itself (OAuth 2.1, section 4.3.1). `trust`
   * is the terminal trust of the device sign-in they are issued for, or that the refreshed token carried. `signedInAt`
   * is the sign-in they descend from: when its code was made for a code, which is no later than the person's
   * approval, and the refreshed token's own for a refresh, so that refreshing never makes a sign-in younger and an
   * administrator's sign-out reaches what is minted after it from a sign-in before it (ADP-002, ADP-003).
   */
  async function tokensFor(grant: AppGrant, now: number, trust: TerminalTrust | undefined, signedInAt: number) {
    await repository.noteSignIn(grant.id, signedInAt);
    const access = secret();
    const refresh = secret();
    const carried = trust && trust.grant === grant.id && trust.endedAt === undefined ? trust.id : undefined;
    await repository.putToken(hash(access), grant.id, "access", now, now + ACCESS_LIFE, undefined, carried, signedInAt);
    await repository.putToken(hash(refresh), grant.id, "refresh", now, now + REFRESH_LIFE, undefined, carried, signedInAt);
    // The connection says which organization it is for, so that a client connected twice can show which is which (AGF-030).
    const [organization, rules] = await Promise.all([
      memberships.of(grant.userId).then((list) => list.find((entry) => entry.id === grant.workspace)),
      repository.policyRules(grant.workspace, grant.clientId),
    ]);
    const effectiveScopes = rules?.readOnly ? grant.scopes.filter((scope) => scope === "read") : grant.scopes;
    return {
      access_token: access, token_type: "Bearer", expires_in: ACCESS_LIFE / 1000, refresh_token: refresh, scope: effectiveScopes.join(" "),
      organization_id: grant.workspace, ...(organization ? { organization_name: organization.name } : {}),
    };
  }

  /**
   * What the page needs to ask the person, after checking that the request can be answered at all. The grant would
   * be for the organization the person chose on the page, `wanted`, or else the one their session works in.
   */
  async function described(holder: SessionHolder, asked: { clientId: string; scopes: string[]; details: AuthorizationDetail[]; device?: boolean }, wanted?: string, taskClient?: AppClient) {
    const client = taskClient ?? await appClient(asked.clientId);
    if (!client) throw new OAuthError("invalid_client", "There is no app with this id. Ask its maker to register it again.");
    const workspaces = await memberships.of(holder.user.id);
    if (!workspaces.length) throw new OAuthError("access_denied", "You are not a member of an organization in this workspace yet.");
    const workspace = wanted === undefined ? chosen(workspaces, holder.workspace) : workspaces.find((entry) => entry.id === wanted);
    // An organization the person does not belong to is not theirs to give a grant in, whoever names it.
    if (!workspace) throw new OAuthError("access_denied", "You are not an active member of that organization.", 403);
    // A session older than an administrator's sign-out from that organization gives nothing in it, wherever it works.
    if (await signedOutOf(workspace.id, holder.user.id, holder.signedInAt)) throw SIGN_IN_AGAIN();
    // A session that has not given what that organization requires approves nothing for it, wherever it works.
    if (await options.owes?.(holder, workspace.id)) throw STRONGER_SIGN_IN(workspace.name);
    const admission = await admittedForUser(workspace.id, client.id, holder.user.id);
    // Administration can be given only by someone who administers the organization; read-only clients omit write & administer.
    const scopes = asked.scopes.filter((scope) => {
      if (admission.ok && admission.rules?.readOnly && (scope === "write" || scope === "administer")) return false;
      return scope !== "administer" || administers(workspace.role) || false;
    });
    const reader = await configuration?.snapshot({ organization: workspace.id });
    const items = asked.details.length ? await grantOffers(reader, workspace.id, client.id, asked.details) : undefined;
    // A request for scopes alone would be given one item for everything they allow: the page shows it to be unticked.
    const everything = items ? undefined : (await grantOffers(reader, workspace.id, client.id, [scopeWideDetail]))[0];
    // Only a program in a terminal, which signs in with a device code alone, may be trusted; an app in a browser, or one
    // that could also sign in through one, never is.
    const trust = asked.device && mayBeTrusted(client) ? await trustOffer(reader, workspace.id) : undefined;
    return { client, workspace, workspaces, scopes, items, everything, trust, refusal: admission.ok ? undefined : admission.reason };
  }

  /**
   * What the page needs to ask the person about a sign-in app's request (K8): the organization is the app's, and only
   * its active members sign in; the details are those asked for that the administrators allowed.
   */
  async function describedSignIn(holder: SessionHolder, client: AppClient, app: SsoAppEntry, asked: string[], parameters: SignInParameters) {
    const workspaces = await memberships.of(holder.user.id);
    const membership = workspaces.find((entry) => entry.id === app.workspace);
    const workspace: WorkspaceSummary = membership ?? { id: app.workspace, name: app.workspaceName, role: "guest" };
    if (membership && await signedOutOf(app.workspace, holder.user.id, holder.signedInAt)) throw SIGN_IN_AGAIN();
    if (membership && await options.owes?.(holder, app.workspace)) throw STRONGER_SIGN_IN(membership.name);
    const scopes = asked.filter((scope) => scope === OPENID_SCOPE || app.claims.includes(scope));
    const grant = await repository.grantOf(app.workspace, holder.user.id, app.id);
    const granted = Boolean(grant && !grant.revokedAt && scopes.every((scope) => grant.scopes.includes(scope)))
      && !parameters.prompt.some((value) => value === "consent" || value === "select_account");
    const refusal = membership ? undefined : `${app.name} signs in members of ${app.workspaceName} only, and ${holder.user.email ?? holder.user.name} is not an active member there.`;
    return {
      client, workspace, workspaces: [workspace], scopes, signIn: true as const, granted, refusal,
      reauthenticate: (holder.signedInAt ?? 0) < signedInAfter(parameters, Date.now()),
    };
  }

  /** Checks an authorization request the way the authorization endpoint does, for the page's steps. */
  async function checkedRequest(input: AuthorizationRequest) {
    if (input.response_type !== "code") throw new OAuthError("unsupported_response_type", "Only response_type=code is supported.");
    const client = await appClient(input.client_id);
    if (!client) throw new OAuthError("invalid_client", "There is no app with this id. Ask its maker to register it again.");
    const app = await ssoApp(client.id);
    if (app && app.state !== "active") throw new OAuthError("invalid_client", "Your organization's administrators turned this app off.");
    if (!input.redirect_uri || !await returnsTo(client, input.redirect_uri)) throw new OAuthError("invalid_request", "The app asked to come back to an address it did not register.");
    if (!input.code_challenge || input.code_challenge_method !== "S256" || !/^[\w-]{43,128}$/.test(input.code_challenge)) {
      throw new OAuthError("invalid_request", "The app must use PKCE with S256 (RFC 7636).");
    }
    // A sign-in app asks for openid and the details; an app that registered itself cannot ask for openid at all.
    const scopes = app ? signInScopes(input.scope) : scopesOf(input.scope);
    if (!scopes) {
      throw new OAuthError("invalid_scope", app ? `A sign-in asks for ${OPENID_SCOPE}, and may ask for ${ssoClaims.join(", ")}.` : `The app asked for scopes this workspace does not have. They are: ${appScopes.join(", ")}.`);
    }
    if (app && input.authorization_details !== undefined) throw new OAuthError("invalid_authorization_details", "Sign-in clients request identity claims only.");
    const details = requestedDetails(input.authorization_details);
    const parameters = app ? signInParameters(input) : { prompt: [] };
    if (typeof parameters === "string") throw new OAuthError("invalid_request", parameters);
    return { client, app, details, redirectUri: input.redirect_uri, scopes, challenge: input.code_challenge, parameters };
  }
  type Checked = Awaited<ReturnType<typeof checkedRequest>>;

  /** A code for an approved request, bound to the app, the address, the challenge, and for a sign-in the nonce and when the person signed in. */
  async function codeFor(store: AppsRepository, holder: SessionHolder, checked: Checked, grantId: string, scopes: string[], now: number) {
    const code = secret();
    await store.putCode({
      ...(checked.details.length ? { authorizationDetails: checked.details } : {}),
      id: hash(code), kind: "code", clientId: checked.client.id, scopes, redirectUri: checked.redirectUri, challenge: checked.challenge,
      state: "approved", grantId, createdAt: now, expiresAt: now + CODE_LIFE,
      ...(checked.app ? { authTime: holder.signedInAt ?? now, ...(checked.parameters.nonce !== undefined ? { nonce: checked.parameters.nonce } : {}) } : {}),
    });
    return code;
  }

  const back = (redirectUri: string, values: Record<string, string | undefined>) => {
    const address = new URL(redirectUri);
    for (const [key, value] of Object.entries(values)) if (value !== undefined) address.searchParams.set(key, value);
    return address.href;
  };

  async function revokeTokenGrant(id: string, now: number, requestId: string) {
    await repository.atomically(async store => {
      const grant = await store.grant(id);
      if (grant) await revokeAppGrant(store, options.events, grant, now, { workspace: grant.workspace, actor: SYSTEM_ACTOR, channel: "http", scopes: [], requestId });
    });
  }

  async function grantActor(grant: AppGrant): Promise<ExecutionContext["actor"]> {
    const person = (await memberships.people(grant.workspace, [grant.userId]).catch(() => []))[0];
    return { id: grant.userId, name: person?.name ?? grant.userId, kind: "person" };
  }

  /** Records an interactive OAuth consent or token audit entry by ids alone; never logs codes, verifiers, tokens, or secrets. */
  async function recordOAuthAudit(entry: {
    workspace: string;
    at: number;
    actor: ExecutionContext["actor"];
    channel: ExecutionContext["channel"];
    capability: string;
    outcome: AuditRecord["outcome"];
    requestId: string;
    clientId: string;
    detail: Record<string, unknown>;
  }) {
    await options.audit?.add({
      id: randomUUID(),
      workspace: entry.workspace,
      at: entry.at,
      actor: entry.actor,
      channel: entry.channel,
      capability: entry.capability,
      outcome: entry.outcome,
      requestId: entry.requestId,
      operation: {
        service: "identity",
        resource: { workspace: entry.workspace, type: "identity.app", id: entry.clientId },
        ...{ clientId: entry.clientId, ...entry.detail },
      },
    }).catch(() => undefined);
  }

  /* ---- the token endpoint's grants ---- */
  const consent = taskConsent(options, admitted);
  const tasks = taskTokens(repository, standing, consent.current, async organization =>
    await configuration?.value<number>(taskCredentialLifetime.key, { organization }) ?? taskCredentialLifetime.default, options.taskKey);

  async function exchangeTask(body: Record<string, string | undefined>, raw?: IncomingMessage) {
    if (!body.subject_token || body.subject_token_type !== TASK_REFERENCE_TOKEN_TYPE) {
      throw new OAuthError("invalid_request", "A subject_token and its task reference type are required.");
    }
    if (body.requested_token_type && body.requested_token_type !== ACCESS_TOKEN_TYPE) {
      throw new OAuthError("invalid_request", "A task reference can be exchanged only for an access token.");
    }
    if (body.actor_token || body.actor_token_type) throw new OAuthError("invalid_request", "The task already identifies its actor.");
    if (!body.client_id) throw new OAuthError("invalid_request", "client_id is needed: the connector's client, as the task's message names it.");
    if ((body.resource && body.resource !== issuer && body.resource !== issuer + routes.mcp)
      || (body.audience && body.audience !== issuer)) throw new OAuthError("invalid_target", "This token is for this workspace.");
    const access = await tasks.exchange(body.subject_token, body.client_id, body.scope, async workspace => {
      await options.requireEncrypted?.(workspace, raw);
    });
    if (access === "invalid_scope") throw new OAuthError("invalid_scope", "The requested scopes exceed this task's grant.");
    if (!access) throw new OAuthError("invalid_grant", "The task reference is no longer valid.");
    return { access_token: access.access, token_type: "Bearer", issued_token_type: ACCESS_TOKEN_TYPE,
      expires_in: access.seconds, scope: access.scopes.join(" ") };
  }

  async function exchangeCode(body: Record<string, string | undefined>, now: number, request: { secret?: string; address: string; id: string; raw?: IncomingMessage }) {
    // A sign-in app proves itself first, with its secret or, a public one, with none; nothing about the code is said before.
    const app = await ssoApp(body.client_id);
    if (app) {
      try {
        await sso.authenticate(app, request.secret, request.address, now);
      } catch (error) {
        if (error instanceof SignInRefusal) {
          await recordOAuthAudit({
            workspace: app.workspace, at: now, actor: SYSTEM_ACTOR, channel: "http",
            capability: OAUTH_TOKEN_AUDIT, outcome: error.status === 429 ? "rate_limited" : "forbidden",
            requestId: request.id, clientId: app.id,
            detail: { grantType: "authorization_code", reason: error.status === 429 ? "rate_limited" : "invalid_client" },
          });
        }
        throw error;
      }
      await sso.keys.current(now);
    }
    const code = body.code ? await repository.code(hash(body.code)) : undefined;
    if (!code || code.kind !== "code" || code.clientId !== body.client_id) {
      if (app) {
        await recordOAuthAudit({
          workspace: app.workspace, at: now, actor: SYSTEM_ACTOR, channel: "http",
          capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId: request.id, clientId: app.id,
          detail: { grantType: "authorization_code", reason: "invalid_code" },
        });
      }
      throw new OAuthError("invalid_grant", "The code is not one this app was given.");
    }
    const grant = code.grantId ? await repository.grant(code.grantId) : undefined;
    const auditCodeFailure = async (reason: string) => {
      if (!grant) return;
      await recordOAuthAudit({
        workspace: grant.workspace, at: now, actor: await grantActor(grant), channel: "http",
        capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId: request.id, clientId: grant.clientId,
        detail: { grantId: grant.id, grantType: "authorization_code", reason },
      });
    };
    if (code.state === "used") {
      // A code used twice was stolen or replayed: what it gave goes with it (OAuth 2.1, section 4.1.3).
      if (code.grantId) await revokeTokenGrant(code.grantId, now, request.id);
      await auditCodeFailure("code_replayed");
      throw new OAuthError("invalid_grant", "The code was used already.");
    }
    if (code.expiresAt <= now) {
      await auditCodeFailure("code_expired");
      throw new OAuthError("invalid_grant", "The code ran out. Sign in again.");
    }
    if (code.redirectUri !== body.redirect_uri) {
      await auditCodeFailure("redirect_uri_mismatch");
      throw new OAuthError("invalid_grant", "redirect_uri is not the one the code was asked with.");
    }
    const verifier = body.code_verifier ?? "";
    if (!/^[\w\-.~]{43,128}$/.test(verifier) || createHash("sha256").update(verifier).digest("base64url") !== code.challenge) {
      await auditCodeFailure("invalid_pkce_verifier");
      throw new OAuthError("invalid_grant", "code_verifier does not match the code's challenge.");
    }
    if (!grant || grant.revokedAt) {
      await auditCodeFailure("grant_revoked");
      throw new OAuthError("invalid_grant", "The code was used already.");
    }
    try {
      await options.requireEncrypted?.(grant.workspace, request.raw);
    } catch (error) {
      if (isWorkspaceError(error)) await auditCodeFailure("encrypted_required");
      throw error;
    }
    if (!await repository.moveCode(code.id, "approved", "used")) {
      await auditCodeFailure("code_replayed");
      throw new OAuthError("invalid_grant", "The code was used already.");
    }
    if (app) return signedIn(app, grant, code, now, request.id);
    try {
      await exchangeable(grant, code.createdAt, now);
    } catch (error) {
      await auditCodeFailure("session_ended");
      throw error;
    }
    const issued = await tokensFor(grant, now, undefined, code.createdAt);
    await recordOAuthAudit({
      workspace: grant.workspace, at: now, actor: await grantActor(grant), channel: "http",
      capability: OAUTH_TOKEN_AUDIT, outcome: "done", requestId: request.id, clientId: grant.clientId,
      detail: { grantId: grant.id, grantType: "authorization_code", scopes: grant.scopes },
    });
    return issued;
  }

  /**
   * What a sign-in app gets for its code (K8): an access token for the user's details, for an hour, and the ID token.
   * No refresh token: the tool signs the person in again. The person must still be an active member of the app's organization.
   */
  async function signedIn(app: SsoAppEntry, grant: AppGrant, code: AppCode, now: number, requestId: string) {
    if (grant.workspace !== app.workspace || !await sso.member(app, grant.userId)) {
      await recordOAuthAudit({
        workspace: app.workspace, at: now, actor: await grantActor(grant), channel: "http",
        capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId, clientId: app.id,
        detail: { grantId: grant.id, grantType: "authorization_code", reason: "not_a_member" },
      });
      throw new OAuthError("invalid_grant", "The person is no longer a member of the app's organization.");
    }
    // A code from a sign-in an administrator ended since is no sign-in any more.
    if (await signedOutOf(app.workspace, grant.userId, code.authTime ?? code.createdAt)) {
      await recordOAuthAudit({
        workspace: app.workspace, at: now, actor: await grantActor(grant), channel: "http",
        capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId, clientId: app.id,
        detail: { grantId: grant.id, grantType: "authorization_code", reason: "session_ended" },
      });
      throw new OAuthError("invalid_grant", "An administrator of the organization signed you out. Sign in again.");
    }
    const access = secret();
    await repository.putToken(hash(access), grant.id, "access", now, now + ACCESS_LIFE);
    const held = (await repository.token(hash(access)))!;
    const scopes = code.scopes.filter((scope) => scope === OPENID_SCOPE || app.claims.includes(scope));
    const idToken = await sso.idToken(app, held.user, held.emailVerified === true, scopes, code, access, now);
    await repository.touchGrant(grant.id, now);
    await sso.recordSignIn(app, held.user, grant.id, requestId, now);
    await recordOAuthAudit({
      workspace: app.workspace, at: now, actor: { id: held.user.id, name: held.user.name, kind: "person" }, channel: "http",
      capability: OAUTH_TOKEN_AUDIT, outcome: "done", requestId, clientId: app.id,
      detail: { grantId: grant.id, grantType: "authorization_code", scopes },
    });
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_LIFE / 1000, scope: scopes.join(" "), id_token: idToken };
  }

  async function refresh(body: Record<string, string | undefined>, now: number, requestId: string, raw?: IncomingMessage) {
    const held = body.refresh_token ? await repository.token(hash(body.refresh_token)) : undefined;
    if (!held || held.kind !== "refresh" || held.client.id !== body.client_id) {
      if (held && held.kind === "refresh") {
        await recordOAuthAudit({
          workspace: held.grant.workspace, at: now, actor: { id: held.user.id, name: held.user.name, kind: "person" }, channel: "http",
          capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId, clientId: held.client.id,
          detail: { grantId: held.grant.id, grantType: "refresh_token", reason: "client_mismatch" },
        });
      }
      throw new OAuthError("invalid_grant", "The refresh token is not one this app was given.");
    }
    const actor: ExecutionContext["actor"] = { id: held.user.id, name: held.user.name, kind: "person" };
    const auditRefreshFailure = (reason: string) => recordOAuthAudit({
      workspace: held.grant.workspace, at: now, actor, channel: "http",
      capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId, clientId: held.client.id,
      detail: { grantId: held.grant.id, grantType: "refresh_token", reason },
    });
    if (held.revokedAt) {
      // A refresh token used after it was replaced was copied: the grant ends (OAuth 2.1, section 4.3.1).
      await revokeTokenGrant(held.grant.id, now, requestId);
      await auditRefreshFailure("token_replayed");
      throw new OAuthError("invalid_grant", "The refresh token was used already. Sign in again.");
    }
    if (held.expiresAt <= now || held.grant.revokedAt) {
      await auditRefreshFailure(held.grant.revokedAt ? "grant_revoked" : "token_expired");
      throw new OAuthError("invalid_grant", "The grant has ended. Sign in again.");
    }
    try {
      await options.requireEncrypted?.(held.grant.workspace, raw);
    } catch (error) {
      if (isWorkspaceError(error)) await auditRefreshFailure("encrypted_required");
      throw error;
    }
    const userAdmission = await admittedForUser(held.grant.workspace, held.client.id, held.grant.userId);
    if (!userAdmission.ok) {
      await auditRefreshFailure("app_blocked");
      throw new OAuthError("invalid_grant", userAdmission.reason);
    }
    // The organization asks for a new sign-in after so many hours: a refresh does not stand in for one (ADP-002).
    const refusal = await lifetimes.appRefusal(held, factsOf(held.grant, held.client), now);
    if (refusal || held.signedInAt === undefined) {
      await auditRefreshFailure("session_ended");
      throw new OAuthError("invalid_grant", refusal ?? "Sign in again.");
    }
    // The person now owes the organization a second step or a security key their account does not have (ADP-010).
    if (await options.accountOwes?.(held.grant.userId, held.grant.workspace).catch(() => true)) {
      await auditRefreshFailure("stronger_signin_required");
      throw new OAuthError("invalid_grant", "The organization requires 2-Step Verification or a security key that this account does not have yet. Sign in to the workspace and set it up, then sign this app in again.");
    }
    await repository.revokeToken(hash(body.refresh_token!), now);
    const issued = await tokensFor(held.grant, now, held.trust, held.signedInAt);
    await recordOAuthAudit({
      workspace: held.grant.workspace, at: now, actor, channel: "http",
      capability: OAUTH_TOKEN_AUDIT, outcome: "done", requestId, clientId: held.client.id,
      detail: { grantId: held.grant.id, grantType: "refresh_token", scopes: held.grant.scopes },
    });
    return issued;
  }

  async function exchangeDevice(body: Record<string, string | undefined>, now: number, requestId: string, raw?: IncomingMessage) {
    const code = body.device_code ? await repository.code(hash(body.device_code)) : undefined;
    if (!code || code.kind !== "device" || code.clientId !== body.client_id) throw new OAuthError("invalid_grant", "The device code is not one this app was given.");
    if (code.expiresAt <= now) throw new OAuthError("expired_token", "The code ran out. Start again.");
    if (code.state === "denied") throw new OAuthError("access_denied", "The person declined.");
    if (code.state === "pending") {
      const early = code.polledAt !== undefined && now - code.polledAt < DEVICE_INTERVAL * 1000;
      await repository.pollCode(code.id, now);
      throw new OAuthError(early ? "slow_down" : "authorization_pending", early ? "Ask less often." : "The person has not answered yet.");
    }
    const grant = code.grantId ? await repository.grant(code.grantId) : undefined;
    const auditDeviceFailure = async (reason: string) => {
      if (!grant) return;
      await recordOAuthAudit({
        workspace: grant.workspace, at: now, actor: await grantActor(grant), channel: "http",
        capability: OAUTH_TOKEN_AUDIT, outcome: "forbidden", requestId, clientId: grant.clientId,
        detail: { grantId: grant.id, grantType: "device_code", reason },
      });
    };
    if (!grant || grant.revokedAt) {
      await auditDeviceFailure("grant_revoked");
      throw new OAuthError("invalid_grant", "The code was used already.");
    }
    try {
      await options.requireEncrypted?.(grant.workspace, raw);
    } catch (error) {
      if (isWorkspaceError(error)) await auditDeviceFailure("encrypted_required");
      throw error;
    }
    if (!await repository.moveCode(code.id, "approved", "used")) {
      await auditDeviceFailure("code_replayed");
      throw new OAuthError("invalid_grant", "The code was used already.");
    }
    // The trust its person gave on this sign-in, if any, is carried by its tokens alone.
    // A device sign-in counts from its person's approval, not from when the program asked.
    const signedInAt = code.approvedAt ?? code.createdAt;
    try {
      await exchangeable(grant, signedInAt, now);
    } catch (error) {
      await auditDeviceFailure("session_ended");
      throw error;
    }
    const issued = await tokensFor(grant, now, await repository.trustOfCode(code.id), signedInAt);
    await recordOAuthAudit({
      workspace: grant.workspace, at: now, actor: await grantActor(grant), channel: "http",
      capability: OAUTH_TOKEN_AUDIT, outcome: "done", requestId, clientId: grant.clientId,
      detail: { grantId: grant.id, grantType: "device_code", scopes: grant.scopes },
    });
    return issued;
  }

  function serve(app: FastifyInstance) {
    sso.serve(app);
    const metadata = {
      issuer,
      authorization_endpoint: `${issuer}${routes.oauthAuthorize}`,
      token_endpoint: `${issuer}${routes.oauthToken}`,
      registration_endpoint: `${issuer}${routes.oauthRegister}`,
      revocation_endpoint: `${issuer}${routes.oauthRevoke}`,
      device_authorization_endpoint: `${issuer}${routes.oauthDevice}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT, "client_credentials", TASK_TOKEN_EXCHANGE],
      code_challenge_methods_supported: ["S256"],
      // Apps are public clients; a service account proves itself with its secret or a signed assertion (K6).
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["EdDSA", "ES256"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_details_types_supported: [authorizationDetailType],
      scopes_supported: [...appScopes],
      authorization_response_iss_parameter_supported: true,
    };
    const resource = {
      resource: `${issuer}${routes.mcp}`, authorization_servers: [issuer], scopes_supported: [...appScopes], bearer_methods_supported: ["header"],
      resource_name: "Open Workspace",
    };
    app.get(routes.oauthMetadata, { schema: { hide: true } }, async (_request, reply) => reply.header("Cache-Control", "public, max-age=3600").send(metadata));
    // RFC 9728 puts the resource's path after the well-known name; the bare name answers for the whole server.
    for (const path of [routes.resourceMetadata, `${routes.resourceMetadata}${routes.mcp}`]) {
      app.get(path, { schema: { hide: true } }, async (_request, reply) => reply.header("Cache-Control", "public, max-age=3600").send(resource));
    }

    // The OAuth endpoints take forms as RFC 6749 has them, and JSON as well.
    const oauthTrustedProxy = parseTrustedProxies(options.trustedProxies ?? []);
    const oauthRateLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxBuckets: 10_000 });
    const OAUTH_BODY_LIMIT = 16 * 1024;
    const OAUTH_REGISTER_LIMIT_IP = 30;
    const OAUTH_DEVICE_LIMIT_IP = 40;
    const OAUTH_TOKEN_LIMIT_IP = 120;
    const OAUTH_REVOKE_LIMIT_IP = 60;
    const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
    const maxUnusedClients = options.maxUngrantedDynamicClients ?? 500;
    const checkOAuthRateLimit = (request: { raw: IncomingMessage }, reply: FastifyReply, bucket: string, limit: number): boolean => {
      const ip = clientIpAddress(request.raw, oauthTrustedProxy);
      const checked = oauthRateLimiter.check(`${bucket}:ip:${ip}`, limit);
      if (!checked.allowed) {
        reply.code(429).header("Cache-Control", "no-store").header("Retry-After", String(checked.retryAfterSeconds)).send({
          error: "temporarily_unavailable",
          error_description: "Too many OAuth requests. Try again later.",
        });
        return false;
      }
      return true;
    };
    void app.register(async (scope) => {
      scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      });
      const send = (reply: FastifyReply, error: unknown) => {
        if (error instanceof OAuthError) return reply.code(error.status).header("Cache-Control", "no-store").send({ error: error.error, error_description: error.message });
        if (error instanceof WorkspaceError) return reply.code(error.code === "unavailable" ? 503 : 403).header("Cache-Control", "no-store").send({ error: error.code === "unavailable" ? "temporarily_unavailable" : "access_denied", error_description: error.message });
        throw error;
      };
      const bodyOf = (body: unknown): Record<string, string | undefined> =>
        Object.fromEntries(Object.entries(body && typeof body === "object" ? body : {}).map(([key, value]) => [key, typeof value === "string" ? value : value === undefined ? undefined : String(value)]));

      scope.post(routes.oauthRegister, {
        bodyLimit: OAUTH_BODY_LIMIT,
        schema: { summary: "Register an app", description: "Dynamic client registration (RFC 7591) for public clients.", tags: ["oauth"] },
      }, async (request, reply) => {
        if (!checkOAuthRateLimit(request, reply, "oauth-register", OAUTH_REGISTER_LIMIT_IP)) return;
        const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
        const name = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 100) : "";
        const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((uri): uri is string => typeof uri === "string") : [];
        const grants = Array.isArray(body.grant_types) ? body.grant_types.map(String) : ["authorization_code", "refresh_token"];
        const fail = (message: string, error = "invalid_client_metadata") => reply.code(400).send({ error, error_description: message });
        if (!name) return fail("client_name is needed: people are shown it before they give the app access.");
        if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") return fail("Only public clients register here: token_endpoint_auth_method must be none.");
        if (grants.some((grant) => !["authorization_code", "refresh_token", DEVICE_GRANT].includes(grant))) return fail("grant_types may name authorization_code, refresh_token and the device code grant.");
        if (grants.includes("authorization_code") && !uris.length) return fail("redirect_uris is needed for the authorization code grant.", "invalid_redirect_uri");
        if (uris.length > 10 || uris.some((uri) => !acceptableRedirect(uri))) {
          return fail("Each redirect address must use HTTPS, a loopback address over HTTP, or a scheme of the app's own (RFC 8252).", "invalid_redirect_uri");
        }
        const now = Date.now();
        await repository.sweep(now);
        await repository.pruneUnusedClients?.(now - UNUSED_CLIENT_TTL_MS);
        const unusedCount = await repository.countUnusedClients?.();
        if (unusedCount !== undefined && unusedCount >= maxUnusedClients) {
          return reply.code(429).header("Cache-Control", "no-store").header("Retry-After", "60").send({
            error: "temporarily_unavailable",
            error_description: "Dynamic client registration capacity is full. Try again later.",
          });
        }
        const client: AppClient = { id: randomUUID(), name, redirectUris: uris, createdAt: now, ...(typeof body.client_uri === "string" && acceptableRedirect(body.client_uri) ? { uri: body.client_uri } : {}) };
        await repository.putClient(client);
        return reply.code(201).header("Cache-Control", "no-store").send({
          client_id: client.id, client_id_issued_at: Math.floor(now / 1000), client_name: client.name, redirect_uris: client.redirectUris,
          grant_types: grants, response_types: grants.includes("authorization_code") ? ["code"] : [], token_endpoint_auth_method: "none",
          ...(client.uri ? { client_uri: client.uri } : {}),
        });
      });

      // The browser comes here from the app; the page asks the person, with the request's parameters after its hash.
      scope.get<{ Querystring: AuthorizationRequest }>(routes.oauthAuthorize, { schema: { summary: "Authorize an app", tags: ["oauth"], hide: true } }, async (request, reply) => {
        const query = request.query;
        reply.header("Cache-Control", "no-store");
        // An app or an address that cannot be trusted is sent nothing (RFC 6749, section 4.1.2.1).
        const client = await appClient(query.client_id);
        const refuse = (message: string) => reply.code(400).type("text/plain; charset=utf-8").send(`This app's request cannot be used: ${message}`);
        if (!client) return refuse("there is no app with this id. Ask its maker to register it again.");
        if ((await ssoApp(client.id))?.state === "disabled") return refuse("your organization's administrators turned this app off.");
        if (!query.redirect_uri || !await returnsTo(client, query.redirect_uri)) return refuse("the app asked to come back to an address it did not register.");
        let checked: Checked;
        try {
          checked = await checkedRequest({ ...query, auth_after: undefined });
        } catch (error) {
          if (error instanceof OAuthError) return reply.redirect(back(query.redirect_uri, { error: error.error, error_description: error.message, state: query.state, iss: issuer }));
          throw error;
        }
        // prompt=none is answered here, without the page (OpenID Connect Core 1.0, 3.1.2.1).
        if (checked.app && checked.parameters.prompt.includes("none")) return reply.redirect(await silently(request.raw, checked, query.state));
        const address = new URL(page);
        // Only the request's own parameters reach the page: an app's address cannot carry an answer, an account or an organization.
        // `auth_after` is this endpoint's own: prompt=login and max_age ask for a sign-in after a time it sets now.
        const names = checked.app ? requestParameters.filter((name) => name !== "auth_after") : requestParameters.filter((name) => !signInOnly.includes(name));
        const kept = names.flatMap((name): [string, string][] => typeof query[name] === "string" ? [[name, query[name]]] : []);
        if (checked.app && (checked.parameters.prompt.includes("login") || checked.parameters.maxAge !== undefined)) {
          kept.push(["auth_after", String(signedInAfter(checked.parameters, Date.now()))]);
        }
        address.hash = `/authorize?${new URLSearchParams(kept)}`;
        return reply.redirect(address.href);
      });

      scope.post(routes.oauthToken, {
        bodyLimit: OAUTH_BODY_LIMIT,
        schema: { summary: "Get tokens", description: "Exchange an authorization code, refresh token, device code, service credential or one-use mention task reference.", tags: ["oauth"] },
      }, async (request, reply) => {
        if (!checkOAuthRateLimit(request, reply, "oauth-token", OAUTH_TOKEN_LIMIT_IP)) return;
        const body = bodyOf(request.body);
        const now = Date.now();
        if (body.grant_type === "client_credentials") {
          try {
            const answer = await services.exchange(body, { authorization: request.headers.authorization, address: request.ip, id: request.id, raw: request.raw });
            return await reply.header("Cache-Control", "no-store").header("Pragma", "no-cache").send(answer);
          } catch (error) {
            if (!(error instanceof CredentialsError)) throw error;
            reply.code(error.status).header("Cache-Control", "no-store");
            if (error.status === 401) reply.header("WWW-Authenticate", "Basic realm=\"service accounts\"");
            if (error.retryAfter !== undefined) reply.header("Retry-After", String(error.retryAfter));
            return reply.send({ error: error.error, error_description: error.message });
          }
        }
        try {
          // A sign-in app may prove itself with HTTP Basic, which names the client too (RFC 6749, 2.3.1).
          const basic = basicCredentials(request.headers.authorization);
          if (basic && body.client_id && basic.id !== body.client_id) throw new OAuthError("invalid_client", "client_id does not match the credential.", 401);
          if (basic) body.client_id = basic.id;
          if (body.grant_type === TASK_TOKEN_EXCHANGE) {
            return reply.header("Cache-Control", "no-store").header("Pragma", "no-cache").send(await exchangeTask(body, request.raw));
          }
          if (!body.client_id) throw new OAuthError("invalid_client", "client_id is needed.", 401);
          const presented = { secret: basic?.secret ?? body.client_secret, address: request.ip, id: request.id, raw: request.raw };
          const answer = body.grant_type === "authorization_code" ? await exchangeCode(body, now, presented)
            : body.grant_type === "refresh_token" ? await refresh(body, now, request.id, request.raw)
              : body.grant_type === DEVICE_GRANT ? await exchangeDevice(body, now, request.id, request.raw)
                : (() => { throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code, refresh_token, the device code grant or client_credentials."); })();
          return reply.header("Cache-Control", "no-store").header("Pragma", "no-cache").send(answer);
        } catch (error) {
          if (error instanceof SignInRefusal) {
            reply.code(error.status).header("Cache-Control", "no-store");
            if (error.status === 401) reply.header("WWW-Authenticate", "Basic realm=\"sign-in apps\"");
            if (error.retryAfter !== undefined) reply.header("Retry-After", String(error.retryAfter));
            return reply.send({ error: error.error, error_description: error.message });
          }
          if (error instanceof SigningUnavailable) {
            console.warn(`Signing an ID token is not possible: ${error.message}`);
            return reply.code(503).header("Cache-Control", "no-store").send({ error: "temporarily_unavailable", error_description: "This workspace cannot sign ID tokens now." });
          }
          return send(reply, error);
        }
      });

      scope.post(routes.oauthRevoke, {
        bodyLimit: OAUTH_BODY_LIMIT,
        schema: { summary: "Revoke a token", description: "RFC 7009. Revoking a refresh token ends its grant.", tags: ["oauth"] },
      }, async (request, reply) => {
        if (!checkOAuthRateLimit(request, reply, "oauth-revoke", OAUTH_REVOKE_LIMIT_IP)) return;
        const body = bodyOf(request.body);
        const now = Date.now();
        const held = body.token ? await repository.token(hash(body.token)) : undefined;
        if (held && (!body.client_id || body.client_id === held.client.id)) {
          if (held.kind === "refresh") await revokeTokenGrant(held.grant.id, now, request.id);
          else await repository.revokeToken(hash(body.token!), now);
        }
        // The answer is the same whether or not the token was known (RFC 7009, section 2.2).
        return reply.code(200).send({});
      });

      scope.post(routes.oauthDevice, {
        bodyLimit: OAUTH_BODY_LIMIT,
        schema: { summary: "Start a device sign-in", description: "RFC 8628: a code for the person to approve on the page.", tags: ["oauth"] },
      }, async (request, reply) => {
        if (!checkOAuthRateLimit(request, reply, "oauth-device", OAUTH_DEVICE_LIMIT_IP)) return;
        const body = bodyOf(request.body);
        try {
          const client = await appClient(body.client_id);
          // A sign-in app signs people in through their browser, never with a device code.
          if (!client || await ssoApp(client.id)) throw new OAuthError("invalid_client", "There is no app with this id.", 401);
          const scopes = scopesOf(body.scope);
          if (!scopes) throw new OAuthError("invalid_scope", `The scopes are: ${appScopes.join(", ")}.`);
          const now = Date.now();
          const details = requestedDetails((request.body as { authorization_details?: unknown })?.authorization_details);
          const deviceCode = secret();
          const letters = randomBytes(8);
          const userCode = [...letters].map((byte) => USER_CODE_LETTERS[byte % USER_CODE_LETTERS.length]).join("").replace(/^(.{4})/, "$1-");
          await repository.sweep(now);
          await repository.putCode({ id: hash(deviceCode), kind: "device", clientId: client.id, scopes, ...(details.length ? { authorizationDetails: details } : {}), userCode, state: "pending", createdAt: now, expiresAt: now + DEVICE_LIFE });
          const verification = new URL(page);
          verification.hash = "/device";
          const complete = new URL(page);
          complete.hash = `/device?code=${userCode}`;
          return reply.header("Cache-Control", "no-store").send({
            device_code: deviceCode, user_code: userCode, verification_uri: verification.href, verification_uri_complete: complete.href,
            expires_in: DEVICE_LIFE / 1000, interval: DEVICE_INTERVAL,
          });
        } catch (error) { return send(reply, error); }
      });
    });

    // The page's own steps: what to ask the person, and their answer. Only the workspace's own page, signed in, takes them.
    // `workspace` is the organization the person chose on the page; `account` is who the page showed as signed in.
    type Asked = AuthorizationRequest & { userCode?: string; selected?: unknown; approve?: boolean; workspace?: string; account?: string; trust?: unknown };
    const wanted = (body: Asked) => typeof body.workspace === "string" && body.workspace ? body.workspace : undefined;
    const pageRequest = async (raw: IncomingMessage, body: Asked) => {
      const holder = await options.holderOf(raw);
      if (!holder) throw new OAuthError("login_required", "Sign in to answer the app.", 401);
      if (body.response_type === "task_consent") {
        if (!body.resource || !body.state || !body.client_id || body.redirect_uri || body.userCode || (body.workspace && body.workspace !== body.resource)) {
          throw new OAuthError("invalid_request", "This request must be answered in the task's organization.");
        }
        const task = await consent.current({ workspace: body.resource, task: body.state, client: body.client_id, person: holder.user.id }, "consent");
        if (!consent.awaitingGrant(task)) throw new OAuthError("access_denied", "This task cannot request consent.", 403);
        const details = requestedDetails(mentionGrantDetails(task));
        if (body.nonce !== taskConsentDigest(details) || (body.authorization_details !== undefined && !isDeepStrictEqual(requestedDetails(body.authorization_details), details))) throw new OAuthError("invalid_authorization_details", "The request must match the task's thread and files.");
        const client = await repository.client(task.connector);
        if (!client?.taskOnly) throw new OAuthError("invalid_client", "The task's connector is unavailable.");
        const found = await described(holder, { clientId: client.id, scopes: ["read", "write"], details }, task.workspace, client);
        if (found.workspace.role === "guest") throw new OAuthError("access_denied", "Only a member can approve this task.", 403);
        return { holder, ...found, workspaces: [found.workspace], task: task.id, taskReturn: "/#/chat/" + encodeURIComponent(task.conversation) + "/task/" + encodeURIComponent(task.id) };
      }
      if (body.userCode !== undefined) {
        const code = await repository.codeByUserCode(String(body.userCode).toUpperCase().replace(/[^A-Z]/g, "").replace(/^(.{4})/, "$1-"));
        if (!code || code.kind !== "device" || code.state !== "pending" || code.expiresAt <= Date.now()) {
          throw new OAuthError("invalid_request", "That code is not waiting for an answer. Check it, or start again in the program.", 404);
        }
        return { holder, device: code, ...await described(holder, { clientId: code.clientId, scopes: code.scopes, details: requestedDetails(code.authorizationDetails), device: true }, wanted(body)) };
      }
      const checked = await checkedRequest(body);
      if (checked.app) return { holder, checked, ...await describedSignIn(holder, checked.client, checked.app, checked.scopes, checked.parameters) };
      return { holder, checked, ...await described(holder, { clientId: checked.client.id, scopes: checked.scopes, details: checked.details }, wanted(body)) };
    };
    type Found = { items?: ConsentRequestView["items"]; everything?: NonNullable<ConsentRequestView["items"]>[number]; trust?: ConsentRequestView["trust"]; client: AppClient; workspace: WorkspaceSummary; workspaces: WorkspaceSummary[]; scopes: string[]; refusal?: string; signIn?: true; granted?: boolean; reauthenticate?: boolean };
    const view = (found: Found, holder: SessionHolder): ConsentRequestView => ({
      app: { id: found.client.id, name: found.client.name, ...(found.client.uri ? { uri: found.client.uri } : {}) },
      workspace: { id: found.workspace.id, name: found.workspace.name },
      workspaces: found.workspaces.map(({ id, name }) => ({ id, name })),
      person: { id: holder.user.id, name: holder.user.name, ...(holder.user.email ? { email: holder.user.email } : {}) },
      scopes: found.scopes, ...(found.items ? { items: found.items } : {}),
      ...(found.everything ? { everything: { choices: found.everything.choices, duration: found.everything.duration } } : {}),
      ...(found.trust ? { trust: found.trust } : {}),
      ...(found.refusal ? { refusal: found.refusal } : {}),
      ...(found.signIn ? { signIn: true, granted: found.granted === true, reauthenticate: found.reauthenticate === true } : {}),
    });
    const answerError = (reply: FastifyReply, error: unknown) => {
      if (error instanceof WorkspaceError) return reply.code(error.code === "unavailable" ? 503 : error.code === "forbidden" ? 403 : 400).send(error.toBody());
      if (error instanceof OAuthError) return reply.code(error.status === 400 ? 400 : error.status).send({ code: error.error, message: error.message });
      throw error;
    };

    app.post<{ Body: Asked }>(routes.oauthRequest, { schema: { summary: "Describe an app's request", tags: ["oauth"], hide: true } }, async (request, reply) => {
      if (request.headers.origin && request.headers.origin !== page.origin) return reply.code(403).send({ message: "Only the workspace's own page asks people." });
      try {
        const found = await pageRequest(request.raw, request.body ?? {});
        await options.requireEncrypted?.(found.workspace.id, request.raw);
        const description = view(found, found.holder);
        if (description.items && !description.refusal) {
          const context: ExecutionContext = { workspace: found.workspace.id, role: found.workspace.role,
            actor: { kind: "person", id: found.holder.user.id, name: found.holder.user.name }, scopes: ["read"], channel: "page", requestId: request.id };
          await nameConsentResources(description.items, found.workspace, context, options.catalog);
        }
        return reply.header("Cache-Control", "no-store").send(description);
      } catch (error) { return answerError(reply, error); }
    });

    app.post<{ Body: Asked }>(routes.oauthConsent, { schema: { summary: "Answer an app's request", tags: ["oauth"], hide: true } }, async (request, reply) => {
      if (request.headers.origin !== page.origin) return reply.code(403).send({ message: "Only the workspace's own page takes the answer." });
      try {
        const body = request.body ?? {};
        const found = await pageRequest(request.raw, body);
        await options.requireEncrypted?.(found.workspace.id, request.raw);
        const now = Date.now();
        // An approval is for the account and the organization the page showed: it names both, and they must be the
        // session's person and the organization the grant is made in. One that names neither approves nothing.
        if (body.approve === true && (body.account !== found.holder.user.id || body.workspace !== found.workspace.id)) {
          throw new OAuthError("invalid_request", "An approval names the account and the organization it is for. Answer on the workspace's page.");
        }
        const approve = body.approve === true && !found.refusal;
        const device = "device" in found ? found.device : undefined;
        const checked = "checked" in found ? found.checked : undefined;
        const actor: ExecutionContext["actor"] = { kind: "person", id: found.holder.user.id, name: found.holder.user.name };
        const flow = "taskReturn" in found ? "task" : device ? "device" : checked?.app ? "sso" : "authorization_code";
        if (!approve) {
          const reason = found.refusal ? "policy_refused" : "user_denied";
          if ("taskReturn" in found) {
            await recordOAuthAudit({
              workspace: found.workspace.id, at: now, actor, channel: "page",
              capability: OAUTH_CONSENT_AUDIT, outcome: "forbidden", requestId: request.id, clientId: found.client.id,
              detail: { scopes: found.scopes, flow, decision: "denied", reason },
            });
            return reply.send({ redirect: found.taskReturn });
          }
          if (!device && checked) {
            await recordOAuthAudit({
              workspace: found.workspace.id, at: now, actor, channel: "page",
              capability: OAUTH_CONSENT_AUDIT, outcome: "forbidden", requestId: request.id, clientId: found.client.id,
              detail: { scopes: found.scopes, flow, decision: "denied", reason },
            });
            return reply.send({ redirect: back(checked.redirectUri, { error: "access_denied", state: body.state, iss: issuer }) });
          }
          if (device && !await repository.moveCode(device.id, "pending", "denied")) throw new OAuthError("invalid_request", "That code was answered already.", 409);
          await recordOAuthAudit({
            workspace: found.workspace.id, at: now, actor, channel: "page",
            capability: OAUTH_CONSENT_AUDIT, outcome: "forbidden", requestId: request.id, clientId: found.client.id,
            detail: { scopes: found.scopes, flow, decision: "denied", reason },
          });
          return reply.send({ done: true, approved: false });
        }
        if ("reauthenticate" in found && found.reauthenticate) throw new OAuthError("login_required", "Sign in again to continue.", 401);
        // A request for scopes alone is given one item for everything those scopes cover: a client that knows no
        // authorization details would otherwise be approved and able to do nothing. The page shows that item as a
        // box of its own and sends what the person left: the item with the duration they chose, or nothing, which
        // connects the app with no item. An answer that says nothing about it takes the organization's default
        // duration. A request with details is given exactly what the person ticked.
        const asksDetails = "items" in found && found.items !== undefined;
        const everything = "everything" in found ? found.everything : undefined;
        const items = asksDetails ? approvedItems(found.items!, body.selected)
          : !everything ? [] : body.selected === undefined ? [{ detail: everything.detail, duration: everything.duration }] : approvedItems([everything], body.selected);
        // Trusting the terminal is offered for a device sign-in alone, within the organization's durations (trust.ts).
        const trust = device ? chosenTrust("trust" in found ? found.trust : undefined, body.trust) : chosenTrust(undefined, body.trust);
        // Unticked on the page: the person connects the app without it, so one that stood from before ends too.
        const withdrawn = Boolean(everything) && Array.isArray(body.selected) && !items.length;
        const context: ExecutionContext = { workspace: found.workspace.id, role: found.workspace.role,
          actor, scopes: ["write"], channel: "page", requestId: request.id };
        let approvedGrantId: string | undefined;
        const result = await repository.atomically(async store => {
          if ("taskReturn" in found && !await store.approveTaskOnce(found.workspace.id, found.task)) {
            if (await store.taskDecision(found.workspace.id, found.task) === "ended") throw new OAuthError("access_denied", "This task has ended.", 403);
            return { redirect: found.taskReturn };
          }
          const grant = await grantTo(store, found.holder.user.id, found.workspace.id, found.client.id, found.scopes, now);
          approvedGrantId = grant.id;
          // Approving the same scopes again renews nothing while the scope-wide item still stands.
          const standing = asksDetails ? [] : (await store.grantItems(grant.id)).filter(item => isScopeWide(item) && item.revokedAt === undefined && (item.expiresAt === undefined || item.expiresAt > now));
          if (withdrawn) {
            for (const item of standing) if (await store.revokeGrantItem(item.id, now)) await options.events?.publish(context, grantRevoked.type, { grant: grant.id, item: item.id }, { subject: item.id });
          }
          await recordGrants(store, options.events, context, grant.id, standing.length ? [] : items, now);
          if ("taskReturn" in found) return { redirect: found.taskReturn };
          if (device) {
            if (!await store.moveCode(device.id, "pending", "approved", grant.id, now)) throw new OAuthError("invalid_request", "That code was answered already.", 409);
            // This sign-in's answer decides whether the terminal is trusted, and for how long: the trust that stood for
            // the app ends, and a new one is kept for this sign-in's tokens, or none.
            await answerTrust(store, { events: options.events, audit: options.audit }, configuration, context, grant, device.id, trust, now);
            return { done: true, approved: true };
          }
          if (!checked) throw new OAuthError("invalid_request", "The request names neither a code nor an app.");
          const code = await codeFor(store, found.holder, checked, grant.id, found.scopes, now);
          return { redirect: back(checked.redirectUri, { code, state: body.state, iss: issuer }) };
        });
        if (approvedGrantId) {
          await recordOAuthAudit({
            workspace: found.workspace.id, at: now, actor, channel: "page",
            capability: OAUTH_CONSENT_AUDIT, outcome: "done", requestId: request.id, clientId: found.client.id,
            detail: { grantId: approvedGrantId, scopes: found.scopes, flow, decision: "approved" },
          });
        }
        return reply.send(result);
      } catch (error) { return answerError(reply, error); }
    });
  }

  /**
   * A sign-in with prompt=none, answered at the authorization endpoint without the page: a code when the person is
   * signed in recently enough, a member of the app's organization and allowed the app already; otherwise the error
   * that says which (OpenID Connect Core 1.0, 3.1.2.6).
   */
  async function silently(raw: IncomingMessage, checked: Checked, state: string | undefined) {
    const answer = (values: Record<string, string>) => back(checked.redirectUri, { ...values, state, iss: issuer });
    const holder = await options.holderOf(raw);
    if (!holder || !checked.app) return answer({ error: "login_required" });
    try {
      await options.requireEncrypted?.(checked.app.workspace, raw);
    } catch (error) {
      if (isWorkspaceError(error)) {
        return answer({ error: error.code === "unavailable" ? "temporarily_unavailable" : "access_denied", error_description: error.message });
      }
      throw error;
    }
    if (await signedOutOf(checked.app.workspace, holder.user.id, holder.signedInAt)) return answer({ error: "login_required" });
    // A session that owes the app's organization a second step or a security key signs in to nothing there silently.
    if ((await memberships.of(holder.user.id)).some((entry) => entry.id === checked.app!.workspace) && await options.owes?.(holder, checked.app.workspace)) {
      return answer({ error: "login_required" });
    }
    const found = await describedSignIn(holder, checked.client, checked.app, checked.scopes, checked.parameters);
    if (found.reauthenticate) return answer({ error: "login_required" });
    if (found.refusal) return answer({ error: "access_denied" });
    if (!found.granted) return answer({ error: "consent_required" });
    const now = Date.now();
    return repository.atomically(async store => {
      const grant = await store.grantOf(found.workspace.id, holder.user.id, found.client.id);
      if (!grant || grant.revokedAt || !found.scopes.every(scope => grant.scopes.includes(scope))) return answer({ error: "consent_required" });
      return answer({ code: await codeFor(store, holder, checked, grant.id, found.scopes, now) });
    });
  }

  const authenticateTask: AuthenticateTaskBearer = async request => {
    const bearer = bearerOf(request.headers.authorization ?? "");
    const principal = bearer ? await tasks.authenticate(bearer) : undefined;
    if (principal?.workspace) await options.requireEncrypted?.(principal.workspace.id, request);
    return principal;
  };
  return { identify, delegation, serve, admitted, issuer, services, sso, taskCredentials: { ...tasks.port, ...consent.operations }, authenticateTask };
}

/* ---- the capabilities: a person's apps, and an organization's ---- */

// Which apps act for a person is theirs to see and change: no app or flow is handed the access of apps.
const base = {
  version: 1, module: "identity", execution: "inline", channels: ["http", "cli"], openWorld: false,
  leftOut: {
    mcp: "Not offered to agents: which apps may act for a person is the person's to see and take back, never another app's.",
    automation: "Not a step of flows: which apps may act for a person is the person's to see and take back, never a flow's.",
  },
} as const;
const none: JsonSchema & { type: "object" } = { type: "object", additionalProperties: false, properties: {} };
const rulesSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    audience: {
      type: "object",
      additionalProperties: false,
      properties: {
        everyone: { type: "boolean" },
        users: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 500 },
        groups: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 200 },
        departments: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 200 },
      },
    },
    allowedToolsets: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, maxItems: 64 },
    readOnly: { type: "boolean" },
    blockedSensitivityLabels: { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, maxItems: 64 },
  },
};
const recentActSchema: JsonSchema = {
  type: "object",
  required: ["at", "capability", "outcome"],
  properties: {
    at: { type: "number" },
    capability: { type: "string" },
    outcome: { type: "string" },
    resource: { type: "string" },
  },
};
const appSchema: JsonSchema = {
  type: "object", required: ["grant", "app", "name", "workspace", "scopes", "grantedAt"],
  properties: {
    grant: { type: "string" }, app: { type: "string" }, name: { type: "string" }, uri: { type: "string" }, workspace: { type: "string" },
    workspaceName: { type: "string", description: "The name of the organization the grant is for." },
    // A sign-in app's grant (K8) names openid and the details the person shared instead.
    scopes: { type: "array", items: { enum: grantOrder } }, grantedAt: { type: "number" }, usedAt: { type: "number" },
    rules: rulesSchema,
    recentActs: { type: "array", items: recentActSchema, description: "Recent audited acts attributed to this connected outside app or agent." },
  },
};
const clientSchema: JsonSchema = {
  type: "object", required: ["id", "name", "people", "registeredAt"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, uri: { type: "string" }, policy: { enum: ["trusted", "blocked"] },
    rules: rulesSchema, people: { type: "number" }, registeredAt: { type: "number" },
  },
};

function normalizeClientRules(raw: OAuthClientPolicyRules | null | undefined): OAuthClientPolicyRules | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cleanList = (values?: readonly string[]) => [...new Set((values ?? []).map((v) => v.trim()).filter(Boolean))];
  const out: OAuthClientPolicyRules = {};
  if (raw.audience && typeof raw.audience === "object") {
    const users = cleanList(raw.audience.users);
    const groups = cleanList(raw.audience.groups);
    const departments = cleanList(raw.audience.departments);
    const audience: NonNullable<OAuthClientPolicyRules["audience"]> = {
      ...(raw.audience.everyone !== undefined ? { everyone: Boolean(raw.audience.everyone) } : {}),
      ...(users.length ? { users } : {}),
      ...(groups.length ? { groups } : {}),
      ...(departments.length ? { departments } : {}),
    };
    if (Object.keys(audience).length > 0 && !(audience.everyone && !users.length && !groups.length && !departments.length)) {
      out.audience = audience;
    }
  }
  const toolsets = cleanList(raw.allowedToolsets);
  if (toolsets.length) out.allowedToolsets = toolsets;
  if (raw.readOnly === true) out.readOnly = true;
  const labels = cleanList(raw.blockedSensitivityLabels);
  if (labels.length) out.blockedSensitivityLabels = labels;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function appCapabilities(repository: AppsRepository, events?: Events, catalog?: CapabilityRegistry, audit?: AuditRepository): Capability[] {
  // Use the administrator's connector catalog, which includes agents outside the administrator's personal audience.
  async function allowedAgents(context: ExecutionContext) {
    const list = "automation.admin.connector.list";
    if (!catalog?.definitions().some(definition => definition.id === list) || (await catalog.check(list, {}, context)).refusal) return [];
    const connectors = await catalog.execute(list, {}, context) as { id: string; kind: string; enabled: boolean; review: string; createdAt: number }[];
    return connectors.filter(connector => connector.kind === "agent" && connector.enabled && connector.review === "allowed");
  }
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability =>
    ({ definition, run: run as Capability["run"] });
  const administering = (context: ExecutionContext) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators can do this.");
  };
  const person = (context: ExecutionContext) => {
    // An app is never shown, or given a hand in, the grants of the person it acts for.
    if (context.delegation) throw new WorkspaceError("forbidden", "Apps cannot see or change which apps have access to an account.");
  };
  return [
    capability<Record<string, never>>({
      ...base, id: "identity.app.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, input: none,
      acts: [{ act: "read", resource: "identity.app" }],
      description: "The apps the caller gave access to their account, one entry for each organization a grant is for, with that organization's name, what the app may do there and when it last did something.",
      output: { type: "array", items: appSchema },
    }, async (_input, context) => {
      person(context);
      const grants = await repository.grantsOf(context.actor.id);
      return Promise.all(grants.map(async ({ grant, client, workspaceName }) => {
        const [rules, grantRows] = await Promise.all([
          repository.policyRules(grant.workspace, client.id),
          audit
            ? audit.list({ workspace: grant.workspace, actor: context.actor.id, grant: grant.id, actedBy: "agent", limit: 10 }).catch(() => [])
            : Promise.resolve([]),
        ]);
        const acts = grantRows
          .slice(0, 10)
          .map((entry) => ({
            at: entry.at,
            capability: entry.capability,
            outcome: entry.outcome,
            ...(entry.operation?.resource?.id ? { resource: `${entry.operation.resource.type}:${entry.operation.resource.id}` } : {}),
          }));
        return {
          grant: grant.id, app: client.id, name: client.name, ...(client.uri ? { uri: client.uri } : {}), workspace: grant.workspace, ...(workspaceName ? { workspaceName } : {}),
          scopes: grant.scopes, grantedAt: grant.createdAt, ...(grant.usedAt ? { usedAt: grant.usedAt } : {}),
          ...(rules ? { rules } : {}),
          ...(acts.length ? { recentActs: acts } : {}),
        };
      }));
    }),
    capability<{ grant: string }>({
      ...base, id: "identity.app.revoke", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "revoke", resource: "identity.grant" }],
      input: { type: "object", required: ["grant"], properties: { grant: { type: "string", description: "The grant, as identity.app.list gives it." } }, additionalProperties: false },
      description: "Takes back an app's access to the caller's account: its tokens stop working at once, and its tasks stop at their next step.",
      output: { type: "object", required: ["revoked"], properties: { revoked: { type: "boolean" } } },
    }, async ({ grant }, context) => {
      person(context);
      const found = await repository.grant(grant);
      if (!found || found.userId !== context.actor.id) throw new WorkspaceError("not_found", "There is no such app with access to your account.");
      await repository.atomically(store => revokeAppGrant(store, events, found, Date.now(), context));
      return { revoked: true };
    }),
    capability<{ app: string; after?: string; limit?: number }>(developerCapabilities.grants, async ({ app, after, limit = 50 }, context) => {
      administering(context);
      const grants = await repository.grantsIn(context.workspace, app, after ?? "", limit + 1);
      const page = grants.slice(0, limit);
      return { grants: page, ...(grants.length > limit ? { nextCursor: page[page.length - 1].id } : {}) };
    }),
    capability<{ grant: string; expectedWorkspace: string; expectedGrantedAt?: number }>(developerCapabilities.revoke, async (input, context) => {
      administering(context);
      if (context.workspace !== input.expectedWorkspace) throw new WorkspaceError("conflict", "The active organization changed. Reload before revoking access.");
      return repository.atomically(async store => {
        const grant = await store.grant(input.grant);
        // A service account's standing is not a person's grant: its administrators disable it or revoke its credentials.
        if (!grant || grant.workspace !== context.workspace || await store.serviceAccount(grant.clientId)) throw new WorkspaceError("not_found", "There is no such grant in this organization.");
        if (grant.revokedAt !== undefined) return { revoked: false };
        if (input.expectedGrantedAt !== undefined && input.expectedGrantedAt !== grant.createdAt) {
          throw new WorkspaceError("conflict", "This grant was renewed. Read it before revoking access.");
        }
        await revokeAppGrant(store, events, grant, Date.now(), context);
        await events?.publish(context, organizationGrantRevoked.type, { grant: grant.id, app: grant.clientId, user: grant.userId }, { subject: grant.id });
        return { revoked: true };
      });
    }),
    capability<Record<string, never>>({
      ...base, administrative: true, leftOut: administrationLeftOut, id: "identity.client.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, input: none,
      acts: [{ act: "read", resource: "identity.app" }],
      description: "The apps the organization's people use, and those its administrators trusted or blocked, with how many people use each.",
      output: { type: "array", items: clientSchema },
    }, async (_input, context) => {
      administering(context);
      const clients = (await repository.clientsIn(context.workspace)).map(({ client, policy, rules, people }) => ({
        id: client.id, name: client.name, ...(client.uri ? { uri: client.uri } : {}), ...(policy ? { policy } : {}), ...(rules ? { rules } : {}), people, registeredAt: client.createdAt,
      }));
      for (const agent of await allowedAgents(context)) {
        if (!clients.some(client => client.id === agent.id)) clients.push({ id: agent.id, name: agent.id, people: 0, registeredAt: agent.createdAt });
      }
      return clients;
    }),
    capability<{ id: string; policy?: AppPolicy | null; rules?: OAuthClientPolicyRules | null }>({
      ...base, administrative: true, leftOut: administrationLeftOut, id: "identity.client.policy", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "identity.app" }],
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: { type: "string", description: "The app's id." },
          policy: { enum: ["trusted", "blocked", null], description: "trusted, blocked, or null to take the organization's word back." },
          rules: {
            anyOf: [rulesSchema, { type: "null" }],
            description: "Organization rules limiting this outside app or agent (audience by users/groups/departments, allowedToolsets, readOnly, blockedSensitivityLabels). Pass null to clear.",
          },
        },
      },
      description: "Trusts, blocks, or narrows an outside app or agent in the organization (audience, allowed toolsets, read-only mode, and blocked sensitivity labels). Changes take effect immediately.",
      output: clientSchema,
    }, async ({ id, policy, rules }, context) => {
      administering(context);
      // A service account and a sign-in app are not among the apps people choose: each has its own page.
      let client = await repository.client(id);
      if (!client && (await allowedAgents(context)).some(agent => agent.id === id)) {
        await repository.ensureTaskClient(id, Date.now());
        client = await repository.client(id);
      }
      if (!client || await repository.serviceAccount(id) || await repository.ssoApp(id)) throw new WorkspaceError("not_found", "There is no such app.");
      const existingPolicy = await repository.policy(context.workspace, id);
      const existingRules = await repository.policyRules(context.workspace, id);
      const nextPolicy = policy === undefined ? existingPolicy : (policy ?? undefined);
      const nextRules = rules === undefined ? existingRules : normalizeClientRules(rules);
      await repository.setPolicy(context.workspace, id, nextPolicy, context.actor.id, Date.now(), nextRules);
      const entry = (await repository.clientsIn(context.workspace)).find((each) => each.client.id === id);
      return {
        id, name: client.name, ...(client.uri ? { uri: client.uri } : {}),
        ...(entry?.policy ? { policy: entry.policy } : {}),
        ...(entry?.rules ? { rules: entry.rules } : {}),
        people: entry?.people ?? 0, registeredAt: client.createdAt,
      };
    }),
  ];
}

export type { AppCode };
