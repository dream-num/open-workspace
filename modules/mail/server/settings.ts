import type { ServerConfigDefinition as ConfigDefinition } from "@open-workspace/server-core/config/values";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  MAIL_INBOUND_ATTACHMENT_LIMIT, MAIL_OUTBOUND_ATTACHMENT_LIMIT, mailConnectKinds, mailSpamActions,
  type MailConnectKind, type MailMode, type MailSpamAction,
} from "@open-workspace/mail-contracts";
import { undoPreferenceSetting } from "./undo-preferences.ts";

/*
 * Mail's settings and secrets (MAIL-003, CFG-05): whether this deployment offers self-hosted mail, and for each
 * organization its mode, where its native `open-workspace-mail` service is reached, and its internal bearer secret.
 * The deployment sets them with WORKSPACE_MAIL_…; `ows start` sets the test mode's from the local test it finds
 * in the data directory (apps/server/bin/mail.mjs). An organization's administrators configure it in
 * Admin › Apps › Mail. The secret is written and never read back through any way in.
 */

const setting = (definition: Omit<ConfigDefinition, "version" | "scopes" | "effect"> & Partial<Pick<ConfigDefinition, "scopes" | "effect">>): ConfigDefinition =>
  ({ version: 1, scopes: ["organization"], effect: "live", ...definition });

