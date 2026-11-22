import { WorkspaceError } from "@open-workspace/core/errors";
import type { Address, Folder, FolderRole, MailQuery, Message, ThreadSummary } from "@open-workspace/mail-contracts";
import { compose, parse } from "../mime.ts";
import type { UploadStore } from "../uploads.ts";
import { abilitiesOf, CredentialRefused, type MailProvider, type OutgoingMessage, type ProviderAccount } from "./provider.ts";

/*
 * Gmail through its API (MAIL-001, MAIL-007): a person's mailbox, bound with their consent through the application
 * their organization registered with Google. Labels are its folders; its conversations are threads; it takes a message
 * whole, so files to attach wait in the workspace until sent. Its search answers on Google's servers; it has no
 * condition for the body alone, and it tells nothing of delivery, which are said to be unavailable (MAIL-032).
 */

export interface OAuthAccess {
  /** A current access token for the account, refreshed and sealed again when it is about to end. */
  token(account: ProviderAccount): Promise<string>;
  /** After the API refused the token: a new one, or `CredentialRefused` when the person must sign in again. */
  refresh(account: ProviderAccount): Promise<string>;
}

const ROLES: Record<string, FolderRole> = { INBOX: "inbox", SENT: "sent", DRAFT: "drafts", TRASH: "trash", SPAM: "junk", STARRED: "flagged", IMPORTANT: "important" };
const HIDDEN = new Set(["UNREAD", "CHAT", "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS", "YELLOW_STAR"]);
const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

type GmailMessage = { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; sizeEstimate?: number; raw?: string; payload?: { headers?: { name: string; value: string }[]; mimeType?: string } };

