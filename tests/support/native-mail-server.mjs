#!/usr/bin/env node
// Lightweight in-memory stand-in for `open-workspace-mail` (`/internal/v1/*`, decision 0105).
// Implements the exact internal HTTP/SSE contract consumed by `nativeClient` / `nativeProvider` so
// unit, API, and browser E2E tests exercise the real native mail adapter without compiling Rust.
//
// Environment variables:
//   PORT                            TCP port on 127.0.0.1 (default: 0)
//   NATIVE_MAIL_SECRET              Expected Bearer secret (default: "stand-in-secret")
//   NATIVE_MAIL_SEED                "1" seeds openworkspace.test with alice & bob + DKIM keypair
//   NATIVE_MAIL_SLOW_SUBMISSION_MS  Delays the first /send response after delivering (tests timeout/retry)
//   NATIVE_MAIL_STATE_FILE          Optional JSON snapshot path to persist state across restarts
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const secret = process.env.NATIVE_MAIL_SECRET ?? "stand-in-secret";
const stateFile = process.env.NATIVE_MAIL_STATE_FILE || undefined;
const slowMs = Number(process.env.NATIVE_MAIL_SLOW_SUBMISSION_MS ?? "0") || 0;
let slowedOnce = false;

/** @type {{ next: number; domains: any[]; mailboxes: any[]; folders: any[]; messages: any[]; blobs: Record<string, { bytesBase64: string; contentType: string; filename: string }>; deliveries: any[]; seededWorkspaces?: string[] }} */
let state = {
  next: 1,
  domains: [],
  mailboxes: [],
  folders: [],
  messages: [],
  blobs: {},
  deliveries: [],
  seededWorkspaces: [],
};

if (stateFile && existsSync(stateFile)) {
  state = JSON.parse(readFileSync(stateFile, "utf8"));
}
const save = () => { if (stateFile) writeFileSync(stateFile, JSON.stringify(state)); };
const nextId = (prefix) => `${prefix}-${(state.next++).toString(36)}`;
const bareId = (v) => String(v ?? "").trim().replace(/^<|>$/g, "");
const domainOf = (addr) => addr.slice(addr.lastIndexOf("@") + 1).toLowerCase();

/** @type {Map<string, Set<import("node:http").ServerResponse>>} */
const sseClients = new Map();

function broadcast(mailboxId, event, payload) {
  const set = sseClients.get(mailboxId);
  if (!set?.size) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try { res.write(frame); } catch { set.delete(res); }
  }
}

function makeDkimKey() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const raw = der.subarray(der.length - 32);
  return {
    dkimSelector: "ow2026",
    dkimAlg: "ed25519",
    dkimPublicKey: `v=DKIM1; k=ed25519; p=${raw.toString("base64")}`,
  };
}

function ensureDomain(workspaceId, domainName) {
  const normalized = domainName.trim().toLowerCase();
  let dom = state.domains.find((d) => d.workspaceId === workspaceId && d.domain === normalized);
  if (dom) return dom;
  dom = {
    id: nextId("dom"),
    workspaceId,
    domain: normalized,
    verified: true,
    ...makeDkimKey(),
    outboundMode: "direct",
  };
  state.domains.push(dom);
  save();
  return dom;
}

const STANDARD_FOLDERS = [
  { role: "inbox", name: "INBOX" },
  { role: "sent", name: "Sent" },
  { role: "drafts", name: "Drafts" },
  { role: "archive", name: "Archive" },
  { role: "spam", name: "Spam" },
  { role: "trash", name: "Trash" },
];

function ensureStandardFolders(mailbox) {
  const result = [];
  for (const spec of STANDARD_FOLDERS) {
    let f = state.folders.find((item) => item.mailboxId === mailbox.id && item.role === spec.role);
    if (!f) {
      f = {
        id: nextId("fld"),
        workspaceId: mailbox.workspaceId,
        mailboxId: mailbox.id,
        name: spec.name,
        role: spec.role,
        parentId: null,
        uidValidity: 1,
        nextUid: 1,
      };
      state.folders.push(f);
    }
    result.push(f);
  }
  return result;
}

function folderByRole(mailboxId, role) {
  return state.folders.find((f) => f.mailboxId === mailboxId && f.role === role);
}

function ensureCustomFolder(mailbox, name) {
  const trimmed = name.trim();
  let f = state.folders.find((item) => item.mailboxId === mailbox.id && !item.role && item.name.toLowerCase() === trimmed.toLowerCase());
  if (!f) {
    f = {
      id: nextId("lbl"),
      workspaceId: mailbox.workspaceId,
      mailboxId: mailbox.id,
      name: trimmed,
      role: null,
      parentId: null,
      uidValidity: 1,
      nextUid: 1,
    };
    state.folders.push(f);
  }
  return f;
}

function createMailbox(workspaceId, domainId, address, kind = "personal", displayName = "") {
  const normalized = address.trim().toLowerCase();
  let mbx = state.mailboxes.find((m) => m.workspaceId === workspaceId && m.address === normalized && m.status === "active");
  if (mbx) return mbx;
  mbx = {
    id: nextId("mbx"),
    workspaceId,
    domainId,
    address: normalized,
    kind,
    status: "active",
    displayName: displayName || normalized.split("@")[0],
    textSignature: "",
    signatureVersion: 0,
    vacation: { enabled: false, subject: "", textBody: "", startAt: null, endAt: null, version: 0 },
    aliases: [],
    retainedReaders: [],
    version: 1,
    modseq: 1,
  };
  state.mailboxes.push(mbx);
  ensureStandardFolders(mbx);
  save();
  return mbx;
}

function findMailboxByAddress(workspaceId, address) {
  const wanted = address.trim().toLowerCase();
  return state.mailboxes.find(
    (m) => m.workspaceId === workspaceId && m.status === "active" && (m.address === wanted || (m.aliases ?? []).includes(wanted)),
  );
}

function storeBlob(bytes, contentType = "application/octet-stream", filename = "blob.bin") {
  const buf = Buffer.from(bytes);
  const hash = createHash("sha256").update(buf).digest("hex");
  const blobId = `sha256:${hash}`;
  if (!state.blobs[blobId]) {
    state.blobs[blobId] = { bytesBase64: buf.toString("base64"), contentType, filename };
  }
  return { blobId, size: buf.byteLength, contentType };
}

function getBlob(blobId) {
  const entry = state.blobs[blobId];
  if (!entry) return undefined;
  return { bytes: Buffer.from(entry.bytesBase64, "base64"), contentType: entry.contentType, filename: entry.filename };
}