export const mailSettings: ConfigDefinition[] = [
  undoPreferenceSetting,
  setting({ key: "mail.external.inbound", type: "enum", options: ["internal", "replies", "domains", "all"], default: "all",
    scopes: ["organization", "department", "group", "user"], retainResetVersion: true,
    optionLabels: { internal: "Internal only", replies: "Replies only", domains: "Selected domains", all: "All senders" },
    label: "Incoming external mail", description: "Allow external senders, selected domains, replies to sent messages, or internal mail only." }),
  setting({ key: "mail.external.domains", type: "list", default: [], scopes: ["organization", "department", "group", "user"], retainResetVersion: true,
    label: "Allowed sender domains", description: "Exact sender domains for incoming mail when selected domains are allowed." }),
  setting({ key: "mail.external.outbound", type: "boolean", default: true, scopes: ["organization", "department", "group", "user"], retainResetVersion: true,
    label: "Send external mail", description: "Allow this sender to send messages outside the organization." }),
  setting({ key: "mail.selfHosted", type: "boolean", default: true, scopes: [], label: "Self-hosted mail",
    description: "Whether this deployment offers mail on the organization's native mail server (decision 0105). Turned off, Mail connects no instance and says so; external mailboxes people already have elsewhere come with E3." }),
  setting({ key: "mail.native.mode", type: "enum", options: ["off", "test", "connected"], default: "off", label: "Mail server",
    description: "Off; the local test on the workspace's own machine, for the demonstration domain openworkspace.test only (`ows add mail --test`); or an open-workspace-mail service connected over Unix socket, HTTP, or HTTPS (decision 0105)." }),
  setting({
    key: "mail.native.url", type: "string", label: "Mail server address",
    description: "Where the workspace's server reaches open-workspace-mail, such as unix:///var/run/open-workspace-mail.sock, http://127.0.0.1:8026 in test mode, or https://mail-internal.example.com in a cluster.",
  }),
  setting({ key: "mail.native.secret", type: "secret", label: "Mail server internal secret",
    description: "Shared bearer secret for internal API calls to open-workspace-mail. Kept sealed on the server; it never reaches the page or a log." }),

  setting({ key: "mail.import.personal", type: "boolean", default: false, label: "Members can import their own mail",
    description: "Allow a member to copy mail using their own source sign-in into a personal organization mailbox assigned to them. The allowed IMAP servers and data residency policy still apply." }),
  setting({ key: "mail.import.url", type: "url", scopes: [], label: "Private mail import worker",
    description: "The deployment's trusted mail migration worker. The workspace hands it mailbox credentials for a run. HTTPS is required outside loopback." }),
  setting({ key: "mail.import.secret", type: "secret", scopes: [], label: "Mail import worker credential",
    description: "The deployment-wide shared credential of its private import worker. Kept sealed on the workspace server." }),

  // E3 / BP40: the mailboxes people already have, connected by themselves (MAIL-007, MAIL-010, MAIL-EXT-003).
  setting({ key: "mail.externalAccounts.allowed", type: "boolean", default: true, label: "Allow external mail accounts",
    description: "Whether members may connect and sync personal external mailboxes (Gmail, Microsoft 365, and IMAP/SMTP). Turned off, new external connections and external mailbox reads, syncs, and sends are refused organization-wide." }),
  setting({ key: "mail.connect.providers", type: "list", default: [...mailConnectKinds], narrows: true, label: "Mailboxes people may connect",
    description: "Where people may connect a mailbox of their own: gmail, microsoft (Microsoft 365) and imap (any server by IMAP and SMTP). Gmail and Microsoft 365 also need the organization's application, set below." }),
  setting({ key: "mail.imap.servers", type: "list", default: [], label: "IMAP and SMTP servers allowed",
    description: "The servers people may connect a mailbox on by IMAP and SMTP, by host name, such as imap.example.com, or *.example.com for every host of a domain. None by default: a server not listed is refused." }),
  setting({ key: "mail.google.clientId", type: "string", label: "Google application's client id",
    description: "The OAuth client id of the organization's own application at Google (an internal one, so that Gmail's restricted scope needs no review), of the type web application, with the address Admin › Apps › Mail shows as its redirect URI." }),
  setting({ key: "mail.google.clientSecret", type: "secret", label: "Google application's client secret",
    description: "The client secret of that application. Kept sealed on the server; it never reaches the page or a log." }),
  setting({ key: "mail.microsoft.clientId", type: "string", label: "Microsoft application's client id",
    description: "The application (client) id of the organization's own app registration at Microsoft Entra, with the redirect URI Admin › Apps › Mail shows and the delegated permissions Mail.ReadWrite, Mail.Send, Mail.ReadWrite.Shared, Mail.Send.Shared and User.Read, consented by an administrator." }),
  setting({ key: "mail.microsoft.tenant", type: "string", default: "organizations", label: "Microsoft tenant",
    description: "The Microsoft Entra tenant people sign in from: its id or domain, or organizations for any work account." }),
  setting({ key: "mail.microsoft.clientSecret", type: "secret", label: "Microsoft application's client secret",
    description: "A client secret of that app registration. Kept sealed on the server; it never reaches the page or a log." }),
  // E3's second part: Gmail's delegated mailboxes, Microsoft 365's shared ones found for a person, OAuth for IMAP.
  setting({ key: "mail.google.serviceAccount", type: "secret", label: "Google service account's key, for delegated mailboxes",
    description: "The JSON key of a service account to which the organization's Google Workspace administrators gave domain-wide delegation for the scope https://www.googleapis.com/auth/gmail.modify (Google Admin console › Security › API controls). With it, a person opens a Gmail mailbox delegated to them in Gmail: the workspace checks with Google that the delegation is accepted, then acts in that mailbox for them alone. Without it, delegated mailboxes are not offered. Kept sealed on the server; it never reaches the page or a log." }),
  setting({ key: "mail.microsoft.sharedMailboxes", type: "list", default: [], label: "Microsoft 365 shared mailboxes people may find",
    description: "The organization's shared mailboxes in Microsoft 365, by address, or as Name <address>. Microsoft Graph lists no mailbox shared with a person, so when someone looks for theirs, Microsoft 365 is asked with their own sign-in about each one named here, and only those it lets them open are offered. One not named here can still be opened by its address." }),
  setting({ key: "mail.imap.oauth.authorizeEndpoint", type: "url", label: "IMAP servers' OAuth sign-in address",
    description: "The OAuth 2.0 authorization endpoint of the organization's IMAP and SMTP servers, such as https://sso.example.com/oauth2/authorize. Set with the token address and the application's id, people sign in there instead of giving a password for applications, and the servers are signed in to with OAUTHBEARER (RFC 7628) or XOAUTH2. HTTPS, or an address on this machine." }),
  setting({ key: "mail.imap.oauth.tokenEndpoint", type: "url", label: "IMAP servers' OAuth token address",
    description: "The OAuth 2.0 token endpoint of the same authorization server. HTTPS, or an address on this machine." }),
  setting({ key: "mail.imap.oauth.clientId", type: "string", label: "IMAP servers' OAuth client id",
    description: "The client id of the organization's application at that authorization server, with the redirect URI Admin › Apps › Mail shows." }),
  setting({ key: "mail.imap.oauth.clientSecret", type: "secret", label: "IMAP servers' OAuth client secret",
    description: "The client secret of that application, where it has one. Kept sealed on the server; it never reaches the page or a log." }),
  setting({ key: "mail.imap.oauth.scope", type: "string", label: "IMAP servers' OAuth scopes",
    description: "The scopes that let a token sign in to the IMAP and SMTP servers, separated by spaces, such as https://mail.google.com/ for Gmail's or https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access for Exchange Online's. Ask for a refresh token too where the server needs it named (offline_access)." }),
  // G7: where each outside provider keeps the organization's mail, as a region the deployment registered (G9; GLB-054).
  ...(["google", "microsoft", "imap"] as const).map((provider) => setting({
    key: `mail.${provider}.region`, type: "string", label: `Region of ${provider === "google" ? "Gmail" : provider === "microsoft" ? "Microsoft 365" : "the IMAP servers"}`,
    description: `The region, as Admin › Account › Data regions names it, where ${provider === "google" ? "Google keeps the organization's Gmail (its Google Workspace data region)" : provider === "microsoft" ? "Microsoft keeps the organization's Exchange Online mailboxes (its Microsoft 365 geography)" : "the IMAP servers people connect keep their mail"}. Left empty it is not declared, and a residency policy that limits where mail is kept does not let people connect mailboxes there.`,
  })),
  // E4: how long each recipient's delivery of a send is kept (MAIL-031).
  setting({ key: "mail.delivery.retentionDays", type: "integer", default: 90, minimum: 7, maximum: 730, label: "Keep delivery records",
    description: "How many days the workspace keeps what became of each recipient of a message sent from the organization's mail server: 90 by default, from 7 days to 2 years (MAIL-031). The records hold no subject, text or file; older ones are forgotten with their send." }),
  // BP22: POP/IMAP access policy, spam/malware protection, attachment limits, legal signature, and outgoing mail gateway.
  setting({ key: "mail.imapEnabled", type: "boolean", default: true, label: "Allow external IMAP clients",
    description: "Whether members may connect external mail clients (such as Thunderbird or Apple Mail) to their organization mailboxes over IMAP. Turned off, IMAP client access and credential issuance are refused." }),
  setting({ key: "mail.popEnabled", type: "boolean", default: false, label: "Allow external POP clients",
    description: "Whether members may connect external mail clients to their organization mailboxes over POP3. Turned off by default; when disabled, POP client access and credential issuance are refused." }),
  setting({ key: "mail.security.spamFilterEnabled", type: "boolean", default: true, label: "Filter spam mail",
    description: "Evaluate incoming mail against the organization's spam filter threshold and route flagged messages to Spam or Quarantine." }),
  setting({ key: "mail.security.spamThreshold", type: "integer", default: 5, minimum: 1, maximum: 20, label: "Spam score threshold",
    description: "Spam score threshold (1 to 20, default 5) at or above which incoming messages are flagged as spam." }),
  setting({ key: "mail.security.spamAction", type: "enum", options: [...mailSpamActions], default: "spam", label: "Action for spam messages",
    description: "What happens to incoming messages flagged as spam: move to Spam (spam), route to Quarantine (quarantine), or reject at delivery (reject)." }),
  setting({ key: "mail.security.virusScanEnabled", type: "boolean", default: true, label: "Block infected mail and attachments",
    description: "Scan incoming and outgoing messages and attachments for malware signatures (including EICAR) and block infected deliveries." }),
  setting({ key: "mail.security.blockExecutableAttachments", type: "boolean", default: true, label: "Block executable attachments",
    description: "Block attachments with executable extensions (.exe, .bat, .cmd, .scr, .pif, .com, .vbs) on outgoing and incoming mail." }),
  setting({ key: "mail.legalSignature", type: "string", label: "Mandatory legal signature",
    description: "An organization-wide legal disclaimer automatically appended to every outgoing message in plain text and HTML. Senders cannot remove it." }),
  setting({ key: "mail.attachments.maxOutboundBytes", type: "integer", default: MAIL_OUTBOUND_ATTACHMENT_LIMIT, minimum: 1024 * 1024, maximum: 50 * 1024 * 1024, label: "Maximum outbound attachment size (bytes)",
    description: "Maximum combined size of attachments on an outgoing message in bytes. Defaults to 25 MB (26,214,400 bytes), matching Google Workspace." }),
  setting({ key: "mail.attachments.maxInboundBytes", type: "integer", default: MAIL_INBOUND_ATTACHMENT_LIMIT, minimum: 1024 * 1024, maximum: 100 * 1024 * 1024, label: "Maximum inbound attachment size (bytes)",
    description: "Maximum combined size of attachments on an incoming message in bytes. Defaults to 50 MB (52,428,800 bytes), matching Google Workspace." }),
  setting({ key: "mail.gateway.enabled", type: "boolean", default: false, label: "Organization outgoing mail gateway",
    description: "Route outgoing organization mail through the configured SMTP relay gateway." }),
  setting({ key: "mail.gateway.host", type: "string", label: "Outgoing gateway host",
    description: "Host name of the organization-wide outgoing SMTP relay gateway, such as smtp-relay.example.com." }),
  setting({ key: "mail.gateway.port", type: "integer", default: 587, minimum: 1, maximum: 65535, label: "Outgoing gateway port",
    description: "SMTP port of the outgoing gateway: 587 for STARTTLS, 465 for TLS." }),
  setting({ key: "mail.gateway.security", type: "enum", options: ["starttls", "tls", "none"], default: "starttls", label: "Outgoing gateway security",
    description: "Transport security for the outgoing SMTP gateway: starttls, tls, or none for loopback testing only." }),
  setting({ key: "mail.gateway.user", type: "string", label: "Outgoing gateway user name",
    description: "Optional user name for authenticating to the outgoing SMTP gateway." }),
  setting({ key: "mail.gateway.secret", type: "secret", label: "Outgoing gateway password",
    description: "Optional password for authenticating to the outgoing SMTP gateway. Kept sealed on the server." }),
  setting({ key: "mail.gateway.from", type: "string", label: "Outgoing gateway sender address",
    description: "Optional verified sender email address used as MAIL FROM and From when relaying external mail through the gateway, such as no-reply@example.com. Leave empty to keep each mailbox's own address." }),
  setting({ key: "mail.gateway.fromName", type: "string", label: "Outgoing gateway sender name",
    description: "Optional display name paired with the outgoing gateway sender address." }),
  // Where Google's and Microsoft's services are reached: pinned to official Google/Microsoft hosts in production (SSRF hardening);
  // loopback fake URLs are only permitted when WORKSPACE_TESTING=1.
  endpoint("mail.google.authorizeEndpoint", "Google sign-in address", "https://accounts.google.com/o/oauth2/v2/auth", "Google's OAuth authorization endpoint"),
  endpoint("mail.google.tokenEndpoint", "Google token address", "https://oauth2.googleapis.com/token", "Google's OAuth token endpoint"),
  endpoint("mail.google.revokeEndpoint", "Google token revocation address", "https://oauth2.googleapis.com/revoke", "Google's OAuth token revocation endpoint"),
  endpoint("mail.google.apiEndpoint", "Gmail API address", "https://gmail.googleapis.com", "the Gmail API"),
  endpoint("mail.microsoft.loginEndpoint", "Microsoft sign-in address", "https://login.microsoftonline.com", "Microsoft Entra's sign-in, before the tenant"),
  endpoint("mail.microsoft.graphEndpoint", "Microsoft Graph address", "https://graph.microsoft.com", "Microsoft Graph"),
];

