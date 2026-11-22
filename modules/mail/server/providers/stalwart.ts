import { WorkspaceError } from "@open-workspace/core/errors";
import { domainOf, folderRoles, searchConditions, type Address, type Attachment, type DeliveryRecord, type Folder, type FolderRole, type MailQuery, type Message, type ThreadSummary } from "@open-workspace/mail-contracts";
import { CORE, jmapClient, JmapMethodError, MAIL, PRINCIPALS, STALWART, SUBMISSION, type Invocation, type JmapClient } from "./jmap.ts";
import { abilitiesOf, CredentialRefused, type MailProvider, type MessageChange, type OutgoingMessage, type ProviderAccount, type Submitted } from "./provider.ts";

/*
 * Stalwart over JMAP (MAIL-002): mailboxes, search, drafts and submission by RFC 8621, and accounts, domains and
 * listeners through Stalwart's own management objects (`x:Domain`, `x:Account`, `x:NetworkListener`) on the same
 * endpoint, which is how its 1.x releases are managed. The workspace holds every credential; the page never talks
 * to Stalwart. Everything is reached as the mailbox's own account, so Stalwart's checks hold besides the workspace's.
 */

type Email = {
  id: string; blobId: string; threadId: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean>; size: number; receivedAt: string;
  messageId?: string[] | null; inReplyTo?: string[] | null; references?: string[] | null; from?: Address[] | null; to?: Address[] | null; cc?: Address[] | null;
  bcc?: Address[] | null; replyTo?: Address[] | null; subject?: string | null; preview?: string; hasAttachment?: boolean;
  bodyValues?: Record<string, { value: string }>; textBody?: Part[]; htmlBody?: Part[]; attachments?: Part[];
};
type Part = { partId?: string; blobId?: string; type: string; name?: string | null; size?: number; cid?: string | null; disposition?: string | null };
type Mailbox = { id: string; name: string; parentId?: string | null; role?: string | null; totalEmails: number; unreadEmails: number };

const SUMMARY = ["id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt", "from", "to", "subject", "preview", "hasAttachment"];
const FULL = [...SUMMARY, "messageId", "inReplyTo", "references", "cc", "bcc", "replyTo", "bodyValues", "textBody", "htmlBody", "attachments"];
const MAX_BODY = 1_000_000;

const clientOf = (account: ProviderAccount, timeoutMs?: number): JmapClient => {
  if (!account.address) throw new WorkspaceError("not_configured", "Self-hosted mail is not connected. An administrator connects it in Admin › Apps › Mail.");
  if (!account.credential) throw new CredentialRefused(`The workspace has no credential for ${account.mailbox.address}. An administrator sets the mailbox up again.`);
  return jmapClient({ address: account.address, login: account.mailbox.login ?? account.mailbox.address, secret: account.credential, timeoutMs });
};

const addresses = (list?: Address[] | null): Address[] => (list ?? []).map((entry) => (entry.name ? { name: entry.name, email: entry.email } : { email: entry.email }));
const roleOf = (role?: string | null): FolderRole | undefined => role && (folderRoles as readonly string[]).includes(role) ? role as FolderRole : undefined;
const bracketless = (id: string) => id.replace(/^<|>$/g, "");

export function summaryOf(email: Email): ThreadSummary {
  const from = addresses(email.from);
  return {
    id: email.id, threadId: email.threadId, folderIds: Object.keys(email.mailboxIds ?? {}), from, to: addresses(email.to), subject: email.subject ?? "",
    preview: email.preview ?? "", receivedAt: Date.parse(email.receivedAt), unread: !email.keywords?.$seen, starred: Boolean(email.keywords?.$flagged),
    hasAttachment: Boolean(email.hasAttachment), size: email.size, count: 1, participants: from,
  };
}