function parseAddressHeader(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(.*)<([^<>]+)>\s*$/.exec(part);
      if (m) {
        const name = m[1].trim().replace(/^"|"$/g, "");
        return { email: m[2].trim().toLowerCase(), ...(name ? { name } : {}) };
      }
      return { email: part.replace(/^<|>$/g, "").trim().toLowerCase() };
    });
}

function decodeQuotedPrintable(input) {
  const joined = input.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodeRfc2047(text) {
  return String(text ?? "").replace(/=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g, (_m, _cs, enc, data) => {
    try {
      if (enc.toLowerCase() === "b") return Buffer.from(data, "base64").toString("utf8");
      return decodeQuotedPrintable(data.replaceAll("_", " ")).toString("utf8");
    } catch { return data; }
  });
}

function parseHeadersAndBody(rawStr) {
  const sepIdx = rawStr.indexOf("\r\n\r\n");
  const lfIdx = rawStr.indexOf("\n\n");
  let headerBlock = "";
  let body = "";
  if (sepIdx >= 0 && (lfIdx < 0 || sepIdx < lfIdx)) {
    headerBlock = rawStr.slice(0, sepIdx);
    body = rawStr.slice(sepIdx + 4);
  } else if (lfIdx >= 0) {
    headerBlock = rawStr.slice(0, lfIdx);
    body = rawStr.slice(lfIdx + 2);
  } else {
    headerBlock = rawStr;
  }
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  /** @type {Record<string, string[]>} */
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const k = line.slice(0, colon).trim().toLowerCase();
    const v = line.slice(colon + 1).trim();
    (headers[k] ??= []).push(v);
  }
  return { headers, body };
}

function decodePartBody(body, transferEncoding) {
  const enc = (transferEncoding ?? "").trim().toLowerCase();
  if (enc === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64");
  if (enc === "quoted-printable") return decodeQuotedPrintable(body);
  return Buffer.from(body, "utf8");
}

function extractMimeParts(headers, body, out) {
  if (headers["content-language"]?.length) {
    for (const v of headers["content-language"]) {
      for (const lang of v.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (!out.languages.includes(lang)) out.languages.push(lang);
      }
    }
  }
  const ct = headers["content-type"]?.[0] ?? "text/plain; charset=utf-8";
  const ctLower = ct.toLowerCase();
  const boundaryMatch = /boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(ct);
  if (ctLower.startsWith("multipart/") && boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2];
    const delim = `--${boundary}`;
    const segments = body.split(delim).slice(1);
    for (const seg of segments) {
      if (seg.startsWith("--")) break;
      const trimmed = seg.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      const parsed = parseHeadersAndBody(trimmed);
      extractMimeParts(parsed.headers, parsed.body, out);
    }
    return;
  }
  const bytes = decodePartBody(body, headers["content-transfer-encoding"]?.[0]);
  const disp = headers["content-disposition"]?.[0] ?? "";
  const dispLower = disp.toLowerCase();
  const filenameMatch = /filename\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(disp) || /name\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(ct);
  const filename = filenameMatch ? decodeRfc2047(filenameMatch[1] ?? filenameMatch[2]) : undefined;
  const mimeType = ct.split(";")[0].trim().toLowerCase() || "application/octet-stream";
  const cid = headers["content-id"]?.[0]?.replace(/^<|>$/g, "").trim();

  if (dispLower.startsWith("attachment") || (filename && !mimeType.startsWith("text/plain") && !mimeType.startsWith("text/html")) || (cid && !mimeType.startsWith("text/"))) {
    const inline = dispLower.startsWith("inline") || Boolean(cid && !dispLower.startsWith("attachment"));
    const name = filename || (cid ? `${cid}` : "attachment.bin");
    const stored = storeBlob(bytes, mimeType, name);
    out.attachments.push({ blobId: stored.blobId, name, type: mimeType, size: stored.size, ...(cid ? { cid } : {}), ...(inline ? { inline: true } : {}) });
    return;
  }
  if (mimeType === "text/plain" && !out.text) {
    out.text = bytes.toString("utf8");
  } else if (mimeType === "text/html" && !out.html) {
    out.html = bytes.toString("utf8");
  } else if (mimeType === "text/calendar") {
    const stored = storeBlob(bytes, ct, filename || "invite.ics");
    out.attachments.push({ blobId: stored.blobId, name: filename || "invite.ics", type: "text/calendar", size: stored.size });
  } else if (!out.text) {
    out.text = bytes.toString("utf8");
  }
}

function parseDateWithOffset(rawDate) {
  if (!rawDate) return { sentAt: undefined, sentOffset: undefined };
  const ms = Date.parse(rawDate);
  const offsetMatch = /([+-]\d{2}):?(\d{2})\s*(?:\([^)]*\))?\s*$/.exec(rawDate.trim());
  const sentOffset = offsetMatch ? `${offsetMatch[1]}:${offsetMatch[2]}` : (/\b(?:GMT|UTC)\b/i.test(rawDate) ? "+00:00" : undefined);
  return { sentAt: Number.isFinite(ms) ? ms : undefined, sentOffset };
}

function parseRawRfc5322(rawBytes) {
  const rawStr = Buffer.from(rawBytes).toString("utf8");
  const { headers, body } = parseHeadersAndBody(rawStr);
  const out = { text: "", html: undefined, attachments: [], languages: [] };
  extractMimeParts(headers, body, out);
  const from = parseAddressHeader(headers["from"]?.[0]);
  const to = parseAddressHeader(headers["to"]?.[0]);
  const cc = parseAddressHeader(headers["cc"]?.[0]);
  const bcc = parseAddressHeader(headers["bcc"]?.[0]);
  const replyTo = parseAddressHeader(headers["reply-to"]?.[0]);
  const subject = decodeRfc2047(headers["subject"]?.[0] ?? "");
  const messageId = bareId(headers["message-id"]?.[0] ?? `${randomUUID()}@openworkspace.test`);
  const inReplyTo = (headers["in-reply-to"] ?? []).flatMap((v) => v.match(/<[^>]+>/g) ?? [v]).map(bareId).filter(Boolean);
  const references = (headers["references"] ?? []).flatMap((v) => v.match(/<[^>]+>/g) ?? v.split(/\s+/)).map(bareId).filter(Boolean);
  const { sentAt, sentOffset } = parseDateWithOffset(headers["date"]?.[0]);
  const languages = out.languages;
  const aiGenerated = /^(1|true|yes)$/i.test(headers["x-open-workspace-ai-generated"]?.[0] ?? "");
  const fileLinks = headers["x-open-workspace-file-links"]?.[0]?.trim() || undefined;
  const bodyText = out.text || (out.html ? out.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "");
  return {
    from, to, cc, bcc, replyTo, subject, messageId, inReplyTo, references,
    bodyText, bodyHtml: out.html, attachments: out.attachments, sentAt, sentOffset,
    languages: languages.length ? languages : undefined, aiGenerated,
    ...(fileLinks ? { fileLinks } : {}),
  };
}