function endpoint(key: string, label: string, value: string, of: string): ConfigDefinition {
  return { key, version: 1, scopes: [], effect: "live", type: "url", default: value, label, description: `The address of ${of}. Change it only for a national cloud or a relay of the deployment's own.` };
}

/**
 * Addresses that replace the deployment's for the end-to-end tests, set by the tests' fixture (fixture.ts) in a server
 * that runs for them; empty everywhere else.
 */
export const testEndpoints: Record<string, string> = {};

/** How a module reads a setting for an organization. */
export interface SettingsReader {
  value<T extends ConfigValue>(key: string, at: { organization: string }): Promise<T | undefined>;
  secret(key: string, at: { organization: string }): Promise<string | undefined>;
}

const defaults = new Map(mailSettings.map((definition) => [definition.key, definition.default]));
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Pinned official Google and Microsoft endpoint host allowlists enforced outside test mode (MAIL-EXT-001 SSRF hardening). */
export type ProviderEndpointKind = "googleAuthorize" | "googleToken" | "googleRevoke" | "gmail" | "microsoftLogin" | "graph";
const PINNED_PROVIDER_HOSTS: Record<ProviderEndpointKind, readonly string[]> = {
  googleAuthorize: ["accounts.google.com"],
  googleToken: ["oauth2.googleapis.com"],
  googleRevoke: ["oauth2.googleapis.com"],
  gmail: ["gmail.googleapis.com"],
  microsoftLogin: ["login.microsoftonline.com", "login.microsoftonline.us", "login.chinacloudapi.cn", "login.microsoftonline.de"],
  graph: ["graph.microsoft.com", "graph.microsoft.us", "dod-graph.microsoft.us", "microsoftgraph.chinacloudapi.cn", "graph.microsoft.de"],
};

