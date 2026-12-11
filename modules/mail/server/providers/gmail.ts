import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  MailAbilities, MailAttachment, MailboxAccess, MailFolder, MailFolderCount, MailLabel, MailMessage, ProviderMailPage, MailProvider, MailSearch, MailSummary, MailThread, OutgoingDraft,
  OutgoingMessage, SendOutcome,
} from "@open-workspace/mail-contracts";
import type { MailCredentials } from "../accounts.ts";
import { fileLinksHeader } from "../list-files.ts";
import { languagesOf, sentDateOf } from "../dates.ts";
import { MAX_MIME_DEPTH, mimeFileName, addressesOf, messageIdsOf, parseMessage, previewOf, writeMessage } from "../mime.ts";

/*
 * Gmail through its API (E3; MAIL-007, MAT-06), as the person who signed in through the organization's application,
 * with their token and no one else's. A mailbox delegated to them in Gmail (MAIL-025) is reached at /users/<address>
 * with the token the organization's service account is given for it, once Google says the delegation holds (accounts.ts);
 * what they send there carries their own address as its Sender, as Gmail's "sent by" does. Messages are read whole in Gmail's raw format and parsed by mime.ts, so a file is
 * named by its place among the parts. List requests select MIME metadata without downloading body bytes.
 */

export const gmailAbilities: MailAbilities = {
  sharedMailboxes: true, sendAs: false, deliveryStatus: false, serverSearch: true, push: false, original: true, manageAccounts: false,
  drafts: true, labels: true, archive: true, trash: true, counts: true, stars: true, threadHistory: true,
};
export const gmailReasons: Partial<Record<keyof MailAbilities, string>> = {
  sendAs: "Sending as another address is set up in Gmail itself.",
  deliveryStatus: "Gmail does not say what became of a message after it took it.",
  push: "The workspace looks at the inbox for new mail every few seconds while Web Mail is open; Gmail's push through Cloud Pub/Sub is not used.",
  manageAccounts: "Gmail's accounts are managed at Google.",
};

/** Gmail's search has words for all of a message, not for its body alone (support.google.com/mail/answer/7190). */
export const gmailUnsupported = { body: "Gmail's search has no condition on the text alone: use Has the words, which looks at the whole message." };

const LABEL: Record<Exclude<MailFolder, "all">, string> = { inbox: "INBOX", sent: "SENT", drafts: "DRAFT", spam: "SPAM", trash: "TRASH" };
type Fetch = typeof fetch;
/** A label of the person's own: Gmail names them Label_<n>, its system labels in capitals (developers.google.com/gmail/api/guides/labels). */
const isUserLabel = (id: string) => /^Label_/.test(id);
interface GmailLabel { id: string; name: string; type?: "system" | "user"; messagesTotal?: number; messagesUnread?: number }
interface GmailDraft { id: string; message?: { id: string; threadId?: string } }
interface GmailPart {
  mimeType?: string; filename?: string; headers?: { name: string; value: string }[]; body?: { size?: number }; parts?: GmailPart[];
}
const headerOf = (part: GmailPart | undefined, name: string) => part?.headers?.find(header => header.name.toLowerCase() === name.toLowerCase())?.value;

// Gmail's partial response selects MIME structure, never body.data (including small inline attachments).
const partFields = "mimeType,filename,headers(name,value),body(size)";
let structureFields = partFields;
for (let depth = 0; depth < MAX_MIME_DEPTH - 1; depth++) structureFields = partFields + ",parts(" + structureFields + ")";
const listFields = "id,threadId,labelIds,snippet,internalDate,payload(" + structureFields + ")";

function filesOf(id: string, part: GmailPart, path = ""): MailAttachment[] {
  const type = part.mimeType?.toLowerCase() ?? "text/plain";
  if (type.startsWith("multipart/")) {
    return (part.parts ?? []).flatMap((child, i) => filesOf(id, child, path ? path + "." + (i + 1) : String(i + 1)));
  }
  const disposition = headerOf(part, "Content-Disposition")?.split(";")[0].toLowerCase().trim();
  if (disposition !== "attachment" && headerOf(part, "Content-ID")) return [];
  const name = mimeFileName(type, disposition, part.filename);
  if (!name) return [];
  return [{ blobId: id + "/" + (path || "1"), name, type, size: part.body?.size ?? 0 }];
}

