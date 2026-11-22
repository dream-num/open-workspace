import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { deliveryStatuses, folderRoles, providerKinds, searchConditions, type MailQuery, type SendInput } from "@open-workspace/mail-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Bindings } from "./bindings.ts";
import type { Importer } from "./importer.ts";
import type { Instances } from "./instance.ts";
import type { MailService } from "./service.ts";

/*
 * Mail's capabilities (MAIL-004, decision 0028): what a person does in Web Mail, a program does through the same
 * implementation over HTTP, MCP, the command line and flows; Admin › Apps › Mail is administrative and served over
 * HTTP and the command line, and over MCP where an organization opened administration. Each checks the caller and
 * the mailbox inside; none answers anything of a mailbox the caller may not use. Mail reaches another system, the
 * mail server, so every one of them is open-world.
 */

const string = (description: string): JsonSchema => ({ type: "string", description });
const addressSchema: JsonSchema = { type: "object", required: ["email"], properties: { name: { type: "string" }, email: { type: "string" } } };
const addressList: JsonSchema = { type: "array", items: addressSchema };
const rightsSchema: JsonSchema = { type: "object", required: ["read", "sendAs", "manage"], properties: { read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } } };
const abilitiesSchema: JsonSchema = {
  type: "object", required: ["sharedMailboxes", "sendAs", "deliveryStatus", "serverSearch", "push", "original", "manageAccounts", "search", "unsupported"],
  properties: {
    sharedMailboxes: { type: "boolean" }, sendAs: { type: "boolean" }, deliveryStatus: { type: "boolean" }, serverSearch: { type: "boolean" }, push: { type: "boolean" },
    original: { type: "boolean" }, manageAccounts: { type: "boolean" }, search: { type: "array", items: { enum: [...searchConditions] } },
    unsupported: { type: "object", additionalProperties: { type: "string" }, description: "Why each missing ability or search condition is missing." },
  },
};
const mailboxSchema: JsonSchema = {
  type: "object", required: ["id", "address", "name", "kind", "provider", "rights", "state", "abilities"],
  properties: {
    id: { type: "string" }, address: { type: "string" }, name: { type: "string" }, kind: { enum: ["personal", "shared", "delegated"] }, provider: { enum: [...providerKinds] },
    rights: rightsSchema, state: { enum: ["ok", "reconnect"] }, abilities: abilitiesSchema, test: { type: "boolean" },
  },
};
const folderSchema: JsonSchema = {
  type: "object", required: ["id", "name", "total", "unread"],
  properties: { id: { type: "string" }, name: { type: "string" }, role: { enum: [...folderRoles] }, parentId: { type: "string" }, total: { type: "integer" }, unread: { type: "integer" } },
};
const summaryProperties = {
  id: { type: "string" }, threadId: { type: "string" }, folderIds: { type: "array", items: { type: "string" } }, from: addressList, to: addressList, subject: { type: "string" },
  preview: { type: "string" }, receivedAt: { type: "number", description: "Milliseconds since 1970." }, unread: { type: "boolean" }, starred: { type: "boolean" },
  hasAttachment: { type: "boolean" }, size: { type: "integer" },
};
const threadSchema: JsonSchema = { type: "object", required: Object.keys(summaryProperties), properties: { ...summaryProperties, count: { type: "integer" }, participants: addressList } };
const attachmentSchema: JsonSchema = {
  type: "object", required: ["blobId", "name", "type", "size", "inline"],
  properties: { blobId: { type: "string" }, name: { type: "string" }, type: { type: "string" }, size: { type: "integer" }, cid: { type: "string" }, inline: { type: "boolean" } },
};
const cardSchema: JsonSchema = { type: "object", required: ["fileId", "title", "url"], properties: { fileId: { type: "string" }, title: { type: "string" }, url: { type: "string" } } };
const messageSchema: JsonSchema = {
  type: "object", required: [...Object.keys(summaryProperties), "cc", "bcc", "replyTo", "attachments", "remoteContent", "cards", "protection"],
  properties: {
    ...summaryProperties, cc: addressList, bcc: addressList, replyTo: addressList, messageId: { type: "string" }, inReplyTo: { type: "array", items: { type: "string" } },
    references: { type: "array", items: { type: "string" } }, html: { type: "string", description: "Cleaned: no script, form, handler or outside style sheet; remote pictures held back." },
    text: { type: "string" }, attachments: { type: "array", items: attachmentSchema }, remoteContent: { type: "integer", description: "How many remote pictures were held back." },
    cards: { type: "array", items: cardSchema }, protection: { type: "object", properties: { transport: { type: "string" }, atRest: { type: "string" }, endToEnd: { type: "boolean" } } },
  },
};
const deliverySchema: JsonSchema = {
  type: "object", required: ["recipient", "status"],
  properties: { recipient: { type: "string" }, status: { enum: [...deliveryStatuses] }, reason: { type: "string" }, attempts: { type: "integer" }, updatedAt: { type: "number" } },
};
const sendSchema: JsonSchema = {
  type: "object", required: ["id", "mailbox", "from", "sender", "messageId", "state", "recipients", "delivery", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" }, mailbox: { type: "string" }, from: { type: "string" }, sender: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
    subject: { type: "string" }, messageId: { type: "string" }, state: { enum: ["submitting", "submitted", "failed", "unknown"] }, reason: { type: "string" },
    recipients: { type: "array", items: { type: "string" } }, delivery: { type: "array", items: deliverySchema }, createdAt: { type: "number" }, updatedAt: { type: "number" },
  },
};
const instanceSchema: JsonSchema = {
  type: "object", required: ["mode", "available", "domains", "version"],
  properties: {
    mode: { enum: ["off", "test", "connected"] }, available: { type: "boolean" }, address: { type: "string" }, domains: { type: "array", items: { type: "string" } },
    health: { type: "object", properties: { at: { type: "number" }, ok: { type: "boolean" }, message: { type: "string" }, version: { type: "string" } } },
    testAddresses: { type: "array", items: { type: "string" } }, task: { type: "string" }, version: { type: "integer" },
  },
};
const entrySchema: JsonSchema = {
  type: "object", required: ["id", "address", "name", "kind", "provider", "state", "members", "createdAt"],
  properties: {
    id: { type: "string" }, address: { type: "string" }, name: { type: "string" }, kind: { enum: ["personal", "shared", "delegated"] }, provider: { enum: [...providerKinds] },
    state: { enum: ["ok", "reconnect"] }, createdAt: { type: "number" },
    members: { type: "array", items: { type: "object", required: ["user", "name", "rights", "owner"], properties: { user: { type: "string" }, name: { type: "string" }, rights: rightsSchema, owner: { type: "boolean" } } } },
  },
};
const importSchema: JsonSchema = {
  type: "object", required: ["id", "source", "target", "state", "folders", "failures", "totals", "indexed", "engine", "createdBy", "createdAt"],
  properties: {
    id: { type: "string" }, state: { enum: ["ready", "running", "stopped", "failed", "done", "ended"] }, reason: { type: "string" }, current: { type: "string" },
    source: { type: "object", properties: { address: { type: "string" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, credential: { enum: ["binding", "given", "erased"] } } },
    target: { type: "object", properties: { mailbox: { type: "string" }, address: { type: "string" } } },
    folders: { type: "array", items: { type: "object", properties: { folder: { type: "string" }, target: { type: "string" }, source: { type: "integer" }, inTarget: { type: "integer" }, copied: { type: "integer" }, skipped: { type: "integer" }, failed: { type: "integer" } } } },
    failures: { type: "array", items: { type: "object", properties: { folder: { type: "string" }, uid: { type: "integer" }, size: { type: "integer" }, reason: { type: "string" } } } },
    totals: { type: "object", properties: { source: { type: "integer" }, copied: { type: "integer" }, skipped: { type: "integer" }, failed: { type: "integer" } } },
    indexed: { type: "boolean", description: "Whether the target's search finds what was copied." }, engine: { enum: ["workspace", "vandelay"] }, task: { type: "string" },
    createdBy: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } }, createdAt: { type: "number" }, endedAt: { type: "number" },
  },
};
const mailboxField = string("The mailbox's id, from mail.mailbox.list.");
const queryProperties: Record<string, JsonSchema> = {
  mailbox: mailboxField, folder: string("A folder's id, from mail.folder.list. Without it the whole mailbox but Trash and Spam is searched."),
  from: string("Words or an address in the sender."), to: string("Words or an address among the recipients."), subject: string("Words in the subject."),
  body: string("Words in the body."), text: string("Words anywhere: sender, recipients, subject or body."),
  after: { type: "number", description: "Received at or after this time, in milliseconds since 1970." }, before: { type: "number", description: "Received before this time." },
  hasAttachment: { type: "boolean", description: "Only conversations with, or without, attachments." }, starred: { type: "boolean" }, unread: { type: "boolean" },
  position: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 200 },
};
const outgoingProperties: Record<string, JsonSchema> = {
  mailbox: mailboxField, from: string("The address it goes out as: the mailbox's own."), to: addressList, cc: addressList, bcc: addressList,
  subject: { type: "string", maxLength: 998 }, text: string("The body as plain text."), html: string("The body as HTML; cleaned like any message when read."),
  attachments: { type: "array", items: { type: "object", required: ["blobId", "name", "type", "size"], properties: { blobId: { type: "string" }, name: { type: "string" }, type: { type: "string" }, size: { type: "integer" } } }, description: "Files uploaded with mail.attachment.upload first." },
  messages: { type: "array", items: { type: "object", required: ["mailbox", "id"], properties: { mailbox: { type: "string" }, id: { type: "string" } } }, description: "Messages the caller may read, attached as .eml files." },
  cards: { type: "array", items: cardSchema, description: "Sheets, documents or presentations shared as cards: only their title and link travel with the message." },
  replyTo: string("The id of the message this answers, to keep the conversation together."), draft: string("The draft it was written in, removed once sent."),
};

