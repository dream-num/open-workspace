import { fileLinksHeader } from "../list-files.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  MailAbilities, MailAttachment, MailboxAccess, MailFolder, MailFolderCount, MailMessage, ProviderMailPage, MailProvider, MailSearch, MailSummary, MailThread, OutgoingDraft,
  OutgoingMessage, SendOutcome,
} from "@open-workspace/mail-contracts";
import type { MailCredentials } from "../accounts.ts";
import { previewOf } from "../mime.ts";
import { textOfHtml } from "../text.ts";

/*
 * Microsoft 365 through Microsoft Graph v1.0 (E3; MAIL-007, MAIL-025, MAT-07), as the person who signed in through
 * the organization's app registration. A mailbox Microsoft 365 shares with them is reached at /users/<address> with
 * their own token: Microsoft decides at each call whether they may read it or send as it, and a refusal is said as
 * theirs. A send is a draft marked with the send's id in an extended property, then sent, so that a send tried again
 * finds the first (MAIL-021). Written against Graph's reference and checked against the stand-in in
 * tests/support/mail-providers.mjs only, not against Microsoft.
 */

export const microsoftAbilities: MailAbilities = {
  sharedMailboxes: true, sendAs: true, deliveryStatus: false, serverSearch: true, push: false, original: true, manageAccounts: false,
  drafts: true, labels: false, archive: true, trash: true, counts: true, stars: true, threadHistory: true,
};
export const microsoftReasons: Partial<Record<keyof MailAbilities, string>> = {
  deliveryStatus: "Microsoft Graph does not say what became of a message after it took it.",
  push: "The workspace looks at the inbox for new mail every few seconds while Web Mail is open; Microsoft Graph's change notifications are not used.",
  manageAccounts: "Microsoft 365's mailboxes and their sharing are managed at Microsoft.",
  labels: "Microsoft 365 files a message in one folder and marks it with categories; its categories are not offered as labels here.",
};

/** The extended property a draft carries the send's id in: a named property of PS_PUBLIC_STRINGS. */
export const SEND_PROPERTY = "String {00020329-0000-0000-C000-000000000046} Name OpenWorkspaceSend";
/** Graph takes a file of at most 3 MB in one request; a larger one needs an upload session (learn.microsoft.com, "attach large files"). */
const ATTACHMENT_LIMIT = 3 * 1024 * 1024;
const FOLDER: Record<Exclude<MailFolder, "all">, string> = { inbox: "inbox", sent: "sentitems", drafts: "drafts", spam: "junkemail", trash: "deleteditems" };
const SELECT = "id,conversationId,internetMessageId,from,toRecipients,subject,receivedDateTime,sentDateTime,bodyPreview,isRead,flag,hasAttachments";

type Fetch = typeof fetch;
interface Recipient { emailAddress?: { address?: string; name?: string } }
interface GraphFile { "@odata.type"?: string; id: string; name?: string; contentType?: string; size?: number; isInline?: boolean }
interface GraphMessage {
  attachments?: GraphFile[];
  id: string; conversationId?: string; internetMessageId?: string; from?: Recipient; toRecipients?: Recipient[]; ccRecipients?: Recipient[]; bccRecipients?: Recipient[];
  replyTo?: Recipient[]; subject?: string; receivedDateTime?: string; sentDateTime?: string; bodyPreview?: string; isRead?: boolean; hasAttachments?: boolean; isDraft?: boolean;
  flag?: { flagStatus?: "notFlagged" | "flagged" | "complete" };
  parentFolderId?: string; body?: { contentType?: string; content?: string }; internetMessageHeaders?: { name: string; value: string }[];
}
const addressOf = (entry: Recipient | undefined) => entry?.emailAddress?.address?.toLowerCase() ?? "";
const addressesOf = (list: Recipient[] | undefined) => (list ?? []).map(addressOf).filter(Boolean);
const recipients = (list: string[] | undefined) => (list ?? []).map((address) => ({ emailAddress: { address } }));
const bare = (id: string | undefined) => id?.trim().replace(/^<|>$/g, "");

