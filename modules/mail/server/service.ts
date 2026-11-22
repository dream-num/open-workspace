import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  domainOf, isAddress, mailRoutes, TEST_DOMAIN, type Address, type DeliveryRecord, type FileCard, type Folder, type MailboxRights, type MailboxView, type MailQuery, type Message,
  type ProviderKind, type SendInput, type SendView, type ThreadPage,
} from "@open-workspace/mail-contracts";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import { cardHtml, cardsInText, cleanHtml } from "./clean.ts";
import { parse } from "./mime.ts";
import type { MailProvider, MessageChange, OutgoingMessage, ProviderAccount } from "./providers/provider.ts";
import type { AccessRecord, InstanceRecord, MailboxRecord, MailRepository, SendRecord } from "./repository.ts";

/*
 * What a person does with mail, checked on the server for each call (MAIL-004): which mailboxes they may use and how
 * (MAIL-022 to MAIL-024), reading, searching, changing marks, drafts, and sending once (MAIL-021). Every call names its
 * mailbox, and everything it answers belongs to that mailbox alone (MAIL-023). Providers are reached with the
 * mailbox's sealed credential, opened for the call; the page never sees one.
 */

export type Need = keyof MailboxRights;

export interface Opened {
  mailbox: MailboxRecord;
  rights: MailboxRights;
  provider: MailProvider;
  account: ProviderAccount;
  instance?: InstanceRecord;
}

export interface ServiceOptions {
  repository: MailRepository;
  secrets: SecretStore;
  events?: Events;
  providers: Partial<Record<ProviderKind, MailProvider>>;
  /** The organization's instance: the one an administrator connected, or the deployment's from its settings. */
  instanceOf(workspace: string): Promise<InstanceRecord | undefined>;
  /** Whether an address is a link to a file of this workspace, and which (MAIL-050). */
  fileOf(href: string): string | undefined;
  sendTimeoutMs(): Promise<number>;
  retentionDays(workspace: string): Promise<number>;
  now?(): number;
}

const allRights: MailboxRights = { read: true, sendAs: true, manage: true };
const rightsOf = (access: AccessRecord): MailboxRights => (access.owner ? allRights : { read: access.read, sendAs: access.sendAs, manage: access.manage });
const NOT_YOURS = "There is no such mailbox among yours. An administrator gives you a shared mailbox; you bind a mailbox of your own from the menu of mailboxes.";

