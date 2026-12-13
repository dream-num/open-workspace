import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  MAIL_IMPORT_MAX_ACTIVE_JOBS_PER_ORG,
  MAIL_IMPORT_MAX_ARCHIVE_BYTES,
  MAIL_IMPORT_MAX_ERRORS_PER_ITEM,
  MAIL_IMPORT_MAX_MAILBOXES,
  MAIL_IMPORT_MAX_MESSAGE_BYTES,
  MAIL_IMPORT_MAX_MESSAGES_PER_ITEM,
  MAIL_IMPORT_PRESET_SERVERS,
  isSelfHostedProvider,
  parseMailboxMappingCsv,
  sanitizeFolderName,
  type MailImportFolderProgress,
  type MailImportItemError,
  type MailImportItemView,
  type MailImportJobView,
  type MailImportPersonalListResult,
  type MailImportProviderPreset,
  type MailSecurity,
} from "@open-workspace/mail-contracts";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { parseMessage } from "./mime.ts";
import { astring, imapSession, OAuthUnsupported, ServerUnreachable, SignInRefused, type ImapSecret, type ImapSession } from "./providers/imap-client.ts";
import type { SelfHostedMailboxClient } from "./providers/backend.ts";
import { parseIpv6Groups, privateAddress } from "./remote.ts";
import type { MailImportItemRecord, MailImportJobRecord, MailRepository } from "./repository.ts";
import { hostAllowed, type MailSettings } from "./settings.ts";

/*
 * BP23: Mail import jobs engine (MIG-001 to MIG-005).
 *
 * Supports:
 * 1. Admin-driven bulk IMAP migration jobs (<= 100 mailboxes per job, CSV or structured mapping,
 *    folder/label preservation, flags, attachments, partial-error reporting, idempotent resume/retry, cancel).
 * 2. Member self-service personal mail imports (IMAP, MBOX, EML) into their own assigned organization mailbox,
 *    strictly governed by organization policy `mail.import.personal`.
 * 3. SSRF & DNS-rebinding defense: resolves host once, blocks all private/link-local/metadata/multicast IPs,
 *    allows loopback ONLY in test mode, and pins the validated IP into the socket's `lookup` callback.
 * 4. Sealed credentials via SECRETS: plaintext passwords/tokens are never stored in DB, logs, events, audit, or views,
 *    and are erased when items complete cleanly or jobs are cancelled.
 */

const EMAIL_RE = /^[A-Za-z0-9_%+'~-]+(?:\.[A-Za-z0-9_%+'~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const HOST_RE = /^(?:[a-zA-Z0-9.-]+|[a-fA-F0-9:]+|\[[a-fA-F0-9:]+\])$/;
const TEST_DEMO_MAILBOXES = new Set(["alice@openworkspace.test", "bob@openworkspace.test"]);

export type DnsLookupAll = (hostname: string, options: { all: true }) => Promise<{ address: string; family: number }[]>;

/** Whether an IP literal is loopback (127.0.0.0/8, ::1, 0::1, ::ffff:127.x, ::ffff:7f00:1). */
export function isLoopbackAddress(address: string): boolean {
  const bare = address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(bare);
  if (family === 4) return bare.startsWith("127.");
  if (family === 6) {
    const g = parseIpv6Groups(bare);
    if (!g) return false;
    // ::1/128
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) return true;
    // ::ffff:127.0.0.0/104
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff && (g[6] >> 8) === 127) return true;
  }
  return false;
}

/**
 * Resolves an IMAP hostname once, enforces SSRF protection (blocking private, link-local, metadata, multicast,
 * and loopback outside test mode), and returns a pinned LookupFunction to prevent DNS rebinding.
 */
export async function resolveAndPinImapHost(
  rawHost: string,
  security: MailSecurity,
  options: { allowLoopback: boolean; lookupFn?: DnsLookupAll; allowedHosts?: string[] },
): Promise<{ host: string; address: string; family: number; lookup: LookupFunction }> {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
  const bareHost = host.replace(/^\[|\]$/g, "");
  const ipFamily = isIP(bareHost);
  if (!host || host.length > 253 || (!ipFamily && !HOST_RE.test(host))) {
    throw new WorkspaceError("invalid_input", "Provide a valid IMAP server host name.");
  }
  if (!options.allowLoopback && security === "none") {
    throw new WorkspaceError("forbidden", "Unencrypted IMAP connections are only allowed in test mode.");
  }
  if (options.allowedHosts && options.allowedHosts.length > 0 && !hostAllowed(bareHost, options.allowedHosts)) {
    throw new WorkspaceError("forbidden", `IMAP host ${bareHost} is not in the organization's allowed IMAP servers list.`);
  }
  let resolved: { address: string; family: number }[];
  if (ipFamily) {
    resolved = [{ address: bareHost, family: ipFamily }];
  } else {
    try {
      const fn = options.lookupFn ?? ((name, opts) => dnsLookup(name, opts));
      resolved = await fn(bareHost, { all: true });
    } catch {
      throw new WorkspaceError("unavailable", `Could not resolve IMAP server ${bareHost}.`);
    }
  }
  if (!resolved.length) {
    throw new WorkspaceError("unavailable", `IMAP server ${bareHost} did not resolve to any address.`);
  }
  for (const entry of resolved) {
    if (privateAddress(entry.address)) {
      if (options.allowLoopback && isLoopbackAddress(entry.address)) continue;
      throw new WorkspaceError("forbidden", "This IMAP server resolves to a private, loopback, link-local, or metadata address, which is blocked.");
    }
  }
  if (security === "none" && (!options.allowLoopback || !resolved.every((entry) => isLoopbackAddress(entry.address)))) {
    throw new WorkspaceError("forbidden", "Unencrypted IMAP connections are only allowed to loopback hosts in test mode.");
  }
  const pinned = resolved[0];
  const lookup: LookupFunction = (_name, lookupOptions, callback) => {
    if (typeof lookupOptions === "function") {
      (lookupOptions as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, pinned.address, pinned.family);
      return;
    }
    if (lookupOptions && typeof lookupOptions === "object" && "all" in lookupOptions && lookupOptions.all) {
      (callback as unknown as (err: null, addresses: { address: string; family: number }[]) => void)(null, [pinned]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };
  return { host: bareHost, address: pinned.address, family: pinned.family, lookup };
}

export interface ParsedArchiveMessage {
  folder: string;
  raw: Buffer;
  from: { name?: string; email: string }[];
  to: { name?: string; email: string }[];
  cc: { name?: string; email: string }[];
  subject: string;
  messageId: string;
  inReplyTo?: string[];
  references?: string[];
  text: string;
  html?: string;
  receivedAt?: string;
  sentAt?: string;
  keywords: Record<string, boolean>;
  attachments: { name: string; type: string; bytes: Uint8Array; cid?: string; inline?: boolean }[];
  dedupKey: string;
}

function parseAddressList(header: string | undefined): { name?: string; email: string }[] {
  if (!header) return [];
  const results: { name?: string; email: string }[] = [];
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const angle = /^(.*)<([^<>\s]+@[^<>\s]+)>$/.exec(trimmed);
    if (angle) {
      const name = angle[1].trim().replace(/^"|"$/g, "");
      results.push({ ...(name ? { name } : {}), email: angle[2].trim().toLowerCase() });
    } else if (trimmed.includes("@")) {
      results.push({ email: trimmed.replace(/^<|>$/g, "").toLowerCase() });
    }
  }
  return results;
}

function parseIdList(header: string | undefined): string[] | undefined {
  if (!header) return undefined;
  const ids = [...header.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]);
  return ids.length ? ids : undefined;
}

