import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  mailConnectKinds, type MailAccount, type MailboxAccess, type MailConnectKind, type MailConnectOption, type MailServerAddress,
} from "@open-workspace/mail-contracts";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { MailBindingRecord, MailRepository } from "./repository.ts";
import type { MailRegions } from "./residency.ts";
import { hostAllowed, isLoopback, type MailApplication, type MailSettings } from "./settings.ts";

/*
 * The mailboxes people connect themselves (E3; MAIL-007, MAIL-025, MAT-06 to MAT-08): at Gmail and Microsoft 365 by
 * signing in there through the organization's own application, with OAuth 2.0's authorization code and PKCE (RFC 6749,
 * RFC 7636); on any allowed server by IMAP and SMTP with a password made for applications. Every credential is sealed
 * in the workspace's secrets and only its reference is kept with the binding; none reaches an answer, an event, the
 * audit or a log. A credential the provider stops taking marks the binding `reconnect` with why, until its person signs
 * in or gives the password again.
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
const graphResource = (graph: string) => /^https:\/\/graph\.microsoft\./.test(graph) ? new URL(graph).origin : "https://graph.microsoft.com";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** What a sealed credential holds. */
type Kept = { access: string; refresh?: string; expiresAt?: number } | { password: string };

/** An opened OAuth credential, and how to renew it once the provider says it ended. */
export interface OAuthCredential { token: string; renew(): Promise<string> }

/** How the providers reach a person's mailbox: with their binding's credential, never another's. */
export interface MailCredentials {
  binding(workspace: string, access: MailboxAccess): Promise<MailBindingRecord>;
  oauth(workspace: string, access: MailboxAccess): Promise<OAuthCredential>;
  password(workspace: string, access: MailboxAccess): Promise<{ binding: MailBindingRecord; password: string }>;
  /** Marks the binding as needing its person again, says so once, and answers the refusal to throw. */
  lapse(workspace: string, binding: MailBindingRecord, reason: string): Promise<WorkspaceError>;
  endpoints: MailSettings["endpoints"];
}

/** The refusal a mailbox that waits to be reconnected answers every call with. */
export const reconnectError = (address: string, reason?: string) => new WorkspaceError("precondition_failed",
  `Reconnect ${address}: ${reason ?? "its provider no longer takes the workspace's sign-in."} Sign in again from the menu of mailboxes.`,
  { hint: "Call mail.account.connect for the provider, or mail.account.imap.add with the password again.", hintCapabilities: ["mail.account.connect", "mail.account.imap.add"], detail: { reconnect: true, mailbox: address } });