export function createMailService(options: ServiceOptions) {
  const { repository, secrets, events, providers } = options;
  const now = options.now ?? Date.now;

  const providerOf = (kind: ProviderKind) => {
    const provider = providers[kind];
    if (!provider) throw new WorkspaceError("unsupported", `Mailboxes at ${kind} are not served by this workspace yet.`);
    return provider;
  };

  async function accountOf(mailbox: MailboxRecord, instance?: InstanceRecord): Promise<ProviderAccount> {
    const credential = mailbox.secretRef ? await secrets.read(mailbox.secretRef) : undefined;
    return { mailbox, ...(credential ? { credential } : {}), ...(mailbox.provider === "stalwart" && instance ? { address: instance.address } : {}) };
  }

  /** The mailboxes a person may use, each with their rights: the menu of mailboxes (MAIL-022). */
  async function mailboxesFor(context: ExecutionContext): Promise<MailboxView[]> {
    const rows = (await repository.access(context.workspace, { user: context.actor.id })).filter((row) => row.owner || row.read || row.sendAs || row.manage);
    const views: MailboxView[] = [];
    for (const row of rows) {
      const mailbox = await repository.mailbox(context.workspace, row.mailbox);
      const provider = mailbox && providers[mailbox.provider];
      if (!mailbox || !provider) continue;
      views.push({
        id: mailbox.id, address: mailbox.address, name: mailbox.name, kind: mailbox.kind, provider: mailbox.provider, rights: rightsOf(row), state: mailbox.state,
        abilities: provider.abilities, ...(mailbox.test ? { test: true } : {}),
      });
    }
    // Personal first, as Gmail lists the account signed in before the others; then by address.
    const order = { personal: 0, delegated: 1, shared: 2 };
    return views.sort((a, b) => order[a.kind] - order[b.kind] || a.address.localeCompare(b.address));
  }

  /** A mailbox the caller may use as `need` says, with what reaches it; refused otherwise, as not there (MAIL-004). */
  async function open(context: ExecutionContext, mailboxId: string, need: Need): Promise<Opened> {
    const mailbox = await repository.mailbox(context.workspace, mailboxId);
    const [row] = mailbox ? await repository.access(context.workspace, { mailbox: mailboxId, user: context.actor.id }) : [];
    if (!mailbox || !row) throw new WorkspaceError("not_found", NOT_YOURS);
    const rights = rightsOf(row);
    if (!rights.read && !rights.sendAs && !rights.manage) throw new WorkspaceError("not_found", NOT_YOURS);
    if (!rights[need]) {
      const what = { read: "read the mail of", sendAs: "send as", manage: "manage" }[need];
      throw new WorkspaceError("forbidden", `You may not ${what} ${mailbox.address}. An administrator of the mailbox can give you that right.`);
    }
    if (mailbox.state === "reconnect") throw new WorkspaceError("unauthenticated", `${mailbox.address} needs to be connected again: its provider no longer accepts the workspace's access. Bind it again from the menu of mailboxes.`);
    const instance = mailbox.provider === "stalwart" ? await options.instanceOf(context.workspace) : undefined;
    if (mailbox.provider === "stalwart" && !instance) throw new WorkspaceError("not_configured", "Self-hosted mail is not connected. An administrator connects it in Admin › Apps › Mail.");
    return { mailbox, rights, provider: providerOf(mailbox.provider), account: await accountOf(mailbox, instance), ...(instance ? { instance } : {}) };
  }

  /**
   * Calls the provider; a credential it refuses marks the mailbox for reconnecting (MAIL-007), so that the menu says
   * so, and the refusal goes back as it came.
   */
  async function through<T>(opened: Opened, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "unauthenticated" && opened.mailbox.state === "ok" && opened.mailbox.provider !== "stalwart") {
        await repository.putMailbox({ ...opened.mailbox, state: "reconnect" });
        if (events) await events.publish(systemOf(opened.mailbox.workspace), "mail.binding.changed", { mailbox: opened.mailbox.id, provider: opened.mailbox.provider, change: "reconnect" }, { subject: opened.mailbox.id });
      }
      throw error;
    }
  }

  /** The page's address of an attachment's bytes, read under the message's authorization (MAIL-061). */
  const blobAddress = (mailbox: string) => (blobId: string, type: string) => `${mailRoutes.blob(mailbox, blobId)}?type=${encodeURIComponent(type)}`;

  /** A message as Web Mail may show it: HTML cleaned, remote pictures held back, cards found (MAIL-050, MAIL-060). */
  function shown(mailboxId: string, message: Message, instance?: InstanceRecord): Message {
    const cleaned = message.html ? cleanHtml(message.html, { attachments: message.attachments, blobAddress: blobAddress(mailboxId), fileOf: options.fileOf }) : undefined;
    const cards = cleaned?.cards.length ? cleaned.cards : cardsInText(message.text ?? "", options.fileOf);
    const local = instance && message.from.every((sender) => instance.domains.includes(domainOf(sender.email)));
    return {
      ...message, ...(cleaned ? { html: cleaned.html, remoteContent: cleaned.remote } : { remoteContent: 0 }), cards,
      protection: { ...message.protection, transport: local ? "local" : message.protection.transport },
    };
  }

  async function folders(context: ExecutionContext, mailboxId: string): Promise<Folder[]> {
    const opened = await open(context, mailboxId, "read");
    return through(opened, () => opened.provider.folders(opened.account));
  }

  async function threads(context: ExecutionContext, query: MailQuery): Promise<ThreadPage> {
    const opened = await open(context, query.mailbox, "read");
    const missing = (["from", "to", "subject", "body", "text", "after", "before", "hasAttachment"] as const)
      .filter((condition) => query[condition] !== undefined && query[condition] !== "" && !opened.provider.abilities.search.includes(condition));
    if (missing.length) {
      const reasons = missing.map((condition) => opened.provider.abilities.unsupported[condition] ?? `${condition} is not searched by ${opened.mailbox.provider}`);
      throw new WorkspaceError("unsupported", `${opened.mailbox.address} cannot be searched that way: ${reasons.join("; ")}.`);
    }
    return through(opened, () => opened.provider.threads(opened.account, query));
  }

  async function thread(context: ExecutionContext, mailboxId: string, threadId: string): Promise<Message[]> {
    const opened = await open(context, mailboxId, "read");
    return (await through(opened, () => opened.provider.thread(opened.account, threadId))).map((message) => shown(mailboxId, message, opened.instance));
  }

  async function message(context: ExecutionContext, mailboxId: string, id: string): Promise<Message> {
    const opened = await open(context, mailboxId, "read");
    return shown(mailboxId, await through(opened, () => opened.provider.message(opened.account, id)), opened.instance);
  }

  /** The remote addresses a message holds: the only ones the workspace fetches for it (MAIL-060). */
  async function remoteAddresses(context: ExecutionContext, mailboxId: string, id: string) {
    const opened = await open(context, mailboxId, "read");
    const raw = await through(opened, () => opened.provider.message(opened.account, id));
    return raw.html ? cleanHtml(raw.html, { attachments: raw.attachments, blobAddress: blobAddress(mailboxId), fileOf: options.fileOf }).remoteAddresses : [];
  }

  async function update(context: ExecutionContext, mailboxId: string, ids: string[], change: MessageChange) {
    // Marking as read or starring is part of reading a mailbox; moving and deleting change it.
    const opened = await open(context, mailboxId, change.folder || change.trash ? "sendAs" : "read");
    await through(opened, () => opened.provider.update(opened.account, ids, change));
    if (events) await events.publish(context, "mail.message.changed", { mailbox: mailboxId, messages: ids.length, fields: Object.keys(change) }, { subject: mailboxId });
    return { mailbox: mailboxId, changed: ids.length };
  }

  /** A message of a mailbox the caller may read, attached as an `.eml` (MAIL-040). */
  async function asFile(context: ExecutionContext, attached: { mailbox: string; id: string }) {
    const opened = await open(context, attached.mailbox, "read");
    const [bytes, found] = await Promise.all([opened.provider.original(opened.account, attached.id), opened.provider.message(opened.account, attached.id)]);
    const name = `${(found.subject || "message").replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 80) || "message"}.eml`;
    return { name, type: "message/rfc822", bytes };
  }

  async function outgoing(context: ExecutionContext, opened: Opened, input: Omit<SendInput, "sendId">, messageId: string): Promise<OutgoingMessage> {
    const from = (input.from ?? opened.mailbox.address).trim();
    if (from.toLowerCase() !== opened.mailbox.address.toLowerCase()) {
      throw new WorkspaceError("forbidden", `${opened.mailbox.address} sends as its own address only, not as ${from}. Open the mailbox of that address from the menu of mailboxes.`);
    }
    const everyone = [...input.to, ...input.cc ?? [], ...input.bcc ?? []];
    const wrong = everyone.filter((address) => !isAddress(address.email));
    if (wrong.length) throw new WorkspaceError("invalid_input", `${wrong.map((address) => address.email).join(", ")} is not an address.`);
    const cards: FileCard[] = input.cards ?? [];
    const html = cards.length ? `${input.html ?? `<div>${escapeHtml(input.text).replace(/\n/g, "<br>")}</div>`}${cards.map(cardHtml).join("")}` : input.html;
    const text = cards.length ? `${input.text}\n\n${cards.map((card) => `${card.title}: ${card.url}`).join("\n")}` : input.text;
    let inReplyTo: string | undefined;
    let references: string[] | undefined;
    if (input.replyTo) {
      const original = await opened.provider.message(opened.account, input.replyTo).catch(() => undefined);
      if (original?.messageId) {
        inReplyTo = original.messageId;
        references = [...original.references ?? [], original.messageId];
      }
    }
    return {
      from: { name: opened.mailbox.name, email: opened.mailbox.address }, to: input.to, cc: input.cc ?? [], bcc: input.bcc ?? [], subject: input.subject, text,
      ...(html ? { html } : {}), attachments: input.attachments ?? [], files: await Promise.all((input.messages ?? []).map((attached) => asFile(context, attached))),
      messageId, ...(inReplyTo ? { inReplyTo, references } : {}),
    };
  }

  async function saveDraft(context: ExecutionContext, input: Omit<SendInput, "sendId"> & { id?: string }) {
    const opened = await open(context, input.mailbox, "sendAs");
    const message = await outgoing(context, opened, input, `${randomUUID()}@${domainOf(opened.mailbox.address)}`);
    const id = await through(opened, () => opened.provider.saveDraft(opened.account, message, input.id));
    // A draft keeps the address it was started from (MAIL-023).
    return { mailbox: opened.mailbox.id, id, from: opened.mailbox.address };
  }

  async function removeDraft(context: ExecutionContext, mailboxId: string, id: string) {
    const opened = await open(context, mailboxId, "sendAs");
    await through(opened, () => opened.provider.removeDraft(opened.account, id));
    return { mailbox: mailboxId, removed: id };
  }

  async function delivered(opened: Opened, record: SendRecord): Promise<DeliveryRecord[]> {
    if (!opened.provider.abilities.deliveryStatus || !opened.provider.delivery) return record.recipients.map((recipient) => ({ recipient, status: "unavailable" }));
    if (record.state !== "submitted") return record.delivery;
    const found = await opened.provider.delivery(opened.account, { ...(record.submissionId ? { submissionId: record.submissionId } : {}), ...(record.emailId ? { emailId: record.emailId } : {}) }).catch(() => undefined);
    if (!found?.length) return record.delivery.length ? record.delivery : record.recipients.map((recipient) => ({ recipient, status: "unavailable" }));
    const at = now();
    return found.map((entry) => {
      const before = record.delivery.find((known) => known.recipient === entry.recipient);
      const changed = !before || before.status !== entry.status || before.reason !== entry.reason;
      return { ...entry, attempts: Math.max(1, (before?.attempts ?? 0) + (changed && entry.status === "retrying" ? 1 : 0)), updatedAt: changed ? at : before?.updatedAt ?? at };
    });
  }

  const viewOf = (record: SendRecord): SendView => ({
    id: record.id, mailbox: record.mailbox, from: record.from, sender: { id: record.user, name: record.userName }, ...(record.subject !== undefined ? { subject: record.subject } : {}),
    messageId: record.messageId, state: record.state, ...(record.reason ? { reason: record.reason } : {}), recipients: record.recipients, delivery: record.delivery,
    createdAt: record.createdAt, updatedAt: record.updatedAt,
  });

  /** Refreshes a send's delivery from its provider and keeps it, without the message (MAIL-031). */
  async function refreshed(record: SendRecord, opened?: Opened): Promise<SendRecord> {
    const mailbox = opened ?? await openAs(record);
    if (!mailbox) return record;
    const delivery = await delivered(mailbox, record);
    if (JSON.stringify(delivery) === JSON.stringify(record.delivery)) return record;
    const next = { ...record, delivery, updatedAt: now() };
    await repository.putSend(next);
    return next;
  }

  /** The mailbox of a send, reached with its credential, for reading its delivery as the workspace. */
  async function openAs(record: SendRecord): Promise<Opened | undefined> {
    const mailbox = await repository.mailbox(record.workspace, record.mailbox);
    if (!mailbox) return undefined;
    const provider = providers[mailbox.provider];
    if (!provider) return undefined;
    const instance = mailbox.provider === "stalwart" ? await options.instanceOf(record.workspace) : undefined;
    return { mailbox, rights: allRights, provider, account: await accountOf(mailbox, instance), ...(instance ? { instance } : {}) };
  }

  /**
   * Sends once (MAIL-021). A send is written with its id and the Message-ID the workspace made before anything is
   * submitted; a submission that does not answer in time leaves the send `unknown`. Sending again with the same id
   * first asks the provider for a submission or a sent message with that Message-ID, and submits only when there is
   * none, so that a recipient never gets two.
   */
  async function send(context: ExecutionContext, input: SendInput): Promise<SendView> {
    const opened = await open(context, input.mailbox, "sendAs");
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(input.sendId)) throw new WorkspaceError("invalid_input", "sendId is 8 to 128 letters, digits, dots, dashes, colons or underscores, made once for each message.");
    const recipients = [...input.to, ...input.cc ?? [], ...input.bcc ?? []].map((address) => address.email.trim().toLowerCase());
    if (!recipients.length) throw new WorkspaceError("invalid_input", "A message needs at least one recipient.");
    // The local test delivers within the demonstration domain only (MAIL-011, MAT-01).
    if (opened.instance?.mode === "test" && opened.mailbox.provider === "stalwart") {
      const outside = recipients.filter((recipient) => domainOf(recipient) !== TEST_DOMAIN);
      if (outside.length) throw new WorkspaceError("invalid_input", `The local test delivers only to addresses at ${TEST_DOMAIN}; ${outside.join(", ")} is refused. Connect a production instance to send to other domains.`);
    }
    let record = await repository.send(context.workspace, input.sendId);
    if (record && (record.user !== context.actor.id || record.mailbox !== opened.mailbox.id)) throw new WorkspaceError("conflict", "That sendId belongs to another send. Make a new one for each message.");
    if (record?.state === "submitted") return viewOf(await refreshed(record, opened));
    if (record?.state === "failed") throw new WorkspaceError("conflict", `That send failed: ${record.reason ?? "no reason given"}. Send the message again with a new sendId.`);
    if (record) {
      const found = await through(opened, () => opened.provider.findSent(opened.account, record!.messageId));
      if (found) {
        const next: SendRecord = { ...record, state: "submitted", ...found, updatedAt: now() };
        delete next.reason;
        await repository.atomically(async (store) => {
          await store.putSend(next);
          if (events) await events.publish(context, "mail.message.sent", { mailbox: opened.mailbox.id, send: next.id, from: next.from, recipients: next.recipients.length }, { subject: opened.mailbox.id });
        });
        return viewOf(await refreshed(next, opened));
      }
    }
    // The message is composed before the send is written, so that one refused for its address or recipients leaves nothing.
    const messageId = record?.messageId ?? `${randomUUID()}@${domainOf(opened.mailbox.address)}`;
    const message = await outgoing(context, opened, input, messageId);
    if (!record) {
      const at = now();
      record = {
        workspace: context.workspace, id: input.sendId, mailbox: opened.mailbox.id, user: context.actor.id, userName: context.actor.name, from: opened.mailbox.address,
        messageId, subject: input.subject, recipients, state: "submitting", delivery: [], createdAt: at, updatedAt: at,
      };
      await repository.putSend(record);
    }
    const timeout = AbortSignal.timeout(await options.sendTimeoutMs());
    try {
      const submitted = await through(opened, () => opened.provider.send(opened.account, message, timeout));
      record = { ...record, state: "submitted", ...submitted, updatedAt: now() };
      delete record.reason;
    } catch (error) {
      const late = timeout.aborted || (error instanceof WorkspaceError && error.code === "unavailable");
      if (!late) {
        await repository.putSend({ ...record, state: "failed", reason: (error as Error).message, updatedAt: now() });
        throw error;
      }
      record = { ...record, state: "unknown", reason: `The mail server did not confirm the submission in time. Sending again with the same sendId checks whether it went out before sending anything.`, updatedAt: now() };
      await repository.putSend(record);
      return viewOf(record);
    }
    await repository.atomically(async (store) => {
      await store.putSend(record!);
      if (events) await events.publish(context, "mail.message.sent", { mailbox: opened.mailbox.id, send: record!.id, from: record!.from, recipients: record!.recipients.length }, { subject: opened.mailbox.id });
    });
    if (input.draft) await opened.provider.removeDraft(opened.account, input.draft).catch(() => undefined);
    return viewOf(await refreshed(record, opened));
  }

  /** A send and its delivery, for the one who sent it or a reader of its mailbox (MAIL-030). */
  async function sendView(context: ExecutionContext, id: string): Promise<SendView> {
    const record = await repository.send(context.workspace, id);
    if (!record) throw new WorkspaceError("not_found", "There is no such send.");
    if (record.user !== context.actor.id) await open(context, record.mailbox, "read").catch(() => { throw new WorkspaceError("not_found", "There is no such send."); });
    return viewOf(await refreshed(record));
  }

  /** The sends of a mailbox the caller may read, or the caller's own, newest first. */
  async function sends(context: ExecutionContext, mailboxId?: string, limit = 50): Promise<SendView[]> {
    if (mailboxId) await open(context, mailboxId, "read");
    const since = now() - await options.retentionDays(context.workspace) * 86_400_000;
    const records = await repository.sends(context.workspace, mailboxId ? { mailbox: mailboxId, since, limit } : { user: context.actor.id, since, limit });
    return Promise.all(records.map((record) => refreshed(record).then(viewOf)));
  }

  /** Delivery for the organization's administrators (MAIL-030): by sender, recipient, time or Message-ID. */
  async function searchDelivery(workspace: string, filter: { sender?: string; recipient?: string; after?: number; before?: number; messageId?: string; limit?: number }) {
    const since = Math.max(filter.after ?? 0, now() - await options.retentionDays(workspace) * 86_400_000);
    await repository.forgetSends(workspace, now() - await options.retentionDays(workspace) * 86_400_000);
    const lower = (text?: string) => text?.trim().toLowerCase();
    const sender = lower(filter.sender);
    const recipient = lower(filter.recipient);
    const messageId = lower(filter.messageId)?.replace(/^<|>$/g, "");
    const found = (await repository.sends(workspace, { since, limit: 1000 })).filter((record) =>
      (!sender || record.from.toLowerCase().includes(sender) || record.userName.toLowerCase().includes(sender) || record.user === filter.sender)
      && (!recipient || record.recipients.some((entry) => entry.includes(recipient)))
      && (filter.before === undefined || record.createdAt < filter.before)
      && (!messageId || record.messageId.toLowerCase() === messageId)).slice(0, filter.limit ?? 50);
    return Promise.all(found.map((record) => refreshed(record).then(viewOf)));
  }

  /**
   * An attachment's bytes, or a part of an attached message: `<blob>~<n>` names the n-th part of the message in
   * `<blob>`, read under the outer message's authorization (MAIL-040, MAIL-061).
   */
  async function blob(context: ExecutionContext, mailboxId: string, blobId: string): Promise<{ bytes: Uint8Array; type: string }> {
    const opened = await open(context, mailboxId, "read");
    const at = blobId.lastIndexOf("~");
    if (at < 0) return through(opened, () => opened.provider.blob(opened.account, blobId));
    const outer = await blob(context, mailboxId, blobId.slice(0, at));
    const part = (await parse(outer.bytes)).parts[Number(blobId.slice(at + 1))];
    if (!part) throw new WorkspaceError("not_found", "The attached message has no such part.");
    return { bytes: part.bytes, type: part.attachment.type };
  }

  /** An attached `.eml` as Web Mail shows it: its body cleaned, its pictures and attachments as parts of it (MAIL-040). */
  async function attachedMessage(context: ExecutionContext, mailboxId: string, blobId: string): Promise<Message> {
    const file = await blob(context, mailboxId, blobId);
    const parsed = await parse(file.bytes);
    const attachments = parsed.parts.map((part, index) => ({ ...part.attachment, blobId: `${blobId}~${index}` }));
    const { date, ...rest } = parsed.message;
    const message: Message = {
      ...rest, attachments, id: blobId, threadId: blobId, folderIds: [], receivedAt: date ?? 0, unread: false, starred: false, size: file.bytes.byteLength,
    };
    return shown(mailboxId, message);
  }

  async function upload(context: ExecutionContext, mailboxId: string, bytes: Uint8Array, type: string) {
    const opened = await open(context, mailboxId, "sendAs");
    return through(opened, () => opened.provider.upload(opened.account, bytes, type));
  }

  async function original(context: ExecutionContext, mailboxId: string, id: string) {
    const opened = await open(context, mailboxId, "read");
    if (!opened.provider.abilities.original) throw new WorkspaceError("unsupported", opened.provider.abilities.unsupported.original ?? "This provider does not give a message as it was received.");
    return asFile(context, { mailbox: mailboxId, id });
  }

  return {
    open, mailboxesFor, folders, threads, thread, message, remoteAddresses, update, saveDraft, removeDraft, send, sendView, sends, searchDelivery, blob, upload, original, attachedMessage,
    accountOf, viewOf,
  };
}

export type MailService = ReturnType<typeof createMailService>;

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The context of work the workspace does itself, such as marking a binding for reconnecting. */
export const systemOf = (workspace: string): ExecutionContext => ({
  workspace, actor: SYSTEM_ACTOR, scopes: ["read", "write"], channel: "page", requestId: randomUUID(),
});

/** Addresses written as text or as objects, as one list. */
export const addressList = (list?: (Address | string)[]): Address[] => (list ?? []).map((entry) => (typeof entry === "string" ? { email: entry.trim() } : entry));