/** A value for KQL inside $search: a phrase in escaped quotes when it holds a space. */
const kql = (value: string) => { const clean = value.replace(/["\\]/g, " ").trim(); return /\s/.test(clean) ? `\\"${clean}\\"` : clean; };
const day = (time: number) => new Date(time).toISOString().slice(0, 10);

/** The KQL Graph's $search takes for the conditions given, or nothing when there are none. */
export function graphSearch(search: MailSearch): string | undefined {
  const parts: string[] = [];
  if (search.from) parts.push(`from:${kql(search.from)}`);
  if (search.to) parts.push(`to:${kql(search.to)}`);
  if (search.subject) parts.push(`subject:${kql(search.subject)}`);
  if (search.body) parts.push(`body:${kql(search.body)}`);
  if (search.text) parts.push(kql(search.text));
  if (search.after !== undefined) parts.push(`received>=${day(search.after)}`);
  if (search.before !== undefined) parts.push(`received<=${day(search.before)}`);
  if (search.hasAttachment !== undefined) parts.push(`hasattachments:${search.hasAttachment}`);
  return parts.length ? parts.join(" AND ") : undefined;
}

export function microsoftProvider(credentials: MailCredentials, options: { fetch?: Fetch } = {}) {
  const fetcher = options.fetch ?? fetch;
  /** One's own mailbox is /me; one Microsoft 365 shares with them is /users/<address>, with their token. */
  const root = (access: MailboxAccess) => access.via ? `/users/${encodeURIComponent(access.address)}` : "/me";

  async function graph(workspace: string, access: MailboxAccess, path: string, init: RequestInit & { raw?: boolean } = {}): Promise<Response> {
    const base = `${(await credentials.endpoints(workspace)).graph}/v1.0`;
    let target = `${base}${path}`;
    if (/^https?:\/\//i.test(path)) {
      let parsedTarget: URL;
      let parsedBase: URL;
      try {
        parsedTarget = new URL(path);
        parsedBase = new URL(base);
      } catch {
        throw new WorkspaceError("forbidden", "Microsoft Graph pagination URL is invalid.", { detail: { reason: "PROVIDER_ENDPOINT_FORBIDDEN", endpoint: "graph" } });
      }
      if (parsedTarget.origin !== parsedBase.origin || parsedTarget.username || parsedTarget.password) {
        throw new WorkspaceError("forbidden", "Microsoft Graph pagination URL does not match the pinned Graph origin.", { detail: { reason: "PROVIDER_ENDPOINT_FORBIDDEN", endpoint: "graph" } });
      }
      target = parsedTarget.href;
    }
    const credential = await credentials.oauth(workspace, access);
    const ask = async (token: string) => {
      try {
        return await fetcher(target, {
          ...init, redirect: "error", headers: { accept: "application/json", ...init.headers as Record<string, string>, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        throw new WorkspaceError("unavailable", `Microsoft 365 does not answer: ${(error as Error).message}`, { retryable: true });
      }
    };
    let response = await ask(credential.token);
    if (response.status === 401) response = await ask(await credential.renew());
    if (response.status === 401) throw await credentials.lapse(workspace, await credentials.binding(workspace, access), "Microsoft no longer accepts the sign-in.");
    return response;
  }
  async function json<T>(workspace: string, access: MailboxAccess, path: string, init: RequestInit = {}, what = "the request"): Promise<T> {
    const response = await graph(workspace, access, path, init);
    if (response.ok) return (response.status === 202 || response.status === 204 ? {} : await response.json()) as T;
    const said = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    const message = said.error?.message ?? String(response.status);
    if (response.status === 403 || said.error?.code === "ErrorSendAsDenied" || said.error?.code === "ErrorAccessDenied") {
      throw new WorkspaceError("forbidden", `Microsoft 365 does not let you ${what} ${access.address}: ${message}`);
    }
    if (response.status === 404) throw new WorkspaceError("not_found", `Microsoft 365 has no such message in ${access.address}.`);
    throw new WorkspaceError("unavailable", `Microsoft 365 answered ${response.status} to ${what}: ${message}`, { retryable: response.status >= 500 || response.status === 429 });
  }

  const summaryOf = (message: GraphMessage): MailSummary => ({
    id: message.id, ...(message.conversationId ? { threadId: message.conversationId } : {}), ...(bare(message.internetMessageId) ? { messageId: bare(message.internetMessageId)! } : {}),
    from: addressOf(message.from), to: addressesOf(message.toRecipients), subject: message.subject ?? "", receivedAt: Date.parse(message.receivedDateTime ?? "") || 0,
    // Graph gives the sent date in UTC only: the sender's offset is not kept, as its regional abilities say (G7).
    ...(Date.parse(message.sentDateTime ?? "") ? { sent: { at: Date.parse(message.sentDateTime!) } } : {}),
    preview: previewOf(message.bodyPreview ?? ""), unread: message.isRead === false, starred: message.flag?.flagStatus === "flagged", hasAttachment: Boolean(message.hasAttachments),
  });

  function pageOf(found: GraphMessage[], total: number, position: number): ProviderMailPage {
    const fileLinkHeaders = new Map<string, string>();
    const messages = found.map(message => {
      const links = message.internetMessageHeaders?.find(header => header.name.toLowerCase() === fileLinksHeader.toLowerCase());
      const linkSource = links?.value ?? message.body?.content;
      if (linkSource) fileLinkHeaders.set(message.id, linkSource);
      const attachments = (message.attachments ?? []).filter(file => !file.isInline && (!file["@odata.type"] || file["@odata.type"] === "#microsoft.graph.fileAttachment")).map(file => ({
        blobId: message.id + "|" + file.id, name: file.name || "attachment", type: file.contentType || "application/octet-stream", size: file.size ?? 0,
      }));
      return { ...summaryOf(message), ...(attachments.length ? { attachments } : {}) };
    });
    return { messages, total, position, fileLinkHeaders };
  }

  async function folderIds(workspace: string, access: MailboxAccess) {
    const ids = new Map<string, MailFolder>();
    for (const folder of ["inbox", "sent", "drafts", "trash"] as const) {
      const found = await json<{ id?: string }>(workspace, access, `${root(access)}/mailFolders/${FOLDER[folder]}?$select=id`, {}, "read").catch(() => ({ id: undefined }));
      if (found.id) ids.set(found.id, folder);
    }
    return ids;
  }
  async function marked(workspace: string, access: MailboxAccess, folder: "sentitems" | "drafts", send: string) {
    const filter = `singleValueExtendedProperties/Any(ep: ep/id eq '${SEND_PROPERTY}' and ep/value eq '${send.replace(/'/g, "''")}')`;
    return (await json<{ value?: GraphMessage[] }>(workspace, access, `${root(access)}/mailFolders/${folder}/messages?$filter=${encodeURIComponent(filter)}&$select=id`, {}, "read")).value ?? [];
  }

  const provider: MailProvider & { probe(workspace: string, access: MailboxAccess): Promise<{ name?: string }> } = {
    kind: "microsoft",
    abilities: microsoftAbilities,
    regional: { sentDate: "instant", receivedDate: true, contentLanguage: false, storage: "provider" },
    async state() { return { configured: true, ready: true, server: "Microsoft 365" }; },
    async list(workspace, mailbox, query) {
      return (await provider.search(workspace, { address: mailbox }, { folder: "inbox", limit: query.limit })).messages;
    },
    async search(workspace, access, query): Promise<ProviderMailPage> {
      // Graph allows custom headers at creation. Reply drafts may instead have links in their editable body.
      const listSelect = SELECT + (query.folder === "drafts" ? ",body" : "") + ",internetMessageHeaders&$expand=attachments($select=id,name,contentType,size,isInline)";
      const position = query.position ?? 0;
      const where = !query.folder || query.folder === "all" ? `${root(access)}/messages` : `${root(access)}/mailFolders/${FOLDER[query.folder]}/messages`;
      const kqlQuery = graphSearch(query);
      if (!kqlQuery) {
        const answer = await json<{ value?: GraphMessage[]; "@odata.count"?: number; "@odata.nextLink"?: string }>(workspace, access,
          `${where}?$select=${listSelect}&$orderby=receivedDateTime desc&$top=${query.limit}&$skip=${position}&$count=true`, {}, "read");
        const messages = answer.value ?? [];
        return pageOf(messages, answer["@odata.count"] ?? position + messages.length + (answer["@odata.nextLink"] ? 1 : 0), position);
      }
      // $search answers newest first and has no $skip: its pages are followed (learn.microsoft.com, "search query parameter").
      const found: GraphMessage[] = [];
      let next: string | undefined = `${where}?$search=${encodeURIComponent(`"${kqlQuery}"`)}&$select=${listSelect}&$top=${Math.min(100, position + query.limit)}`;
      while (next && found.length < position + query.limit) {
        const answer: { value?: GraphMessage[]; "@odata.nextLink"?: string } = await json(workspace, access, next, {}, "search");
        // KQL's dates are days; the times asked are kept exactly here.
        found.push(...(answer.value ?? []).filter((message) => {
          const at = Date.parse(message.receivedDateTime ?? "");
          return (query.after === undefined || at >= query.after) && (query.before === undefined || at < query.before);
        }));
        next = answer["@odata.nextLink"];
      }
      return pageOf(found.slice(position, position + query.limit), found.length + (next ? 1 : 0), position);
    },
    async thread(workspace, access, id): Promise<MailThread | undefined> {
      let first: GraphMessage;
      try { first = await json<GraphMessage>(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}?$select=id,conversationId`, {}, "read"); } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
        throw error;
      }
      const select = `${SELECT},ccRecipients,bccRecipients,replyTo,isDraft,parentFolderId,body,internetMessageHeaders`;
      const filter = first.conversationId ? `$filter=${encodeURIComponent(`conversationId eq '${first.conversationId.replace(/'/g, "''")}'`)}&` : "";
      const page = first.conversationId ? await json<{ value: GraphMessage[]; "@odata.nextLink"?: string }>(workspace, access,
        `${root(access)}/messages?${filter}$select=${select}&$top=100`, { headers: { prefer: "outlook.body-content-type=\"text\"" } }, "read") : undefined;
      const listed = page ? page.value ?? [] : [await json<GraphMessage>(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}?$select=${select}`, { headers: { prefer: "outlook.body-content-type=\"text\"" } }, "read")];
      const folders = await folderIds(workspace, access);
      const messages: MailMessage[] = await Promise.all(listed.map(async (message) => {
        const files = message.hasAttachments
          ? (await json<{ value?: { id: string; name?: string; contentType?: string; size?: number }[] }>(workspace, access, `${root(access)}/messages/${encodeURIComponent(message.id)}/attachments?$select=id,name,contentType,size`, {}, "read")).value ?? []
          : [];
        const header = (name: string) => message.internetMessageHeaders?.find((entry) => entry.name.toLowerCase() === name)?.value;
        const text = message.body?.contentType?.toLowerCase() === "html" ? textOfHtml(message.body.content ?? "") : (message.body?.content ?? "").replace(/\r\n/g, "\n").trim();
        const folder = message.parentFolderId ? folders.get(message.parentFolderId) : undefined;
        return {
          ...summaryOf(message), threadId: message.conversationId ?? message.id, cc: addressesOf(message.ccRecipients), bcc: addressesOf(message.bccRecipients), replyTo: addressesOf(message.replyTo),
          text, preview: previewOf(text), attachments: files.map((file) => ({ blobId: `${message.id}|${file.id}`, name: file.name ?? "attachment", type: file.contentType ?? "application/octet-stream", size: file.size ?? 0 })),
          inReplyTo: [bare(header("in-reply-to"))].filter((entry): entry is string => Boolean(entry)), references: [...(header("references") ?? "").matchAll(/<([^<>]+)>/g)].map((match) => match[1]),
          draft: Boolean(message.isDraft), folders: [...folder ? [folder] : [], "all"],
        };
      }));
      messages.sort((left, right) => left.receivedAt - right.receivedAt);
      return { id: first.conversationId ?? id, subject: messages[0]?.subject ?? "", messages, historyComplete: Boolean(page?.value && !page["@odata.nextLink"]) };
    },
    async mark(workspace, access, messages, seen) {
      for (const id of messages) await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ isRead: seen }) }, "change mail in");
    },
    async star(workspace, access, id, change) {
      const path = `${root(access)}/messages/${encodeURIComponent(id)}`;
      const message = await json<GraphMessage>(workspace, access, `${path}?$select=flag`, {}, "read");
      await change(message.flag?.flagStatus === "flagged", async next => {
        await json(workspace, access, path, {
          method: "PATCH", headers: { "content-type": "application/json" },
          body: JSON.stringify({ flag: { flagStatus: next ? "flagged" : "notFlagged" } }),
        }, "change mail in");
      });
    },
    /** The message in its MIME form, which Graph gives as the message's $value (MAIL-040). */
    async original(workspace, access, id) {
      const response = await graph(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}/$value`, { headers: { accept: "message/rfc822" } });
      if (response.status === 404) throw new WorkspaceError("not_found", `Microsoft 365 has no such message in ${access.address}.`);
      if (response.status === 403) throw new WorkspaceError("forbidden", `Microsoft 365 does not let you read ${access.address}.`);
      if (!response.ok) throw new WorkspaceError("unavailable", `Microsoft 365 answered ${response.status} to reading the message.`, { retryable: response.status >= 500 });
      return new Uint8Array(await response.arrayBuffer());
    },
    async download(workspace, access, attachment: MailAttachment) {
      // Graph's ids are base64, which may hold a slash but never a bar.
      const at = attachment.blobId.indexOf("|");
      const [message, file] = [attachment.blobId.slice(0, at), attachment.blobId.slice(at + 1)];
      const found = await json<{ contentBytes?: string }>(workspace, access, `${root(access)}/messages/${encodeURIComponent(message)}/attachments/${encodeURIComponent(file ?? "")}`, {}, "read");
      if (found.contentBytes === undefined) throw new WorkspaceError("unsupported", "This attachment is an item or a link, not a file Microsoft 365 gives the bytes of.");
      return new Uint8Array(Buffer.from(found.contentBytes, "base64"));
    },
    /**
     * Sends as the mailbox: one's own, or one Microsoft 365 shares with them, where Microsoft decides whether they may
     * send as it and its refusal is answered as `forbidden` (MAT-07).
     */
    async send(workspace, mailbox, message: OutgoingMessage, sendOptions): Promise<SendOutcome> {
      const access = typeof mailbox === "string" ? { address: mailbox } : mailbox;
      const everyone = [...message.to, ...message.cc ?? [], ...message.bcc ?? []];
      const accepted = { send: message.send, messageId: message.messageId, state: "submitted" as const, recipients: everyone.map((address) => ({ address, state: "accepted" as const })) };
      if (sendOptions?.retry) {
        const sent = await marked(workspace, access, "sentitems", message.send);
        if (sent.length) return { ...accepted, submission: sent[0].id, found: true };
        for (const draft of await marked(workspace, access, "drafts", message.send)) {
          await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(draft.id)}`, { method: "DELETE" }, "change mail in").catch(() => undefined);
        }
      }
      const files = await Promise.all((message.attachments ?? []).map(async (file) => "bytes" in file ? file : { name: file.name, type: file.type, bytes: await provider.download(workspace, access, file) }));
      const large = files.find((file) => file.bytes.byteLength > ATTACHMENT_LIMIT);
      if (large) throw new WorkspaceError("unsupported", `${large.name} is larger than the 3 MB Microsoft Graph takes in one request; larger files need its upload sessions, which Mail does not use yet. Share it from Drive instead.`);
      const customMailHeaders = Object.entries(message.headers ?? {})
        .filter(([name]) => /^x-/i.test(name))
        .slice(0, 5)
        .map(([name, value]) => ({ name, value }));
      const agentHttpHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(message.headers ?? {})) {
        if (/^X-Open-Workspace-/i.test(key) || /^Auto-Submitted$/i.test(key)) agentHttpHeaders[key] = value;
      }
      const fields = {
        subject: message.subject, body: message.html ? { contentType: "HTML", content: message.html } : { contentType: "Text", content: message.text }, toRecipients: recipients(message.to), ccRecipients: recipients(message.cc), bccRecipients: recipients(message.bcc),
        ...(access.via ? { from: { emailAddress: { address: access.address } } } : {}),
        ...(customMailHeaders.length ? { internetMessageHeaders: customMailHeaders } : {}),
        singleValueExtendedProperties: [{ id: SEND_PROPERTY, value: message.send }],
      };
      // A reply is made from the message it answers, so that Microsoft 365 keeps the conversation and its headers.
      let original: string | undefined;
      if (message.inReplyTo) {
        const filter = encodeURIComponent(`internetMessageId eq '<${bare(message.inReplyTo)!.replace(/'/g, "''")}>'`);
        original = (await json<{ value?: GraphMessage[] }>(workspace, access, `${root(access)}/messages?$filter=${filter}&$select=id`, {}, "read").catch(() => ({ value: [] }))).value?.[0]?.id;
      }
      const draft = original
        ? await json<GraphMessage>(workspace, access, `${root(access)}/messages/${encodeURIComponent(original)}/createReply`, { method: "POST", ...(Object.keys(agentHttpHeaders).length ? { headers: agentHttpHeaders } : {}) }, "write in")
        : await json<GraphMessage>(workspace, access, `${root(access)}/messages`, { method: "POST", headers: { "content-type": "application/json", ...agentHttpHeaders }, body: JSON.stringify(fields) }, "write in");
      try {
        if (original) await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(draft.id)}`, { method: "PATCH", headers: { "content-type": "application/json", ...agentHttpHeaders }, body: JSON.stringify(fields) }, "write in");
        for (const file of files) {
          await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(draft.id)}/attachments`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: file.type, contentBytes: Buffer.from(file.bytes).toString("base64") }),
          }, "write in");
        }
        await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(draft.id)}/send`, { method: "POST", ...(Object.keys(agentHttpHeaders).length ? { headers: agentHttpHeaders } : {}) }, "send as");
      } catch (error) {
        // A send refused leaves no draft behind in the mailbox.
        await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(draft.id)}`, { method: "DELETE" }, "change mail in").catch(() => undefined);
        throw error;
      }
      return { ...accepted, submission: draft.id };
    },
    /** E2: each well-known folder's counts (mailFolder's totalItemCount and unreadItemCount); Microsoft 365 has no labels here. */
    async folders(workspace, access) {
      const folders: MailFolderCount[] = [];
      for (const folder of ["inbox", "sent", "drafts", "trash"] as const) {
        const found = await json<{ totalItemCount?: number; unreadItemCount?: number }>(workspace, access, `${root(access)}/mailFolders/${FOLDER[folder]}?$select=id,totalItemCount,unreadItemCount`, {}, "read").catch(() => undefined);
        if (found) folders.push({ folder, total: found.totalItemCount ?? 0, unread: found.unreadItemCount ?? 0 });
      }
      return { folders, labels: [] };
    },
    /** E2: Archive, Delete and Move to Inbox as Outlook's: a move to the well-known archive, deleteditems or inbox folder. */
    async move(workspace, access, messages, to) {
      const destinationId = to === "archive" ? "archive" : to === "spam" ? "junkemail" : to === "trash" ? "deleteditems" : "inbox";
      for (const id of messages) {
        await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}/move`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ destinationId }) }, "change mail in");
      }
    },
    /**
     * E2: a draft in Outlook's Drafts, made new each time (a reply's from the message it answers, so that Microsoft 365
     * keeps the conversation), with the files it keeps read from the draft it replaces, which then goes.
     */
    async saveDraft(workspace, access, draft: OutgoingDraft, replaces) {
      if (replaces) {
        const before = await json<GraphMessage>(workspace, access, `${root(access)}/messages/${encodeURIComponent(replaces)}?$select=id,isDraft`, {}, "read");
        if (!before.isDraft) throw new WorkspaceError("invalid_input", `The message ${replaces} is not a draft.`);
      }
      const files = await Promise.all((draft.attachments ?? []).map(async (file) => "bytes" in file ? file : { name: file.name, type: file.type, bytes: await provider.download(workspace, access, file) }));
      const large = files.find((file) => file.bytes.byteLength > ATTACHMENT_LIMIT);
      if (large) throw new WorkspaceError("unsupported", `${large.name} is larger than the 3 MB Microsoft Graph takes in one request. Share it from Drive instead.`);
      const fields = {
        subject: draft.subject, body: draft.html ? { contentType: "HTML", content: draft.html } : { contentType: "Text", content: draft.text }, toRecipients: recipients(draft.to), ccRecipients: recipients(draft.cc), bccRecipients: recipients(draft.bcc),
        ...(access.via ? { from: { emailAddress: { address: access.address } } } : {}),
      };
      let original: string | undefined;
      if (draft.inReplyTo) {
        const filter = encodeURIComponent(`internetMessageId eq '<${bare(draft.inReplyTo)!.replace(/'/g, "''")}>'`);
        original = (await json<{ value?: GraphMessage[] }>(workspace, access, `${root(access)}/messages?$filter=${filter}&$select=id`, {}, "read").catch(() => ({ value: [] }))).value?.[0]?.id;
      }
      const headers = Object.entries(draft.headers ?? {}).map(([name, value]) => ({ name, value }));
      const made = original
        ? await json<GraphMessage>(workspace, access, `${root(access)}/messages/${encodeURIComponent(original)}/createReply`, { method: "POST" }, "write in")
        : await json<GraphMessage>(workspace, access, `${root(access)}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...fields, ...(headers.length ? { internetMessageHeaders: headers } : {}) }) }, "write in");
      if (original) await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(made.id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(fields) }, "write in");
      const attachments: MailAttachment[] = [];
      for (const file of files) {
        const added = await json<{ id: string; size?: number }>(workspace, access, `${root(access)}/messages/${encodeURIComponent(made.id)}/attachments`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: file.type, contentBytes: Buffer.from(file.bytes).toString("base64") }),
        }, "write in");
        attachments.push({ blobId: `${made.id}|${added.id}`, name: file.name, type: file.type, size: added.size ?? file.bytes.byteLength });
      }
      if (replaces) await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(replaces)}`, { method: "DELETE" }, "change mail in").catch(() => undefined);
      return { id: made.id, attachments };
    },
    async discardDraft(workspace, access, id) {
      const found = await json<GraphMessage>(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}?$select=id,isDraft`, {}, "read").catch((error) => {
        if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
        throw error;
      });
      if (!found) return;
      if (!found.isDraft) throw new WorkspaceError("invalid_input", `The message ${id} is not a draft.`);
      await json(workspace, access, `${root(access)}/messages/${encodeURIComponent(id)}`, { method: "DELETE" }, "change mail in");
    },
    async createShared() { throw new WorkspaceError("unsupported", microsoftReasons.manageAccounts!); },
    async setSharedMember() { throw new WorkspaceError("unsupported", microsoftReasons.manageAccounts!); },
    async removeShared() { throw new WorkspaceError("unsupported", microsoftReasons.manageAccounts!); },
    async hasMailbox() { return false; },
    /** Whether Microsoft 365 lets the person read a mailbox it shares with them: its inbox is asked for with their token. */
    async probe(workspace, access) {
      await json(workspace, access, `${root(access)}/mailFolders/inbox?$select=id`, {}, "open");
      return {};
    },
  };
  return provider;
}