function parseDateIso(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function dedupKeyFor(folder: string, messageId: string | undefined, fallbackId: string): string {
  const normalized = (messageId ?? "").trim().replace(/^<|>$/g, "").toLowerCase();
  const basis = normalized || fallbackId;
  return createHash("sha256").update(`${folder.toLowerCase()}\u0000${basis}`).digest("hex").slice(0, 32);
}

/** Parses one RFC 5322 message buffer into a structured imported message, throwing on clearly malformed payloads. */
export function parseRawImportedMessage(raw: Buffer, defaultFolder: string, extraKeywords: Record<string, boolean> = {}, fallbackUid?: string): ParsedArchiveMessage {
  if (raw.byteLength === 0) throw new Error("Message is empty.");
  if (raw.byteLength > MAIL_IMPORT_MAX_MESSAGE_BYTES) throw new Error("Message exceeds maximum allowed size.");
  const parsed = parseMessage(raw);
  const fromHeader = parsed.header("from");
  const toHeader = parsed.header("to");
  const subjectHeader = parsed.header("subject");
  const dateHeader = parsed.header("date");
  const msgIdHeader = parsed.header("message-id");
  if (!fromHeader && !toHeader && !subjectHeader && !dateHeader && !msgIdHeader) {
    throw new Error("Malformed RFC 5322 message: missing standard headers.");
  }
  const messageId = (msgIdHeader ?? "").trim().replace(/^<|>$/g, "");
  const rawHash = createHash("sha256").update(raw).digest("hex").slice(0, 24);
  const statusHeader = (parsed.header("status") ?? "").toUpperCase();
  const xStatusHeader = (parsed.header("x-status") ?? "").toUpperCase();
  const keywords: Record<string, boolean> = {
    ...(statusHeader.includes("R") ? { $seen: true } : {}),
    ...(xStatusHeader.includes("F") ? { $flagged: true } : {}),
    ...(xStatusHeader.includes("A") ? { $answered: true } : {}),
    ...extraKeywords,
  };
  const gmailLabels = parsed.header("x-gmail-labels")?.split(",").map((entry) => entry.trim()).filter(Boolean) ?? [];
  const folder = sanitizeFolderName(defaultFolder || gmailLabels[0] || "INBOX");
  const sentAt = parseDateIso(dateHeader);
  return {
    folder,
    raw,
    from: parseAddressList(fromHeader),
    to: parseAddressList(toHeader),
    cc: parseAddressList(parsed.header("cc")),
    subject: subjectHeader ?? "",
    messageId: messageId || `${rawHash}@imported.local`,
    inReplyTo: parseIdList(parsed.header("in-reply-to")),
    references: parseIdList(parsed.header("references")),
    text: parsed.text,
    ...(parsed.html ? { html: parsed.html } : {}),
    receivedAt: sentAt ?? new Date().toISOString(),
    ...(sentAt ? { sentAt } : {}),
    keywords,
    attachments: parsed.attachments.map((att) => ({
      name: att.name, type: att.type, bytes: att.bytes, ...(att.cid ? { cid: att.cid } : {}), ...(att.inline ? { inline: true } : {}),
    })),
    dedupKey: dedupKeyFor(folder, messageId || undefined, fallbackUid ?? rawHash),
  };
}

/** Splits an RFC 4155 MBOX archive into individual raw RFC 5322 message buffers. */
export function splitMboxArchive(content: string): Buffer[] {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAIL_IMPORT_MAX_ARCHIVE_BYTES) {
    throw new WorkspaceError("invalid_input", `MBOX archive exceeds the ${Math.round(MAIL_IMPORT_MAX_ARCHIVE_BYTES / (1024 * 1024))} MB limit.`);
  }
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const chunks: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (/^From \S+ .+/.test(line)) {
      if (current && current.length > 0) chunks.push(current);
      current = [];
      continue;
    }
    if (!current) {
      if (!line.trim()) continue;
      current = [];
    }
    // Unescape mboxrd/mboxo >From quoting.
    current.push(line.replace(/^>(>*From )/, "$1"));
  }
  if (current && current.length > 0) chunks.push(current);
  return chunks
    .map((chunk) => chunk.join("\r\n").trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => Buffer.from(entry, "utf8"));
}

function mapImapFolder(name: string, flags: string[], folderMap: Record<string, string>): string {
  if (folderMap[name]) return sanitizeFolderName(folderMap[name]);
  const lowerFlags = flags.map((flag) => flag.toLowerCase());
  if (lowerFlags.includes("\\sent")) return "Sent";
  if (lowerFlags.includes("\\drafts")) return "Drafts";
  if (lowerFlags.includes("\\trash")) return "Trash";
  if (lowerFlags.includes("\\junk")) return "Spam";
  if (lowerFlags.includes("\\archive")) return "Archive";
  return sanitizeFolderName(name);
}

function sanitizeFolderMap(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw) return {};
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const k = key.trim();
    if (!k) continue;
    cleaned[k] = sanitizeFolderName(value);
  }
  return cleaned;
}

function imapKeywords(rawFlags: unknown): Record<string, boolean> {
  const list = Array.isArray(rawFlags) ? rawFlags.map((entry) => String(entry).toLowerCase()) : [];
  const keywords: Record<string, boolean> = {};
  if (list.includes("\\seen")) keywords.$seen = true;
  if (list.includes("\\flagged")) keywords.$flagged = true;
  if (list.includes("\\answered")) keywords.$answered = true;
  if (list.includes("\\draft")) keywords.$draft = true;
  return keywords;
}

function sanitizeErrorMessage(error: unknown, secretsToRedact: string[] = []): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secretsToRedact) {
    if (secret && secret.length >= 3) message = message.split(secret).join("[redacted]");
  }
  return message.slice(0, 300);
}

function itemView(item: MailImportItemRecord): MailImportItemView {
  return {
    id: item.id, jobId: item.jobId, sourceAddress: item.sourceAddress, sourceUser: item.sourceUser,
    targetAddress: item.targetAddress, targetUser: item.targetUser, state: item.state,
    hasCredentials: Boolean(item.secretRef), folders: item.folders,
    messagesCopied: item.messagesCopied, messagesSkipped: item.messagesSkipped, messagesFailed: item.messagesFailed,
    errors: item.errors, ...(item.lastError ? { lastError: item.lastError } : {}),
    attempts: item.attempts, createdAt: item.createdAt, updatedAt: item.updatedAt,
  };
}

