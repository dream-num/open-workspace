import { WorkspaceError } from "@open-workspace/core/errors";
import type { Address, Folder, FolderRole, MailQuery, Message, ThreadSummary } from "@open-workspace/mail-contracts";
import { compose, parse } from "../mime.ts";
import type { UploadStore } from "../uploads.ts";
import type { OAuthAccess } from "./gmail.ts";
import { abilitiesOf, CredentialRefused, type MailProvider, type OutgoingMessage, type ProviderAccount } from "./provider.ts";

/*
 * Microsoft 365 through Microsoft Graph (MAIL-001, MAIL-025): a person's mailbox, bound with their consent through the
 * organization's application, and the shared mailboxes Microsoft 365 gives them, reached as `/users/<address>` with
 * the person's own token, so that Microsoft's permissions decide what they may read and send as. Messages go out
 * whole, in MIME, so the workspace's Message-ID travels and a retry can look for it in Sent Items.
 */

const WELL_KNOWN: [string, FolderRole][] = [["inbox", "inbox"], ["sentitems", "sent"], ["drafts", "drafts"], ["deleteditems", "trash"], ["junkemail", "junk"], ["archive", "archive"]];
type GraphMessage = {
  id: string; conversationId: string; subject?: string; bodyPreview?: string; receivedDateTime: string; isRead: boolean; hasAttachments: boolean;
  from?: { emailAddress: { name?: string; address: string } }; toRecipients?: { emailAddress: { name?: string; address: string } }[];
  parentFolderId?: string; flag?: { flagStatus: string }; internetMessageId?: string;
};
const who = (entry?: { emailAddress: { name?: string; address: string } }): Address[] => (entry ? [entry.emailAddress.name ? { name: entry.emailAddress.name, email: entry.emailAddress.address } : { email: entry.emailAddress.address }] : []);
const SELECT = "id,conversationId,subject,bodyPreview,receivedDateTime,isRead,hasAttachments,from,toRecipients,parentFolderId,flag,internetMessageId";

/** A search in Microsoft's Keyword Query Language, which Graph's `$search` takes: every condition, together. */
export function graphSearch(query: Omit<MailQuery, "mailbox">) {
  const quoted = (text: string) => `"${text.replace(/"/g, "")}"`;
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return [
    query.from && `from:${quoted(query.from)}`, query.to && `to:${quoted(query.to)}`, query.subject && `subject:${quoted(query.subject)}`, query.body && `body:${quoted(query.body)}`,
    query.text && quoted(query.text), query.after !== undefined && `received>=${day(query.after)}`, query.before !== undefined && `received<${day(query.before)}`,
    query.hasAttachment && "hasattachments:true",
  ].filter(Boolean).join(" AND ");
}

