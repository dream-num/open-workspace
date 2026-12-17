import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { WorkspaceError, errorCodes, type ErrorCode } from "@open-workspace/core/errors";
import {
  sanitizeFolderName, type DeliveryStatus, type MailAbilities, type MailAttachment, type MailboxAccess, type MailFolder,
  type MailFolderList, type MailLabel, type MailMessage, type MailMove, type MailPage, type MailProviderState,
  type MailSearch, type MailStarChange, type MailSummary, type MailThread, type OutgoingDraft, type OutgoingMessage,
  type ReportedDelivery, type RetainedMailAccess, type SendOutcome,
} from "@open-workspace/mail-contracts";
import type { SenderSignature } from "@open-workspace/mail-contracts/signature";
import type { VacationReply, VacationUpdate } from "@open-workspace/mail-contracts/vacation";
import { isInstant } from "@open-workspace/intl/time";
import { writeMessage } from "../mime.ts";
import { hashAppPassword, type MailRepository } from "../repository.ts";
import type { NativeMailConnection } from "../settings.ts";
import type {
  OwnMessage, SelfHostedAppPassword, SelfHostedImportInput, SelfHostedInboundInput,
  SearchMessage, SelfHostedMailBackend, SelfHostedMailboxClient,
} from "./backend.ts";

/*
 * Native Apache-2.0 Rust mail service adapter (`open-workspace-mail`, decision 0105).
 * Talks over `unix://` domain sockets (via `node:http` `socketPath`) or `http://`/`https://`
 * (via `fetch`) to `/internal/v1/*` with `Authorization: Bearer <secret>` and `X-Workspace-Id`.
 */

export const nativeAbilities: MailAbilities = {
  sharedMailboxes: true,
  sendAs: true,
  deliveryStatus: true,
  serverSearch: true,
  push: true,
  original: true,
  manageAccounts: true,
  drafts: true,
  labels: true,
  archive: true,
  trash: true,
  counts: true,
  stars: true,
  threadHistory: true,
};

const DEFAULT_TIMEOUT_MS = 10_000;
const SSE_STALL_MS = 60_000;
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
const bareId = (messageId: string) => messageId.trim().replace(/^<|>$/g, "");
const unavailable = (message: string, retryable = true) => new WorkspaceError("unavailable", message, { retryable });

type FetchFn = typeof fetch;

interface NativeErrorWire {
  code?: string;
  message?: string;
  retryable?: boolean;
  retryAfter?: number;
  detail?: unknown;
}

