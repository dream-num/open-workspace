import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isAddress, mailRoutes, type MailboxView, type ProviderSetting } from "@open-workspace/mail-contracts";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import { organizationAdministers } from "./instance.ts";
import type { OAuthAccess } from "./providers/gmail.ts";
import type { ImapSettings } from "./providers/imap.ts";
import { CredentialRefused, type MailProvider, type ProviderAccount } from "./providers/provider.ts";
import type { MailboxRecord, MailRepository, ProviderRecord } from "./repository.ts";

/*
 * Mailboxes people bring (MAIL-007, MAIL-025): Gmail and Microsoft 365 through the application their organization
 * registered at Google and at Microsoft, with the person's consent; any server by IMAP and SMTP with a password made
 * for applications; and the shared mailboxes Microsoft 365 gives them. The organization says which providers its
 * people may bind and, for IMAP, which servers. Every credential is sealed on the server and never answered to the
 * page; a person unbinds their own, and an administrator can end all of a person's bindings.
 */

export interface Endpoints {
  googleAuthorize: string; googleToken: string; gmailApi: string;
  /** Microsoft's sign-in, before the tenant: https://login.microsoftonline.com. */
  microsoftLogin: string; graphApi: string;
}

export interface BindingOptions {
  repository: MailRepository;
  secrets: SecretStore;
  events?: Events;
  providers: Partial<Record<MailboxRecord["provider"], MailProvider>>;
  endpoints(): Promise<Endpoints>;
  /** The page's address, which the providers send the person back to; for a deployment without one, the page's own. */
  page?: string;
  testing: boolean;
  now?(): number;
}

