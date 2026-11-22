import { ImapFlow, type FetchMessageObject } from "imapflow";
import nodemailer from "nodemailer";
import { addressParser } from "postal-mime";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Address, Folder, FolderRole, Message, ThreadSummary } from "@open-workspace/mail-contracts";
import { compose, parse } from "../mime.ts";
import type { UploadStore } from "../uploads.ts";
import { abilitiesOf, CredentialRefused, type MailProvider, type OutgoingMessage, type ProviderAccount } from "./provider.ts";

/*
 * A mailbox on any server reached by IMAP and SMTP (MAIL-001, MAIL-007): read with IMAP, sent with SMTP and kept in
 * the server's Sent folder. Mail is read without marking it (BODY.PEEK); a person's marks change only when asked. IMAP
 * has no conversations, so each message is one; a search runs on the server with SEARCH, which cannot ask about
 * attachments, so that condition is said to be unavailable. Files to attach are kept by the workspace until sent.
 */

export interface ImapSettings {
  imapHost: string; imapPort: number; imapSecurity: "tls" | "starttls" | "none";
  smtpHost: string; smtpPort: number; smtpSecurity: "tls" | "starttls" | "none";
}

const b64 = (text: string) => Buffer.from(text).toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url").toString();
export const messageKey = (path: string, uidValidity: number | bigint, uid: number) => `${b64(path)}.${uidValidity}.${uid}`;
function keyParts(id: string) {
  const [path, validity, uid] = id.split(".");
  if (!path || !validity || !uid) throw new WorkspaceError("not_found", "There is no such message in this mailbox.");
  return { path: unb64(path), uidValidity: Number(validity), uid: Number(uid) };
}
const ROLES: Record<string, FolderRole> = { "\\Sent": "sent", "\\Drafts": "drafts", "\\Trash": "trash", "\\Junk": "junk", "\\Archive": "archive", "\\All": "all", "\\Flagged": "flagged", "\\Important": "important" };

export const settingsOf = (account: ProviderAccount) => account.mailbox.settings as unknown as ImapSettings;

/** Opens the IMAP connection of a mailbox; a refused credential is `CredentialRefused`. */
export async function imapClient(settings: Pick<ImapSettings, "imapHost" | "imapPort" | "imapSecurity">, user: string, pass: string) {
  const client = new ImapFlow({
    host: settings.imapHost, port: settings.imapPort, secure: settings.imapSecurity === "tls", doSTARTTLS: settings.imapSecurity === "starttls" ? true : settings.imapSecurity === "none" ? false : undefined,
    auth: { user, pass }, logger: false, disableAutoIdle: true, disableCompression: true, connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 60_000,
  });
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (error) {
    const failure = error as { authenticationFailed?: boolean; responseText?: string; message: string };
    if (failure.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|authentication/i.test(`${failure.responseText ?? ""} ${failure.message}`)) {
      throw new CredentialRefused(`${settings.imapHost} refused the user name or the password. Check them, or make a new password for applications.`);
    }
    throw new WorkspaceError("unavailable", `${settings.imapHost}:${settings.imapPort} does not answer: ${failure.message}.`);
  }
  return client;
}

const addresses = (text?: string): Address[] => (text ? addressParser(text).flatMap((entry) => ("group" in entry && entry.group ? entry.group : [entry]))
  .filter((entry): entry is { name: string; address: string } => "address" in entry && Boolean(entry.address)).map((entry) => (entry.name ? { name: entry.name, email: entry.address } : { email: entry.address })) : []);

function headerValues(headers?: Buffer) {
  const text = (headers?.toString("utf8") ?? "").replace(/\r?\n[ \t]+/g, " ");
  const value = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, "im").exec(text)?.[1]?.trim();
  return { from: value("from"), to: value("to"), subject: value("subject"), contentType: value("content-type") };
}
/** A header's encoded words decoded: =?UTF-8?B?...?= and =?UTF-8?Q?...?=. */
const decoded = (text?: string) => (text ?? "").replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_whole, _charset, kind: string, data: string) =>
  (kind.toUpperCase() === "B" ? Buffer.from(data, "base64").toString("utf8") : Buffer.from(data.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_hex, code: string) => String.fromCharCode(parseInt(code, 16))), "latin1").toString("utf8")));