interface NativeResponse {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

interface NativeDomainRecord {
  id: string;
  workspaceId: string;
  domain: string;
  verified: boolean;
  dkimSelector: string;
  dkimAlg: string;
  dkimPublicKey: string;
  outboundMode: string;
}

interface NativeMailboxRecord {
  id: string;
  workspaceId: string;
  domainId: string;
  address: string;
  kind: "personal" | "shared" | "org_sender";
  status: "active" | "retained" | "disabled";
  displayName: string;
  textSignature: string;
  version: number;
  modseq: number;
}

interface NativeFolderRecord {
  id: string;
  workspaceId: string;
  mailboxId: string;
  name: string;
  role?: "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash" | null;
  parentId?: string | null;
  uidValidity: number;
  nextUid: number;
  totalCount: number;
  unreadCount: number;
}

interface NativeAttachmentRef {
  blobId: string;
  name: string;
  type: string;
  size: number;
  cid?: string;
  inline?: boolean;
}

interface NativeMessageDetail {
  id: string;
  threadId: string;
  messageId: string;
  mailboxId: string;
  folderIds: string[];
  labels: string[];
  from: { email: string; name?: string }[];
  to: { email: string; name?: string }[];
  cc: { email: string; name?: string }[];
  bcc: { email: string; name?: string }[];
  replyTo: { email: string; name?: string }[];
  inReplyTo: string[];
  references: string[];
  subject: string;
  preview: string;
  bodyText: string;
  bodyHtml?: string;
  receivedAt: number;
  sentAt?: number;
  sentOffset?: string;
  languages?: string[];
  hasAttachment: boolean;
  attachments: NativeAttachmentRef[];
  isSeen: boolean;
  isFlagged: boolean;
  isDraft: boolean;
  isAnswered: boolean;
  aiGenerated: boolean;
  rawSize: number;
  modseq: number;
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (errorCodes as readonly string[]).includes(value);
}

function toWorkspaceError(status: number, rawBody: Uint8Array): WorkspaceError {
  if (status === 401) {
    return unavailable("The native mail server refused the internal bearer secret. Check the secret configuration.", false);
  }
  const text = Buffer.from(rawBody).toString("utf8").trim();
  let parsed: NativeErrorWire | undefined;
  try {
    if (text.startsWith("{")) parsed = JSON.parse(text) as NativeErrorWire;
  } catch { /* fallback below */ }
  const code: ErrorCode = parsed && isErrorCode(parsed.code)
    ? parsed.code
    : status === 400 ? "invalid_input"
    : status === 403 ? "forbidden"
    : status === 404 ? "not_found"
    : status === 409 ? "conflict"
    : status === 412 ? "precondition_failed"
    : status === 429 ? "rate_limited"
    : status === 501 ? "unsupported"
    : "unavailable";
  const message = parsed?.message?.trim() || `The native mail server returned status ${status}.`;
  return new WorkspaceError(code, message, {
    ...(typeof parsed?.retryable === "boolean" ? { retryable: parsed.retryable } : {}),
    ...(typeof parsed?.retryAfter === "number" && Number.isSafeInteger(parsed.retryAfter) && parsed.retryAfter >= 0
      ? { retryAfter: parsed.retryAfter } : {}),
    ...(typeof parsed?.detail === "string" || (parsed?.detail && typeof parsed.detail === "object")
      ? { detail: parsed.detail as string | Record<string, never> } : {}),
  });
}

function normalizeSseData(event: string, data: string, changed: () => void) {
  if (!data && !event) return;
  if (event === "arrived" || event === "modseq" || event === "state" || !event) {
    changed();
  }
}

function buildArchiveOrInboundRfc5322(input: {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  messageId: string;
  inReplyTo?: string[];
  references?: string[];
  text: string;
  html?: string;
  sentAt?: string;
  headers?: Record<string, string>;
  attachments?: { name: string; type: string; bytes: Uint8Array; cid?: string; inline?: boolean }[];
}): Buffer {
  const dateMs = input.sentAt ? Date.parse(input.sentAt) : Number.NaN;
  const date = Number.isFinite(dateMs) ? new Date(dateMs) : new Date();
  const baseDraft: OutgoingDraft = {
    messageId: input.messageId,
    from: input.from,
    to: input.to.length ? input.to : [input.from],
    ...(input.cc?.length ? { cc: input.cc } : {}),
    subject: input.subject,
    text: input.text,
    ...(input.inReplyTo?.[0] ? { inReplyTo: input.inReplyTo[0] } : {}),
    ...(input.references?.length ? { references: input.references } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
  };
  const files = (input.attachments ?? []).map((file) => ({
    name: file.name,
    type: file.type,
    bytes: file.bytes,
  }));
  if (!input.html) {
    return writeMessage(baseDraft, files, { date });
  }
  const crlf = "\r\n";
  const boundaryAlt = `ow-alt-${randomBytes(8).toString("hex")}`;
  const boundaryMix = `ow-mix-${randomBytes(8).toString("hex")}`;
  const b64 = (bytes: Uint8Array) => (Buffer.from(bytes).toString("base64").match(/.{1,76}/g) ?? [""]).join(crlf);
  const extra: string[] = [];
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(k)) continue;
    const lower = k.toLowerCase();
    if (["from", "to", "cc", "bcc", "subject", "date", "message-id", "mime-version", "content-type"].includes(lower)) continue;
    const clean = String(v).replace(/[\r\n\u0000]/g, " ").trim();
    if (clean) extra.push(`${k}: ${clean}`);
  }
  const headers = [
    `From: ${baseDraft.from}`,
    `To: ${baseDraft.to.join(", ")}`,
    ...(baseDraft.cc?.length ? [`Cc: ${baseDraft.cc.join(", ")}`] : []),
    `Subject: ${input.subject.replace(/[\r\n\u0000]/g, " ")}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${bareId(input.messageId)}>`,
    ...(baseDraft.inReplyTo ? [`In-Reply-To: <${bareId(baseDraft.inReplyTo)}>`] : []),
    ...(baseDraft.references?.length ? [`References: ${baseDraft.references.map((id) => `<${bareId(id)}>`).join(" ")}`] : []),
    ...extra,
    "MIME-Version: 1.0",
  ];
  const altPart = [
    `Content-Type: multipart/alternative; boundary="${boundaryAlt}"`,
    "",
    `--${boundaryAlt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(Buffer.from(input.text, "utf8")),
    `--${boundaryAlt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(Buffer.from(input.html, "utf8")),
    `--${boundaryAlt}--`,
  ].join(crlf);
  if (!input.attachments?.length) {
    return Buffer.from([...headers, altPart, ""].join(crlf));
  }
  const attParts = input.attachments.map((file) => {
    const cleanName = file.name.replace(/[\r\n"\\]/g, "_");
    const disp = file.inline ? "inline" : "attachment";
    return [
      `Content-Type: ${file.type.replace(/[\r\n;]/g, "") || "application/octet-stream"}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: ${disp}; filename="${cleanName}"`,
      ...(file.cid ? [`Content-ID: <${file.cid.replace(/[<>]/g, "")}>`] : []),
      "",
      b64(file.bytes),
    ].join(crlf);
  });
  return Buffer.from([
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundaryMix}"`,
    "",
    `--${boundaryMix}`,
    altPart,
    ...attParts.map((p) => `--${boundaryMix}${crlf}${p}`),
    `--${boundaryMix}--`,
    "",
  ].join(crlf));
}

function mapVacationReply(address: string, state: { enabled: boolean; subject: string; textBody: string; startAt?: number | null; endAt?: number | null; version: number }): VacationReply {
  return {
    mailbox: address,
    state: String(state.version),
    enabled: state.enabled,
    ...(typeof state.startAt === "number" ? { start: new Date(state.startAt).toISOString() } : {}),
    ...(typeof state.endAt === "number" ? { end: new Date(state.endAt).toISOString() } : {}),
    ...(state.subject ? { subject: state.subject } : {}),
    ...(state.textBody ? { text: state.textBody } : {}),
  };
}

function validateVacationUpdate(input: VacationUpdate) {
  const message = input.message;
  if (!message) return;
  if (!input.enabled) throw new WorkspaceError("invalid_input", "End automatic replies without replacing their message.");
  if ((message.start && !isInstant(message.start)) || (message.end && !isInstant(message.end))) {
    throw new WorkspaceError("invalid_input", "Choose a valid UTC start and end for the vacation reply.");
  }
  if (/[\r\n]/.test(message.subject ?? "") || Buffer.byteLength(message.subject ?? "") >= 512 || Buffer.byteLength(message.text ?? "") >= 2048) {
    throw new WorkspaceError("invalid_input", "The subject must be a single line under 512 bytes and the reply under 2048 bytes.");
  }
  if (message.start && message.end && Date.parse(message.start) >= Date.parse(message.end)) {
    throw new WorkspaceError("invalid_input", "The end of the vacation reply must be later than its start.");
  }
}

export interface NativeClientOptions {
  workspace?: string;
  fetch?: FetchFn;
  timeoutMs?: number;
  repository?: MailRepository;
  now?: () => number;
}

export function nativeClient(connection: NativeMailConnection, options: NativeClientOptions = {}): SelfHostedMailboxClient & {
  healthz(): Promise<{ ok: boolean; mode: string; db: string; storage: string; bus: string; schemaVersion: number }>;
} {
  const workspace = options.workspace ?? "default";
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const isUnix = connection.url.startsWith("unix://");
  const socketPath = isUnix ? connection.url.slice("unix://".length) : undefined;
  const base = isUnix ? connection.url : connection.url.replace(/\/+$/, "");

  function baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: "application/json",
      "x-workspace-id": workspace,
      "x-request-id": randomUUID(),
      ...(connection.secret ? { authorization: `Bearer ${connection.secret}` } : {}),
      ...extra,
    };
  }