/**
 * Validates an external mail provider endpoint against SSRF (MAIL-EXT-001).
 * In production (`allowTestEndpoints: false`), only HTTPS URLs on pinned official Google/Microsoft hosts are accepted.
 * When `allowTestEndpoints: true` (`WORKSPACE_TESTING=1`), loopback HTTP/HTTPS endpoints are also accepted for local fakes;
 * arbitrary non-official external hosts and non-loopback private/metadata IPs are always refused.
 */
export function assertProviderEndpoint(kind: ProviderEndpointKind, rawUrl: string, options: { allowTestEndpoints?: boolean } = {}): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WorkspaceError("forbidden", `Invalid external mail provider endpoint for ${kind}.`, { detail: { reason: "PROVIDER_ENDPOINT_FORBIDDEN", endpoint: kind } });
  }
  if (parsed.username || parsed.password) {
    throw new WorkspaceError("forbidden", `Provider endpoint for ${kind} must not embed credentials.`, { detail: { reason: "PROVIDER_ENDPOINT_FORBIDDEN", endpoint: kind } });
  }
  const host = parsed.hostname.toLowerCase();
  const isOfficial = parsed.protocol === "https:" && parsed.port === "" && PINNED_PROVIDER_HOSTS[kind].includes(host);
  if (isOfficial) return rawUrl;
  const isTestLoopback = Boolean(options.allowTestEndpoints) && (parsed.protocol === "http:" || parsed.protocol === "https:") && LOOPBACK.has(host);
  if (isTestLoopback) return rawUrl;
  throw new WorkspaceError(
    "forbidden",
    `External mail provider endpoint for ${kind} is not an allowed official host (${PINNED_PROVIDER_HOSTS[kind].join(", ")}).`,
    { detail: { reason: "PROVIDER_ENDPOINT_FORBIDDEN", endpoint: kind } },
  );
}