export function microsoftProvider(options: { api: string; oauth: OAuthAccess; uploads: UploadStore }): MailProvider {
  /** Where the mailbox is in Graph: the person's own, or a shared one they were given at Microsoft. */
  const base = (account: ProviderAccount) => {
    const shared = (account.mailbox.settings as { sharedAddress?: string } | undefined)?.sharedAddress;
    return shared ? `/users/${encodeURIComponent(shared)}` : "/me";
  };
  async function call<T>(account: ProviderAccount, path: string, init: RequestInit & { raw?: boolean } = {}, retried = false): Promise<T> {
    const token = retried ? await options.oauth.refresh(account) : await options.oauth.token(account);
    const response = await fetch(`${options.api}${/^\/(users\/|me(\/|\?|$))/.test(path) ? path : `${base(account)}${path}`}`, {
      ...init, headers: { Authorization: `Bearer ${token}`, ConsistencyLevel: "eventual", ...(init.body && typeof init.body === "string" && !init.raw ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string> ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(30_000),
    }).catch((error: Error) => { if (init.signal?.aborted) throw error; throw new WorkspaceError("unavailable", `Microsoft Graph does not answer: ${error.message}.`); });
    if (response.status === 401 && !retried) return call<T>(account, path, init, true);
    if (response.status === 401) throw new CredentialRefused(`Microsoft 365 no longer accepts the workspace's access to ${account.mailbox.address}. Connect it again from the menu of mailboxes.`);
    if (response.status === 403) {
      const text = await response.text();
      throw new WorkspaceError("forbidden", /SendAs/i.test(text) ? `Microsoft 365 does not let you send as ${account.mailbox.address}.` : `Microsoft 365 refused it: ${text.slice(0, 200)}`);
    }
    if (response.status === 404) throw new WorkspaceError("not_found", "Microsoft 365 has no such message or folder.");
    if (!response.ok) throw new WorkspaceError(response.status >= 500 ? "unavailable" : "invalid_input", `Microsoft Graph answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    if (init.raw) return new Uint8Array(await response.arrayBuffer()) as T;
    return (response.status === 202 || response.status === 204 ? undefined : await response.json()) as T;
  }
  async function roles(account: ProviderAccount) {
    const found = new Map<string, FolderRole>();
    for (const [name, role] of WELL_KNOWN) {
      const folder = await call<{ id: string }>(account, `/mailFolders/${name}?$select=id`).catch(() => undefined);
      if (folder) found.set(folder.id, role);
    }
    return found;
  }
  const roleId = async (account: ProviderAccount, role: FolderRole) => [...(await roles(account))].find(([, kind]) => kind === role)?.[0];
  async function full(account: ProviderAccount, id: string): Promise<{ message: Message; raw: Uint8Array }> {
    const meta = await call<GraphMessage>(account, `/messages/${encodeURIComponent(id)}?$select=${SELECT}`);
    const raw = await call<Uint8Array>(account, `/messages/${encodeURIComponent(id)}/$value`, { raw: true });
    const parsed = await parse(raw);
    const { date: _date, ...rest } = parsed.message;
    return {
      raw,
      message: {
        ...rest, id, threadId: meta.conversationId, folderIds: meta.parentFolderId ? [meta.parentFolderId] : [], receivedAt: Date.parse(meta.receivedDateTime), unread: !meta.isRead,
        starred: meta.flag?.flagStatus === "flagged", size: raw.byteLength, attachments: parsed.parts.map((part, index) => ({ ...part.attachment, blobId: `${id}~${index}` })),
        protection: { transport: "tls", atRest: "encrypted", endToEnd: false },
      },
    };
  }
  async function mime(account: ProviderAccount, message: OutgoingMessage, keepBcc: boolean) {
    const files = await Promise.all(message.attachments.map(async (file) => ({ name: file.name, type: file.type, bytes: (await options.uploads.get(account.mailbox.id, file.blobId)).bytes })));
    return Buffer.from(await compose(message, { keepBcc, attachments: files })).toString("base64");
  }
  return {
    kind: "microsoft",
    abilities: abilitiesOf(
      { sharedMailboxes: true, sendAs: true, deliveryStatus: false, serverSearch: true, push: false, original: true, manageAccounts: false, search: ["from", "to", "subject", "body", "text", "after", "before", "hasAttachment"] },
      {
        deliveryStatus: "Delivery information unavailable: Microsoft 365 does not report delivery to the workspace.", push: "New mail is shown when the list is read again.",
        manageAccounts: "Microsoft 365 accounts and shared mailboxes are managed in Microsoft's admin center.",
      },
    ),
    async test(account) {
      await call(account, "/mailFolders/inbox?$select=id");
    },
    async folders(account) {
      const known = await roles(account);
      const { value } = await call<{ value: { id: string; displayName: string; parentFolderId?: string; totalItemCount: number; unreadItemCount: number }[] }>(account, "/mailFolders?$top=100");
      return value.map((folder): Folder => {
        const role = known.get(folder.id);
        return { id: folder.id, name: folder.displayName, ...(role ? { role } : {}), total: folder.totalItemCount, unread: folder.unreadItemCount };
      });
    },
    async threads(account, query) {
      const position = query.position ?? 0;
      const limit = Math.min(query.limit ?? 50, 200);
      const searched = graphSearch(query);
      const flags = [query.starred && "flag/flagStatus eq 'flagged'", query.unread && "isRead eq false"].filter(Boolean).join(" and ");
      const where = query.folder ? `/mailFolders/${encodeURIComponent(query.folder)}/messages` : "/messages";
      // Graph does not order or skip a search: it answers the most relevant first, a page at a time.
      const params = new URLSearchParams({ $top: String(searched ? position + limit : limit), $select: SELECT, $count: "true" });
      if (searched) params.set("$search", `"${searched.replace(/"/g, '\\"')}"`);
      else { params.set("$orderby", "receivedDateTime desc"); params.set("$skip", String(position)); }
      if (flags) params.set("$filter", flags);
      const listed = await call<{ value: GraphMessage[]; "@odata.count"?: number }>(account, `${where}?${params}`);
      const page = searched ? listed.value.slice(position, position + limit) : listed.value;
      const byConversation = new Map<string, GraphMessage[]>();
      for (const message of page) byConversation.set(message.conversationId, [...byConversation.get(message.conversationId) ?? [], message]);
      const threads = [...byConversation.values()].map((messages): ThreadSummary => {
        const sorted = messages.sort((a, b) => Date.parse(a.receivedDateTime) - Date.parse(b.receivedDateTime));
        const latest = sorted.at(-1)!;
        return {
          id: latest.id, threadId: latest.conversationId, folderIds: latest.parentFolderId ? [latest.parentFolderId] : [], from: who(latest.from),
          to: (latest.toRecipients ?? []).flatMap((entry) => who(entry)), subject: sorted[0].subject ?? "", preview: latest.bodyPreview ?? "", receivedAt: Date.parse(latest.receivedDateTime),
          unread: sorted.some((message) => !message.isRead), starred: sorted.some((message) => message.flag?.flagStatus === "flagged"), hasAttachment: sorted.some((message) => message.hasAttachments),
          size: 0, count: sorted.length, participants: sorted.flatMap((message) => who(message.from)).filter((entry, index, all) => all.findIndex((other) => other.email === entry.email) === index),
        };
      }).sort((a, b) => b.receivedAt - a.receivedAt);
      return { mailbox: account.mailbox.id, threads, position, total: listed["@odata.count"] ?? position + page.length };
    },
    async thread(account, threadId) {
      const listed = await call<{ value: GraphMessage[] }>(account, `/messages?$filter=${encodeURIComponent(`conversationId eq '${threadId.replace(/'/g, "''")}'`)}&$select=id`);
      return (await Promise.all(listed.value.map(async (message) => (await full(account, message.id)).message))).sort((a, b) => a.receivedAt - b.receivedAt);
    },
    async message(account, id) {
      return (await full(account, id)).message;
    },
    async update(account, ids, change) {
      const target = change.trash ? await roleId(account, "trash") : change.folder;
      for (const id of ids) {
        const patch: Record<string, unknown> = {};
        if (change.unread !== undefined) patch.isRead = !change.unread;
        if (change.starred !== undefined) patch.flag = { flagStatus: change.starred ? "flagged" : "notFlagged" };
        if (Object.keys(patch).length) await call(account, `/messages/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
        if (target) await call(account, `/messages/${encodeURIComponent(id)}/move`, { method: "POST", body: JSON.stringify({ destinationId: target }) });
      }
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
      if (replaces) await call(account, `/messages/${encodeURIComponent(replaces)}`, { method: "DELETE" }).catch(() => undefined);
      const made = await call<{ id: string }>(account, "/messages", { method: "POST", body: await mime(account, message, true), raw: false, headers: { "Content-Type": "text/plain" } });
      return made.id;
    },
    async removeDraft(account, id) {
      await call(account, `/messages/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    async send(account, message, signal) {
      await call(account, "/sendMail", { method: "POST", body: await mime(account, message, false), headers: { "Content-Type": "text/plain" }, signal });
      return {};
    },
    async findSent(account, messageId) {
      const filter = encodeURIComponent(`internetMessageId eq '<${messageId.replace(/'/g, "''")}>'`);
      const found = await call<{ value: { id: string }[] }>(account, `/mailFolders/sentitems/messages?$filter=${filter}&$select=id`);
      return found.value[0] ? { emailId: found.value[0].id } : undefined;
    },
  };
}