export function messageOf(email: Email): Message {
  const summary = summaryOf(email);
  const values = email.bodyValues ?? {};
  const textOf = (parts?: Part[]) => (parts ?? []).filter((part) => part.partId && values[part.partId]).map((part) => values[part.partId!].value);
  const html = (email.htmlBody ?? []).some((part) => part.type === "text/html") ? textOf((email.htmlBody ?? []).filter((part) => part.type === "text/html")).join("") : undefined;
  const text = textOf((email.textBody ?? []).filter((part) => part.type === "text/plain")).join("\n");
  const attachments: Attachment[] = (email.attachments ?? []).filter((part) => part.blobId).map((part) => ({
    blobId: part.blobId!, name: part.name ?? (part.type === "message/rfc822" ? "message.eml" : "attachment"), type: part.type, size: part.size ?? 0,
    ...(part.cid ? { cid: bracketless(part.cid) } : {}), inline: part.disposition === "inline" || Boolean(part.cid && html?.includes(`cid:${bracketless(part.cid)}`)),
  }));
  return {
    ...summary, cc: addresses(email.cc), bcc: addresses(email.bcc), replyTo: addresses(email.replyTo),
    ...(email.messageId?.[0] ? { messageId: bracketless(email.messageId[0]) } : {}),
    ...(email.inReplyTo?.length ? { inReplyTo: email.inReplyTo.map(bracketless) } : {}), ...(email.references?.length ? { references: email.references.map(bracketless) } : {}),
    ...(html !== undefined ? { html } : {}), ...(text ? { text } : {}), attachments, remoteContent: 0, cards: [],
    protection: { transport: "local", atRest: "unknown", endToEnd: false },
  };
}

/** A search as JMAP's `Email/query` filter (RFC 8621, section 4.4.1): every condition given, together. */
export function filterOf(query: MailQuery, excluded: string[]): Record<string, unknown> {
  const conditions: Record<string, unknown>[] = [];
  if (query.folder) conditions.push({ inMailbox: query.folder });
  else if (excluded.length) conditions.push({ inMailboxOtherThan: excluded });
  for (const field of ["from", "to", "subject", "body", "text"] as const) if (query[field]?.trim()) conditions.push({ [field]: query[field]!.trim() });
  if (query.after !== undefined) conditions.push({ after: new Date(query.after).toISOString() });
  if (query.before !== undefined) conditions.push({ before: new Date(query.before).toISOString() });
  if (query.hasAttachment !== undefined) conditions.push({ hasAttachment: query.hasAttachment });
  if (query.starred) conditions.push({ hasKeyword: "$flagged" });
  if (query.unread) conditions.push({ notKeyword: "$seen" });
  return conditions.length === 1 ? conditions[0] : { operator: "AND", conditions };
}

async function mailboxesOf(client: JmapClient) {
  const accountId = await client.accountFor();
  const [answer] = await client.call([["Mailbox/get", { accountId, ids: null }, "m"]]);
  return answer.list as Mailbox[];
}
const byRole = (mailboxes: Mailbox[], role: string) => mailboxes.find((mailbox) => mailbox.role === role)?.id;

function draftOf(message: OutgoingMessage, mailboxId: string, attachments: { blobId: string; type: string; name: string; size: number }[]) {
  const bodyValues: Record<string, { value: string }> = { t: { value: message.text } };
  if (message.html) bodyValues.h = { value: message.html };
  return {
    mailboxIds: { [mailboxId]: true }, keywords: { $draft: true, $seen: true },
    from: [message.from], to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject,
    messageId: [message.messageId], ...(message.inReplyTo ? { inReplyTo: [message.inReplyTo] } : {}), ...(message.references?.length ? { references: message.references } : {}),
    bodyValues, textBody: [{ partId: "t", type: "text/plain" }], ...(message.html ? { htmlBody: [{ partId: "h", type: "text/html" }] } : {}),
    attachments: attachments.map((file) => ({ blobId: file.blobId, type: file.type, name: file.name, disposition: "attachment" })),
  };
}

/** Uploads what the workspace composed for a message, as an attached `.eml`, beside what was uploaded before. */
async function attachmentsOf(client: JmapClient, message: OutgoingMessage) {
  const composed = await Promise.all(message.files.map(async (file) => ({ ...(await client.upload(file.bytes, file.type)), name: file.name, type: file.type, size: file.bytes.byteLength })));
  return [...message.attachments, ...composed];
}

