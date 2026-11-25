import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  MailAbilities, MailAttachment, MailboxAccess, MailFolder, MailMessage, MailPage, MailProvider, MailSearch, MailSummary, MailThread, OutgoingMessage, SendOutcome,
} from "@open-workspace/mail-contracts";
import type { MailCredentials } from "../accounts.ts";
import { languagesOf, sentDateOf } from "../dates.ts";
import { addressesOf, messageIdsOf, parseMessage, previewOf, writeMessage } from "../mime.ts";
import type { MailBindingRecord } from "../repository.ts";
import { astring, imapSession, OAuthUnsupported, ServerUnreachable, SignInRefused, searchDate, type ImapFolder, type ImapSecret, type ImapSession, type ImapValue } from "./imap-client.ts";
import { smtpCheck, smtpSend } from "./smtp-client.ts";

/*
 * Any mailbox by IMAP and SMTP (E3; MAIL-007, MAT-08), with the password for applications its person gave, sealed, or
 * with an OAuth token from the sign-in service the organization set for its servers (OAUTHBEARER or XOAUTH2), renewed
 * once when a server refuses it. A call opens a connection, does its work and leaves. Folders are found by their special-use marks (RFC 6154) or their
 * usual names; a message is named by its folder, the folder's UIDVALIDITY and its UID. IMAP keeps no conversations
 * without its THREAD extension, so a conversation here is the message alone. A sent message is submitted by SMTP and
 * then appended to the sent folder, which most servers do not do themselves. Checked against the IMAP and SMTP stand-in
 * of tests/support/mail-providers.mjs, not against a mail server of the market.
 */

export const imapAbilities: MailAbilities = {
  sharedMailboxes: false, sendAs: false, deliveryStatus: false, serverSearch: true, push: false, original: true, manageAccounts: false,
  drafts: false, labels: false, archive: false, trash: false, counts: false,
};
export const imapReasons: Partial<Record<keyof MailAbilities, string>> = {
  sharedMailboxes: "A server reached by IMAP has no shared mailboxes the workspace can find.",
  sendAs: "The SMTP server decides which addresses a mailbox sends as.",
  deliveryStatus: "SMTP says only that the server took a message, not what became of it.",
  push: "The workspace looks at the inbox for new mail every few seconds while Web Mail is open; IMAP's IDLE is not used.",
  manageAccounts: "The server's accounts are managed by whoever runs it.",
  labels: "IMAP keeps a message in one folder at a time, so it has no labels a message carries beside its folder.",
  drafts: "Drafts are not yet written to an IMAP server's Drafts folder: Web Mail keeps them in the page.",
  archive: "Archiving is not yet offered for a mailbox reached by IMAP.",
  trash: "Moving to the Trash is not yet offered for a mailbox reached by IMAP.",
  counts: "Counting a folder's messages is not yet offered for a mailbox reached by IMAP.",
};
export const imapUnsupported = { hasAttachment: "IMAP's SEARCH has no condition on attachments (RFC 3501)." };

const USUAL: Record<"sent" | "drafts" | "trash", RegExp> = {
  sent: /^(?:.*[/.])?(sent|sent items|sent mail|sent messages)$/i,
  drafts: /^(?:.*[/.])?drafts?$/i,
  trash: /^(?:.*[/.])?(trash|deleted items|deleted messages|bin)$/i,
};
/** How much of a message a list reads, for its headers and the start of its text. */
const START = 8192;
const DAY = 24 * 60 * 60 * 1000;

interface Place { folder: string; validity: string; uid: number }
const idOf = (place: Place) => Buffer.from(`${place.folder}\n${place.validity}\n${place.uid}`, "utf8").toString("base64url");
function placeOf(id: string): Place {
  const [folder, validity, uid] = Buffer.from(id, "base64url").toString("utf8").split("\n");
  if (folder === undefined || !validity || !uid || !/^\d+$/.test(uid)) throw new WorkspaceError("not_found", "There is no such message.");
  return { folder, validity, uid: Number(uid) };
}
const bytesOf = (value: ImapValue | undefined) => Buffer.isBuffer(value) ? value : typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.alloc(0);
const bodyOf = (map: Map<string, ImapValue>) => { for (const [key, value] of map) if (key.startsWith("BODY[")) return bytesOf(value); return Buffer.alloc(0); };
const flagsOf = (map: Map<string, ImapValue>) => ((map.get("FLAGS") as ImapValue[] | undefined) ?? []).map((flag) => String(flag).toLowerCase());
/** Whether a BODYSTRUCTURE names a part given as an attachment. */
const attached = (value: ImapValue | undefined): boolean => Array.isArray(value) ? value.some((entry) => (typeof entry === "string" && entry.toLowerCase() === "attachment") || attached(entry)) : false;