function jobView(job: MailImportJobRecord, items?: MailImportItemRecord[]): MailImportJobView {
  return {
    id: job.id, scope: job.scope, sourceKind: job.sourceKind, ...(job.provider ? { provider: job.provider } : {}),
    name: job.name, ownerId: job.ownerId, createdBy: job.createdBy,
    ...(job.sourceHost ? { sourceHost: job.sourceHost } : {}),
    ...(job.sourcePort !== undefined ? { sourcePort: job.sourcePort } : {}),
    ...(job.sourceSecurity ? { sourceSecurity: job.sourceSecurity } : {}),
    folderMap: job.folderMap, state: job.state,
    totalItems: job.totalItems, completedItems: job.completedItems, failedItems: job.failedItems,
    messagesCopied: job.messagesCopied, messagesSkipped: job.messagesSkipped, messagesFailed: job.messagesFailed,
    ...(job.error ? { error: job.error } : {}),
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
    ...(items ? { items: items.map(itemView) } : {}),
  };
}

function jobEventPayload(job: MailImportJobRecord) {
  return {
    jobId: job.id, scope: job.scope, sourceKind: job.sourceKind, state: job.state,
    totalItems: job.totalItems, completedItems: job.completedItems, failedItems: job.failedItems,
    messagesCopied: job.messagesCopied, messagesSkipped: job.messagesSkipped, messagesFailed: job.messagesFailed,
  };
}

export interface CreateOrgImportJobInput {
  name?: string;
  provider?: MailImportProviderPreset;
  host?: string;
  port?: number;
  security?: MailSecurity;
  folderMap?: Record<string, string>;
  csv?: string;
  items?: {
    sourceAddress: string;
    targetAddress: string;
    sourceUser?: string;
    password?: string;
    token?: string;
  }[];
  /** Default true: executes the migration immediately so results are ready; set false to create queued/paused. */
  runNow?: boolean;
}

export interface StartPersonalImportJobInput {
  sourceKind: "imap" | "mbox" | "eml";
  targetAddress: string;
  name?: string;
  provider?: MailImportProviderPreset;
  host?: string;
  port?: number;
  security?: MailSecurity;
  sourceAddress?: string;
  sourceUser?: string;
  password?: string;
  token?: string;
  folderMap?: Record<string, string>;
  targetFolder?: string;
  /** Raw MBOX text or single EML text for archive imports. */
  content?: string;
  /** Multiple EML messages for batch EML upload. */
  messages?: { filename?: string; folder?: string; content: string }[];
  runNow?: boolean;
}

export interface RetryImportJobInput {
  jobId: string;
  /** Optional fresh credentials per sourceAddress or itemId when retrying after credential rotation. */
  credentials?: Record<string, { password?: string; token?: string }>;
}

export interface MailImportJobsDeps {
  repository: MailRepository;
  settings: MailSettings;
  mailClientOf: (workspace: string) => Promise<SelfHostedMailboxClient>;
  secrets?: SecretStore;
  events?: Events;
  memberships?: Memberships;
  now?: () => number;
  lookupFn?: DnsLookupAll;
  connectImap?: typeof imapSession;
}

interface SealedCredential {
  kind: "password" | "token";
  value: string;
}

