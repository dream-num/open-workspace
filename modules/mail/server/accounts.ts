import { createHash, createSign, randomBytes, randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { importImapProviders, type ImportImapProvider, type PrivateImportGrant } from "@open-workspace/core/mail-import";
import { administers } from "@open-workspace/core/organization";
import {
  isSelfHostedProvider, mailConnectKinds, type MailAccount, type MailboxAccess, type MailConnectKind, type MailConnectOption, type MailExternalSync, type MailServerAddress, type MailSharedCandidate,
} from "@open-workspace/mail-contracts";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { ImapSecret } from "./providers/imap-client.ts";
import type { ImapFeatures, MailBindingRecord, MailExternalSyncRecord, MailRepository } from "./repository.ts";
import type { MailRegions } from "./residency.ts";
import { hostAllowed, isLoopback, type MailApplication, type MailSettings, type ServiceAccountKey } from "./settings.ts";

/*
 * The mailboxes people connect themselves (E3; MAIL-007, MAIL-025, MAT-06 to MAT-08): at Gmail and Microsoft 365 by
 * signing in there through the organization's own application, with OAuth 2.0's authorization code and PKCE (RFC 6749,
 * RFC 7636); on any allowed server by IMAP and SMTP with a password made for applications. Every credential is sealed
 * in the workspace's secrets and only its reference is kept with the binding; none reaches an answer, an event, the
 * audit or a log. A credential the provider stops taking marks the binding `reconnect` with why, until its person signs
 * in or gives the password again.
 *
 * E3's second part (MAIL-007, MAIL-025): an IMAP and SMTP server also by OAuth, through the organization's application
 * at the servers' authorization server, the token given to them by OAUTHBEARER or XOAUTH2; a mailbox delegated to a
 * person in Gmail, through the organization's Google service account with domain-wide delegation, once Google says the
 * delegation is accepted and again each time a token is made; and the shared mailboxes of Microsoft 365 a person may
 * open, found among those the organization's administrators named by asking Microsoft with the person's own sign-in.
 */

/** Where Google and Microsoft send a person back after they signed in: the workspace's own address and this path. */
export const OAUTH_CALLBACK = "/workspace-api/mail/oauth/callback";
/** How long a sign-in at a provider may take: ten minutes, as Google keeps an authorization code at most. */
const SIGN_IN_MS = 10 * 60_000;
/** A token is renewed this long before it ends, so that a call does not meet it ending. */
const EARLY_MS = 60_000;

/** Gmail's scope that reads, labels and sends but does not delete for good; Microsoft Graph's for one's own and shared mail. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const graphScopes = (graph: string) => ["offline_access", ...["Mail.ReadWrite", "Mail.Send", "Mail.ReadWrite.Shared", "Mail.Send.Shared", "User.Read"].map((name) => `${graphResource(graph)}/${name}`)].join(" ");
/** Microsoft Graph's scopes are named after its resource: graph.microsoft.com, or a national cloud's. */
const graphResource = (graph: string) => /^https:\/\/(?:(?:dod-)?graph\.microsoft\.|microsoftgraph\.chinacloudapi\.cn)/.test(graph) ? new URL(graph).origin : "https://graph.microsoft.com";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** What a sealed credential holds. */
type Kept = { access: string; refresh?: string; expiresAt?: number } | { password: string };
/** What a sign-in at an IMAP server's authorization server keeps sealed until the person comes back. */
interface ImportIntent { id: string; revision: number; personal: boolean }
interface ImportGrant extends PrivateImportGrant { access: string }
export const importStatePrefix = "import.";
interface PendingImap { verifier: string; address: string; name?: string; server: NonNullable<MailBindingRecord["server"]> }

/** Who answers for a provider's sign-in, as messages name it. */
const who = (provider: string) => provider === "gmail" ? "Google" : provider === "microsoft" ? "Microsoft" : "The IMAP servers' sign-in service";
/** Google's grant for a service account's signed assertion (RFC 7523). */
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** How many of the shared mailboxes administrators named are asked about for one person, and how many at once. */
const SHARED_CANDIDATES = 100;
const SHARED_AT_ONCE = 4;

/** An opened OAuth credential, and how to renew it once the provider says it ended. */
export interface OAuthCredential { token: string; renew(): Promise<string> }

/** How the providers reach a person's mailbox: with their binding's credential, never another's. */
export interface MailCredentials {
  binding(workspace: string, access: MailboxAccess): Promise<MailBindingRecord>;
  oauth(workspace: string, access: MailboxAccess): Promise<OAuthCredential>;
  /** An IMAP and SMTP mailbox's sign-in: its password, or an OAuth token with how to renew it. */
  imap(workspace: string, access: MailboxAccess): Promise<{ binding: MailBindingRecord; secret: ImapSecret; renew?(): Promise<ImapSecret> }>;
  /** Marks the binding as needing its person again, says so once, and answers the refusal to throw. */
  lapse(workspace: string, binding: MailBindingRecord, reason: string): Promise<WorkspaceError>;
  endpoints: MailSettings["endpoints"];
}

/** The refusal a mailbox that waits to be reconnected answers every call with. */
export const reconnectError = (address: string, reason?: string) => new WorkspaceError("precondition_failed",
  `Reconnect ${address}: ${reason ?? "its provider no longer takes the workspace's sign-in."} Sign in again from the menu of mailboxes.`,
  { hint: "Call mail.account.connect for the provider, mail.account.imap.add with the password again or mail.account.imap.connect to sign in again; a delegated or shared mailbox is opened again with mail.account.shared.add.", hintCapabilities: ["mail.account.connect", "mail.account.imap.add", "mail.account.imap.connect", "mail.account.shared.add"], detail: { reconnect: true, mailbox: address } });

export interface AccountsDeps {
  settings: MailSettings;
  repository: MailRepository;
  secrets?: SecretStore;
  events?: Events;
  audit?: AuditRepository;
  /** The workspace's own address, which Google and Microsoft send people back to. */
  origin: () => string;
  /** Checks a mailbox on an IMAP and SMTP server with its password or token: throws SignInRefused, OAuthUnsupported or ServerUnreachable. */
  checkImap?: (server: { imap: MailServerAddress; smtp: MailServerAddress; user: string }, secret: ImapSecret) => Promise<ImapFeatures>;
  /** Whether a person's Microsoft 365 mailbox may open another one Microsoft 365 shares with them (MAIL-025). */
  probeShared?: (workspace: string, access: MailboxAccess) => Promise<{ name?: string }>;
  fetch?: typeof fetch;
  now?: () => number;
  /** G7: where each provider keeps the organization's mail, against its residency policy (G9). */
  regions?: MailRegions;
}

export function createAccounts(deps: AccountsDeps) {
  const { settings, repository } = deps;
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetch ?? fetch;
  const redirectUri = () => `${deps.origin().replace(/\/+$/, "")}${OAUTH_CALLBACK}`;
  const systemContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() } as ExecutionContext);

  function secrets(): SecretStore {
    if (!deps.secrets) throw new WorkspaceError("not_configured", "This server keeps no sealed secrets, so it cannot keep a mailbox's credential.");
    return deps.secrets;
  }
  const seal = (kept: Kept, reference?: string) => secrets().write(JSON.stringify(kept), reference);
  async function opened(binding: MailBindingRecord): Promise<Kept | undefined> {
    if (!binding.secret) return undefined;
    const text = await secrets().read(binding.secret);
    if (!text) return undefined;
    try { return JSON.parse(text) as Kept; } catch { return undefined; }
  }
  /** Writing an empty value under a reference forgets what it held. */
  const forget = async (reference: string | undefined) => { if (reference) await deps.secrets?.write("", reference).catch(() => undefined); };

  async function changed(context: ExecutionContext, binding: MailBindingRecord, state: "connected" | "reconnect" | "removed") {
    const kind = binding.kind ?? "personal";
    await deps.events?.publish(context, "mail.account.changed", {
      user: binding.user, address: binding.address, provider: binding.provider, kind, state,
    }, { subject: binding.address });
    if (state === "connected") {
      await deps.events?.publish(context, "mail.external.connected", {
        user: binding.user, address: binding.address, provider: binding.provider, kind,
      }, { subject: binding.address });
    } else if (state === "removed") {
      await deps.events?.publish(context, "mail.external.disconnected", {
        user: binding.user, address: binding.address, provider: binding.provider, kind,
      }, { subject: binding.address });
    }
  }
  async function audited(context: ExecutionContext, capability: string, address: string) {
    await deps.audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability, outcome: "done", requestId: context.requestId,
      operation: { service: "mail", resource: { workspace: context.workspace, type: "mail.mailbox", id: address } },
    }).catch(() => undefined);
  }

  /** Where a person may connect a mailbox now, each with why not (MAIL-007, MAIL-EXT-003). */
  async function options(workspace: string): Promise<MailConnectOption[]> {
    const orgAllowed = await settings.externalAccountsAllowed(workspace);
    const allowedProviders = await settings.providers(workspace);
    const servers = await settings.imapServers(workspace);
    return Promise.all(mailConnectKinds.map(async (provider): Promise<MailConnectOption> => {
      const option = await offered(workspace, provider, orgAllowed, allowedProviders, servers);
      if (!deps.regions || !orgAllowed || !allowedProviders.includes(provider)) return option;
      // G7: where the provider would keep the mail, and whether the organization's policy allows it (GLB-054).
      const { region, residency } = await deps.regions.of(systemContext(workspace), provider);
      return { ...option, ...(region ? { region } : {}), ...(option.available && residency && !residency.allowed ? { available: false, reason: residency.reason } : {}) };
    }));
  }
  async function offered(workspace: string, provider: MailConnectKind, orgAllowed: boolean, allowedProviders: MailConnectKind[], servers: string[]): Promise<MailConnectOption> {
    if (!orgAllowed) return { provider, available: false, reason: "External mail accounts are disabled by your organization administrator." };
    if (!allowedProviders.includes(provider)) return { provider, available: false, reason: "The organization does not let people connect mailboxes here." };
    if (!deps.secrets) return { provider, available: false, reason: "This server keeps no sealed secrets." };
    if (provider === "imap") {
      if (!servers.length) return { provider, available: false, reason: "The organization allows no IMAP server yet. An administrator names them in Admin › Apps › Mail." };
      return { provider, available: true, ...(await settings.application(workspace, "imap") ? { oauth: true } : {}) };
    }
    return await settings.application(workspace, provider) ? { provider, available: true }
      : { provider, available: false, reason: `The organization has not set its application at ${provider === "gmail" ? "Google" : "Microsoft"}. An administrator sets it in Admin › Apps › Mail.` };
  }
  async function allowed(context: ExecutionContext, provider: MailConnectKind) {
    const { workspace } = context;
    const orgAllowed = await settings.externalAccountsAllowed(workspace);
    if (!orgAllowed) {
      throw new WorkspaceError("forbidden", "External mail accounts are disabled by your organization administrator.", { detail: { reason: "EXTERNAL_ACCOUNTS_DISABLED", provider } });
    }
    const allowedProviders = await settings.providers(workspace);
    const option = await offered(workspace, provider, orgAllowed, allowedProviders, await settings.imapServers(workspace));
    if (!option.available) throw new WorkspaceError(provider === "imap" || !allowedProviders.includes(provider) ? "forbidden" : "not_configured", option.reason ?? "Not available.");
    // Checked as the caller, so that a refusal by the residency policy is recorded with who asked (G9).
    await deps.regions?.check(context, provider);
  }
  async function application(workspace: string, provider: "gmail" | "microsoft" | "imap"): Promise<MailApplication> {
    const found = await settings.application(workspace, provider);
    if (found) return found;
    if (provider === "imap") {
      throw new WorkspaceError("not_configured", `The organization has not set an OAuth application for its IMAP servers (${await settings.imapOAuthProblem(workspace) ?? "it is incomplete"}): give the password made for applications instead.`, { hintCapabilities: ["mail.account.imap.add"] });
    }
    throw new WorkspaceError("not_configured", `The organization has not set its application at ${provider === "gmail" ? "Google" : "Microsoft"}.`);
  }

  /** The token endpoint, as each provider names it. */
  function tokenAt(app: MailApplication, endpoints: Awaited<ReturnType<MailSettings["endpoints"]>>) {
    if (app.provider === "imap") return { url: app.tokenEndpoint! };
    return app.provider === "gmail" ? { url: endpoints.googleToken }
      : { url: `${endpoints.microsoftLogin}/${encodeURIComponent(app.tenant ?? "organizations")}/oauth2/v2.0/token`, scope: graphScopes(endpoints.graph) };
  }
  async function tokens(workspace: string, app: MailApplication, form: Record<string, string>, selected?: { url: string; scope?: string }) {
    const target = selected ?? tokenAt(app, await settings.endpoints(workspace));
    const body = new URLSearchParams({
      ...form, client_id: app.clientId, ...(app.clientSecret ? { client_secret: app.clientSecret } : {}), ...(app.provider === "microsoft" && target.scope ? { scope: target.scope } : {}),
    });
    let response: Response;
    try {
      response = await fetcher(target.url, { method: "POST", redirect: "error", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new WorkspaceError("unavailable", `${who(app.provider)} does not answer: ${(error as Error).message}`, { retryable: true });
    }
    const answer = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string };
    return { ok: response.ok && Boolean(answer.access_token), status: response.status, answer };
  }

  // --- Gmail's delegated mailboxes, through the organization's service account (MAIL-025) ---------------------------

  /** Tokens the service account was given for a delegated mailbox, by organization, mailbox and delegate. Never sealed: they live an hour. */
  const delegatedTokens = new Map<string, { token: string; expiresAt: number }>();
  const delegatedKey = (workspace: string, address: string, via: string) => `${workspace}\n${address}\n${via}`;

  /**
   * A token for the mailbox `address`, from the service account's assertion signed with RS256 and `sub` naming the
   * mailbox (developers.google.com/identity/protocols/oauth2/service-account, "domain-wide delegation"). Answers why
   * not when Google refuses, which the caller turns into its own error.
   */
  async function serviceToken(workspace: string, key: ServiceAccountKey, address: string): Promise<{ token: string; expiresAt: number } | { refused: string; status: number }> {
    const audience = (await settings.endpoints(workspace)).googleToken;
    const issued = Math.floor(now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT", ...(key.keyId ? { kid: key.keyId } : {}) })}.${part({ iss: key.clientEmail, scope: GMAIL_SCOPE, aud: audience, iat: issued, exp: issued + 3600, sub: address })}`;
    let signature: string;
    try {
      signature = createSign("RSA-SHA256").update(unsigned).sign(key.privateKey).toString("base64url");
    } catch {
      throw new WorkspaceError("not_configured", "The organization's Google service account's key cannot sign: its private key is not one. An administrator sets the key again in Admin › Apps › Mail.");
    }
    let response: Response;
    try {
      response = await fetcher(audience, {
        method: "POST", redirect: "error", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: JWT_BEARER, assertion: `${unsigned}.${signature}` }), signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new WorkspaceError("unavailable", `Google does not answer: ${(error as Error).message}`, { retryable: true });
    }
    const answer = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number; scope?: string; error?: string };
    if (response.ok && answer.access_token) return { token: answer.access_token, expiresAt: now() + (answer.expires_in ?? 3600) * 1000 };
    if (response.status >= 500) throw new WorkspaceError("unavailable", `Google did not give the service account a token (${response.status}).`, { retryable: true });
    return { refused: String(answer.error ?? response.status).slice(0, 100), status: response.status };
  }

  /** What Google says of `via` as a delegate of `address`: accepted, pending, rejected, expired, or none. */
  async function delegation(workspace: string, token: string, address: string, via: string): Promise<string> {
    const { gmail } = await settings.endpoints(workspace);
    let response: Response;
    try {
      response = await fetcher(`${gmail}/gmail/v1/users/${encodeURIComponent(address)}/settings/delegates/${encodeURIComponent(via)}`, {
        redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new WorkspaceError("unavailable", `Gmail does not answer: ${(error as Error).message}`, { retryable: true });
    }
    if (response.status === 404) return "none";
    if (!response.ok) throw new WorkspaceError("unavailable", `Gmail did not say whether ${address} delegates to ${via} (${response.status}).`, { retryable: response.status >= 500 || response.status === 429 });
    return String((await response.json().catch(() => ({})) as { verificationStatus?: string }).verificationStatus ?? "none");
  }
  const notDelegated = (address: string, via: string, status: string) => status === "pending"
    ? `${address} delegated their mailbox to ${via} in Gmail, and ${via} has not accepted yet.`
    : `${address} does not delegate their mailbox to ${via} in Gmail.`;

  /**
   * A token to act in a delegated mailbox for its delegate, made anew only when the last one ends: each time, Google is
   * asked whether the delegation still holds, and a delegation taken back makes the mailbox wait with why.
   */
  async function delegatedToken(workspace: string, binding: MailBindingRecord, fresh: boolean): Promise<string> {
    const cacheKey = delegatedKey(workspace, binding.address, binding.via ?? "");
    const cached = delegatedTokens.get(cacheKey);
    if (!fresh && cached && cached.expiresAt > now() + EARLY_MS) return cached.token;
    delegatedTokens.delete(cacheKey);
    const key = await settings.serviceAccount(workspace);
    if (!key) throw await credentials.lapse(workspace, binding, "the organization's Google service account is no longer set.");
    const made = await serviceToken(workspace, key, binding.address);
    if ("refused" in made) throw await credentials.lapse(workspace, binding, `Google no longer lets the organization's service account act for it (${made.refused}).`);
    const status = await delegation(workspace, made.token, binding.address, binding.via ?? "");
    if (status !== "accepted") throw await credentials.lapse(workspace, binding, notDelegated(binding.address, binding.via ?? "", status));
    delegatedTokens.set(cacheKey, made);
    return made.token;
  }

  async function credential(workspace: string, access: MailboxAccess): Promise<MailBindingRecord> {
    if (!access.owner) throw new WorkspaceError("forbidden", `Nobody's connection reaches ${access.address}.`);
    const mine = await repository.bindings(workspace, access.owner);
    // A mailbox delegated in Gmail is reached by the service account, not by the delegate's own grant: its binding is its own.
    const delegated = mine.find((entry) => entry.address === access.address.trim().toLowerCase() && entry.kind === "delegated");
    if (delegated) {
      if (delegated.state === "reconnect") throw reconnectError(delegated.address, delegated.reason);
      if (!mine.some((entry) => entry.address === delegated.via)) throw new WorkspaceError("forbidden", `You have no connection to ${delegated.via}.`);
      return delegated;
    }
    const login = (access.via ?? access.address).trim().toLowerCase();
    const binding = mine.find((entry) => entry.address === login);
    if (!binding) throw new WorkspaceError("forbidden", `You have no connection to ${login}.`);
    if (binding.state === "reconnect") throw reconnectError(binding.address, binding.reason);
    return binding;
  }

  const credentials: MailCredentials = {
    endpoints: settings.endpoints,
    binding: credential,
    async lapse(workspace, binding, reason) {
      const lapsed = await repository.atomically(async store => {
        const current = (await store.bindings(workspace, binding.user)).find(entry => entry.address === binding.address);
        if (!current || current.provider !== binding.provider || current.secret !== binding.secret || current.state === "reconnect") return;
        await store.putBinding({ ...current, state: "reconnect", reason });
        if (!isSelfHostedProvider(current.provider)) {
          const prior = await store.externalSync(workspace, current.user, current.address);
          await store.putExternalSync({
            workspace, user: current.user, address: current.address, provider: current.provider,
            status: "reconnect", ...(prior?.lastSyncedAt !== undefined ? { lastSyncedAt: prior.lastSyncedAt } : {}),
            inboxTotal: prior?.inboxTotal ?? 0, inboxUnread: prior?.inboxUnread ?? 0, folderCount: prior?.folderCount ?? 0,
            ...(prior?.cursor ? { cursor: prior.cursor } : {}), lastError: reason.slice(0, 300), updatedAt: now(),
          });
        }
        return current;
      });
      if (lapsed) await changed(systemContext(workspace), lapsed, "reconnect");
      return reconnectError(binding.address, reason);
    },
    async oauth(workspace, access) {
      const binding = await credential(workspace, access);
      if (binding.kind === "delegated") {
        return { token: await delegatedToken(workspace, binding, false), renew: () => delegatedToken(workspace, binding, true) };
      }
      const kept = await opened(binding);
      if (!kept || !("access" in kept)) throw await credentials.lapse(workspace, binding, "its sign-in cannot be opened: the server's key changed since it was sealed.");
      const app = binding.provider === "gmail" || binding.provider === "microsoft" || binding.provider === "imap" ? await settings.application(workspace, binding.provider) : undefined;
      const renew = async (): Promise<string> => {
        if (!kept.refresh || !app) throw await credentials.lapse(workspace, binding, app ? "its sign-in ended." : "the organization's application at the provider is no longer set.");
        const answer = await tokens(workspace, app, { grant_type: "refresh_token", refresh_token: kept.refresh });
        if (!answer.ok) {
          // invalid_grant: the person or an administrator revoked the grant, or it expired (MAT-06's "reconnect").
          if (answer.status >= 400 && answer.status < 500) throw await credentials.lapse(workspace, binding, `${who(binding.provider)} no longer accepts the sign-in (${answer.answer.error ?? answer.status}).`);
          throw new WorkspaceError("unavailable", `${who(binding.provider)} did not renew the sign-in (${answer.status}).`, { retryable: true });
        }
        Object.assign(kept, { access: answer.answer.access_token!, ...(answer.answer.refresh_token ? { refresh: answer.answer.refresh_token } : {}), ...(answer.answer.expires_in ? { expiresAt: now() + answer.answer.expires_in * 1000 } : {}) });
        await seal(kept, binding.secret);
        return kept.access;
      };
      const token = kept.expiresAt !== undefined && kept.expiresAt <= now() + EARLY_MS ? await renew() : kept.access;
      return { token, renew };
    },
    async imap(workspace, access) {
      const binding = await credential(workspace, access);
      if (binding.server?.auth === "oauth") {
        const signedIn = await credentials.oauth(workspace, access);
        return { binding, secret: { token: signedIn.token }, renew: async () => ({ token: await signedIn.renew() }) };
      }
      const kept = await opened(binding);
      if (!kept || !("password" in kept)) throw await credentials.lapse(workspace, binding, "its password cannot be opened: the server's key changed since it was sealed.");
      return { binding, secret: kept.password };
    },
  };

  const syncView = (record: MailExternalSyncRecord | undefined): MailExternalSync | undefined => record && {
    status: record.status, ...(record.lastSyncedAt !== undefined ? { lastSyncedAt: record.lastSyncedAt } : {}),
    inboxTotal: record.inboxTotal, inboxUnread: record.inboxUnread, folderCount: record.folderCount,
    ...(record.cursor ? { cursor: record.cursor } : {}), ...(record.lastError ? { lastError: record.lastError } : {}), updatedAt: record.updatedAt,
  };
  function view(binding: MailBindingRecord, sync?: MailExternalSyncRecord): MailAccount {
    if (binding.kind === "organization-sender") throw new WorkspaceError("forbidden", "A sending grant is not a personal mailbox connection.");
    const mappedSync = syncView(sync);
    return {
      address: binding.address, name: binding.name ?? binding.address, provider: binding.provider as MailConnectKind, kind: binding.kind ?? "personal", state: binding.state,
      ...(binding.reason ? { reason: binding.reason } : {}), ...(binding.via ? { via: binding.via } : {}),
      ...(binding.server ? { imap: binding.server.imap, smtp: binding.server.smtp, auth: binding.server.auth ?? "password" } : {}), createdAt: binding.createdAt,
      ...(mappedSync ? { sync: mappedSync } : {}),
    };
  }
  const connectedOf = async (workspace: string, user: string) => (await repository.bindings(workspace, user)).filter((binding) => !isSelfHostedProvider(binding.provider));

  /** Keeps a mailbox a person connected, in place of one at the same address, and forgets the credential it replaced. */
  async function keep(context: ExecutionContext, binding: MailBindingRecord) {
    let before: MailBindingRecord | undefined;
    let syncRecord: MailExternalSyncRecord | undefined;
    try {
      await repository.atomically(async store => {
        const rows = await store.bindings(context.workspace);
        if (rows.some(row => row.kind === "organization-sender" && (row.address === binding.address || row.address === binding.via)))
          throw new WorkspaceError("conflict", "Remove the organization sending grant before connecting this mailbox.");
        before = rows.find(row => row.user === binding.user && row.address === binding.address);
        if (before && before.provider !== binding.provider) throw new WorkspaceError("conflict", `You have ${binding.address} already, at another provider. Remove it first.`);
        await store.putBinding({ ...binding, createdAt: before?.createdAt ?? binding.createdAt });
        if (!isSelfHostedProvider(binding.provider)) {
          const prior = await store.externalSync(context.workspace, binding.user, binding.address);
          syncRecord = {
            workspace: context.workspace, user: binding.user, address: binding.address, provider: binding.provider,
            status: prior?.lastSyncedAt !== undefined ? "synced" : "idle",
            ...(prior?.lastSyncedAt !== undefined ? { lastSyncedAt: prior.lastSyncedAt } : {}),
            inboxTotal: prior?.inboxTotal ?? 0, inboxUnread: prior?.inboxUnread ?? 0, folderCount: prior?.folderCount ?? 0,
            ...(prior?.cursor ? { cursor: prior.cursor } : {}), updatedAt: now(),
          };
          await store.putExternalSync(syncRecord);
        }
      });
    } catch (error) {
      await forget(binding.secret);
      throw error;
    }
    if (before?.secret && before.secret !== binding.secret) await forget(before.secret);
    await changed(context, binding, "connected");
    return view({ ...binding, createdAt: before?.createdAt ?? binding.createdAt }, syncRecord);
  }

  /** Best-effort provider-side OAuth token revocation before local token wipe on disconnect (MAIL-EXT-002). */
  async function revokeAtProvider(workspace: string, binding: MailBindingRecord) {
    if (binding.provider !== "gmail" || !binding.secret) return;
    const kept = await opened(binding);
    const tokenValue = kept && "access" in kept ? (kept.refresh ?? kept.access) : undefined;
    if (!tokenValue) return;
    try {
      const { googleRevoke } = await settings.endpoints(workspace);
      await fetcher(googleRevoke, {
        method: "POST", redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokenValue }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort revocation must never block local disconnect and secret wipe.
    }
  }

  /** Takes a mailbox away with what reaches through it, revoking/forgetting its credential and purging sync state. */
  async function drop(context: ExecutionContext, user: string, address: string) {
    const all = await repository.bindings(context.workspace, user);
    const target = all.find((entry) => entry.address === address && !isSelfHostedProvider(entry.provider));
    if (!target) return false;
    for (const binding of [target, ...all.filter((entry) => entry.via === address && !isSelfHostedProvider(entry.provider))]) {
      await revokeAtProvider(context.workspace, binding);
      await repository.removeBinding(context.workspace, user, binding.address);
      await repository.removeExternalSync(context.workspace, user, binding.address);
      await forget(binding.secret);
      if (binding.kind === "delegated") delegatedTokens.delete(delegatedKey(context.workspace, binding.address, binding.via ?? ""));
      await changed(context, binding, "removed");
    }
    return true;
  }

  /** Starts a sign-in: its state's hash and what waits for the person's return sealed for ten minutes. */
  async function startSignIn(context: ExecutionContext, provider: "gmail" | "microsoft" | "imap", sealedOf: (verifier: string) => string, prefix = "") {
    for (const expired of await repository.expiredSignIns(now())) await forget(expired.verifier);
    const state = prefix + randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const uri = redirectUri();
    await repository.addSignIn({ workspace: context.workspace, id: sha256(state), user: context.actor.id, provider, verifier: await secrets().write(sealedOf(verifier)), redirectUri: uri, createdAt: now(), expiresAt: now() + SIGN_IN_MS });
    return { state, challenge, uri };
  }

  async function takeSignIn(context: ExecutionContext, state: string) {
    const signIn = await repository.takeSignIn(sha256(state), context.workspace, context.actor.id);
    if (!signIn) throw new WorkspaceError("not_found", "There is no sign-in of yours with this state: it was finished already, or started by someone else.");
    const sealed = await secrets().read(signIn.verifier);
    await forget(signIn.verifier);
    if (signIn.expiresAt < now() || !sealed) throw new WorkspaceError("precondition_failed", "The sign-in took too long. Start it again.");
    return { signIn, sealed };
  }

  const imapScopes = (provider: ImportImapProvider) => (provider === "microsoft" ? "offline_access " : "") + importImapProviders[provider].scope;
  async function importApp(workspace: string, provider: ImportImapProvider) {
    const [app, endpoints] = await Promise.all([application(workspace, provider), settings.endpoints(workspace)]);
    const url = tokenAt(app, endpoints).url, scope = imapScopes(provider);
    const authorize = provider === "gmail" ? endpoints.googleAuthorize : endpoints.microsoftLogin + "/" + encodeURIComponent(app.tenant ?? "organizations") + "/oauth2/v2.0/authorize";
    return { app, authorize, token: { url, scope }, identity: sha256(JSON.stringify([provider, app.clientId, authorize, url, scope])) };
  }
  async function importToken(workspace: string, provider: ImportImapProvider, priorApp: string, form: Record<string, string>, oldRefresh?: string): Promise<ImportGrant> {
    const { app, identity, token } = await importApp(workspace, provider);
    if (identity !== priorApp) throw new WorkspaceError("precondition_failed", "The organization changed the source application. Authorize the import again.");
    const { ok, status, answer } = await tokens(workspace, app, form, token);
    if (!ok && (status === 429 || status >= 500)) throw new WorkspaceError("unavailable", "The mail service cannot renew authorization now.", { retryable: true });
    const scope = importImapProviders[provider].scope;
    const granted = answer.scope?.split(/\s+/);
    const refresh = answer.refresh_token || oldRefresh;
    if (!ok || !refresh || !(Number.isFinite(answer.expires_in) && answer.expires_in! > 0)
      || (granted && !granted.includes(scope) && !(provider === "microsoft" && granted.includes("IMAP.AccessAsUser.All")))) {
      throw new WorkspaceError("precondition_failed", "The mail service did not grant renewable IMAP access. Authorize the source mailbox again.");
    }
    const duration = answer.expires_in! * 1000, expiresAt = now() + duration;
    return { access: answer.access_token!, refresh, expiresAt, renewAt: expiresAt - Math.min(EARLY_MS, duration / 3), application: identity };
  }
  const importOAuth = {
    async begin(context: ExecutionContext, provider: ImportImapProvider, intent: ImportIntent, login: string) {
      const { app, identity, authorize, token } = await importApp(context.workspace, provider);
      const { state, challenge, uri } = await startSignIn(context, provider, verifier => JSON.stringify({ verifier, intent, application: identity }), importStatePrefix);
      const query = new URLSearchParams({ client_id: app.clientId, redirect_uri: uri, response_type: "code", state, login_hint: login,
        code_challenge: challenge, code_challenge_method: "S256", scope: token.scope,
        ...(provider === "gmail" ? { access_type: "offline", prompt: "consent" } : { response_mode: "query" }) });
      return { authorizationUrl: authorize + "?" + query };
    },
    async returned(context: ExecutionContext, state: string) {
      if (!state.startsWith(importStatePrefix)) throw new WorkspaceError("not_found", "Unknown import sign-in.");
      const { signIn, sealed } = await takeSignIn(context, state);
      if (signIn.provider === "imap") throw new WorkspaceError("not_found", "Unknown import sign-in.");
      const provider = signIn.provider;
      const pending = JSON.parse(sealed) as { verifier: string; application: string; intent: ImportIntent };
      return { ...pending.intent, provider, exchange: (code: string) => importToken(context.workspace, provider, pending.application,
        { grant_type: "authorization_code", code, redirect_uri: signIn.redirectUri, code_verifier: pending.verifier }) };
    },
    refresh: (workspace: string, provider: ImportImapProvider, grant: Pick<PrivateImportGrant, "application" | "refresh">) =>
      importToken(workspace, provider, grant.application, { grant_type: "refresh_token", refresh_token: grant.refresh }, grant.refresh),
  };

  /** An IMAP mailbox's address and servers, each one the organization allows and reached over TLS unless on this machine. */
  async function imapServers(context: ExecutionContext, input: { address: string; user?: string; imap: MailServerAddress; smtp: MailServerAddress }, carried: string) {
    const address = input.address.trim().toLowerCase();
    if (!ADDRESS.test(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
    const servers = await settings.imapServers(context.workspace);
    for (const [what, server] of [["IMAP", input.imap], ["SMTP", input.smtp]] as const) {
      const host = server.host.trim().toLowerCase();
      if (!hostAllowed(host, servers)) throw new WorkspaceError("forbidden", `The organization does not allow the ${what} server ${host}. Its administrators name the servers allowed in Admin › Apps › Mail.`);
      if (server.security === "none" && !isLoopback(host)) throw new WorkspaceError("invalid_input", `The ${what} server is reached over TLS or STARTTLS: ${carried} travels to it. Only a server on this machine is reached without.`);
    }
    const server: NonNullable<MailBindingRecord["server"]> = {
      imap: { host: input.imap.host.trim().toLowerCase(), port: input.imap.port, security: input.imap.security },
      smtp: { host: input.smtp.host.trim().toLowerCase(), port: input.smtp.port, security: input.smtp.security }, user: input.user?.trim() || address,
    };
    return { address, server };
  }

  /** Signs in to both servers before anything is kept; what was given is never repeated in the refusal. */
  async function checked(server: NonNullable<MailBindingRecord["server"]>, secret: ImapSecret, what: "password" | "sign-in") {
    if (!deps.checkImap) throw new WorkspaceError("not_configured", "This server cannot reach IMAP servers.");
    try {
      return await deps.checkImap(server, secret);
    } catch (error) {
      const name = (error as Error).name;
      if (name === "OAuthUnsupported") throw new WorkspaceError("precondition_failed", `${(error as Error).message} Give the password made for applications instead.`, { hintCapabilities: ["mail.account.imap.add"] });
      if (name === "SignInRefused" || /refused the (user name or the password|sign-in)/.test((error as Error).message)) {
        if (what === "password") throw new WorkspaceError("invalid_input", `${(error as Error).message} Check the user name and the password made for applications.`, { detail: { field: "password" } });
        throw new WorkspaceError("precondition_failed", `${(error as Error).message} The account signed in to at the sign-in service may not be the mailbox ${server.user}.`);
      }
      throw new WorkspaceError("unavailable", (error as Error).message, { retryable: true });
    }
  }

  /** The caller's own connected mailbox through which another is reached: one that works. */
  async function ownMailbox(context: ExecutionContext, via: string) {
    const own = (await connectedOf(context.workspace, context.actor.id)).find((entry) => entry.address === via && (entry.kind ?? "personal") === "personal");
    if (!own) throw new WorkspaceError("forbidden", `You have not connected ${via}. mail.account.list names the mailboxes you connected.`, { hintCapabilities: ["mail.account.list"] });
    if (own.provider === "imap") throw new WorkspaceError("unsupported", "A server reached by IMAP has no shared mailboxes the workspace can find.");
    if (own.state === "reconnect") throw reconnectError(own.address, own.reason);
    return own;
  }

  /**
   * A mailbox delegated in Gmail (MAIL-025): the organization's service account is given a token for it, Google is
   * asked whether the person's own Gmail address is its accepted delegate, and only then is it kept, with no credential
   * of its own. Delegates read, send and delete in Gmail; Gmail's settings stay its owner's.
   */
  async function addDelegated(context: ExecutionContext, own: MailBindingRecord, address: string, name?: string) {
    const key = await settings.serviceAccount(context.workspace);
    if (!key) {
      throw new WorkspaceError("not_configured", "The organization has not set its Google service account, through which a mailbox delegated in Gmail is opened: Gmail's API opens only the signed-in person's own mailbox. An administrator sets it in Admin › Apps › Mail.");
    }
    const made = await serviceToken(context.workspace, key, address);
    if ("refused" in made) {
      throw new WorkspaceError(made.refused === "unauthorized_client" ? "not_configured" : "forbidden", made.refused === "unauthorized_client"
        ? `Google does not let the organization's service account act for people's mailboxes (unauthorized_client): its administrators grant it domain-wide delegation for ${GMAIL_SCOPE} in the Google Admin console.`
        : `Google does not let the organization's service account act for ${address} (${made.refused}): it is not a mailbox of the organization's Google Workspace, or the service account's key is no longer valid.`);
    }
    const status = await delegation(context.workspace, made.token, address, own.address);
    if (status !== "accepted") throw new WorkspaceError("forbidden", notDelegated(address, own.address, status));
    const binding = await keep(context, {
      workspace: context.workspace, user: context.actor.id, address, provider: "gmail", state: "active", createdAt: now(), kind: "delegated", via: own.address,
      name: name?.trim() || address,
    });
    delegatedTokens.set(delegatedKey(context.workspace, address, own.address), made);
    return binding;
  }

  return {
    credentials,
    importOAuth,
    allowed,
    options,
    redirectUri,

    /** The mailboxes the caller connected, never their credentials. */
    async list(context: ExecutionContext): Promise<MailAccount[]> {
      const [bindings, syncs] = await Promise.all([
        connectedOf(context.workspace, context.actor.id),
        repository.externalSyncs(context.workspace, context.actor.id),
      ]);
      const byAddress = new Map(syncs.map((entry) => [entry.address, entry]));
      return bindings.map((binding) => view(binding, byAddress.get(binding.address)));
    },

    /** For administrators: everyone's connected mailboxes, with whose they are. */
    async everyone(workspace: string) {
      return (await repository.bindings(workspace)).filter((binding) => !isSelfHostedProvider(binding.provider));
    },

    /**
     * Starts signing in at Google or Microsoft (MAIL-007): answers the address the person opens. Their answer comes back
     * to the workspace's callback, which finishes it as `finish`.
     */
    async connect(context: ExecutionContext, input: { provider: MailConnectKind; loginHint?: string }) {
      if (input.provider === "imap") throw new WorkspaceError("invalid_input", "A mailbox on an IMAP server is added with its addresses and password (mail.account.imap.add), or by signing in at its servers' sign-in service (mail.account.imap.connect).", { hintCapabilities: ["mail.account.imap.add", "mail.account.imap.connect"] });
      await allowed(context, input.provider);
      const app = await application(context.workspace, input.provider);
      const endpoints = await settings.endpoints(context.workspace);
      const { state, challenge, uri } = await startSignIn(context, input.provider, (verifier) => verifier);
      const common = { client_id: app.clientId, redirect_uri: uri, response_type: "code", state, code_challenge: challenge, code_challenge_method: "S256", ...(input.loginHint ? { login_hint: input.loginHint } : {}) };
      const address = input.provider === "gmail"
        ? `${endpoints.googleAuthorize}?${new URLSearchParams({ ...common, scope: GMAIL_SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "true" })}`
        : `${endpoints.microsoftLogin}/${encodeURIComponent(app.tenant ?? "organizations")}/oauth2/v2.0/authorize?${new URLSearchParams({ ...common, scope: graphScopes(endpoints.graph), response_mode: "query" })}`;
      return { provider: input.provider, authorizationUrl: address, expiresAt: now() + SIGN_IN_MS };
    },

    /**
     * Starts connecting a mailbox on an IMAP and SMTP server the organization allows by OAuth (MAIL-007): the servers are
     * checked as for a password, and the person signs in at the authorization server the organization's administrators
     * set. When they come back, the servers are signed in to with the token before anything is kept, so the mailbox is the
     * one the servers accept the token for.
     */
    async connectImap(context: ExecutionContext, input: { address: string; name?: string; user?: string; imap: MailServerAddress; smtp: MailServerAddress }) {
      if (!await settings.imapEnabled(context.workspace)) {
        throw new WorkspaceError("forbidden", "External IMAP access has been disabled by your organization administrator.", { detail: { reason: "IMAP_DISABLED" } });
      }
      await allowed(context, "imap");
      const { address, server } = await imapServers(context, input, "a token");
      const app = await application(context.workspace, "imap");
      const pending = (verifier: string) => JSON.stringify({ verifier, address, ...(input.name?.trim() ? { name: input.name.trim() } : {}), server: { ...server, auth: "oauth" } } satisfies PendingImap);
      const { state, challenge, uri } = await startSignIn(context, "imap", pending);
      const query = new URLSearchParams({
        client_id: app.clientId, redirect_uri: uri, response_type: "code", state, code_challenge: challenge, code_challenge_method: "S256", scope: app.scope ?? "", login_hint: server.user,
      });
      return { provider: "imap" as const, authorizationUrl: `${app.authorizeEndpoint}${app.authorizeEndpoint!.includes("?") ? "&" : "?"}${query}`, expiresAt: now() + SIGN_IN_MS };
    },

    /**
     * The provider sent its person back. With a code, the grant is sealed and the mailbox the provider names is bound
     * to them, or reconnected; with an error, nothing changes and the error says why. For IMAP, the mailbox is the one
     * the person asked for, once both of its servers took the token.
     */
    async finish(context: ExecutionContext, input: { state: string; code?: string; error?: string }) {
      if (input.state.startsWith(importStatePrefix)) throw new WorkspaceError("not_found", "Finish the import sign-in in your browser.");
      const { signIn, sealed } = await takeSignIn(context, input.state);
      await allowed(context, signIn.provider);
      let pending: PendingImap | undefined;
      if (signIn.provider === "imap") {
        try { pending = JSON.parse(sealed) as PendingImap; } catch { /* refused below */ }
        if (!pending?.verifier || !pending.server) throw new WorkspaceError("precondition_failed", "The sign-in cannot be finished. Start it again.");
      }
      const verifier = pending?.verifier ?? sealed;
      const name = who(signIn.provider);
      if (input.error || !input.code) throw new WorkspaceError("forbidden", `${name} did not let the workspace in (${(input.error ?? "no code").slice(0, 100)}).`);
      const app = await application(context.workspace, signIn.provider);
      const answer = await tokens(context.workspace, app, { grant_type: "authorization_code", code: input.code, redirect_uri: signIn.redirectUri, code_verifier: verifier });
      if (!answer.ok) throw new WorkspaceError("precondition_failed", `${name} did not give a token for the code (${answer.answer.error ?? answer.status}).`);
      const token = answer.answer.access_token!;
      const grant = { access: token, ...(answer.answer.refresh_token ? { refresh: answer.answer.refresh_token } : {}), ...(answer.answer.expires_in ? { expiresAt: now() + answer.answer.expires_in * 1000 } : {}) };
      if (pending) {
        const features = await checked(pending.server, { token }, "sign-in");
        const before = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === pending.address);
        const account = await keep(context, {
          workspace: context.workspace, user: context.actor.id, address: pending.address, provider: "imap", state: "active", createdAt: now(), secret: await seal(grant), kind: "personal",
          server: { ...pending.server, features }, name: pending.name || before?.name || context.actor.name || pending.address,
        });
        await audited(context, "mail.account.finish", pending.address);
        return { account };
      }
      const endpoints = await settings.endpoints(context.workspace);
      // The mailbox is the one the provider names for the grant, never one the page or the person says.
      let profile: Response;
      try {
        profile = signIn.provider === "gmail"
          ? await fetcher(`${endpoints.gmail}/gmail/v1/users/me/profile`, { redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) })
          : await fetcher(`${endpoints.graph}/v1.0/me?$select=mail,userPrincipalName,displayName`, { redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      } catch (error) {
        throw new WorkspaceError("unavailable", `${name} does not answer: ${(error as Error).message}`, { retryable: true });
      }
      if (!profile.ok) throw new WorkspaceError("precondition_failed", `${name} did not say which mailbox the sign-in is for (${profile.status}).`);
      const said = await profile.json() as { emailAddress?: string; mail?: string | null; userPrincipalName?: string; displayName?: string };
      const address = (said.emailAddress ?? said.mail ?? said.userPrincipalName ?? "").trim().toLowerCase();
      if (!ADDRESS.test(address)) throw new WorkspaceError("precondition_failed", `${name} named no mail address for the sign-in.`);
      const before = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === address);
      const account = await keep(context, {
        workspace: context.workspace, user: context.actor.id, address, provider: signIn.provider, state: "active", createdAt: now(), secret: await seal(grant), kind: "personal",
        name: said.displayName?.trim() || before?.name || context.actor.name || address,
      });
      await audited(context, "mail.account.finish", address);
      return { account };
    },

    /**
     * Adds a mailbox on an IMAP and SMTP server the organization allows, with a password for applications (MAT-08):
     * both servers are signed in to before anything is kept. The password is sealed and never answered.
     */
    async addImap(context: ExecutionContext, input: { address: string; name?: string; user?: string; password: string; imap: MailServerAddress; smtp: MailServerAddress }) {
      if (!await settings.imapEnabled(context.workspace)) {
        throw new WorkspaceError("forbidden", "External IMAP access is disabled by your organization administrator.", { detail: { reason: "IMAP_DISABLED" } });
      }
      await allowed(context, "imap");
      if (!input.password) throw new WorkspaceError("invalid_input", "Give the password made for applications.");
      const { address, server } = await imapServers(context, input, "a password");
      const features = await checked(server, input.password, "password");
      const before = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === address);
      const secret = await seal({ password: input.password });
      const account = await keep(context, {
        workspace: context.workspace, user: context.actor.id, address, provider: "imap", state: "active", createdAt: now(), secret, kind: "personal", server: { ...server, features },
        name: input.name?.trim() || before?.name || context.actor.name || address,
      });
      return { account };
    },

    /**
     * Opens a mailbox shared with or delegated to the person through their own (MAIL-025). At Microsoft 365, Microsoft is
     * asked with their sign-in whether they may read it, and decides at each call; nothing of theirs is copied. At Gmail,
     * Google is asked whether the mailbox's owner delegated it to them and they accepted, through the organization's
     * service account, which then acts in it for them alone; Google is asked again each time it gives a token.
     */
    async addShared(context: ExecutionContext, input: { mailbox: string; address: string; name?: string }) {
      const via = input.mailbox.trim().toLowerCase();
      const address = input.address.trim().toLowerCase();
      if (!ADDRESS.test(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
      const own = await ownMailbox(context, via);
      await allowed(context, own.provider as MailConnectKind);
      if (address === via) throw new WorkspaceError("invalid_input", "That is your own mailbox.");
      if (own.provider === "gmail") return { account: await addDelegated(context, own, address, input.name) };
      if (!deps.probeShared) throw new WorkspaceError("not_configured", "This server cannot reach Microsoft 365.");
      const found = await deps.probeShared(context.workspace, { address, via, owner: context.actor.id });
      const named = (await settings.microsoftShared(context.workspace)).find((entry) => entry.address === address)?.name;
      const account = await keep(context, {
        workspace: context.workspace, user: context.actor.id, address, provider: "microsoft", state: "active", createdAt: now(), kind: "shared", via,
        name: input.name?.trim() || found.name || named || address,
      });
      return { account };
    },

    /**
     * Finds the shared mailboxes of Microsoft 365 the person may open through their own (MAIL-025). Microsoft Graph has
     * no call that lists them, so each shared mailbox the organization's administrators named is asked about with the
     * person's own sign-in, and only those Microsoft lets them read are answered, with whether they opened it already.
     */
    async findShared(context: ExecutionContext, input: { mailbox: string }) {
      const via = input.mailbox.trim().toLowerCase();
      const own = await ownMailbox(context, via);
      await allowed(context, own.provider as MailConnectKind);
      if (own.provider !== "microsoft") {
        throw new WorkspaceError("unsupported", "Gmail tells only the mailbox that delegates who its delegates are: a mailbox delegated to you is opened by its address (mail.account.shared.add).", { hintCapabilities: ["mail.account.shared.add"] });
      }
      if (!deps.probeShared) throw new WorkspaceError("not_configured", "This server cannot reach Microsoft 365.");
      const named = (await settings.microsoftShared(context.workspace)).filter((entry) => entry.address !== via);
      const opened = new Set((await connectedOf(context.workspace, context.actor.id)).filter((entry) => entry.via === via).map((entry) => entry.address));
      const asked = named.slice(0, SHARED_CANDIDATES);
      const found: (MailSharedCandidate | undefined)[] = new Array(asked.length);
      let next = 0;
      // A few at a time, so that a long list neither waits on each in turn nor meets Graph's throttling at once.
      const worker = async () => {
        while (next < asked.length) {
          const index = next++;
          const entry = asked[index];
          try {
            const answer = await deps.probeShared!(context.workspace, { address: entry.address, via, owner: context.actor.id });
            found[index] = { address: entry.address, ...(answer.name ?? entry.name ? { name: answer.name ?? entry.name } : {}), opened: opened.has(entry.address) };
          } catch (error) {
            // Refused or unknown at Microsoft: not theirs to open. Anything else (their own sign-in lapsed, Microsoft not answering) is said.
            if (!(error instanceof WorkspaceError) || !["forbidden", "not_found"].includes(error.code)) throw error;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(SHARED_AT_ONCE, asked.length) }, worker));
      return { mailbox: via, mailboxes: found.filter((entry): entry is MailSharedCandidate => Boolean(entry)), asked: asked.length, named: named.length };
    },

    /** Takes a mailbox the caller connected away, with the shared ones opened through it, and forgets its credential. */
    async remove(context: ExecutionContext, input: { address: string }) {
      const address = input.address.trim().toLowerCase();
      if (!await drop(context, context.actor.id, address)) throw new WorkspaceError("not_found", `You have not connected ${address}.`, { hintCapabilities: ["mail.account.list"] });
      return { address, removed: true };
    },

    /** For administrators: ends every mailbox a person connected (MAIL-007), forgetting their credentials. */
    async endAll(context: ExecutionContext, input: { user: string }) {
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators end people's connections.");
      const ended: string[] = [];
      for (const binding of await connectedOf(context.workspace, input.user)) {
        if (binding.via) continue;
        if (await drop(context, input.user, binding.address)) ended.push(binding.address);
      }
      return { user: input.user, ended };
    },
  };
}
export type MailAccounts = ReturnType<typeof createAccounts>;