/** The folders a role is found in. */
function rolesOf(folders: ImapFolder[]) {
  const find = (role: "sent" | "drafts" | "trash" | "all") => folders.find((folder) => folder.flags.includes(`\\${role}`))?.name
    ?? (role === "all" ? undefined : folders.find((folder) => USUAL[role].test(folder.name))?.name);
  return { inbox: folders.find((folder) => folder.name.toUpperCase() === "INBOX")?.name ?? "INBOX", sent: find("sent"), drafts: find("drafts"), trash: find("trash"), all: find("all") };
}

export function imapProvider(credentials: MailCredentials) {
  type Login = Awaited<ReturnType<MailCredentials["imap"]>>;
  const refusedWhat = (secret: ImapSecret) => typeof secret === "string" ? "the password" : "the sign-in";

  /**
   * Signs in to one of the mailbox's servers: a token the server refuses is renewed once and tried again; a password
   * or a token it still refuses marks the mailbox `reconnect`. The secret that worked is answered, for the next server.
   */
  async function signedIn<T>(workspace: string, login: Login, what: "IMAP" | "SMTP", open: (secret: ImapSecret) => Promise<T>): Promise<{ value: T; secret: ImapSecret }> {
    let secret = login.secret;
    for (let attempt = 0; ; attempt++) {
      try {
        return { value: await open(secret), secret };
      } catch (error) {
        if (error instanceof SignInRefused) {
          if (attempt === 0 && login.renew) { secret = await login.renew(); continue; }
          throw await credentials.lapse(workspace, login.binding, `the ${what} server no longer takes ${refusedWhat(secret)}.`);
        }
        if (error instanceof OAuthUnsupported) throw await credentials.lapse(workspace, login.binding, error.message);
        throw new WorkspaceError("unavailable", (error as Error).message, { retryable: true });
      }
    }
  }

  /** Opens the mailbox with its person's password or token; one the server no longer takes marks it `reconnect`. */
  async function within<T>(workspace: string, access: MailboxAccess, work: (session: ImapSession, binding: MailBindingRecord, login: Login) => Promise<T>): Promise<T> {
    const login = await credentials.imap(workspace, access);
    const { binding } = login;
    if (!binding.server) throw await credentials.lapse(workspace, binding, "its servers are not known.");
    const { value: session, secret } = await signedIn(workspace, login, "IMAP", (secret) => imapSession(binding.server!.imap, binding.server!.user, secret));
    try {
      // The SMTP server is given what the IMAP server took: a token renewed there is not renewed again.
      return await work(session, binding, { ...login, secret });
    } catch (error) {
      if (error instanceof ServerUnreachable) throw new WorkspaceError("unavailable", error.message, { retryable: true });
      throw error;
    } finally {
      await session.logout().catch(() => undefined);
    }
  }

  async function summaries(session: ImapSession, folder: string, validity: string, uids: number[]): Promise<(MailSummary & { at: number })[]> {
    const fetched = await session.fetch(uids, `UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[]<0.${START}>`);
    return fetched.map((map) => {
      const parsed = parseMessage(bodyOf(map));
      const uid = Number(map.get("UID"));
      const flags = flagsOf(map);
      const messageId = messageIdsOf(parsed.header("message-id"))[0];
      const at = Date.parse(String(map.get("INTERNALDATE") ?? "")) || 0;
      return {
        id: idOf({ folder, validity, uid }), ...(messageId ? { messageId } : {}), from: addressesOf(parsed.header("from"))[0] ?? "", to: addressesOf(parsed.header("to")),
        subject: parsed.header("subject") ?? "", receivedAt: at, at, ...(sentDateOf(parsed.header("date")) ? { sent: sentDateOf(parsed.header("date")) } : {}), preview: previewOf(parsed.text), unread: !flags.includes("\\seen"), hasAttachment: attached(map.get("BODYSTRUCTURE")),
      };
    });
  }

  async function read(session: ImapSession, place: Place, roles: ReturnType<typeof rolesOf>): Promise<{ message: MailMessage; raw: Buffer } | undefined> {
    const validity = await session.select(place.folder);
    if (validity !== place.validity) return undefined;
    const [map] = await session.fetch([place.uid], "UID FLAGS INTERNALDATE BODY.PEEK[]");
    if (!map) return undefined;
    const raw = bodyOf(map);
    const parsed = parseMessage(raw);
    const flags = flagsOf(map);
    const id = idOf(place);
    const messageId = messageIdsOf(parsed.header("message-id"))[0];
    const role = (Object.entries(roles) as [MailFolder, string | undefined][]).find(([, name]) => name === place.folder)?.[0];
    return {
      raw,
      message: {
        id, threadId: id, ...(messageId ? { messageId } : {}), from: addressesOf(parsed.header("from"))[0] ?? "", to: addressesOf(parsed.header("to")),
        cc: addressesOf(parsed.header("cc")), bcc: addressesOf(parsed.header("bcc")), replyTo: addressesOf(parsed.header("reply-to")), subject: parsed.header("subject") ?? "",
        receivedAt: Date.parse(String(map.get("INTERNALDATE") ?? "")) || 0, ...(sentDateOf(parsed.header("date")) ? { sent: sentDateOf(parsed.header("date")) } : {}),
        ...(languagesOf(parsed.header("content-language")) ? { language: languagesOf(parsed.header("content-language")) } : {}),
        preview: previewOf(parsed.text), unread: !flags.includes("\\seen"), text: parsed.text,
        attachments: parsed.attachments.map((file) => ({ blobId: `${id}/${file.part}`, name: file.name, type: file.type, size: file.size, ...(file.cid ? { cid: file.cid } : {}), ...(file.inline ? { inline: true } : {}) })),
        ...(parsed.html ? { html: parsed.html } : {}), hasAttachment: parsed.attachments.length > 0,
        inReplyTo: messageIdsOf(parsed.header("in-reply-to")), references: messageIdsOf(parsed.header("references")), draft: flags.includes("\\draft"),
        folders: [...role && role !== "all" ? [role] : [], "all"],
      },
    };
  }

  function criteria(query: MailSearch): (string | Buffer)[] {
    const found: (string | Buffer)[] = ["NOT", "DELETED"];
    const add = (key: string, value: string | undefined) => { if (value) found.push(key, astring(value)); };
    add("FROM", query.from); add("TO", query.to); add("SUBJECT", query.subject); add("BODY", query.body); add("TEXT", query.text);
    // SEARCH's dates are days (RFC 3501): the day is asked of the server, the time kept here.
    if (query.after !== undefined) found.push("SINCE", searchDate(query.after));
    if (query.before !== undefined) found.push("BEFORE", searchDate(query.before + DAY));
    return found;
  }

  const unsupported = () => { throw new WorkspaceError("unsupported", imapReasons.sharedMailboxes!); };

  const provider: MailProvider & { check(server: NonNullable<MailBindingRecord["server"]>, secret: ImapSecret): Promise<void> } = {
    kind: "imap",
    abilities: imapAbilities,
    // An IMAP server may be the organization's or an outside one; the workspace cannot tell, so it is declared outside.
    regional: { sentDate: "offset", receivedDate: true, contentLanguage: true, storage: "provider" },
    unsupportedConditions: imapUnsupported,
    async state() { return { configured: true, ready: true, server: "IMAP" }; },
    async list(workspace, mailbox, query) {
      return (await provider.search(workspace, { address: mailbox }, { folder: "inbox", limit: query.limit })).messages;
    },
    async search(workspace, access, query): Promise<MailPage> {
      return within(workspace, access, async (session) => {
        const roles = rolesOf(await session.list());
        const folder = query.folder ?? "inbox";
        const where = folder === "all" ? (roles.all ? [roles.all] : [roles.inbox, roles.sent].filter((entry): entry is string => Boolean(entry))) : [roles[folder]].filter((entry): entry is string => Boolean(entry));
        const exact = query.after !== undefined || query.before !== undefined;
        const position = query.position ?? 0;
        // Every folder's matches with their times, newest first; only the page shown is read further.
        const found: { folder: string; validity: string; uid: number; at: number }[] = [];
        for (const name of where) {
          const validity = await session.select(name);
          const uids = await session.search(criteria(query));
          if (!uids.length) continue;
          if (where.length > 1 || exact) {
            for (const map of await session.fetch(uids, "UID INTERNALDATE")) found.push({ folder: name, validity, uid: Number(map.get("UID")), at: Date.parse(String(map.get("INTERNALDATE") ?? "")) || 0 });
          } else {
            for (const uid of uids) found.push({ folder: name, validity, uid, at: uid });
          }
        }
        const kept = found.filter((entry) => !exact || ((query.after === undefined || entry.at >= query.after) && (query.before === undefined || entry.at < query.before)))
          .sort((left, right) => right.at - left.at);
        const page = kept.slice(position, position + query.limit);
        const messages: MailSummary[] = [];
        for (const name of where) {
          const mine = page.filter((entry) => entry.folder === name);
          if (!mine.length) continue;
          await session.select(name);
          messages.push(...(await summaries(session, name, mine[0].validity, mine.map((entry) => entry.uid))).map(({ at: _at, ...summary }) => summary));
        }
        const order = new Map(page.map((entry, index) => [idOf(entry), index]));
        messages.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
        return { messages, total: kept.length, position };
      });
    },
    async thread(workspace, access, id): Promise<MailThread | undefined> {
      const place = placeOf(id);
      return within(workspace, access, async (session) => {
        const found = await read(session, place, rolesOf(await session.list()));
        return found && { id, subject: found.message.subject, messages: [found.message] };
      });
    },
    async mark(workspace, access, messages, seen) {
      await within(workspace, access, async (session) => {
        const byFolder = new Map<string, Place[]>();
        for (const id of messages) { const place = placeOf(id); byFolder.set(place.folder, [...byFolder.get(place.folder) ?? [], place]); }
        for (const [folder, places] of byFolder) {
          const validity = await session.select(folder);
          await session.store(places.filter((place) => place.validity === validity).map((place) => place.uid), seen, "\\Seen");
        }
      });
    },
    async download(workspace, access, attachment: MailAttachment) {
      const at = attachment.blobId.indexOf("/");
      const place = placeOf(attachment.blobId.slice(0, at));
      return within(workspace, access, async (session) => {
        const found = await read(session, place, rolesOf(await session.list()));
        const file = found && parseMessage(found.raw).attachments.find((entry) => entry.part === attachment.blobId.slice(at + 1));
        if (!file) throw new WorkspaceError("not_found", "The message has no such file.");
        return file.bytes;
      });
    },
    /**
     * Submits by SMTP, then keeps a copy in the sent folder. Tried again, the sent folder is searched for the
     * Message-ID first, so that a message that went is not sent twice (MAIL-021).
     */
    async send(workspace, mailbox, message: OutgoingMessage, sendOptions): Promise<SendOutcome> {
      const access = typeof mailbox === "string" ? { address: mailbox } : mailbox;
      const everyone = [...message.to, ...message.cc ?? [], ...message.bcc ?? []];
      return within(workspace, access, async (session, binding, login) => {
        const roles = rolesOf(await session.list());
        if (sendOptions?.retry && roles.sent) {
          await session.select(roles.sent);
          const found = await session.search(["HEADER", "Message-ID", astring(`<${message.messageId}>`)]);
          if (found.length) return { send: message.send, messageId: message.messageId, state: "submitted", recipients: everyone.map((address) => ({ address, state: "accepted" })), found: true };
        }
        const files = [];
        for (const file of message.attachments ?? []) {
          if ("bytes" in file) { files.push(file); continue; }
          const at = file.blobId.indexOf("/");
          const original = await read(session, placeOf(file.blobId.slice(0, at)), roles);
          const part = original && parseMessage(original.raw).attachments.find((entry) => entry.part === file.blobId.slice(at + 1));
          if (!part) throw new WorkspaceError("not_found", `The message has no file ${file.name}.`);
          files.push({ name: file.name, type: file.type, bytes: part.bytes });
        }
        const raw = writeMessage(message, files);
        const { value: recipients } = await signedIn(workspace, login, "SMTP", (secret) => smtpSend(binding.server!.smtp, binding.server!.user, secret, binding.address, everyone, raw));
        const accepted = recipients.filter((outcome) => outcome.state === "accepted").length;
        if (accepted && roles.sent) await session.append(roles.sent, "\\Seen", raw).catch(() => undefined);
        return { send: message.send, messageId: message.messageId, state: accepted === recipients.length ? "submitted" : accepted ? "partial" : "refused", recipients };
      });
    },
    createShared: unsupported, setSharedMember: unsupported, removeShared: unsupported,
    async hasMailbox() { return false; },
    /** The message as the server keeps it, BODY[] (MAIL-040). */
    async original(workspace, access, id) {
      return within(workspace, access, async (session) => {
        const found = await read(session, placeOf(id), rolesOf(await session.list()));
        if (!found) throw new WorkspaceError("not_found", "The mailbox has no such message.");
        return new Uint8Array(found.raw);
      });
    },
    /** Signs in to both servers with the password or token, as a mailbox is added: nothing is kept when either refuses. */
    async check(server, secret) {
      const session = await imapSession(server.imap, server.user, secret);
      await session.logout();
      await smtpCheck(server.smtp, server.user, secret);
    },
  };
  return provider;
}