function buildRfc5322FromPayload(input) {
  const crlf = "\r\n";
  const b64 = (buf) => (Buffer.from(buf).toString("base64").match(/.{1,76}/g) ?? [""]).join(crlf);
  const dateStr = new Date().toUTCString().replace("GMT", "+0000");
  const extra = [];
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(k)) continue;
    extra.push(`${k}: ${String(v).replace(/[\r\n\u0000]/g, " ").trim()}`);
  }
  if (input.aiGenerated) extra.push("X-Open-Workspace-AI-Generated: true");
  if (input.autoSubmitted) extra.push(`Auto-Submitted: ${input.autoSubmitted}`);
  if (input.language) extra.push(`Content-Language: ${input.language}`);
  const fromHeader = typeof input.from === "string"
    ? input.from
    : (input.from.name ? `${input.from.name} <${input.from.email}>` : input.from.email);
  const toList = Array.isArray(input.to) ? input.to : [input.to];
  const headers = [
    `From: ${fromHeader}`,
    `To: ${toList.join(", ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    `Subject: ${String(input.subject ?? "").replace(/[\r\n\u0000]/g, " ")}`,
    `Date: ${dateStr}`,
    `Message-ID: <${bareId(input.messageId || `${randomUUID()}@openworkspace.test`)}>`,
    ...(input.inReplyTo ? [`In-Reply-To: <${bareId(input.inReplyTo)}>`] : []),
    ...(input.references?.length ? [`References: ${input.references.map((r) => `<${bareId(r)}>`).join(" ")}`] : []),
    ...extra,
    "MIME-Version: 1.0",
  ];
  const hasAtt = (input.attachments?.length ?? 0) > 0 || Boolean(input.calendar);
  if (!input.html && !hasAtt) {
    return Buffer.from([...headers, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(input.text ?? "", "utf8")), ""].join(crlf));
  }
  const mix = `ow-mix-${randomUUID().slice(0, 8)}`;
  const alt = `ow-alt-${randomUUID().slice(0, 8)}`;
  const parts = [];
  if (input.html) {
    parts.push([
      `Content-Type: multipart/alternative; boundary="${alt}"`, "",
      `--${alt}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(input.text ?? "", "utf8")),
      `--${alt}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(input.html, "utf8")),
      `--${alt}--`,
    ].join(crlf));
  } else {
    parts.push(["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(input.text ?? "", "utf8"))].join(crlf));
  }
  if (input.calendar) {
    parts.push([
      `Content-Type: text/calendar; charset=UTF-8; method=${input.calendar.method}`,
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="invite.ics"',
      "",
      b64(Buffer.from(input.calendar.content, "utf8")),
    ].join(crlf));
  }
  for (const att of input.attachments ?? []) {
    const blob = getBlob(att.blobId);
    const bytes = blob?.bytes ?? Buffer.alloc(0);
    const disp = att.inline ? "inline" : "attachment";
    parts.push([
      `Content-Type: ${att.type || "application/octet-stream"}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: ${disp}; filename="${String(att.name || "file").replace(/[\r\n"\\]/g, "_")}"`,
      ...(att.cid ? [`Content-ID: <${bareId(att.cid)}>`] : []),
      "",
      b64(bytes),
    ].join(crlf));
  }
  return Buffer.from([
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mix}"`,
    "",
    ...parts.map((p) => `--${mix}${crlf}${p}`),
    `--${mix}--`,
    "",
  ].join(crlf));
}

function resolveThreadId(mailboxId, inReplyTo, references, subject) {
  const refs = new Set([...(inReplyTo ?? []), ...(references ?? [])].map(bareId).filter(Boolean));
  if (refs.size) {
    const match = state.messages.find(
      (m) => m.mailboxId === mailboxId && (refs.has(bareId(m.messageId)) || m.references.some((r) => refs.has(bareId(r)))),
    );
    if (match) return match.threadId;
  }
  return nextId("thr");
}