/** Validates syntax for `mail.native.url` (`unix:///...`, `http://...`, or `https://...` without embedded credentials). */
export function nativeUrlSyntaxProblem(raw: string): string | undefined {
  if (!raw) return "The native mail server address cannot be empty.";
  if (/\s/.test(raw)) return "The native mail server address must not contain whitespace.";
  if (raw.startsWith("unix://")) {
    const socketPath = raw.slice("unix://".length);
    if (!socketPath.startsWith("/") || socketPath.includes("\u0000") || socketPath.includes("?") || socketPath.includes("#") || socketPath.split("/").includes("..")) {
      return "A unix:// native mail server address must name an absolute socket path such as unix:///var/run/open-workspace-mail.sock.";
    }
    return undefined;
  }
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return `${raw} is not an address.`; }
  if (!["http:", "https:"].includes(parsed.protocol)) return "The native mail server is reached over unix://, HTTP, or HTTPS.";
  if (parsed.username || parsed.password) return "The native mail server address must not embed credentials.";
  return undefined;
}

/** Why a native mail endpoint address may not be used in a mode, or nothing when it may. */
export function nativeAddressProblem(mode: MailMode, url: string): string | undefined {
  const syntax = nativeUrlSyntaxProblem(url);
  if (syntax) return syntax;
  if (url.startsWith("unix://")) return undefined;
  const parsed = new URL(url);
  const local = LOOPBACK.has(parsed.hostname);
  if (mode === "test" && !local) return "The local test listens only on this machine: its address is 127.0.0.1, localhost, or a unix:// socket.";
  if (mode === "connected" && !local && parsed.protocol !== "https:") return "An instance on another machine is reached over HTTPS or a unix:// socket.";
  return undefined;
}

/** Why an address may not be used in a mode, or nothing when it may (MAIL-011, MAIL-063). */
export function addressProblem(mode: MailMode, url: string): string | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return `${url} is not an address.`; }
  if (!["http:", "https:"].includes(parsed.protocol)) return "The mail server is reached over HTTP or HTTPS.";
  const local = LOOPBACK.has(parsed.hostname);
  if (mode === "test" && !local) return "The local test listens only on this machine: its address is 127.0.0.1 or localhost.";
  if (mode === "connected" && !local && parsed.protocol !== "https:") return "An instance on another machine is reached over HTTPS, since the connection carries the administrator's credentials.";
  return undefined;
}