export function stalwartProvider(options: { timeoutMs?: number } = {}): MailProvider {
  const client = (account: ProviderAccount) => clientOf(account, options.timeoutMs);
  async function emailsOf(jmap: JmapClient, ids: string[], properties: string[]) {
    if (!ids.length) return [];
    const accountId = await jmap.accountFor();
    const [answer] = await jmap.call([["Email/get", { accountId, ids, properties, fetchHTMLBodyValues: true, fetchTextBodyValues: true, maxBodyValueBytes: MAX_BODY }, "e"]]);
    return answer.list as Email[];
  }
  const provider: MailProvider = {
    kind: "stalwart",
    abilities: abilitiesOf(
      { sharedMailboxes: true, sendAs: true, deliveryStatus: true, serverSearch: true, push: false, original: true, manageAccounts: true, search: [...searchConditions] },
      { push: "New mail is shown when the list is read again; announcing it as it arrives comes with the live channel's notifications (MAIL-026, K3)." },
    ),
    async test(account) {
      await client(account).session();
    },
    async folders(account) {
      return (await mailboxesOf(client(account))).map((mailbox): Folder => {
        const role = roleOf(mailbox.role);
        return { id: mailbox.id, name: mailbox.name, ...(role ? { role } : {}), ...(mailbox.parentId ? { parentId: mailbox.parentId } : {}), total: mailbox.totalEmails, unread: mailbox.unreadEmails };
      });
    },
    async threads(account, query) {
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const mailboxes = await mailboxesOf(jmap);
      const excluded = query.folder ? [] : ["trash", "junk"].map((role) => byRole(mailboxes, role)).filter((id): id is string => Boolean(id));
      const position = query.position ?? 0;
      const limit = Math.min(query.limit ?? 50, 200);
      const calls: Invocation[] = [
        ["Email/query", { accountId, filter: filterOf(query, excluded), sort: [{ property: "receivedAt", isAscending: false }], collapseThreads: true, position, limit, calculateTotal: true }, "q"],
        ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: SUMMARY }, "e"],
        ["Thread/get", { accountId, "#ids": { resultOf: "e", name: "Email/get", path: "/list/*/threadId" } }, "t"],
        ["Email/get", { accountId, "#ids": { resultOf: "t", name: "Thread/get", path: "/list/*/emailIds" }, properties: ["id", "threadId", "from", "keywords", "hasAttachment", "receivedAt"] }, "a"],
      ];
      const [found, latest, threads, all] = await jmap.call(calls);
      const members = new Map<string, Email[]>();
      for (const email of all.list as Email[]) members.set(email.threadId, [...members.get(email.threadId) ?? [], email]);
      const counts = new Map((threads.list as { id: string; emailIds: string[] }[]).map((thread) => [thread.id, thread.emailIds.length]));
      const list = (latest.list as Email[]).map((email): ThreadSummary => {
        const summary = summaryOf(email);
        const mates = (members.get(email.threadId) ?? [email]).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
        const participants: Address[] = [];
        for (const mate of mates) for (const sender of addresses(mate.from)) if (!participants.some((known) => known.email === sender.email)) participants.push(sender);
        return {
          ...summary, count: counts.get(email.threadId) ?? 1, participants: participants.length ? participants : summary.from,
          unread: mates.some((mate) => !mate.keywords?.$seen), starred: mates.some((mate) => Boolean(mate.keywords?.$flagged)),
          hasAttachment: mates.some((mate) => Boolean(mate.hasAttachment)),
        };
      });
      // The query's order is the newest first; Email/get answers in the order it was asked.
      const order = new Map((found.ids as string[]).map((id, index) => [id, index]));
      list.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      return { mailbox: account.mailbox.id, threads: list, position: Number(found.position ?? position), total: Number(found.total ?? list.length) };
    },
    async thread(account, threadId) {
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const [threads] = await jmap.call([["Thread/get", { accountId, ids: [threadId] }, "t"]]);
      const ids = ((threads.list as { emailIds: string[] }[])[0]?.emailIds) ?? [];
      if (!ids.length) throw new WorkspaceError("not_found", "There is no such conversation in this mailbox.");
      return (await emailsOf(jmap, ids, FULL)).map(messageOf).sort((a, b) => a.receivedAt - b.receivedAt);
    },
    async message(account, id) {
      const [email] = await emailsOf(client(account), [id], FULL);
      if (!email) throw new WorkspaceError("not_found", "There is no such message in this mailbox.");
      return messageOf(email);
    },
    async update(account, ids, change: MessageChange) {
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const patch: Record<string, unknown> = {};
      if (change.unread !== undefined) patch["keywords/$seen"] = change.unread ? null : true;
      if (change.starred !== undefined) patch["keywords/$flagged"] = change.starred ? true : null;
      let target = change.folder;
      if (change.trash) {
        target = byRole(await mailboxesOf(jmap), "trash");
        if (!target) throw new WorkspaceError("unsupported", "This mailbox has no Trash.");
      }
      if (target) patch.mailboxIds = { [target]: true };
      const [answer] = await jmap.call([["Email/set", { accountId, update: Object.fromEntries(ids.map((id) => [id, patch])) }, "u"]]);
      const failed = Object.keys(answer.notUpdated as Record<string, unknown> ?? {});
      if (failed.length) throw new WorkspaceError("not_found", `${failed.length} of the messages could not be changed.`);
    },
    async blob(account, blobId) {
      return client(account).download(blobId);
    },
    async upload(account, bytes, type) {
      return (await client(account).upload(bytes, type)).blobId;
    },
    async original(account, id) {
      const jmap = client(account);
      const [email] = await emailsOf(jmap, [id], ["blobId"]);
      if (!email) throw new WorkspaceError("not_found", "There is no such message in this mailbox.");
      return (await jmap.download(email.blobId, "message.eml", "message/rfc822")).bytes;
    },
    async saveDraft(account, message, replaces) {
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const drafts = byRole(await mailboxesOf(jmap), "drafts");
      if (!drafts) throw new WorkspaceError("unsupported", "This mailbox has no Drafts folder.");
      const [answer] = await jmap.call([["Email/set", {
        accountId, create: { d: draftOf(message, drafts, await attachmentsOf(jmap, message)) }, ...(replaces ? { destroy: [replaces] } : {}),
      }, "s"]]);
      const made = (answer.created as Record<string, { id: string }> | undefined)?.d;
      if (!made) throw new WorkspaceError("invalid_input", `The mail server did not keep the draft: ${JSON.stringify(answer.notCreated ?? {})}.`);
      return made.id;
    },
    async removeDraft(account, id) {
      const jmap = client(account);
      await jmap.call([["Email/set", { accountId: await jmap.accountFor(), destroy: [id] }, "x"]]);
    },
    async send(account, message, signal) {
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const [mailboxes, identities] = await jmap.call([["Mailbox/get", { accountId, ids: null }, "m"], ["Identity/get", { accountId, ids: null }, "i"]], [CORE, MAIL, SUBMISSION]);
      const list = mailboxes.list as Mailbox[];
      const drafts = byRole(list, "drafts");
      const sent = byRole(list, "sent");
      if (!drafts) throw new WorkspaceError("unsupported", "This mailbox has no Drafts folder to submit from.");
      const identity = (identities.list as { id: string; email: string }[]).find((entry) => entry.email.toLowerCase() === message.from.email.toLowerCase());
      if (!identity) throw new WorkspaceError("forbidden", `The mail server does not let this mailbox send as ${message.from.email}.`);
      const files = await attachmentsOf(jmap, message);
      const rcptTo = [...message.to, ...message.cc, ...message.bcc].map((entry) => ({ email: entry.email }));
      const onSuccess: Record<string, unknown> = { "keywords/$draft": null, [`mailboxIds/${drafts}`]: null };
      if (sent) onSuccess[`mailboxIds/${sent}`] = true;
      let answers: Record<string, unknown>[];
      try {
        answers = await jmap.call([
          ["Email/set", { accountId, create: { d: draftOf(message, drafts, files) } }, "s"],
          ["EmailSubmission/set", {
            accountId, create: { m: { identityId: identity.id, emailId: "#d", envelope: { mailFrom: { email: message.from.email }, rcptTo } } },
            onSuccessUpdateEmail: { "#m": onSuccess },
          }, "m"],
        ], [CORE, MAIL, SUBMISSION], signal);
      } catch (error) {
        if (error instanceof JmapMethodError) throw new WorkspaceError("invalid_input", `The mail server refused the message: ${error.message}.`);
        throw error;
      }
      const email = (answers[0].created as Record<string, { id: string }> | undefined)?.d;
      const submission = (answers[1].created as Record<string, { id: string }> | undefined)?.m;
      if (!submission) {
        const refusal = Object.values(answers[1].notCreated as Record<string, { type: string; description?: string }> ?? {})[0];
        if (email) await jmap.call([["Email/set", { accountId, destroy: [email.id] }, "x"]]).catch(() => undefined);
        throw new WorkspaceError(refusal?.type === "forbiddenFrom" ? "forbidden" : "invalid_input", `The mail server refused to send: ${refusal?.description ?? refusal?.type ?? "no reason given"}.`);
      }
      return { submissionId: submission.id, ...(email ? { emailId: email.id } : {}) };
    },
    async findSent(account, messageId) {
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const [found, emails] = await jmap.call([
        ["Email/query", { accountId, filter: { header: ["Message-ID", `<${messageId}>`] } }, "q"],
        ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "keywords"] }, "e"],
      ]);
      const ids = found.ids as string[];
      if (!ids.length) return undefined;
      const [submissions] = await jmap.call([["EmailSubmission/query", { accountId, filter: { emailIds: ids } }, "s"]], [CORE, MAIL, SUBMISSION]);
      const submission = (submissions.ids as string[])[0];
      if (submission) return { submissionId: submission, emailId: ids[0] };
      const kept = (emails.list as Email[]).find((email) => !email.keywords?.$draft);
      if (kept) return { emailId: kept.id };
      // A draft left by an attempt that never reached submission is taken away, so the next attempt starts clean.
      const leftover = (emails.list as Email[]).map((email) => email.id);
      if (leftover.length) await jmap.call([["Email/set", { accountId, destroy: leftover }, "x"]]);
      return undefined;
    },
    async delivery(account, submitted) {
      if (!submitted.submissionId) return [];
      const jmap = client(account);
      const accountId = await jmap.accountFor();
      const [answer] = await jmap.call([["EmailSubmission/get", { accountId, ids: [submitted.submissionId] }, "s"]], [CORE, MAIL, SUBMISSION]);
      const submission = (answer.list as { deliveryStatus?: Record<string, { smtpReply: string; delivered: string }> | null; envelope?: { rcptTo: { email: string }[] } }[])[0];
      if (!submission) return [];
      const local = new Set([domainOf(account.mailbox.address)]);
      return deliveryOf(submission.deliveryStatus ?? null, submission.envelope?.rcptTo.map((entry) => entry.email) ?? [], local);
    },
  };
  return provider;
}