export interface AccountsDeps {
  settings: MailSettings;
  repository: MailRepository;
  secrets?: SecretStore;
  events?: Events;
  audit?: AuditRepository;
  /** The workspace's own address, which Google and Microsoft send people back to. */
  origin: () => string;
  /** Checks a mailbox on an IMAP and SMTP server with its password: throws SignInRefused or ServerUnreachable. */
  checkImap?: (server: { imap: MailServerAddress; smtp: MailServerAddress; user: string }, password: string) => Promise<void>;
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
    await deps.events?.publish(context, "mail.account.changed", {
      user: binding.user, address: binding.address, provider: binding.provider, kind: binding.kind ?? "personal", state,
    }, { subject: binding.address });
  }
  async function audited(context: ExecutionContext, capability: string, address: string) {
    await deps.audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability, outcome: "done", requestId: context.requestId,
      operation: { service: "mail", resource: { workspace: context.workspace, type: "mail.mailbox", id: address } },
    }).catch(() => undefined);
  }

  /** Where a person may connect a mailbox now, each with why not (MAIL-007). */
  async function options(workspace: string): Promise<MailConnectOption[]> {
    const allowed = await settings.providers(workspace);
    const servers = await settings.imapServers(workspace);
    return Promise.all(mailConnectKinds.map(async (provider): Promise<MailConnectOption> => {
      const option = await offered(workspace, provider, allowed, servers);
      if (!deps.regions || !allowed.includes(provider)) return option;
      // G7: where the provider would keep the mail, and whether the organization's policy allows it (GLB-054).
      const { region, residency } = await deps.regions.of(systemContext(workspace), provider);
      return { ...option, ...(region ? { region } : {}), ...(option.available && residency && !residency.allowed ? { available: false, reason: residency.reason } : {}) };
    }));
  }
  async function offered(workspace: string, provider: MailConnectKind, allowed: MailConnectKind[], servers: string[]): Promise<MailConnectOption> {
    if (!allowed.includes(provider)) return { provider, available: false, reason: "The organization does not let people connect mailboxes here." };
    if (!deps.secrets) return { provider, available: false, reason: "This server keeps no sealed secrets." };
    if (provider === "imap") return servers.length ? { provider, available: true } : { provider, available: false, reason: "The organization allows no IMAP server yet. An administrator names them in Admin › Apps › Mail." };
    return await settings.application(workspace, provider) ? { provider, available: true }
      : { provider, available: false, reason: `The organization has not set its application at ${provider === "gmail" ? "Google" : "Microsoft"}. An administrator sets it in Admin › Apps › Mail.` };
  }
  async function allowed(context: ExecutionContext, provider: MailConnectKind) {
    const { workspace } = context;
    const option = await offered(workspace, provider, await settings.providers(workspace), await settings.imapServers(workspace));
    if (!option.available) throw new WorkspaceError(provider === "imap" || !(await settings.providers(workspace)).includes(provider) ? "forbidden" : "not_configured", option.reason ?? "Not available.");
    // Checked as the caller, so that a refusal by the residency policy is recorded with who asked (G9).
    await deps.regions?.check(context, provider);
  }
  async function application(workspace: string, provider: "gmail" | "microsoft"): Promise<MailApplication> {
    const found = await settings.application(workspace, provider);
    if (!found) throw new WorkspaceError("not_configured", `The organization has not set its application at ${provider === "gmail" ? "Google" : "Microsoft"}.`);
    return found;
  }

  /** The token endpoint, as each provider names it. */
  async function tokenAt(workspace: string, app: MailApplication) {
    const endpoints = await settings.endpoints(workspace);
    return app.provider === "gmail" ? endpoints.googleToken : `${endpoints.microsoftLogin}/${encodeURIComponent(app.tenant ?? "organizations")}/oauth2/v2.0/token`;
  }
  async function tokens(workspace: string, app: MailApplication, form: Record<string, string>) {
    const endpoints = await settings.endpoints(workspace);
    const body = new URLSearchParams({ ...form, client_id: app.clientId, client_secret: app.clientSecret, ...(app.provider === "microsoft" ? { scope: graphScopes(endpoints.graph) } : {}) });
    let response: Response;
    try {
      response = await fetcher(await tokenAt(workspace, app), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new WorkspaceError("unavailable", `${app.provider === "gmail" ? "Google" : "Microsoft"} does not answer: ${(error as Error).message}`, { retryable: true });
    }
    const answer = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
    return { ok: response.ok && Boolean(answer.access_token), status: response.status, answer };
  }

  async function credential(workspace: string, access: MailboxAccess): Promise<MailBindingRecord> {
    if (!access.owner) throw new WorkspaceError("forbidden", `Nobody's connection reaches ${access.address}.`);
    const login = (access.via ?? access.address).trim().toLowerCase();
    const binding = (await repository.bindings(workspace, access.owner)).find((entry) => entry.address === login);
    if (!binding) throw new WorkspaceError("forbidden", `You have no connection to ${login}.`);
    if (binding.state === "reconnect") throw reconnectError(binding.address, binding.reason);
    return binding;
  }

  const credentials: MailCredentials = {
    endpoints: settings.endpoints,
    binding: credential,
    async lapse(workspace, binding, reason) {
      const current = (await repository.bindings(workspace, binding.user)).find((entry) => entry.address === binding.address);
      if (current && current.state !== "reconnect") {
        await repository.putBinding({ ...current, state: "reconnect", reason });
        await changed(systemContext(workspace), current, "reconnect");
      }
      return reconnectError(binding.address, reason);
    },
    async oauth(workspace, access) {
      const binding = await credential(workspace, access);
      const kept = await opened(binding);
      if (!kept || !("access" in kept)) throw await credentials.lapse(workspace, binding, "its sign-in cannot be opened: the server's key changed since it was sealed.");
      const app = binding.provider === "gmail" || binding.provider === "microsoft" ? await settings.application(workspace, binding.provider) : undefined;
      const renew = async (): Promise<string> => {
        if (!kept.refresh || !app) throw await credentials.lapse(workspace, binding, app ? "its sign-in ended." : "the organization's application at the provider is no longer set.");
        const answer = await tokens(workspace, app, { grant_type: "refresh_token", refresh_token: kept.refresh });
        if (!answer.ok) {
          // invalid_grant: the person or an administrator revoked the grant, or it expired (MAT-06's "reconnect").
          if (answer.status >= 400 && answer.status < 500) throw await credentials.lapse(workspace, binding, `${binding.provider === "gmail" ? "Google" : "Microsoft"} no longer accepts the sign-in (${answer.answer.error ?? answer.status}).`);
          throw new WorkspaceError("unavailable", `${binding.provider === "gmail" ? "Google" : "Microsoft"} did not renew the sign-in (${answer.status}).`, { retryable: true });
        }
        Object.assign(kept, { access: answer.answer.access_token!, ...(answer.answer.refresh_token ? { refresh: answer.answer.refresh_token } : {}), ...(answer.answer.expires_in ? { expiresAt: now() + answer.answer.expires_in * 1000 } : {}) });
        await seal(kept, binding.secret);
        return kept.access;
      };
      const token = kept.expiresAt !== undefined && kept.expiresAt <= now() + EARLY_MS ? await renew() : kept.access;
      return { token, renew };
    },
    async password(workspace, access) {
      const binding = await credential(workspace, access);
      const kept = await opened(binding);
      if (!kept || !("password" in kept)) throw await credentials.lapse(workspace, binding, "its password cannot be opened: the server's key changed since it was sealed.");
      return { binding, password: kept.password };
    },
  };

  const view = (binding: MailBindingRecord): MailAccount => ({
    address: binding.address, name: binding.name ?? binding.address, provider: binding.provider as MailConnectKind, kind: binding.kind ?? "personal", state: binding.state,
    ...(binding.reason ? { reason: binding.reason } : {}), ...(binding.via ? { via: binding.via } : {}),
    ...(binding.server ? { imap: binding.server.imap, smtp: binding.server.smtp } : {}), createdAt: binding.createdAt,
  });
  const connectedOf = async (workspace: string, user: string) => (await repository.bindings(workspace, user)).filter((binding) => binding.provider !== "stalwart");

  /** Keeps a mailbox a person connected, in place of one at the same address, and forgets the credential it replaced. */
  async function keep(context: ExecutionContext, binding: MailBindingRecord) {
    const before = (await repository.bindings(context.workspace, binding.user)).find((entry) => entry.address === binding.address);
    if (before && before.provider !== binding.provider) throw new WorkspaceError("conflict", `You have ${binding.address} already, at another provider. Remove it first.`);
    await repository.putBinding({ ...binding, createdAt: before?.createdAt ?? binding.createdAt });
    if (before?.secret && before.secret !== binding.secret) await forget(before.secret);
    await changed(context, binding, "connected");
    return view({ ...binding, createdAt: before?.createdAt ?? binding.createdAt });
  }

  /** Takes a mailbox away with what reaches through it, forgetting its credential. */
  async function drop(context: ExecutionContext, user: string, address: string) {
    const all = await repository.bindings(context.workspace, user);
    const target = all.find((entry) => entry.address === address && entry.provider !== "stalwart");
    if (!target) return false;
    for (const binding of [target, ...all.filter((entry) => entry.via === address && entry.provider !== "stalwart")]) {
      await repository.removeBinding(context.workspace, user, binding.address);
      await forget(binding.secret);
      await changed(context, binding, "removed");
    }
    return true;
  }

  return {
    credentials,
    options,
    redirectUri,

    /** The mailboxes the caller connected, never their credentials. */
    async list(context: ExecutionContext): Promise<MailAccount[]> {
      return (await connectedOf(context.workspace, context.actor.id)).map(view);
    },

    /** For administrators: everyone's connected mailboxes, with whose they are. */
    async everyone(workspace: string) {
      return (await repository.bindings(workspace)).filter((binding) => binding.provider !== "stalwart");
    },

    /**
     * Starts signing in at Google or Microsoft (MAIL-007): answers the address the person opens. Their answer comes back
     * to the workspace's callback, which finishes it as `finish`.
     */
    async connect(context: ExecutionContext, input: { provider: MailConnectKind; loginHint?: string }) {
      if (input.provider === "imap") throw new WorkspaceError("invalid_input", "A mailbox on an IMAP server is added with its addresses and password: mail.account.imap.add.", { hintCapabilities: ["mail.account.imap.add"] });
      await allowed(context, input.provider);
      const app = await application(context.workspace, input.provider);
      const endpoints = await settings.endpoints(context.workspace);
      for (const expired of await repository.expiredSignIns(now())) await forget(expired.verifier);
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const uri = redirectUri();
      await repository.addSignIn({ workspace: context.workspace, id: sha256(state), user: context.actor.id, provider: input.provider, verifier: await secrets().write(verifier), redirectUri: uri, createdAt: now(), expiresAt: now() + SIGN_IN_MS });
      const common = { client_id: app.clientId, redirect_uri: uri, response_type: "code", state, code_challenge: challenge, code_challenge_method: "S256", ...(input.loginHint ? { login_hint: input.loginHint } : {}) };
      const address = input.provider === "gmail"
        ? `${endpoints.googleAuthorize}?${new URLSearchParams({ ...common, scope: GMAIL_SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "true" })}`
        : `${endpoints.microsoftLogin}/${encodeURIComponent(app.tenant ?? "organizations")}/oauth2/v2.0/authorize?${new URLSearchParams({ ...common, scope: graphScopes(endpoints.graph), response_mode: "query" })}`;
      return { provider: input.provider, authorizationUrl: address, expiresAt: now() + SIGN_IN_MS };
    },

    /**
     * The provider sent its person back. With a code, the grant is sealed and the mailbox the provider names is bound
     * to them, or reconnected; with an error, nothing changes and the error says why.
     */
    async finish(context: ExecutionContext, input: { state: string; code?: string; error?: string }) {
      const signIn = await repository.takeSignIn(sha256(input.state));
      if (!signIn || signIn.workspace !== context.workspace || signIn.user !== context.actor.id) {
        throw new WorkspaceError("not_found", "There is no sign-in of yours with this state: it was finished already, or started by someone else.");
      }
      const verifier = await secrets().read(signIn.verifier);
      await forget(signIn.verifier);
      if (signIn.expiresAt < now() || !verifier) throw new WorkspaceError("precondition_failed", "The sign-in took too long. Start it again.");
      const who = signIn.provider === "gmail" ? "Google" : "Microsoft";
      if (input.error || !input.code) throw new WorkspaceError("forbidden", `${who} did not let the workspace in (${(input.error ?? "no code").slice(0, 100)}).`);
      const app = await application(context.workspace, signIn.provider);
      const answer = await tokens(context.workspace, app, { grant_type: "authorization_code", code: input.code, redirect_uri: signIn.redirectUri, code_verifier: verifier });
      if (!answer.ok) throw new WorkspaceError("precondition_failed", `${who} did not give a token for the code (${answer.answer.error ?? answer.status}).`);
      const token = answer.answer.access_token!;
      const endpoints = await settings.endpoints(context.workspace);
      // The mailbox is the one the provider names for the grant, never one the page or the person says.
      const profile = signIn.provider === "gmail"
        ? await fetcher(`${endpoints.gmail}/gmail/v1/users/me/profile`, { headers: { authorization: `Bearer ${token}` } })
        : await fetcher(`${endpoints.graph}/v1.0/me?$select=mail,userPrincipalName,displayName`, { headers: { authorization: `Bearer ${token}` } });
      if (!profile.ok) throw new WorkspaceError("precondition_failed", `${who} did not say which mailbox the sign-in is for (${profile.status}).`);
      const said = await profile.json() as { emailAddress?: string; mail?: string | null; userPrincipalName?: string; displayName?: string };
      const address = (said.emailAddress ?? said.mail ?? said.userPrincipalName ?? "").trim().toLowerCase();
      if (!ADDRESS.test(address)) throw new WorkspaceError("precondition_failed", `${who} named no mail address for the sign-in.`);
      const before = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === address);
      const secret = await seal({ access: token, ...(answer.answer.refresh_token ? { refresh: answer.answer.refresh_token } : {}), ...(answer.answer.expires_in ? { expiresAt: now() + answer.answer.expires_in * 1000 } : {}) });
      const account = await keep(context, {
        workspace: context.workspace, user: context.actor.id, address, provider: signIn.provider, state: "active", createdAt: now(), secret, kind: "personal",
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
      await allowed(context, "imap");
      const address = input.address.trim().toLowerCase();
      if (!ADDRESS.test(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
      if (!input.password) throw new WorkspaceError("invalid_input", "Give the password made for applications.");
      const servers = await settings.imapServers(context.workspace);
      for (const [what, server] of [["IMAP", input.imap], ["SMTP", input.smtp]] as const) {
        const host = server.host.trim().toLowerCase();
        if (!hostAllowed(host, servers)) throw new WorkspaceError("forbidden", `The organization does not allow the ${what} server ${host}. Its administrators name the servers allowed in Admin › Apps › Mail.`);
        if (server.security === "none" && !isLoopback(host)) throw new WorkspaceError("invalid_input", `The ${what} server is reached over TLS or STARTTLS: a password travels to it. Only a server on this machine is reached without.`);
      }
      const server = {
        imap: { host: input.imap.host.trim().toLowerCase(), port: input.imap.port, security: input.imap.security },
        smtp: { host: input.smtp.host.trim().toLowerCase(), port: input.smtp.port, security: input.smtp.security }, user: input.user?.trim() || address,
      };
      if (!deps.checkImap) throw new WorkspaceError("not_configured", "This server cannot reach IMAP servers.");
      try {
        await deps.checkImap(server, input.password);
      } catch (error) {
        if ((error as Error).name === "SignInRefused" || /refused the user name or the password/.test((error as Error).message)) {
          throw new WorkspaceError("invalid_input", `${(error as Error).message} Check the user name and the password made for applications.`, { detail: { field: "password" } });
        }
        throw new WorkspaceError("unavailable", (error as Error).message, { retryable: true });
      }
      const before = (await repository.bindings(context.workspace, context.actor.id)).find((entry) => entry.address === address);
      const secret = await seal({ password: input.password });
      const account = await keep(context, {
        workspace: context.workspace, user: context.actor.id, address, provider: "imap", state: "active", createdAt: now(), secret, kind: "personal", server,
        name: input.name?.trim() || before?.name || context.actor.name || address,
      });
      return { account };
    },

    /**
     * Opens a mailbox Microsoft 365 shares with the person through their own (MAIL-025): Microsoft 365 is asked with
     * their sign-in whether they may read it, and decides at each call; nothing of theirs is copied.
     */
    async addShared(context: ExecutionContext, input: { mailbox: string; address: string; name?: string }) {
      const via = input.mailbox.trim().toLowerCase();
      const address = input.address.trim().toLowerCase();
      if (!ADDRESS.test(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
      const own = (await connectedOf(context.workspace, context.actor.id)).find((entry) => entry.address === via && (entry.kind ?? "personal") === "personal");
      if (!own) throw new WorkspaceError("forbidden", `You have not connected ${via}. mail.account.list names the mailboxes you connected.`, { hintCapabilities: ["mail.account.list"] });
      if (own.provider !== "microsoft") {
        throw new WorkspaceError("unsupported", own.provider === "gmail"
          ? "Gmail's API opens only the signed-in person's own mailbox: a mailbox delegated to them in Gmail is not reached through it."
          : "A server reached by IMAP has no shared mailboxes the workspace can find.");
      }
      if (own.state === "reconnect") throw reconnectError(own.address, own.reason);
      if (address === via) throw new WorkspaceError("invalid_input", "That is your own mailbox.");
      if (!deps.probeShared) throw new WorkspaceError("not_configured", "This server cannot reach Microsoft 365.");
      const found = await deps.probeShared(context.workspace, { address, via, owner: context.actor.id });
      const account = await keep(context, {
        workspace: context.workspace, user: context.actor.id, address, provider: "microsoft", state: "active", createdAt: now(), kind: "shared", via,
        name: input.name?.trim() || found.name || address,
      });
      return { account };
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
