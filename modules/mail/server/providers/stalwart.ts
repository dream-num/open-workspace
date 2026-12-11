import { fileLinksHeader, listedAttachments } from "../list-files.ts";
import { readMailEvents } from "./jmap-events.ts";
import { randomUUID } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { sanitizeFolderName, type DeliveryStatus, type MailAbilities, type MailStarChange, type MailAttachment, type MailboxAccess, type MailFolder, type MailFolderList, type MailLabel, type MailMessage, type MailMove, type ProviderMailPage, type MailProvider, type MailProviderState, type MailSearch,
  type MailSummary, type MailThread, type OutgoingDraft, type OutgoingMessage, type RecipientOutcome, type ReportedDelivery, type SendOutcome,
} from "@open-workspace/mail-contracts";
import type { SenderSignature } from "@open-workspace/mail-contracts/signature";
import { nativeVacation } from "./vacation.ts";
import { languagesOf, sentDateOfJmap } from "../dates.ts";
import { textOfHtml } from "../text.ts";

/*
 * Stalwart over JMAP (MAIL-002; RFC 8620, RFC 8621; decision 0027). The workspace's server is the only one that talks
 * to the instance: the page never does, and the credential stays here (MAIL-003, MAIL-063).
 *
 * Mail is read and sent over JMAP as the person whose mailbox it is, with Stalwart's master login: the instance's
 * administrator signs in as `<address>%<administrator>` with the administrator's secret and acts as that account, so
 * the workspace keeps one credential per instance and none per person (modules/mail/DESIGN.md, "Open"). Accounts and
 * domains are managed through Stalwart 1.x's management objects, which it serves over JMAP too (`x:Domain`,
 * `x:Account`, capability `urn:stalwart:jmap`). Written against Stalwart 1.2.0's sources and tested against the
 * stand-in in tests/support/jmap-server.mjs, not against a running Stalwart.
 */

export interface StalwartConnection {
  /** Where the workspace's server reaches the instance, such as http://127.0.0.1:8025. */
  url: string;
  /** The administrator the workspace signs in as. */
  user: string;
  secret: string;
}

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const STALWART = "urn:stalwart:jmap";

/** What Stalwart can do, as the workspace uses it (MAIL-001). Delivery status and push come with E4 and K2. */
export const stalwartAbilities: MailAbilities = {
  sharedMailboxes: true, sendAs: true, deliveryStatus: true, serverSearch: true, push: true, original: true, manageAccounts: true,
  drafts: true, labels: true, archive: true, trash: true, counts: true, stars: true, threadHistory: true,
};

type Invocation = [string, Record<string, unknown>, string];
interface JmapMailbox { id: string; name: string; role?: string | null; totalEmails?: number; unreadEmails?: number }
interface Session {
  apiUrl: string;
  accountId: string;
  eventSourceUrl?: string;
  /** Where blobs go up and come down, as paths with `{accountId}`, `{blobId}`, `{name}` and `{type}` in them. */
  uploadUrl: string;
  downloadUrl: string;
  /** Every account the login sees: its own, and the groups it belongs to, by their names. */
  accounts: Record<string, { name: string; isPersonal?: boolean; accountCapabilities?: Record<string, unknown> }>;
}
type Fetch = typeof fetch;

/** The properties a list shows, and the ones reading a message adds. */
const SUMMARY = ["id", "threadId", "messageId", "from", "to", "subject", "receivedAt", "sentAt", "preview", "keywords", "hasAttachment", "mailboxIds", "attachments", `header:${fileLinksHeader}:asText`];
const FULL = [...SUMMARY, "cc", "bcc", "replyTo", "inReplyTo", "references", "mailboxIds", "textBody", "htmlBody", "bodyValues", "header:Content-Language", "header:X-Open-Workspace-AI-Generated"];
interface JmapAddress { email: string; name?: string | null }
interface JmapPart { partId?: string | null; blobId?: string | null; type?: string; name?: string | null; size?: number; cid?: string | null; disposition?: string | null; language?: string[] | null }
interface JmapEmail {
  id: string; threadId?: string; messageId?: string[] | null; from?: JmapAddress[] | null; to?: JmapAddress[] | null; cc?: JmapAddress[] | null; bcc?: JmapAddress[] | null;
  replyTo?: JmapAddress[] | null; subject?: string | null; receivedAt: string; sentAt?: string | null; preview?: string; keywords?: Record<string, boolean>; hasAttachment?: boolean;
  inReplyTo?: string[] | null; references?: string[] | null; mailboxIds?: Record<string, boolean>; textBody?: JmapPart[]; htmlBody?: JmapPart[]; attachments?: JmapPart[];
  "header:X-Open-Workspace-File-Links:asText"?: string | null;
  "header:Content-Language"?: string | null;
  "header:X-Open-Workspace-AI-Generated"?: string | null;
  bodyValues?: Record<string, { value: string }>;
}
const emails = (list: JmapAddress[] | null | undefined) => (list ?? []).map((entry) => entry.email.toLowerCase());
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
/** One recipient's delivery as a JMAP submission reports it (RFC 8621, section 7). */
interface JmapDelivery { smtpReply?: string; delivered?: "queued" | "yes" | "no" | "unknown"; displayed?: string }
/**
 * MAIL-030's state of a recipient from a submission's delivery status: a permanent refusal or `no` bounced, a temporary
 * one retrying, `queued` waiting, `yes` delivered to a mailbox of the instance itself or accepted by the receiving server.
 */
export function deliveryOf(entry: JmapDelivery | undefined, local: boolean): { status: DeliveryStatus; reason?: string } | undefined {
  if (!entry) return undefined;
  const reply = entry.smtpReply?.trim();
  if (entry.delivered === "no" || reply?.startsWith("5")) return { status: "bounced", ...(reply ? { reason: reply } : {}) };
  if (reply?.startsWith("4")) return { status: "retrying", reason: reply };
  if (entry.delivered === "queued") return { status: "queued" };
  if (entry.delivered === "yes") return { status: local ? "delivered" : "accepted" };
  return { status: "accepted" };
}

/** Read the RCPT replies for this submission in the same JMAP request. The set response need only contain its ID. */
const readNewSubmission = (accountId: string): Invocation => ["EmailSubmission/get", {
  accountId, ids: ["#submission"], properties: ["id", "deliveryStatus"],
}, "recipientReplies"];

function submissionOutcome(recipients: string[], local: Set<string>, statuses?: Record<string, JmapDelivery>, refusal?: string) {
  const outcomes: RecipientOutcome[] = recipients.map((address) => {
    if (refusal) return { address, state: "refused", reply: refusal, status: "bounced" };
    const entry = statuses?.[address];
    const delivery = deliveryOf(entry, local.has(domainOf(address)));
    const reply = entry?.smtpReply?.trim();
    return { address, state: delivery?.status === "bounced" ? "refused" : "accepted",
      ...(reply ? { reply } : {}), ...(delivery ? { status: delivery.status } : {}) };
  });
  const accepted = outcomes.filter((entry) => entry.state === "accepted").length;
  const state: SendOutcome["state"] = accepted === outcomes.length ? "submitted" : accepted ? "partial" : "refused";
  return { state, recipients: outcomes };
}

/**
 * One recipient of a message in Stalwart's queue (`x:QueuedMessage`, its Community edition's management object; the
 * delivery history, `x:Trace`, is its Enterprise edition's). A status is a variant, named by `@type`.
 */
interface QueuedRecipient {
  retryCount?: number;
  retryDue?: string;
  status?: string | {
    "@type"?: string; responseHostname?: string | null; responseCode?: number | null; responseEnhanced?: string | null; responseMessage?: string | null;
    errorType?: string; errorMessage?: string | null;
  };
}
interface QueuedMessage { id: string; createdAt?: string; returnPath?: string; envId?: string | null; recipients?: Record<string, QueuedRecipient> }
/** How long after a submission its message may appear in the queue, to join the two by sender, recipients and time. */
const QUEUE_WINDOW_MS = 15 * 60_000;