/** JMAP's delivery status (RFC 8621, section 7) as the states a person reads (MAIL-030). */
export function deliveryOf(status: Record<string, { smtpReply: string; delivered: string }> | null, recipients: string[], localDomains: Set<string>): DeliveryRecord[] {
  if (!status) return recipients.map((recipient) => ({ recipient, status: "unavailable" }));
  return Object.entries(status).map(([recipient, entry]): DeliveryRecord => {
    const reply = entry.smtpReply?.trim();
    const local = localDomains.has(domainOf(recipient));
    switch (entry.delivered) {
      case "yes": return { recipient, status: local ? "delivered" : "accepted", ...(reply ? { reason: reply } : {}) };
      case "no": return { recipient, status: "bounced", ...(reply ? { reason: reply } : {}) };
      case "queued": return reply && /^4/.test(reply) ? { recipient, status: "retrying", reason: reply } : { recipient, status: "queued" };
      default: return { recipient, status: "unavailable" };
    }
  });
}

/** Stalwart's management, as its administrator (MAIL-002): domains, accounts and the listeners of a local instance. */
export function stalwartAdmin(options: { address: string; login: string; secret: string; timeoutMs?: number }) {
  const jmap = jmapClient(options);
  const using = [CORE, STALWART];
  async function set(object: string, args: Record<string, unknown>) {
    const accountId = await jmap.accountFor(STALWART);
    const [answer] = await jmap.call([[`x:${object}/set`, { accountId, ...args }, "s"]], using);
    const refused = Object.values({ ...(answer.notCreated as object ?? {}), ...(answer.notUpdated as object ?? {}), ...(answer.notDestroyed as object ?? {}) })[0] as { type: string; description?: string } | undefined;
    if (refused) throw new WorkspaceError(refused.type === "alreadyExists" ? "conflict" : "invalid_input", `Stalwart refused it: ${refused.description ?? refused.type}.`);
    return answer;
  }
  async function list<T>(object: string): Promise<T[]> {
    const accountId = await jmap.accountFor(STALWART);
    const [answer] = await jmap.call([[`x:${object}/get`, { accountId, ids: null }, "g"]], using);
    return answer.list as T[];
  }
  return {
    /** Answers when the instance answers, with what it says of itself. */
    async health() {
      const session = await jmap.session();
      const about = session.capabilities[STALWART] as { version?: string } | undefined;
      return { version: about?.version };
    },
    async domains() {
      return (await list<{ id: string; name: string }>("Domain")).map((domain) => domain.name);
    },
    async addDomain(name: string) {
      const known = await list<{ id: string; name: string }>("Domain");
      const found = known.find((domain) => domain.name === name);
      if (found) return found.id;
      const answer = await set("Domain", { create: { d: { name, enable: true, allowRelaying: false } } });
      return (answer.created as Record<string, { id: string }>).d.id;
    },
    async accounts() {
      return list<{ id: string; "@type": string; name: string; emailAddress?: string; domainId?: string }>("Account");
    },
    /** Makes an account of a person or a shared mailbox, signing in with its full address and `secret`, unless it exists. */
    async addAccount(address: string, secret: string, description?: string) {
      const [name, domain] = [address.slice(0, address.lastIndexOf("@")), domainOf(address)];
      const domainId = await this.addDomain(domain);
      const existing = (await this.accounts()).find((account) => (account.emailAddress ?? `${account.name}@${domain}`).toLowerCase() === address.toLowerCase());
      if (existing) {
        await set("Account", { update: { [existing.id]: { credentials: { 0: { "@type": "Password", secret } } } } });
        return existing.id;
      }
      const answer = await set("Account", { create: { a: { "@type": "User", name, domainId, emailAddress: address, ...(description ? { description } : {}), credentials: { 0: { "@type": "Password", secret } } } } });
      return (answer.created as Record<string, { id: string }>).a.id;
    },
    async removeAccount(id: string) {
      await set("Account", { destroy: [id] });
    },
    /** Binds the instance's listeners to the machine itself (MAIL-011). */
    async listen(binds: { name: string; protocol: "http" | "smtp" | "imap"; bind: string }[]) {
      const known = await list<{ id: string; name: string }>("NetworkListener");
      const create = Object.fromEntries(binds.filter((entry) => !known.some((listener) => listener.name === entry.name))
        .map((entry, index) => [`l${index}`, { name: entry.name, protocol: entry.protocol, bind: [entry.bind] }]));
      if (Object.keys(create).length) await set("NetworkListener", { create });
    },
  };
}