  async function requestRaw(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string; signal?: AbortSignal } = {},
  ): Promise<NativeResponse> {
    const method = init.method ?? "GET";
    const headers = baseHeaders(init.headers);
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs);

    if (socketPath) {
      return new Promise<NativeResponse>((resolve, reject) => {
        if (signal.aborted) {
          reject(unavailable(`The native mail server at ${base} did not answer in time.`, true));
          return;
        }
        const req = httpRequest({ socketPath, path, method, headers }, (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", (err) => reject(unavailable(`The native mail server at ${base} failed: ${err.message}.`)));
          res.on("end", () => {
            const respHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === "string") respHeaders[k.toLowerCase()] = v;
              else if (Array.isArray(v)) respHeaders[k.toLowerCase()] = v.join(", ");
            }
            resolve({
              status: res.statusCode ?? 500,
              headers: respHeaders,
              bytes: new Uint8Array(Buffer.concat(chunks)),
            });
          });
        });
        const onAbort = () => {
          req.destroy(new Error("aborted"));
          reject(unavailable(`The native mail server at ${base} did not answer in time.`, true));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        req.on("error", (err) => {
          signal.removeEventListener("abort", onAbort);
          if (!signal.aborted) reject(unavailable(`The native mail server at ${base} does not answer: ${err.message}.`));
        });
        req.on("close", () => signal.removeEventListener("abort", onAbort));
        if (init.body !== undefined) req.write(init.body);
        req.end();
      });
    }

    let response: Response;
    try {
      const bodyInit: string | Uint8Array | undefined = init.body === undefined
        ? undefined
        : typeof init.body === "string"
          ? init.body
          : Buffer.from(init.body);
      response = await fetcher(`${base}${path}`, {
        method,
        headers,
        ...(bodyInit !== undefined ? { body: bodyInit } : {}),
        redirect: "error",
        signal,
      } as RequestInit);
    } catch (error) {
      throw unavailable(`The native mail server at ${base} does not answer: ${(error as Error).message}.`, true);
    }
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { respHeaders[key.toLowerCase()] = value; });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, headers: respHeaders, bytes };
  }

  async function requestJson<T>(
    path: string,
    init: { method?: string; headers?: Record<string, string>; json?: unknown; body?: Uint8Array | string; signal?: AbortSignal } = {},
  ): Promise<T> {
    const body = init.json !== undefined ? JSON.stringify(init.json) : init.body;
    const headers = init.json !== undefined ? { "content-type": "application/json", ...init.headers } : init.headers;
    const res = await requestRaw(path, { method: init.method, headers, body, signal: init.signal });
    if (res.status < 200 || res.status >= 300) {
      throw toWorkspaceError(res.status, res.bytes);
    }
    if (!res.bytes.byteLength) return undefined as T;
    return JSON.parse(Buffer.from(res.bytes).toString("utf8")) as T;
  }

  async function listMailboxRecords(filter: { address?: string; kind?: string } = {}): Promise<NativeMailboxRecord[]> {
    const qs = new URLSearchParams({ workspaceId: workspace });
    if (filter.address) qs.set("address", filter.address.trim().toLowerCase());
    if (filter.kind) qs.set("kind", filter.kind);
    const res = await requestJson<{ mailboxes: NativeMailboxRecord[] }>(`/internal/v1/mailboxes?${qs.toString()}`);
    return res.mailboxes ?? [];
  }

  async function resolveMailbox(access: MailboxAccess): Promise<{ mailbox: NativeMailboxRecord; mailboxId: string }> {
    const addr = access.address.trim().toLowerCase();
    if (access.retained) {
      const kept = access.retained;
      if (kept.server && kept.server !== base) {
        throw new WorkspaceError("forbidden", "This retained mailbox belongs to another mail server.");
      }
      const retained = await requestJson<{ mailboxId: string; address: string; status: string; readable: boolean }>(
        `/internal/v1/mailboxes/${encodeURIComponent(kept.account)}/retained-access?via=${encodeURIComponent((access.via ?? "").trim().toLowerCase())}`,
      );
      if (!retained.readable || retained.address.toLowerCase() !== addr) {
        throw new WorkspaceError("forbidden", "The successor no longer has the retained mailbox on this mail server.");
      }
      const list = await listMailboxRecords({ address: addr });
      const record = list.find((m) => m.id === kept.account) ?? list[0];
      if (!record) throw new WorkspaceError("not_found", `The mail server has no mailbox ${addr}.`);
      return { mailbox: record, mailboxId: record.id };
    }
    const list = await listMailboxRecords({ address: addr });
    const active = list.find((m) => m.status === "active") ?? list[0];
    if (!active) throw new WorkspaceError("not_found", `The mail server has no mailbox ${addr}.`);
    return { mailbox: active, mailboxId: active.id };
  }

  async function uploadAttachment(file: { name: string; type: string; bytes: Uint8Array }): Promise<NativeAttachmentRef> {
    const res = await requestJson<{ blobId: string; size: number; contentType: string }>("/internal/v1/blobs", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-content-type": file.type || "application/octet-stream",
        "x-filename": encodeURIComponent(file.name || "attachment"),
      },
      body: file.bytes,
    });
    return {
      blobId: res.blobId,
      name: file.name,
      type: file.type || res.contentType || "application/octet-stream",
      size: res.size ?? file.bytes.byteLength,
    };
  }

  async function resolveAttachments(items: OutgoingMessage["attachments"] | OutgoingDraft["attachments"]): Promise<NativeAttachmentRef[]> {
    const result: NativeAttachmentRef[] = [];
    for (const item of items ?? []) {
      if ("bytes" in item) result.push(await uploadAttachment(item));
      else result.push({ blobId: item.blobId, name: item.name, type: item.type, size: item.size, ...(item.cid ? { cid: item.cid } : {}), ...(item.inline ? { inline: item.inline } : {}) });
    }
    return result;
  }

  function mapDetailToMailMessage(detail: NativeMessageDetail, folderRoleById: Map<string, string>): MailMessage {
    const known = new Set<MailFolder>(["inbox", "sent", "drafts", "spam", "trash"]);
    const folders = [...new Set(
      (detail.folderIds ?? [])
        .map((fid) => folderRoleById.get(fid))
        .filter((role): role is MailFolder => Boolean(role && known.has(role as MailFolder))),
    )];
    return {
      id: detail.id,
      threadId: detail.threadId,
      messageId: detail.messageId,
      from: (detail.from ?? [])[0]?.email ?? "",
      to: (detail.to ?? []).map((a) => a.email),
      cc: (detail.cc ?? []).map((a) => a.email),
      bcc: (detail.bcc ?? []).map((a) => a.email),
      replyTo: (detail.replyTo ?? []).map((a) => a.email),
      subject: detail.subject,
      preview: detail.preview,
      text: detail.bodyText,
      ...(detail.bodyHtml ? { html: detail.bodyHtml } : {}),
      receivedAt: detail.receivedAt,
      ...(typeof detail.sentAt === "number" ? { sent: { at: detail.sentAt, ...(detail.sentOffset ? { offset: detail.sentOffset } : {}) } } : {}),
      ...(detail.languages?.length ? { language: detail.languages } : {}),
      unread: !detail.isSeen,
      starred: detail.isFlagged,
      draft: detail.isDraft,
      hasAttachment: detail.hasAttachment,
      labels: detail.labels ?? [],
      folders,
      attachments: (detail.attachments ?? []).map((att) => ({
        blobId: att.blobId,
        name: att.name,
        type: att.type,
        size: att.size,
        ...(att.cid ? { cid: att.cid } : {}),
        ...(att.inline ? { inline: att.inline } : {}),
      })),
      inReplyTo: detail.inReplyTo,
      references: detail.references,
      ...(detail.aiGenerated ? { aiGenerated: true } : {}),
    };
  }

  return {
    async healthz() {
      return requestJson("/internal/v1/healthz");
    },
    async domains(): Promise<{ id: string; name: string }[]> {
      const res = await requestJson<{ domains: NativeDomainRecord[] }>(`/internal/v1/domains?workspaceId=${encodeURIComponent(workspace)}`);
      return (res.domains ?? []).map((d) => ({ id: d.id, name: d.domain.toLowerCase() }));
    },
    async accounts(): Promise<{ id: string; address: string; name: string }[]> {
      const list = await listMailboxRecords();
      return list
        .filter((m) => m.status === "active" && m.kind !== "shared")
        .map((m) => ({ id: m.id, address: m.address.toLowerCase(), name: m.displayName || m.address }));
    },
    async ensureDomain(domainName: string): Promise<{ id: string; name: string }> {
      const normalized = domainName.trim().toLowerCase();
      const existing = (await this.domains()).find((d) => d.name === normalized);
      if (existing) return existing;
      await requestJson("/internal/v1/domains", {
        method: "POST",
        json: { workspaceId: workspace, domain: normalized },
      });
      const created = (await this.domains()).find((d) => d.name === normalized);
      if (!created) throw unavailable(`The native mail server did not return created domain ${normalized}.`, false);
      return created;
    },
    async createUserMailbox(address: string, name?: string): Promise<void> {
      const wanted = address.trim().toLowerCase();
      const domain = await this.ensureDomain(domainOf(wanted));
      const existing = await listMailboxRecords({ address: wanted });
      const active = existing.find((m) => m.status === "active");
      if (active) {
        if (active.kind === "shared") throw new WorkspaceError("conflict", `${wanted} is a shared mailbox on the mail server, not a personal mailbox.`);
        return;
      }
      await requestJson("/internal/v1/mailboxes", {
        method: "POST",
        json: {
          workspaceId: workspace,
          domainId: domain.id,
          address: wanted,
          kind: "personal",
          ...(name ? { displayName: name } : {}),
        },
      });
    },
    async setAlias(targetAddress: string, aliasAddress: string, present: boolean): Promise<void> {
      const { mailboxId } = await resolveMailbox({ address: targetAddress });
      await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/aliases`, {
        method: "PUT",
        json: { alias: aliasAddress.trim().toLowerCase(), present },
      });
    },
    async hasMailbox(address: string): Promise<boolean> {
      const wanted = address.trim().toLowerCase();
      const list = await listMailboxRecords({ address: wanted });
      return list.some((m) => m.status === "active" && m.kind !== "shared");
    },
    async createShared(address: string, name: string): Promise<void> {
      const wanted = address.trim().toLowerCase();
      const domain = (await this.domains()).find((d) => d.name === domainOf(wanted));
      if (!domain) {
        throw new WorkspaceError("invalid_input", `The mail server does not hold the domain of ${wanted}. Its domains are listed in Admin › Apps › Mail.`);
      }
      const existing = await listMailboxRecords({ address: wanted });
      const active = existing.find((m) => m.status === "active");
      if (active) {
        if (active.kind !== "shared") throw new WorkspaceError("conflict", `${wanted} is a person's mailbox on the mail server, not a shared one.`);
        return;
      }
      await requestJson("/internal/v1/mailboxes", {
        method: "POST",
        json: { workspaceId: workspace, domainId: domain.id, address: wanted, kind: "shared", displayName: name },
      });
    },
    async setSharedMember(shared: string, member: string, _belongs: boolean): Promise<void> {
      const sharedList = await listMailboxRecords({ address: shared.trim().toLowerCase(), kind: "shared" });
      if (!sharedList.some((m) => m.status === "active")) {
        throw new WorkspaceError("not_found", `The mail server has no shared mailbox ${shared}.`);
      }
      if (!await this.hasMailbox(member)) {
        throw new WorkspaceError("not_found", `The mail server has no mailbox ${member}.`);
      }
      // Shared mailbox membership & rights are enforced dynamically via AUTHORIZATION + /internal/mail-gateway/v1/auth.
    },
    async removeShared(address: string): Promise<void> {
      const list = await listMailboxRecords({ address: address.trim().toLowerCase(), kind: "shared" });
      for (const m of list) {
        await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(m.id)}`, { method: "DELETE" });
      }
    },
    async deliverInbound(address: string, input: SelfHostedInboundInput): Promise<{ id: string; messageId: string }> {
      const wanted = address.trim().toLowerCase();
      const generatedMsgId = `${randomUUID()}@${domainOf(wanted)}`;
      const raw = buildArchiveOrInboundRfc5322({
        from: input.from,
        to: input.to,
        subject: input.subject,
        messageId: generatedMsgId,
        text: input.text,
        html: input.html,
        headers: input.headers,
        attachments: input.attachments,
      });
      if (input.folder === "inbox") {
        const res = await requestJson<{ status: string; messageId?: string; reason?: string }>("/internal/v1/inbound/receive", {
          method: "POST",
          json: { workspaceId: workspace, address: wanted, rawBase64: raw.toString("base64") },
        });
        if (res.status === "rejected") {
          throw new WorkspaceError("forbidden", res.reason ?? "Inbound delivery rejected.");
        }
        const messageId = res.messageId ?? generatedMsgId;
        return { id: messageId, messageId };
      }
      const { mailboxId } = await resolveMailbox({ address: wanted });
      const res = await requestJson<{ messageId: string; folderId: string }>(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/import`, {
        method: "POST",
        json: { folderRole: input.folder, rawBytesBase64: raw.toString("base64"), flags: [] },
      });
      return { id: res.messageId, messageId: res.messageId };
    },
    async importMessage(address: string, input: SelfHostedImportInput): Promise<{ id: string; folderId: string; targetFolder: string }> {
      const wanted = address.trim().toLowerCase();
      const { mailboxId } = await resolveMailbox({ address: wanted });
      const rawFolder = sanitizeFolderName(input.folder);
      const lower = rawFolder.toLowerCase();
      let folderRole: "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash" | undefined;
      let targetFolder = rawFolder;
      let folderName: string | undefined;
      if (lower === "inbox") { folderRole = "inbox"; targetFolder = "INBOX"; }
      else if (["sent", "sent items", "sent mail", "[gmail]/sent mail"].includes(lower)) { folderRole = "sent"; targetFolder = "Sent"; }
      else if (["drafts", "[gmail]/drafts"].includes(lower)) { folderRole = "drafts"; targetFolder = "Drafts"; }
      else if (["trash", "deleted items", "deleted", "bin", "[gmail]/trash"].includes(lower)) { folderRole = "trash"; targetFolder = "Trash"; }
      else if (["spam", "junk", "junk mail", "junk e-mail", "[gmail]/spam"].includes(lower)) { folderRole = "spam"; targetFolder = "Spam"; }
      else if (lower === "archive" || lower === "[gmail]/all mail") { folderRole = "archive"; targetFolder = "Archive"; }
      else { folderName = rawFolder; }

      const fromList = input.from.map((a) => a.name ? `${a.name} <${a.email}>` : a.email);
      const toList = input.to.map((a) => a.name ? `${a.name} <${a.email}>` : a.email);
      const ccList = (input.cc ?? []).map((a) => a.name ? `${a.name} <${a.email}>` : a.email);
      const cleanMsgId = bareId(input.messageId) || `${randomUUID()}@${domainOf(wanted)}`;
      const raw = input.raw ?? buildArchiveOrInboundRfc5322({
        from: fromList[0] ?? wanted,
        to: toList.length ? toList : [wanted],
        cc: ccList,
        subject: input.subject,
        messageId: cleanMsgId,
        inReplyTo: input.inReplyTo,
        references: input.references,
        text: input.text,
        html: input.html,
        sentAt: input.sentAt,
        attachments: input.attachments,
      });
      const flags: string[] = [];
      if (input.keywords?.$seen) flags.push("\\Seen");
      if (input.keywords?.$flagged) flags.push("\\Flagged");
      if (input.keywords?.$answered) flags.push("\\Answered");
      if (input.keywords?.$draft) flags.push("\\Draft");
      const receivedMs = input.receivedAt ? Date.parse(input.receivedAt) : Number.NaN;
      const res = await requestJson<{ messageId: string; folderId: string }>(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/import`, {
        method: "POST",
        json: {
          ...(folderRole ? { folderRole } : {}),
          ...(folderName ? { folderName } : {}),
          rawBytesBase64: raw.toString("base64"),
          flags,
          ...(Number.isFinite(receivedMs) ? { internalDateMs: Math.trunc(receivedMs) } : {}),
        },
      });
      return { id: res.messageId, folderId: res.folderId, targetFolder };
    },
    async welcomeLocal(address: string, id: string, message: { subject: string; text: string; language: string }, retry = false): Promise<void> {
      const wanted = address.trim().toLowerCase();
      const { mailboxId } = await resolveMailbox({ address: wanted });
      await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/welcome`, {
        method: "POST",
        json: {
          id,
          address: wanted,
          subject: message.subject,
          text: message.text,
          language: message.language,
          retry,
          from: { email: `postmaster@${domainOf(wanted)}`, name: "Workspace Agent" },
        },
      });
    },
    async submitOwn(message: OwnMessage): Promise<{ submission: string; envId: string }> {
      const sender = message.from.address.trim().toLowerCase();
      const to = message.to.trim().toLowerCase();
      const sendId = randomUUID();
      try {
        const outcome = await requestJson<SendOutcome>("/internal/v1/outbound/send", {
          method: "POST",
          json: {
            sendId,
            workspaceId: workspace,
            from: { email: sender, ...(message.from.name ? { name: message.from.name } : {}) },
            to,
            subject: message.subject,
            text: message.text,
            ...(message.language ? { language: message.language } : {}),
            autoSubmitted: "auto-generated",
            ...(message.calendar ? { calendar: message.calendar } : {}),
            headers: {},
          },
        });
        if (outcome.state === "refused") {
          const reply = outcome.recipients[0]?.reply ?? "recipient refused";
          throw new WorkspaceError("precondition_failed", `The mail server refused ${to}: ${reply}.`);
        }
        return { submission: outcome.submission ?? outcome.send ?? sendId, envId: outcome.envId ?? sendId };
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "unavailable") {
          throw new Error(error.message);
        }
        throw error;
      }
    },
    async dkimRecords(domain: string): Promise<{ selector: string; value: string }[]> {
      const normalized = domain.trim().toLowerCase();
      try {
        const res = await requestJson<{ records: { selector: string; value: string }[] }>(
          `/internal/v1/domains/${encodeURIComponent(normalized)}/dkim?workspaceId=${encodeURIComponent(workspace)}`,
        );
        return (res.records ?? []).map((r) => ({ selector: r.selector, value: r.value }));
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return [];
        throw error;
      }
    },
    async retainedAccess(address: string, via: string): Promise<RetainedMailAccess> {
      const wanted = address.trim().toLowerCase();
      const readerAddr = via.trim().toLowerCase();
      const [targetList, readerList] = await Promise.all([
        listMailboxRecords({ address: wanted }),
        listMailboxRecords({ address: readerAddr }),
      ]);
      const source = targetList.find((m) => m.status === "retained") ?? targetList[0];
      if (!source) {
        throw new WorkspaceError("precondition_failed", `The mail server has no mailbox ${wanted} to retain.`);
      }
      const reader = readerList.find((m) => m.status === "active");
      if (!reader) {
        throw new WorkspaceError("precondition_failed", `The successor has no active mailbox ${readerAddr} on the mail server.`);
      }
      const check = await requestJson<{ mailboxId: string; status: string; readable: boolean }>(
        `/internal/v1/mailboxes/${encodeURIComponent(source.id)}/retained-access?via=${encodeURIComponent(readerAddr)}`,
      );
      if (check.status !== "retained" || !check.readable) {
        throw new WorkspaceError("precondition_failed", "Disable direct authentication and mark the original mailbox as retained before delegating read-only access.");
      }
      return { server: base, account: check.mailboxId, readerAccount: reader.id };
    },
    async importTarget(address: string): Promise<{ url: string; account: string; user: string; password: string }> {
      const wanted = address.trim().toLowerCase();
      const { mailboxId } = await resolveMailbox({ address: wanted });
      return { url: base, account: mailboxId, user: wanted, password: connection.secret ?? "" };
    },
    async signature(address: string) {
      const wanted = address.trim().toLowerCase();
      const { mailboxId } = await resolveMailbox({ address: wanted });
      return {
        async get(): Promise<SenderSignature> {
          const res = await requestJson<{ state: string; text: string }>(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/signature`);
          return { mailbox: wanted, state: res.state, text: res.text };
        },
        async set(expectedState: string, text: string, authorize: () => Promise<void>): Promise<SenderSignature> {
          if (Buffer.byteLength(text) >= 2048) {
            throw new WorkspaceError("invalid_input", "The mail server accepts signatures under 2048 UTF-8 bytes.");
          }
          await authorize();
          const res = await requestJson<{ state: string; text: string }>(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/signature`, {
            method: "PUT",
            json: { expectedState, text },
          });
          return { mailbox: wanted, state: res.state, text: res.text };
        },
      };
    },
    async vacation(address: string) {
      const wanted = address.trim().toLowerCase();
      const { mailboxId } = await resolveMailbox({ address: wanted });
      return {
        async get(): Promise<VacationReply> {
          const res = await requestJson<{ enabled: boolean; subject: string; textBody: string; startAt?: number | null; endAt?: number | null; version: number }>(
            `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/vacation`,
          );
          return mapVacationReply(wanted, res);
        },
        async update(input: VacationUpdate, authorize: () => Promise<void>): Promise<VacationReply> {
          validateVacationUpdate(input);
          const expectedVersion = Number(input.expectedState);
          if (!Number.isSafeInteger(expectedVersion)) {
            throw new WorkspaceError("conflict", "Vacation settings changed. Read the current settings and try again.");
          }
          await authorize();
          const res = await requestJson<{ enabled: boolean; subject: string; textBody: string; startAt?: number | null; endAt?: number | null; version: number }>(
            `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/vacation`,
            {
              method: "PUT",
              json: {
                enabled: input.enabled,
                ...(input.message ? {
                  subject: input.message.subject ?? "",
                  textBody: input.message.text ?? "",
                  startAt: input.message.start ? Date.parse(input.message.start) : null,
                  endAt: input.message.end ? Date.parse(input.message.end) : null,
                } : {}),
                expectedVersion,
              },
            },
          );
          return mapVacationReply(wanted, res);
        },
      };
    },
    async list(address: string, limit: number): Promise<MailSummary[]> {
      return (await this.search({ address }, { folder: "inbox", limit })).messages;
    },
    async watchInbox(access: MailboxAccess, signal: AbortSignal, listening: () => void, changed: () => void): Promise<void | "unsupported"> {
      const { mailboxId } = await resolveMailbox(access);
      signal.throwIfAborted();
      const path = `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/events`;
      const stalled = new AbortController();
      let timer = setTimeout(() => stalled.abort(), timeoutMs);
      const activity = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stalled.abort(), SSE_STALL_MS);
      };
      const combined = AbortSignal.any([signal, stalled.signal]);

      const feedLines = async (chunks: AsyncIterable<Uint8Array>) => {
        const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
        let buf = "";
        let event = "";
        let data: string[] = [];
        const flushLine = (line: string) => {
          const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
          if (!clean) {
            normalizeSseData(event, data.join("\n"), changed);
            event = "";
            data = [];
            return;
          }
          if (clean.startsWith(":")) return;
          const colon = clean.indexOf(":");
          const field = colon < 0 ? clean : clean.slice(0, colon);
          const value = colon < 0 ? "" : clean.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = value;
          else if (field === "data") data.push(value);
        };
        for await (const chunk of chunks) {
          if (combined.aborted) break;
          activity();
          buf += decoder.decode(chunk, { stream: true });
          for (;;) {
            const nl = buf.indexOf("\n");
            if (nl < 0) break;
            flushLine(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            if (combined.aborted) return;
          }
        }
      };

      try {
        if (socketPath) {
          await new Promise<void>((resolve, reject) => {
            const req = httpRequest({ socketPath, path, method: "GET", headers: baseHeaders({ accept: "text/event-stream" }) }, async (res: IncomingMessage) => {
              const ct = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
              if (res.statusCode !== 200 || ct !== "text/event-stream") {
                res.resume();
                resolve();
                return;
              }
              activity();
              listening();
              try {
                await feedLines(res);
                resolve();
              } catch (err) {
                if (combined.aborted) resolve();
                else reject(err);
              }
            });
            const onAbort = () => { req.destroy(); resolve(); };
            combined.addEventListener("abort", onAbort, { once: true });
            req.on("error", (err) => { if (combined.aborted) resolve(); else reject(err); });
            req.end();
          });
        } else {
          const response = await fetcher(`${base}${path}`, {
            method: "GET",
            headers: baseHeaders({ accept: "text/event-stream" }),
            redirect: "error",
            signal: combined,
          });
          const ct = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
          if (response.status !== 200 || !response.body || ct !== "text/event-stream") {
            await response.body?.cancel().catch(() => undefined);
            return;
          }
          activity();
          listening();
          await feedLines(response.body as unknown as AsyncIterable<Uint8Array>);
        }
      } catch (err) {
        if (signal.aborted) return;
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
    async search(access: MailboxAccess, query: MailSearch): Promise<MailPage> {
      const { mailboxId } = await resolveMailbox(access);
      const qs = new URLSearchParams();
      if (query.folder) qs.set("folder", query.folder);
      if (query.label) qs.set("label", query.label);
      if (query.from) qs.set("from", query.from);
      if (query.to) qs.set("to", query.to);
      if (query.subject) qs.set("subject", query.subject);
      if (query.body) qs.set("body", query.body);
      if (query.text) qs.set("text", query.text);
      if (query.after !== undefined) qs.set("after", String(query.after));
      if (query.before !== undefined) qs.set("before", String(query.before));
      if (query.hasAttachment !== undefined) qs.set("hasAttachment", String(query.hasAttachment));
      qs.set("limit", String(query.limit));
      if (query.position !== undefined) qs.set("position", String(query.position));
      const page = await requestJson<Omit<MailPage, "fileLinkHeaders"> & { fileLinkHeaders?: Record<string, string> }>(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/search?${qs.toString()}`,
      );
      const fileLinkHeaders = page.fileLinkHeaders && Object.keys(page.fileLinkHeaders).length
        ? new Map(Object.entries(page.fileLinkHeaders))
        : undefined;
      return {
        messages: page.messages,
        total: page.total,
        position: page.position,
        ...(fileLinkHeaders ? { fileLinkHeaders } : {}),
      };
    },
    async searchDetails(access, messageIds) {
      const { mailboxId } = await resolveMailbox(access);
      const response = await requestRaw(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/search/details`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageIds }),
      });
      if (response.status === 404 || response.status === 405) return;
      if (response.status !== 200) throw toWorkspaceError(response.status, response.bytes);
      return JSON.parse(Buffer.from(response.bytes).toString("utf8")) as SearchMessage[];
    },
    async thread(access: MailboxAccess, id: string): Promise<MailThread | undefined> {
      const { mailboxId } = await resolveMailbox(access);
      let threadId = id;
      try {
        const msg = await requestJson<NativeMessageDetail>(
          `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(id)}`,
        );
        threadId = msg.threadId || msg.id;
      } catch (error) {
        if (!(error instanceof WorkspaceError && error.code === "not_found")) throw error;
      }
      let threadRes: { threadId: string; subject: string; messages: NativeMessageDetail[] };
      try {
        threadRes = await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/threads/${encodeURIComponent(threadId)}`);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
        throw error;
      }
      if (!threadRes.messages?.length) return undefined;
      const folderResp = await requestJson<{ folders: NativeFolderRecord[] }>(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/folders`,
      );
      const roleById = new Map<string, string>();
      for (const f of folderResp.folders ?? []) {
        if (f.role) roleById.set(f.id, f.role);
      }
      const messages = threadRes.messages
        .map((m) => mapDetailToMailMessage(m, roleById))
        .sort((a, b) => a.receivedAt - b.receivedAt);
      return {
        id: threadRes.threadId,
        subject: threadRes.subject || messages[0].subject,
        messages,
        historyComplete: true,
      };
    },
    async mark(access: MailboxAccess, ids: string[], seen: boolean): Promise<void> {
      const { mailboxId } = await resolveMailbox(access);
      await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/mark`, {
        method: "POST",
        json: { messageIds: ids, seen },
      });
    },
    async star(access: MailboxAccess, id: string, change: MailStarChange): Promise<void> {
      const { mailboxId } = await resolveMailbox(access);
      const detail = await requestJson<NativeMessageDetail>(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(id)}`,
      );
      await change(Boolean(detail.isFlagged), async (next) => {
        await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/star`, {
          method: "POST",
          json: { messageIds: [id], flagged: next },
        });
      });
    },
    async folders(access: MailboxAccess): Promise<MailFolderList> {
      const { mailboxId } = await resolveMailbox(access);
      const res = await requestJson<{ folders: NativeFolderRecord[] }>(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/folders`,
      );
      const standardRoles = new Set<MailFolder>(["inbox", "sent", "drafts", "spam", "trash"]);
      const folderEntries = (res.folders ?? [])
        .filter((f): f is NativeFolderRecord & { role: MailFolder } => Boolean(f.role && standardRoles.has(f.role as MailFolder)))
        .map((f) => ({ folder: f.role, total: f.totalCount, unread: f.unreadCount }));
      const labels: MailLabel[] = (res.folders ?? [])
        .filter((f) => !f.role)
        .map((f) => ({ id: f.id, name: f.name, total: f.totalCount, unread: f.unreadCount }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { folders: folderEntries, labels };
    },
    async createLabel(access: MailboxAccess, name: string): Promise<MailLabel> {
      const { mailboxId } = await resolveMailbox(access);
      const created = await requestJson<NativeFolderRecord>(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/labels`, {
        method: "POST",
        json: { name },
      });
      return { id: created.id, name: created.name, total: created.totalCount, unread: created.unreadCount };
    },
    async renameLabel(access: MailboxAccess, label: string, name: string): Promise<MailLabel> {
      const { mailboxId } = await resolveMailbox(access);
      const updated = await requestJson<NativeFolderRecord>(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/labels/${encodeURIComponent(label)}`,
        { method: "PATCH", json: { name } },
      );
      return { id: updated.id, name: updated.name, total: updated.totalCount, unread: updated.unreadCount };
    },
    async deleteLabel(access: MailboxAccess, label: string): Promise<void> {
      const { mailboxId } = await resolveMailbox(access);
      await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/labels/${encodeURIComponent(label)}`, {
        method: "DELETE",
      });
    },
    async label(access: MailboxAccess, ids: string[], add: string[], remove: string[]): Promise<void> {
      const { mailboxId } = await resolveMailbox(access);
      await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/label`, {
        method: "POST",
        json: { messageIds: ids, add, remove },
      });
    },
    async move(access: MailboxAccess, ids: string[], to: MailMove): Promise<void> {
      const { mailboxId } = await resolveMailbox(access);
      await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/move`, {
        method: "POST",
        json: { messageIds: ids, toRole: to },
      });
    },
    async saveDraft(access: MailboxAccess, draft: OutgoingDraft, replaces?: string): Promise<{ id: string; attachments: MailAttachment[] }> {
      const { mailboxId } = await resolveMailbox(access);
      const attachments = await resolveAttachments(draft.attachments);
      const path = replaces
        ? `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/drafts/${encodeURIComponent(replaces)}`
        : `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/drafts`;
      const saved = await requestJson<{ draftId: string; attachments?: NativeAttachmentRef[] }>(path, {
        method: "PUT",
        json: {
          messageId: draft.messageId,
          from: draft.from,
          to: draft.to,
          cc: draft.cc ?? [],
          bcc: draft.bcc ?? [],
          subject: draft.subject,
          text: draft.text,
          ...(draft.html ? { html: draft.html } : {}),
          ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
          references: draft.references ?? [],
          attachments,
          aiGenerated: Boolean(draft.aiGenerated),
          headers: draft.headers ?? {},
        },
      });
      const resultAtts = (saved.attachments?.length ? saved.attachments : attachments).map((a) => ({
        blobId: a.blobId,
        name: a.name,
        type: a.type,
        size: a.size,
      }));
      return { id: saved.draftId, attachments: resultAtts };
    },
    async discardDraft(access: MailboxAccess, id: string): Promise<void> {
      const { mailboxId } = await resolveMailbox(access);
      try {
        await requestJson(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/drafts/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return;
        throw error;
      }
    },
    async download(access: MailboxAccess, attachment: MailAttachment): Promise<Uint8Array> {
      const { mailboxId } = await resolveMailbox(access);
      const qs = new URLSearchParams({ filename: attachment.name, contentType: attachment.type });
      const res = await requestRaw(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/blobs/${encodeURIComponent(attachment.blobId)}?${qs.toString()}`,
        { headers: { accept: "*/*" } },
      );
      if (res.status < 200 || res.status >= 300) throw toWorkspaceError(res.status, res.bytes);
      return res.bytes;
    },
    async send(
      mailbox: string | MailboxAccess,
      message: OutgoingMessage,
      sendOptions: { retry?: boolean; authorize?: () => Promise<void>; beforeSmtpData?: () => Promise<void> } = {},
    ): Promise<SendOutcome> {
      const access = typeof mailbox === "string" ? { address: mailbox } : mailbox;
      const { mailboxId } = await resolveMailbox(access);
      const attachments = await resolveAttachments(message.attachments);
      await sendOptions.authorize?.();
      await sendOptions.beforeSmtpData?.();
      return requestJson<SendOutcome>(`/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/send`, {
        method: "POST",
        json: {
          send: message.send,
          messageId: message.messageId,
          from: message.from,
          ...(message.visibleRecipients && { visibleTo: message.visibleRecipients.to, visibleCc: message.visibleRecipients.cc }),
          replyTo: message.headers?.["Reply-To"]?.split(",").map(value => value.trim()) ?? [],
          to: message.to,
          cc: message.cc ?? [],
          bcc: message.bcc ?? [],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
          ...(message.inReplyTo ? { inReplyTo: message.inReplyTo } : {}),
          references: message.references ?? [],
          attachments,
          aiGenerated: Boolean(message.aiGenerated),
          headers: message.headers ?? {},
          retry: Boolean(sendOptions.retry),
        },
      });
    },
    async delivery(_access: MailboxAccess, submission: string, _envId?: string): Promise<ReportedDelivery[] | undefined> {
      const qs = new URLSearchParams({ workspaceId: workspace, sendId: submission });
      const res = await requestJson<{ items: { sendId: string; recipients: ReportedDelivery[]; state: string }[] }>(
        `/internal/v1/delivery?${qs.toString()}`,
      );
      if (!res.items?.length) return undefined;
      const byRecipient = new Map<string, ReportedDelivery>();
      for (const item of res.items) {
        for (const r of item.recipients ?? []) {
          const recipient = r.recipient.toLowerCase();
          byRecipient.set(recipient, {
            recipient,
            status: r.status as DeliveryStatus,
            ...(r.reason ? { reason: r.reason } : {}),
            ...(r.tries !== undefined ? { tries: r.tries } : {}),
            ...(r.nextAt !== undefined ? { nextAt: r.nextAt } : {}),
            ...(r.queue ? { queue: r.queue } : {}),
            ...(r.host ? { host: r.host } : {}),
          });
        }
      }
      return [...byRecipient.values()];
    },
    async original(access: MailboxAccess, id: string): Promise<Uint8Array | undefined> {
      const { mailboxId } = await resolveMailbox(access);
      const res = await requestRaw(
        `/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(id)}/raw`,
        { headers: { accept: "message/rfc822, */*" } },
      );
      if (res.status === 404) return undefined;
      if (res.status < 200 || res.status >= 300) throw toWorkspaceError(res.status, res.bytes);
      return res.bytes;
    },
    ...(options.repository ? {
      appPasswords(userId: string) {
        const repo = options.repository!;
        return {
          async list(): Promise<SelfHostedAppPassword[]> {
            const rows = await repo.listAppPasswords(workspace, userId);
            return rows.map((r) => ({
              id: r.id, name: r.name, prefix: r.prefix, createdAt: r.createdAt,
              ...(r.lastUsedAt !== undefined ? { lastUsedAt: r.lastUsedAt } : {}),
            }));
          },
          async create(name: string): Promise<SelfHostedAppPassword & { secret: string }> {
            const prefix = `owap_${randomBytes(4).toString("hex")}`;
            const secret = `${prefix}_${randomBytes(24).toString("base64url")}`;
            const secretHash = await hashAppPassword(secret);
            const id = randomUUID();
            const createdAt = now();
            await repo.createAppPassword({ id, workspace, user: userId, name, prefix, secretHash, createdAt });
            return { id, name, prefix, createdAt, secret };
          },
          async revoke(id: string): Promise<void> {
            await repo.revokeAppPassword(workspace, userId, id, now());
          },
          async revokeAll(): Promise<void> {
            await repo.revokeAllAppPasswords(workspace, userId, now());
          },
        };
      },
    } : {}),
  };
}