/** Whether a host is one of the servers an organization allows, by its name or a `*.domain` pattern (MAIL-007). */
export function hostAllowed(host: string, allowed: string[]): boolean {
  const wanted = host.trim().toLowerCase().replace(/\.$/, "");
  return allowed.some((entry) => {
    const pattern = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) return false;
    if (pattern.startsWith("*.")) return wanted.endsWith(pattern.slice(1)) && wanted.length > pattern.length - 1;
    return wanted === pattern;
  });
}
export const isLoopback = (host: string) => LOOPBACK.has(host.trim().toLowerCase());

/**
 * An organization's application at Google or Microsoft (E3), with its secret: only the server reads it. For IMAP, the
 * application at the authorization server of its IMAP and SMTP servers, with its two addresses and scopes.
 */
export interface MailApplication {
  provider: "gmail" | "microsoft" | "imap"; clientId: string; clientSecret?: string; tenant?: string;
  authorizeEndpoint?: string; tokenEndpoint?: string; scope?: string;
}

/** A Google service account's key, as Google gives it to download (developers.google.com/identity/protocols/oauth2/service-account). */
export interface ServiceAccountKey { clientEmail: string; privateKey: string; keyId?: string }

/** Why an OAuth address of an IMAP server may not be used: it carries a client's secret and a person's code. */
export function oauthAddressProblem(url: string | undefined): string | undefined {
  if (!url) return "it is not set";
  let parsed: URL;
  try { parsed = new URL(url); } catch { return `${url} is not an address`; }
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname))) return undefined;
  return `${url} is not HTTPS`;
}

/** A shared mailbox as administrators name it: an address, or Name <address>. */
export function namedAddress(entry: string): { address: string; name?: string } | undefined {
  const match = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(entry);
  const address = (match ? match[2] : entry).trim().toLowerCase();
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(address)) return undefined;
  const name = match?.[1].replace(/^"|"$/g, "").trim();
  return { address, ...(name ? { name } : {}) };
}

export interface NativeMailConnection {
  url: string;
  secret?: string;
}

export interface MailSettingsOptions {
  testing?: boolean;
  native?: {
    engine?: "native";
    engineExplicit?: boolean;
    endpoint?: string;
    internalSecret?: string;
    gatewayUrl?: string;
  };
}