interface GmailMessage { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; raw?: string; payload?: GmailPart }

/** A value for Gmail's search: quoted when it holds a space, without the quotes it cannot hold. */
const term = (value: string) => { const clean = value.replace(/"/g, " ").trim(); return /\s/.test(clean) ? `"${clean}"` : clean; };

export function gmailQuery(search: MailSearch): string {
  const parts: string[] = [];
  if (search.folder && search.folder !== "all") parts.push(`in:${search.folder === "drafts" ? "drafts" : search.folder}`);
  if (search.from) parts.push(`from:${term(search.from)}`);
  if (search.to) parts.push(`to:${term(search.to)}`);
  if (search.subject) parts.push(`subject:${term(search.subject)}`);
  if (search.text) parts.push(term(search.text));
  // Gmail takes seconds since 1970 for after: and before: (support.google.com/mail/answer/7190).
  if (search.after !== undefined) parts.push(`after:${Math.floor(search.after / 1000)}`);
  if (search.before !== undefined) parts.push(`before:${Math.floor(search.before / 1000)}`);
  if (search.hasAttachment === true) parts.push("has:attachment");
  if (search.hasAttachment === false) parts.push("-has:attachment");
  return parts.join(" ");
}

export function gmailProvider(credentials: MailCredentials, options: { fetch?: Fetch } = {}): MailProvider {
  const fetcher = options.fetch ?? fetch;

  async function api<T>(workspace: string, access: MailboxAccess, path: string, init: RequestInit = {}): Promise<T> {
    // One's own mailbox is "me"; a delegated one is named, with the token the service account was given for it.
    const base = `${(await credentials.endpoints(workspace)).gmail}/gmail/v1/users/${access.via ? encodeURIComponent(access.address) : "me"}`;
    const credential = await credentials.oauth(workspace, access);
    const ask = async (token: string) => {
      try {
        return await fetcher(`${base}${path}`, { ...init, redirect: "error", headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
      } catch (error) {
        throw new WorkspaceError("unavailable", `Gmail does not answer: ${(error as Error).message}`, { retryable: true });
      }
    };
    let response = await ask(credential.token);
    if (response.status === 401) response = await ask(await credential.renew());
    if (response.status === 401) throw await credentials.lapse(workspace, await credentials.binding(workspace, access), "Google no longer accepts the sign-in.");
    if (response.status === 404) throw new WorkspaceError("not_found", "Gmail has no such message or label.");
    if (response.status === 409) throw new WorkspaceError("conflict", "Gmail has a label of that name already.");
    if (response.status === 403) {
      const said = await response.json().catch(() => ({})) as { error?: { message?: string } };
      throw new WorkspaceError("forbidden", `Gmail refused: ${said.error?.message ?? "403"}.`);
    }
    if (!response.ok) throw new WorkspaceError("unavailable", `Gmail answered ${response.status}.`, { retryable: response.status >= 500 || response.status === 429 });
    return (response.status === 204 ? {} : await response.json()) as T;
  }

  const summaryOf = (message: GmailMessage): MailSummary => {
    const header = (name: string) => headerOf(message.payload, name);
    const attachments = message.payload ? filesOf(message.id, message.payload) : [];
    const messageId = messageIdsOf(header("Message-ID"))[0];
    return {
      id: message.id, threadId: message.threadId, ...(messageId ? { messageId } : {}), from: addressesOf(header("From"))[0] ?? "", to: addressesOf(header("To")),
      subject: header("Subject") ?? "", receivedAt: Number(message.internalDate ?? 0), ...(sentDateOf(header("Date")) ? { sent: sentDateOf(header("Date")) } : {}),
      ...(attachments.length ? { hasAttachment: true, attachments } : {}),
      preview: message.snippet ?? "", unread: (message.labelIds ?? []).includes("UNREAD"), starred: (message.labelIds ?? []).includes("STARRED"), labels: (message.labelIds ?? []).filter(isUserLabel),
    };
  };
  async function full(workspace: string, access: MailboxAccess, id: string): Promise<{ message: MailMessage; raw: Buffer }> {
    const found = await api<GmailMessage>(workspace, access, `/messages/${encodeURIComponent(id)}?format=raw`);
    const raw = Buffer.from(found.raw ?? "", "base64url");
    const parsed = parseMessage(raw);
    const labels = found.labelIds ?? [];
    const folders = (Object.entries(LABEL) as [MailFolder, string][]).filter(([, label]) => labels.includes(label)).map(([folder]) => folder);
    const messageId = messageIdsOf(parsed.header("message-id"))[0];
    return {
      raw,
      message: {
        id: found.id, threadId: found.threadId, ...(messageId ? { messageId } : {}), from: addressesOf(parsed.header("from"))[0] ?? "", to: addressesOf(parsed.header("to")),
        cc: addressesOf(parsed.header("cc")), bcc: addressesOf(parsed.header("bcc")), replyTo: addressesOf(parsed.header("reply-to")), subject: parsed.header("subject") ?? "",
        receivedAt: Number(found.internalDate ?? 0), ...(sentDateOf(parsed.header("date")) ? { sent: sentDateOf(parsed.header("date")) } : {}),
        ...(languagesOf(parsed.header("content-language")) ? { language: languagesOf(parsed.header("content-language")) } : {}),
        preview: previewOf(parsed.text), unread: labels.includes("UNREAD"), starred: labels.includes("STARRED"), labels: labels.filter(isUserLabel), text: parsed.text,
        attachments: parsed.attachments.map((file) => ({ blobId: `${found.id}/${file.part}`, name: file.name, type: file.type, size: file.size, ...(file.cid ? { cid: file.cid } : {}), ...(file.inline ? { inline: true } : {}) })),
        ...(parsed.html ? { html: parsed.html } : {}),
        hasAttachment: parsed.attachments.length > 0, inReplyTo: messageIdsOf(parsed.header("in-reply-to")), references: messageIdsOf(parsed.header("references")),
        draft: labels.includes("DRAFT"), folders: labels.includes("TRASH") ? folders : [...folders, "all"],
      },
    };
  }
  async function ids(workspace: string, access: MailboxAccess, q: string, wanted: number, label?: string) {
    const found: string[] = [];
    let page: string | undefined;
    let estimate = 0;
    do {
      const params = new URLSearchParams({ maxResults: String(Math.min(500, wanted - found.length)), ...(q ? { q } : {}), ...(label ? { labelIds: label } : {}), ...(page ? { pageToken: page } : {}) });
      const answer = await api<{ messages?: { id: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(workspace, access, `/messages?${params}`);
      found.push(...(answer.messages ?? []).map((entry) => entry.id));
      estimate = answer.resultSizeEstimate ?? found.length;
      page = answer.nextPageToken;
    } while (page && found.length < wanted);
    return { found, more: Boolean(page), estimate };
  }

  const unsupported = () => { throw new WorkspaceError("unsupported", gmailReasons.sharedMailboxes!); };
  const post = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const labelOf = (label: GmailLabel): MailLabel => ({ id: label.id, name: label.name, total: label.messagesTotal ?? 0, unread: label.messagesUnread ?? 0 });
  /** The draft whose message is this one: Gmail names a draft apart from its message (developers.google.com/gmail/api/guides/drafts). */
  async function draftWith(workspace: string, access: MailboxAccess, message: string) {
    for (let page: string | undefined, first = true; first || page; first = false) {
      const answer = await api<{ drafts?: GmailDraft[]; nextPageToken?: string }>(workspace, access, `/drafts?maxResults=500${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      const found = (answer.drafts ?? []).find((draft) => draft.message?.id === message);
      if (found) return found;
      page = answer.nextPageToken;
    }
    return undefined;
  }

  // A message can disappear after Gmail lists its ID. Keep the rest of the page.
  async function listedMessages(workspace: string, access: MailboxAccess, page: string[], projection: string) {
    const messages = await Promise.all(page.map(async id => {
      try {
        return await api<GmailMessage>(workspace, access, `/messages/${encodeURIComponent(id)}?${projection}`);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
        throw error;
      }
    }));
    return messages.filter(message => message !== undefined);
  }

  const provider: MailProvider = {
    kind: "gmail",
    abilities: gmailAbilities,
    regional: { sentDate: "offset", receivedDate: true, contentLanguage: true, storage: "provider" },
    unsupportedConditions: gmailUnsupported,
    async state() { return { configured: true, ready: true, server: "Gmail" }; },
    async list(workspace, mailbox, query) {
      return (await provider.search(workspace, { address: mailbox }, { folder: "inbox", limit: query.limit })).messages;
    },
    async inboxChanges(workspace, access, limit, known) {
      const { found } = await ids(workspace, access, gmailQuery({ folder: "inbox", limit }), limit);
      const messages = await listedMessages(workspace, access, found.filter(id => !known?.has(id)), "format=metadata&fields=id,internalDate");
      return messages.map(message => ({ id: message.id, receivedAt: Number(message.internalDate ?? 0) }));
    },
    async search(workspace, access, query): Promise<ProviderMailPage> {
      const position = query.position ?? 0;
      // Within a label, Gmail's labelIds narrows the list; its search leaves the Trash and spam out unless asked (support.google.com/mail/answer/7190).
      const { found, more, estimate } = await ids(workspace, access, gmailQuery(query.label ? { ...query, folder: "all" } : query), position + query.limit, query.label);
      const page = found.slice(position, position + query.limit);
      const messages = await listedMessages(workspace, access, page, `format=full&fields=${encodeURIComponent(listFields)}`);
      // Gmail gives an estimate of how many there are while more pages remain (developers.google.com/gmail/api).
      const fileLinkHeaders = new Map(messages.map(message => [message.id, headerOf(message.payload, fileLinksHeader) ?? ""]));
      return { messages: messages.map(summaryOf), fileLinkHeaders, total: more ? Math.max(estimate, found.length + 1) : found.length, position };
    },
    async thread(workspace, access, id): Promise<MailThread | undefined> {
      let first: GmailMessage;
      try { first = await api<GmailMessage>(workspace, access, `/messages/${encodeURIComponent(id)}?format=minimal`); } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
        throw error;
      }
      const thread = await api<{ id: string; messages?: GmailMessage[] }>(workspace, access, `/threads/${encodeURIComponent(first.threadId)}?format=minimal`);
      const messages = await Promise.all((thread.messages ?? [first]).map(async (entry) => (await full(workspace, access, entry.id)).message));
      messages.sort((left, right) => left.receivedAt - right.receivedAt);
      return { id: thread.id, subject: messages[0]?.subject ?? "", messages, historyComplete: Boolean(thread.messages?.length) };
    },
    async mark(workspace, access, messages, seen) {
      await api(workspace, access, "/messages/batchModify", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: messages, ...(seen ? { removeLabelIds: ["UNREAD"] } : { addLabelIds: ["UNREAD"] }) }),
      });
    },
    async star(workspace, access, id, change) {
      const path = `/messages/${encodeURIComponent(id)}`;
      const message = await api<GmailMessage>(workspace, access, `${path}?format=minimal&fields=id,labelIds`);
      await change(Boolean(message.labelIds?.includes("STARRED")), async next => {
        await api(workspace, access, `${path}/modify`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(next ? { addLabelIds: ["STARRED"] } : { removeLabelIds: ["STARRED"] }),
        });
      });
    },
    async download(workspace, access, attachment: MailAttachment) {
      const at = attachment.blobId.indexOf("/");
      const { raw } = await full(workspace, access, attachment.blobId.slice(0, at));
      const file = parseMessage(raw).attachments.find((entry) => entry.part === attachment.blobId.slice(at + 1));
      if (!file) throw new WorkspaceError("not_found", "The message has no such file.");
      return file.bytes;
    },
    /**
     * Sends as the mailbox's address: the person's own, or one delegated to them, with their own as its Sender. Tried
     * again, the message is looked for in the sent mail by its Message-ID first.
     */
    async send(workspace, mailbox, message: OutgoingMessage, sendOptions): Promise<SendOutcome> {
      const access = typeof mailbox === "string" ? { address: mailbox } : mailbox;
      const recipients = [...message.to, ...message.cc ?? [], ...message.bcc ?? []];
      if (sendOptions?.retry) {
        const found = await ids(workspace, access, `in:sent rfc822msgid:${message.messageId}`, 1);
        if (found.found.length) return { send: message.send, messageId: message.messageId, submission: found.found[0], state: "submitted", recipients: recipients.map((address) => ({ address, state: "accepted" })), found: true };
      }
      const files = await Promise.all((message.attachments ?? []).map(async (file) => "bytes" in file ? file : { name: file.name, type: file.type, bytes: await provider.download(workspace, access, file) }));
      const raw = writeMessage(message, files, { bcc: true, ...(access.via ? { sender: access.via } : {}) });
      let threadId: string | undefined;
      if (message.inReplyTo) threadId = (await ids(workspace, access, `rfc822msgid:${message.inReplyTo}`, 1).then(async (answer) => answer.found[0] ? (await api<GmailMessage>(workspace, access, `/messages/${answer.found[0]}?format=minimal`)).threadId : undefined).catch(() => undefined));
      const agentHttpHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(message.headers ?? {})) {
        if (key.toLowerCase() !== fileLinksHeader.toLowerCase() && (/^X-Open-Workspace-/i.test(key) || /^Auto-Submitted$/i.test(key))) agentHttpHeaders[key] = value;
      }
      const sent = await api<{ id: string }>(workspace, access, "/messages/send", { method: "POST", headers: { "content-type": "application/json", ...agentHttpHeaders }, body: JSON.stringify({ raw: raw.toString("base64url"), ...(threadId ? { threadId } : {}) }) });
      // Gmail takes a message for every recipient or refuses it whole; what happens after is not said (deliveryStatus).
      return { send: message.send, messageId: message.messageId, submission: sent.id, state: "submitted", recipients: recipients.map((address) => ({ address, state: "accepted" })) };
    },
    /** E2: Gmail's counts are its labels' (users.labels.get): its folders are system labels, its labels the person's own. */
    async folders(workspace, access) {
      const listed = (await api<{ labels?: GmailLabel[] }>(workspace, access, "/labels")).labels ?? [];
      const counted = await Promise.all(listed.filter((label) => Object.values(LABEL).includes(label.id) || isUserLabel(label.id))
        .map((label) => api<GmailLabel>(workspace, access, `/labels/${encodeURIComponent(label.id)}`)));
      const folders: MailFolderCount[] = (Object.entries(LABEL) as [MailFolder, string][]).flatMap(([folder, id]) => {
        const label = counted.find((entry) => entry.id === id);
        return label ? [{ folder, total: label.messagesTotal ?? 0, unread: label.messagesUnread ?? 0 }] : [];
      });
      return { folders, labels: counted.filter((label) => isUserLabel(label.id)).map(labelOf).sort((left, right) => left.name.localeCompare(right.name)) };
    },
    async createLabel(workspace, access, name) {
      return labelOf(await api<GmailLabel>(workspace, access, "/labels", post({ name, labelListVisibility: "labelShow", messageListVisibility: "show" })));
    },
    async renameLabel(workspace, access, label, name) {
      if (!isUserLabel(label)) throw new WorkspaceError("not_found", `The mailbox has no label ${label}.`);
      return labelOf(await api<GmailLabel>(workspace, access, `/labels/${encodeURIComponent(label)}`, post({ name }, "PATCH")));
    },
    /** Gmail takes a deleted label off its messages, which stay in All Mail (support.google.com/mail/answer/118708). */
    async deleteLabel(workspace, access, label) {
      if (!isUserLabel(label)) throw new WorkspaceError("not_found", `The mailbox has no label ${label}.`);
      await api(workspace, access, `/labels/${encodeURIComponent(label)}`, { method: "DELETE" });
    },
    async label(workspace, access, messages, add, remove) {
      const unknown = [...add, ...remove].filter((id) => !isUserLabel(id));
      if (unknown.length) throw new WorkspaceError("not_found", `The mailbox has no label ${unknown.join(", ")}.`);
      await api(workspace, access, "/messages/batchModify", post({ ids: messages, addLabelIds: add, removeLabelIds: remove }));
    },
    /** Archive takes INBOX off; Delete is Gmail's trash, which Move to Inbox undoes (users.messages.trash, untrash). */
    async move(workspace, access, messages, to) {
      if (to === "archive") return void await api(workspace, access, "/messages/batchModify", post({ ids: messages, removeLabelIds: ["INBOX"] }));
      if (to === "spam") return void await api(workspace, access, "/messages/batchModify", post({ ids: messages, addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] }));
      for (const id of messages) await api(workspace, access, `/messages/${encodeURIComponent(id)}/${to === "trash" ? "trash" : "untrash"}`, { method: "POST" });
      if (to === "inbox") await api(workspace, access, "/messages/batchModify", post({ ids: messages, addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] }));
    },
    /** E2: a draft as Gmail keeps them (users.drafts.create, update): its files are read from the draft it replaces first. */
    async saveDraft(workspace, access, draft: OutgoingDraft, replaces) {
      const before = replaces ? await draftWith(workspace, access, replaces) : undefined;
      if (replaces && !before) throw new WorkspaceError("invalid_input", `The message ${replaces} is not a draft.`);
      const files = await Promise.all((draft.attachments ?? []).map(async (file) => "bytes" in file ? file : { name: file.name, type: file.type, bytes: await provider.download(workspace, access, file) }));
      const raw = writeMessage(draft, files, { bcc: true, ...(access.via ? { sender: access.via } : {}) });
      let threadId: string | undefined;
      if (draft.inReplyTo) threadId = await ids(workspace, access, `rfc822msgid:${draft.inReplyTo}`, 1).then(async (answer) => answer.found[0] ? (await api<GmailMessage>(workspace, access, `/messages/${answer.found[0]}?format=minimal`)).threadId : undefined).catch(() => undefined);
      const message = { raw: raw.toString("base64url"), ...(threadId ? { threadId } : {}) };
      const saved = before
        ? await api<GmailDraft>(workspace, access, `/drafts/${encodeURIComponent(before.id)}`, post({ id: before.id, message }, "PUT"))
        : await api<GmailDraft>(workspace, access, "/drafts", post({ message }));
      const id = saved.message?.id;
      if (!id) throw new WorkspaceError("unavailable", "Gmail kept the draft without saying its message.");
      return { id, attachments: parseMessage(raw).attachments.map((file) => ({ blobId: `${id}/${file.part}`, name: file.name, type: file.type, size: file.size })) };
    },
    async discardDraft(workspace, access, id) {
      const draft = await draftWith(workspace, access, id);
      if (draft) return void await api(workspace, access, `/drafts/${encodeURIComponent(draft.id)}`, { method: "DELETE" });
      const message = await api<GmailMessage>(workspace, access, `/messages/${encodeURIComponent(id)}?format=minimal`).catch((error) => {
        if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
        throw error;
      });
      if (message) throw new WorkspaceError("invalid_input", `The message ${id} is not a draft.`);
    },
    createShared: unsupported, setSharedMember: unsupported, removeShared: unsupported,
    async hasMailbox() { return false; },
    /** The message as Gmail keeps it, in its raw format (MAIL-040). */
    async original(workspace, access, id) { return new Uint8Array((await full(workspace, access, id)).raw); },
  };
  return provider;
}