export function nativeProvider(
  connectionOf: (workspace: string) => Promise<NativeMailConnection | { reason: string } | undefined>,
  options: Omit<NativeClientOptions, "workspace"> = {},
): SelfHostedMailBackend & { readonly kind: "native" } {
  async function client(workspace: string) {
    const connection = await connectionOf(workspace);
    if (!connection) throw new WorkspaceError("not_configured", "The organization has no mail server. An administrator sets one in Admin › Apps › Mail.");
    if ("reason" in connection) throw new WorkspaceError("not_configured", connection.reason);
    return nativeClient(connection, { ...options, workspace });
  }
  return {
    kind: "native",
    abilities: nativeAbilities,
    regional: { sentDate: "offset", receivedDate: true, contentLanguage: true, storage: "organization" },
    client,
    async state(workspace): Promise<MailProviderState> {
      const connection = await connectionOf(workspace);
      if (!connection) return { configured: false, ready: false, reason: "The organization has no mail server. An administrator sets one in Admin › Apps › Mail." };
      if ("reason" in connection) return { configured: false, ready: false, reason: connection.reason };
      try {
        const health = await nativeClient(connection, { ...options, workspace }).healthz();
        if (!health.ok) return { configured: true, ready: false, reason: "The native mail server reported that it is not ready.", server: "Open Workspace Mail" };
        return { configured: true, ready: true, server: "Open Workspace Mail" };
      } catch (error) {
        return { configured: true, ready: false, reason: (error as Error).message, server: "Open Workspace Mail" };
      }
    },
    async list(workspace, mailbox, query) { return (await client(workspace)).list(mailbox, query.limit); },
    async send(workspace, mailbox, message, sendOptions) { return (await client(workspace)).send(mailbox, message, sendOptions); },
    async watchInbox(workspace, mailbox, signal, listening, changed) { return (await client(workspace)).watchInbox(mailbox, signal, listening, changed); },
    async search(workspace, mailbox, query) { return (await client(workspace)).search(mailbox, query); },
    async thread(workspace, mailbox, id) { return (await client(workspace)).thread(mailbox, id); },
    async star(workspace, mailbox, id, change) { return (await client(workspace)).star(mailbox, id, change); },
    async mark(workspace, mailbox, ids, seen) { return (await client(workspace)).mark(mailbox, ids, seen); },
    async download(workspace, mailbox, attachment) { return (await client(workspace)).download(mailbox, attachment); },
    async createShared(workspace, address, name) { return (await client(workspace)).createShared(address, name); },
    async setSharedMember(workspace, shared, member, belongs) { return (await client(workspace)).setSharedMember(shared, member, belongs); },
    async removeShared(workspace, address) { return (await client(workspace)).removeShared(address); },
    async hasMailbox(workspace, address) { return (await client(workspace)).hasMailbox(address); },
    async original(workspace, mailbox, id) {
      const found = await (await client(workspace)).original(mailbox, id);
      if (!found) throw new WorkspaceError("not_found", `The mailbox ${mailbox.address} has no message ${id}.`);
      return found;
    },
    async delivery(workspace, mailbox, submission, envId) { return (await client(workspace)).delivery(mailbox, submission, envId); },
    async folders(workspace, mailbox) { return (await client(workspace)).folders(mailbox); },
    async createLabel(workspace, mailbox, name) { return (await client(workspace)).createLabel(mailbox, name); },
    async renameLabel(workspace, mailbox, label, name) { return (await client(workspace)).renameLabel(mailbox, label, name); },
    async deleteLabel(workspace, mailbox, label) { return (await client(workspace)).deleteLabel(mailbox, label); },
    async label(workspace, mailbox, messages, add, remove) { return (await client(workspace)).label(mailbox, messages, add, remove); },
    async move(workspace, mailbox, messages, to) { return (await client(workspace)).move(mailbox, messages, to); },
    async saveDraft(workspace, mailbox, draft, replaces) { return (await client(workspace)).saveDraft(mailbox, draft, replaces); },
    async discardDraft(workspace, mailbox, id) { return (await client(workspace)).discardDraft(mailbox, id); },
  };
}