function insertMessage(mailbox, folderIds, rawBytes, parsed, options = {}) {
  const storedRaw = storeBlob(rawBytes, "message/rfc822", "message.eml");
  const threadId = options.threadId ?? resolveThreadId(mailbox.id, parsed.inReplyTo, parsed.references, parsed.subject);
  const receivedAt = options.receivedAt ?? Date.now();
  const preview = (parsed.bodyText ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const nonInlineAtts = (parsed.attachments ?? []).filter((a) => !a.inline);
  const msg = {
    id: nextId("msg"),
    workspaceId: mailbox.workspaceId,
    mailboxId: mailbox.id,
    threadId,
    messageId: parsed.messageId || `${randomUUID()}@${domainOf(mailbox.address)}`,
    folderIds: [...new Set(folderIds)],
    from: parsed.from ?? [],
    to: parsed.to ?? [],
    cc: parsed.cc ?? [],
    bcc: parsed.bcc ?? [],
    replyTo: parsed.replyTo ?? [],
    inReplyTo: parsed.inReplyTo ?? [],
    references: parsed.references ?? [],
    subject: parsed.subject ?? "",
    preview,
    bodyText: parsed.bodyText ?? "",
    ...(parsed.bodyHtml ? { bodyHtml: parsed.bodyHtml } : {}),
    receivedAt,
    ...(parsed.sentAt !== undefined ? { sentAt: parsed.sentAt } : {}),
    ...(parsed.sentOffset ? { sentOffset: parsed.sentOffset } : {}),
    ...(parsed.languages?.length ? { languages: parsed.languages } : {}),
    ...(parsed.fileLinks ? { fileLinks: parsed.fileLinks } : {}),
    hasAttachment: nonInlineAtts.length > 0,
    attachments: parsed.attachments ?? [],
    isSeen: Boolean(options.isSeen),
    isFlagged: Boolean(options.isFlagged),
    isDraft: Boolean(options.isDraft),
    isAnswered: Boolean(options.isAnswered),
    aiGenerated: Boolean(parsed.aiGenerated || options.aiGenerated),
    rawBlobId: storedRaw.blobId,
    rawSize: storedRaw.size,
    modseq: ++mailbox.modseq,
    ...(options.sendId ? { sendId: options.sendId } : {}),
    ...(options.welcomeId ? { welcomeId: options.welcomeId } : {}),
  };
  state.messages.push(msg);
  save();
  broadcast(mailbox.id, "arrived", { mailboxId: mailbox.id, messageId: msg.id, modseq: msg.modseq });
  return msg;
}

function labelsOf(msg) {
  return msg.folderIds
    .map((fid) => state.folders.find((f) => f.id === fid))
    .filter((f) => f && !f.role)
    .map((f) => f.id);
}

function toMessageDetail(msg) {
  return {
    id: msg.id,
    threadId: msg.threadId,
    messageId: msg.messageId,
    mailboxId: msg.mailboxId,
    folderIds: msg.folderIds,
    labels: labelsOf(msg),
    from: msg.from,
    to: msg.to,
    cc: msg.cc,
    bcc: msg.bcc,
    replyTo: msg.replyTo,
    inReplyTo: msg.inReplyTo,
    references: msg.references,
    subject: msg.subject,
    preview: msg.preview,
    bodyText: msg.bodyText,
    ...(msg.bodyHtml ? { bodyHtml: msg.bodyHtml } : {}),
    receivedAt: msg.receivedAt,
    ...(msg.sentAt !== undefined ? { sentAt: msg.sentAt } : {}),
    ...(msg.sentOffset ? { sentOffset: msg.sentOffset } : {}),
    ...(msg.languages?.length ? { languages: msg.languages } : {}),
    hasAttachment: msg.hasAttachment,
    attachments: msg.attachments,
    isSeen: msg.isSeen,
    isFlagged: msg.isFlagged,
    isDraft: msg.isDraft,
    isAnswered: msg.isAnswered,
    aiGenerated: msg.aiGenerated,
    rawSize: msg.rawSize,
    modseq: msg.modseq,
  };
}

function toSummary(msg) {
  return {
    id: msg.id,
    messageId: msg.messageId,
    threadId: msg.threadId,
    from: msg.from[0]?.email ?? "",
    to: msg.to.map((a) => a.email),
    subject: msg.subject,
    receivedAt: msg.receivedAt,
    ...(msg.sentAt !== undefined ? { sent: { at: msg.sentAt, ...(msg.sentOffset ? { offset: msg.sentOffset } : {}) } } : {}),
    preview: msg.preview,
    unread: !msg.isSeen,
    starred: msg.isFlagged,
    hasAttachment: msg.hasAttachment,
    attachments: msg.attachments.filter((a) => !a.inline),
    labels: labelsOf(msg),
  };
}

function folderCounts(mailboxId) {
  return state.folders
    .filter((f) => f.mailboxId === mailboxId)
    .map((f) => {
      const msgs = state.messages.filter((m) => m.mailboxId === mailboxId && m.folderIds.includes(f.id));
      return {
        ...f,
        totalCount: msgs.length,
        unreadCount: msgs.filter((m) => !m.isSeen).length,
      };
    });
}

function deliverToRecipients(workspaceId, senderAddr, recipients, rawBytes, parsed, sendId, envId) {
  const outcomes = [];
  const deliveryRecords = [];
  const now = Date.now();
  for (const rawTo of recipients) {
    const addr = rawTo.trim().toLowerCase();
    const local = addr.split("@")[0];
    const dom = domainOf(addr);
    const knownDomain = state.domains.find((d) => d.workspaceId === workspaceId && d.domain === dom);
    if (!knownDomain) {
      outcomes.push({ address: addr, state: "refused", status: "bounced", reply: "550 5.1.1 Relay access denied" });
      deliveryRecords.push({ recipient: addr, status: "bounced", reason: "550 5.1.1 Relay access denied" });
      continue;
    }
    if (local.startsWith("defer")) {
      outcomes.push({ address: addr, state: "accepted", status: "retrying", reply: "451 4.4.1 Temporary failure" });
      deliveryRecords.push({
        recipient: addr,
        status: "retrying",
        reason: "451 4.4.1 Temporary failure",
        tries: 2,
        nextAt: now + 300_000,
        queue: `q-${sendId.slice(0, 8)}`,
        host: "mx.openworkspace.test",
      });
      continue;
    }
    if (local.startsWith("expire")) {
      outcomes.push({ address: addr, state: "accepted", status: "queued", reply: "250 2.0.0 Queued" });
      deliveryRecords.push({
        recipient: addr,
        status: "bounced",
        reason: "550 5.4.7 Delivery time expired",
        tries: 5,
        queue: `q-${sendId.slice(0, 8)}`,
        host: "mx.openworkspace.test",
      });
      continue;
    }
    const target = findMailboxByAddress(workspaceId, addr);
    if (target) {
      const inbox = folderByRole(target.id, "inbox");
      insertMessage(target, inbox ? [inbox.id] : [], rawBytes, parsed, { isSeen: false });
      outcomes.push({ address: addr, state: "accepted", status: "delivered", reply: "250 2.0.0 Delivered" });
      deliveryRecords.push({ recipient: addr, status: "delivered" });
    } else {
      outcomes.push({ address: addr, state: "refused", status: "bounced", reply: "550 5.1.1 Recipient address rejected" });
      deliveryRecords.push({ recipient: addr, status: "bounced", reason: "550 5.1.1 Recipient address rejected" });
    }
  }
  const accepted = outcomes.filter((o) => o.state === "accepted").length;
  const outState = accepted === outcomes.length && outcomes.length > 0 ? "submitted" : accepted > 0 ? "partial" : "refused";
  const record = { workspaceId, sendId, envId, from: senderAddr, state: outState, recipients: deliveryRecords, outcomes, createdAt: now };
  state.deliveries.push(record);
  save();
  return { state: outState, outcomes };
}

const seedEnabled = /^(1|true)$/i.test(process.env.NATIVE_MAIL_SEED ?? "");
function ensureSeeded(ws) {
  if (!seedEnabled || !ws) return;
  if (!state.seededWorkspaces) state.seededWorkspaces = [];
  if (state.seededWorkspaces.includes(ws)) return;
  state.seededWorkspaces.push(ws);
  if (!state.domains.some((d) => d.workspaceId === ws && d.domain === "openworkspace.test")) {
    const dom = ensureDomain(ws, "openworkspace.test");
    createMailbox(ws, dom.id, "alice@openworkspace.test", "personal", "Alice");
    createMailbox(ws, dom.id, "bob@openworkspace.test", "personal", "Bob");
  }
}

if (seedEnabled && state.domains.length === 0) {
  ensureSeeded("default");
}

function sendJson(res, status, data) {
  const body = data === undefined ? "" : JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { code, message });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    const auth = req.headers.authorization ?? "";
    if (secret && auth !== `Bearer ${secret}`) {
      sendError(res, 401, "unauthenticated", "Invalid internal bearer secret.");
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    const workspaceId = String(req.headers["x-workspace-id"] ?? url.searchParams.get("workspaceId") ?? "default");
    ensureSeeded(workspaceId);
    const queryWs = url.searchParams.get("workspaceId");
    if (queryWs) ensureSeeded(queryWs);

    if (method === "GET" && pathname === "/internal/v1/healthz") {
      sendJson(res, 200, { ok: true, mode: "standalone", db: "memory", storage: "memory", bus: "memory", schemaVersion: 845 });
      return;
    }

    // Domains
    if (pathname === "/internal/v1/domains") {
      if (method === "GET") {
        const ws = url.searchParams.get("workspaceId") ?? workspaceId;
        sendJson(res, 200, { domains: state.domains.filter((d) => d.workspaceId === ws) });
        return;
      }
      if (method === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const dom = ensureDomain(body.workspaceId ?? workspaceId, body.domain);
        sendJson(res, 201, dom);
        return;
      }
    }
    const dkimMatch = /^\/internal\/v1\/domains\/([^/]+)\/dkim$/.exec(pathname);
    if (method === "GET" && dkimMatch) {
      const ws = url.searchParams.get("workspaceId") ?? workspaceId;
      const domName = decodeURIComponent(dkimMatch[1]).toLowerCase();
      const dom = state.domains.find((d) => d.workspaceId === ws && d.domain === domName);
      if (!dom) { sendError(res, 404, "not_found", `Domain ${domName} not found.`); return; }
      sendJson(res, 200, { records: [{ selector: dom.dkimSelector, value: dom.dkimPublicKey }] });
      return;
    }

    // Blobs upload
    if (method === "POST" && pathname === "/internal/v1/blobs") {
      const buf = await readBody(req);
      const ct = String(req.headers["x-content-type"] ?? req.headers["content-type"] ?? "application/octet-stream");
      const filename = decodeURIComponent(String(req.headers["x-filename"] ?? "attachment"));
      const stored = storeBlob(buf, ct, filename);
      save();
      sendJson(res, 201, stored);
      return;
    }

    // Delivery status
    if (method === "GET" && pathname === "/internal/v1/delivery") {
      const ws = url.searchParams.get("workspaceId") ?? workspaceId;
      const sendId = url.searchParams.get("sendId");
      const items = state.deliveries.filter((d) => d.workspaceId === ws && (!sendId || d.sendId === sendId || d.envId === sendId));
      sendJson(res, 200, { items });
      return;
    }

    // Inbound receive
    if (method === "POST" && pathname === "/internal/v1/inbound/receive") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      const ws = body.workspaceId ?? workspaceId;
      const mbx = findMailboxByAddress(ws, body.address);
      if (!mbx) { sendError(res, 404, "not_found", `Mailbox ${body.address} not found.`); return; }
      const raw = Buffer.from(body.rawBase64, "base64");
      const parsed = parseRawRfc5322(raw);
      const inbox = folderByRole(mbx.id, "inbox");
      const msg = insertMessage(mbx, inbox ? [inbox.id] : [], raw, parsed, { isSeen: false });
      sendJson(res, 200, { status: "accepted", messageId: msg.id });
      return;
    }

    // Outbound send (workspace system mail / bookings / invitations)
    if (method === "POST" && pathname === "/internal/v1/outbound/send") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      const ws = body.workspaceId ?? workspaceId;
      const sendId = body.sendId || randomUUID();
      const messageId = `${sendId}@${domainOf(body.from.email)}`;
      const raw = buildRfc5322FromPayload({ ...body, messageId });
      const parsed = parseRawRfc5322(raw);
      const { state: outState, outcomes } = deliverToRecipients(ws, body.from.email, [body.to], raw, parsed, sendId, sendId);
      sendJson(res, 200, { send: sendId, messageId, submission: sendId, envId: sendId, state: outState, recipients: outcomes });
      return;
    }

    // Mailboxes collection
    if (pathname === "/internal/v1/mailboxes") {
      if (method === "GET") {
        const ws = url.searchParams.get("workspaceId") ?? workspaceId;
        const addr = url.searchParams.get("address")?.toLowerCase();
        const kind = url.searchParams.get("kind");
        const list = state.mailboxes.filter(
          (m) => m.workspaceId === ws && (!addr || m.address === addr) && (!kind || m.kind === kind),
        );
        sendJson(res, 200, { mailboxes: list });
        return;
      }
      if (method === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const ws = body.workspaceId ?? workspaceId;
        const dom = state.domains.find((d) => d.id === body.domainId) ?? ensureDomain(ws, domainOf(body.address));
        const mbx = createMailbox(ws, dom.id, body.address, body.kind ?? "personal", body.displayName ?? "");
        sendJson(res, 201, mbx);
        return;
      }
    }

    // Mailbox-scoped routes: /internal/v1/mailboxes/:mailboxId/...
    const mbxMatch = /^\/internal\/v1\/mailboxes\/([^/]+)(\/.*)?$/.exec(pathname);
    if (mbxMatch) {
      const mailboxId = decodeURIComponent(mbxMatch[1]);
      const rest = mbxMatch[2] ?? "";
      const mbx = state.mailboxes.find((m) => m.id === mailboxId);
      if (!mbx) { sendError(res, 404, "not_found", `Mailbox ${mailboxId} not found.`); return; }

      if (method === "DELETE" && rest === "") {
        mbx.status = "disabled";
        save();
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (method === "PUT" && rest === "/aliases") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const alias = String(body.alias ?? "").trim().toLowerCase();
        mbx.aliases = (mbx.aliases ?? []).filter((a) => a !== alias);
        if (body.present) mbx.aliases.push(alias);
        save();
        sendJson(res, 200, { aliases: mbx.aliases });
        return;
      }

      if (method === "POST" && rest === "/retain") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        mbx.status = "retained";
        const via = String(body.via ?? "").trim().toLowerCase();
        if (via && !(mbx.retainedReaders ?? []).includes(via)) (mbx.retainedReaders ??= []).push(via);
        save();
        sendJson(res, 200, { mailboxId: mbx.id, status: mbx.status, readers: mbx.retainedReaders });
        return;
      }

      if (method === "GET" && rest === "/retained-access") {
        const via = (url.searchParams.get("via") ?? "").trim().toLowerCase();
        const readable = mbx.status === "retained" && (!mbx.retainedReaders?.length || mbx.retainedReaders.includes(via));
        sendJson(res, 200, { mailboxId: mbx.id, address: mbx.address, status: mbx.status, readable });
        return;
      }

      if (rest === "/signature") {
        if (method === "GET") {
          sendJson(res, 200, { state: String(mbx.signatureVersion ?? 0), text: mbx.textSignature ?? "" });
          return;
        }
        if (method === "PUT") {
          const body = JSON.parse((await readBody(req)).toString("utf8"));
          const current = String(mbx.signatureVersion ?? 0);
          if (String(body.expectedState ?? "") !== current) {
            sendError(res, 409, "conflict", "Signature changed. Read the current signature and try again.");
            return;
          }
          mbx.textSignature = String(body.text ?? "");
          mbx.signatureVersion = (mbx.signatureVersion ?? 0) + 1;
          save();
          sendJson(res, 200, { state: String(mbx.signatureVersion), text: mbx.textSignature });
          return;
        }
      }

      if (rest === "/vacation") {
        if (method === "GET") {
          sendJson(res, 200, mbx.vacation);
          return;
        }
        if (method === "PUT") {
          const body = JSON.parse((await readBody(req)).toString("utf8"));
          if (Number(body.expectedVersion) !== mbx.vacation.version) {
            sendError(res, 409, "conflict", "Vacation settings changed. Read the current settings and try again.");
            return;
          }
          mbx.vacation = {
            enabled: Boolean(body.enabled),
            subject: body.subject !== undefined ? String(body.subject) : mbx.vacation.subject,
            textBody: body.textBody !== undefined ? String(body.textBody) : mbx.vacation.textBody,
            startAt: body.startAt !== undefined ? body.startAt : mbx.vacation.startAt,
            endAt: body.endAt !== undefined ? body.endAt : mbx.vacation.endAt,
            version: mbx.vacation.version + 1,
          };
          save();
          sendJson(res, 200, mbx.vacation);
          return;
        }
      }

      if (method === "GET" && rest === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        let set = sseClients.get(mailboxId);
        if (!set) { set = new Set(); sseClients.set(mailboxId, set); }
        set.add(res);
        req.on("close", () => { set?.delete(res); });
        return;
      }

      if (method === "GET" && rest === "/folders") {
        sendJson(res, 200, { folders: folderCounts(mailboxId) });
        return;
      }

      if (method === "POST" && rest === "/labels") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const name = String(body.name ?? "").trim();
        if (!name) { sendError(res, 400, "invalid_input", "Label name is required."); return; }
        const dup = state.folders.find((f) => f.mailboxId === mailboxId && !f.role && f.name.toLowerCase() === name.toLowerCase());
        if (dup) { sendError(res, 409, "conflict", `Label ${name} already exists.`); return; }
        const lbl = ensureCustomFolder(mbx, name);
        save();
        sendJson(res, 201, { ...lbl, totalCount: 0, unreadCount: 0 });
        return;
      }

      const labelMatch = /^\/labels\/([^/]+)$/.exec(rest);
      if (labelMatch) {
        const labelId = decodeURIComponent(labelMatch[1]);
        const lbl = state.folders.find((f) => f.mailboxId === mailboxId && f.id === labelId && !f.role);
        if (!lbl) { sendError(res, 404, "not_found", `Label ${labelId} not found.`); return; }
        if (method === "PATCH") {
          const body = JSON.parse((await readBody(req)).toString("utf8"));
          const name = String(body.name ?? "").trim();
          if (!name) { sendError(res, 400, "invalid_input", "Label name is required."); return; }
          lbl.name = name;
          save();
          const counts = folderCounts(mailboxId).find((f) => f.id === labelId);
          sendJson(res, 200, counts ?? { ...lbl, totalCount: 0, unreadCount: 0 });
          return;
        }
        if (method === "DELETE") {
          state.folders = state.folders.filter((f) => f.id !== labelId);
          for (const m of state.messages) {
            if (m.mailboxId === mailboxId) m.folderIds = m.folderIds.filter((id) => id !== labelId);
          }
          save();
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (method === "POST" && rest === "/search/details") {
        const { messageIds } = JSON.parse((await readBody(req)).toString("utf8"));
        if (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > 20) {
          sendError(res, 400, "invalid_input", "Specify between one and twenty message IDs.");
          return;
        }
        const roles = new Map(state.folders.filter(f => f.mailboxId === mailboxId).map(f => [f.id, f.role]));
        const messages = [];
        for (const row of state.messages) {
          if (mbx.workspaceId !== workspaceId || row.mailboxId !== mailboxId || !messageIds.includes(row.id)) continue;
          const folders = row.folderIds.map(id => roles.get(id));
          if (folders.some(role => ["trash", "spam", "junk"].includes(role))) continue;
          const sent = folders.includes("sent");
          messages.push({ id: row.id, subject: row.subject, text: row.bodyText, html: row.bodyHtml,
            from: row.from[0]?.email ?? "", to: row.to.map(a => a.email), cc: row.cc.map(a => a.email),
            bcc: sent ? row.bcc.map(a => a.email) : [], folders: sent ? ["sent"] : [], receivedAt: row.receivedAt });
        }
        sendJson(res, 200, messages);
        return;
      }

      if (method === "GET" && rest === "/search") {
        const folder = url.searchParams.get("folder");
        const label = url.searchParams.get("label");
        const fromQ = url.searchParams.get("from")?.toLowerCase();
        const toQ = url.searchParams.get("to")?.toLowerCase();
        const subjectQ = url.searchParams.get("subject")?.toLowerCase();
        const bodyQ = url.searchParams.get("body")?.toLowerCase();
        const textQ = url.searchParams.get("text")?.toLowerCase();
        const after = url.searchParams.has("after") ? Number(url.searchParams.get("after")) : undefined;
        const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
        const hasAttachment = url.searchParams.has("hasAttachment") ? url.searchParams.get("hasAttachment") === "true" : undefined;
        const limit = Math.max(1, Number(url.searchParams.get("limit") ?? "50"));
        const position = Math.max(0, Number(url.searchParams.get("position") ?? "0"));

        const spamId = folderByRole(mailboxId, "spam")?.id;
        const trashId = folderByRole(mailboxId, "trash")?.id;
        const targetFolderId = folder && folder !== "all" ? folderByRole(mailboxId, folder)?.id : undefined;

        const filtered = state.messages
          .filter((m) => {
            if (m.mailboxId !== mailboxId) return false;
            if (label) {
              if (!m.folderIds.includes(label)) return false;
              if ((spamId && m.folderIds.includes(spamId)) || (trashId && m.folderIds.includes(trashId))) return false;
            } else if (folder === "all") {
              if ((spamId && m.folderIds.includes(spamId)) || (trashId && m.folderIds.includes(trashId))) return false;
            } else if (folder) {
              if (!targetFolderId || !m.folderIds.includes(targetFolderId)) return false;
            }
            if (fromQ && !m.from.some((a) => a.email.toLowerCase().includes(fromQ) || (a.name ?? "").toLowerCase().includes(fromQ))) return false;
            if (toQ && ![...m.to, ...m.cc].some((a) => a.email.toLowerCase().includes(toQ) || (a.name ?? "").toLowerCase().includes(toQ))) return false;
            if (subjectQ && !m.subject.toLowerCase().includes(subjectQ)) return false;
            if (bodyQ && !m.bodyText.toLowerCase().includes(bodyQ)) return false;
            if (textQ) {
              const hay = [m.subject, m.bodyText, ...m.from.map((a) => `${a.name ?? ""} ${a.email}`), ...m.to.map((a) => `${a.name ?? ""} ${a.email}`)].join(" ").toLowerCase();
              if (!hay.includes(textQ)) return false;
            }
            if (after !== undefined && m.receivedAt < after) return false;
            if (before !== undefined && m.receivedAt >= before) return false;
            if (hasAttachment !== undefined && m.hasAttachment !== hasAttachment) return false;
            return true;
          })
          .sort((a, b) => b.receivedAt - a.receivedAt || (b.modseq - a.modseq));

        const pageRows = filtered.slice(position, position + limit);
        const slice = pageRows.map(toSummary);
        const fileLinkHeaders = {};
        for (const row of pageRows) {
          if (row.fileLinks) fileLinkHeaders[row.id] = row.fileLinks;
        }
        sendJson(res, 200, {
          messages: slice,
          total: filtered.length,
          position,
          ...(Object.keys(fileLinkHeaders).length ? { fileLinkHeaders } : {}),
        });
        return;
      }

      const rawMatch = /^\/messages\/([^/]+)\/raw$/.exec(rest);
      if (method === "GET" && rawMatch) {
        const msgId = decodeURIComponent(rawMatch[1]);
        const msg = state.messages.find((m) => m.mailboxId === mailboxId && m.id === msgId);
        if (!msg) { sendError(res, 404, "not_found", `Message ${msgId} not found.`); return; }
        const blob = getBlob(msg.rawBlobId);
        const bytes = blob?.bytes ?? Buffer.alloc(0);
        res.writeHead(200, { "content-type": "message/rfc822", "content-length": bytes.byteLength });
        res.end(bytes);
        return;
      }

      const msgMatch = /^\/messages\/([^/]+)$/.exec(rest);
      if (method === "GET" && msgMatch) {
        const msgId = decodeURIComponent(msgMatch[1]);
        const msg = state.messages.find((m) => m.mailboxId === mailboxId && m.id === msgId);
        if (!msg) { sendError(res, 404, "not_found", `Message ${msgId} not found.`); return; }
        sendJson(res, 200, toMessageDetail(msg));
        return;
      }

      const thrMatch = /^\/threads\/([^/]+)$/.exec(rest);
      if (method === "GET" && thrMatch) {
        const threadId = decodeURIComponent(thrMatch[1]);
        const msgs = state.messages
          .filter((m) => m.mailboxId === mailboxId && m.threadId === threadId)
          .sort((a, b) => a.receivedAt - b.receivedAt || a.modseq - b.modseq);
        if (!msgs.length) { sendError(res, 404, "not_found", `Thread ${threadId} not found.`); return; }
        sendJson(res, 200, { threadId, subject: msgs[0].subject, messages: msgs.map(toMessageDetail) });
        return;
      }

      if (method === "POST" && rest === "/messages/mark") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const ids = new Set(body.messageIds ?? []);
        for (const m of state.messages) {
          if (m.mailboxId === mailboxId && ids.has(m.id)) {
            m.isSeen = Boolean(body.seen);
            m.modseq = ++mbx.modseq;
          }
        }
        save();
        sendJson(res, 200, { updated: ids.size });
        return;
      }

      if (method === "POST" && rest === "/messages/star") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const ids = new Set(body.messageIds ?? []);
        for (const m of state.messages) {
          if (m.mailboxId === mailboxId && ids.has(m.id)) {
            m.isFlagged = Boolean(body.flagged);
            m.modseq = ++mbx.modseq;
          }
        }
        save();
        sendJson(res, 200, { updated: ids.size });
        return;
      }

      if (method === "POST" && rest === "/messages/label") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const ids = new Set(body.messageIds ?? []);
        const add = body.add ?? [];
        const remove = new Set(body.remove ?? []);
        for (const m of state.messages) {
          if (m.mailboxId === mailboxId && ids.has(m.id)) {
            const set = new Set(m.folderIds.filter((fid) => !remove.has(fid)));
            for (const fid of add) set.add(fid);
            m.folderIds = [...set];
            m.modseq = ++mbx.modseq;
          }
        }
        save();
        sendJson(res, 200, { updated: ids.size });
        return;
      }

      if (method === "POST" && rest === "/messages/move") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const ids = new Set(body.messageIds ?? []);
        const role = String(body.toRole ?? "");
        const target = folderByRole(mailboxId, role);
        const roleFolderIds = new Set(state.folders.filter((f) => f.mailboxId === mailboxId && f.role).map((f) => f.id));
        for (const m of state.messages) {
          if (m.mailboxId === mailboxId && ids.has(m.id)) {
            const customLabels = m.folderIds.filter((fid) => !roleFolderIds.has(fid));
            m.folderIds = target ? [target.id, ...customLabels] : customLabels;
            m.modseq = ++mbx.modseq;
          }
        }
        save();
        sendJson(res, 200, { updated: ids.size });
        return;
      }

      const blobMatch = /^\/blobs\/([^/]+)$/.exec(rest);
      if (method === "GET" && blobMatch) {
        const blobId = decodeURIComponent(blobMatch[1]);
        const blob = getBlob(blobId);
        if (!blob) { sendError(res, 404, "not_found", `Blob ${blobId} not found.`); return; }
        res.writeHead(200, { "content-type": blob.contentType, "content-length": blob.bytes.byteLength });
        res.end(blob.bytes);
        return;
      }

      const draftMatch = /^\/drafts(?:\/([^/]+))?$/.exec(rest);
      if (draftMatch) {
        const existingId = draftMatch[1] ? decodeURIComponent(draftMatch[1]) : undefined;
        if (method === "DELETE" && existingId) {
          const found = state.messages.find((m) => m.mailboxId === mailboxId && m.id === existingId);
          if (found && !found.isDraft) {
            sendError(res, 400, "invalid_input", `Message ${existingId} is not a draft.`);
            return;
          }
          state.messages = state.messages.filter((m) => !(m.mailboxId === mailboxId && m.id === existingId && m.isDraft));
          save();
          sendJson(res, 200, { deleted: true });
          return;
        }
        if (method === "PUT") {
          const body = JSON.parse((await readBody(req)).toString("utf8"));
          if (existingId) {
            state.messages = state.messages.filter((m) => !(m.mailboxId === mailboxId && m.id === existingId && m.isDraft));
          }
          const raw = buildRfc5322FromPayload(body);
          const parsed = parseRawRfc5322(raw);
          const drafts = folderByRole(mailboxId, "drafts");
          const msg = insertMessage(mbx, drafts ? [drafts.id] : [], raw, parsed, { isSeen: true, isDraft: true, aiGenerated: body.aiGenerated });
          sendJson(res, 200, { draftId: msg.id, attachments: body.attachments ?? [] });
          return;
        }
      }

      if (method === "POST" && rest === "/import") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const raw = Buffer.from(body.rawBytesBase64, "base64");
        const parsed = parseRawRfc5322(raw);
        let folder;
        if (body.folderRole) folder = folderByRole(mailboxId, body.folderRole);
        else if (body.folderName) folder = ensureCustomFolder(mbx, body.folderName);
        else folder = folderByRole(mailboxId, "inbox");
        const flags = new Set(body.flags ?? []);
        const msg = insertMessage(mbx, folder ? [folder.id] : [], raw, parsed, {
          receivedAt: typeof body.internalDateMs === "number" ? body.internalDateMs : Date.now(),
          isSeen: flags.has("\\Seen"),
          isFlagged: flags.has("\\Flagged"),
          isAnswered: flags.has("\\Answered"),
          isDraft: flags.has("\\Draft"),
        });
        sendJson(res, 201, { messageId: msg.id, folderId: folder?.id ?? "" });
        return;
      }

      if (method === "POST" && rest === "/welcome") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const existing = state.messages.find((m) => m.mailboxId === mailboxId && m.welcomeId === body.id);
        if (existing) { sendJson(res, 200, { messageId: existing.id }); return; }
        const raw = buildRfc5322FromPayload({
          from: body.from,
          to: [body.address],
          subject: body.subject,
          text: body.text,
          language: body.language,
          messageId: `welcome-${body.id}@${domainOf(body.address)}`,
        });
        const parsed = parseRawRfc5322(raw);
        const inbox = folderByRole(mailboxId, "inbox");
        const msg = insertMessage(mbx, inbox ? [inbox.id] : [], raw, parsed, { isSeen: false, welcomeId: body.id });
        sendJson(res, 201, { messageId: msg.id });
        return;
      }

      if (method === "POST" && rest === "/send") {
        const body = JSON.parse((await readBody(req)).toString("utf8"));
        const msgId = bareId(body.messageId || `${body.send}@${domainOf(mbx.address)}`);
        const allRecipients = [...(body.to ?? []), ...(body.cc ?? []), ...(body.bcc ?? [])];
        if (body.retry) {
          const sentFolder = folderByRole(mailboxId, "sent");
          const existing = state.messages.find(
            (m) => m.mailboxId === mailboxId && bareId(m.messageId) === msgId && (!sentFolder || m.folderIds.includes(sentFolder.id)),
          );
          if (existing) {
            const storedDelivery = state.deliveries.find((d) => d.workspaceId === mbx.workspaceId && d.sendId === (existing.sendId ?? body.send));
            const foundRecipients = storedDelivery?.outcomes
              ? storedDelivery.outcomes
              : storedDelivery
              ? storedDelivery.recipients.map((r) => ({
                  address: r.recipient,
                  state: r.status === "bounced" ? "refused" : "accepted",
                  ...(r.status !== "bounced" ? { status: r.status } : {}),
                  ...(r.reason ? { reply: r.reason } : {}),
                }))
              : allRecipients.map((address) => ({ address: address.toLowerCase(), state: "accepted", status: "delivered" }));
            sendJson(res, 200, {
              send: body.send,
              messageId: msgId,
              submission: existing.sendId ?? body.send,
              envId: existing.sendId ?? body.send,
              state: storedDelivery?.state ?? "submitted",
              recipients: foundRecipients,
              found: true,
            });
            return;
          }
        }
        const raw = buildRfc5322FromPayload({ ...body, messageId: msgId });
        const parsed = parseRawRfc5322(raw);
        const { state: outState, outcomes } = deliverToRecipients(mbx.workspaceId, body.from || mbx.address, allRecipients, raw, parsed, body.send, body.send);
        if (outState !== "refused") {
          const sentFolder = folderByRole(mailboxId, "sent");
          const sentParsed = {
            ...parsed,
            bcc: (body.bcc ?? []).map((email) => ({ email: String(email).trim().toLowerCase() })),
          };
          insertMessage(mbx, sentFolder ? [sentFolder.id] : [], raw, sentParsed, { isSeen: true, sendId: body.send, aiGenerated: body.aiGenerated });
        }
        if (slowMs > 0 && !slowedOnce) {
          slowedOnce = true;
          await delay(slowMs);
        }
        sendJson(res, 200, {
          send: body.send,
          messageId: msgId,
          submission: body.send,
          envId: body.send,
          state: outState,
          recipients: outcomes,
        });
        return;
      }
    }

    sendError(res, 404, "not_found", `Unknown endpoint: ${method} ${pathname}`);
  } catch (err) {
    sendError(res, 500, "internal", err instanceof Error ? err.message : String(err));
  }
});

const port = Number(process.env.PORT ?? "0");
server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  console.log(`Native mail stand-in at http://127.0.0.1:${actualPort}`);
});
