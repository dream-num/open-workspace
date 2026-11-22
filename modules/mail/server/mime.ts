import { createHash } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import PostalMime from "postal-mime";
import type { Address, Attachment, Message } from "@open-workspace/mail-contracts";
import type { OutgoingMessage } from "./providers/provider.ts";

/*
 * A message's MIME, for providers that hand over the original (IMAP, an `.eml`) or take one (SMTP, Gmail's API):
 * composed by nodemailer, read by postal-mime, so that no part of the workspace parses MIME by hand.
 */

const addressText = (address: Address) => (address.name ? { name: address.name, address: address.email } : address.email);

/** A message as RFC 5322 bytes, with its Bcc kept only where asked (a sent copy keeps it; what is submitted does not). */
export async function compose(message: OutgoingMessage, options: { keepBcc?: boolean; date?: Date; attachments?: { name: string; type: string; bytes: Uint8Array }[] } = {}) {
  const node = new MailComposer({
    from: addressText(message.from), to: message.to.map(addressText), cc: message.cc.map(addressText), bcc: message.bcc.map(addressText),
    subject: message.subject, text: message.text, ...(message.html ? { html: message.html } : {}), messageId: `<${message.messageId}>`,
    ...(message.inReplyTo ? { inReplyTo: `<${message.inReplyTo}>` } : {}), ...(message.references?.length ? { references: message.references.map((id) => `<${id}>`) } : {}),
    ...(options.date ? { date: options.date } : {}),
    attachments: [...message.files, ...options.attachments ?? []].map((file) => ({ filename: file.name, contentType: file.type, content: Buffer.from(file.bytes) })),
  }).compile();
  node.keepBcc = Boolean(options.keepBcc);
  return new Uint8Array(await node.build());
}

const bracketless = (id?: string) => id?.trim().replace(/^<|>$/g, "");
const listOf = (value?: string) => (value ?? "").split(/\s+/).map((id) => bracketless(id)).filter((id): id is string => Boolean(id));
type Parsed = Awaited<ReturnType<typeof PostalMime.parse>>;
const mailboxes = (list?: Parsed["to"]): Address[] => (list ?? []).flatMap((entry) => "group" in entry && entry.group ? entry.group : [entry])
  .map((entry) => ("address" in entry && entry.address ? (entry.name ? { name: entry.name, email: entry.address } : { email: entry.address }) : undefined))
  .filter((entry): entry is Address => Boolean(entry));

/** The parts of a parsed message, each with its bytes, for a provider to serve by an id of its own. */
export interface ParsedMessage {
  message: Omit<Message, "id" | "threadId" | "folderIds" | "unread" | "starred" | "size" | "receivedAt"> & { date?: number };
  parts: { attachment: Omit<Attachment, "blobId">; bytes: Uint8Array }[];
}

/** Reads a message's MIME into the shape Web Mail shows; the attachments' ids are the caller's to give. */
export async function parse(raw: Uint8Array): Promise<ParsedMessage> {
  const email = await PostalMime.parse(raw);
  const parts = email.attachments.map((attachment) => {
    const bytes = typeof attachment.content === "string" ? new TextEncoder().encode(attachment.content) : new Uint8Array(attachment.content);
    const cid = bracketless(attachment.contentId);
    return {
      attachment: {
        name: attachment.filename ?? (attachment.mimeType === "message/rfc822" ? "message.eml" : "attachment"), type: attachment.mimeType, size: bytes.byteLength,
        ...(cid ? { cid } : {}), inline: attachment.disposition === "inline" || Boolean(cid && email.html?.includes(`cid:${cid}`)),
      },
      bytes,
    };
  });
  const from = mailboxes(email.from ? [email.from] : []);
  const text = email.text ?? "";
  const messageId = bracketless(email.messageId);
  const inReplyTo = listOf(email.inReplyTo);
  const references = listOf(email.references);
  return {
    message: {
      from, to: mailboxes(email.to), cc: mailboxes(email.cc), bcc: mailboxes(email.bcc), replyTo: mailboxes(email.replyTo), subject: email.subject ?? "",
      preview: text.replace(/\s+/g, " ").trim().slice(0, 256), hasAttachment: parts.some((part) => !part.attachment.inline),
      ...(messageId ? { messageId } : {}), ...(inReplyTo.length ? { inReplyTo } : {}), ...(references.length ? { references } : {}),
      ...(email.html ? { html: email.html } : {}), ...(text ? { text } : {}), ...(email.date && !Number.isNaN(Date.parse(email.date)) ? { date: Date.parse(email.date) } : {}),
      attachments: [], remoteContent: 0, cards: [], protection: { transport: "unknown", atRest: "unknown", endToEnd: false },
    },
    parts,
  };
}

/** What tells a message apart when it is brought in again (MAIL-104): its Message-ID, or a hash of its bytes without one. */
export async function keyOf(raw: Uint8Array) {
  const head = new TextDecoder().decode(raw.slice(0, Math.min(raw.byteLength, 64 * 1024)));
  const header = /^message-id:\s*(<[^>\r\n]+>|[^\s\r\n]+)/im.exec(head.split(/\r?\n\r?\n/)[0]);
  return header ? bracketless(header[1])! : `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}