/** A search in Gmail's own words (support.google.com/mail/answer/7190): every condition, together. */
export function gmailQuery(query: Omit<MailQuery, "mailbox">) {
  const quoted = (text: string) => (/[\s"]/.test(text) ? `"${text.replace(/"/g, "")}"` : text);
  return [
    query.from && `from:${quoted(query.from)}`, query.to && `to:${quoted(query.to)}`, query.subject && `subject:${quoted(query.subject)}`, query.text && quoted(query.text),
    query.after !== undefined && `after:${Math.floor(query.after / 1000)}`, query.before !== undefined && `before:${Math.floor(query.before / 1000)}`,
    query.hasAttachment && "has:attachment", query.starred && "is:starred", query.unread && "is:unread",
  ].filter(Boolean).join(" ");
}

const header = (message: GmailMessage, name: string) => message.payload?.headers?.find((entry) => entry.name.toLowerCase() === name)?.value ?? "";
function people(text: string): Address[] {
  return text.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((part) => part.trim()).filter(Boolean).map((part) => {
    const named = /^(.*)<([^>]+)>$/.exec(part);
    const name = named?.[1].trim().replace(/^"|"$/g, "");
    return named ? (name ? { name, email: named[2].trim() } : { email: named[2].trim() }) : { email: part };
  });
}

export function gmailProvider(options: { api: string; oauth: OAuthAccess; uploads: UploadStore }): MailProvider {
  async function call<T>(account: ProviderAccount, path: string, init: RequestInit = {}, retried = false): Promise<T> {
    const token = retried ? await options.oauth.refresh(account) : await options.oauth.token(account);
    const response = await fetch(`${options.api}/gmail/v1/users/me${path}`, {
      ...init, headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string> ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(30_000),
    }).catch((error: Error) => { if (init.signal?.aborted) throw error; throw new WorkspaceError("unavailable", `Gmail does not answer: ${error.message}.`); });
    if (response.status === 401 && !retried) return call<T>(account, path, init, true);
    if (response.status === 401) throw new CredentialRefused(`Gmail no longer accepts the workspace's access to ${account.mailbox.address}. Connect it again from the menu of mailboxes.`);
    if (response.status === 404) throw new WorkspaceError("not_found", "Gmail has no such message.");
    if (response.status === 403) throw new WorkspaceError("forbidden", `Gmail refused it: ${(await response.text()).slice(0, 200)}`);
    if (!response.ok) throw new WorkspaceError(response.status >= 500 ? "unavailable" : "invalid_input", `Gmail answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  function summaryOf(messages: GmailMessage[]): ThreadSummary {
    const sorted = [...messages].sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
    const latest = sorted.at(-1)!;
    const participants: Address[] = [];
    for (const message of sorted) for (const who of people(header(message, "from"))) if (!participants.some((known) => known.email === who.email)) participants.push(who);
    return {
      id: latest.id, threadId: latest.threadId, folderIds: [...new Set(sorted.flatMap((message) => message.labelIds ?? []))], from: people(header(latest, "from")), to: people(header(latest, "to")),
      subject: header(sorted[0], "subject"), preview: latest.snippet ?? "", receivedAt: Number(latest.internalDate ?? 0),
      unread: sorted.some((message) => message.labelIds?.includes("UNREAD")), starred: sorted.some((message) => message.labelIds?.includes("STARRED")),
      hasAttachment: sorted.some((message) => /multipart\/mixed/i.test(message.payload?.mimeType ?? "")), size: sorted.reduce((sum, message) => sum + (message.sizeEstimate ?? 0), 0),
      count: sorted.length, participants,
    };
  }
  async function full(account: ProviderAccount, id: string): Promise<{ message: Message; raw: Uint8Array }> {
    const found = await call<GmailMessage>(account, `/messages/${encodeURIComponent(id)}?format=raw`);
    const raw = new Uint8Array(Buffer.from(found.raw ?? "", "base64url"));
    const parsed = await parse(raw);
    const { date: _date, ...rest } = parsed.message;
    return {
      raw,
      message: {
        ...rest, id: found.id, threadId: found.threadId, folderIds: found.labelIds ?? [], receivedAt: Number(found.internalDate ?? 0), unread: Boolean(found.labelIds?.includes("UNREAD")),
        starred: Boolean(found.labelIds?.includes("STARRED")), size: found.sizeEstimate ?? raw.byteLength, attachments: parsed.parts.map((part, index) => ({ ...part.attachment, blobId: `${found.id}~${index}` })),
        protection: { transport: "tls", atRest: "encrypted", endToEnd: false },
      },
    };
  }
  async function raw(account: ProviderAccount, message: OutgoingMessage, keepBcc: boolean) {
    const files = await Promise.all(message.attachments.map(async (file) => ({ name: file.name, type: file.type, bytes: (await options.uploads.get(account.mailbox.id, file.blobId)).bytes })));
    return base64url(await compose(message, { keepBcc, attachments: files }));
  }
  return {
    kind: "gmail",
    abilities: abilitiesOf(
      { sharedMailboxes: false, sendAs: false, deliveryStatus: false, serverSearch: true, push: false, original: true, manageAccounts: false, search: ["from", "to", "subject", "text", "after", "before", "hasAttachment"] },
      {
        body: "Gmail searches words anywhere in a message, not in its body alone: put them in the search box.",
        sharedMailboxes: "A mailbox delegated in Gmail is opened at Gmail: Gmail's API gives a person their own mailbox only.",
        sendAs: "A Gmail mailbox sends as its own address.", deliveryStatus: "Delivery information unavailable: Gmail does not report delivery to the workspace.",
        push: "New mail is shown when the list is read again.", manageAccounts: "Gmail accounts are managed in Google's Admin console.",
      },
    ),
    async test(account) {
      await call(account, "/profile");
    },
    async folders(account) {
      const { labels } = await call<{ labels: { id: string; name: string; type: string }[] }>(account, "/labels");
      const shown = labels.filter((label) => !HIDDEN.has(label.id));
      return Promise.all(shown.map(async (label): Promise<Folder> => {
        const counted = await call<{ messagesTotal?: number; messagesUnread?: number }>(account, `/labels/${encodeURIComponent(label.id)}`);
        const role = ROLES[label.id];
        return { id: label.id, name: label.name, ...(role ? { role } : {}), total: counted.messagesTotal ?? 0, unread: counted.messagesUnread ?? 0 };
      }));
    },
    async threads(account, query) {
      const position = query.position ?? 0;
      const limit = Math.min(query.limit ?? 50, 200);
      const params = new URLSearchParams({ maxResults: String(position + limit), q: gmailQuery(query) });
      if (query.folder) params.set("labelIds", query.folder);
      const listed = await call<{ threads?: { id: string }[]; resultSizeEstimate?: number }>(account, `/threads?${params}`);
      const page = (listed.threads ?? []).slice(position, position + limit);
      const threads = await Promise.all(page.map(async (thread) => summaryOf((await call<{ messages: GmailMessage[] }>(account,
        `/threads/${encodeURIComponent(thread.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject`)).messages)));
      return { mailbox: account.mailbox.id, threads, position, total: Math.max(listed.resultSizeEstimate ?? 0, position + threads.length) };
    },
    async thread(account, threadId) {
      const { messages } = await call<{ messages: GmailMessage[] }>(account, `/threads/${encodeURIComponent(threadId)}?format=minimal`);
      return (await Promise.all(messages.map(async (message) => (await full(account, message.id)).message))).sort((a, b) => a.receivedAt - b.receivedAt);
    },
    async message(account, id) {
      return (await full(account, id)).message;
    },
    async update(account, ids, change) {
      if (change.trash) {
        for (const id of ids) await call(account, `/messages/${encodeURIComponent(id)}/trash`, { method: "POST" });
        return;
      }
      const add = [change.unread === true && "UNREAD", change.starred === true && "STARRED", change.folder].filter((label): label is string => Boolean(label));
      const remove = [change.unread === false && "UNREAD", change.starred === false && "STARRED", change.folder && "INBOX"].filter((label): label is string => Boolean(label));
      await call(account, "/messages/batchModify", { method: "POST", body: JSON.stringify({ ids, addLabelIds: add, removeLabelIds: remove }) });
    },
    async blob(account, blobId) {
      const at = blobId.lastIndexOf("~");
      if (at < 0) return options.uploads.get(account.mailbox.id, blobId);
      const part = (await parse((await full(account, blobId.slice(0, at))).raw)).parts[Number(blobId.slice(at + 1))];
      if (!part) throw new WorkspaceError("not_found", "The message has no such attachment.");
      return { bytes: part.bytes, type: part.attachment.type };
    },
    async upload(account, bytes, type) {
      return options.uploads.put(account.mailbox.id, bytes, type);
    },
    async original(account, id) {
      return (await full(account, id)).raw;
    },
    async saveDraft(account, message, replaces) {
      const body = JSON.stringify({ message: { raw: await raw(account, message, true) } });
      const made = replaces
        ? await call<{ id: string }>(account, `/drafts/${encodeURIComponent(replaces)}`, { method: "PUT", body })
        : await call<{ id: string }>(account, "/drafts", { method: "POST", body });
      return made.id;
    },
    async removeDraft(account, id) {
      await call(account, `/drafts/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    async send(account, message, signal) {
      const sent = await call<{ id: string }>(account, "/messages/send", { method: "POST", body: JSON.stringify({ raw: await raw(account, message, false) }), signal });
      return { emailId: sent.id };
    },
    async findSent(account, messageId) {
      const found = await call<{ messages?: { id: string }[] }>(account, `/messages?q=${encodeURIComponent(`rfc822msgid:${messageId}`)}`);
      return found.messages?.[0] ? { emailId: found.messages[0].id } : undefined;
    },
  };
}