/** A submission's envelope as JMAP gives it back (RFC 8621, section 7). */
interface JmapEnvelope { mailFrom?: { email?: string; parameters?: Record<string, string | null> | null }; rcptTo?: { email: string }[] }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The envelope id a send is submitted with (RFC 3461's ENVID, MAIL-031): the send's own id where it is one the
 * workspace could have made, a UUID, and otherwise a new random UUID kept with the send's outcome. A send's id may be
 * chosen by its caller and could name a person or a subject, and the ENVID travels with the message to every server
 * on its way and comes back in delivery status notifications (Original-Envelope-Id), so it is never anything but an
 * opaque id. A UUID is also within the 100 characters of xtext RFC 3461 allows, with no character to encode.
 */
export function envIdOf(send: string) {
  return UUID.test(send) ? send : randomUUID();
}

/**
 * What Stalwart's queue says of each recipient of one message (MAIL-031): the tries, the next one, the server that
 * answered, and a state where it is surer than the submission's (a completed delivery, a temporary or permanent
 * failure). A recipient still only scheduled keeps the submission's state.
 */
export function queuedDeliveryOf(entry: QueuedMessage, recipient: string, local: boolean): Omit<ReportedDelivery, "recipient" | "status"> & { status?: DeliveryStatus } {
  const found = Object.entries(entry.recipients ?? {}).find(([address]) => address.toLowerCase() === recipient)?.[1];
  if (!found) return {};
  const variant = typeof found.status === "string" ? { "@type": found.status } : found.status ?? {};
  const kind = variant["@type"] ?? "Scheduled";
  const answer = [variant.responseCode, variant.responseEnhanced, variant.responseMessage].filter((part) => part !== undefined && part !== null && part !== "").join(" ").trim();
  const reason = answer || variant.errorMessage?.trim() || variant.errorType;
  const next = Date.parse(found.retryDue ?? "");
  const base = {
    queue: entry.id, ...(typeof found.retryCount === "number" ? { tries: found.retryCount } : {}),
    ...(variant.responseHostname ? { host: variant.responseHostname } : {}),
  };
  if (kind === "Completed") return { ...base, status: local ? "delivered" : "accepted" };
  if (kind === "PermanentFailure") return { ...base, status: "bounced", ...(reason ? { reason } : {}) };
  if (kind === "TemporaryFailure") return { ...base, status: "retrying", ...(reason ? { reason } : {}), ...(Number.isFinite(next) ? { nextAt: next } : {}) };
  return { ...base, ...(Number.isFinite(next) ? { nextAt: next } : {}) };
}

/** A Message-ID as JMAP keeps it: without its angle brackets. */
const bareId = (messageId: string) => messageId.trim().replace(/^<|>$/g, "");

/** The path of a session's address with its variables filled in; the address itself is the workspace's (see session). */
function fill(template: string, values: Record<string, string>) {
  const path = template.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  return path.replace(/\{(\w+)\}/g, (_whole, name: string) => encodeURIComponent(values[name] ?? ""));
}

/** How long one call to the instance may take before it is given up as not answering. */
const TIMEOUT_MS = 10_000;

const unavailable = (message: string) => new WorkspaceError("unavailable", message);

export function stalwartClient(connection: StalwartConnection, options: { fetch?: Fetch; timeoutMs?: number } = {}) {
  const fetcher = options.fetch ?? fetch;
  const base = connection.url.replace(/\/+$/, "");
  const authorization = (login: string) => `Basic ${Buffer.from(`${login}:${connection.secret}`).toString("base64")}`;
  /** The master login that acts as one account. */
  const as = (address: string) => `${address.trim().toLowerCase()}%${connection.user}`;

  async function http(path: string, login: string, init: RequestInit = {}) {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        ...init, headers: { accept: "application/json", ...init.headers as Record<string, string>, authorization: authorization(login) },
        signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch (error) {
      throw unavailable(`The mail server at ${base} does not answer: ${(error as Error).message}.`);
    }
    if (response.status === 401) throw unavailable("The mail server refused the workspace's administrator credentials. Check the user and secret in Admin › Apps › Mail.");
    return response;
  }

  async function call(login: string, apiPath: string, using: string[], methodCalls: Invocation[]): Promise<Invocation[]> {
    let response: Response;
    try {
      response = await http(apiPath, login, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ using: [CORE, ...using], methodCalls }) });
    } catch (error) {
      // A request that may have reached the instance and was not answered in time is said as such: a send may have gone.
      if (error instanceof WorkspaceError && /aborted|timeout/i.test(error.message)) throw new WorkspaceError("unavailable", `The mail server did not answer in time: ${error.message}`, { retryable: true });
      throw error;
    }
    if (!response.ok) throw unavailable(`The mail server answered ${response.status} to a JMAP request.`);
    const answer = await response.json() as { methodResponses?: Invocation[] };
    const responses = answer.methodResponses ?? [];
    // A refused create has no #submission for its dependent read. Keep the original refusal for the sender.
    const declined = responses.some(([method, value]) => method === "EmailSubmission/set" && (value.notCreated as Record<string, unknown> | undefined)?.submission);
    const failed = responses.find(([name, value, id]) => name === "error" && !(declined && id === "recipientReplies" && value.type === "invalidResultReference"));
    if (failed && methodCalls.some(([method,, id]) => method === "Identity/set" && id === "signature" && id === failed[2])) {
      if (failed[1].type === "stateMismatch") throw new WorkspaceError("conflict", "The sender identity changed. Reload its signature before saving.");
      throw unavailable("The mail server refused the signature change.");
    }
    if (failed && methodCalls.some(([method,, id]) => method === "VacationResponse/set" && id === failed[2])) {
      if (failed[1].type === "stateMismatch") throw new WorkspaceError("conflict", "Vacation settings or mail filters changed. Read the current settings and try again.");
      throw unavailable("The mail server refused to update the vacation reply.");
    }
    if (failed) throw unavailable(`The mail server refused ${methodCalls.find(([, , id]) => id === failed[2])?.[0] ?? "a request"}: ${String(failed[1].type)}${failed[1].description ? ` (${String(failed[1].description)})` : ""}.`);
    return responses;
  }
  const result = (responses: Invocation[], id: string, name?: string) => {
    const found = responses.find(([method, , callId]) => callId === id && (!name || method === name));
    if (!found) throw unavailable(`The mail server gave no answer to ${id}.`);
    return found[1];
  };

  function recipientReplies(responses: Invocation[], id: string) {
    const read = result(responses, "recipientReplies", "EmailSubmission/get").list as { id: string; deliveryStatus?: Record<string, JmapDelivery> }[];
    const found = read.find((entry) => entry.id === id);
    if (!found) throw unavailable("The mail server did not return the submission it just created.");
    return found.deliveryStatus;
  }

  /** The account's JMAP session. Its apiUrl names Stalwart's public address; the path is taken, the address is ours. */
  async function session(address: string): Promise<Session> {
    const response = await http("/.well-known/jmap", as(address));
    if (!response.ok) throw unavailable(`The mail server has no mailbox ${address} (${response.status}).`);
    const value = await response.json() as { apiUrl?: string; eventSourceUrl?: string; uploadUrl?: string; downloadUrl?: string; primaryAccounts?: Record<string, string>; accounts?: Session["accounts"] };
    const accountId = value.primaryAccounts?.[MAIL];
    if (!value.apiUrl || !accountId) throw unavailable(`The mail server gave ${address} no mail account.`);
    return {
      apiUrl: new URL(value.apiUrl, `${base}/`).pathname, accountId, accounts: value.accounts ?? {}, eventSourceUrl: value.eventSourceUrl,
      uploadUrl: value.uploadUrl ?? "/jmap/upload/{accountId}/", downloadUrl: value.downloadUrl ?? "/jmap/download/{accountId}/{blobId}/{name}?accept={type}",
    };
  }

  /**
   * Where a mailbox is reached: as itself, or for a shared one through its member's own login, where Stalwart shows
   * the group as an account shared with them. The account is found by the group's address, or by its local part
   * where the session names it so (modules/mail/DESIGN.md, "Open").
   */
  async function reach(access: MailboxAccess, existing?: Session) {
    const address = access.address.trim().toLowerCase();
    const login = (access.via ?? access.address).trim().toLowerCase();
    if (access.retained && access.retained.server !== base) throw new WorkspaceError("forbidden", "This retained mailbox belongs to another mail server.");
    const current = existing ?? await session(login);
    if (access.retained) {
      const kept = access.retained;
      const account = current.accounts[kept.account];
      if (current.accountId !== kept.readerAccount || !account || account.isPersonal !== false || account.name.toLowerCase() !== address) {
        throw new WorkspaceError("forbidden", "The successor no longer has the original mailbox on this mail server.");
      }
      return { login, session: current, accountId: kept.account, own: current.accountId };
    }
    if (!access.via || login === address) return { login, session: current, accountId: current.accountId, own: current.accountId };
    const local = address.slice(0, address.lastIndexOf("@"));
    const found = Object.entries(current.accounts).find(([, account]) => !account.isPersonal && [address, local].includes(account.name.trim().toLowerCase()));
    if (!found) throw new WorkspaceError("forbidden", `The mail server does not give ${login} the shared mailbox ${address}.`);
    return { login, session: current, accountId: found[0], own: current.accountId };
  }
  type Reached = Awaited<ReturnType<typeof reach>>;
  const jmap = (where: Reached, methodCalls: Invocation[], using: string[] = [MAIL]) => call(as(where.login), where.session.apiUrl, using, methodCalls);

  /**
   * The folders of an account by their roles, the roles by the folders, and its labels: the mailboxes without a role,
   * which a message may be in beside its folder, as Gmail's labels are (E2).
   */
  async function folders(where: Reached, accountId = where.accountId) {
    const list = (result(await jmap(where, [["Mailbox/get", { accountId, ids: null, properties: ["id", "name", "role", "totalEmails", "unreadEmails"] }, "m"]]), "m").list ?? []) as JmapMailbox[];
    const byRole = (role: string) => list.find((box) => box.role === role)?.id;
    const labels = list.filter((box) => !box.role);
    return {
      list, labels, inbox: byRole("inbox"), drafts: byRole("drafts"), sent: byRole("sent"), trash: byRole("trash"), junk: byRole("junk"), archive: byRole("archive"),
      roleOf: (id: string) => list.find((box) => box.id === id)?.role ?? undefined, isLabel: (id: string) => labels.some((box) => box.id === id),
    };
  }
  type Folders = Awaited<ReturnType<typeof folders>>;
  /** Where an archived message is kept when it is in no other mailbox: JMAP keeps none outside every mailbox. */
  async function archiveOf(where: Reached, found: Folders) {
    if (found.archive) return found.archive;
    const made = result(await jmap(where, [["Mailbox/set", { accountId: where.accountId, create: { archive: { name: "Archive", role: "archive", parentId: null } } }, "a"]]), "a") as
      { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }> };
    const id = made.created?.archive?.id;
    if (!id) throw unavailable(`The mail server would not make an Archive folder: ${made.notCreated?.archive?.description ?? made.notCreated?.archive?.type ?? "no answer"}.`);
    return id;
  }
  /** The messages named, with the mailboxes each is in; one the account does not hold is not_found. */
  async function memberships(where: Reached, ids: string[]) {
    const answer = result(await jmap(where, [["Email/get", { accountId: where.accountId, ids, properties: ["id", "mailboxIds", "keywords"] }, "e"]]), "e") as { list: JmapEmail[]; notFound?: string[] };
    if (answer.notFound?.length) throw new WorkspaceError("not_found", `The mailbox has no message ${answer.notFound.join(", ")}.`);
    return answer.list;
  }
  async function update(where: Reached, patches: Record<string, Record<string, unknown>>) {
    if (!Object.keys(patches).length) return;
    const answer = result(await jmap(where, [["Email/set", { accountId: where.accountId, update: patches }, "u"]]), "u") as { notUpdated?: Record<string, { type: string; description?: string }> };
    const missing = Object.entries(answer.notUpdated ?? {});
    if (missing.some(([, why]) => why.type === "forbidden")) throw new WorkspaceError("forbidden", "The mail server does not allow changing these messages.");
    if (missing.some(([, why]) => why.type === "notFound")) throw new WorkspaceError("not_found", "The mailbox no longer has these messages.");
    if (missing.length) throw unavailable(`The mail server would not change ${missing.map(([id, why]) => `${id} (${why.description ?? why.type})`).join(", ")}.`);
  }
  const labelOf = (box: JmapMailbox): MailLabel => ({ id: box.id, name: box.name, total: box.totalEmails ?? 0, unread: box.unreadEmails ?? 0 });

  const filesOf = (email: JmapEmail) => (email.attachments ?? []).filter((part) => part.blobId).map((part) => ({
    blobId: part.blobId!, name: part.name ?? "attachment", type: part.type ?? "application/octet-stream", size: part.size ?? 0,
    ...(part.cid ? { cid: part.cid.replace(/^<|>$/g, "") } : {}), ...(part.disposition === "inline" && part.cid ? { inline: true } : {}),
  }));
  const summary = (email: JmapEmail, isLabel?: (id: string) => boolean): MailSummary => ({
    id: email.id, ...(email.messageId?.[0] ? { messageId: email.messageId[0] } : {}), from: emails(email.from)[0] ?? "", to: emails(email.to),
    subject: email.subject ?? "", receivedAt: Date.parse(email.receivedAt), ...(sentDateOfJmap(email.sentAt) ? { sent: sentDateOfJmap(email.sentAt) } : {}),
    preview: email.preview ?? "", unread: !email.keywords?.$seen, starred: Boolean(email.keywords?.$flagged),
    ...(email.threadId ? { threadId: email.threadId } : {}), hasAttachment: Boolean(email.hasAttachment),
    ...(isLabel ? { labels: Object.keys(email.mailboxIds ?? {}).filter((id) => email.mailboxIds![id] && isLabel(id)) } : {}),
  });
  function message(email: JmapEmail, roleOf: (id: string) => string | undefined, isLabel?: (id: string) => boolean): MailMessage {
    const text = (email.textBody ?? []).map((part) => {
      const value = part.partId ? email.bodyValues?.[part.partId]?.value ?? "" : "";
      return part.type === "text/html" ? textOfHtml(value) : value;
    }).join("\n");
    // E4: the HTML as it is, which the service cleans before it leaves the server (MAIL-060).
    const html = (email.htmlBody ?? []).filter((part) => part.type === "text/html" && part.partId).map((part) => email.bodyValues?.[part.partId!]?.value ?? "").join("\n");
    const known = new Set<MailFolder>(["inbox", "sent", "drafts", "spam", "trash"]);
    const mapRole = (role: string | undefined): MailFolder | undefined => role === "junk" ? "spam" : known.has(role as MailFolder) ? role as MailFolder : undefined;
    const body = [...(email.textBody ?? []), ...(email.htmlBody ?? [])];
    const declared = languagesOf(email["header:Content-Language"]) ?? [];
    const language = [...new Set([...declared, ...body.flatMap((part) => part.language ?? [])])];
    return {
      ...summary(email, isLabel), threadId: email.threadId ?? email.id, cc: emails(email.cc), bcc: emails(email.bcc), replyTo: emails(email.replyTo), text,
      attachments: filesOf(email),
      ...(html ? { html } : {}), ...(language.length ? { language } : {}),
      ...(email["header:X-Open-Workspace-AI-Generated"]?.trim().toLowerCase() === "true" ? { aiGenerated: true } : {}),
      inReplyTo: email.inReplyTo ?? [], references: email.references ?? [], draft: Boolean(email.keywords?.$draft),
      folders: Object.keys(email.mailboxIds ?? {}).map((id) => mapRole(roleOf(id))).filter((role): role is MailFolder => Boolean(role)),
    };
  }

  /** Puts bytes into an account the login may write, as a blob a message can name. */
  async function upload(where: Reached, accountId: string, file: { name: string; type: string; bytes: Uint8Array }): Promise<MailAttachment> {
    const response = await http(fill(where.session.uploadUrl, { accountId }), as(where.login), { method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file.bytes });
    if (!response.ok) throw unavailable(`The mail server would not keep the file ${file.name} (${response.status}).`);
    const blob = await response.json() as { blobId: string; type?: string; size?: number };
    return { blobId: blob.blobId, name: file.name, type: file.type || blob.type || "application/octet-stream", size: blob.size ?? file.bytes.byteLength };
  }

  /** The messages with this Message-ID in an account, with whether each is a draft not sent yet. */
  async function byMessageId(where: Reached, accountId: string, messageId: string) {
    const responses = await jmap(where, [
      ["Email/query", { accountId, filter: { header: ["Message-ID", bareId(messageId)] }, limit: 10 }, "q"],
      ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "keywords", "mailboxIds"] }, "g"],
    ]);
    return (result(responses, "g", "Email/get").list as JmapEmail[]).map((email) => ({ id: email.id, draft: Boolean(email.keywords?.$draft) }));
  }

  /** A shared mailbox's copy of a message its member sent: moved from the member's account into its Sent. */
  async function fileInShared(where: Reached, emailId: string) {
    const { sent } = await folders(where);
    const responses = await jmap(where, [["Email/copy", {
      fromAccountId: where.own, accountId: where.accountId, onSuccessDestroyOriginal: true,
      create: { copy: { id: emailId, mailboxIds: sent ? { [sent]: true } : {}, keywords: { $seen: true } } },
    }, "c"]]);
    const copied = result(responses, "c", "Email/copy") as { notCreated?: Record<string, { type: string; description?: string }> };
    if (copied.notCreated?.copy) throw unavailable(`The mail server would not keep the message in the shared mailbox's sent mail: ${copied.notCreated.copy.description ?? copied.notCreated.copy.type}.`);
  }

  /** The domains the instance delivers to itself, for telling "delivered" from "accepted" (MAIL-030). */
  async function localDomains() {
    try { return new Set((result(await admin([["x:Domain/get", { ids: null, properties: ["name"] }, "d"]]), "d").list as { name: string }[]).map((domain) => domain.name.toLowerCase())); } catch { return new Set<string>(); }
  }
  /** The submission that sent a message of the account, with its delivery status, where the instance still keeps it. */
  async function submissionOf(where: Reached, emailId: string | undefined) {
    if (!emailId) return undefined;
    try {
      const responses = await jmap(where, [
        ["EmailSubmission/query", { accountId: where.own, filter: { emailIds: [emailId] }, limit: 1 }, "q"],
        ["EmailSubmission/get", { accountId: where.own, "#ids": { resultOf: "q", name: "EmailSubmission/query", path: "/ids" } }, "g"],
      ], [MAIL, SUBMISSION]);
      return (result(responses, "g", "EmailSubmission/get").list as { id: string; deliveryStatus?: Record<string, JmapDelivery>; envelope?: JmapEnvelope | null }[])[0];
    } catch {
      return undefined;
    }
  }

  /** Management, as the instance's administrator. */
  const admin = (methodCalls: Invocation[]) => call(connection.user, "/jmap/", [STALWART], methodCalls);

  /**
   * The queue entry of a submitted message, where the instance still keeps one (MAIL-031). A send submitted with an
   * envelope id (ENVID, RFC 3461) is joined by it exactly: Stalwart keeps it as the entry's `envId`. The queue names no
   * Message-ID, so a send made before the workspace gave one is joined by its envelope instead: the same sender,
   * recipients among the submission's, made within QUEUE_WINDOW_MS of it, and no envelope id of its own (an entry with
   * one belongs to a send joined by it); two such entries are left alone rather than guessed between. Nothing when the
   * instance's administrator may not read the queue or its release has none.
   */
  async function queueEntryOf(sender: string, recipients: string[], sentAt: number, envId?: string): Promise<QueuedMessage | undefined> {
    try {
      const responses = await admin([
        ["x:QueuedMessage/query", { filter: { returnPath: sender }, limit: 50 }, "q"],
        ["x:QueuedMessage/get", { "#ids": { resultOf: "q", name: "x:QueuedMessage/query", path: "/ids" }, properties: ["createdAt", "returnPath", "envId", "recipients"] }, "g"],
      ]);
      const list = (result(responses, "g", "x:QueuedMessage/get").list as QueuedMessage[]).filter((entry) => (entry.returnPath ?? sender).toLowerCase() === sender);
      if (envId) return list.find((entry) => entry.envId === envId);
      if (!Number.isFinite(sentAt)) return undefined;
      const wanted = new Set(recipients);
      const found = list.filter((entry) => {
        const created = Date.parse(entry.createdAt ?? "");
        const queued = Object.keys(entry.recipients ?? {}).map((address) => address.toLowerCase());
        return !entry.envId && Number.isFinite(created) && Math.abs(created - sentAt) <= QUEUE_WINDOW_MS
          && queued.length > 0 && queued.every((address) => wanted.has(address));
      });
      return found.length === 1 ? found[0] : undefined;
    } catch {
      return undefined;
    }
  }

  /** The instance's accounts as the administrator sees them: people and groups. */
  async function registry() {
    return result(await admin([["x:Account/get", { ids: null, properties: ["@type", "name", "domainId", "emailAddress", "memberGroupIds"] }, "a"]]), "a").list as
      { id: string; "@type"?: string; name: string; emailAddress?: string; memberGroupIds?: Record<string, boolean> | string[] }[];
  }
  const groupIds = (value: Record<string, boolean> | string[] | undefined) => Array.isArray(value) ? value : Object.keys(value ?? {}).filter((key) => (value as Record<string, boolean>)[key]);

  return {
    /** Inspect the existing user and the successor's actual rights. No sign-in as the leaver or access to message contents. */
    async retainedAccess(address: string, via: string) {
      const rows = result(await admin([["x:Account/get", { ids: null, properties: ["@type", "emailAddress", "permissions"] }, "a"]]), "a").list as
        { id: string; "@type": string; emailAddress?: string; permissions?: { "@type": string; disabledPermissions?: Record<string, boolean> } }[];
      const source = rows.find(row => row["@type"] === "User" && row.emailAddress?.toLowerCase() === address);
      const denied = source?.permissions?.disabledPermissions;
      if (!source || source.permissions?.["@type"] !== "Merge" || !denied?.authenticate || !denied.emailSend) {
        throw new WorkspaceError("precondition_failed", "In Stalwart, explicitly deny Authenticate and Email Send on the original user before retaining its mailbox.");
      }
      const reader = await session(via);
      const retained = { server: base, account: source.id, readerAccount: reader.accountId };
      const where = await reach({ address, via, retained }, reader);
      const get = (properties: string[]): Invocation[] => [["Mailbox/get", { accountId: source.id, ids: null, properties }, "folders"]];
      const all = result(await call(connection.user, "/jmap/", [MAIL], get(["id"])), "folders").list as { id: string }[];
      const visible = result(await jmap(where, get(["id", "role", "myRights"])), "folders").list as
        { id: string; role?: string; myRights?: Record<string, boolean> }[];
      const readable = new Set(visible.filter(folder => folder.myRights?.mayReadItems &&
        Object.entries(folder.myRights).every(([right, allowed]) => right === "mayReadItems" || allowed === false)).map(folder => folder.id));
      if (!visible.some(folder => folder.role === "inbox") || !all.length || all.length !== readable.size || !all.every(folder => readable.has(folder.id))) {
        throw new WorkspaceError("precondition_failed", "In Stalwart, give the successor only Read Items on every original mailbox folder, including the Inbox.");
      }
      return retained;
    },
    /** For the deployment's trusted import worker only. Resolve the primary JMAP account under the selected mailbox login. */
    async importTarget(address: string) {
      const current = await session(address);
      return { url: base + "/.well-known/jmap", account: current.accountId, user: as(address), password: connection.secret };
    },
    /** The domains the instance holds. */
    async domains(): Promise<{ id: string; name: string }[]> {
      const list = result(await admin([["x:Domain/get", { ids: null, properties: ["name"] }, "d"]]), "d").list as { id: string; name: string }[];
      return list.map(({ id, name }) => ({ id, name: name.toLowerCase() }));
    },
    /** The instance's people: user accounts with their addresses. */
    async accounts(): Promise<{ id: string; address: string; name: string }[]> {
      const list = result(await admin([["x:Account/get", { ids: null, properties: ["@type", "name", "domainId", "emailAddress"] }, "a"]]), "a").list as { id: string; "@type"?: string; name: string; emailAddress?: string }[];
      return list.filter((entry) => (entry["@type"] ?? "User") === "User" && entry.emailAddress)
        .map((entry) => ({ id: entry.id, address: entry.emailAddress!.toLowerCase(), name: entry.name }));
    },
    async signature(address: string) {
      const where = await reach({ address });
      const mailbox = address.trim().toLowerCase();
      async function read() {
        const args = { accountId: where.accountId, ids: null, properties: ["id", "email", "textSignature"] };
        const answer = result(await jmap(where, [["Identity/get", args, "identity"]], [MAIL, SUBMISSION]), "identity");
        const identities = answer.list as { id: string; email: string; textSignature: string }[] | undefined;
        const matches = identities?.filter(identity => identity.email?.toLowerCase() === mailbox);
        if (matches?.length !== 1) throw new WorkspaceError("precondition_failed", "This mailbox needs one matching Stalwart sender identity to manage its signature.");
        const match = matches[0];
        if (!match.id || typeof match.textSignature !== "string" || typeof answer.state !== "string") throw unavailable("The mail server did not return the sender signature.");
        return { identity: match.id, reply: { mailbox, state: answer.state, text: match.textSignature } satisfies SenderSignature };
      }
      return {
        get: async () => (await read()).reply,
        async set(expectedState: string, text: string, authorize: () => Promise<void>) {
          if (Buffer.byteLength(text) >= 2048) throw new WorkspaceError("invalid_input", "Stalwart accepts signatures under 2048 UTF-8 bytes.");
          const before = await read();
          if (before.reply.state !== expectedState) throw new WorkspaceError("conflict", "The sender identity changed. Reload its signature before saving.");
          await authorize();
          const write = { accountId: where.accountId, ifInState: expectedState, update: { [before.identity]: { textSignature: text } } };
          const answer = result(await jmap(where, [["Identity/set", write, "signature"]], [MAIL, SUBMISSION]), "signature");
          if (!answer.updated || !Object.hasOwn(answer.updated, before.identity)) throw unavailable("The mail server did not save the signature.");
          return (await read()).reply;
        },
      };
    },
    async vacation(address: string) {
      const where = await reach({ address });
      return nativeVacation(address, where.accountId, where.session.accounts[where.accountId]?.accountCapabilities, (calls, using) => jmap(where, calls, using));
    },
    async list(address: string, limit: number): Promise<MailSummary[]> {
      return (await this.search({ address }, { folder: "inbox", limit })).messages;
    },
    async watchInbox(access: MailboxAccess, signal: AbortSignal, listening: () => void, changed: () => void) {
      const where = await reach(access);
      if (!where.session.eventSourceUrl) return "unsupported" as const;
      signal.throwIfAborted();
      const template = where.session.eventSourceUrl.replaceAll("{types}", "Email").replaceAll("{closeafter}", "no").replaceAll("{ping}", "30");
      const path = new URL(template, base);
      const stalled = new AbortController();
      let timeout = setTimeout(() => stalled.abort(), options.timeoutMs ?? TIMEOUT_MS);
      // Ask for a 30-second RFC 8620 ping and fall back if two successive heartbeats are missed.
      const activity = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => stalled.abort(), 60_000);
      };
      try {
        const response = await http(path.pathname + path.search, as(where.login), {
          headers: { accept: "text/event-stream" }, redirect: "error", signal: AbortSignal.any([signal, stalled.signal]),
        });
        if (response.status !== 200 || !response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream") {
          await response.body?.cancel();
          return;
        }
        activity();
        listening();
        await readMailEvents(response.body, where.accountId, changed, activity);
      } finally { clearTimeout(timeout); }
    },
    /** Email/query with every condition given together, within a folder or the whole mailbox (MAIL-027). */
    async search(access: MailboxAccess, query: MailSearch): Promise<ProviderMailPage> {
      const where = await reach(access);
      const folder = query.label ? "all" : query.folder ?? "inbox";
      const found = await folders(where);
      if (query.label && !found.isLabel(query.label)) throw new WorkspaceError("not_found", `The mailbox has no label ${query.label}. mail.folder.list names its labels.`);
      const box = query.label ?? (folder === "all" ? undefined : folder === "spam" ? found.junk : found[folder]);
      if (folder !== "all" && !box) return { messages: [], total: 0, position: 0 };
      const condition: Record<string, unknown> = {
        ...(box ? { inMailbox: box } : {}),
        ...Object.fromEntries((["from", "to", "subject", "body", "text"] as const).filter((key) => query[key]?.trim()).map((key) => [key, query[key]!.trim()])),
        ...(query.after !== undefined ? { after: new Date(query.after).toISOString() } : {}),
        ...(query.before !== undefined ? { before: new Date(query.before).toISOString() } : {}),
        ...(query.hasAttachment !== undefined ? { hasAttachment: query.hasAttachment } : {}),
      };
      // Everywhere but the Trash and Spam, what was deleted or flagged as spam is left out, as Gmail does.
      const away = folder === "trash" ? [] : folder === "spam" ? [found.trash].filter((id): id is string => Boolean(id)) : [found.trash, found.junk].filter((id): id is string => Boolean(id));
      const filter = away.length ? { operator: "AND", conditions: [condition, { operator: "NOT", conditions: away.map((id) => ({ inMailbox: id })) }] } : condition;
      const position = query.position ?? 0;
      const responses = await jmap(where, [
        ["Email/query", { accountId: where.accountId, filter, sort: [{ property: "receivedAt", isAscending: false }], position, limit: query.limit, calculateTotal: true }, "q"],
        ["Email/get", { accountId: where.accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: SUMMARY }, "g"],
      ]);
      const list = result(responses, "g", "Email/get").list as JmapEmail[];
      const answered = result(responses, "q", "Email/query") as { total?: number; position?: number };
      const messages = list.map(email => {
        const attachments = listedAttachments(filesOf(email));
        return { ...summary(email, found.isLabel), ...(attachments.length ? { attachments } : {}) };
      });
      const fileLinkHeaders = new Map(list.map(email => [email.id, email["header:X-Open-Workspace-File-Links:asText"] ?? ""]));
      return { messages, fileLinkHeaders, total: answered.total ?? list.length, position: answered.position ?? position };
    },
    /** The conversation of a message, oldest first, with each message's text and files. */
    async thread(access: MailboxAccess, id: string): Promise<MailThread | undefined> {
      const where = await reach(access);
      const first = result(await jmap(where, [["Email/get", { accountId: where.accountId, ids: [id], properties: ["id", "threadId"] }, "e"]]), "e").list as JmapEmail[];
      const threadId = first[0]?.threadId ?? first[0]?.id;
      if (!threadId) return undefined;
      const responses = await jmap(where, [
        ["Thread/get", { accountId: where.accountId, ids: [threadId] }, "t"],
        ["Email/get", { accountId: where.accountId, "#ids": { resultOf: "t", name: "Thread/get", path: "/list/*/emailIds" }, properties: FULL, fetchTextBodyValues: true, fetchHTMLBodyValues: true }, "g"],
      ]);
      const { roleOf, isLabel } = await folders(where);
      const messages = (result(responses, "g", "Email/get").list as JmapEmail[]).map((email) => message(email, roleOf, isLabel)).sort((left, right) => left.receivedAt - right.receivedAt);
      if (!messages.length) return undefined;
      const [thread] = result(responses, "t", "Thread/get").list as { emailIds: string[] }[];
      return { id: threadId, subject: messages[0].subject, messages, historyComplete: thread?.emailIds?.length === messages.length };
    },
    async mark(access: MailboxAccess, ids: string[], seen: boolean) {
      const where = await reach(access);
      const responses = await jmap(where, [["Email/set", { accountId: where.accountId, update: Object.fromEntries(ids.map((id) => [id, { "keywords/$seen": seen ? true : null }])) }, "u"]]);
      const answer = result(responses, "u", "Email/set") as { notUpdated?: Record<string, { type: string }> };
      const missing = Object.keys(answer.notUpdated ?? {});
      if (missing.length) throw new WorkspaceError("not_found", `The mailbox has no message ${missing.join(", ")}.`);
    },
    async star(access: MailboxAccess, id: string, change: MailStarChange) {
      const where = await reach(access);
      const [email] = await memberships(where, [id]);
      if (!email) throw new WorkspaceError("not_found", "The mailbox has no such message.");
      await change(Boolean(email.keywords?.$flagged), next => update(where, { [id]: { "keywords/$flagged": next ? true : null } }));
    },
    /** E2: each folder with how many messages it holds and how many are unread (RFC 8621's Mailbox counts), and the labels. */
    async folders(access: MailboxAccess): Promise<MailFolderList> {
      const found = await folders(await reach(access));
      const count = (folder: "inbox" | "sent" | "drafts" | "spam" | "trash") => {
        const targetId = folder === "spam" ? found.junk : found[folder];
        const box = found.list.find((entry) => entry.id === targetId);
        return box ? [{ folder, total: box.totalEmails ?? 0, unread: box.unreadEmails ?? 0 }] : [];
      };
      return {
        folders: [...count("inbox"), ...count("sent"), ...count("drafts"), ...count("spam"), ...count("trash")],
        labels: found.labels.map(labelOf).sort((left, right) => left.name.localeCompare(right.name)),
      };
    },
    /** E2: a label, as a mailbox without a role; one of the same name there already is a conflict, as at Gmail. */
    async createLabel(access: MailboxAccess, name: string): Promise<MailLabel> {
      const where = await reach(access);
      const found = await folders(where);
      if (found.list.some((box) => box.name.toLowerCase() === name.toLowerCase())) throw new WorkspaceError("conflict", `The mailbox has a label or folder named ${name} already.`);
      const made = result(await jmap(where, [["Mailbox/set", { accountId: where.accountId, create: { label: { name, parentId: null } } }, "l"]]), "l") as
        { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }> };
      const id = made.created?.label?.id;
      if (!id) throw unavailable(`The mail server would not make the label: ${made.notCreated?.label?.description ?? made.notCreated?.label?.type ?? "no answer"}.`);
      return { id, name, total: 0, unread: 0 };
    },
    async renameLabel(access: MailboxAccess, label: string, name: string): Promise<MailLabel> {
      const where = await reach(access);
      const found = await folders(where);
      const box = found.labels.find((entry) => entry.id === label);
      if (!box) throw new WorkspaceError("not_found", `The mailbox has no label ${label}.`);
      if (found.list.some((entry) => entry.id !== label && entry.name.toLowerCase() === name.toLowerCase())) throw new WorkspaceError("conflict", `The mailbox has a label or folder named ${name} already.`);
      const answer = result(await jmap(where, [["Mailbox/set", { accountId: where.accountId, update: { [label]: { name } } }, "l"]]), "l") as { notUpdated?: Record<string, { type: string; description?: string }> };
      if (answer.notUpdated?.[label]) throw unavailable(`The mail server would not rename the label: ${answer.notUpdated[label].description ?? answer.notUpdated[label].type}.`);
      return labelOf({ ...box, name });
    },
    /**
     * E2: deletes a label. Its messages lose it and stay in All Mail, as at Gmail: one it was the only mailbox of goes
     * to the Archive folder first, since JMAP keeps no message outside every mailbox.
     */
    async deleteLabel(access: MailboxAccess, label: string) {
      const where = await reach(access);
      const found = await folders(where);
      if (!found.isLabel(label)) throw new WorkspaceError("not_found", `The mailbox has no label ${label}.`);
      for (;;) {
        const responses = await jmap(where, [
          ["Email/query", { accountId: where.accountId, filter: { inMailbox: label }, limit: 500 }, "q"],
          ["Email/get", { accountId: where.accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "mailboxIds"] }, "g"],
        ]);
        const list = result(responses, "g", "Email/get").list as JmapEmail[];
        if (!list.length) break;
        const lone = list.some((email) => Object.keys(email.mailboxIds ?? {}).filter((id) => email.mailboxIds![id]).length === 1);
        const archive = lone ? await archiveOf(where, found) : undefined;
        await update(where, Object.fromEntries(list.map((email) => {
          const only = Object.keys(email.mailboxIds ?? {}).filter((id) => email.mailboxIds![id]).length === 1;
          return [email.id, { [`mailboxIds/${label}`]: null, ...(only && archive ? { [`mailboxIds/${archive}`]: true } : {}) }];
        })));
      }
      const answer = result(await jmap(where, [["Mailbox/set", { accountId: where.accountId, destroy: [label], onDestroyRemoveEmails: false }, "d"]]), "d") as { notDestroyed?: Record<string, { type: string; description?: string }> };
      if (answer.notDestroyed?.[label]) throw unavailable(`The mail server would not delete the label: ${answer.notDestroyed[label].description ?? answer.notDestroyed[label].type}.`);
    },
    /** E2: labels put on messages and taken off; a message left in no mailbox is kept in the Archive folder. */
    async label(access: MailboxAccess, ids: string[], add: string[], remove: string[]) {
      const where = await reach(access);
      const found = await folders(where);
      const unknown = [...add, ...remove].filter((id) => !found.isLabel(id));
      if (unknown.length) throw new WorkspaceError("not_found", `The mailbox has no label ${[...new Set(unknown)].join(", ")}.`);
      const list = await memberships(where, ids);
      const left = (email: JmapEmail) => Object.keys(email.mailboxIds ?? {}).filter((id) => email.mailboxIds![id] && !remove.includes(id)).length + add.length;
      const archive = list.some((email) => !left(email)) ? await archiveOf(where, found) : undefined;
      await update(where, Object.fromEntries(list.map((email) => [email.id, {
        ...Object.fromEntries(add.map((id) => [`mailboxIds/${id}`, true])), ...Object.fromEntries(remove.map((id) => [`mailboxIds/${id}`, null])),
        ...(!left(email) && archive ? { [`mailboxIds/${archive}`]: true } : {}),
      }])));
    },
    /**
     * E2: Gmail's Archive, Delete and Move to Inbox. Archived, a message leaves the inbox and stays in All Mail (in the
     * Archive folder when it is in nothing else); deleted, it goes to the Trash and keeps its labels and its Sent, for
     * restoring; moved to the inbox, it leaves the Trash and the Archive.
     */
    async move(access: MailboxAccess, ids: string[], to: MailMove) {
      const where = await reach(access);
      const found = await folders(where);
      const list = await memberships(where, ids);
      const inbox = found.inbox;
      if (!inbox) throw unavailable(`The mailbox ${access.address} has no inbox.`);
      const off = (id: string | undefined) => id ? { [`mailboxIds/${id}`]: null } : {};
      if (to === "inbox") {
        await update(where, Object.fromEntries(list.map((email) => [email.id, { ...off(found.trash), ...off(found.junk), ...off(found.archive), [`mailboxIds/${inbox}`]: true }])));
      } else if (to === "spam") {
        const junk = found.junk ?? (() => { throw unavailable(`The mailbox ${access.address} has no Spam folder.`); })();
        await update(where, Object.fromEntries(list.map((email) => [email.id, { ...off(inbox), ...off(found.archive), ...off(found.trash), [`mailboxIds/${junk}`]: true }])));
      } else if (to === "trash") {
        const trash = found.trash ?? (() => { throw unavailable(`The mailbox ${access.address} has no Trash.`); })();
        await update(where, Object.fromEntries(list.map((email) => [email.id, { ...off(inbox), ...off(found.junk), ...off(found.archive), [`mailboxIds/${trash}`]: true }])));
      } else {
        const lone = (email: JmapEmail) => !Object.keys(email.mailboxIds ?? {}).some((id) => email.mailboxIds![id] && id !== inbox && id !== found.archive);
        const archive = list.some(lone) ? await archiveOf(where, found) : undefined;
        await update(where, Object.fromEntries(list.map((email) => [email.id, { ...off(inbox), ...(lone(email) && archive ? { [`mailboxIds/${archive}`]: true } : {}) }])));
      }
    },
    /**
     * E2: a draft written in the mailbox's Drafts (RFC 8621, section 4.6), in the same request that destroys the one
     * it replaces, since a message's content does not change in place. New files go up into the same account.
     */
    async saveDraft(access: MailboxAccess, draft: OutgoingDraft, replaces?: string) {
      const where = await reach(access);
      const { drafts } = await folders(where);
      if (!drafts) throw unavailable(`The mailbox ${access.address} has no Drafts folder.`);
      if (replaces) {
        const [before] = await memberships(where, [replaces]);
        if (!before.keywords?.$draft) throw new WorkspaceError("invalid_input", `The message ${replaces} is not a draft.`);
      }
      const files: MailAttachment[] = [];
      for (const file of draft.attachments ?? []) files.push("bytes" in file ? await upload(where, where.accountId, file) : file);
      const responses = await jmap(where, [["Email/set", {
        accountId: where.accountId,
        create: { draft: {
          mailboxIds: { [drafts]: true }, keywords: { $draft: true, $seen: true },
          from: [{ email: draft.from }], to: draft.to.map((email) => ({ email })), ...(draft.cc?.length ? { cc: draft.cc.map((email) => ({ email })) } : {}),
          ...(draft.bcc?.length ? { bcc: draft.bcc.map((email) => ({ email })) } : {}),
          ...(draft.headers?.[fileLinksHeader] ? { [`header:${fileLinksHeader}:asText`]: draft.headers[fileLinksHeader] } : {}),
          subject: draft.subject, messageId: [bareId(draft.messageId)],
          ...(draft.inReplyTo ? { inReplyTo: [bareId(draft.inReplyTo)] } : {}), ...(draft.references?.length ? { references: draft.references.map(bareId) } : {}),
          bodyValues: { body: { value: draft.text } }, textBody: [{ partId: "body", type: "text/plain" }],
          ...(files.length ? { attachments: files.map((file) => ({ blobId: file.blobId, type: file.type, name: file.name, disposition: "attachment" })) } : {}),
        } },
        ...(replaces ? { destroy: [replaces] } : {}),
      }, "d"]]);
      const answer = result(responses, "d", "Email/set") as { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }> };
      const id = answer.created?.draft?.id;
      if (!id) throw unavailable(`The mail server would not keep the draft: ${answer.notCreated?.draft?.description ?? answer.notCreated?.draft?.type ?? "no answer"}.`);
      return { id, attachments: files };
    },
    /** E2: a draft thrown away; one that is gone already is not an error, and a message that is not a draft is not touched. */
    async discardDraft(access: MailboxAccess, id: string) {
      const where = await reach(access);
      const found = (result(await jmap(where, [["Email/get", { accountId: where.accountId, ids: [id], properties: ["id", "keywords"] }, "e"]]), "e").list as JmapEmail[])[0];
      if (!found) return;
      if (!found.keywords?.$draft) throw new WorkspaceError("invalid_input", `The message ${id} is not a draft.`);
      await jmap(where, [["Email/set", { accountId: where.accountId, destroy: [id] }, "d"]]);
    },
    async download(access: MailboxAccess, attachment: MailAttachment): Promise<Uint8Array> {
      const where = await reach(access);
      const response = await http(fill(where.session.downloadUrl, { accountId: where.accountId, blobId: attachment.blobId, name: attachment.name, type: attachment.type }), as(where.login));
      if (!response.ok) throw unavailable(`The mail server did not give the file ${attachment.name} (${response.status}).`);
      return new Uint8Array(await response.arrayBuffer());
    },
    /**
     * Sends as the mailbox: the message is made in the sender's own Drafts and submitted in one request, and moved to
     * Sent once submitted (RFC 8621, sections 4.6 and 7.5). Each recipient's answer from the instance's RCPT stage is
     * kept. Sent as a shared mailbox, it is submitted from the member's own account, which Stalwart lets members do,
     * and then moved into the shared mailbox's Sent, since Stalwart keeps it only in the member's (MAIL-024).
     * With `retry`, the Message-ID is looked for first, so that a send that timed out is never delivered twice.
     * The submission's envelope carries an envelope id (ENVID, see envIdOf) by which its entry in Stalwart's queue is
     * found later (MAIL-031); the outcome keeps it.
     */
    async send(mailbox: string | MailboxAccess, message: OutgoingMessage, options: { retry?: boolean; authorize?: () => Promise<void> } = {}): Promise<SendOutcome> {
      const access = typeof mailbox === "string" ? { address: mailbox } : mailbox;
      const where = await reach(access);
      const shared = where.accountId !== where.own;
      const own = { ...where, accountId: where.own };
      const recipients = [...message.to, ...message.cc ?? [], ...message.bcc ?? []].map((entry) => entry.trim().toLowerCase());
      if (options.retry) {
        const mine = await byMessageId(own, where.own, message.messageId);
        const filed = shared ? await byMessageId(where, where.accountId, message.messageId) : [];
        const submitted = filed[0] ?? mine.find((email) => !email.draft);
        if (submitted) {
          // The first attempt went out; a copy still in the member's account is filed where the shared mailbox keeps it.
          const first = await submissionOf(own, mine.find((email) => !email.draft)?.id);
          if (!first?.deliveryStatus || recipients.some((address) => !first.deliveryStatus?.[address])) {
            throw unavailable("The sent copy was found. The server no longer reports each recipient’s reply. The message was not sent again.");
          }
          if (shared && !filed.length) await fileInShared(where, submitted.id);
          const local = await localDomains();
          // The first attempt's own envelope id, where it gave one: the queue knows the message by that.
          const firstEnvId = first?.envelope?.mailFrom?.parameters?.ENVID;
          return {
            send: message.send, messageId: message.messageId, ...(first ? { submission: first.id } : {}), ...(firstEnvId ? { envId: firstEnvId } : {}), found: true,
            ...submissionOutcome(recipients, local, first?.deliveryStatus),
          };
        }
        const unsent = mine.filter((email) => email.draft).map((email) => email.id);
        if (unsent.length) {
          await options.authorize?.();
          await jmap(own, [["Email/set", { accountId: where.own, destroy: unsent }, "d"]]);
        }
      }
      const { drafts, sent } = await folders(own);
      if (!drafts) throw unavailable(`The mailbox ${where.login} has no Drafts folder to send from.`);
      const identities = result(await jmap(own, [["Identity/get", { accountId: where.own, ids: null }, "i"]], [MAIL, SUBMISSION]), "i").list as { id: string; email: string }[];
      let identity = identities.find((entry) => entry.email.toLowerCase() === message.from.toLowerCase())?.id;
      if (!identity && shared) {
        const made = result(await jmap(own, [["Identity/set", { accountId: where.own, create: { from: { email: message.from.toLowerCase(), name: "" } } }, "n"]], [MAIL, SUBMISSION]), "n") as { created?: Record<string, { id: string }> };
        identity = made.created?.from?.id;
      }
      if (!identity) throw new WorkspaceError("forbidden", `The mail server does not let ${where.login} send as ${message.from}.`);
      const files: MailAttachment[] = [];
      for (const file of message.attachments ?? []) {
        if ("bytes" in file) {
          await options.authorize?.();
          files.push(await upload(own, where.own, file));
        }
        else files.push(file);
      }
      // A forwarded file lives in the shared mailbox's account: the member's account needs its own handle on it.
      const envId = envIdOf(message.send);
      const borrowed = shared ? (message.attachments ?? []).filter((file): file is MailAttachment => !("bytes" in file)).map((file) => file.blobId) : [];
      if (borrowed.length) await jmap(own, [["Blob/copy", { fromAccountId: where.accountId, accountId: where.own, blobIds: borrowed }, "b"]]);
      await options.authorize?.();
      const jmapExtraHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(message.headers ?? {})) {
        if (/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name)) {
          jmapExtraHeaders[`header:${name}:asText`] = value.replace(/[\r\n\u0000]/g, " ").trim();
        }
      }
      const responses = await jmap(own, [
        ["Email/set", { accountId: where.own, create: { draft: {
          mailboxIds: { [drafts]: true }, keywords: { $draft: true, $seen: true },
          from: [{ email: message.from }], to: message.to.map((email) => ({ email })), ...(message.cc?.length ? { cc: message.cc.map((email) => ({ email })) } : {}),
          ...(message.bcc?.length ? { bcc: message.bcc.map((email) => ({ email })) } : {}),
          subject: message.subject, messageId: [bareId(message.messageId)],
          ...(message.aiGenerated ? { "header:X-Open-Workspace-AI-Generated:asText": "true" } : {}),
          ...(message.inReplyTo ? { inReplyTo: [bareId(message.inReplyTo)] } : {}), ...(message.references?.length ? { references: message.references.map(bareId) } : {}),
          ...jmapExtraHeaders,
          bodyValues: { body: { value: message.text }, ...(message.html ? { html: { value: message.html } } : {}) },
          textBody: [{ partId: "body", type: "text/plain" }],
          ...(message.html ? { htmlBody: [{ partId: "html", type: "text/html" }] } : {}),
          ...(files.length ? { attachments: files.map((file) => ({ blobId: file.blobId, type: file.type, name: file.name, disposition: "attachment" })) } : {}),
        } } }, "e"],
        ["EmailSubmission/set", {
          accountId: where.own, create: { submission: {
            identityId: identity, emailId: "#draft",
            // Given whole, since an envelope names its recipients too: the same as the message's, each once (RFC 8621, section 7).
            envelope: { mailFrom: { email: message.from.toLowerCase(), parameters: { ENVID: envId } }, rcptTo: [...new Set(recipients)].map((email) => ({ email, parameters: null })) },
          } },
          onSuccessUpdateEmail: { "#submission": { [`mailboxIds/${drafts}`]: null, ...(sent ? { [`mailboxIds/${sent}`]: true } : {}), "keywords/$draft": null } },
        }, "s"],
        readNewSubmission(where.own),
      ], [MAIL, SUBMISSION]);
      const draft = result(responses, "e", "Email/set") as { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }> };
      if (draft.notCreated?.draft) throw unavailable(`The mail server would not keep the message: ${draft.notCreated.draft.description ?? draft.notCreated.draft.type}.`);
      const submitted = result(responses, "s", "EmailSubmission/set") as {
        created?: Record<string, { id: string; deliveryStatus?: Record<string, JmapDelivery> }>;
        notCreated?: Record<string, { type: string; description?: string }>;
      };
      const created = submitted.created?.submission;
      if (created && shared && draft.created?.draft) await fileInShared(where, draft.created.draft.id);
      const local = await localDomains();
      const refusal = submitted.notCreated?.submission;
      return {
        send: message.send, messageId: message.messageId, ...(created ? { submission: created.id, envId } : {}),
        ...submissionOutcome(recipients, local, created ? recipientReplies(responses, created.id) : undefined,
          created ? undefined : refusal?.description ?? refusal?.type ?? "The mail server refused the submission."),
      };
    },
    /**
     * Each recipient's delivery of a submission now (E4; RFC 8621, section 7): the instance updates a submission's
     * delivery status as its queue works. While the message is still in the instance's queue, the queue adds how many
     * times it tried, when it tries next and the server that answered (MAIL-031), found by the send's envelope id where
     * it was submitted with one. Nothing when the instance no longer keeps the submission.
     */
    async delivery(access: MailboxAccess, submission: string, envId?: string): Promise<ReportedDelivery[] | undefined> {
      const where = await reach(access);
      const own = { ...where, accountId: where.own };
      const found = (result(await jmap(own, [["EmailSubmission/get", { accountId: where.own, ids: [submission] }, "g"]], [MAIL, SUBMISSION]), "g").list as {
        id: string; deliveryStatus?: Record<string, JmapDelivery>; sendAt?: string; envelope?: JmapEnvelope | null;
      }[])[0];
      if (!found?.deliveryStatus) return undefined;
      const local = await localDomains();
      const recipients = Object.keys(found.deliveryStatus).map((recipient) => recipient.toLowerCase());
      const sentAt = Date.parse(found.sendAt ?? "");
      const sender = (found.envelope?.mailFrom?.email ?? access.address).trim().toLowerCase();
      const queued = await queueEntryOf(sender, recipients, sentAt, envId);
      return Object.entries(found.deliveryStatus).map(([address, entry]) => {
        const recipient = address.toLowerCase();
        const isLocal = local.has(domainOf(recipient));
        const submitted = deliveryOf(entry, isLocal)!;
        const fromQueue = queued ? queuedDeliveryOf(queued, recipient, isLocal) : {};
        const status = fromQueue.status ?? submitted.status;
        const reason = fromQueue.status ? fromQueue.reason ?? (fromQueue.status === submitted.status ? submitted.reason : undefined) : submitted.reason;
        const { status: _status, reason: _reason, ...queue } = fromQueue;
        return { recipient, status, ...(reason ? { reason } : {}), ...queue };
      });
    },
    /** The message as it is, RFC 5322 (MAIL-040): the blob JMAP names the whole message by. */
    async original(access: MailboxAccess, id: string): Promise<Uint8Array | undefined> {
      const where = await reach(access);
      const found = (result(await jmap(where, [["Email/get", { accountId: where.accountId, ids: [id], properties: ["id", "blobId", "subject"] }, "e"]]), "e").list as { id: string; blobId?: string }[])[0];
      if (!found?.blobId) return undefined;
      const response = await http(fill(where.session.downloadUrl, { accountId: where.accountId, blobId: found.blobId, name: "message.eml", type: "message/rfc822" }), as(where.login));
      if (!response.ok) throw unavailable(`The mail server did not give the message (${response.status}).`);
      return new Uint8Array(await response.arrayBuffer());
    },
    /** Whether the instance holds a person's mailbox at this address. */
    async hasMailbox(address: string) {
      return (await this.accounts()).some((account) => account.address === address.trim().toLowerCase());
    },
    /** BP22: ensures a domain exists on the Stalwart instance (creating it if absent). */
    async ensureDomain(domainName: string): Promise<{ id: string; name: string }> {
      const normalized = domainName.trim().toLowerCase();
      const existing = (await this.domains()).find((entry) => entry.name === normalized);
      if (existing) return existing;
      const made = result(await admin([["x:Domain/set", { create: { domain: { "@type": "Domain", name: normalized, enable: true } } }, "d"]]), "d") as {
        created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }>;
      };
      const id = made.created?.domain?.id;
      if (!id) throw unavailable(`The mail server would not create domain ${normalized}: ${made.notCreated?.domain?.description ?? made.notCreated?.domain?.type ?? "unknown error"}.`);
      return { id, name: normalized };
    },
    /** BP22: creates a personal user mailbox on a held domain (or returns if it already exists). */
    async createUserMailbox(address: string, name?: string) {
      const wanted = address.trim().toLowerCase();
      const at = wanted.lastIndexOf("@");
      const domain = await this.ensureDomain(wanted.slice(at + 1));
      const existing = (await registry()).find((entry) => entry.emailAddress?.toLowerCase() === wanted);
      if (existing) {
        if ((existing["@type"] ?? "User") !== "User") throw new WorkspaceError("conflict", `${wanted} is a shared mailbox on the mail server, not a personal mailbox.`);
        return;
      }
      const made = result(await admin([["x:Account/set", { create: { user: { "@type": "User", name: wanted.slice(0, at), domainId: domain.id, ...(name ? { description: name } : {}) } } }, "u"]]), "u") as {
        notCreated?: Record<string, { type: string; description?: string }>;
      };
      if (made.notCreated?.user) throw unavailable(`The mail server would not create mailbox ${wanted}: ${made.notCreated.user.description ?? made.notCreated.user.type}.`);
    },
    /** BP22: adds or removes an alias email address on a user account in Stalwart. */
    async setAlias(targetAddress: string, aliasAddress: string, present: boolean) {
      const target = targetAddress.trim().toLowerCase();
      const alias = aliasAddress.trim().toLowerCase();
      const list = result(await admin([["x:Account/get", { ids: null, properties: ["@type", "name", "emailAddress", "emails"] }, "a"]]), "a").list as { id: string; "@type"?: string; emailAddress?: string; emails?: string[] }[];
      const account = list.find((entry) => (entry["@type"] ?? "User") === "User" && entry.emailAddress?.toLowerCase() === target);
      if (!account) throw new WorkspaceError("not_found", `The mail server has no mailbox ${target}.`);
      const current = (account.emails ?? []).map((item) => item.toLowerCase());
      const next = present ? [...new Set([...current, alias])] : current.filter((item) => item !== alias);
      if (next.length === current.length && next.every((item, idx) => item === current[idx])) return;
      const answer = result(await admin([["x:Account/set", { update: { [account.id]: { emails: next } } }, "u"]]), "u") as { notUpdated?: Record<string, { type: string; description?: string }> };
      if (answer.notUpdated?.[account.id]) throw unavailable(`The mail server would not update aliases for ${target}: ${answer.notUpdated[account.id].description ?? answer.notUpdated[account.id].type}.`);
    },
    /** BP22: delivers an evaluated inbound message directly into inbox, spam (junk), or trash on Stalwart. */
    async deliverInbound(address: string, input: {
      from: string; to: string[]; subject: string; text: string; html?: string; folder: "inbox" | "spam" | "trash";
      attachments?: { name: string; type: string; bytes: Uint8Array }[];
      headers?: Record<string, string>;
    }): Promise<{ id: string; messageId: string }> {
      const where = await reach({ address });
      const found = await folders(where);
      const box = input.folder === "spam" ? (found.junk ?? found.trash ?? found.inbox) : input.folder === "trash" ? (found.trash ?? found.inbox) : found.inbox;
      if (!box) throw unavailable(`The mailbox ${address} has no target folder ${input.folder}.`);
      const uploaded: MailAttachment[] = [];
      for (const file of input.attachments ?? []) uploaded.push(await upload(where, where.accountId, file));
      const messageId = `${randomUUID()}@${domainOf(address)}`;
      const extraHeaders = Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [`header:${k}:asText`, v]));
      const created = result(await jmap(where, [["Email/set", { accountId: where.accountId, create: { inbound: {
        mailboxIds: { [box]: true }, keywords: {}, messageId: [messageId],
        from: [{ email: input.from }], to: input.to.map((email) => ({ email })), subject: input.subject,
        bodyValues: { body: { value: input.text }, ...(input.html ? { html: { value: input.html } } : {}) },
        textBody: [{ partId: "body", type: "text/plain" }],
        ...(input.html ? { htmlBody: [{ partId: "html", type: "text/html" }] } : {}),
        ...(uploaded.length ? { attachments: uploaded.map((file) => ({ blobId: file.blobId, type: file.type, name: file.name, disposition: "attachment" })) } : {}),
        ...extraHeaders,
      } } }, "i"]]), "i", "Email/set") as { created?: { inbound?: { id?: string } }; notCreated?: Record<string, { type: string; description?: string }> };
      const id = created.created?.inbound?.id;
      if (!id) throw unavailable(`The mail server refused inbound delivery: ${created.notCreated?.inbound?.description ?? created.notCreated?.inbound?.type ?? "unknown error"}.`);
      return { id, messageId };
    },
    /**
     * BP23: imports a single parsed email message into a target Stalwart mailbox, mapping standard folders
     * (inbox, sent, drafts, trash, spam, archive) and creating custom labels/folders when missing.
     */
    async importMessage(address: string, input: {
      folder: string;
      from: { name?: string; email: string }[];
      to: { name?: string; email: string }[];
      cc?: { name?: string; email: string }[];
      subject: string;
      messageId: string;
      inReplyTo?: string[];
      references?: string[];
      text: string;
      html?: string;
      receivedAt?: string;
      sentAt?: string;
      keywords?: Record<string, boolean>;
      attachments?: { name: string; type: string; bytes: Uint8Array; cid?: string; inline?: boolean }[];
    }): Promise<{ id: string; folderId: string; targetFolder: string }> {
      const where = await reach({ address });
      const found = await folders(where);
      const rawFolder = sanitizeFolderName(input.folder);
      const lower = rawFolder.toLowerCase();
      let boxId: string | undefined;
      let targetFolder = rawFolder;
      if (lower === "inbox") { boxId = found.inbox; targetFolder = "INBOX"; }
      else if (lower === "sent" || lower === "sent items" || lower === "sent mail" || lower === "[gmail]/sent mail") { boxId = found.sent; targetFolder = "Sent"; }
      else if (lower === "drafts" || lower === "[gmail]/drafts") { boxId = found.drafts; targetFolder = "Drafts"; }
      else if (lower === "trash" || lower === "deleted items" || lower === "deleted" || lower === "bin" || lower === "[gmail]/trash") { boxId = found.trash; targetFolder = "Trash"; }
      else if (lower === "spam" || lower === "junk" || lower === "junk mail" || lower === "junk e-mail" || lower === "[gmail]/spam") { boxId = found.junk; targetFolder = "Spam"; }
      else if (lower === "archive" || lower === "[gmail]/all mail") {
        targetFolder = "Archive";
        boxId = found.archive ?? found.list.find((entry) => entry.name.toLowerCase() === "archive")?.id;
        if (!boxId) {
          const made = result(await jmap(where, [["Mailbox/set", { accountId: where.accountId, create: { archive: { name: "Archive", role: "archive", parentId: null } } }, "a"]]), "a") as { created?: { archive?: { id: string } } };
          boxId = made.created?.archive?.id;
        }
      } else {
        const existing = found.list.find((entry) => entry.name.toLowerCase() === lower);
        if (existing) {
          boxId = existing.id;
          targetFolder = existing.name;
        } else {
          const made = result(await jmap(where, [["Mailbox/set", { accountId: where.accountId, create: { label: { name: rawFolder, parentId: null } } }, "l"]]), "l") as {
            created?: { label?: { id: string } }; notCreated?: { label?: { type: string; description?: string } };
          };
          boxId = made.created?.label?.id;
          if (!boxId) throw unavailable(`The mail server would not create folder ${rawFolder}: ${made.notCreated?.label?.description ?? made.notCreated?.label?.type ?? "unknown error"}.`);
        }
      }
      if (!boxId) boxId = found.inbox;
      if (!boxId) throw unavailable(`The mailbox ${address} has no target folder for ${rawFolder}.`);

      const uploaded: (MailAttachment & { cid?: string; inline?: boolean })[] = [];
      for (const file of input.attachments ?? []) {
        const placed = await upload(where, where.accountId, { name: file.name, type: file.type, bytes: file.bytes });
        uploaded.push({ ...placed, ...(file.cid ? { cid: file.cid } : {}), ...(file.inline ? { inline: true } : {}) });
      }
      const cleanMsgId = input.messageId.trim().replace(/^<|>$/g, "") || `${randomUUID()}@${domainOf(address)}`;
      const created = result(await jmap(where, [["Email/set", { accountId: where.accountId, create: { imported: {
        mailboxIds: { [boxId]: true },
        keywords: input.keywords ?? {},
        messageId: [cleanMsgId],
        ...(input.inReplyTo?.length ? { inReplyTo: input.inReplyTo } : {}),
        ...(input.references?.length ? { references: input.references } : {}),
        from: input.from.length ? input.from : [{ email: address }],
        to: input.to.length ? input.to : [{ email: address }],
        ...(input.cc?.length ? { cc: input.cc } : {}),
        subject: input.subject,
        bodyValues: { body: { value: input.text }, ...(input.html ? { html: { value: input.html } } : {}) },
        textBody: [{ partId: "body", type: "text/plain" }],
        ...(input.html ? { htmlBody: [{ partId: "html", type: "text/html" }] } : {}),
        ...(uploaded.length ? { attachments: uploaded.map((file) => ({ blobId: file.blobId, type: file.type, name: file.name, ...(file.cid ? { cid: file.cid } : {}), disposition: file.inline ? "inline" : "attachment" })) } : {}),
        ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}),
        ...(input.sentAt ? { sentAt: input.sentAt } : {}),
      } } }, "imp"]]), "imp", "Email/set") as { created?: { imported?: { id?: string } }; notCreated?: Record<string, { type: string; description?: string }> };
      const id = created.created?.imported?.id;
      if (!id) throw unavailable(`The mail server refused the imported message: ${created.notCreated?.imported?.description ?? created.notCreated?.imported?.type ?? "unknown error"}.`);
      return { id, folderId: boxId, targetFolder };
    },
    /**
     * Makes a shared mailbox: a group account of Stalwart 1.x (`x:Account` of type Group), which cannot sign in and
     * which its members see in their own sessions. One there already for the address is taken as it is.
     */
    async createShared(address: string, name: string) {
      const wanted = address.trim().toLowerCase();
      const at = wanted.lastIndexOf("@");
      const domain = (await this.domains()).find((entry) => entry.name === wanted.slice(at + 1));
      if (!domain) throw new WorkspaceError("invalid_input", `The mail server does not hold the domain of ${wanted}. Its domains are listed in Admin › Apps › Mail.`);
      const there = (await registry()).find((entry) => entry.emailAddress?.toLowerCase() === wanted);
      if (there) {
        if ((there["@type"] ?? "User") !== "Group") throw new WorkspaceError("conflict", `${wanted} is a person's mailbox on the mail server, not a shared one.`);
        return;
      }
      const made = result(await admin([["x:Account/set", { create: { group: { "@type": "Group", name: wanted.slice(0, at), domainId: domain.id, description: name } } }, "c"]]), "c") as { notCreated?: Record<string, { type: string; description?: string }> };
      if (made.notCreated?.group) throw unavailable(`The mail server would not make ${wanted}: ${made.notCreated.group.description ?? made.notCreated.group.type}.`);
    },
    /** Adds a person's account to a shared mailbox's group, or takes it out (`memberGroupIds` of the person's account). */
    async setSharedMember(shared: string, member: string, belongs: boolean) {
      const list = await registry();
      const group = list.find((entry) => entry["@type"] === "Group" && entry.emailAddress?.toLowerCase() === shared.trim().toLowerCase());
      if (!group) throw new WorkspaceError("not_found", `The mail server has no shared mailbox ${shared}.`);
      const person = list.find((entry) => (entry["@type"] ?? "User") === "User" && entry.emailAddress?.toLowerCase() === member.trim().toLowerCase());
      if (!person) throw new WorkspaceError("not_found", `The mail server has no mailbox ${member}.`);
      if (groupIds(person.memberGroupIds).includes(group.id) === belongs) return;
      const answer = result(await admin([["x:Account/set", { update: { [person.id]: { [`memberGroupIds/${group.id}`]: belongs ? true : null } } }, "u"]]), "u") as { notUpdated?: Record<string, { type: string }> };
      if (answer.notUpdated?.[person.id]) throw unavailable(`The mail server would not change ${member}'s shared mailboxes: ${answer.notUpdated[person.id].type}.`);
    },
    /**
     * Gives a shared mailbox up: every member is taken out of its group. The group and its mail stay on the instance,
     * for its administrators to keep or delete there (modules/mail/DESIGN.md, "Open").
     */
    async removeShared(address: string) {
      const list = await registry();
      const group = list.find((entry) => entry["@type"] === "Group" && entry.emailAddress?.toLowerCase() === address.trim().toLowerCase());
      if (!group) return;
      const members = list.filter((entry) => groupIds(entry.memberGroupIds).includes(group.id));
      if (!members.length) return;
      await admin([["x:Account/set", { update: Object.fromEntries(members.map((entry) => [entry.id, { [`memberGroupIds/${group.id}`]: null }])) }, "u"]]);
    },
    /** File a first-day message directly in a verified local recipient's Inbox when no outbound route is configured. */
    async welcomeLocal(address: string, id: string, message: { subject: string; text: string; language: string }, retry = false) {
      const where = await reach({ address });
      const { accountId } = where;
      const { inbox } = await folders(where);
      if (!inbox) throw unavailable("The personal mailbox has no Inbox.");
      const messageId = `first-day-${id}@${domainOf(address)}`;
      // The state precedes the lookup. Concurrent workers and a lost reply cannot create another email on retry.
      const check = result(await jmap(where, [["Email/get", { accountId, ids: [], properties: ["id"] }, "v"]]), "v");
      if (retry) {
        // Stalwart indexes header searches asynchronously. Its account listing already contains the durable email.
        // Read only IDs on an ambiguous retry, including messages moved out of the Inbox.
        for (let position = 0; ; position += 100) {
          const replies = await jmap(where, [
            ["Email/query", { accountId, position, limit: 100 }, "q"],
            ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "messageId"] }, "g"],
          ]);
          const page = result(replies, "g", "Email/get") as { state: string; list: JmapEmail[] };
          if (page.state !== check.state) throw unavailable("The mailbox changed while its first welcome was being reconciled.");
          if (page.list.some(email => email.messageId?.some(value => bareId(value) === messageId))) return;
          if ((result(replies, "q").ids as string[]).length < 100) break;
        }
      }
      if (typeof check.state !== "string") throw unavailable("The mail server did not provide a state for the personal mailbox.");
      const resultSet = result(await jmap(where, [["Email/set", { accountId, ifInState: check.state, create: { welcome: {
        mailboxIds: { [inbox]: true }, keywords: {}, messageId: [messageId],
        from: [{ name: "Workspace Agent", email: `postmaster@${domainOf(address)}` }], to: [{ email: address }], subject: message.subject,
        textBody: [{ partId: "welcome", type: "text/plain", language: [message.language] }], bodyValues: { welcome: { value: message.text } },
      } } }, "w"]]), "w", "Email/set") as { created?: { welcome?: { id?: string } } };
      if (!resultSet.created?.welcome?.id) throw unavailable("The local mailbox did not accept its first-day welcome.");
    },
    /**
     * Submits one message the workspace sends of its own accord (K3's route through the organization's own mail
     * server; modules/mail/DESIGN.md, "Workspace mail through Stalwart"). It is sent from the account at the sender's
     * address, made on the instance as one nobody signs in to where the instance holds the domain and no account
     * there yet, and reached with the master login like any other. The message is written in that account's Drafts and
     * submitted in one request with an envelope id (ENVID, RFC 3461, as E4's sends; a random UUID, since such a message
     * has no send of its own), and destroyed once submitted: it may carry a single-use link, which no mailbox keeps.
     * A refusal that will not change (the address, the recipient, the message) is a WorkspaceError; a server that
     * does not answer, or one that refuses for now, is a plain Error, so that whoever queued it tries again.
     */
    async submitOwn(message: OwnMessage): Promise<{ submission: string; envId: string }> {
      const sender = message.from.address.trim().toLowerCase();
      const to = message.to.trim().toLowerCase();
      await senderAccount(sender);
      const current = await session(sender);
      const where = { login: sender, session: current, accountId: current.accountId, own: current.accountId };
      const { drafts } = await folders(where);
      if (!drafts) throw unavailable(`The mailbox ${sender} has no Drafts folder to send from.`);
      const identities = result(await jmap(where, [["Identity/get", { accountId: where.own, ids: null }, "i"]], [MAIL, SUBMISSION]), "i").list as { id: string; email: string }[];
      let identity = identities.find((entry) => entry.email.toLowerCase() === sender)?.id;
      if (!identity) {
        const made = result(await jmap(where, [["Identity/set", { accountId: where.own, create: { own: { email: sender, name: message.from.name ?? "" } } }, "n"]], [MAIL, SUBMISSION]), "n") as { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }> };
        identity = made.created?.own?.id;
        if (!identity) throw new WorkspaceError("precondition_failed", `The mail server does not let ${sender} send as itself: ${made.notCreated?.own?.description ?? made.notCreated?.own?.type ?? "no identity"}.`);
      }
      const envId = randomUUID();
      const text = { partId: "text", type: "text/plain", ...(message.language ? { language: [message.language] } : {}) };
      // A blob keeps the iTIP method in Content-Type. Stalwart chooses the headers of inline bodyValues itself.
      const calendar = message.calendar && await upload(where, where.own, {
        name: "invite.ics", type: `text/calendar; charset=UTF-8; method=${message.calendar.method}`, bytes: Buffer.from(message.calendar.content),
      });
      const body = calendar
        ? { bodyStructure: { type: "multipart/alternative", subParts: [text, { blobId: calendar.blobId, "header:Content-Type": calendar.type }] } }
        : { textBody: [text] };
      const responses = await jmap(where, [
        ["Email/set", { accountId: where.own, create: { own: {
          mailboxIds: { [drafts]: true }, keywords: { $draft: true, $seen: true },
          from: [{ email: sender, ...(message.from.name ? { name: message.from.name } : {}) }], to: [{ email: to }], subject: message.subject,
          messageId: [`${randomUUID()}@${domainOf(sender)}`],
          // Sent by the workspace, not by a person: nobody's auto-reply answers it (RFC 3834).
          "header:Auto-Submitted:asText": "auto-generated",
          bodyValues: { text: { value: message.text } }, ...body,
        } } }, "e"],
        ["EmailSubmission/set", {
          accountId: where.own, create: { submission: {
            identityId: identity, emailId: "#own",
            envelope: { mailFrom: { email: sender, parameters: { ENVID: envId } }, rcptTo: [{ email: to, parameters: null }] },
          } },
          onSuccessDestroyEmail: ["#submission"],
        }, "s"],
        readNewSubmission(where.own),
      ], [MAIL, SUBMISSION]);
      const draft = result(responses, "e", "Email/set") as { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; description?: string }> };
      if (draft.notCreated?.own) throw new WorkspaceError("precondition_failed", `The mail server would not take the message: ${draft.notCreated.own.description ?? draft.notCreated.own.type}.`);
      const submitted = result(responses, "s", "EmailSubmission/set") as {
        created?: Record<string, { id: string; deliveryStatus?: Record<string, JmapDelivery> }>;
        notCreated?: Record<string, { type: string; description?: string }>;
      };
      const created = submitted.created?.submission;
      if (!created) {
        // What was not sent is not kept either: it may carry a single-use link.
        const made = draft.created?.own?.id;
        if (made) await jmap(where, [["Email/set", { accountId: where.own, destroy: [made] }, "d"]]).catch(() => undefined);
        const refusal = submitted.notCreated?.submission;
        const why = `The mail server refused the message: ${refusal?.description ?? refusal?.type ?? "without saying why"}.`;
        if (refusal && FOR_NOW.has(refusal.type)) throw new Error(why);
        throw new WorkspaceError("precondition_failed", why);
      }
      // A recipient refused at once is refused for good; one refused for now waits in the instance's queue, which tries again.
      const status = Object.entries(recipientReplies(responses, created.id) ?? {}).find(([address]) => address.toLowerCase() === to)?.[1];
      const reply = status?.smtpReply;
      if (reply?.startsWith("5") || status?.delivered === "no") throw new WorkspaceError("precondition_failed", `The mail server refused ${to}: ${reply ?? "not delivered"}.`);
      return { submission: created.id, envId };
    },
    /**
     * The DKIM keys the instance signs a domain's mail with, as the TXT records to publish (RFC 6376, section 3.6.1):
     * its active `x:DkimSignature` entries of DKIM1, at `<selector>._domainkey.<domain>`. Nothing when the instance
     * does not hold the domain or signs it with none.
     */
    async dkimRecords(domain: string): Promise<{ selector: string; value: string }[]> {
      const found = (await this.domains()).find((entry) => entry.name === domain.trim().toLowerCase());
      if (!found) return [];
      const responses = await admin([
        ["x:DkimSignature/query", { filter: { domainId: found.id } }, "q"],
        ["x:DkimSignature/get", { "#ids": { resultOf: "q", name: "x:DkimSignature/query", path: "/ids" }, properties: ["selector", "publicKey", "stage", "domainId"] }, "g"],
      ]);
      const list = result(responses, "g", "x:DkimSignature/get").list as { "@type"?: string; selector?: string; publicKey?: string | null; stage?: string; domainId?: string }[];
      return list.filter((entry) => entry.selector && entry.publicKey && (entry.stage ?? "active") === "active" && entry.domainId === found.id && DKIM1[entry["@type"] ?? ""])
        .map((entry) => ({ selector: entry.selector!, value: `v=DKIM1; k=${DKIM1[entry["@type"]!]}; p=${entry.publicKey}` }));
    },
  };

  /**
   * The account the workspace's own mail is sent from: the one at the sender's address, or one made for it where the
   * instance holds the domain, with no password, so that only the master login reaches it (see submitOwn).
   */
  async function senderAccount(address: string) {
    async function exists() {
      const there = (await registry()).find(entry => entry.emailAddress?.toLowerCase() === address);
      if (there && (there["@type"] ?? "User") !== "User") throw new WorkspaceError("precondition_failed", `${address} is a shared mailbox on the mail server, which sends nothing by itself. Choose another sender's address in Admin › Apps › Workspace mail.`);
      return Boolean(there);
    }
    if (await exists()) return;
    const at = address.lastIndexOf("@");
    const held = await stalwartDomains();
    const domain = held.find((entry) => entry.name === address.slice(at + 1));
    if (!domain) {
      throw new WorkspaceError("precondition_failed", `The mail server does not hold the domain of ${address}${held.length ? `; it holds ${held.map((entry) => entry.name).join(", ")}` : ""}. Set the sender's address at one of its domains in Admin › Apps › Workspace mail, or add the domain to the mail server.`);
    }
    try {
      const made = result(await admin([["x:Account/set", { create: { sender: { "@type": "User", name: address.slice(0, at), domainId: domain.id, description: "Sends the workspace's own mail: invitations, notifications and notices." } } }, "c"]]), "c") as { notCreated?: Record<string, { type: string; description?: string }> };
      const refused = made.notCreated?.sender;
      if (refused) throw unavailable(`The mail server would not make ${address} to send the workspace's mail from: ${refused.description ?? refused.type}.`);
    } catch (error) {
      // Two first deliveries may race to create the sender. Continue only if its ordinary mailbox now exists.
      if (!await exists()) throw error;
    }
  }
  async function stalwartDomains() {
    const list = result(await admin([["x:Domain/get", { ids: null, properties: ["name"] }, "d"]]), "d").list as { id: string; name: string }[];
    return list.map(({ id, name }) => ({ id, name: name.toLowerCase() }));
  }
}