export function mailSettingsOf(reader: SettingsReader, options: MailSettingsOptions = {}) {
  const allowTestEndpoints = Boolean(options.testing);
  const value = async <T extends ConfigValue>(workspace: string, key: string) =>
    (await reader.value<T>(key, { organization: workspace })) ?? defaults.get(key) as T;
  const selfHosted = (workspace: string) => value<boolean>(workspace, "mail.selfHosted");
  async function engineOf(_workspace: string): Promise<"native"> {
    return "native";
  }
  async function mode(workspace: string): Promise<MailMode> {
    if (!await selfHosted(workspace)) return "off";
    const nativeMode = await value<MailMode>(workspace, "mail.native.mode");
    if (nativeMode && nativeMode !== "off") return nativeMode;
    if (options.native?.endpoint?.trim()) return "connected";
    return "off";
  }
  const endpointOf = async (workspace: string, key: string) => (allowTestEndpoints ? testEndpoints[key] : undefined) ?? (await value<string>(workspace, key));
  return {
    selfHosted, engineOf, mode,
    /** BP40: organization-wide toggle permitting or forbidding external mail accounts. */
    externalAccountsAllowed: async (workspace: string): Promise<boolean> => (await value<boolean>(workspace, "mail.externalAccounts.allowed")) ?? true,
    personalImports: (workspace: string) => value<boolean>(workspace, "mail.import.personal"),
    async importWorker(workspace: string) {
      const input = await value<string>(workspace, "mail.import.url");
      const secret = await reader.secret("mail.import.secret", { organization: workspace });
      if (!input || !secret) return undefined;
      const url = new URL(input);
      if (url.username || url.password || url.search || url.hash || oauthAddressProblem(input)) return undefined;
      return { url: url.href.replace(/\/+$/, ""), secret };
    },
    /** Where people may connect a mailbox of their own (E3). */
    providers: async (workspace: string): Promise<MailConnectKind[]> =>
      ((await value<string[]>(workspace, "mail.connect.providers")) ?? []).filter((entry): entry is MailConnectKind => (mailConnectKinds as readonly string[]).includes(entry)),
    imapServers: async (workspace: string): Promise<string[]> => (await value<string[]>(workspace, "mail.imap.servers")) ?? [],
    /** G7: the region an outside provider keeps the organization's mail in, as its administrators declared it. */
    region: async (workspace: string, provider: MailConnectKind): Promise<string | undefined> =>
      (await value<string>(workspace, `mail.${provider === "gmail" ? "google" : provider}.region`))?.trim() || undefined,
    /** The organization's application at a provider, or nothing until both its id and its secret are set. */
    async application(workspace: string, provider: "gmail" | "microsoft" | "imap"): Promise<MailApplication | undefined> {
      if (provider === "imap") {
        // An authorization server's application may be public (PKCE alone), so its secret is optional.
        const clientId = (await value<string>(workspace, "mail.imap.oauth.clientId"))?.trim();
        const authorizeEndpoint = (await value<string>(workspace, "mail.imap.oauth.authorizeEndpoint"))?.trim();
        const tokenEndpoint = (await value<string>(workspace, "mail.imap.oauth.tokenEndpoint"))?.trim();
        const scope = (await value<string>(workspace, "mail.imap.oauth.scope"))?.trim();
        if (!clientId || !scope || oauthAddressProblem(authorizeEndpoint) || oauthAddressProblem(tokenEndpoint)) return undefined;
        const clientSecret = await reader.secret("mail.imap.oauth.clientSecret", { organization: workspace });
        return { provider, clientId, ...(clientSecret ? { clientSecret } : {}), authorizeEndpoint, tokenEndpoint, scope };
      }
      const prefix = provider === "gmail" ? "mail.google" : "mail.microsoft";
      const clientId = (await value<string>(workspace, `${prefix}.clientId`))?.trim();
      const clientSecret = await reader.secret(`${prefix}.clientSecret`, { organization: workspace });
      if (!clientId || !clientSecret) return undefined;
      return { provider, clientId, clientSecret, ...(provider === "microsoft" ? { tenant: (await value<string>(workspace, "mail.microsoft.tenant"))?.trim() || "organizations" } : {}) };
    },
    /** Why the IMAP servers' OAuth application is not usable, for the administrators, or nothing when it is. */
    async imapOAuthProblem(workspace: string): Promise<string | undefined> {
      const clientId = (await value<string>(workspace, "mail.imap.oauth.clientId"))?.trim();
      if (!clientId) return "its client id is not set";
      if (!(await value<string>(workspace, "mail.imap.oauth.scope"))?.trim()) return "its scopes are not set";
      return oauthAddressProblem(await value<string>(workspace, "mail.imap.oauth.authorizeEndpoint"))
        ?? oauthAddressProblem(await value<string>(workspace, "mail.imap.oauth.tokenEndpoint"));
    },
    /** The Google service account that opens delegated mailboxes, or nothing when none is set or it cannot be read. */
    async serviceAccount(workspace: string): Promise<ServiceAccountKey | undefined> {
      const text = await reader.secret("mail.google.serviceAccount", { organization: workspace });
      if (!text) return undefined;
      try {
        const key = JSON.parse(text) as { client_email?: string; private_key?: string; private_key_id?: string };
        if (!key.client_email || !key.private_key) return undefined;
        return { clientEmail: key.client_email, privateKey: key.private_key, ...(key.private_key_id ? { keyId: key.private_key_id } : {}) };
      } catch { return undefined; }
    },
    /** The shared mailboxes of Microsoft 365 the organization's administrators named, for people to find theirs among. */
    microsoftShared: async (workspace: string) => ((await value<string[]>(workspace, "mail.microsoft.sharedMailboxes")) ?? [])
      .map(namedAddress).filter((entry): entry is { address: string; name?: string } => Boolean(entry)),
    /** Where Google's and Microsoft's services are reached, validated against SSRF (MAIL-EXT-001). */
    endpoints: async (workspace: string) => ({
      googleAuthorize: assertProviderEndpoint("googleAuthorize", await endpointOf(workspace, "mail.google.authorizeEndpoint"), { allowTestEndpoints }),
      googleToken: assertProviderEndpoint("googleToken", await endpointOf(workspace, "mail.google.tokenEndpoint"), { allowTestEndpoints }),
      googleRevoke: assertProviderEndpoint("googleRevoke", await endpointOf(workspace, "mail.google.revokeEndpoint"), { allowTestEndpoints }),
      gmail: assertProviderEndpoint("gmail", await endpointOf(workspace, "mail.google.apiEndpoint"), { allowTestEndpoints }).replace(/\/+$/, ""),
      microsoftLogin: assertProviderEndpoint("microsoftLogin", await endpointOf(workspace, "mail.microsoft.loginEndpoint"), { allowTestEndpoints }).replace(/\/+$/, ""),
      graph: assertProviderEndpoint("graph", await endpointOf(workspace, "mail.microsoft.graphEndpoint"), { allowTestEndpoints }).replace(/\/+$/, ""),
    }),
    /** How many days delivery records are kept (MAIL-031). */
    deliveryDays: async (workspace: string): Promise<number> => Math.min(730, Math.max(7, Number(await value<number>(workspace, "mail.delivery.retentionDays")) || 90)),
    /** BP22: POP and IMAP external client access switches. */
    imapEnabled: async (workspace: string): Promise<boolean> => (await value<boolean>(workspace, "mail.imapEnabled")) ?? true,
    popEnabled: async (workspace: string): Promise<boolean> => (await value<boolean>(workspace, "mail.popEnabled")) ?? false,
    /** BP22: spam, virus, attachment limits, and mandatory legal signature policy. */
    async securityPolicy(workspace: string) {
      const spamActionRaw = await value<string>(workspace, "mail.security.spamAction");
      const spamAction: MailSpamAction = (mailSpamActions as readonly string[]).includes(spamActionRaw ?? "") ? spamActionRaw as MailSpamAction : "spam";
      return {
        spamFilterEnabled: (await value<boolean>(workspace, "mail.security.spamFilterEnabled")) ?? true,
        spamThreshold: Math.min(20, Math.max(1, Number(await value<number>(workspace, "mail.security.spamThreshold")) || 5)),
        spamAction,
        virusScanEnabled: (await value<boolean>(workspace, "mail.security.virusScanEnabled")) ?? true,
        blockExecutableAttachments: (await value<boolean>(workspace, "mail.security.blockExecutableAttachments")) ?? true,
        maxOutboundAttachmentBytes: Math.max(1024 * 1024, Number(await value<number>(workspace, "mail.attachments.maxOutboundBytes")) || MAIL_OUTBOUND_ATTACHMENT_LIMIT),
        maxInboundAttachmentBytes: Math.max(1024 * 1024, Number(await value<number>(workspace, "mail.attachments.maxInboundBytes")) || MAIL_INBOUND_ATTACHMENT_LIMIT),
        legalSignature: (await value<string>(workspace, "mail.legalSignature")) ?? "",
      };
    },
    /** BP22: organization-wide outgoing SMTP gateway settings. */
    async gateway(workspace: string) {
      const enabled = (await value<boolean>(workspace, "mail.gateway.enabled")) ?? false;
      const host = (await value<string>(workspace, "mail.gateway.host"))?.trim() || undefined;
      const port = Number(await value<number>(workspace, "mail.gateway.port")) || 587;
      const secRaw = await value<string>(workspace, "mail.gateway.security");
      const security: "starttls" | "tls" | "none" = secRaw === "tls" || secRaw === "none" ? secRaw : "starttls";
      const user = (await value<string>(workspace, "mail.gateway.user"))?.trim() || undefined;
      const secret = await reader.secret("mail.gateway.secret", { organization: workspace });
      const from = (await value<string>(workspace, "mail.gateway.from"))?.trim().toLowerCase() || undefined;
      const fromName = (await value<string>(workspace, "mail.gateway.fromName"))?.trim() || undefined;
      return { enabled, host, port, security, user, secret, from, fromName };
    },
    /** The address the instance is reached at, which an administrator may see. */
    async address(workspace: string): Promise<string | undefined> {
      return (await value<string>(workspace, "mail.native.url"))?.trim() || options.native?.endpoint?.trim() || undefined;
    },
    /** The organization's native `open-workspace-mail` service, or why it cannot be reached, or nothing when off. */
    async nativeConnection(workspace: string): Promise<NativeMailConnection | { reason: string } | undefined> {
      const current = await mode(workspace);
      if (current === "off") return undefined;
      const orgUrl = (await value<string>(workspace, "mail.native.url"))?.trim() || undefined;
      const envUrl = options.native?.endpoint?.trim() || undefined;
      const url = orgUrl ?? envUrl;
      const orgSecret = await reader.secret("mail.native.secret", { organization: workspace });
      const envSecret = options.native?.internalSecret?.trim() || undefined;
      const secret = orgSecret ?? envSecret;
      if (!url) return { reason: "The mail server's address is not set. An administrator sets it in Admin › Apps › Mail." };
      const problem = nativeAddressProblem(current, url);
      if (problem) return { reason: problem };
      return { url: url.startsWith("unix://") ? url : url.replace(/\/+$/, ""), ...(secret ? { secret } : {}) };
    },
  };
}
export type MailSettings = ReturnType<typeof mailSettingsOf>;