type Tokens = { access_token: string; refresh_token?: string; expires_at: number };
const SCOPES = {
  gmail: "https://mail.google.com/ openid email",
  microsoft: "offline_access User.Read Mail.ReadWrite Mail.Send Mail.ReadWrite.Shared Mail.Send.Shared",
};
const TEN_MINUTES = 10 * 60 * 1000;
const newId = () => `mb${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const local = (host: string) => host === "localhost" || (isIP(host) !== 0 && /^(127\.|::1$)/.test(host));

/** Whether a host is one the organization allows: its name, or `*.example.com` for any below example.com. */
export const hostAllowed = (host: string, allowed: string[]) => allowed.some((entry) => {
  const rule = entry.trim().toLowerCase();
  const name = host.trim().toLowerCase();
  return rule.startsWith("*.") ? name.endsWith(rule.slice(1)) : name === rule;
});

export function createBindings(options: BindingOptions) {
  const { repository, secrets, events } = options;
  const now = options.now ?? Date.now;
  const announce = async (context: ExecutionContext, data: Record<string, unknown>, subject: string) => {
    if (events) await events.publish(context, "mail.binding.changed", data, { subject });
  };
  const settingOf = async (workspace: string, provider: MailboxRecord["provider"]) => (await repository.providers(workspace)).find((entry) => entry.provider === provider);

  async function viewOf(record: ProviderRecord | undefined, provider: MailboxRecord["provider"]): Promise<ProviderSetting> {
    return {
      provider, enabled: record?.enabled ?? false, ...(record?.clientId ? { clientId: record.clientId } : {}),
      ...(provider !== "imap" ? { secretSet: Boolean(record?.secretRef && await secrets.read(record.secretRef)) } : {}),
      ...(record?.tenant ? { tenant: record.tenant } : {}), ...(provider === "imap" ? { servers: record?.servers ?? [] } : {}), version: record?.version ?? 0,
    };
  }

  /** The organization's providers for people to bind, as Admin › Apps › Mail › Providers shows them. */
  async function list(context: ExecutionContext) {
    if (!organizationAdministers(context)) throw new WorkspaceError("forbidden", "Only the organization's administrators manage its mail providers.");
    const stored = await repository.providers(context.workspace);
    return Promise.all((["gmail", "microsoft", "imap"] as const).map((provider) => viewOf(stored.find((entry) => entry.provider === provider), provider)));
  }

  async function set(context: ExecutionContext, input: { provider: "gmail" | "microsoft" | "imap"; enabled?: boolean; clientId?: string; clientSecret?: string | null; tenant?: string; servers?: string[]; expectedVersion: number }) {
    if (!organizationAdministers(context)) throw new WorkspaceError("forbidden", "Only the organization's administrators manage its mail providers.");
    const before = await settingOf(context.workspace, input.provider);
    if ((before?.version ?? 0) !== input.expectedVersion) throw new WorkspaceError("conflict", "Someone changed this provider since you read it. Read it again.");
    const servers = input.servers?.map((server) => server.trim().toLowerCase()).filter(Boolean);
    if (servers?.some((server) => !/^(\*\.)?[a-z0-9.-]+$/.test(server))) throw new WorkspaceError("invalid_input", "A server is a host name, such as imap.example.com, or *.example.com for every one below example.com.");
    let secretRef = before?.secretRef;
    if (input.clientSecret === null && secretRef) { await secrets.write("", secretRef); secretRef = undefined; }
    else if (input.clientSecret?.trim()) secretRef = await secrets.write(input.clientSecret.trim(), secretRef);
    const record: ProviderRecord = {
      workspace: context.workspace, provider: input.provider, enabled: input.enabled ?? before?.enabled ?? false,
      ...((input.clientId ?? before?.clientId)?.trim() ? { clientId: (input.clientId ?? before?.clientId)!.trim() } : {}), ...(secretRef ? { secretRef } : {}),
      ...((input.tenant ?? before?.tenant)?.trim() ? { tenant: (input.tenant ?? before?.tenant)!.trim() } : {}), ...(servers ?? before?.servers ? { servers: servers ?? before?.servers } : {}),
      version: (before?.version ?? 0) + 1, changedAt: now(), changedBy: context.actor.id,
    };
    if (record.enabled && input.provider !== "imap" && (!record.clientId || !record.secretRef)) {
      throw new WorkspaceError("invalid_input", `${input.provider === "gmail" ? "Google" : "Microsoft"} needs the organization's application: its client id and its secret.`);
    }
    await repository.putProvider(record);
    return viewOf(record, input.provider);
  }

  async function enabledApp(workspace: string, provider: "gmail" | "microsoft") {
    const record = await settingOf(workspace, provider);
    const secret = record?.secretRef ? await secrets.read(record.secretRef) : undefined;
    if (!record?.enabled || !record.clientId || !secret) {
      throw new WorkspaceError("not_enabled", `Your organization does not let people bind ${provider === "gmail" ? "Gmail" : "Microsoft 365"} mailboxes yet. An administrator sets it up in Admin › Apps › Mail › Providers.`);
    }
    return { clientId: record.clientId, secret, tenant: record.tenant ?? "organizations" };
  }
  const redirectOf = (provider: "gmail" | "microsoft", origin?: string) => {
    const page = options.page ?? origin;
    if (!page || !/^https?:\/\//.test(page)) throw new WorkspaceError("invalid_input", "The page's address is needed to come back to after signing in.");
    return `${new URL(page).origin}${mailRoutes.oauthCallback(provider)}`;
  };

  /** The address to send the person to, at Google or Microsoft, to bind their mailbox. */
  async function start(context: ExecutionContext, input: { provider: "gmail" | "microsoft"; origin?: string }) {
    const app = await enabledApp(context.workspace, input.provider);
    const endpoints = await options.endpoints();
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const redirect = redirectOf(input.provider, input.origin);
    await repository.putPending({ state, workspace: context.workspace, user: context.actor.id, userName: context.actor.name, provider: input.provider, verifier, redirect, createdAt: now() });
    const params = new URLSearchParams({
      client_id: app.clientId, redirect_uri: redirect, response_type: "code", scope: SCOPES[input.provider], state, code_challenge: challenge, code_challenge_method: "S256",
      ...(input.provider === "gmail" ? { access_type: "offline", prompt: "consent" } : { prompt: "select_account" }),
    });
    const authorize = input.provider === "gmail" ? endpoints.googleAuthorize : `${endpoints.microsoftLogin}/${encodeURIComponent(app.tenant)}/oauth2/v2.0/authorize`;
    return { provider: input.provider, authorizeUrl: `${authorize}?${params}` };
  }

  async function tokenRequest(provider: "gmail" | "microsoft", workspace: string, form: Record<string, string>) {
    const app = await enabledApp(workspace, provider);
    const endpoints = await options.endpoints();
    const url = provider === "gmail" ? endpoints.googleToken : `${endpoints.microsoftLogin}/${encodeURIComponent(app.tenant)}/oauth2/v2.0/token`;
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(20_000),
      body: new URLSearchParams({ client_id: app.clientId, client_secret: app.secret, ...form }).toString(),
    }).catch((error: Error) => { throw new WorkspaceError("unavailable", `${provider === "gmail" ? "Google" : "Microsoft"} does not answer: ${error.message}.`); });
    const body = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!response.ok || !body.access_token) {
      const reason = `${provider === "gmail" ? "Google" : "Microsoft"} refused the sign-in: ${body.error_description ?? body.error ?? response.status}.`;
      throw body.error === "invalid_grant" ? new CredentialRefused(reason) : new WorkspaceError("unavailable", reason);
    }
    return { access_token: body.access_token, ...(body.refresh_token ? { refresh_token: body.refresh_token } : {}), expires_at: now() + (body.expires_in ?? 3600) * 1000 } as Tokens;
  }

  /** Where the person comes back from Google or Microsoft: the mailbox is bound, or bound again, to them. */
  async function finish(context: ExecutionContext, provider: "gmail" | "microsoft", input: { code?: string; state?: string; error?: string; origin?: string }): Promise<MailboxView["id"]> {
    if (input.error) throw new WorkspaceError("forbidden", `The mailbox was not bound: ${input.error}.`);
    const pending = input.state ? await repository.takePending(input.state) : undefined;
    if (!pending || pending.provider !== provider || pending.workspace !== context.workspace || pending.user !== context.actor.id || now() - pending.createdAt > TEN_MINUTES) {
      throw new WorkspaceError("forbidden", "This sign-in was not started here, by you, in the last ten minutes. Start it again from the menu of mailboxes.");
    }
    const tokens = await tokenRequest(provider, context.workspace, { grant_type: "authorization_code", code: input.code ?? "", redirect_uri: pending.redirect ?? redirectOf(provider, input.origin), code_verifier: pending.verifier });
    const endpoints = await options.endpoints();
    const profile = provider === "gmail"
      ? await fetch(`${endpoints.gmailApi}/gmail/v1/users/me/profile`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }).then((answer) => answer.json()) as { emailAddress?: string }
      : await fetch(`${endpoints.graphApi}/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }).then((answer) => answer.json()) as { mail?: string; userPrincipalName?: string; displayName?: string };
    const address = ("emailAddress" in profile ? profile.emailAddress : (profile as { mail?: string }).mail ?? (profile as { userPrincipalName?: string }).userPrincipalName)?.toLowerCase();
    if (!address || !isAddress(address)) throw new WorkspaceError("unavailable", "The provider did not say which mailbox was signed in to.");
    return bind(context, { provider, address, name: (profile as { displayName?: string }).displayName ?? address, login: address, secret: JSON.stringify(tokens), settings: { email: address } });
  }

  /** Keeps a mailbox bound to the caller with its credential sealed: a new one, or the same address bound again. */
  async function bind(context: ExecutionContext, input: { provider: MailboxRecord["provider"]; address: string; name: string; login: string; secret: string; settings: Record<string, unknown>; kind?: MailboxRecord["kind"] }) {
    const mailboxes = await repository.mailboxes(context.workspace);
    const access = await repository.access(context.workspace, { user: context.actor.id });
    const known = mailboxes.find((mailbox) => mailbox.provider === input.provider && mailbox.address === input.address && access.some((row) => row.mailbox === mailbox.id && row.owner));
    const secretRef = await secrets.write(input.secret, known?.secretRef);
    const record: MailboxRecord = known
      ? { ...known, secretRef, settings: input.settings, state: "ok", login: input.login }
      : { workspace: context.workspace, id: newId(), provider: input.provider, kind: input.kind ?? "personal", address: input.address, name: input.name, login: input.login, secretRef, settings: input.settings, state: "ok", createdAt: now(), createdBy: context.actor.id };
    await repository.atomically(async (store) => {
      await store.putMailbox(record);
      if (!known) await store.putAccess({ workspace: context.workspace, mailbox: record.id, user: context.actor.id, name: context.actor.name, read: true, sendAs: true, manage: true, owner: true, changedAt: now(), changedBy: context.actor.id });
      await announce(context, { mailbox: record.id, provider: record.provider, change: "bound" }, record.id);
    });
    return record.id;
  }

  /** Binds a mailbox on a server the organization allows, with a password made for applications (MAIL-007, MAT-08). */
  async function bindImap(context: ExecutionContext, input: ImapSettings & { address: string; name?: string; login?: string; password: string }) {
    const record = await settingOf(context.workspace, "imap");
    if (!record?.enabled) throw new WorkspaceError("not_enabled", "Your organization does not let people bind mailboxes by IMAP yet. An administrator sets it up in Admin › Apps › Mail › Providers.");
    const address = input.address.trim().toLowerCase();
    if (!isAddress(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
    for (const host of [input.imapHost, input.smtpHost]) {
      if (!hostAllowed(host, record.servers ?? [])) throw new WorkspaceError("forbidden", `Your organization does not allow mail on ${host}. The servers it allows are ${(record.servers ?? []).join(", ") || "none yet"}.`);
    }
    // A password crosses only a protected connection, or none on this machine for tests.
    for (const [host, security] of [[input.imapHost, input.imapSecurity], [input.smtpHost, input.smtpSecurity]] as const) {
      if (security === "none" && !(options.testing && local(host))) throw new WorkspaceError("invalid_input", `${host} is reached with TLS or STARTTLS, so that the password is protected on the way.`);
    }
    const settings: ImapSettings = {
      imapHost: input.imapHost.trim(), imapPort: input.imapPort, imapSecurity: input.imapSecurity, smtpHost: input.smtpHost.trim(), smtpPort: input.smtpPort, smtpSecurity: input.smtpSecurity,
    };
    const login = input.login?.trim() || address;
    const probe: ProviderAccount = { mailbox: { workspace: context.workspace, id: "probe", provider: "imap", kind: "personal", address, name: address, login, settings: settings as unknown as Record<string, unknown>, state: "ok", createdAt: 0, createdBy: context.actor.id }, credential: input.password };
    await options.providers.imap!.test(probe);
    return bind(context, { provider: "imap", address, name: input.name?.trim() || address, login, secret: input.password, settings: settings as unknown as Record<string, unknown> });
  }

  /** A shared mailbox Microsoft 365 gives the person, opened with their own access, as Microsoft allows (MAIL-025, MAT-07). */
  async function bindShared(context: ExecutionContext, input: { mailbox: string; address: string }) {
    const via = await repository.mailbox(context.workspace, input.mailbox);
    const [row] = via ? await repository.access(context.workspace, { mailbox: via.id, user: context.actor.id }) : [];
    if (!via || !row?.owner || via.provider !== "microsoft") throw new WorkspaceError("not_found", "Name a Microsoft 365 mailbox of your own to open the shared one with.");
    const address = input.address.trim().toLowerCase();
    if (!isAddress(address)) throw new WorkspaceError("invalid_input", `${input.address} is not an address.`);
    const shared: MailboxRecord = { ...via, id: newId(), kind: "shared", address, name: address, settings: { ...via.settings, sharedAddress: address, via: via.id }, createdAt: now() };
    await options.providers.microsoft!.test({ mailbox: shared, credential: via.secretRef ? await secrets.read(via.secretRef) : undefined });
    await repository.atomically(async (store) => {
      await store.putMailbox(shared);
      // What the person may do there is Microsoft's to decide: the workspace offers both and Microsoft refuses what it does not allow.
      await store.putAccess({ workspace: context.workspace, mailbox: shared.id, user: context.actor.id, name: context.actor.name, read: true, sendAs: true, manage: false, owner: true, changedAt: now(), changedBy: context.actor.id });
      await announce(context, { mailbox: shared.id, provider: "microsoft", change: "bound" }, shared.id);
    });
    return shared.id;
  }

  async function forget(context: ExecutionContext, mailbox: MailboxRecord) {
    // A credential another binding shares, as a shared mailbox shares its person's, stays while that one does.
    const sharing = (await repository.mailboxes(context.workspace)).some((other) => other.id !== mailbox.id && other.secretRef === mailbox.secretRef);
    await repository.atomically(async (store) => {
      await store.removeMailbox(context.workspace, mailbox.id);
      await announce(context, { mailbox: mailbox.id, provider: mailbox.provider, change: "unbound" }, mailbox.id);
    });
    if (mailbox.secretRef && !sharing) await secrets.write("", mailbox.secretRef);
  }

  /** Unbinds a mailbox the caller brought; its mail stays with its provider. */
  async function unbind(context: ExecutionContext, id: string) {
    const mailbox = await repository.mailbox(context.workspace, id);
    const [row] = mailbox ? await repository.access(context.workspace, { mailbox: id, user: context.actor.id }) : [];
    if (!mailbox || !row?.owner || mailbox.provider === "stalwart") throw new WorkspaceError("not_found", "There is no mailbox of yours bound at Gmail, Microsoft 365 or an IMAP server with that id.");
    await forget(context, mailbox);
    return { removed: id, address: mailbox.address };
  }

  /** Ends every binding a person made, for an administrator (MAIL-007). */
  async function endAll(context: ExecutionContext, user: string) {
    if (!organizationAdministers(context)) throw new WorkspaceError("forbidden", "Only the organization's administrators end a person's bindings.");
    const owned = new Set((await repository.access(context.workspace, { user })).filter((row) => row.owner).map((row) => row.mailbox));
    const ended: string[] = [];
    for (const mailbox of await repository.mailboxes(context.workspace)) {
      if (!owned.has(mailbox.id) || mailbox.provider === "stalwart") continue;
      await forget(context, mailbox);
      ended.push(mailbox.address);
    }
    return { user, ended };
  }

  /** The current token of a bound mailbox, refreshed with the organization's application when it is about to end. */
  const oauth = (provider: "gmail" | "microsoft"): OAuthAccess => {
    async function tokensOf(account: ProviderAccount) {
      try { return JSON.parse(account.credential ?? "") as Tokens; } catch { throw new CredentialRefused(`${account.mailbox.address} needs to be connected again.`); }
    }
    async function renewed(account: ProviderAccount) {
      const tokens = await tokensOf(account);
      if (!tokens.refresh_token) throw new CredentialRefused(`${account.mailbox.address} needs to be connected again.`);
      const next = await tokenRequest(provider, account.mailbox.workspace, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
      const kept = { ...next, refresh_token: next.refresh_token ?? tokens.refresh_token };
      account.credential = JSON.stringify(kept);
      if (account.mailbox.secretRef) await secrets.write(account.credential, account.mailbox.secretRef);
      return kept.access_token;
    }
    return {
      async token(account) {
        const tokens = await tokensOf(account);
        return tokens.expires_at - 60_000 > now() ? tokens.access_token : renewed(account);
      },
      refresh: renewed,
    };
  };

  return { list, set, start, finish, bindImap, bindShared, unbind, endAll, oauth };
}

export type Bindings = ReturnType<typeof createBindings>;