/** One message the workspace sends of its own accord, as `OUTBOUND_MAIL` hands it to the organization's own server. */
export interface OwnMessage {
  from: { address: string; name?: string };
  to: string;
  subject: string;
  text: string;
  language?: string;
  calendar?: { method: string; content: string };
}
/** Refusals of a submission that may pass later (RFC 8620, section 5.3; RFC 8621, section 7.5): tried again. */
const FOR_NOW = new Set(["rateLimit", "overQuota", "serverFail", "serverUnavailable"]);
/** DKIM1's key types by Stalwart's signature variants; DKIM2's are not published as DKIM1 records. */
const DKIM1: Record<string, string> = { Dkim1Ed25519Sha256: "ed25519", Dkim1RsaSha256: "rsa" };
export type StalwartClient = ReturnType<typeof stalwartClient>;

/** Stalwart as a provider of the contract, reaching each organization's own instance (decision 0027, item 3). */
export function stalwartProvider(connectionOf: (workspace: string) => Promise<StalwartConnection | { reason: string } | undefined>, options: { fetch?: Fetch; timeoutMs?: number } = {}): MailProvider & { client(workspace: string): Promise<StalwartClient> } {
  async function client(workspace: string) {
    const connection = await connectionOf(workspace);
    if (!connection) throw new WorkspaceError("not_configured", "The organization has no mail server. An administrator sets one in Admin › Apps › Mail.");
    if ("reason" in connection) throw new WorkspaceError("not_configured", connection.reason);
    return stalwartClient(connection, options);
  }
  return {
    kind: "stalwart",
    abilities: stalwartAbilities,
    regional: { sentDate: "offset", receivedDate: true, contentLanguage: true, storage: "organization" },
    client,
    async state(workspace): Promise<MailProviderState> {
      const connection = await connectionOf(workspace);
      if (!connection) return { configured: false, ready: false, reason: "The organization has no mail server. An administrator sets one in Admin › Apps › Mail." };
      if ("reason" in connection) return { configured: false, ready: false, reason: connection.reason };
      try {
        await stalwartClient(connection, options).domains();
        return { configured: true, ready: true, server: "Stalwart" };
      } catch (error) {
        return { configured: true, ready: false, reason: (error as Error).message, server: "Stalwart" };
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