/**
 * Brings a shared mailbox's sharing in line with the workspace's members (MAIL-024), as the shared account itself, by
 * JMAP Sharing (RFC 9670): readers may read, those who may send as it may also write, so mail programs hold to it too.
 */
export async function shareWith(account: ProviderAccount, members: { address: string; read: boolean; sendAs: boolean }[]) {
  const jmap = clientOf(account);
  const accountId = await jmap.accountFor();
  const [principals, mailboxes] = await jmap.call([
    ["Principal/query", { accountId, filter: {} }, "p"],
    ["Mailbox/get", { accountId, ids: null, properties: ["id", "shareWith"] }, "m"],
  ], [CORE, MAIL, PRINCIPALS]);
  const [found] = await jmap.call([["Principal/get", { accountId, ids: principals.ids, properties: ["id", "email"] }, "g"]], [CORE, PRINCIPALS]);
  const byAddress = new Map((found.list as { id: string; email?: string }[]).map((principal) => [principal.email?.toLowerCase(), principal.id]));
  const rights = Object.fromEntries(members.filter((member) => member.read && byAddress.has(member.address.toLowerCase())).map((member) => [byAddress.get(member.address.toLowerCase())!, {
    mayReadItems: true, mayAddItems: member.sendAs, mayRemoveItems: member.sendAs, maySetSeen: true, maySetKeywords: member.sendAs, mayCreateChild: false,
    mayRename: false, mayDelete: false, maySubmit: member.sendAs,
  }]));
  const update = Object.fromEntries((mailboxes.list as { id: string }[]).map((mailbox) => [mailbox.id, { shareWith: rights }]));
  await jmap.call([["Mailbox/set", { accountId, update }, "u"]], [CORE, MAIL, PRINCIPALS]);
}