export function imapProvider(options: { uploads: UploadStore; timeoutMs?: number }): MailProvider {
  async function withClient<T>(account: ProviderAccount, work: (client: ImapFlow) => Promise<T>): Promise<T> {
    const settings = settingsOf(account);
    if (!account.credential) throw new CredentialRefused(`The workspace has no password for ${account.mailbox.address}. Bind it again.`);
    const client = await imapClient(settings, account.mailbox.login ?? account.mailbox.address, account.credential);
    try { return await work(client); } finally { await client.logout().catch(() => client.close()); }
  }
  const smtp = (account: ProviderAccount) => {
    const settings = settingsOf(account);
    return nodemailer.createTransport({
      host: settings.smtpHost, port: settings.smtpPort, secure: settings.smtpSecurity === "tls", ignoreTLS: settings.smtpSecurity === "none", requireTLS: settings.smtpSecurity === "starttls",
      auth: { user: account.mailbox.login ?? account.mailbox.address, pass: account.credential ?? "" }, connectionTimeout: 15_000, socketTimeout: options.timeoutMs ?? 60_000,
    });
  };
  async function foldersOf(client: ImapFlow) {
    const listed = await client.list();
    return listed.map((entry) => ({ path: entry.path, name: entry.name, role: entry.path.toUpperCase() === "INBOX" ? "inbox" as FolderRole : ROLES[entry.specialUse ?? ""], delimiter: entry.delimiter }));
  }
  const pathOfRole = async (client: ImapFlow, role: FolderRole) => (await foldersOf(client)).find((entry) => entry.role === role)?.path;
  function summary(path: string, uidValidity: number | bigint, message: FetchMessageObject): ThreadSummary {
    const head = headerValues(message.headers);
    const from = addresses(decoded(head.from));
    const id = messageKey(path, uidValidity, message.uid);
    return {
      id, threadId: id, folderIds: [b64(path)], from, to: addresses(decoded(head.to)), subject: decoded(head.subject), preview: "",
      receivedAt: message.internalDate ? new Date(message.internalDate).getTime() : 0, unread: !message.flags?.has("\\Seen"), starred: Boolean(message.flags?.has("\\Flagged")),
      hasAttachment: /multipart\/mixed/i.test(head.contentType ?? ""), size: message.size ?? 0, count: 1, participants: from,
    };
  }
  async function full(account: ProviderAccount, id: string): Promise<{ message: Message; source: Buffer }> {
    const { path, uidValidity, uid } = keyParts(id);
    return withClient(account, async (client) => {
      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        if (Number(client.mailbox && client.mailbox.uidValidity) !== uidValidity) throw new WorkspaceError("not_found", "The folder changed on the server; read the list again.");
        const found = await client.fetchOne(String(uid), { uid: true, source: true, flags: true, internalDate: true, size: true }, { uid: true });
        if (!found || !found.source) throw new WorkspaceError("not_found", "There is no such message in this mailbox.");
        const parsed = await parse(found.source);
        const { date: _date, ...rest } = parsed.message;
        return {
          source: found.source,
          message: {
            ...rest, id, threadId: id, folderIds: [b64(path)], receivedAt: found.internalDate ? new Date(found.internalDate).getTime() : 0,
            unread: !found.flags?.has("\\Seen"), starred: Boolean(found.flags?.has("\\Flagged")), size: found.size ?? found.source.length,
            attachments: parsed.parts.map((part, index) => ({ ...part.attachment, blobId: `${id}~${index}` })),
          },
        };
      } finally { lock.release(); }
    });
  }
  async function composed(account: ProviderAccount, message: OutgoingMessage, keepBcc: boolean) {
    const files = await Promise.all(message.attachments.map(async (file) => ({ name: file.name, type: file.type, bytes: (await options.uploads.get(account.mailbox.id, file.blobId)).bytes })));
    return Buffer.from(await compose(message, { keepBcc, attachments: files }));
  }
  return {
    kind: "imap",
    abilities: abilitiesOf(
      { sharedMailboxes: false, sendAs: false, deliveryStatus: false, serverSearch: true, push: false, original: true, manageAccounts: false, search: ["from", "to", "subject", "body", "text", "after", "before"] },
      {
        hasAttachment: "IMAP's SEARCH cannot ask whether a message has attachments.", sharedMailboxes: "Shared mailboxes on an IMAP server are bound like any other mailbox.",
        sendAs: "An IMAP mailbox sends as its own address.", deliveryStatus: "Delivery information unavailable: an IMAP and SMTP server does not report delivery to the workspace.",
        push: "New mail is shown when the list is read again.", manageAccounts: "Accounts on an IMAP server are managed there.",
      },
    ),
    async test(account) {
      await withClient(account, async () => undefined);
      await smtp(account).verify().catch((error: Error & { responseCode?: number }) => {
        const reason = `${settingsOf(account).smtpHost} did not accept the workspace: ${error.message}.`;
        throw error.responseCode === 535 ? new CredentialRefused(reason) : new WorkspaceError("unavailable", reason);
      });
    },
    async folders(account) {
      return withClient(account, async (client) => {
        const result: Folder[] = [];
        for (const entry of await foldersOf(client)) {
          const status = await client.status(entry.path, { messages: true, unseen: true }).catch(() => false as const);
          // A folder of the person's own keeps its whole path, as Gmail shows a nested label: Projects/2026.
          result.push({ id: b64(entry.path), name: entry.role ? entry.name : entry.path, ...(entry.role ? { role: entry.role } : {}), total: status ? status.messages ?? 0 : 0, unread: status ? status.unseen ?? 0 : 0 });
        }
        return result;
      });
    },
    async threads(account, query) {
      return withClient(account, async (client) => {
        const all = await foldersOf(client);
        const paths = query.folder ? [unb64(query.folder)] : all.filter((entry) => !["trash", "junk"].includes(entry.role ?? "")).map((entry) => entry.path);
        const criteria: Record<string, unknown> = { all: true };
        if (query.from) criteria.from = query.from;
        if (query.to) criteria.to = query.to;
        if (query.subject) criteria.subject = query.subject;
        if (query.body) criteria.body = query.body;
        if (query.text) criteria.text = query.text;
        if (query.after !== undefined) criteria.since = new Date(query.after);
        if (query.before !== undefined) criteria.before = new Date(query.before);
        if (query.starred) criteria.flagged = true;
        if (query.unread) criteria.seen = false;
        const found: { path: string; uid: number; validity: number | bigint; at: number }[] = [];
        for (const path of paths) {
          const lock = await client.getMailboxLock(path, { readOnly: true });
          try {
            const uids = (await client.search(criteria, { uid: true })) || [];
            if (!uids.length) continue;
            for await (const message of client.fetch(uids.join(","), { uid: true, internalDate: true }, { uid: true })) {
              found.push({ path, uid: message.uid, validity: client.mailbox ? client.mailbox.uidValidity : 0, at: message.internalDate ? new Date(message.internalDate).getTime() : 0 });
            }
          } finally { lock.release(); }
        }
        found.sort((a, b) => b.at - a.at);
        const position = query.position ?? 0;
        const page = found.slice(position, position + Math.min(query.limit ?? 50, 200));
        const threads: ThreadSummary[] = [];
        for (const path of new Set(page.map((entry) => entry.path))) {
          const lock = await client.getMailboxLock(path, { readOnly: true });
          try {
            const uids = page.filter((entry) => entry.path === path).map((entry) => entry.uid);
            for await (const message of client.fetch(uids.join(","), { uid: true, flags: true, internalDate: true, size: true, headers: ["from", "to", "subject", "content-type"] }, { uid: true })) {
              threads.push(summary(path, client.mailbox ? client.mailbox.uidValidity : 0, message));
            }
          } finally { lock.release(); }
        }
        threads.sort((a, b) => b.receivedAt - a.receivedAt);
        return { mailbox: account.mailbox.id, threads, position, total: found.length };
      });
    },
    async thread(account, threadId) {
      return [(await full(account, threadId)).message];
    },
    async message(account, id) {
      return (await full(account, id)).message;
    },
    async update(account, ids, change) {
      await withClient(account, async (client) => {
        const byPath = new Map<string, number[]>();
        for (const id of ids) { const { path, uid } = keyParts(id); byPath.set(path, [...byPath.get(path) ?? [], uid]); }
        const target = change.trash ? await pathOfRole(client, "trash") : change.folder ? unb64(change.folder) : undefined;
        if (change.trash && !target) throw new WorkspaceError("unsupported", "This mailbox has no Trash.");
        for (const [path, uids] of byPath) {
          const lock = await client.getMailboxLock(path);
          try {
            const range = uids.join(",");
            if (change.unread === true) await client.messageFlagsRemove(range, ["\\Seen"], { uid: true });
            if (change.unread === false) await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
            if (change.starred === true) await client.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
            if (change.starred === false) await client.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
            if (target && target !== path) await client.messageMove(range, target, { uid: true });
          } finally { lock.release(); }
        }
      });
    },
    async blob(account, blobId) {
      const at = blobId.lastIndexOf("~");
      if (at < 0) return options.uploads.get(account.mailbox.id, blobId);
      const { source } = await full(account, blobId.slice(0, at));
      const part = (await parse(source)).parts[Number(blobId.slice(at + 1))];
      if (!part) throw new WorkspaceError("not_found", "The message has no such attachment.");
      return { bytes: part.bytes, type: part.attachment.type };
    },
    async upload(account, bytes, type) {
      return options.uploads.put(account.mailbox.id, bytes, type);
    },
    async original(account, id) {
      return new Uint8Array((await full(account, id)).source);
    },
    async saveDraft(account, message, replaces) {
      const raw = await composed(account, message, true);
      return withClient(account, async (client) => {
        const drafts = await pathOfRole(client, "drafts");
        if (!drafts) throw new WorkspaceError("unsupported", "This mailbox has no Drafts folder.");
        if (replaces) await this.removeDraft(account, replaces).catch(() => undefined);
        const made = await client.append(drafts, raw, ["\\Draft", "\\Seen"]);
        const status = await client.status(drafts, { uidValidity: true });
        if (!made || !made.uid) throw new WorkspaceError("unavailable", "The server kept the draft without saying where; read Drafts again.");
        return messageKey(drafts, made.uidValidity ?? (status ? status.uidValidity ?? 0 : 0), made.uid);
      });
    },
    async removeDraft(account, id) {
      const { path, uid } = keyParts(id);
      await withClient(account, async (client) => {
        const lock = await client.getMailboxLock(path);
        try { await client.messageDelete(String(uid), { uid: true }); } finally { lock.release(); }
      });
    },
    async send(account, message, signal) {
      const raw = await composed(account, message, false);
      const transport = smtp(account);
      const envelope = { from: message.from.email, to: [...message.to, ...message.cc, ...message.bcc].map((entry) => entry.email) };
      const sending = transport.sendMail({ envelope, raw });
      const aborted = new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      try {
        await Promise.race([sending, aborted]);
      } catch (error) {
        if (signal.aborted) throw error;
        const failure = error as Error & { responseCode?: number };
        const reason = `${settingsOf(account).smtpHost} refused the message: ${failure.message}.`;
        if (failure.responseCode === 535) throw new CredentialRefused(reason);
        throw new WorkspaceError(failure.responseCode && failure.responseCode >= 500 ? "invalid_input" : "unavailable", reason);
      } finally { transport.close(); }
      // The server's Sent folder keeps a copy, with its Bcc, as mail programs keep one.
      const kept = await composed(account, message, true);
      return withClient(account, async (client) => {
        const sent = await pathOfRole(client, "sent");
        if (!sent) return {};
        const made = await client.append(sent, kept, ["\\Seen"]);
        return made && made.uid ? { emailId: messageKey(sent, made.uidValidity ?? 0, made.uid) } : {};
      });
    },
    async findSent(account, messageId) {
      return withClient(account, async (client) => {
        const sent = await pathOfRole(client, "sent");
        if (!sent) return undefined;
        const lock = await client.getMailboxLock(sent, { readOnly: true });
        try {
          const uids = (await client.search({ header: { "message-id": `<${messageId}>` } }, { uid: true })) || [];
          return uids.length ? { emailId: messageKey(sent, client.mailbox ? client.mailbox.uidValidity : 0, uids[0]) } : undefined;
        } finally { lock.release(); }
      });
    },
  };
}