export function createMailImportJobs(deps: MailImportJobsDeps) {
  const now = deps.now ?? (() => Date.now());
  const connectImap = deps.connectImap ?? imapSession;
  // In-memory secret store fallback used only in isolated unit tests without SECRETS bound.
  const fallbackSecrets = new Map<string, string>();

  async function sealCredential(cred: SealedCredential): Promise<string> {
    const encoded = JSON.stringify(cred);
    if (deps.secrets) return deps.secrets.write(encoded);
    const ref = `mem-secret:${randomUUID()}`;
    fallbackSecrets.set(ref, encoded);
    return ref;
  }

  async function openCredential(ref: string | undefined): Promise<ImapSecret | undefined> {
    if (!ref) return undefined;
    const raw = deps.secrets ? await deps.secrets.read(ref) : fallbackSecrets.get(ref);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as SealedCredential;
    return parsed.kind === "token" ? { token: parsed.value } : parsed.value;
  }

  async function eraseCredential(ref: string | undefined): Promise<void> {
    if (!ref) return;
    if (deps.secrets) await deps.secrets.write("", ref).catch(() => undefined);
    else fallbackSecrets.delete(ref);
  }

  function requireAdmin(context: ExecutionContext, write: boolean) {
    if ((!administers(context.role) && !context.scopes.includes("admin")) || !context.scopes.includes(write ? "write" : "read")) {
      throw new WorkspaceError("forbidden", "Only an organization administrator may manage organization mail migrations.");
    }
  }

  function requirePerson(context: ExecutionContext, write: boolean) {
    if (context.actor.kind !== "person" || !context.scopes.includes(write ? "write" : "read")) {
      throw new WorkspaceError("forbidden", "Sign in as a workspace member to manage personal mail imports.");
    }
  }

  async function emit(context: ExecutionContext, type: string, job: MailImportJobRecord) {
    await deps.events?.publish(context, type, jobEventPayload(job));
  }

  function normalizeServer(input: { provider?: MailImportProviderPreset; host?: string; port?: number; security?: MailSecurity }) {
    const preset = input.provider && input.provider !== "imap" ? MAIL_IMPORT_PRESET_SERVERS[input.provider] : undefined;
    const host = (input.host ?? preset?.host ?? "").trim().toLowerCase();
    const security: MailSecurity = input.security ?? preset?.security ?? "tls";
    const port = input.port ?? preset?.port ?? (security === "tls" ? 993 : 143);
    if (!host) throw new WorkspaceError("invalid_input", "Specify the source IMAP server host.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new WorkspaceError("invalid_input", "IMAP port must be between 1 and 65535.");
    return { provider: input.provider ?? "imap", host, port, security };
  }

  async function isTestMode(workspace: string): Promise<boolean> {
    return (await deps.settings.mode(workspace)) === "test";
  }

  async function checkActiveLimit(workspace: string) {
    const jobs = await deps.repository.importJobs(workspace);
    const active = jobs.filter((job) => job.state === "queued" || job.state === "running");
    if (active.length >= MAIL_IMPORT_MAX_ACTIVE_JOBS_PER_ORG) {
      throw new WorkspaceError("conflict", `At most ${MAIL_IMPORT_MAX_ACTIVE_JOBS_PER_ORG} mail import jobs may run concurrently per organization.`);
    }
  }

  async function isWorkspaceMember(workspace: string, userId: string): Promise<boolean> {
    if (!deps.memberships) return true;
    return (await deps.memberships.of(userId)).some((org) => org.id === workspace);
  }

  async function verifyPersonalTarget(context: ExecutionContext, targetAddress: string): Promise<string> {
    const normalized = targetAddress.trim().toLowerCase();
    if (!EMAIL_RE.test(normalized)) throw new WorkspaceError("invalid_input", "Provide a valid target mailbox address.");
    if (!(await isWorkspaceMember(context.workspace, context.actor.id))) {
      throw new WorkspaceError("forbidden", "Only active members of this organization may import personal mail.");
    }
    const bindings = await deps.repository.bindings(context.workspace, context.actor.id);
    const owned = bindings.some((b) => b.address.toLowerCase() === normalized && isSelfHostedProvider(b.provider) && b.state === "active" && (!b.kind || b.kind === "personal"));
    if (owned) return normalized;
    // In local test mode, administrators may also use the unowned demonstration mailboxes (never another user's or a shared mailbox).
    if (await isTestMode(context.workspace) && administers(context.role) && TEST_DEMO_MAILBOXES.has(normalized)) {
      const allBindings = await deps.repository.bindings(context.workspace);
      const boundToOther = allBindings.some((b) => b.address.toLowerCase() === normalized && b.user !== context.actor.id);
      const isShared = Boolean(await deps.repository.sharedMailbox(context.workspace, normalized));
      if (!boundToOther && !isShared) {
        const client = await deps.mailClientOf(context.workspace);
        if (await client.hasMailbox(normalized)) return normalized;
      }
    }
    throw new WorkspaceError("forbidden", "You may only import personal mail into your own assigned workspace mailbox.");
  }

  async function recomputeJob(workspace: string, jobId: string): Promise<{ job: MailImportJobRecord; items: MailImportItemRecord[] }> {
    const current = await deps.repository.importJob(workspace, jobId);
    if (!current) throw new WorkspaceError("not_found", "Mail import job not found.");
    const items = await deps.repository.importItems(workspace, jobId);
    const completedItems = items.filter((item) => item.state === "completed" || item.state === "completed_with_errors").length;
    const failedItems = items.filter((item) => item.state === "failed").length;
    const messagesCopied = items.reduce((sum, item) => sum + item.messagesCopied, 0);
    const messagesSkipped = items.reduce((sum, item) => sum + item.messagesSkipped, 0);
    const messagesFailed = items.reduce((sum, item) => sum + item.messagesFailed, 0);
    const ts = now();
    let state = current.state;
    let completedAt = current.completedAt;
    if (state !== "cancelled") {
      if (items.some((item) => item.state === "running")) {
        state = "running";
      } else if (items.some((item) => item.state === "pending")) {
        state = "queued";
      } else if (failedItems > 0 && completedItems === 0) {
        state = "failed";
        completedAt = ts;
      } else if (failedItems > 0 || items.some((item) => item.state === "completed_with_errors") || messagesFailed > 0) {
        state = "completed_with_errors";
        completedAt = ts;
      } else {
        state = "completed";
        completedAt = ts;
      }
    }
    const next: MailImportJobRecord = {
      ...current, state, totalItems: items.length, completedItems, failedItems,
      messagesCopied, messagesSkipped, messagesFailed, updatedAt: ts,
      ...(completedAt !== undefined ? { completedAt } : {}),
    };
    await deps.repository.putImportJob(next);
    return { job: next, items };
  }

  async function syncImapItem(
    job: MailImportJobRecord,
    item: MailImportItemRecord,
    client: SelfHostedMailboxClient,
    pinned: { host: string; lookup: LookupFunction },
  ): Promise<MailImportItemRecord> {
    const secret = await openCredential(item.secretRef);
    const rawSecretText = typeof secret === "string" ? secret : secret?.token ?? "";
    const redact = rawSecretText ? [rawSecretText] : [];

    let current: MailImportItemRecord = {
      ...item, state: "running", attempts: item.attempts + 1, lastError: undefined, updatedAt: now(),
    };
    await deps.repository.putImportItem(current);

    if (!secret) {
      current = {
        ...current, secretRef: undefined, state: "failed", lastError: "Missing source mailbox credentials.",
        errors: [...current.errors.slice(0, MAIL_IMPORT_MAX_ERRORS_PER_ITEM - 1), { code: "missing_credentials", message: "Missing source mailbox credentials." }],
        updatedAt: now(),
      };
      await deps.repository.putImportItem(current);
      return current;
    }

    const importedSet = new Set(current.importedKeys);
    const folderMap = new Map<string, MailImportFolderProgress>(current.folders.map((entry) => [entry.sourceFolder, { ...entry }]));
    const errors: MailImportItemError[] = [];
    let totalCopied = current.messagesCopied;
    let totalSkipped = current.messagesSkipped;
    let totalFailed = 0;

    let session: ImapSession | undefined;
    try {
      session = await connectImap(
        { host: pinned.host, port: job.sourcePort ?? 993, security: job.sourceSecurity ?? "tls", lookup: pinned.lookup },
        current.sourceUser,
        secret,
      );
      const discovered = (await session.list()).filter((folder) => !folder.flags.includes("\\noselect"));
      let processedThisRun = 0;

      for (const folder of discovered) {
        // Re-check cancellation before every folder.
        const latestJob = await deps.repository.importJob(job.workspace, job.id);
        if (latestJob?.state === "cancelled") {
          if (current.secretRef) await eraseCredential(current.secretRef);
          current = {
            ...current, secretRef: undefined, state: "cancelled", folders: [...folderMap.values()],
            importedKeys: [...importedSet], messagesCopied: totalCopied, messagesSkipped: totalSkipped,
            messagesFailed: totalFailed, errors: errors.slice(0, MAIL_IMPORT_MAX_ERRORS_PER_ITEM), updatedAt: now(),
          };
          await deps.repository.putImportItem(current);
          return current;
        }
        const targetFolder = mapImapFolder(folder.name, folder.flags, job.folderMap);
        const progress: MailImportFolderProgress = folderMap.get(folder.name) ?? {
          sourceFolder: folder.name, targetFolder, total: 0, copied: 0, skipped: 0, failed: 0,
        };
        progress.targetFolder = targetFolder;
        progress.failed = 0;
        folderMap.set(folder.name, progress);

        try {
          await session.run("EXAMINE ", astring(folder.name));
        } catch {
          await session.select(folder.name);
        }
        const uids = await session.search([]);
        progress.total = uids.length;

        const batchSize = 10;
        for (let offset = 0; offset < uids.length; offset += batchSize) {
          const checkCancel = await deps.repository.importJob(job.workspace, job.id);
          if (checkCancel?.state === "cancelled") {
            if (current.secretRef) await eraseCredential(current.secretRef);
            current = {
              ...current, secretRef: undefined, state: "cancelled", folders: [...folderMap.values()],
              importedKeys: [...importedSet], messagesCopied: totalCopied, messagesSkipped: totalSkipped,
              messagesFailed: totalFailed, errors: errors.slice(0, MAIL_IMPORT_MAX_ERRORS_PER_ITEM), updatedAt: now(),
            };
            await deps.repository.putImportItem(current);
            return current;
          }
          if (processedThisRun >= MAIL_IMPORT_MAX_MESSAGES_PER_ITEM) {
            if (errors.length < MAIL_IMPORT_MAX_ERRORS_PER_ITEM) {
              errors.push({ folder: folder.name, code: "rate_limit", message: `Reached per-run limit of ${MAIL_IMPORT_MAX_MESSAGES_PER_ITEM} messages; resume to continue.` });
            }
            break;
          }
          const batch = uids.slice(offset, offset + batchSize);
          let fetched: Map<string, unknown>[];
          try {
            fetched = await session.fetch(batch, "UID FLAGS INTERNALDATE BODY.PEEK[]");
          } catch {
            fetched = await session.fetch(batch, "UID FLAGS INTERNALDATE BODY[]");
          }

          for (const row of fetched) {
            processedThisRun++;
            const uid = Number(row.get("UID") ?? 0);
            const rawVal = row.get("BODY[]") ?? row.get("BODY.PEEK[]") ?? row.get("RFC822");
            const rawBuf = Buffer.isBuffer(rawVal) ? rawVal : typeof rawVal === "string" ? Buffer.from(rawVal, "utf8") : undefined;
            if (!rawBuf) {
              progress.failed++;
              totalFailed++;
              if (errors.length < MAIL_IMPORT_MAX_ERRORS_PER_ITEM) {
                errors.push({ folder: folder.name, uid: uid || undefined, code: "missing_body", message: "IMAP server did not return message bytes." });
              }
              continue;
            }
            try {
              const keywords = imapKeywords(row.get("FLAGS"));
              const parsed = parseRawImportedMessage(rawBuf, targetFolder, keywords, uid ? `uid:${uid}` : undefined);
              const internalDate = typeof row.get("INTERNALDATE") === "string" ? parseDateIso(String(row.get("INTERNALDATE"))) : undefined;
              if (internalDate) parsed.receivedAt = internalDate;
              if (importedSet.has(parsed.dedupKey)) {
                progress.skipped++;
                totalSkipped++;
                continue;
              }
              await client.importMessage(current.targetAddress, {
                raw: parsed.raw,
                folder: targetFolder,
                from: parsed.from,
                to: parsed.to,
                cc: parsed.cc,
                subject: parsed.subject,
                messageId: parsed.messageId,
                inReplyTo: parsed.inReplyTo,
                references: parsed.references,
                text: parsed.text,
                html: parsed.html,
                receivedAt: parsed.receivedAt,
                sentAt: parsed.sentAt,
                keywords: parsed.keywords,
                attachments: parsed.attachments,
              });
              importedSet.add(parsed.dedupKey);
              progress.copied++;
              totalCopied++;
            } catch (msgError) {
              progress.failed++;
              totalFailed++;
              if (errors.length < MAIL_IMPORT_MAX_ERRORS_PER_ITEM) {
                errors.push({
                  folder: folder.name, uid: uid || undefined, code: "message_import_failed",
                  message: sanitizeErrorMessage(msgError, redact),
                });
              }
            }
          }
          // Checkpoint progress after every batch so a mid-folder crash preserves importedKeys.
          current = {
            ...current, folders: [...folderMap.values()], importedKeys: [...importedSet],
            messagesCopied: totalCopied, messagesSkipped: totalSkipped, messagesFailed: totalFailed,
            errors: errors.slice(0, MAIL_IMPORT_MAX_ERRORS_PER_ITEM), updatedAt: now(),
          };
          await deps.repository.putImportItem(current);
        }
      }

      const finalState = totalFailed > 0 ? "completed_with_errors" : "completed";
      const shouldErase = finalState === "completed" || job.scope === "personal";
      const secretRef = shouldErase ? undefined : current.secretRef;
      if (shouldErase && current.secretRef) {
        await eraseCredential(current.secretRef);
      }
      current = {
        ...current, secretRef, state: finalState,
        folders: [...folderMap.values()], importedKeys: [...importedSet],
        messagesCopied: totalCopied, messagesSkipped: totalSkipped, messagesFailed: totalFailed,
        errors: errors.slice(0, MAIL_IMPORT_MAX_ERRORS_PER_ITEM),
        lastError: errors[0]?.message, updatedAt: now(),
      };
      await deps.repository.putImportItem(current);
      return current;
    } catch (error) {
      const code = error instanceof SignInRefused ? "auth_failed"
        : error instanceof OAuthUnsupported ? "oauth_unsupported"
          : error instanceof ServerUnreachable ? "source_unreachable"
            : "sync_failed";
      const message = sanitizeErrorMessage(error, redact);
      const shouldErase = job.scope === "personal";
      const secretRef = shouldErase ? undefined : current.secretRef;
      if (shouldErase && current.secretRef) {
        await eraseCredential(current.secretRef);
      }
      const nextErrors = [...errors, { code, message }].slice(0, MAIL_IMPORT_MAX_ERRORS_PER_ITEM);
      current = {
        ...current, secretRef, state: "failed",
        folders: [...folderMap.values()], importedKeys: [...importedSet],
        messagesCopied: totalCopied, messagesSkipped: totalSkipped, messagesFailed: totalFailed,
        lastError: message, errors: nextErrors, updatedAt: now(),
      };
      await deps.repository.putImportItem(current);
      return current;
    } finally {
      await session?.logout().catch(() => undefined);
    }
  }

  async function executeJob(context: ExecutionContext, jobId: string): Promise<MailImportJobView> {
    const job = await deps.repository.importJob(context.workspace, jobId);
    if (!job) throw new WorkspaceError("not_found", "Mail import job not found.");
    if (job.state === "cancelled") {
      return jobView(job, await deps.repository.importItems(context.workspace, jobId));
    }
    const items = await deps.repository.importItems(context.workspace, jobId);

    // Pre-flight native mail client and SSRF/DNS pinning BEFORE transitioning job to "running",
    // and catch any failure so jobs never strand in "running" or leak active-job slots.
    let client: SelfHostedMailboxClient;
    let pinned: { host: string; lookup: LookupFunction } | undefined;
    try {
      client = await deps.mailClientOf(context.workspace);
      if (job.sourceKind === "imap") {
        const allowLoopback = await isTestMode(context.workspace);
        const allowedHosts = job.scope === "personal" ? await deps.settings.imapServers(context.workspace) : undefined;
        pinned = await resolveAndPinImapHost(job.sourceHost ?? "", job.sourceSecurity ?? "tls", {
          allowLoopback,
          lookupFn: deps.lookupFn,
          allowedHosts,
        });
      }
    } catch (preflightError) {
      const ts = now();
      const message = sanitizeErrorMessage(preflightError);
      for (const item of items) {
        if (job.scope === "personal" && item.secretRef) await eraseCredential(item.secretRef);
        if (item.state !== "completed" && item.state !== "cancelled") {
          await deps.repository.putImportItem({
            ...item,
            secretRef: job.scope === "personal" ? undefined : item.secretRef,
            state: "failed", lastError: message, updatedAt: ts,
          });
        }
      }
      const failedJob: MailImportJobRecord = {
        ...job, state: "failed", error: message, updatedAt: ts, completedAt: ts,
      };
      await deps.repository.putImportJob(failedJob);
      await emit(context, "mail.import.job.failed", failedJob);
      throw preflightError;
    }

    const runningJob: MailImportJobRecord = { ...job, state: "running", error: undefined, updatedAt: now() };
    await deps.repository.putImportJob(runningJob);
    await emit(context, "mail.import.job.updated", runningJob);

    try {
      if (job.sourceKind === "imap" && pinned) {
        for (const item of items) {
          if (item.state === "completed" || item.state === "cancelled") continue;
          const freshJob = await deps.repository.importJob(context.workspace, jobId);
          if (freshJob?.state === "cancelled") break;
          await syncImapItem(runningJob, item, client, pinned);
        }
      }

      const final = await recomputeJob(context.workspace, jobId);
      const eventType = final.job.state === "cancelled" ? "mail.import.job.cancelled"
        : final.job.state === "failed" ? "mail.import.job.failed"
          : "mail.import.job.completed";
      await emit(context, eventType, final.job);
      return jobView(final.job, final.items);
    } catch (unexpected) {
      const ts = now();
      const message = sanitizeErrorMessage(unexpected);
      const failedJob: MailImportJobRecord = {
        ...runningJob, state: "failed", error: message, updatedAt: ts, completedAt: ts,
      };
      await deps.repository.putImportJob(failedJob);
      await emit(context, "mail.import.job.failed", failedJob);
      throw unexpected;
    }
  }

  async function runArchiveImport(
    context: ExecutionContext,
    job: MailImportJobRecord,
    item: MailImportItemRecord,
    rawMessages: { folder: string; raw: Buffer }[],
  ): Promise<MailImportJobView> {
    const client = await deps.mailClientOf(context.workspace);
    const runningJob: MailImportJobRecord = { ...job, state: "running", updatedAt: now() };
    await deps.repository.putImportJob(runningJob);
    await emit(context, "mail.import.job.updated", runningJob);

    // Collect previously imported dedup keys across prior personal archive imports for the same target mailbox
    // so re-importing the same MBOX/EML file deduplicates idempotently!
    const existingKeys = new Set<string>(item.importedKeys);
    const priorJobs = await deps.repository.importJobs(context.workspace, { scope: job.scope, ownerId: job.ownerId });
    for (const prior of priorJobs) {
      if (prior.id === job.id) continue;
      for (const priorItem of await deps.repository.importItems(context.workspace, prior.id)) {
        if (priorItem.targetAddress === item.targetAddress) {
          for (const key of priorItem.importedKeys) existingKeys.add(key);
        }
      }
    }

    const folderMap = new Map<string, MailImportFolderProgress>();
    const errors: MailImportItemError[] = [];
    let copied = 0;
    let skipped = 0;
    let failed = 0;
    const itemKeys = new Set<string>(item.importedKeys);

    for (let index = 0; index < rawMessages.length; index++) {
      const entry = rawMessages[index];
      const mappedFolder = job.folderMap[entry.folder] ?? entry.folder;
      const progress = folderMap.get(mappedFolder) ?? {
        sourceFolder: entry.folder, targetFolder: mappedFolder, total: 0, copied: 0, skipped: 0, failed: 0,
      };
      progress.total++;
      folderMap.set(mappedFolder, progress);
      try {
        const parsed = parseRawImportedMessage(entry.raw, mappedFolder);
        if (existingKeys.has(parsed.dedupKey)) {
          progress.skipped++;
          skipped++;
          continue;
        }
        await client.importMessage(item.targetAddress, {
          raw: parsed.raw,
          folder: parsed.folder,
          from: parsed.from,
          to: parsed.to,
          cc: parsed.cc,
          subject: parsed.subject,
          messageId: parsed.messageId,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references,
          text: parsed.text,
          html: parsed.html,
          receivedAt: parsed.receivedAt,
          sentAt: parsed.sentAt,
          keywords: parsed.keywords,
          attachments: parsed.attachments,
        });
        existingKeys.add(parsed.dedupKey);
        itemKeys.add(parsed.dedupKey);
        progress.copied++;
        copied++;
      } catch (error) {
        progress.failed++;
        failed++;
        if (errors.length < MAIL_IMPORT_MAX_ERRORS_PER_ITEM) {
          errors.push({ folder: mappedFolder, uid: index + 1, code: "message_import_failed", message: sanitizeErrorMessage(error) });
        }
      }
    }

    const finalState = failed > 0 && copied === 0 && skipped === 0 ? "failed"
      : failed > 0 ? "completed_with_errors"
        : "completed";
    const updatedItem: MailImportItemRecord = {
      ...item, state: finalState, folders: [...folderMap.values()], importedKeys: [...itemKeys],
      messagesCopied: copied, messagesSkipped: skipped, messagesFailed: failed,
      errors, lastError: errors[0]?.message, attempts: item.attempts + 1, updatedAt: now(),
    };
    await deps.repository.putImportItem(updatedItem);

    const final = await recomputeJob(context.workspace, job.id);
    const eventType = final.job.state === "failed" ? "mail.import.job.failed" : "mail.import.job.completed";
    await emit(context, eventType, final.job);
    return jobView(final.job, final.items);
  }

  return {
    /** Admin: create a bulk IMAP migration job (1 to 100 mailboxes). */
    async createOrgJob(context: ExecutionContext, input: CreateOrgImportJobInput): Promise<MailImportJobView> {
      requireAdmin(context, true);
      await checkActiveLimit(context.workspace);
      const server = normalizeServer(input);
      const allowLoopback = await isTestMode(context.workspace);
      // Validate host & SSRF protection up front before sealing credentials or creating job rows!
      await resolveAndPinImapHost(server.host, server.security, { allowLoopback, lookupFn: deps.lookupFn });

      const rawItems = [
        ...(input.csv ? parseMailboxMappingCsv(input.csv) : []),
        ...(input.items ?? []),
      ];
      if (!rawItems.length) {
        throw new WorkspaceError("invalid_input", "Provide at least one mailbox mapping (sourceAddress and targetAddress).");
      }
      if (rawItems.length > MAIL_IMPORT_MAX_MAILBOXES) {
        throw new WorkspaceError("invalid_input", `A small-team migration job supports at most ${MAIL_IMPORT_MAX_MAILBOXES} mailboxes.`);
      }

      const client = await deps.mailClientOf(context.workspace);
      const orgBindings = await deps.repository.bindings(context.workspace);
      const seenTargets = new Set<string>();
      const validated: { sourceAddress: string; sourceUser: string; targetAddress: string; targetUser: string; credential?: SealedCredential }[] = [];
      // Pass 1: validate every row, mailbox existence, and cross-org/membership isolation BEFORE sealing any credentials.
      for (const row of rawItems) {
        const sourceAddress = row.sourceAddress.trim().toLowerCase();
        const targetAddress = row.targetAddress.trim().toLowerCase();
        const sourceUser = (row.sourceUser ?? sourceAddress).trim();
        if (!EMAIL_RE.test(sourceAddress) || !EMAIL_RE.test(targetAddress)) {
          throw new WorkspaceError("invalid_input", `Invalid mailbox address mapping: ${row.sourceAddress} -> ${row.targetAddress}.`);
        }
        const pairKey = `${sourceAddress}\u0000${targetAddress}`;
        if (seenTargets.has(pairKey)) continue;
        seenTargets.add(pairKey);
        const binding = orgBindings.find((b) => b.address.toLowerCase() === targetAddress && isSelfHostedProvider(b.provider) && b.state === "active");
        if (binding) {
          if (!binding.kind || binding.kind === "personal") {
            if (!(await isWorkspaceMember(context.workspace, binding.user))) {
              throw new WorkspaceError("forbidden", `Target mailbox ${targetAddress} belongs to a user who is not an active member of this organization.`);
            }
          }
        } else if (!(allowLoopback && TEST_DEMO_MAILBOXES.has(targetAddress))) {
          throw new WorkspaceError("forbidden", `Target mailbox ${targetAddress} is not actively bound to this organization.`);
        }
        if (!(await client.hasMailbox(targetAddress))) {
          throw new WorkspaceError("not_found", `Target mailbox ${targetAddress} does not exist on the organization's mail server.`);
        }
        const targetUser = binding?.user ?? context.actor.id;
        const credential: SealedCredential | undefined = "token" in row && row.token
          ? { kind: "token", value: row.token }
          : row.password ? { kind: "password", value: row.password } : undefined;
        validated.push({ sourceAddress, sourceUser, targetAddress, targetUser, credential });
      }
      // Pass 2: seal credentials only after all rows pass validation.
      const prepared: { sourceAddress: string; sourceUser: string; targetAddress: string; targetUser: string; secretRef?: string }[] = [];
      for (const entry of validated) {
        const secretRef = entry.credential ? await sealCredential(entry.credential) : undefined;
        prepared.push({
          sourceAddress: entry.sourceAddress, sourceUser: entry.sourceUser,
          targetAddress: entry.targetAddress, targetUser: entry.targetUser,
          ...(secretRef ? { secretRef } : {}),
        });
      }

      const ts = now();
      const jobId = randomUUID();
      const job: MailImportJobRecord = {
        workspace: context.workspace, id: jobId, scope: "organization", sourceKind: "imap",
        provider: server.provider, name: (input.name?.trim() || `IMAP migration (${server.host})`).slice(0, 120),
        ownerId: context.actor.id, createdBy: context.actor.id,
        sourceHost: server.host, sourcePort: server.port, sourceSecurity: server.security,
        folderMap: sanitizeFolderMap(input.folderMap), state: "queued",
        totalItems: prepared.length, completedItems: 0, failedItems: 0,
        messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0,
        createdAt: ts, updatedAt: ts,
      };
      const items: MailImportItemRecord[] = prepared.map((entry, idx) => ({
        workspace: context.workspace, jobId, id: randomUUID(),
        sourceAddress: entry.sourceAddress, sourceUser: entry.sourceUser,
        targetAddress: entry.targetAddress, targetUser: entry.targetUser,
        ...(entry.secretRef ? { secretRef: entry.secretRef } : {}),
        state: "pending", folders: [], importedKeys: [],
        messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0, errors: [], attempts: 0,
        createdAt: ts + idx, updatedAt: ts + idx,
      }));

      await deps.repository.atomically(async (store) => {
        await store.putImportJob(job);
        for (const item of items) await store.putImportItem(item);
      });
      await emit(context, "mail.import.job.created", job);

      if (input.runNow === false) return jobView(job, items);
      return executeJob(context, jobId);
    },

    /** Admin: list organization bulk migration jobs. */
    async listOrgJobs(context: ExecutionContext): Promise<MailImportJobView[]> {
      requireAdmin(context, false);
      const jobs = await deps.repository.importJobs(context.workspace, { scope: "organization" });
      return Promise.all(jobs.map(async (job) => jobView(job, await deps.repository.importItems(context.workspace, job.id))));
    },

    /** Admin: get one organization migration job with per-mailbox progress and errors. */
    async getOrgJob(context: ExecutionContext, jobId: string): Promise<MailImportJobView> {
      requireAdmin(context, false);
      const job = await deps.repository.importJob(context.workspace, jobId);
      if (!job || job.scope !== "organization") throw new WorkspaceError("not_found", "Mail import job not found.");
      const items = await deps.repository.importItems(context.workspace, jobId);
      return jobView(job, items);
    },

    /** Admin: cancel a migration job and erase all sealed source credentials. */
    async cancelOrgJob(context: ExecutionContext, jobId: string): Promise<MailImportJobView> {
      requireAdmin(context, true);
      const job = await deps.repository.importJob(context.workspace, jobId);
      if (!job || job.scope !== "organization") throw new WorkspaceError("not_found", "Mail import job not found.");
      const items = await deps.repository.importItems(context.workspace, jobId);
      const ts = now();
      const updatedItems: MailImportItemRecord[] = [];
      for (const item of items) {
        if (item.secretRef) await eraseCredential(item.secretRef);
        const nextItem: MailImportItemRecord = {
          ...item,
          secretRef: undefined,
          state: item.state === "completed" || item.state === "completed_with_errors" ? item.state : "cancelled",
          updatedAt: ts,
        };
        await deps.repository.putImportItem(nextItem);
        updatedItems.push(nextItem);
      }
      const nextJob: MailImportJobRecord = { ...job, state: "cancelled", updatedAt: ts, completedAt: ts };
      await deps.repository.putImportJob(nextJob);
      await emit(context, "mail.import.job.cancelled", nextJob);
      return jobView(nextJob, updatedItems);
    },

    /** Admin: resume or retry pending/failed/partial-error items of an organization migration job idempotently. */
    async retryOrgJob(context: ExecutionContext, input: RetryImportJobInput): Promise<MailImportJobView> {
      requireAdmin(context, true);
      const job = await deps.repository.importJob(context.workspace, input.jobId);
      if (!job || job.scope !== "organization") throw new WorkspaceError("not_found", "Mail import job not found.");
      if (job.state === "cancelled") throw new WorkspaceError("conflict", "A cancelled migration job cannot be retried. Create a new job instead.");
      if (job.state !== "queued" && job.state !== "running") await checkActiveLimit(context.workspace);
      const items = await deps.repository.importItems(context.workspace, input.jobId);
      const ts = now();
      let retryable = 0;
      for (const item of items) {
        const override = input.credentials?.[item.id] ?? input.credentials?.[item.sourceAddress];
        let secretRef = item.secretRef;
        if (override?.token) {
          await eraseCredential(secretRef);
          secretRef = await sealCredential({ kind: "token", value: override.token });
        } else if (override?.password) {
          await eraseCredential(secretRef);
          secretRef = await sealCredential({ kind: "password", value: override.password });
        }
        if (item.state !== "completed" || override) {
          retryable++;
          await deps.repository.putImportItem({ ...item, secretRef, state: "pending", updatedAt: ts });
        }
      }
      if (!retryable) {
        return jobView(job, items);
      }
      return executeJob(context, input.jobId);
    },

    /** Member: list own personal import jobs and policy availability. */
    async listPersonalJobs(context: ExecutionContext): Promise<MailImportPersonalListResult> {
      requirePerson(context, false);
      const enabled = await deps.settings.personalImports(context.workspace);
      const jobs = await deps.repository.importJobs(context.workspace, { scope: "personal", ownerId: context.actor.id });
      const views = await Promise.all(jobs.map(async (job) => jobView(job, await deps.repository.importItems(context.workspace, job.id))));
      return {
        enabled,
        ...(enabled ? {} : { disabledReason: "Personal mail import is disabled by your organization administrator." }),
        jobs: views,
      };
    },

    /** Member: get one personal import job (strictly own jobs only). */
    async getPersonalJob(context: ExecutionContext, jobId: string): Promise<MailImportJobView> {
      requirePerson(context, false);
      const job = await deps.repository.importJob(context.workspace, jobId);
      if (!job || job.scope !== "personal" || job.ownerId !== context.actor.id) {
        throw new WorkspaceError("not_found", "Personal mail import job not found.");
      }
      const items = await deps.repository.importItems(context.workspace, jobId);
      return jobView(job, items);
    },

    /** Member: start a personal mail import (IMAP, MBOX, or EML) into their own organization mailbox. */
    async startPersonalJob(context: ExecutionContext, input: StartPersonalImportJobInput): Promise<MailImportJobView> {
      requirePerson(context, true);
      if (!(await deps.settings.personalImports(context.workspace))) {
        throw new WorkspaceError("forbidden", "Personal mail import is disabled by your organization administrator.");
      }
      await checkActiveLimit(context.workspace);
      const targetAddress = await verifyPersonalTarget(context, input.targetAddress);
      const ts = now();
      const jobId = randomUUID();

      if (input.sourceKind === "imap") {
        const server = normalizeServer(input);
        const allowLoopback = await isTestMode(context.workspace);
        const allowedHosts = await deps.settings.imapServers(context.workspace);
        await resolveAndPinImapHost(server.host, server.security, { allowLoopback, lookupFn: deps.lookupFn, allowedHosts });
        const sourceAddress = (input.sourceAddress ?? input.sourceUser ?? "").trim().toLowerCase();
        const sourceUser = (input.sourceUser ?? sourceAddress).trim();
        if (!sourceAddress || !EMAIL_RE.test(sourceAddress)) {
          throw new WorkspaceError("invalid_input", "Provide your source email address.");
        }
        if (!input.password && !input.token) {
          throw new WorkspaceError("invalid_input", "Provide an IMAP application password or OAuth access token.");
        }
        const secretRef = input.token
          ? await sealCredential({ kind: "token", value: input.token })
          : await sealCredential({ kind: "password", value: input.password! });
        const job: MailImportJobRecord = {
          workspace: context.workspace, id: jobId, scope: "personal", sourceKind: "imap",
          provider: server.provider, name: (input.name?.trim() || `Personal IMAP import (${sourceAddress})`).slice(0, 120),
          ownerId: context.actor.id, createdBy: context.actor.id,
          sourceHost: server.host, sourcePort: server.port, sourceSecurity: server.security,
          folderMap: sanitizeFolderMap(input.folderMap), state: "queued",
          totalItems: 1, completedItems: 0, failedItems: 0,
          messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0,
          createdAt: ts, updatedAt: ts,
        };
        const item: MailImportItemRecord = {
          workspace: context.workspace, jobId, id: randomUUID(),
          sourceAddress, sourceUser, targetAddress, targetUser: context.actor.id,
          secretRef, state: "pending", folders: [], importedKeys: [],
          messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0, errors: [], attempts: 0,
          createdAt: ts, updatedAt: ts,
        };
        await deps.repository.atomically(async (store) => {
          await store.putImportJob(job);
          await store.putImportItem(item);
        });
        await emit(context, "mail.import.job.created", job);
        if (input.runNow === false) return jobView(job, [item]);
        return executeJob(context, jobId);
      }

      // MBOX or EML personal archive import
      const defaultFolder = sanitizeFolderName(input.targetFolder);
      const rawMessages: { folder: string; raw: Buffer }[] = [];
      let totalBytes = 0;

      if (input.sourceKind === "mbox") {
        if (!input.content?.trim()) throw new WorkspaceError("invalid_input", "Provide MBOX archive content to import.");
        for (const buf of splitMboxArchive(input.content)) {
          totalBytes += buf.byteLength;
          rawMessages.push({ folder: defaultFolder, raw: buf });
        }
      } else {
        const list = input.messages?.length ? input.messages : input.content ? [{ content: input.content, folder: defaultFolder }] : [];
        if (!list.length) throw new WorkspaceError("invalid_input", "Provide at least one EML message to import.");
        for (const msg of list) {
          const buf = Buffer.from(msg.content, "utf8");
          totalBytes += buf.byteLength;
          if (totalBytes > MAIL_IMPORT_MAX_ARCHIVE_BYTES) {
            throw new WorkspaceError("invalid_input", `EML upload exceeds the ${Math.round(MAIL_IMPORT_MAX_ARCHIVE_BYTES / (1024 * 1024))} MB limit.`);
          }
          rawMessages.push({ folder: sanitizeFolderName(msg.folder ?? defaultFolder), raw: buf });
        }
      }
      if (!rawMessages.length) throw new WorkspaceError("invalid_input", "No messages were found in the uploaded archive.");
      if (rawMessages.length > MAIL_IMPORT_MAX_MESSAGES_PER_ITEM) {
        throw new WorkspaceError("invalid_input", `An archive import supports at most ${MAIL_IMPORT_MAX_MESSAGES_PER_ITEM} messages per run.`);
      }

      const job: MailImportJobRecord = {
        workspace: context.workspace, id: jobId, scope: "personal", sourceKind: input.sourceKind,
        name: (input.name?.trim() || `Personal ${input.sourceKind.toUpperCase()} import`).slice(0, 120),
        ownerId: context.actor.id, createdBy: context.actor.id,
        folderMap: sanitizeFolderMap(input.folderMap), state: "queued",
        totalItems: 1, completedItems: 0, failedItems: 0,
        messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0,
        createdAt: ts, updatedAt: ts,
      };
      const item: MailImportItemRecord = {
        workspace: context.workspace, jobId, id: randomUUID(),
        sourceAddress: `${input.sourceKind}-upload@local.import`, sourceUser: context.actor.id,
        targetAddress, targetUser: context.actor.id,
        state: "pending", folders: [], importedKeys: [],
        messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0, errors: [], attempts: 0,
        createdAt: ts, updatedAt: ts,
      };
      await deps.repository.atomically(async (store) => {
        await store.putImportJob(job);
        await store.putImportItem(item);
      });
      await emit(context, "mail.import.job.created", job);
      return runArchiveImport(context, job, item, rawMessages);
    },

    /** Member: cancel one of their own personal import jobs and erase sealed credentials. */
    async cancelPersonalJob(context: ExecutionContext, jobId: string): Promise<MailImportJobView> {
      requirePerson(context, true);
      const job = await deps.repository.importJob(context.workspace, jobId);
      if (!job || job.scope !== "personal" || job.ownerId !== context.actor.id) {
        throw new WorkspaceError("not_found", "Personal mail import job not found.");
      }
      const items = await deps.repository.importItems(context.workspace, jobId);
      const ts = now();
      const updatedItems: MailImportItemRecord[] = [];
      for (const item of items) {
        if (item.secretRef) await eraseCredential(item.secretRef);
        const nextItem: MailImportItemRecord = {
          ...item,
          secretRef: undefined,
          state: item.state === "completed" || item.state === "completed_with_errors" ? item.state : "cancelled",
          updatedAt: ts,
        };
        await deps.repository.putImportItem(nextItem);
        updatedItems.push(nextItem);
      }
      const nextJob: MailImportJobRecord = { ...job, state: "cancelled", updatedAt: ts, completedAt: ts };
      await deps.repository.putImportJob(nextJob);
      await emit(context, "mail.import.job.cancelled", nextJob);
      return jobView(nextJob, updatedItems);
    },
  };
}

export type MailImportJobsService = ReturnType<typeof createMailImportJobs>;