const MAX_BYTES = 25 * 1024 * 1024;
const person = { version: 1, module: "mail", execution: "inline", channels: ["http", "mcp", "cli", "automation"], openWorld: true, requires: { scopes: ["read"] } } as const;
const look = { ...person, kind: "query", effect: "none", idempotent: true } as const;
const change = { ...person, kind: "command", effect: "external", idempotent: true, requires: { scopes: ["write"] } } as const;
const admin = { version: 1, module: "mail", execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: true, administrative: true } as const;
const adminLook = { ...admin, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const adminChange = { ...admin, kind: "command", effect: "external", idempotent: false, requires: { scopes: ["write"] } } as const;

const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
const base64Of = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export function mailCapabilities(service: MailService, instances: Instances, bindings: Bindings, importer: Importer): Capability[] {
  return [
    capability({
      ...look, id: "mail.mailbox.list",
      description: "Lists the mailboxes the caller may use: their own, shared ones an administrator gave them, and ones they bound at Gmail, Microsoft 365 or an IMAP server; each with its address, its kind, what the caller may do with it (read, send as, manage), whether it needs to be connected again, and what its provider can do.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: { type: "array", items: mailboxSchema },
    }, (_input, context) => service.mailboxesFor(context)),

    capability<{ mailbox: string }>({
      ...look, id: "mail.folder.list",
      description: "Lists a mailbox's folders or labels as its provider has them: each with its id, name, role (inbox, sent, drafts, trash, junk, archive) and how many messages it holds and how many are unread. Needs the right to read the mailbox.",
      input: { type: "object", required: ["mailbox"], additionalProperties: false, properties: { mailbox: mailboxField } }, output: { type: "array", items: folderSchema },
    }, (input, context) => service.folders(context, input.mailbox)),

    capability<MailQuery>({
      ...look, id: "mail.thread.list",
      description: "Lists a mailbox's conversations, newest first, in a folder or the whole mailbox, and finds mail by sender, recipient, subject, words in the body, a range of dates and attachments, any of them together, on the mail server. Answers each conversation's newest message with how many it holds, a page at a time with the total. A condition the provider cannot search is refused with the reason.",
      input: { type: "object", required: ["mailbox"], additionalProperties: false, properties: queryProperties },
      output: { type: "object", required: ["mailbox", "threads", "position", "total"], properties: { mailbox: { type: "string" }, threads: { type: "array", items: threadSchema }, position: { type: "integer" }, total: { type: "integer" } } },
    }, (input, context) => service.threads(context, input)),

    capability<{ mailbox: string; thread: string }>({
      ...look, id: "mail.thread.get",
      description: "Reads a conversation of a mailbox: its messages oldest first, each with its sender, recipients, date, cleaned HTML and text, attachments, held-back remote pictures and the file cards it carries. Reading does not mark it read; mail.message.update does.",
      input: { type: "object", required: ["mailbox", "thread"], additionalProperties: false, properties: { mailbox: mailboxField, thread: string("The conversation's id, from mail.thread.list.") } },
      output: { type: "object", required: ["mailbox", "messages"], properties: { mailbox: { type: "string" }, messages: { type: "array", items: messageSchema } } },
    }, async (input, context) => ({ mailbox: input.mailbox, messages: await service.thread(context, input.mailbox, input.thread) })),

    capability<{ mailbox: string; message: string }>({
      ...look, id: "mail.message.get",
      description: "Reads one message of a mailbox: its sender, recipients, date, cleaned HTML and text, attachments, held-back remote pictures and file cards. Needs the right to read the mailbox.",
      input: { type: "object", required: ["mailbox", "message"], additionalProperties: false, properties: { mailbox: mailboxField, message: string("The message's id.") } },
      output: messageSchema,
    }, (input, context) => service.message(context, input.mailbox, input.message)),

    capability<{ mailbox: string; messages: string[]; unread?: boolean; starred?: boolean; folder?: string; trash?: boolean }>({
      ...change, id: "mail.message.update",
      description: "Marks messages of a mailbox read or unread, starred or not, moves them to a folder, or moves them to Trash. Marking needs the right to read the mailbox; moving needs the right to send as it. Answers how many changed.",
      input: {
        type: "object", required: ["mailbox", "messages"], additionalProperties: false,
        properties: { mailbox: mailboxField, messages: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 500 }, unread: { type: "boolean" }, starred: { type: "boolean" }, folder: string("A folder's id to move them to."), trash: { type: "boolean", description: "Moves them to Trash." } },
      },
      output: { type: "object", required: ["mailbox", "changed"], properties: { mailbox: { type: "string" }, changed: { type: "integer" } } },
    }, (input, context) => service.update(context, input.mailbox, input.messages, { ...(input.unread !== undefined ? { unread: input.unread } : {}), ...(input.starred !== undefined ? { starred: input.starred } : {}), ...(input.folder ? { folder: input.folder } : {}), ...(input.trash ? { trash: true } : {}) })),

    capability<SendInput>({
      ...change, id: "mail.message.send",
      description: "Sends a message from a mailbox the caller may send as, once: the caller makes a sendId for each message, and sending again with it never sends twice; a send whose submission was not confirmed in time answers state unknown, and sending again checks whether it went out first. Answers the send with each recipient's delivery. Files go up with mail.attachment.upload first; sheets go as cards holding only their title and link.",
      input: { type: "object", required: ["mailbox", "sendId", "to", "subject", "text"], additionalProperties: false, properties: { ...outgoingProperties, sendId: string("Made by the caller once per message: letters, digits, dots, dashes, colons or underscores, 8 to 128 of them.") } },
      output: sendSchema,
    }, (input, context) => service.send(context, input)),

    capability<Omit<SendInput, "sendId"> & { id?: string }>({
      ...change, idempotent: false, id: "mail.draft.save",
      description: "Keeps a draft in a mailbox's Drafts, replacing the draft named by id when given; the draft keeps the address of the mailbox it was started in. Answers the draft's new id. Needs the right to send as the mailbox.",
      input: { type: "object", required: ["mailbox", "subject", "text"], additionalProperties: false, properties: { ...outgoingProperties, to: addressList, id: string("The draft it replaces.") } },
      output: { type: "object", required: ["mailbox", "id", "from"], properties: { mailbox: { type: "string" }, id: { type: "string" }, from: { type: "string" } } },
    }, (input, context) => service.saveDraft(context, { ...input, to: input.to ?? [] })),

    capability<{ mailbox: string; id: string }>({
      ...change, effect: "destructive", id: "mail.draft.remove",
      description: "Discards a draft of a mailbox the caller may send as. Answers the id of the draft removed.",
      input: { type: "object", required: ["mailbox", "id"], additionalProperties: false, properties: { mailbox: mailboxField, id: string("The draft's id.") } },
      output: { type: "object", required: ["mailbox", "removed"], properties: { mailbox: { type: "string" }, removed: { type: "string" } } },
    }, (input, context) => service.removeDraft(context, input.mailbox, input.id)),

    capability<{ id: string }>({
      ...look, id: "mail.send.get",
      description: "Reads one send and the delivery of each of its recipients: queued, retrying, delivered to a local mailbox, accepted by the receiving server or bounced, with the reason and the attempts, or unavailable where the provider gives none. For the one who sent it and the readers of its mailbox.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: string("The send's id: the sendId it was sent with.") } }, output: sendSchema,
    }, (input, context) => service.sendView(context, input.id)),

    capability<{ mailbox?: string; limit?: number }>({
      ...look, id: "mail.send.list",
      description: "Lists sends with their delivery, newest first: the caller's own, or those of a mailbox they may read, such as a shared one, kept as long as the organization's administrators set (90 days by default).",
      input: { type: "object", additionalProperties: false, properties: { mailbox: string("A mailbox the caller may read; without it, the caller's own sends."), limit: { type: "integer", minimum: 1, maximum: 200 } } },
      output: { type: "array", items: sendSchema },
    }, (input, context) => service.sends(context, input.mailbox, input.limit)),

    capability<{ mailbox: string; message: string }>({
      ...look, id: "mail.message.original",
      description: "Answers a message as it was received, as an .eml file in base64 with its name, so that it can be kept or attached to another message. Needs the right to read the mailbox, and a provider that gives the original.",
      input: { type: "object", required: ["mailbox", "message"], additionalProperties: false, properties: { mailbox: mailboxField, message: string("The message's id.") } },
      output: { type: "object", required: ["name", "type", "size", "base64"], properties: { name: { type: "string" }, type: { type: "string" }, size: { type: "integer" }, base64: { type: "string" } } },
    }, async (input, context) => {
      const file = await service.original(context, input.mailbox, input.message);
      return { name: file.name, type: file.type, size: file.bytes.byteLength, base64: base64Of(file.bytes) };
    }),

    capability<{ mailbox: string; blob: string }>({
      ...look, id: "mail.attachment.get",
      description: "Answers the bytes of an attachment or an inline picture of a mailbox in base64, read under the message's authorization each time. Up to 25 MB, Gmail's limit for an attachment.",
      input: { type: "object", required: ["mailbox", "blob"], additionalProperties: false, properties: { mailbox: mailboxField, blob: string("The attachment's blobId.") } },
      output: { type: "object", required: ["type", "size", "base64"], properties: { type: { type: "string" }, size: { type: "integer" }, base64: { type: "string" } } },
    }, async (input, context) => {
      const file = await service.blob(context, input.mailbox, input.blob);
      if (file.bytes.byteLength > MAX_BYTES) throw new WorkspaceError("invalid_input", "The attachment is larger than 25 MB; download it from Web Mail.");
      return { type: file.type, size: file.bytes.byteLength, base64: base64Of(file.bytes) };
    }),

    capability<{ mailbox: string; blob: string }>({
      ...look, id: "mail.attachment.message",
      description: "Reads a message attached to another as an .eml file: its sender, recipients, date, cleaned body, held-back remote pictures and its own attachments, each readable with mail.attachment.get under the outer message's authorization.",
      input: { type: "object", required: ["mailbox", "blob"], additionalProperties: false, properties: { mailbox: mailboxField, blob: string("The attached message's blobId.") } },
      output: messageSchema,
    }, (input, context) => service.attachedMessage(context, input.mailbox, input.blob)),

    capability<{ mailbox: string; name: string; type?: string; base64: string }>({
      ...change, idempotent: false, id: "mail.attachment.upload",
      description: "Uploads a file to attach to a message of a mailbox the caller may send as, given in base64, up to 25 MB. Answers the attachment to name in mail.message.send or mail.draft.save. A .msg file saved from Outlook goes on unchanged.",
      input: { type: "object", required: ["mailbox", "name", "base64"], additionalProperties: false, properties: { mailbox: mailboxField, name: { type: "string", minLength: 1, maxLength: 255 }, type: string("Its media type."), base64: string("The file, in base64.") } },
      output: { type: "object", required: ["blobId", "name", "type", "size"], properties: { blobId: { type: "string" }, name: { type: "string" }, type: { type: "string" }, size: { type: "integer" } } },
    }, async (input, context) => {
      const bytes = new Uint8Array(Buffer.from(input.base64, "base64"));
      if (bytes.byteLength > MAX_BYTES) throw new WorkspaceError("invalid_input", "An attachment is up to 25 MB.");
      const type = input.type || typeFromName(input.name);
      return { blobId: await service.upload(context, input.mailbox, bytes, type), name: input.name, type, size: bytes.byteLength };
    }),

    // Mailboxes people bring (E3).
    capability<{ provider: "gmail" | "microsoft"; origin?: string }>({
      ...change, idempotent: false, id: "mail.binding.start",
      description: "Starts binding the caller's Gmail or Microsoft 365 mailbox: answers the address at Google or Microsoft where they sign in and consent, through the application their organization registered; they come back to Web Mail with the mailbox in the menu of mailboxes. The workspace keeps its access sealed and never shows it.",
      input: { type: "object", required: ["provider"], additionalProperties: false, properties: { provider: { enum: ["gmail", "microsoft"] }, origin: string("The page's own address, for a deployment that has none set: where to come back to.") } },
      output: { type: "object", required: ["provider", "authorizeUrl"], properties: { provider: { type: "string" }, authorizeUrl: { type: "string" } } },
      leftOut: { automation: "Binding a mailbox needs the person at Google's or Microsoft's sign-in, which a flow cannot be." }, channels: ["http", "mcp", "cli"],
    }, (input, context) => bindings.start(context, input)),

    capability<{ address: string; name?: string; login?: string; password: string; imapHost: string; imapPort: number; imapSecurity: "tls" | "starttls" | "none"; smtpHost: string; smtpPort: number; smtpSecurity: "tls" | "starttls" | "none" }>({
      ...change, idempotent: false, id: "mail.binding.imap",
      description: "Binds a mailbox on a server reached by IMAP and SMTP that the organization allows, with a password made for applications, which is tested first and then sealed; a wrong password is said as such. Answers the mailbox's id, now in the caller's menu of mailboxes.",
      input: {
        type: "object", required: ["address", "password", "imapHost", "imapPort", "imapSecurity", "smtpHost", "smtpPort", "smtpSecurity"], additionalProperties: false,
        properties: {
          address: string("The mailbox's address."), name: string("The name shown beside it."), login: string("The user name, when it is not the address."), password: string("A password made for applications. Sealed; never shown again."),
          imapHost: string("The IMAP server."), imapPort: { type: "integer", minimum: 1, maximum: 65535 }, imapSecurity: { enum: ["tls", "starttls", "none"] },
          smtpHost: string("The SMTP submission server."), smtpPort: { type: "integer", minimum: 1, maximum: 65535 }, smtpSecurity: { enum: ["tls", "starttls", "none"] },
        },
      },
      output: { type: "object", required: ["mailbox"], properties: { mailbox: { type: "string" } } },
    }, async (input, context) => ({ mailbox: await bindings.bindImap(context, input) })),

    capability<{ mailbox: string; address: string }>({
      ...change, idempotent: false, id: "mail.binding.shared",
      description: "Opens a shared mailbox Microsoft 365 gives the caller, through their own bound Microsoft 365 mailbox: it joins their menu of mailboxes, and Microsoft decides what they may read and send as there. Answers the shared mailbox's id.",
      input: { type: "object", required: ["mailbox", "address"], additionalProperties: false, properties: { mailbox: string("The caller's own Microsoft 365 mailbox."), address: string("The shared mailbox's address.") } },
      output: { type: "object", required: ["mailbox"], properties: { mailbox: { type: "string" } } },
    }, async (input, context) => ({ mailbox: await bindings.bindShared(context, input) })),

    capability<{ mailbox: string }>({
      ...change, effect: "write", id: "mail.binding.remove",
      description: "Unbinds a mailbox the caller bound at Gmail, Microsoft 365 or an IMAP server: the workspace forgets its access, and its mail stays with its provider.",
      input: { type: "object", required: ["mailbox"], additionalProperties: false, properties: { mailbox: mailboxField } },
      output: { type: "object", required: ["removed", "address"], properties: { removed: { type: "string" }, address: { type: "string" } } },
    }, (input, context) => bindings.unbind(context, input.mailbox)),

    // Administration: Admin › Apps › Mail.
    capability({
      ...adminLook, id: "mail.instance.get",
      description: "Reads the organization's self-hosted mail: whether the deployment offers it, its mode (off, test or connected), its address, its domains, its health at its last test, and in test mode the demonstration addresses. The administrator's credential is never shown.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: instanceSchema,
    }, (_input, context) => instances.view(context)),

    capability<{ address: string; adminUser?: string; adminSecret: string; expectedVersion?: number }>({
      ...adminChange, id: "mail.instance.connect",
      description: "Connects the organization's existing Stalwart instance by its address and its administrator's credential, which is sealed and never shown again. The connection is tested first. Over https, or http on the machine itself. For the deployment's administrators.",
      input: {
        type: "object", required: ["address", "adminSecret"], additionalProperties: false,
        properties: { address: string("The instance's address, such as https://mail.example.com."), adminUser: string("Its administrator's account, admin by default."), adminSecret: string("Its administrator's secret."), expectedVersion: { type: "integer", minimum: 0 } },
      },
      output: instanceSchema,
    }, (input, context) => instances.connect(context, input)),

    capability({
      ...adminChange, idempotent: true, id: "mail.instance.test",
      description: "Tests the connection to the organization's mail instance: whether it answers its administrator, its version and its domains, kept as its health. Answers whether it is well, with the reason when not.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "object", required: ["ok", "instance"], properties: { ok: { type: "boolean" }, message: { type: "string" }, instance: instanceSchema } },
    }, (_input, context) => instances.test(context)),

    capability({
      ...adminChange, idempotent: true, id: "mail.instance.disconnect",
      description: "Disconnects the organization's mail instance and stops the local test if it runs. Its mail stays on the instance; the workspace forgets only its address and credential. For the deployment's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: instanceSchema,
    }, (_input, context) => instances.disconnect(context)),

    capability({
      ...adminChange, idempotent: true, execution: "task", id: "mail.test.start",
      description: "Starts the local test: fetches Stalwart's pinned release and checks its checksum, keeps its mail in SQLite under the data directory, listens on this machine only, delivers within openworkspace.test only, and makes alice@openworkspace.test and bob@openworkspace.test bound to the caller. Run again, it keeps the accounts and mail there. Runs as a task. For the deployment's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: instanceSchema,
    }, (_input, context) => instances.startTest(context, context.taskId)),

    capability({
      ...adminLook, id: "mail.account.list",
      description: "Lists the organization's mailboxes, personal and shared, at every provider: each with its address, its kind, whether it needs reconnecting, and its members with what each may do. For the organization's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: { type: "array", items: entrySchema },
    }, (_input, context) => instances.entries(context)),

    capability<{ address: string; name?: string; kind: "personal" | "shared"; user?: string }>({
      ...adminChange, id: "mail.account.create",
      description: "Makes a mailbox on the organization's Stalwart instance: a person's own, bound to them, or a shared one such as support@ whose members are given next with mail.member.set. The address is on one of the instance's domains. Answers the mailbox with its members.",
      input: {
        type: "object", required: ["address", "kind"], additionalProperties: false,
        properties: { address: string("The full address."), name: string("The name shown beside it."), kind: { enum: ["personal", "shared"] }, user: string("For a personal mailbox: the member it belongs to; the caller by default.") },
      },
      output: entrySchema,
    }, (input, context) => instances.createMailbox(context, input)),

    capability<{ mailbox: string }>({
      ...adminChange, idempotent: true, id: "mail.account.remove",
      description: "Takes a mailbox out of the workspace, with everyone's access to it. Its mail stays with its provider: nothing is deleted there. For the organization's administrators.",
      input: { type: "object", required: ["mailbox"], additionalProperties: false, properties: { mailbox: mailboxField } },
      output: { type: "object", required: ["removed", "address"], properties: { removed: { type: "string" }, address: { type: "string" } } },
    }, (input, context) => instances.removeMailbox(context, input.mailbox)),

    capability<{ mailbox: string; user: string; read?: boolean; sendAs?: boolean; manage?: boolean }>({
      ...change, effect: "write", id: "mail.member.set",
      description: "Gives a member of the organization a shared mailbox, or changes what they may do with it: read its mail, send as its address, manage its members. Sending as it or managing it includes reading it. For administrators and the mailbox's managers. Answers the mailbox with its members.",
      input: {
        type: "object", required: ["mailbox", "user"], additionalProperties: false,
        properties: { mailbox: mailboxField, user: string("The member's user id."), read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } },
      },
      output: entrySchema,
    }, (input, context) => instances.setMember(context, input)),

    capability<{ mailbox: string; user: string }>({
      ...change, effect: "write", id: "mail.member.remove",
      description: "Takes a shared mailbox away from a member: from then on they can neither read it nor send as it, and the menu of mailboxes no longer lists it for them. For administrators and the mailbox's managers.",
      input: { type: "object", required: ["mailbox", "user"], additionalProperties: false, properties: { mailbox: mailboxField, user: string("The member's user id.") } },
      output: entrySchema,
    }, (input, context) => instances.removeMember(context, input)),

    capability({
      ...adminLook, id: "mail.provider.list",
      description: "Lists the providers the organization's people may bind mailboxes at: Gmail and Microsoft 365 with the organization's application (its client id, and whether its secret is set, never the secret), and IMAP with the servers allowed.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: { type: "object", required: ["provider", "enabled", "version"], properties: {
        provider: { enum: ["gmail", "microsoft", "imap"] }, enabled: { type: "boolean" }, clientId: { type: "string" }, secretSet: { type: "boolean" }, tenant: { type: "string" },
        servers: { type: "array", items: { type: "string" } }, version: { type: "integer" },
      } } },
    }, (_input, context) => bindings.list(context)),

    capability<{ provider: "gmail" | "microsoft" | "imap"; enabled?: boolean; clientId?: string; clientSecret?: string | null; tenant?: string; servers?: string[]; expectedVersion: number }>({
      ...adminChange, id: "mail.provider.set",
      description: "Sets up a provider for the organization's people: turns it on or off, and gives Google's or Microsoft's application (client id, secret sealed and never shown again, Microsoft's tenant) or the IMAP servers people may bind, by host name or *.example.com. Against the version it was read at.",
      input: {
        type: "object", required: ["provider", "expectedVersion"], additionalProperties: false,
        properties: {
          provider: { enum: ["gmail", "microsoft", "imap"] }, enabled: { type: "boolean" }, clientId: string("The application's client id."),
          clientSecret: { type: ["string", "null"], description: "The application's secret; null removes it." }, tenant: string("Microsoft's directory (tenant) id."),
          servers: { type: "array", items: { type: "string" }, description: "IMAP and SMTP servers people may bind." }, expectedVersion: { type: "integer", minimum: 0 },
        },
      },
      output: { type: "object", required: ["provider", "enabled", "version"], properties: { provider: { type: "string" }, enabled: { type: "boolean" }, clientId: { type: "string" }, secretSet: { type: "boolean" }, tenant: { type: "string" }, servers: { type: "array", items: { type: "string" } }, version: { type: "integer" } } },
    }, (input, context) => bindings.set(context, input)),

    capability<{ user: string }>({
      ...adminChange, id: "mail.binding.end",
      description: "Ends every mailbox a person bound at Gmail, Microsoft 365 or an IMAP server: the workspace forgets their access; their mail stays with its providers. For the organization's administrators. Answers the addresses ended.",
      input: { type: "object", required: ["user"], additionalProperties: false, properties: { user: string("The member's user id.") } },
      output: { type: "object", required: ["user", "ended"], properties: { user: { type: "string" }, ended: { type: "array", items: { type: "string" } } } },
    }, (input, context) => bindings.endAll(context, input.user)),

    capability<{ source: { address: string; host: string; port: number; security: "tls" | "starttls" | "none"; login?: string; password?: string; binding?: string }; target: string }>({
      ...adminChange, id: "mail.import.create",
      description: "Prepares bringing a standard IMAP mailbox's old mail into a mailbox of the organization's own instance: tests both ends, reads the source's folders with how many messages each holds, and keeps the source's credential sealed for this import alone. Nothing is copied until mail.import.start. Answers the import.",
      input: {
        type: "object", required: ["source", "target"], additionalProperties: false,
        properties: {
          source: { type: "object", required: ["address", "host", "port", "security"], additionalProperties: false, properties: {
            address: string("The old mailbox's address."), host: string("Its IMAP server."), port: { type: "integer", minimum: 1, maximum: 65535 }, security: { enum: ["tls", "starttls", "none"] },
            login: string("The user name, when it is not the address."), password: string("A password for applications, or the old server's administrative login's. Sealed, used by this import alone, erased when it ends."),
            binding: string("Instead of a password: a mailbox its person bound by IMAP, whose sealed credential is used."),
          } },
          target: string("The target mailbox on the organization's instance, from mail.account.list."),
        },
      },
      output: importSchema,
    }, (input, context) => importer.create(context, input)),

    capability<{ id: string; onlyFailed?: boolean }>({
      ...adminChange, id: "mail.import.start",
      description: "Starts an import, or runs it again: as a task that goes on when the administrator leaves, copying only what is new on the source or failed before, never a message twice; with onlyFailed, only what failed. The source is only read. Answers the import, with the task to follow.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: string("The import's id."), onlyFailed: { type: "boolean" } } },
      output: importSchema,
    }, (input, context) => importer.start(context, input)),

    capability<{ id: string }>({
      ...adminChange, idempotent: true, id: "mail.import.stop",
      description: "Stops a running import; what it copied stays, and it can be run again later from where it stopped.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: string("The import's id.") } }, output: importSchema,
    }, (input, context) => importer.stop(context, input.id)),

    capability<{ id: string }>({
      ...adminChange, effect: "destructive", idempotent: true, id: "mail.import.end",
      description: "Ends an import once mail is switched over: its credential is erased and it cannot run again. The mail it copied stays in the target.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: string("The import's id.") } }, output: importSchema,
    }, (input, context) => importer.end(context, input.id)),

    capability<{ id: string }>({
      ...adminLook, id: "mail.import.get",
      description: "Reads an import: its source's and target's addresses, its state, the folder being copied, each folder's count on the source and in the target with how many were copied, skipped as already there and failed, and each failure's folder, position, size and reason, never its content.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: string("The import's id.") } }, output: importSchema,
    }, (input, context) => importer.get(context, input.id)),

    capability({
      ...adminLook, id: "mail.import.list",
      description: "Lists the organization's imports of old mail, newest first, each with its addresses, state and counts. For the organization's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: { type: "array", items: importSchema },
    }, (_input, context) => importer.list(context)),

    capability<{ sender?: string; recipient?: string; after?: number; before?: number; messageId?: string; limit?: number }>({
      ...adminLook, audited: true, id: "mail.delivery.search",
      description: "Searches the organization's sent mail by sender, recipient, time or Message-ID and answers, for each send, who sent it, the address it went out as, and each recipient's delivery with the reason of a failure and its attempts. Never the message. For the organization's administrators.",
      input: {
        type: "object", additionalProperties: false,
        properties: { sender: string("Words in the sender's name or address, or their user id."), recipient: string("Words in a recipient's address."), after: { type: "number" }, before: { type: "number" }, messageId: string("A Message-ID."), limit: { type: "integer", minimum: 1, maximum: 200 } },
      },
      output: { type: "array", items: sendSchema },
    }, (input, context) => {
      if (!context.scopes.includes("admin") && !["owner", "admin"].includes(context.role ?? "")) throw new WorkspaceError("forbidden", "Only the organization's administrators search its delivery.");
      return service.searchDelivery(context.workspace, input);
    }),
  ];
}

const TYPES: Record<string, string> = {
  ".eml": "message/rfc822", ".msg": "application/vnd.ms-outlook", ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".txt": "text/plain", ".csv": "text/csv", ".zip": "application/zip", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
/** A file's media type from its name; `.msg` goes on as Outlook saved it (MAIL-040). */
export const typeFromName = (name: string) => TYPES[name.slice(name.lastIndexOf(".")).toLowerCase()] ?? "application/octet-stream";
