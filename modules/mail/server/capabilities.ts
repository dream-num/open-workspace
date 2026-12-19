import { signatureCapabilities, type SignatureUpdate } from "@open-workspace/mail-contracts/signature";
import {
  mailUndoSeconds, type MailUndoSeconds, deliverabilityCheckIds, deliverabilityRecordTypes, deliverabilityStatuses,
  deliveryStatuses, MAIL_AI_BODY_LIMIT, MAIL_AI_INSTRUCTIONS_LIMIT, MAIL_AI_QUESTION_LIMIT, MAIL_ASSISTANT_USE, MAIL_IMPORT_MAX_MAILBOXES, mailAbilities, mailAiDraftActions, mailAiReplyModes, mailAiTones, mailBlockedActions, mailConditions, mailConnectKinds, mailExternalSyncStatuses, mailFolders, mailImportItemStates, mailImportJobStates, mailImportProviderPresets, mailImportScopes, mailImportSourceKinds, mailModes, mailMoves, mailProtections, mailProviderKinds, mailRuleActionTypes, mailRuleDirections, mailSecurities, mailSpamActions,
} from "@open-workspace/mail-contracts";
import { vacationCapabilities, type VacationUpdate } from "@open-workspace/mail-contracts/vacation";
import { anchorResolutionResultSchema } from "@open-workspace/core/anchors";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { SENDING_ROLES } from "@open-workspace/core/file-sending";
import { passageAnchorQuoteSchema, type PassageAnchorQuote } from "@open-workspace/core/knowledge";
import { resourceRefSchema, type ResourceRef } from "@open-workspace/core/resource";
import { mailImportChangeInput, mailImportCreateInput, mailImportIdInput, mailImportViewSchema, personalImportChangeInput, personalImportCreateInput, personalImportListInput, type PersonalMailImport } from "@open-workspace/core/mail-import";
import { externalMailModes, groupMailSenders, groupReplyModes, mailDomainLimit, MAILBOX_RESOURCE, MAIL_PROOFREAD_BODY_LIMIT, MAIL_WRITING_PROMPT_LIMIT, MAIL_WRITING_USE } from "@open-workspace/mail-contracts";
import type { MailImports } from "./imports.ts";
import type { MailImportJobsService } from "./import-jobs.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ConfirmedAct } from "@open-workspace/core/request";
import { administers } from "@open-workspace/core/organization";
import { agentCall } from "@open-workspace/server-core/agents";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { MailAccounts } from "./accounts.ts";
import type { MailAi } from "./ai.ts";
import { resolveMailPartAnchor } from "./anchors.ts";
import { undoSettingKey } from "./undo-preferences.ts";
import { confirmedSend, type Mail } from "./service.ts";

/*
 * Mail's capabilities in E1. What a person does in Mail a program does too: each is served over HTTP, to MCP clients,
 * on the command line and to flows, by the implementation the page calls (AGF-001). Administration is served over HTTP
 * and the command line, and over MCP where an organization opens it (decision 0024). Connecting an instance is changing
 * Mail's settings, which Admin's own capabilities do with their history and audit (admin.setting.change).
 */

type Input = Record<string, unknown>;
const base = { version: 1, module: "mail", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const empty = { type: "object" as const, additionalProperties: false, properties: {} };

const abilities: JsonSchema = {
  type: "array", description: "What the provider can do, each with why not where it cannot (MAIL-001).",
  items: { type: "object", required: ["ability", "available"], properties: { ability: { type: "string", enum: [...mailAbilities] }, available: { type: "boolean" }, reason: { type: "string" } } },
};
const statusProperties: Record<string, JsonSchema> = {
  writing: { type: "object", required: ["state"], properties: { state: { type: "string" }, reason: { type: "string" } } },
  assistant: { type: "object", required: ["state"], properties: { state: { type: "string" }, reason: { type: "string" } } },
  selfHosted: { type: "boolean", description: "Whether this deployment offers self-hosted mail at all." },
  mode: { type: "string", enum: [...mailModes], description: "off; test, the local test on the workspace's machine; or connected, an instance of the organization's own." },
  configured: { type: "boolean" }, ready: { type: "boolean", description: "Whether the instance answers now." },
  reason: { type: "string", description: "What is missing and who can put it right, when it is not ready." },
  provider: { type: "string", enum: [...mailProviderKinds] }, abilities,
  connect: {
    type: "array", description: "Where the caller may connect a mailbox of their own (Gmail, Microsoft 365, IMAP with SMTP), each with why not where they cannot.",
    items: { type: "object", required: ["provider", "available"], properties: { provider: { type: "string", enum: [...mailConnectKinds] }, available: { type: "boolean" }, reason: { type: "string" }, region: { type: "string", description: "The region the organization declared this provider keeps its mail in. Not available, with why, where its residency policy does not allow it." },
      oauth: { type: "boolean", description: "For imap: true where the organization set an OAuth application for its IMAP servers, so that mail.account.imap.connect signs in there instead of a password." } } },
  },
  externalAccountsAllowed: { type: "boolean", description: "Whether the organization allows members to connect and sync external mail accounts." },
  adFree: { type: "boolean", description: "Whether the organization's mailbox is strictly advertising-free." },
  limits: {
    type: "object", description: "Effective outbound and inbound attachment size limits in bytes.",
    properties: { outboundAttachmentBytes: { type: "integer" }, inboundAttachmentBytes: { type: "integer" } },
  },
  legalSignature: { type: "string", description: "Active mandatory organization legal signature appended to outgoing mail." },
  gatewayEnabled: { type: "boolean", description: "Whether an organization-wide outgoing SMTP gateway is configured and enabled." },
};
const externalSyncSchema: JsonSchema = {
  type: "object", required: ["status", "inboxTotal", "inboxUnread", "folderCount", "updatedAt"],
  description: "Persisted non-secret sync metadata for a connected external mailbox.",
  properties: {
    status: { type: "string", enum: [...mailExternalSyncStatuses] },
    lastSyncedAt: { type: "integer" }, inboxTotal: { type: "integer" }, inboxUnread: { type: "integer" },
    folderCount: { type: "integer" }, cursor: { type: "string" }, lastError: { type: "string" }, updatedAt: { type: "integer" },
  },
};
const mailbox: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "kind", "rights"],
  properties: {
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailProviderKinds] },
    kind: { type: "string", enum: ["personal", "shared", "delegated"] },
    personalSettings: { type: "boolean", description: "The caller owns a bound personal organization mailbox and can open its signature and vacation settings." },
    rights: { type: "object", properties: { read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } } },
    conditions: {
      type: "array", description: "What mail is found by here, each with why not where the provider cannot answer it on its server (MAIL-027).",
      items: { type: "object", required: ["condition", "available"], properties: { condition: { type: "string", enum: [...mailConditions] }, available: { type: "boolean" }, reason: { type: "string" } } },
    },
    state: { type: "string", enum: ["active", "reconnect"], description: "For a mailbox the person connected: reconnect when its provider stopped taking the sign-in or the password." },
    abilities,
    regional: {
      type: "object", description: "What its provider keeps of a message's time and language, and where it keeps mail, as the provider declares it (GLB-054).",
      properties: {
        sentDate: { type: "string", enum: ["offset", "instant"], description: "offset: a message's sent date keeps the offset of its sender's clock; instant: only its instant comes through." },
        receivedDate: { type: "boolean", description: "Whether it says when a message arrived, apart from when it was sent." },
        contentLanguage: { type: "boolean", description: "Whether the languages a message declares (Content-Language) come through." },
        storage: { type: "string", enum: ["organization", "provider"], description: "organization: on the organization's own mail server; provider: at an outside service." },
        region: { type: "string", description: "The region, as the deployment registered it, where this provider keeps the organization's mail: the organization's own for its server, the one its administrators declared for an outside service." },
        residency: {
          type: "object", required: ["allowed"], description: "Whether the organization's residency policy lets mail be kept there; sending through it is refused when not.",
          properties: { allowed: { type: "boolean" }, reason: { type: "string" } },
        },
      },
    },
    sync: externalSyncSchema,
  },
};

const serverSchema = (what: string): JsonSchema => ({
  type: "object", additionalProperties: false, required: ["host", "port", "security"], description: what,
  properties: {
    host: { type: "string", minLength: 1, maxLength: 253, description: "The server's host name, one the organization allows." },
    port: { type: "integer", minimum: 1, maximum: 65535, description: "Its port: 993 for IMAP over TLS, 465 for SMTP over TLS, 587 for SMTP with STARTTLS." },
    security: { type: "string", enum: [...mailSecurities], description: "tls, starttls, or none for a server on the workspace's own machine only." },
  },
});
const accountSchema: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "kind", "state", "createdAt"], description: "A mailbox the person connected. Never its credential.",
  properties: {
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailConnectKinds] },
    kind: { type: "string", enum: ["personal", "shared", "delegated"], description: "Their own, one Microsoft 365 shares with them, or one delegated to them in Gmail." },
    state: { type: "string", enum: ["active", "reconnect"] }, reason: { type: "string", description: "Why it waits to be reconnected." },
    via: { type: "string", description: "The person's own mailbox through which a shared or delegated one is reached." },
    auth: { type: "string", enum: ["password", "oauth"], description: "For IMAP: signed in to with a password for applications or an OAuth token." },
    imap: { type: "object", description: "The IMAP server, without the password.", properties: { host: { type: "string" }, port: { type: "integer" }, security: { type: "string" } } },
    smtp: { type: "object", description: "The SMTP server, without the password.", properties: { host: { type: "string" }, port: { type: "integer" }, security: { type: "string" } } },
    createdAt: { type: "integer", description: "When it was first connected, in milliseconds since 1970." },
    sync: externalSyncSchema,
  },
};
const accountAnswer: JsonSchema = { type: "object", required: ["account"], properties: { account: accountSchema } };
const browserOnly = "Signing in at Google or Microsoft ends in the person's browser, which the provider sends back to the workspace's own address with a code; nothing else holds that code.";

const address: JsonSchema = { type: "string", minLength: 3, maxLength: 320, description: "A mail address." };
const mailboxField: JsonSchema = { type: "string", minLength: 3, maxLength: 320, description: "The mailbox's address, as mail.mailbox.list names it: one of the caller's own or a shared one they are a member of." };
const attachmentField: JsonSchema = { type: "string", minLength: 1, maxLength: 256, description: "The file's blobId, as mail.thread.get names it." };
const messageField: JsonSchema = { type: "string", minLength: 1, maxLength: 256, description: "The message's id in the mailbox, as mail.message.search answers it." };
const addresses = (what: string): JsonSchema => ({ type: "array", maxItems: 100, items: address, description: what });
const attachmentSchema: JsonSchema = {
  type: "object", required: ["blobId", "name", "type", "size"],
  properties: {
    blobId: { type: "string", description: "The file's id at the provider, for mail.attachment.get." }, name: { type: "string" }, type: { type: "string", description: "Its media type." }, size: { type: "integer", description: "Its size in bytes." },
    cid: { type: "string", description: "The Content-ID the message's HTML shows it by, for a picture inside the message." },
    inline: { type: "boolean", description: "True for a picture shown inside the message rather than attached." },
  },
};
const cardSchema: JsonSchema = {
  type: "object", required: ["file", "link", "access"], description: "A workspace file the message links to, as the caller may see it now (MAIL-050).",
  properties: {
    file: { type: "string", description: "The file's id in Drive." }, link: { type: "string", description: "The link in the message, which opens it in the workspace." },
    access: { type: "string", enum: ["open", "restricted"], description: "open when the caller may open it now; restricted, with nothing of the file, when not." },
    name: { type: "string", description: "Its current name, for a caller who may open it." }, kind: { type: "string", description: "Its kind: sheet, doc, slide, another app's kind, or upload for any other file (MAIL-051)." },
  },
};
const deliveryRecordSchema: JsonSchema = {
  type: "object", required: ["send", "recipient", "status", "attempts", "at"],
  properties: {
    send: { type: "string" }, recipient: { type: "string" },
    status: { type: "string", enum: [...deliveryStatuses], description: "queued, retrying after a temporary failure, delivered to a mailbox of the organization's mail server, accepted by the receiving server, bounced, or unavailable." },
    reason: { type: "string", description: "The mail server's answer for a failure." },
    attempts: { type: "integer", description: "How many different answers the mail server gave for this recipient." },
    at: { type: "integer", description: "When it last changed, in milliseconds since 1970." }, firstAt: { type: "integer", description: "When the first answer came." },
    tries: { type: "integer", description: "How many times the mail server tried to deliver it, from its own outbox queue, where it reports one." },
    nextAt: { type: "integer", description: "When the mail server tries next, in milliseconds since 1970, while it is still trying." },
    queue: { type: "string", description: "The mail server's queue entry the send was joined to, for a diagnosis on the server." },
    host: { type: "string", description: "The receiving server that answered last, where the queue names it." },
  },
};
const deliverySchema: JsonSchema = {
  type: "object", required: ["send", "mailbox", "messageId", "user", "sentAt", "available", "recipients"],
  properties: {
    send: { type: "string", description: "The send's id." }, mailbox: { type: "string", description: "The mailbox it was sent from." }, messageId: { type: "string" },
    user: { type: "string", description: "Who sent it, by their id." }, sentAt: { type: "integer" }, available: { type: "boolean" },
    recipients: { type: "array", items: deliveryRecordSchema },
  },
};
const summarySchema: JsonSchema = {
  type: "object", required: ["id", "from", "to", "subject", "receivedAt", "preview", "unread"],
  properties: {
    id: messageField, messageId: { type: "string", description: "Its Message-ID." }, threadId: { type: "string", description: "The conversation it is in." },
    from: { type: "string" }, to: { type: "array", items: { type: "string" } }, subject: { type: "string" },
    receivedAt: { type: "integer", description: "When it arrived at the provider, in milliseconds since 1970: never its Date header." },
    sent: {
      type: "object", required: ["at"], description: "When it says it was sent, from its own Date header, apart from when it arrived (GLB-049). The source is not rewritten.",
      properties: { at: { type: "integer", description: "The instant, in milliseconds since 1970." }, offset: { type: "string", pattern: "^[+-]\\d{2}:\\d{2}$", description: "The offset of the sender's clock, such as +08:00, where the provider keeps it." } },
    },
    preview: { type: "string", description: "The start of its text." },
    unread: { type: "boolean" }, starred: { type: "boolean" }, hasAttachment: { type: "boolean" },
    attachments: { type: "array", items: attachmentSchema, description: "Attachment metadata available from the provider, without the file contents." },
    cards: { type: "array", items: cardSchema, description: "Workspace files the current reader can open from this row." },
    labels: { type: "array", items: { type: "string" }, description: "The labels it carries, by their ids as mail.folder.list names them." },
  },
};
const messageSchema: JsonSchema = {
  type: "object", required: ["id", "threadId", "from", "to", "cc", "subject", "receivedAt", "text", "attachments", "unread", "folders"],
  properties: {
    ...(summarySchema.properties as Record<string, JsonSchema>),
    cc: { type: "array", items: { type: "string" } }, bcc: { type: "array", items: { type: "string" }, description: "Only on a message the mailbox sent." },
    replyFrom: { type: "string" },
    groupAddresses: { type: "array", items: { type: "string" } },
    replyTo: { type: "array", items: { type: "string" } }, text: { type: "string", description: "The message's text; one with HTML only has its text taken out, without markup." },
    attachments: { type: "array", items: attachmentSchema }, inReplyTo: { type: "array", items: { type: "string" } }, references: { type: "array", items: { type: "string" } },
    draft: { type: "boolean" }, folders: { type: "array", items: { type: "string", enum: [...mailFolders] } },
    html: { type: "string", description: "The message's HTML, cleaned on the server: no script, form, handler or outside style sheet; remote pictures held back as placeholders with data-remote, inline ones named by data-cid (MAIL-060)." },
    remote: { type: "integer", description: "How many remote pictures the HTML holds back; mail.remote.get fetches them through the workspace." },
    cards: { type: "array", items: cardSchema, description: "The workspace's files the message links to, as the caller may see them now." },
    language: { type: "array", items: { type: "string" }, description: "The languages its body declares (Content-Language), as written; absent where it declares none or the provider does not say." },
    protection: { type: "string", enum: [...mailProtections], description: "What protects the message: ordinary mail is encrypted between servers only where both support it, and is not end-to-end encrypted (MAIL-064)." },
    calendarInvite: {
      type: "object", description: "Parsed iCalendar invitation carried by the message, when present.",
      properties: { uid: { type: "string" }, method: { type: "string" }, summary: { type: "string" }, start: { type: "string" }, end: { type: "string" }, location: { type: "string" }, organizer: { type: "string" }, raw: { type: "string" } },
    },
  },
};
const outcomeSchema: JsonSchema = {
  type: "object", required: ["send", "messageId", "state", "recipients"],
  properties: {
    send: { type: "string", description: "The send's id: give it again to try the same message again without sending it twice." },
    messageId: { type: "string" }, submission: { type: "string", description: "The mail server's id of the submission." },
    state: { type: "string", enum: ["submitted", "partial", "refused"], description: "Whether the mail server took it for every recipient, some or none." },
    recipients: { type: "array", items: { type: "object", required: ["address", "state"], properties: { address: { type: "string" }, state: { type: "string", enum: ["accepted", "refused"] }, reply: { type: "string", description: "The mail server's answer for this recipient." } } } },
    found: { type: "boolean", description: "True when a send tried again found the message the first attempt had sent, and did not send it again." },
    envId: { type: "string", description: "The envelope id (ENVID, RFC 3461) the message was submitted with, where the mail server takes one: an opaque id by which its queue is read for delivery tracking. It comes back in delivery status notifications as Original-Envelope-Id." },
  },
};
const undoField = { type: "boolean", description: "Hold a member's outgoing mail for the sender's configured cancellation window (15 seconds by default). Requires send. Organization workflows send immediately. Returns the server deadline and task instead of a delivery outcome." };
const undoSeconds: JsonSchema = { type: "integer", enum: [...mailUndoSeconds] };
const personalUndoSeconds: JsonSchema = { anyOf: [undoSeconds, { type: "null" }] };
const undoPreferenceResource = (_input: Input, context: ExecutionContext) => ({
  targets: [{ workspace: context.workspace, type: "workspace.setting", id: undoSettingKey }], uses: [],
});
const undoPreferenceView: JsonSchema = { type: "object", required: ["workspace", "member", "organizationSeconds", "personalSeconds", "effectiveSeconds", "version"], properties: {
  workspace: { type: "string" }, member: { type: "string" },
  organizationSeconds: undoSeconds, personalSeconds: personalUndoSeconds, effectiveSeconds: undoSeconds,
  version: { type: "integer" }, lockedReason: { type: "string" },
} };
const heldReceipt: JsonSchema = { type: "object", required: ["send", "task", "undoUntil", "remainingMs"],
  properties: { send: { type: "string" }, task: { type: "string" }, undoUntil: { type: "integer" }, remainingMs: { type: "integer" } } };
const heldOutcome: JsonSchema = { anyOf: [outcomeSchema, heldReceipt] };
const policyTarget: Record<string, JsonSchema> = {
  scope: { type: "string", enum: ["organization", "department", "group", "user", "address"],
    description: "Use address for a group email address. The group scope changes the personal mailboxes of group members." },
  id: { type: "string", minLength: 1, maxLength: 256, description: "Omit for organization. Use the matching target ID from mail.external.get. For address use the group ID." },
};
const policyView: JsonSchema = {
  type: "object", required: ["version", "own", "effective", "sources"],
  properties: {
    version: { type: "string" }, own: { type: "object" }, effective: { type: "object" }, sources: { type: "object" },
    targets: { type: "array", items: { type: "object" } }, identities: { type: "array", items: { type: "object" } },
    address: { type: "string" }, groupId: { type: "string" }, matchedGroup: { type: "object" },
    options: { type: "object" }, review: { type: "object" }, reviewHash: { type: "string" },
  },
};

const writing: Record<string, JsonSchema> = {
  groupFrom: { type: "string", minLength: 1, maxLength: 128 },
  send: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$", description: "The send's id, chosen by the caller. Tried again with the same id after a timeout, the message is looked for first and never sent twice (MAIL-021). Left out, the workspace makes one." },
  cc: addresses("Copies."), bcc: addresses("Hidden copies."),
  text: { type: "string", maxLength: 1_000_000, description: "The message's text." },
  html: { type: "string", maxLength: 2_000_000, description: "Optional sanitized HTML body for formatted messages." },
  attachments: {
    type: "array", maxItems: 50, description: "Files to attach, at most 25 MB together. An .eml or Outlook .msg file is sent as it is.",
    items: { type: "object", additionalProperties: false, required: ["name", "content"], properties: { name: { type: "string", minLength: 1, maxLength: 255 }, type: { type: "string", description: "Its media type." }, content: { type: "string", description: "The file's bytes in base64." } } },
  },
  messages: {
    type: "array", maxItems: 20, items: messageField,
    description: "Messages of the same mailbox, as mail.message.search names them, to attach whole as .eml files, as Gmail's Forward as attachment does (MAIL-040). The caller must be allowed to read them.",
  },
  draft: { ...messageField, description: "The draft this message was written in, as mail.draft.save answered it: its files are attached (those keep names, or all), and it leaves the Drafts once the message is sent." },
  keep: { type: "array", maxItems: 50, items: attachmentField, description: "With draft: which of its files to attach, by blobId. All of them when left out." },
};
const labelSchema: JsonSchema = {
  type: "object", required: ["id", "name"], description: "A label, as Gmail has them: a name a message carries beside its folder, any number per message.",
  properties: {
    id: { type: "string", description: "The label's id in the mailbox." }, name: { type: "string" },
    total: { type: "integer", description: "How many messages carry it." }, unread: { type: "integer", description: "How many of them are unread." },
  },
};
const labelField: JsonSchema = { type: "string", minLength: 1, maxLength: 256, description: "The label's id, as mail.folder.list names it." };
const labelName: JsonSchema = { type: "string", minLength: 1, maxLength: 200, description: "The label's name, 1 to 200 characters." };
const draftSchema: JsonSchema = {
  type: "object", required: ["id", "from", "to", "cc", "bcc", "subject", "text", "attachments", "savedAt"], description: "A draft in the mailbox's Drafts.",
  properties: {
    id: { type: "string", description: "The draft's id in the mailbox. It changes each time the draft is saved: name the latest one." },
    groupFrom: { type: "string" }, from: { type: "string", description: "The selected sender address." }, to: { type: "array", items: { type: "string" } },
    cc: { type: "array", items: { type: "string" } }, bcc: { type: "array", items: { type: "string" } }, subject: { type: "string" }, text: { type: "string" },
    html: { type: "string", description: "Optional sanitized HTML body when the draft uses rich formatting." },
    attachments: { type: "array", items: attachmentSchema, description: "Its files; a later save or send keeps them by blobId." },
    inReplyTo: { type: "string", description: "The Message-ID it answers, for a reply." }, references: { type: "array", items: { type: "string" } },
    savedAt: { type: "integer", description: "When it was saved, in milliseconds since 1970." },
  },
};
const draftAnswer: JsonSchema = { type: "object", required: ["mailbox", "draft"], properties: { mailbox: { type: "string" }, draft: draftSchema } };
const draftField: JsonSchema = { type: "string", minLength: 1, maxLength: 256, description: "The draft's id in the mailbox, as mail.draft.save last answered it or mail.message.search lists it in drafts." };
const messagesField: JsonSchema = { type: "array", minItems: 1, maxItems: 500, items: messageField, description: "The messages' ids in the mailbox: for a conversation, each of its messages." };
const sharedSchema: JsonSchema = {
  type: "object", required: ["address", "name", "provider", "members", "createdAt"],
  properties: {
    moreMembers: { type: "boolean" },
    address: { type: "string" }, name: { type: "string" }, provider: { type: "string", enum: [...mailProviderKinds] }, createdAt: { type: "integer" },
    members: { type: "array", items: { type: "object", required: ["user", "name", "read", "sendAs", "manage"], properties: {
      user: { type: "string", description: "The member's id." }, name: { type: "string" }, read: { type: "boolean", description: "May read its mail." },
      sendAs: { type: "boolean", description: "May send as its address." }, manage: { type: "boolean", description: "May manage its members." },
    } } },
  },
};


/**
 * What a send will send, for its confirmation (AGP-031). A draft is read as it is now, so that approving "send this
 * draft" approves its recipients, not only its id; the send then sends exactly that or nothing (`confirmedSend`).
 */
const sending = (mail: Mail, capability: Parameters<Mail["outgoing"]>[1]) => async (input: Record<string, unknown>, context: ExecutionContext): Promise<ConfirmedAct> => {
  const { from, message, senderGrant } = await mail.outgoing(context, capability, input);
  return confirmedSend(from, message, senderGrant);
};

export function mailCapabilities(mail: Mail, accounts?: MailAccounts, imports?: MailImports, importJobs?: MailImportJobsService, ai?: MailAi): Capability[] {
  const administrative = (definition: Omit<CapabilityDefinition, Exclude<keyof typeof base, "openWorld"> | "requires" | "channels" | "leftOut" | "administrative"> & { requires?: CapabilityDefinition["requires"] }, run: (input: Input, context: ExecutionContext) => unknown): Capability<Input> => ({
    definition: { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, requires: { scopes: ["read"] }, ...definition },
    run: (input, context) => {
      // MAIL-004 and MAT-01: who is not an administrator of the organization reaches none of Mail's administration.
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators manage Mail.");
      return run(input, context);
    },
  });

  const importSteps = {
    run: "Start or resume the selected mailbox migration as a background task. The source is read only.",
    retry: "Retry only messages that failed in the previous migration run, using their private source positions.",
    stop: "Stop the running copy, keep its resumable checkpoint in the private worker, and return the pending task and migration state.",
    end: "End this migration and permanently erase its working copy. The source and target mailboxes keep their mail.",
  } as const;
  const importOperations = ["run", "retry", "stop", "end"] as const;
  const migrations: Capability[] = imports ? [
    { definition: { ...base, id: "mail.import.personal.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "mail.mailbox", target: "target" }], input: personalImportListInput,
      description: "Show whether the caller can import old mail into this personal mailbox and report just their own import tasks there.",
      output: { type: "object", required: ["canStart", "imports"], properties: { canStart: { type: "boolean" }, imports: { type: "array", items: mailImportViewSchema } } } },
      run: (input, context) => imports.personalList(context, String(input.target)) },
    { definition: { ...base, id: "mail.import.personal.create", kind: "command", effect: "external", openWorld: true, idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "mail.mailbox", target: "target", reaches: ["outside"] }], input: personalImportCreateInput, output: mailImportViewSchema,
      description: "Prepare an IMAP import into the caller's own assigned organization mailbox where the organization allows it. The member enters the source credential directly in Web Mail." },
      run: (input, context) => imports.createPersonal(context, input as unknown as PersonalMailImport) },
    ...importOperations.map((action): Capability => ({
      definition: { ...base, id: "mail.import.personal." + action, kind: "command", effect: action === "end" ? "destructive" : "external", openWorld: true, idempotent: false,
        requires: { scopes: ["write"] }, acts: [{ act: action === "end" ? "disconnect" : "edit", resource: "mail.mailbox", target: "target", reaches: ["outside"] }],
        input: personalImportChangeInput, output: mailImportViewSchema, description: "For the caller’s own enrollment on this mailbox. " + importSteps[action] },
      run: (input, context) => imports.change(context, input as { id: string; revision: number }, action, String(input.target)),
    })),
    administrative({ id: "mail.import.list", description: "List this organization's mail migrations, with their addresses and safe progress.",
      kind: "query", effect: "none", idempotent: true, acts: [{ act: "read", resource: "mail.import" }], input: empty, output: { type: "array", items: mailImportViewSchema } },
    (_input, context) => imports.list(context)),
    administrative({ id: "mail.import.get", description: "Read one migration's state and counts. Message content and credentials are private.",
      kind: "query", effect: "none", idempotent: true, acts: [{ act: "read", resource: "mail.import", target: "id" }], input: mailImportIdInput, output: mailImportViewSchema },
    (input, context) => imports.get(context, String(input.id))),
    administrative({ id: "mail.import.create", description: "Prepare a mailbox pair. An existing connection tests both accounts. A named IMAP server waits for its private sign-in before the copy can start.",
      kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "mail.import", reaches: ["outside"] }], input: mailImportCreateInput, output: mailImportViewSchema },
    (input, context) => imports.create(context, input as Parameters<MailImports["create"]>[1])),
    ...importOperations.map(action => administrative({
      id: "mail.import." + action, description: importSteps[action], kind: "command", effect: action === "end" ? "destructive" : "external", openWorld: true, idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: action === "end" ? "disconnect" : "edit", resource: "mail.import", target: "id", reaches: ["outside"] }], input: mailImportChangeInput, output: mailImportViewSchema,
    }, (input, context) => imports.change(context, input as { id: string; revision: number }, action))),
  ] : [];
  const connected: Capability[] = !accounts ? [] : [
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.account.list",
        acts: [{ act: "read", resource: "mail.account" }],
        description: "Lists the mailboxes the caller connected themselves at Gmail, Microsoft 365 or by IMAP and SMTP, the ones Microsoft 365 shares with them and the ones delegated to them in Gmail that they opened: each with its address, provider, whether it works or waits to be reconnected and why, and its servers with how they are signed in to. Never a password or a token.",
        input: empty, output: { type: "object", required: ["accounts"], properties: { accounts: { type: "array", items: accountSchema } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({ accounts: await accounts.list(context) }),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.connect",
        acts: [{ act: "connect", resource: "mail.account", reaches: ["outside"] }],
        channels: ["http", "mcp", "cli"], leftOut: { automation: "A flow has nobody to sign in at Google or Microsoft: a person connects their mailbox in the browser." },
        description: "Starts connecting the caller's Gmail or Microsoft 365 mailbox through the organization's own application there (MAIL-007), or reconnecting one that waits to be: answers the address the person opens in their browser, valid for ten minutes. After they sign in, the provider sends them back to the workspace, which keeps the grant sealed and binds the mailbox the provider names; mail.account.list then shows it. Refused where the organization does not allow the provider or has not set its application.",
        input: { type: "object", additionalProperties: false, required: ["provider"], properties: {
          provider: { type: "string", enum: ["gmail", "microsoft"], description: "gmail or microsoft." },
          loginHint: { type: "string", maxLength: 320, description: "The address to sign in as, offered by the provider first." },
        } },
        output: { type: "object", required: ["provider", "authorizationUrl", "expiresAt"], properties: {
          provider: { type: "string" }, authorizationUrl: { type: "string", description: "Where the person signs in, in their browser." }, expiresAt: { type: "integer", description: "Until when the sign-in may be finished." },
        } },
      },
      run: (input: Input, context: ExecutionContext) => accounts.connect(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.finish",
        acts: [{ act: "connect", resource: "mail.account", reaches: ["outside"] }],
        channels: ["http"], leftOut: { mcp: browserOnly, cli: browserOnly, automation: browserOnly },
        description: "Finishes connecting a Gmail or Microsoft 365 mailbox, or one on an IMAP server by OAuth, when the provider sends its person back with a code and the state mail.account.connect or mail.account.imap.connect gave: the code is exchanged for a grant, which is sealed, and the mailbox the provider names is bound to the caller, or reconnected; for IMAP, the mailbox asked for once both of its servers took the token. Called by the workspace's own callback address; answers the mailbox, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["state"], properties: {
          state: { type: "string", minLength: 16, maxLength: 200, description: "The state the provider sent back." }, code: { type: "string", minLength: 1, maxLength: 4000, description: "The code it sent back." },
          error: { type: "string", maxLength: 200, description: "The error it sent back instead of a code." },
        } },
        output: accountAnswer,
      },
      run: (input: Input, context: ExecutionContext) => accounts.finish(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.imap.add",
        acts: [{ act: "connect", resource: "mail.account", reaches: ["outside"] }],
        description: "Connects a mailbox on an IMAP and SMTP server the organization allows, with a password made for applications (MAIL-007, MAT-08), or gives the password again to one that waits to be reconnected. Both servers are signed in to first: a wrong password is refused with invalid_input and nothing is kept, a server the organization does not allow with forbidden. The password is sealed on the server and never answered, logged or audited. Answers the mailbox, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["address", "password", "imap", "smtp"], properties: {
          address: { ...address, description: "The mailbox's address." }, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes." },
          user: { type: "string", maxLength: 320, description: "The user name both servers take; the address when left out." },
          password: { type: "string", minLength: 1, maxLength: 1000, description: "The password made for applications. Kept sealed; never answered." },
          imap: serverSchema("The IMAP server."), smtp: serverSchema("The SMTP server."),
        } },
        output: accountAnswer,
      },
      run: (input: Input, context: ExecutionContext) => accounts.addImap(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.imap.connect",
        acts: [{ act: "connect", resource: "mail.account", reaches: ["outside"] }],
        channels: ["http", "mcp", "cli"], leftOut: { automation: "A flow has nobody to sign in at the IMAP servers' sign-in service: a person connects their mailbox in the browser." },
        description: "Starts connecting a mailbox on an IMAP and SMTP server the organization allows by OAuth instead of a password (MAIL-007), or reconnecting one: where the organization set an OAuth application for its IMAP servers (mail.status.get says oauth for imap), answers the address the person opens in their browser, valid for ten minutes. After they sign in there, the workspace signs in to both servers with the token (OAUTHBEARER, RFC 7628, or XOAUTH2, whichever each offers) and only then keeps the grant sealed; mail.account.list then shows the mailbox. A server the organization does not allow is refused with forbidden; one that offers neither mechanism with precondition_failed.",
        input: { type: "object", additionalProperties: false, required: ["address", "imap", "smtp"], properties: {
          address: { ...address, description: "The mailbox's address." }, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes." },
          user: { type: "string", maxLength: 320, description: "The user name both servers take with the token; the address when left out. Offered to the sign-in service as the account to sign in as." },
          imap: serverSchema("The IMAP server."), smtp: serverSchema("The SMTP server."),
        } },
        output: { type: "object", required: ["provider", "authorizationUrl", "expiresAt"], properties: {
          provider: { type: "string" }, authorizationUrl: { type: "string", description: "Where the person signs in, in their browser." }, expiresAt: { type: "integer", description: "Until when the sign-in may be finished." },
        } },
      },
      run: (input: Input, context: ExecutionContext) => accounts.connectImap(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.account.shared.add",
        acts: [{ act: "connect", resource: "mail.account", reaches: ["outside"] }],
        description: "Opens a mailbox shared with or delegated to the caller, through their own connected mailbox (MAIL-025). At Microsoft 365, Microsoft is asked with their sign-in whether they may read it, and it is refused with forbidden where they may not; whether they may send as it Microsoft decides at each send. At Gmail, a mailbox its owner delegated to the caller's Gmail address in Gmail: the organization's Google service account with domain-wide delegation (mail.google.serviceAccount) is given a token for it, Google is asked whether the delegation is accepted, and it is refused with forbidden where it is not, or not_configured where the organization set no service account; the caller then reads, sends (with their own address as its Sender) and deletes there as Gmail lets delegates, and Google is asked again each hour. A mailbox by IMAP has none: unsupported. It then appears in the menu of mailboxes. Answers the mailbox, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "address"], properties: {
          mailbox: { ...mailboxField, description: "The caller's own connected Microsoft 365 or Gmail mailbox, through which the shared or delegated one is reached." },
          address: { ...address, description: "The shared or delegated mailbox's address." }, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes." },
        } },
        output: accountAnswer,
      },
      run: (input: Input, context: ExecutionContext) => accounts.addShared(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, openWorld: true, requires: { scopes: ["read"] }, id: "mail.account.shared.find",
        acts: [{ act: "read", resource: "mail.mailbox", reaches: ["outside"] }],
        description: "Finds the shared mailboxes Microsoft 365 lets the caller open through their own connected Microsoft 365 mailbox (MAIL-025), so that they need not type an address. Microsoft Graph has no call that lists the mailboxes shared with a person, so each of the shared mailboxes the organization's administrators named (mail.microsoft.sharedMailboxes, the first 100) is asked about with the caller's own sign-in, and only those Microsoft lets them read are answered, each with whether it is in their menu already; open one with mail.account.shared.add. A Gmail mailbox is refused with unsupported: Gmail tells only the mailbox that delegates who its delegates are.",
        input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: {
          mailbox: { ...mailboxField, description: "The caller's own connected Microsoft 365 mailbox, through which shared ones are reached." },
        } },
        output: { type: "object", required: ["mailbox", "mailboxes", "asked", "named"], properties: {
          mailbox: { type: "string", description: "The caller's own mailbox they were looked for through." },
          mailboxes: { type: "array", items: { type: "object", required: ["address", "opened"], properties: {
            address: { type: "string" }, name: { type: "string", description: "Its name, as the administrators named it." }, opened: { type: "boolean", description: "Whether it is in the caller's menu of mailboxes already." },
          } } },
          asked: { type: "integer", description: "How many of the named shared mailboxes Microsoft was asked about." },
          named: { type: "integer", description: "How many the organization's administrators named." },
        } },
      },
      run: (input: Input, context: ExecutionContext) => accounts.findShared(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] }, id: "mail.account.remove",
        acts: [{ act: "disconnect", resource: "mail.account" }],
        description: "Removes a mailbox the caller connected, with the shared ones opened through it, and forgets its sealed credential. Its mail stays at its provider. Answers the address, and publishes mail.account.changed.",
        input: { type: "object", additionalProperties: false, required: ["address"], properties: { address: { ...address, description: "The connected mailbox's address." } } },
        output: { type: "object", required: ["address", "removed"], properties: { address: { type: "string" }, removed: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => accounts.remove(context, input as never),
    },
    administrative({
      id: "mail.admin.account.end", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "disconnect", resource: "mail.account" }],
      description: "For the organization's administrators: ends every mailbox a person connected at Gmail, Microsoft 365 or by IMAP (MAIL-007), forgetting their sealed credentials. Their mail stays at its providers; they may connect again where the organization allows. Answers the addresses ended, and publishes mail.account.changed for each.",
      input: { type: "object", additionalProperties: false, required: ["user"], properties: { user: { type: "string", minLength: 1, maxLength: 128, description: "The person's id in the organization." } } },
      output: { type: "object", required: ["user", "ended"], properties: { user: { type: "string" }, ended: { type: "array", items: { type: "string" } } } },
    }, (input, context) => accounts.endAll(context, input as never)),
  ];

  const writingQuery = {
    ...base, kind: "query", effect: "none", idempotent: true, openWorld: true, requires: { scopes: ["write"] },
    acts: [{ act: "read", resource: "mail.mailbox", target: "mailbox" }, { act: "spend", resource: "models.use", reaches: ["outside"] }],
    output: { type: "object", required: ["text", "notices"], properties: { text: { type: "string" }, notices: { type: "array", items: { type: "string" } } } },
  } satisfies Omit<CapabilityDefinition, "id" | "description" | "input">;
  const writingAccess = {
    availability: mail.writingAvailable,
    resources: (input: Input, context: ExecutionContext) => ({ targets: [
      { workspace: context.workspace, type: MAILBOX_RESOURCE, id: String(input.mailbox).trim().toLowerCase() },
      { workspace: context.workspace, type: "models.use", id: MAIL_WRITING_USE },
    ], uses: [] }),
  };
  return [
    ...migrations, ...connected,
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.status.get",
        acts: [{ act: "read", resource: "workspace.module", reaches: ["outside"] }],
        description: "Says whether Mail works in the caller's organization: whether the deployment offers self-hosted mail, its mode (off, the local test, or a connected instance), whether the instance answers now, what the provider can do, and what to do when it does not.",
        input: empty, output: { type: "object", required: ["selfHosted", "mode", "configured", "ready", "abilities"], properties: statusProperties },
      },
      run: async (_input: Input, context: ExecutionContext) => ({
        ...await mail.status(context),
        writing: await mail.writingAvailable(context),
        ...(ai ? { assistant: await ai.assistantAvailable(context) } : {}),
      }),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.mailbox.list",
        acts: [{ act: "read", resource: "mail.mailbox", reaches: ["outside"] }],
        description: "Lists the mailboxes the caller may use, with each one's full address, its provider and the caller's rights there, in the order the menu of mailboxes shows them. Their own come first: with the local test, its administrators have Alice and Bob, Alice first; then those an administrator gave them; then the shared mailboxes they may read. Each says what mail is found by there.",
        input: empty, output: { type: "object", required: ["mailboxes"], properties: { mailboxes: { type: "array", items: mailbox } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({ mailboxes: await mail.mailboxes(context) }),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.message.search",
        acts: [{ act: "read", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
        description: "Finds mail in one of the caller's mailboxes, newest first: in a folder (inbox, sent, drafts, trash), a label, or All Mail (all: everything but the Trash and spam), by sender, recipient, subject, words in the body or anywhere, a range of dates and whether it has files, any of them together (MAIL-027). Without conditions it lists the folder. Runs on the mail server and answers only from the mailbox named, which the caller must be allowed to read. Answers each message's sender, recipients, subject, time, start of text and whether it is unread, never its whole text: read that with mail.thread.get.",
        input: {
          type: "object", additionalProperties: false, required: ["mailbox"],
          properties: {
            mailbox: mailboxField, folder: { type: "string", enum: [...mailFolders], description: "Where to look: inbox (the default), sent, drafts, trash, or all for All Mail, which is everything but the Trash and spam." },
            from: { type: "string", maxLength: 320, description: "Part of the sender's address or name." }, to: { type: "string", maxLength: 320, description: "Part of a recipient's address or name." },
            subject: { type: "string", maxLength: 1000, description: "Words in the subject." }, body: { type: "string", maxLength: 1000, description: "Words in the text." },
            text: { type: "string", maxLength: 1000, description: "Words anywhere: sender, recipients, subject or text." },
            after: { type: "integer", description: "Arrived at or after this time, in milliseconds since 1970." }, before: { type: "integer", description: "Arrived before this time, in milliseconds since 1970." },
            hasAttachment: { type: "boolean", description: "True for mail with files, false for mail without." },
            label: { ...labelField, description: "Within this label, by its id as mail.folder.list names it, in place of a folder." },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to answer, 50 when left out." }, position: { type: "integer", minimum: 0, description: "How many to skip, for the next page." },
          },
        },
        output: { type: "object", required: ["mailbox", "messages", "total", "position"], properties: { mailbox: { type: "string" }, messages: { type: "array", items: summarySchema }, total: { type: "integer", description: "How many there are in all." }, position: { type: "integer" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.search(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.thread.get",
        acts: [{ act: "read", resource: "mail.thread", reaches: ["outside"] }],
        description: "Reads the conversation a message is in, in one of the caller's mailboxes they may read: every message of it, oldest first, with its sender, recipients, subject, time, text and the files attached (named, without their bytes: mail.attachment.get gives those). Marks nothing read: mail.message.mark does.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: { mailbox: mailboxField, message: messageField } },
        output: { type: "object", required: ["mailbox", "id", "subject", "messages"], properties: { mailbox: { type: "string" }, id: { type: "string" }, subject: { type: "string" }, messages: { type: "array", items: messageSchema },
          historyComplete: { type: "boolean", description: "Whether the provider returned the complete conversation for checking if a message is unanswered." } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.thread(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.anchor.resolve",
        acts: [{ act: "read", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
        description: "Resolves a pinned mailPart passage anchor against the live message in one of the caller's readable mailboxes, checking current read access first, locating exact or quote-re-anchored paragraph offsets, and reporting why an anchor is unavailable without leaking unreadable or deleted sources (E.8).",
        input: {
          type: "object", additionalProperties: false, required: ["mailbox", "message", "mimePart", "startOffset"],
          properties: {
            mailbox: { ...mailboxField, pattern: "\\S" },
            message: { ...messageField, pattern: "\\S" },
            mimePart: { type: "string", minLength: 1, maxLength: 128, pattern: "\\S", description: "MIME part identifier within the message, such as text/plain or text/html." },
            startOffset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "UTF-16 start offset of the cited paragraph inside the MIME part's normalized text." },
            quote: passageAnchorQuoteSchema,
            revision: { type: "string", minLength: 1, maxLength: 200, description: "Optional pinned message revision recorded when the citation was created." },
            resource: resourceRefSchema,
          },
        },
        output: anchorResolutionResultSchema,
      },
      run: (input: Input, context: ExecutionContext) => {
        const mailbox = String(input.mailbox ?? "").trim();
        const message = String(input.message ?? "").trim();
        const mimePart = String(input.mimePart ?? "").trim();
        if (!mailbox || !message || !mimePart) {
          throw new WorkspaceError("invalid_input", "mailbox, message, and mimePart must be non-empty.");
        }
        return resolveMailPartAnchor(context, mail, {
          resource: (input.resource as ResourceRef | undefined) ?? {
            workspace: context.workspace,
            type: "mail.message",
            id: JSON.stringify([mailbox, message]),
          },
          anchor: {
            kind: "mailPart",
            mailboxId: mailbox,
            messageId: message,
            mimePart,
            startOffset: Number(input.startOffset),
            ...(input.quote ? { quote: input.quote as PassageAnchorQuote } : {}),
          },
          ...(typeof input.revision === "string" && input.revision.trim() ? { revision: input.revision.trim() } : {}),
        });
      },
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.message.mark",
        acts: [{ act: "mark_read", resource: "mail.message", reaches: ["outside"] }],
        description: "Marks messages of one of the caller's mailboxes read or unread, as opening a conversation in Web Mail does. Answers the mailbox, the messages and the mark, and publishes mail.message.marked.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "messages", "seen"], properties: { mailbox: mailboxField, messages: { type: "array", minItems: 1, maxItems: 500, items: messageField }, seen: { type: "boolean", description: "True for read, false for unread." } } },
        output: { type: "object", required: ["mailbox", "messages", "seen"], properties: { mailbox: { type: "string" }, messages: { type: "array", items: { type: "string" } }, seen: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.mark(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.message.star",
        acts: [{ act: "edit", resource: "mail.message", target: "message", reaches: ["outside"] }],
        description: "Sets or clears the star on one message in a writable mailbox. Preserves its other flags and publishes mail.message.starred when the star changes.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message", "starred"], properties: { mailbox: mailboxField, message: messageField, starred: { type: "boolean", description: "True to star, false to remove the star." } } },
        output: { type: "object", required: ["mailbox", "message", "starred"], properties: { mailbox: { type: "string" }, message: { type: "string" }, starred: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.star(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.attachment.get",
        acts: [{ act: "read", resource: "mail.attachment", target: "attachment", reaches: ["outside"] }],
        description: "Reads a file attached to a message of one of the caller's mailboxes, checked against the message each time (MAIL-061): its name, media type, size and bytes in base64. With part, reads a file of an attached .eml or Outlook .msg message instead, by its place as mail.attachment.preview names it.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message", "attachment"], properties: {
          mailbox: mailboxField, message: messageField, attachment: attachmentField,
          part: { type: "string", minLength: 1, maxLength: 64, description: "For an attached .eml or Outlook .msg message: the place of one of its own files, as mail.attachment.preview answers it." },
        } },
        output: { type: "object", required: ["blobId", "name", "type", "size", "content"], properties: { ...(attachmentSchema.properties as Record<string, JsonSchema>), part: { type: "string" }, content: { type: "string", description: "The file's bytes in base64." } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.attachment(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.message.original.get",
        acts: [{ act: "export", resource: "mail.message", target: "message", reaches: ["outside"] }],
        description: "Reads a message of one of the caller's mailboxes as it is, an .eml file (RFC 5322) with every header, part and file, as Gmail's Download message and Show original give it (MAIL-040). Answers a file name made from its subject, message/rfc822, its size and its bytes in base64.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: { mailbox: mailboxField, message: messageField } },
        output: { type: "object", required: ["mailbox", "name", "type", "size", "content"], properties: {
          mailbox: { type: "string" }, name: { type: "string", description: "The subject as a file name, with .eml." }, type: { type: "string" }, size: { type: "integer" }, content: { type: "string", description: "The message's bytes in base64." },
        } },
      },
      run: (input: Input, context: ExecutionContext) => mail.original(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.attachment.preview",
        acts: [{ act: "read", resource: "mail.attachment", target: "attachment", reaches: ["outside"] }],
        description: "Opens a message attached to a message (an .eml or an Outlook .msg file) in place, under the same cleaning as any message (MAIL-040, MAIL-060): its sender, recipients, subject, date and text, its HTML cleaned with its inline pictures given in place and its remote pictures held back, and its own files by their place, which mail.attachment.get reads with part. Nothing the file names outside itself is fetched. A .msg larger than 25 MB, damaged, or taking longer than the workspace allows to read is refused with unsupported and why; it is still passed on and downloaded as it is.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message", "attachment"], properties: { mailbox: mailboxField, message: messageField, attachment: attachmentField } },
        output: { type: "object", required: ["mailbox", "from", "to", "cc", "subject", "text", "remote", "attachments"], properties: {
          mailbox: { type: "string" }, from: { type: "string" }, to: { type: "array", items: { type: "string" } }, cc: { type: "array", items: { type: "string" } },
          subject: { type: "string" }, date: { type: "integer", description: "When it was written, in milliseconds since 1970, from its Date header (an .msg's submit time)." }, text: { type: "string" },
          html: { type: "string", description: "Its HTML, cleaned, with inline pictures in place as data addresses and remote ones held back as data-remote placeholders." },
          remote: { type: "integer", description: "How many remote pictures are held back; mail.remote.get with attachment fetches them." },
          attachments: { type: "array", items: { type: "object", required: ["part", "name", "type", "size"], properties: { part: { type: "string" }, name: { type: "string" }, type: { type: "string" }, size: { type: "integer" } } } },
        } },
      },
      run: (input: Input, context: ExecutionContext) => mail.preview(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, openWorld: true, requires: { scopes: ["read"] }, id: "mail.remote.get",
        acts: [{ act: "read", resource: "mail.message", target: "message", reaches: ["outside"] }],
        description: "Fetches the remote pictures of a message of one of the caller's mailboxes, or of a message attached to it, through the workspace, for a reader who asked to see them (MAIL-060, MAT-10): the sender's server sees the workspace's address and not the reader's, and nothing of the reader's browser. Only the pictures the message's HTML names are fetched, in the order of its data-remote placeholders; never from this machine or a private network; only pictures, each up to 5 MB. Answers each by its place, as a media type and base64, or why it could not be had.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: {
          mailbox: mailboxField, message: messageField, attachment: { ...attachmentField, description: "For the pictures of an attached .eml or Outlook .msg message: its blobId." },
        } },
        output: { type: "object", required: ["mailbox", "images"], properties: {
          mailbox: { type: "string" },
          images: { type: "array", items: { type: "object", required: ["index"], properties: {
            index: { type: "integer", description: "The placeholder's data-remote." }, type: { type: "string" }, content: { type: "string", description: "The picture in base64." },
            problem: { type: "string", description: "Why this picture could not be fetched." },
          } } },
        } },
      },
      run: (input: Input, context: ExecutionContext) => mail.remote(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.delivery.get",
        acts: [{ act: "read", resource: "mail.delivery", reaches: ["outside"] }],
        description: "Says what became of each recipient of a message sent from one of the caller's mailboxes, or from a shared mailbox they may read (MAIL-030): queued, retrying after a temporary failure with the server's answer, delivered to a mailbox of the organization's mail server, accepted by the receiving server, or bounced with the reason, and when. Asks the mail server again while a delivery is under way. Where the provider says nothing (Gmail, Microsoft 365, IMAP), or the workspace kept no record, available is false with why.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: { mailbox: mailboxField, message: { ...messageField, description: "The sent message's id in the mailbox, as mail.message.search answers it." } } },
        output: { type: "object", required: ["mailbox", "available", "recipients"], properties: {
          mailbox: { type: "string" }, messageId: { type: "string" }, available: { type: "boolean" }, reason: { type: "string", description: "Why there is no delivery information." },
          send: { type: "string" }, user: { type: "string" }, sentAt: { type: "integer" }, recipients: { type: "array", items: deliveryRecordSchema },
        } },
      },
      run: (input: Input, context: ExecutionContext) => mail.delivery(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.card.check",
        acts: [{ act: "read", resource: "drive.file", target: "file", reaches: ["outside"] }],
        description: "Before a message goes with a workspace file in it as a card (MAIL-050), says for each recipient whether they may open the file: open, no_access for a person of the organization who may not, unknown for an address in the organization's domains the workspace cannot tell, or outside for one outside the organization, which follows its policy for sharing outside. Says whether the caller may share the file, to let them in through Drive. The caller must be able to open the file and send from the mailbox.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "file", "recipients"], properties: {
          mailbox: mailboxField, file: { type: "string", minLength: 1, maxLength: 128, description: "The file's id in Drive." }, recipients: addresses("Everyone the message goes to: To, Cc and Bcc."),
        } },
        output: { type: "object", required: ["mailbox", "file", "name", "share", "recipients"], properties: {
          mailbox: { type: "string" }, file: { type: "string" }, name: { type: "string" }, share: { type: "boolean", description: "Whether the caller may share the file." },
          grantable: { type: "array", items: { type: "string", enum: [...SENDING_ROLES] }, description: "The roles the caller may give on it: none above their own." },
          recipients: { type: "array", items: { type: "object", required: ["address", "access"], properties: {
            address: { type: "string" }, access: { type: "string", enum: ["open", "no_access", "unknown", "outside"] }, user: { type: "string", description: "The person of the organization the address is theirs." },
            shareable: { type: "boolean", description: "For no_access: whether the caller can give the person access. False where they may not share the file, or its shared drive or label keeps the person out." },
          } } },
        } },
      },
      // The mailbox it answers for is part of what an app's call reaches, so that a task's reach must hold it (AGP-084).
      resources: (input: Input, context: ExecutionContext) => agentCall(context) && typeof input.mailbox === "string" && typeof input.file === "string"
        ? { targets: [{ workspace: context.workspace, type: "mail.mailbox", id: input.mailbox }, { workspace: context.workspace, type: "drive.file", id: input.file }], uses: [] } : [],
      run: (input: Input, context: ExecutionContext) => mail.cardCheck(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, openWorld: false, requires: { scopes: ["write"] }, id: "mail.upload.prepare",
        acts: [{ act: "create", resource: "drive.folder" }],
        description: "Gives the folder of the caller's Drive where a file uploaded while writing from a mailbox is kept, Mail/<mailbox>, making the folders when needed (decision 0093). Upload into it through Drive, then put the file in the message as a card. The caller must be able to send from the mailbox.",
        input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: { mailbox: mailboxField } },
        output: { type: "object", required: ["mailbox", "folder"], properties: { mailbox: { type: "string", description: "The mailbox's address." }, folder: { type: "string", description: "The id of the folder in the caller's Drive." } } },
      },
      resources: (input: Input, context: ExecutionContext) => agentCall(context) && typeof input.mailbox === "string"
        ? { targets: [{ workspace: context.workspace, type: "mail.mailbox", id: input.mailbox }], uses: [] } : [],
      run: (input: Input, context: ExecutionContext) => mail.uploadFolder(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.message.send",
        // Whole messages attached go to the recipients as a forward does, so they need the forward act as well.
        acts: [{ act: "send_as", resource: "mail.mailbox", target: "mailbox", reaches: ["people", "outside"] }, { act: "forward", resource: "mail.message", when: "messages", reaches: ["people", "outside"] }],
        description: "Sends a new message from one of the caller's mailboxes they may send as: their own or a shared one, whose address it then carries. Give recipients, a subject, the text and files in base64. Sent once (MAIL-021): give send, an id of the caller's, and the same id again after a timeout looks for the message before sending, so it never goes twice. Answers each recipient as the mail server took them, and publishes mail.message.sent.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "to"], properties: { undo: undoField, mailbox: mailboxField, to: addresses("The recipients."), subject: { type: "string", maxLength: 998, description: "The subject." }, ...writing } },
        output: heldOutcome,
      },
      confirmation: sending(mail, "mail.message.send"),
      run: (input: Input, context: ExecutionContext) => input.undo === true ? mail.schedule(context, "mail.message.send", input) : mail.send(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.message.reply",
        // Whole messages attached go to the recipients as a forward does, so they need the forward act as well.
        acts: [{ act: "send_as", resource: "mail.mailbox", target: "mailbox", reaches: ["people", "outside"] }, { act: "forward", resource: "mail.message", when: "messages", reaches: ["people", "outside"] }],
        description: "Replies to a message of one of the caller's mailboxes, from that mailbox: to its sender, or with all to everyone on it but the mailbox itself, with Re: before the subject, the message quoted under the text and the conversation kept. Recipients may be given to replace those. Sent once, as mail.message.send is, and publishes mail.message.sent.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message"], properties: { undo: undoField, mailbox: mailboxField, message: messageField, ifUnanswered: { type: "boolean", description: "Reply only if this inbox message is still the thread's latest delivered message. Checked when approval is prepared and at send time." }, all: { type: "boolean", description: "Reply to everyone on the message, not only its sender." }, to: addresses("Recipients in place of those worked out."), subject: { type: "string", maxLength: 998, description: "A subject in place of Re: and the message's." }, ...writing } },
        output: heldOutcome,
      },
      confirmation: sending(mail, "mail.message.reply"),
      run: (input: Input, context: ExecutionContext) => input.undo === true ? mail.schedule(context, "mail.message.reply", input) : mail.reply(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.message.forward",
        acts: [{ act: "forward", resource: "mail.message", target: "message", reaches: ["people", "outside"] }],
        description: "Forwards a message of one of the caller's mailboxes, with its files, to other recipients, from that mailbox: Fwd: before the subject and the message under the caller's text. Sent once, as mail.message.send is, and publishes mail.message.sent.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "message", "to"], properties: { undo: undoField, mailbox: mailboxField, message: messageField, to: addresses("The recipients."), subject: { type: "string", maxLength: 998, description: "A subject in place of Fwd: and the message's." }, ...writing } },
        output: heldOutcome,
      },
      confirmation: sending(mail, "mail.message.forward"),
      run: (input: Input, context: ExecutionContext) => input.undo === true ? mail.schedule(context, "mail.message.forward", input) : mail.forward(context, input as never),
    },
    {
      definition: { ...base, id: "mail.outbox.undo", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        acts: [{ act: "cancel", resource: "mail.mailbox", target: "mailbox" }],
        description: "Cancel the caller's outgoing message before its original cancellation deadline. Its draft remains editable.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "send"], properties: { mailbox: mailboxField, send: writing.send } },
        output: { type: "object", required: ["cancelled"], properties: { cancelled: { type: "boolean" } } } },
      run: (input: Input, context: ExecutionContext) => mail.undoSend(context, String(input.mailbox), String(input.send)),
    },
    {
      definition: { ...base, id: "mail.outbox.retry", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: "mail.mailbox", target: "mailbox" }],
        description: "Check an uncertain submission with its original provider Message-ID and resume its original delivery task.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "send"], properties: { mailbox: mailboxField, send: writing.send } },
        output: heldReceipt },
      run: (input: Input, context: ExecutionContext) => mail.retryHeld(context, String(input.mailbox), String(input.send)),
    },
    {
      definition: { ...base, id: "mail.outbox.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.mailbox", target: "mailbox" }], description: "Read the state of a send queued by the caller in this mailbox, with its final recipient outcomes or a worker failure.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "send"], properties: { mailbox: mailboxField, send: writing.send } },
        output: { type: "object", required: ["state"], properties: { state: { type: "string" }, outcome: outcomeSchema, uncertain: { type: "boolean" }, error: { type: "string" } } } },
      run: (input: Input, context: ExecutionContext) => mail.heldStatus(context, String(input.mailbox), String(input.send)),
    },
    {
      definition: { ...base, id: "mail.undo.preference.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "workspace.setting" }], description: "Read your personal Undo Send preference, organization default, effective seconds and version.",
        input: empty, output: undoPreferenceView },
      resources: undoPreferenceResource,
      run: (_input, context) => mail.undoPreference.get(context),
    },
    {
      definition: { ...base, id: "mail.undo.preference.update", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
        acts: [{ act: "change", resource: "workspace.setting" }], description: "Change your Undo Send interval for future submissions. Choose null to follow the organization.",
        input: { type: "object", additionalProperties: false, required: ["seconds", "expectedVersion", "expectedWorkspace", "expectedMember"],
          properties: { expectedWorkspace: { type: "string", minLength: 1 }, expectedMember: { type: "string", minLength: 1 }, seconds: personalUndoSeconds, expectedVersion: { type: "integer", minimum: 0 } } }, output: undoPreferenceView },
      resources: undoPreferenceResource,
      run: (input, context) => mail.undoPreference.update(context, input.seconds as MailUndoSeconds | null, Number(input.expectedVersion), String(input.expectedWorkspace), String(input.expectedMember)),
    },
    // E2: drafts kept at the provider, folders and labels with their counts, archive and the Trash, new mail.
    {
      definition: {
        ...writingQuery, id: "mail.draft.suggest",
        description: "Proposes plain-text email wording from the writer's instructions alone for a mailbox they may send as. It does not read messages, change a draft or send mail. Review the answer before applying it.",
        input: { type: "object", required: ["mailbox", "prompt"], additionalProperties: false, properties: {
          mailbox: mailboxField, prompt: { type: "string", minLength: 1, maxLength: MAIL_WRITING_PROMPT_LIMIT, description: "The instructions to send to the organization's writing model." },
        } },
      },
      ...writingAccess,
      run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => mail.suggestDraft(context, { mailbox: String(input.mailbox), prompt: String(input.prompt) }, signal),
    },
    {
      definition: {
        ...writingQuery, id: "mail.draft.proofread",
        description: "Suggests corrections to the complete plain-text body supplied by its writer for a mailbox they may send as. Review the result before editing the draft. No message is fetched, saved or sent.",
        output: { ...writingQuery.output, required: [...writingQuery.output.required, "changes"], properties: { ...writingQuery.output.properties,
          changes: { type: "array", description: "Non-overlapping word edits in the original body, ordered by their half-open UTF-16 offsets.", items: {
            type: "object", required: ["start", "end", "replacement"], properties: { start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 0 }, replacement: { type: "string" } },
          } },
        } },
        input: { type: "object", required: ["mailbox", "body"], additionalProperties: false, properties: {
          mailbox: mailboxField, body: { type: "string", minLength: 1, maxLength: MAIL_PROOFREAD_BODY_LIMIT, description: "The complete current body to proofread, without separate headers or attachments." },
        } },
      },
      ...writingAccess,
      run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => mail.suggestDraft(context, { mailbox: String(input.mailbox), body: String(input.body) }, signal),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] }, id: "mail.draft.save",
        acts: [{ act: "write_draft", resource: "mail.draft", target: "draft", reaches: ["outside"] }],
        description: "Saves a draft into the Drafts of one of the caller's mailboxes they may send as, as Gmail does while a person writes (MAIL-023): a new one, or with draft one written again in its place, which goes. Recipients not yet whole addresses are left out; files given in base64 are added, and of the draft's own files those keep names stay (all when it names none). For a new draft, reply names the message it answers. Omitted to and subject default independently to the ordinary reply recipients and subject. Supplying an empty array or string leaves that field empty. Answers the draft with its new id, to name next time, and publishes mail.draft.changed. Refused with unsupported where the mailbox's provider keeps no drafts for the workspace.",
        input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: {
          mailbox: mailboxField, groupFrom: writing.groupFrom, draft: { ...draftField, description: "The draft to write again, as the last save answered it. Left out, a new draft is made." },
          to: addresses("The recipients so far."), cc: writing.cc, bcc: writing.bcc, subject: { type: "string", maxLength: 998, description: "The subject so far." }, text: writing.text, html: writing.html,
          attachments: writing.attachments, messages: writing.messages, keep: { type: "array", maxItems: 50, items: attachmentField, description: "Which of the draft's own files stay, by blobId. All of them when left out." },
          reply: { ...messageField, description: "For a new draft: the message it answers." },
        } },
        output: draftAnswer,
      },
      run: (input: Input, context: ExecutionContext) => mail.draftSave(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.draft.get",
        acts: [{ act: "read", resource: "mail.draft", target: "draft", reaches: ["outside"] }],
        description: "Opens a draft of one of the caller's mailboxes they may send as, to go on writing it: its recipients, subject, text, files and the message it answers. Refused with not_found for a message that is not a draft.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "draft"], properties: { mailbox: mailboxField, draft: draftField } },
        output: draftAnswer,
      },
      run: (input: Input, context: ExecutionContext) => mail.draftGet(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "external", idempotent: true, openWorld: true, requires: { scopes: ["write"] }, id: "mail.draft.send",
        acts: [{ act: "send_as", resource: "mail.mailbox", target: "mailbox", reaches: ["people", "outside"] }],
        description: "Sends a draft of one of the caller's mailboxes as it is, from that mailbox, with its files; a reply draft keeps its conversation. It then leaves the Drafts. Sent once (MAIL-021): give send, an id of the caller's, and the same id again after a timeout looks for the message before sending, so it never goes twice. Answers each recipient as the mail server took them, and publishes mail.message.sent and mail.draft.changed.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "draft"], properties: { undo: undoField, mailbox: mailboxField, draft: draftField, send: writing.send, groupFrom: writing.groupFrom } },
        output: heldOutcome,
      },
      confirmation: sending(mail, "mail.draft.send"),
      run: (input: Input, context: ExecutionContext) => input.undo === true ? mail.schedule(context, "mail.draft.send", input) : mail.draftSend(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] }, id: "mail.draft.discard",
        acts: [{ act: "delete", resource: "mail.draft", target: "draft", reaches: ["outside"] }],
        description: "Throws a draft of one of the caller's mailboxes away, as Gmail's Discard draft does: it is gone from the Drafts, not kept in the Trash. One gone already is not an error. Answers the draft's id, and publishes mail.draft.changed.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "draft"], properties: { mailbox: mailboxField, draft: draftField } },
        output: { type: "object", required: ["mailbox", "draft", "discarded"], properties: { mailbox: { type: "string" }, draft: { type: "string" }, discarded: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.draftDiscard(context, input as never),
    },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.folder.list",
        acts: [{ act: "read", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
        description: "Lists the folders of one of the caller's mailboxes they may read (inbox, sent, drafts, trash) with how many messages each holds and how many are unread, and its labels with theirs, as Gmail's navigation shows them. Refused with unsupported where the mailbox's provider does not count.",
        input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: { mailbox: mailboxField } },
        output: { type: "object", required: ["mailbox", "folders", "labels"], properties: {
          mailbox: { type: "string" },
          folders: { type: "array", items: { type: "object", required: ["folder", "total", "unread"], properties: {
            folder: { type: "string", enum: [...mailFolders] }, total: { type: "integer", description: "How many messages it holds." }, unread: { type: "integer", description: "How many of them are unread." },
          } } },
          labels: { type: "array", items: labelSchema },
        } },
      },
      run: (input: Input, context: ExecutionContext) => mail.folders(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] }, id: "mail.label.create",
        acts: [{ act: "create", resource: "mail.label", reaches: ["outside"], undo: "mail.label.delete" }],
        description: "Makes a label in one of the caller's mailboxes, as Gmail's Create new label does: a name messages carry beside their folder, any number per message. A label or folder of the same name there already is a conflict. Answers the label, and publishes mail.label.changed. Refused with unsupported where the provider has no labels, such as an IMAP server.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "name"], properties: { mailbox: mailboxField, name: labelName } },
        output: { type: "object", required: ["mailbox", "label"], properties: { mailbox: { type: "string" }, label: labelSchema } },
      },
      run: (input: Input, context: ExecutionContext) => mail.labelCreate(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.label.rename",
        acts: [{ act: "edit", resource: "mail.label", target: "label", reaches: ["outside"] }],
        description: "Renames a label of one of the caller's mailboxes; its messages keep it. Answers the label, and publishes mail.label.changed.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "label", "name"], properties: { mailbox: mailboxField, label: labelField, name: labelName } },
        output: { type: "object", required: ["mailbox", "label"], properties: { mailbox: { type: "string" }, label: labelSchema } },
      },
      run: (input: Input, context: ExecutionContext) => mail.labelRename(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "destructive", idempotent: false, requires: { scopes: ["write"] }, id: "mail.label.delete",
        acts: [{ act: "delete", resource: "mail.label", target: "label", reaches: ["outside"] }],
        description: "Deletes a label of one of the caller's mailboxes, as Gmail's Remove label does: its messages lose it and stay in All Mail, none is deleted. Answers the label's id, and publishes mail.label.changed.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "label"], properties: { mailbox: mailboxField, label: labelField } },
        output: { type: "object", required: ["mailbox", "label", "deleted"], properties: { mailbox: { type: "string" }, label: { type: "string" }, deleted: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.labelDelete(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.message.label",
        acts: [{ act: "edit", resource: "mail.message", reaches: ["outside"] }],
        description: "Puts labels on messages of one of the caller's mailboxes and takes others off, in one step, as Gmail's Labels menu does. A message keeps its folder; one archived with no label left stays in All Mail. Answers what changed, and publishes mail.message.labeled.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "messages"], properties: {
          mailbox: mailboxField, messages: messagesField,
          add: { type: "array", maxItems: 50, items: labelField, description: "The labels to put on." }, remove: { type: "array", maxItems: 50, items: labelField, description: "The labels to take off." },
        } },
        output: { type: "object", required: ["mailbox", "messages", "add", "remove"], properties: {
          mailbox: { type: "string" }, messages: { type: "array", items: { type: "string" } }, add: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } },
        } },
      },
      run: (input: Input, context: ExecutionContext) => mail.label(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.message.move",
        acts: [{ act: "move", resource: "mail.message", reaches: ["outside"] }],
        description: "Archives messages of one of the caller's mailboxes, deletes them to the Trash, or moves them back to the inbox, as Gmail's Archive, Delete and Move to Inbox do: archive takes them out of the inbox and keeps them in All Mail with their labels; trash puts them in the Trash, from which inbox restores them; nothing is deleted for good. Answers what moved, and publishes mail.message.moved.",
        input: { type: "object", additionalProperties: false, required: ["mailbox", "messages", "to"], properties: {
          mailbox: mailboxField, messages: messagesField,
          to: { type: "string", enum: [...mailMoves], description: "archive, trash, or inbox (which also restores from the Trash)." },
        } },
        output: { type: "object", required: ["mailbox", "messages", "to"], properties: { mailbox: { type: "string" }, messages: { type: "array", items: { type: "string" } }, to: { type: "string", enum: [...mailMoves] } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.move(context, input as never),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["read"] }, id: "mail.mailbox.watch",
        acts: [{ act: "follow", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
        description: "Keeps the inbox of one of the caller's mailboxes watched for new mail for the next five minutes: the workspace listens for JMAP state events or IMAP IDLE when offered or checks periodically, and publishes mail.message.arrived for new messages, which the live channel brings to an open Web Mail and subscriptions to programs. Call it again before it ends to go on watching. Answers until when, in milliseconds since 1970, and the fallback polling interval.",
        input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: { mailbox: mailboxField } },
        output: { type: "object", required: ["mailbox", "until", "every"], properties: { mailbox: { type: "string" }, until: { type: "integer" }, every: { type: "integer", description: "Seconds between fallback polls." } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.watch(context, input as never),
    },
    { definition: signatureCapabilities.get, run: (input, context) => mail.signatureGet(context, input.mailbox as string) },
    { definition: signatureCapabilities.update, run: (input, context) => mail.signatureUpdate(context, input as unknown as SignatureUpdate) },
    { definition: vacationCapabilities.get, run: (input, context) => mail.vacationGet(context, input.mailbox as string) },
    { definition: vacationCapabilities.update, run: (input, context) => mail.vacationUpdate(context, input as unknown as VacationUpdate) },
    {
      definition: {
        ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "mail.shared.list",
        acts: [{ act: "read", resource: "mail.mailbox" }],
        description: "Lists the shared mailboxes the caller manages, each with its members and what each may do: read its mail, send as its address, manage its members. The organization's administrators see every one.",
        input: { type: "object", additionalProperties: false, properties: {
          summary: { type: "boolean" }, address: { type: "string" },
          offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 },
          memberOffset: { type: "integer", minimum: 0 }, memberLimit: { type: "integer", minimum: 1, maximum: 100 },
        } }, output: { type: "object", required: ["shared"], properties: { shared: { type: "array", items: sharedSchema } } },
      },
      run: async (input: Input, context: ExecutionContext) => ({ shared: await mail.sharedList(context, input) }),
    },
    {
      definition: {
        ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "mail.shared.member.set",
        acts: [{ act: "manage_access", resource: "mail.mailbox", target: "mailbox", reaches: ["people", "outside"] }],
        description: "Sets what one person may do in a shared mailbox the caller manages: read its mail, send as its address, manage its members, each apart (MAIL-024). All three false takes them away: they no longer see it or send as it. A member reaches the mailbox through a mailbox of their own on the mail server, which the server is told of. Answers the shared mailbox with its members, and publishes mail.shared.member.changed.",
        input: {
          type: "object", additionalProperties: false, required: ["mailbox", "user", "read", "sendAs", "manage"],
          properties: {
            mailbox: mailboxField, user: { type: "string", minLength: 1, maxLength: 128, description: "The person's id in the organization." },
            read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" },
            createOnly: { type: "boolean", description: "Refuse to change an existing member's rights when adding a new member." },
          },
        },
        output: sharedSchema,
      },
      run: (input: Input, context: ExecutionContext) => mail.sharedMemberSet(context, input as never),
    },
    administrative({
      id: "mail.admin.overview.get", kind: "query", effect: "none", idempotent: true, audited: true,
      acts: [{ act: "read", resource: "workspace.module", reaches: ["outside"] }],
      description: "For the organization's administrators: how its mail stands, as Admin › Apps › Mail shows it: the mode, whether the instance answers, its address (never its credentials), its domains and how many accounts it holds, the local test's mailboxes, and the command that sets the local test up.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          view: { type: "string", enum: ["summary", "mailboxes", "external", "migration"] },
          query: { type: "string", maxLength: 200 }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
      output: {
        type: "object", required: ["selfHosted", "mode", "configured", "ready", "abilities", "domains", "accounts", "testMailboxes", "testCommand"],
        properties: {
          ...statusProperties, moreAccounts: { type: "boolean" }, address: { type: "string", description: "Where the workspace's server reaches the instance." },
          domains: { type: "array", items: { type: "string" } }, accounts: { type: "integer", description: "How many people's accounts the instance holds." },
          testMailboxes: { type: "array", items: { type: "object", required: ["address", "name"], properties: { address: { type: "string" }, name: { type: "string" } } } },
          testCommand: { type: "string", description: "The command, run on the workspace's machine, that sets the local test up or repairs it." },
          connected: { type: "object", description: "The mailboxes people connect themselves: the redirect URI to register with the organization's applications at Google and Microsoft, whether each provider is allowed and its application set, the IMAP servers allowed, and who connected which mailbox and whether it works. Never a credential.", properties: {
            redirectUri: { type: "string" }, providers: { type: "array", items: { type: "object", properties: { provider: { type: "string" }, available: { type: "boolean" }, reason: { type: "string" }, application: { type: "boolean" } } } },
            imapServers: { type: "array", items: { type: "string" } },
            accounts: { type: "array", items: { type: "object", properties: { user: { type: "string" }, name: { type: "string" }, address: { type: "string" }, provider: { type: "string" }, state: { type: "string" } } } },
          } },
          serviceSenders: { type: "array", items: { type: "object", required: ["serviceAccount", "name", "address"], properties: { serviceAccount: { type: "string" }, name: { type: "string" }, address: { type: "string" } } } },
          bindings: { type: "array", description: "Who has which mailbox on the instance.", items: { type: "object", required: ["user", "name", "address"], properties: { user: { type: "string" }, name: { type: "string" }, address: { type: "string" }, retained: { type: "boolean" }, active: { type: "boolean" } } } },
          verifiedDomains: { type: "array", description: "Verification status of each domain held by the mail server.", items: { type: "object", required: ["domain", "verified", "onMailServer"], properties: { domain: { type: "string" }, verified: { type: "boolean" }, onMailServer: { type: "boolean" } } } },
        },
      },
    }, (input, context) => mail.overview(context, input)),
    administrative({
      id: "mail.admin.connection.test", kind: "command", effect: "external", idempotent: false, openWorld: true,
      acts: [{ act: "test_connection", resource: "mail.server", reaches: ["people", "outside"] }],
      description: "For the organization's administrators: tests the organization's mail instance now. It signs in and reads the domains; in test mode it also sends a message from Alice to Bob, waits for it in Bob's inbox, and checks that mail outside the demonstration domain is refused. Answers each check with how it went, and publishes mail.connection.tested.",
      input: empty,
      output: {
        type: "object", required: ["ok", "mode", "checks"],
        properties: {
          ok: { type: "boolean" }, mode: { type: "string", enum: [...mailModes] },
          checks: { type: "array", items: { type: "object", required: ["step", "ok"], properties: {
            step: { type: "string", enum: ["session", "domains", "send", "receive", "outside"] }, ok: { type: "boolean" }, detail: { type: "string" },
          } } },
        },
      },
    }, (_input, context) => mail.testConnection(context)),
    administrative({
      id: "mail.admin.delivery.search", kind: "query", effect: "none", idempotent: true, audited: true,
      acts: [{ act: "read", resource: "mail.delivery", reaches: ["outside"] }],
      description: "For the organization's administrators: finds mail sent from the organization's mail server by sender, recipient, time or Message-ID, together, newest first, with each recipient's delivery: queued, retrying, delivered to a local mailbox, accepted by the receiving server or bounced, with the server's answer and the times (MAIL-030). Records hold no subject, text or file and are kept as long as mail.delivery.retentionDays says. The search itself is audited.",
      input: { type: "object", additionalProperties: false, properties: {
        from: { type: "string", maxLength: 320, description: "Part of the sending mailbox's address." }, recipient: { type: "string", maxLength: 320, description: "Part of a recipient's address." },
        messageId: { type: "string", maxLength: 998, description: "The Message-ID, with or without its angle brackets." },
        after: { type: "integer", description: "Sent at or after this time, in milliseconds since 1970." }, before: { type: "integer", description: "Sent before this time." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "How many sends to answer, 50 when left out." },
      } },
      output: { type: "object", required: ["sends", "keptDays"], properties: { sends: { type: "array", items: deliverySchema }, keptDays: { type: "integer", description: "How many days the records are kept." } } },
    }, (input, context) => mail.deliverySearch(context, input as never)),
    administrative({
      id: "mail.shared.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "mail.mailbox", reaches: ["outside"] }],
      description: "For the organization's administrators: makes a shared mailbox such as support@ in one of the mail server's domains, with a name for the menu of mailboxes (MAIL-024). Nobody is a member yet: mail.shared.member.set adds them. Answers the shared mailbox, and publishes mail.shared.created.",
      input: { type: "object", additionalProperties: false, required: ["address"], properties: { address, name: { type: "string", maxLength: 200, description: "Its name in the menu of mailboxes; the address's first part when left out." } } },
      output: sharedSchema,
    }, (input, context) => mail.sharedCreate(context, input as never)),
    administrative({
      id: "mail.shared.remove", kind: "command", effect: "destructive", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "disconnect", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
      description: "For the organization's administrators: removes a shared mailbox from the workspace. Its members lose it at once, in Web Mail and at the mail server; its mail stays on the mail server for its administrators. Publishes mail.shared.removed.",
      input: { type: "object", additionalProperties: false, required: ["mailbox"], properties: { mailbox: { ...address, description: "The shared mailbox's address." } } },
      output: { type: "object", required: ["address", "removed"], properties: { address: { type: "string" }, removed: { type: "boolean" } } },
    }, (input, context) => mail.sharedRemove(context, input as never)),
    administrative({
      id: "mail.admin.mailbox.retain", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "manage_access", resource: "mail.binding", target: "address", reaches: ["people", "outside"] }],
      description: "For organization administrators. Give an active successor read-only access to a suspended leaver's original organization mailbox. First disable direct authentication and mark the original mailbox as retained. The operator handles existing protocol sessions and the receiving policy separately. Publishes mail.mailbox.retained.",
      input: { type: "object", additionalProperties: false, required: ["former", "successor", "address", "via"], properties: {
        former: { type: "string", minLength: 1, maxLength: 128 }, successor: { type: "string", minLength: 1, maxLength: 128 }, address,
        via: { ...address, description: "The active successor's own organization mailbox." },
      } },
      output: { type: "object", required: ["former", "successor", "address", "via", "account", "readOnly", "sessionDrain"], properties: {
        former: { type: "string" }, successor: { type: "string" }, address, via: address, account: { type: "string" },
        readOnly: { type: "boolean" }, sessionDrain: { type: "string", enum: ["operator"] },
      } },
    }, (input, context) => mail.retain(context, input as never)),
    administrative({
      id: "mail.admin.binding.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "manage_access", resource: "mail.binding", reaches: ["people", "outside"] }],
      description: "Give an existing organization mailbox to a person (user) or reserve an unassigned dedicated address for a service account (serviceAccount). Supply exactly one. Only a signed-in organization administrator assigns a service sender. The service can send new mail only through a human-approved organization workflow. Set bound to false to revoke.",
      input: { type: "object", additionalProperties: false, required: ["address", "bound"], properties: {
        user: { type: "string", minLength: 1, maxLength: 128 }, serviceAccount: { type: "string", minLength: 1, maxLength: 128 }, address, bound: { type: "boolean" },
      } },
      output: { type: "object", required: ["address", "bound"], properties: { user: { type: "string" }, serviceAccount: { type: "string" }, address: { type: "string" }, bound: { type: "boolean" } } },
    }, (input, context) => {
      if (Boolean(input.user) === Boolean(input.serviceAccount)) throw new WorkspaceError("invalid_input", "Choose exactly one person or service account.");
      return input.serviceAccount ? mail.bindSender(context, input as never) : mail.bind(context, input as never);
    }),

    // --- BP22: Mail core on the native mail engine (aliases, POP/IMAP policy, spam/virus, org rules, gateway, legal sig, sender block, bulk send, domain provisioning) ---
    {
      definition: {
        ...base, id: "mail.alias.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.mailbox" }],
        description: "Lists email alias addresses configured for a mailbox the caller may read, or all aliases in the organization for administrators. Returns each alias address with its target mailbox.",
        input: { type: "object", additionalProperties: false, properties: { mailbox: { ...address, description: "Optional primary mailbox address to filter aliases for." } } },
        output: {
          type: "object", required: ["aliases"],
          properties: { aliases: { type: "array", items: { type: "object", required: ["alias", "mailbox", "createdBy", "createdAt"], properties: { alias: { type: "string" }, mailbox: { type: "string" }, createdBy: { type: "string" }, createdAt: { type: "integer" } } } } },
        },
      },
      run: (input: Input, context: ExecutionContext) => mail.aliasList(context, input as never),
    },
    administrative({
      id: "mail.alias.add", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
      description: "For organization administrators: adds an alias email address pointing to an existing primary organization mailbox on a held domain, updates delivery routing, and publishes mail.alias.added.",
      input: {
        type: "object", additionalProperties: false, required: ["alias", "mailbox"],
        properties: { alias: { ...address, description: "The alias email address to create." }, mailbox: { ...address, description: "The primary organization mailbox address that receives mail sent to the alias." } },
      },
      output: { type: "object", required: ["alias"], properties: { alias: { type: "object", required: ["alias", "mailbox", "createdBy", "createdAt"], properties: { alias: { type: "string" }, mailbox: { type: "string" }, createdBy: { type: "string" }, createdAt: { type: "integer" } } } } },
    }, (input, context) => mail.aliasAdd(context, input as never)),
    administrative({
      id: "mail.alias.remove", kind: "command", effect: "destructive", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: "mail.mailbox", reaches: ["outside"] }],
      description: "For organization administrators: removes an email alias address from its primary organization mailbox, updates delivery routing, and publishes mail.alias.removed.",
      input: { type: "object", additionalProperties: false, required: ["alias"], properties: { alias: { ...address, description: "The alias email address to remove." } } },
      output: { type: "object", required: ["alias", "mailbox", "removed"], properties: { alias: { type: "string" }, mailbox: { type: "string" }, removed: { type: "boolean" } } },
    }, (input, context) => mail.aliasRemove(context, input as never)),
    {
      definition: {
        ...base, id: "mail.access.policy.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.server" }],
        description: "Reads the organization's external POP and IMAP client access policy along with host, port, TLS, and app-password connection guidance for the caller's mailbox. With enforce true and protocol imap or pop, refuses when disabled.",
        input: {
          type: "object", additionalProperties: false,
          properties: {
            mailbox: { ...address, description: "Optional mailbox address to populate connection username for." },
            protocol: { type: "string", enum: ["imap", "pop"], description: "Optional protocol to check access for." },
            enforce: { type: "boolean", description: "When true with protocol, throws forbidden if the administrator disabled that protocol." },
          },
        },
        output: {
          type: "object", required: ["imapEnabled", "popEnabled", "imap", "pop", "smtp"],
          properties: {
            imapEnabled: { type: "boolean" }, popEnabled: { type: "boolean" },
            imap: { type: "object", required: ["enabled", "port", "security", "guidance"], properties: { enabled: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, username: { type: "string" }, guidance: { type: "string" }, reason: { type: "string" } } },
            pop: { type: "object", required: ["enabled", "port", "security", "guidance"], properties: { enabled: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, username: { type: "string" }, guidance: { type: "string" }, reason: { type: "string" } } },
            smtp: { type: "object", required: ["port", "security"], properties: { host: { type: "string" }, port: { type: "integer" }, security: { type: "string" } } },
          },
        },
      },
      run: (input: Input, context: ExecutionContext) => mail.accessPolicyGet(context, input as never),
    },
    administrative({
      id: "mail.external.get", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "mail.server" }],
      description: "Review external mail rules. Read address with the exact email for groupId, version, rules, sources and member permissions. Read user for individual identities or organization for the directory.",
      input: { type: "object", additionalProperties: false, required: ["scope"], properties: {
        ...policyTarget, id: { ...policyTarget.id, description: "For address, use the exact group email or group ID. Otherwise use a target ID. Omit for organization." },
      } },
      output: policyView,
    }, (input, context) => mail.external.inspect(context, input as never)),
    administrative({
      id: "mail.external.set", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "mail.server" }],
      description: "Replace local external mail rules after confirmation. Copy own, edit only requested fields and include the current version. For address include groupId as id, expectedAddress and complete options including active.",
      input: {
        type: "object", required: ["scope", "version"], additionalProperties: false,
        properties: {
          ...policyTarget, version: { type: "string", maxLength: 128 },
          expectedAddress: { type: "string", minLength: 1, maxLength: 254, description: "For address, repeat the reviewed email to detect a rename. Use groupId as id." },
          expectedReview: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Address review hash. The private assistant supplies this automatically." },
          overrideOutbound: { type: "boolean", enum: [true], description: "Address only. Set with outbound only when explicitly asked to create or change a local outbound rule. A sendAs role never implies this." },
          stageOnly: { type: "boolean", enum: [true], description: "Only for a new address explicitly requested to stay paused after saving. A preview is not staging." },
          inbound: { type: "string", enum: [...externalMailModes] },
          outbound: { type: "boolean", description: "To preserve outbound, copy own.outbound exactly (true OR false). Omit only if absent from own. Never copy effective.outbound." },
          inheritOutbound: { type: "boolean", enum: [true], description: "Address only. Use instead of outbound only when asked to remove an existing outbound override." },
          domains: { type: "array", maxItems: mailDomainLimit, items: { type: "string", maxLength: 253 } },
          options: { type: "object", additionalProperties: false, required: ["sendAs", "reply"], properties: {
            active: { type: "boolean", description: "Always include the intended address state, even if unchanged." },
            sendAs: { type: "string", enum: [...groupMailSenders] },
            reply: { type: "string", enum: [...groupReplyModes], description: "Use group for replies back to the group mailbox. Sender follows the original From address, which may be a person." },
            replyAddress: { type: "string", maxLength: 254 },
          } },
        },
      },
      output: policyView,
    }, (input, context) => mail.external.change(context, input as never)),
    {
      definition: {
        ...base, id: "mail.group.identities", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.account" }],
        description: "List the group email addresses the signed-in member may send from and whether each may reach external recipients.",
        input: empty,
        output: { type: "object", required: ["identities"], properties: { identities: { type: "array", items: {
          type: "object", required: ["id", "address", "name", "outbound"], properties: {
            id: { type: "string" }, address: { type: "string" }, name: { type: "string" }, outbound: { type: "boolean" },
            authority: { type: "string", enum: ["managers", "members"] }, groupOutbound: { type: "boolean" },
          },
        } } } },
      },
      run: async (_input: Input, context: ExecutionContext) => ({
        identities: context.actor.kind === "person" && context.role !== "guest" ? await mail.external.identities(context.workspace, context.actor.id) : [],
      }),
    },
    administrative({
      id: "mail.access.policy.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "mail.server" }],
      description: "For organization administrators: enables or disables external IMAP and POP client access for the organization's mailboxes (mail.imapEnabled and mail.popEnabled) and publishes mail.access.policy.changed.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          imapEnabled: { type: "boolean", description: "Whether external IMAP clients are allowed." },
          popEnabled: { type: "boolean", description: "Whether external POP3 clients are allowed." },
        },
      },
      output: {
        type: "object", required: ["imapEnabled", "popEnabled", "imap", "pop", "smtp"],
        properties: {
          imapEnabled: { type: "boolean" }, popEnabled: { type: "boolean" },
          imap: { type: "object", properties: { enabled: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, guidance: { type: "string" } } },
          pop: { type: "object", properties: { enabled: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, guidance: { type: "string" } } },
          smtp: { type: "object", properties: { host: { type: "string" }, port: { type: "integer" }, security: { type: "string" } } },
        },
      },
    }, (input, context) => mail.accessPolicySet(context, input as never)),
    {
      definition: {
        ...base, id: "mail.app.password.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.account" }],
        description: "Lists the signed-in caller's active application-specific passwords for external IMAP, POP, and SMTP clients, including display label, non-secret prefix, creation time, and last-used time.",
        input: empty,
        output: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "name", "prefix", "createdAt"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              prefix: { type: "string" },
              createdAt: { type: "integer" },
              lastUsedAt: { type: "integer" },
            },
          },
        },
      },
      run: (_input: Input, context: ExecutionContext) => mail.appPasswordList(context),
    },
    {
      definition: {
        ...base, id: "mail.app.password.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
        channels: ["http", "cli"],
        leftOut: {
          mcp: "Application passwords grant direct external IMAP and SMTP credentials, so only an interactive person creates them.",
          automation: "Application passwords grant direct external IMAP and SMTP credentials, so automated flows cannot mint them.",
        },
        acts: [{ act: "create", resource: "mail.account" }],
        description: "Generates a new per-user application-specific password for external IMAP, POP, or SMTP clients and returns the plaintext secret once. Fails when external IMAP and POP access are disabled.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 80, description: "Display label for the external mail client or device." },
          },
        },
        output: {
          type: "object",
          required: ["appPassword", "secret"],
          properties: {
            appPassword: {
              type: "object",
              required: ["id", "name", "prefix", "createdAt"],
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                prefix: { type: "string" },
                createdAt: { type: "integer" },
              },
            },
            secret: { type: "string" },
          },
        },
      },
      run: (input: Input, context: ExecutionContext) => mail.appPasswordCreate(context, input as { name: string }),
    },
    {
      definition: {
        ...base, id: "mail.app.password.revoke", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
        acts: [{ act: "disconnect", resource: "mail.account" }],
        description: "Revokes one of the signed-in caller's application-specific passwords by ID so external IMAP, POP, or SMTP clients presenting it can no longer sign in.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: { type: "string", minLength: 1, maxLength: 128, description: "The application password ID to revoke." },
          },
        },
        output: {
          type: "object",
          required: ["id", "revoked"],
          properties: {
            id: { type: "string" },
            revoked: { type: "boolean" },
          },
        },
      },
      run: (input: Input, context: ExecutionContext) => mail.appPasswordRevoke(context, input as { id: string }),
    },
    {
      definition: {
        ...base, id: "mail.security.policy.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.server" }],
        description: "Reads the organization's mail security policy: spam filtering threshold and action, malware and executable attachment blocking, outbound (25 MB default) and inbound (50 MB default) attachment limits, and mandatory legal signature.",
        input: empty,
        output: {
          type: "object", required: ["spamFilterEnabled", "spamThreshold", "spamAction", "virusScanEnabled", "blockExecutableAttachments", "maxOutboundAttachmentBytes", "maxInboundAttachmentBytes", "legalSignature"],
          properties: {
            spamFilterEnabled: { type: "boolean" }, spamThreshold: { type: "integer" }, spamAction: { type: "string", enum: [...mailSpamActions] },
            virusScanEnabled: { type: "boolean" }, blockExecutableAttachments: { type: "boolean" },
            maxOutboundAttachmentBytes: { type: "integer" }, maxInboundAttachmentBytes: { type: "integer" }, legalSignature: { type: "string" },
          },
        },
      },
      run: (_input: Input, context: ExecutionContext) => mail.securityPolicyGet(context),
    },
    administrative({
      id: "mail.security.policy.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "mail.server" }],
      description: "For organization administrators: updates mail spam filtering, malware/executable attachment blocking, outbound/inbound attachment byte limits, and mandatory outgoing legal signature, publishing mail.security.policy.changed.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          spamFilterEnabled: { type: "boolean", description: "Enable or disable spam filtering." },
          spamThreshold: { type: "integer", minimum: 1, maximum: 20, description: "Spam score threshold (1-20)." },
          spamAction: { type: "string", enum: [...mailSpamActions], description: "Action for spam: spam, quarantine, or reject." },
          virusScanEnabled: { type: "boolean", description: "Enable or disable malware/EICAR blocking." },
          blockExecutableAttachments: { type: "boolean", description: "Block executable attachment extensions." },
          maxOutboundAttachmentBytes: { type: "integer", minimum: 1024 * 1024, maximum: 50 * 1024 * 1024, description: "Maximum outbound attachment bytes (default 25 MB)." },
          maxInboundAttachmentBytes: { type: "integer", minimum: 1024 * 1024, maximum: 100 * 1024 * 1024, description: "Maximum inbound attachment bytes (default 50 MB)." },
          legalSignature: { type: "string", maxLength: 4000, description: "Mandatory legal footer appended automatically to every outgoing email; empty string clears it." },
        },
      },
      output: {
        type: "object", required: ["spamFilterEnabled", "spamThreshold", "spamAction", "virusScanEnabled", "blockExecutableAttachments", "maxOutboundAttachmentBytes", "maxInboundAttachmentBytes", "legalSignature"],
        properties: {
          spamFilterEnabled: { type: "boolean" }, spamThreshold: { type: "integer" }, spamAction: { type: "string", enum: [...mailSpamActions] },
          virusScanEnabled: { type: "boolean" }, blockExecutableAttachments: { type: "boolean" },
          maxOutboundAttachmentBytes: { type: "integer" }, maxInboundAttachmentBytes: { type: "integer" }, legalSignature: { type: "string" },
        },
      },
    }, (input, context) => mail.securityPolicySet(context, input as never)),
    administrative({
      id: "mail.org.rule.list", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "mail.server" }],
      description: "For organization administrators: lists all organization-wide mail filtering rules ordered by priority, including each rule's direction, matching conditions, and action.",
      input: empty,
      output: {
        type: "object", required: ["rules"],
        properties: { rules: { type: "array", items: { type: "object", required: ["id", "name", "direction", "enabled", "priority", "conditions", "action", "createdBy", "createdAt", "updatedAt"], properties: {
          id: { type: "string" }, name: { type: "string" }, direction: { type: "string", enum: [...mailRuleDirections] }, enabled: { type: "boolean" }, priority: { type: "integer" },
          conditions: { type: "object", properties: { sender: { type: "string" }, senderDomain: { type: "string" }, recipient: { type: "string" }, subjectContains: { type: "string" }, headerName: { type: "string" }, headerContains: { type: "string" }, hasAttachment: { type: "boolean" }, attachmentNameContains: { type: "string" } } },
          action: { type: "object", required: ["type"], properties: { type: { type: "string", enum: [...mailRuleActionTypes] }, reason: { type: "string" }, routeTo: { type: "string" }, tag: { type: "string" } } },
          createdBy: { type: "string" }, createdAt: { type: "integer" }, updatedAt: { type: "integer" },
        } } } },
      },
    }, (_input, context) => mail.orgRuleList(context)),
    administrative({
      id: "mail.org.rule.create", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "mail.server" }],
      description: "For organization administrators: creates an organization-wide mail filtering rule evaluated before delivery or send (matching sender, domain, recipient, subject, header, or attachment; action reject, quarantine, route, or tag) and publishes mail.org.rule.changed.",
      input: {
        type: "object", additionalProperties: false, required: ["name", "direction", "conditions", "action"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 200, description: "Rule name." },
          direction: { type: "string", enum: [...mailRuleDirections], description: "Whether the rule applies to inbound, outbound, or both." },
          enabled: { type: "boolean", description: "Whether the rule is active immediately (default true)." },
          priority: { type: "integer", minimum: 1, maximum: 10000, description: "Evaluation order; lower numbers run first (default 100)." },
          conditions: { type: "object", additionalProperties: false, description: "All given conditions must match.", properties: {
            sender: { type: "string", maxLength: 320 }, senderDomain: { type: "string", maxLength: 253 }, recipient: { type: "string", maxLength: 320 },
            subjectContains: { type: "string", maxLength: 200 }, headerName: { type: "string", maxLength: 100 }, headerContains: { type: "string", maxLength: 200 },
            hasAttachment: { type: "boolean" }, attachmentNameContains: { type: "string", maxLength: 200 },
          } },
          action: { type: "object", additionalProperties: false, required: ["type"], description: "Action taken when the rule matches.", properties: {
            type: { type: "string", enum: [...mailRuleActionTypes] }, reason: { type: "string", maxLength: 300 }, routeTo: { type: "string", maxLength: 320 }, tag: { type: "string", maxLength: 64 },
          } },
        },
      },
      output: { type: "object", required: ["rule"], properties: { rule: { type: "object", required: ["id", "name", "direction", "enabled", "priority", "conditions", "action"], properties: { id: { type: "string" }, name: { type: "string" }, direction: { type: "string" }, enabled: { type: "boolean" }, priority: { type: "integer" }, conditions: { type: "object" }, action: { type: "object" } } } } },
    }, (input, context) => mail.orgRuleCreate(context, input as never)),
    administrative({
      id: "mail.org.rule.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "mail.server" }],
      description: "For organization administrators: updates an existing organization mail filtering rule by ID (name, direction, enabled state, priority, conditions, or action) and publishes mail.org.rule.changed.",
      input: {
        type: "object", additionalProperties: false, required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128, description: "The filtering rule ID." },
          name: { type: "string", minLength: 1, maxLength: 200, description: "Updated rule name." },
          direction: { type: "string", enum: [...mailRuleDirections], description: "Updated rule direction." },
          enabled: { type: "boolean", description: "Enable or disable the rule." },
          priority: { type: "integer", minimum: 1, maximum: 10000, description: "Updated priority." },
          conditions: { type: "object", additionalProperties: false, description: "Updated matching conditions.", properties: {
            sender: { type: "string", maxLength: 320 }, senderDomain: { type: "string", maxLength: 253 }, recipient: { type: "string", maxLength: 320 },
            subjectContains: { type: "string", maxLength: 200 }, headerName: { type: "string", maxLength: 100 }, headerContains: { type: "string", maxLength: 200 },
            hasAttachment: { type: "boolean" }, attachmentNameContains: { type: "string", maxLength: 200 },
          } },
          action: { type: "object", additionalProperties: false, required: ["type"], description: "Updated rule action.", properties: {
            type: { type: "string", enum: [...mailRuleActionTypes] }, reason: { type: "string", maxLength: 300 }, routeTo: { type: "string", maxLength: 320 }, tag: { type: "string", maxLength: 64 },
          } },
        },
      },
      output: { type: "object", required: ["rule"], properties: { rule: { type: "object", required: ["id", "name", "direction", "enabled", "priority", "conditions", "action"], properties: { id: { type: "string" }, name: { type: "string" }, direction: { type: "string" }, enabled: { type: "boolean" }, priority: { type: "integer" }, conditions: { type: "object" }, action: { type: "object" } } } } },
    }, (input, context) => mail.orgRuleUpdate(context, input as never)),
    administrative({
      id: "mail.org.rule.delete", kind: "command", effect: "destructive", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: "mail.server" }],
      description: "For organization administrators: deletes an organization mail filtering rule by ID and publishes mail.org.rule.changed.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 128, description: "The filtering rule ID to delete." } } },
      output: { type: "object", required: ["id", "deleted"], properties: { id: { type: "string" }, deleted: { type: "boolean" } } },
    }, (input, context) => mail.orgRuleDelete(context, input as never)),
    administrative({
      id: "mail.gateway.get", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "mail.server" }],
      description: "For organization administrators: reads the organization-wide outgoing SMTP mail gateway configuration (host, port, security, user, optional sender address/name, whether a secret is set, and readiness). Never returns the password.",
      input: empty,
      output: {
        type: "object", required: ["enabled", "port", "security", "hasSecret", "ready"],
        properties: { enabled: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string", enum: [...mailSecurities] }, user: { type: "string" }, from: { type: "string" }, fromName: { type: "string" }, hasSecret: { type: "boolean" }, ready: { type: "boolean" }, reason: { type: "string" } },
      },
    }, (_input, context) => mail.gatewayGet(context)),
    administrative({
      id: "mail.gateway.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "mail.server" }],
      description: "For organization administrators: configures the organization-wide outgoing SMTP mail gateway (enabled, host, port, security, user, optional sender address/name, optional secret) and publishes mail.gateway.changed.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          enabled: { type: "boolean", description: "Enable or disable routing outgoing external mail through the gateway." },
          host: { type: "string", maxLength: 253, description: "Gateway SMTP host name." },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "Gateway SMTP port (587 STARTTLS, 465 TLS)." },
          security: { type: "string", enum: [...mailSecurities], description: "Transport security: starttls, tls, or none for loopback only." },
          user: { type: "string", maxLength: 320, description: "Optional SMTP username." },
          secret: { type: "string", maxLength: 500, description: "Optional SMTP password, kept sealed on the server." },
          from: { type: "string", maxLength: 320, description: "Optional verified sender email address (MAIL FROM / From) when relaying external mail." },
          fromName: { type: "string", maxLength: 160, description: "Optional display name paired with the gateway sender address." },
        },
      },
      output: {
        type: "object", required: ["enabled", "port", "security", "hasSecret", "ready"],
        properties: { enabled: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, user: { type: "string" }, from: { type: "string" }, fromName: { type: "string" }, hasSecret: { type: "boolean" }, ready: { type: "boolean" }, reason: { type: "string" } },
      },
    }, (input, context) => mail.gatewaySet(context, input as never)),
    administrative({
      id: "mail.gateway.test", kind: "command", effect: "external", idempotent: false, openWorld: true, requires: { scopes: ["write"] },
      acts: [{ act: "test_connection", resource: "mail.server", reaches: ["outside"] }],
      description: "For organization administrators: tests connectivity and optional SMTP authentication against the configured organization-wide outgoing mail gateway and reports the outcome.",
      input: empty,
      output: { type: "object", required: ["ok", "port", "security", "detail"], properties: { ok: { type: "boolean" }, host: { type: "string" }, port: { type: "integer" }, security: { type: "string" }, detail: { type: "string" } } },
    }, (_input, context) => mail.gatewayTest(context)),
    {
      definition: {
        ...base, id: "mail.sender.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.mailbox" }],
        description: "Lists the email addresses and @domains personally blocked by the signed-in caller, along with the target folder (spam or trash) used for incoming messages from each blocked sender.",
        input: empty,
        output: {
          type: "object", required: ["senders"],
          properties: { senders: { type: "array", items: { type: "object", required: ["sender", "action", "createdAt"], properties: { sender: { type: "string" }, action: { type: "string", enum: [...mailBlockedActions] }, createdAt: { type: "integer" } } } } },
        },
      },
      run: (_input: Input, context: ExecutionContext) => mail.senderList(context),
    },
    {
      definition: {
        ...base, id: "mail.sender.block", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: "mail.mailbox" }],
        description: "Adds a sender email address or @domain to the caller's personal blocked senders list so incoming messages from them are automatically routed to Spam or Trash. Optionally moves existing matching inbox messages.",
        input: {
          type: "object", additionalProperties: false, required: ["sender"],
          properties: {
            sender: { type: "string", minLength: 3, maxLength: 320, description: "Sender email address or @domain to block." },
            action: { type: "string", enum: [...mailBlockedActions], description: "Folder for blocked messages: spam (default) or trash." },
            mailbox: { ...address, description: "Optional mailbox address to immediately sweep existing inbox messages from this sender." },
          },
        },
        output: {
          type: "object", required: ["blocked", "moved"],
          properties: { blocked: { type: "object", required: ["sender", "action", "createdAt"], properties: { sender: { type: "string" }, action: { type: "string" }, createdAt: { type: "integer" } } }, moved: { type: "integer" } },
        },
      },
      run: (input: Input, context: ExecutionContext) => mail.senderBlock(context, input as never),
    },
    {
      definition: {
        ...base, id: "mail.sender.unblock", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: "mail.mailbox" }],
        description: "Removes a sender email address or @domain from the caller's personal blocked senders list so future messages from that sender arrive normally in the inbox.",
        input: { type: "object", additionalProperties: false, required: ["sender"], properties: { sender: { type: "string", minLength: 3, maxLength: 320, description: "Blocked sender address or @domain to unblock." } } },
        output: { type: "object", required: ["sender", "unblocked"], properties: { sender: { type: "string" }, unblocked: { type: "boolean" } } },
      },
      run: (input: Input, context: ExecutionContext) => mail.senderUnblock(context, input as never),
    },
    {
      definition: {
        ...base, id: "mail.bulk.send", kind: "command", effect: "external", idempotent: false, openWorld: true, requires: { scopes: ["write"] },
        acts: [{ act: "send_as", resource: "mail.mailbox", target: "mailbox", reaches: ["people", "outside"] }],
        description: "Sends a personalized bulk email (mail merge) from a mailbox the caller may send as. Renders {{field}} placeholders per recipient and delivers individual messages without exposing other recipients, enforcing all security policies and legal signatures.",
        input: {
          type: "object", additionalProperties: false, required: ["mailbox", "subject", "text", "recipients"],
          properties: {
            mailbox: mailboxField,
            send: { type: "string", minLength: 1, maxLength: 100, description: "Optional batch ID prefix for idempotency." },
            subject: { type: "string", maxLength: 998, description: "Subject template supporting {{field}} placeholders." },
            text: { type: "string", maxLength: 200_000, description: "Plain-text body template supporting {{field}} placeholders." },
            textSuffix: { type: "string", maxLength: 200_000, description: "Literal text appended after personalization, such as Drive file names and links." },
            recipients: {
              type: "array", minItems: 1, maxItems: 100, description: "Recipients and their per-recipient template fields.",
              items: {
                type: "object", additionalProperties: false, required: ["address"],
                properties: { address, fields: { type: "object", additionalProperties: { type: "string" }, description: "Key-value template fields such as name or company." } },
              },
            },
            draft: { ...writing.draft, description: "A draft in the sending mailbox from which to copy attachments. It remains available for another batch." },
            keep: writing.keep, messages: writing.messages,
            attachments: {
              type: "array", maxItems: 20, description: "Optional files attached to each personalized message.",
              items: { type: "object", additionalProperties: false, required: ["name", "content"], properties: { name: { type: "string", maxLength: 255 }, type: { type: "string", maxLength: 200 }, content: { type: "string" } } },
            },
          },
        },
        output: {
          type: "object", required: ["batchId", "mailbox", "total", "sent", "failed", "results"],
          properties: {
            batchId: { type: "string" }, mailbox: { type: "string" }, total: { type: "integer" }, sent: { type: "integer" }, failed: { type: "integer" },
            results: { type: "array", items: { type: "object", required: ["address", "subject", "status"], properties: { address: { type: "string" }, subject: { type: "string" }, status: { type: "string", enum: ["sent", "failed"] }, sendId: { type: "string" }, messageId: { type: "string" }, error: { type: "string" } } } },
          },
        },
      },
      run: (input: Input, context: ExecutionContext) => mail.bulkSend(context, input as never),
    },
    administrative({
      id: "mail.admin.mailbox.create", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "mail.mailbox", reaches: ["people", "outside"] }],
      description: "For organization administrators: provisions a domain-bound personal organization mailbox (optionally requiring the domain to be verified in the organization) and binds it to an organization member.",
      input: {
        type: "object", additionalProperties: false, required: ["user", "address"],
        properties: {
          user: { type: "string", minLength: 1, maxLength: 128, description: "The organization member's user ID." },
          address: { ...address, description: "The full company email address to provision on the mail server." },
          name: { type: "string", maxLength: 200, description: "Optional display name for the mailbox." },
          requireVerifiedDomain: { type: "boolean", description: "When true, refuses provisioning unless the domain is verified in this organization." },
        },
      },
      output: {
        type: "object", required: ["user", "address", "domain", "verifiedDomain", "bound"],
        properties: { user: { type: "string" }, address: { type: "string" }, domain: { type: "string" }, verifiedDomain: { type: "boolean" }, bound: { type: "boolean" } },
      },
    }, (input, context) => mail.mailboxCreate(context, input as never)),
    administrative({
      id: "mail.inbound.receive", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "mail.message", reaches: ["outside"] }],
      description: "For organization administrators and mail delivery hooks: evaluates an incoming message against the 50 MB inbound attachment limit, malware/EICAR scanner, spam scorer, organization inbound filtering rules, mailbox aliases, and personal sender blocking, then delivers to the target mailbox folder.",
      input: {
        type: "object", additionalProperties: false, required: ["from", "to", "subject", "text"],
        properties: {
          from: { ...address, description: "Sender email address." },
          to: { ...address, description: "Recipient email address (primary mailbox or alias)." },
          subject: { type: "string", maxLength: 998, description: "Message subject." },
          text: { type: "string", maxLength: 200_000, description: "Plain-text message body." },
          html: { type: "string", maxLength: 500_000, description: "Optional HTML message body." },
          headers: { type: "object", additionalProperties: { type: "string" }, description: "Optional incoming mail headers for rule and spam evaluation." },
          attachments: {
            type: "array", maxItems: 50, description: "Optional incoming attachments.",
            items: {
              type: "object", additionalProperties: false, required: ["name"],
              properties: { name: { type: "string", maxLength: 255 }, type: { type: "string", maxLength: 200 }, content: { type: "string" }, size: { type: "integer", minimum: 0 } },
            },
          },
        },
      },
        output: {
          type: "object", required: ["accepted", "mailbox", "spamScore", "matchedRules"],
          properties: {
            accepted: { type: "boolean" }, mailbox: { type: "string" }, resolvedFromAlias: { type: "string" },
            folder: { type: "string", enum: ["inbox", "spam", "trash"] }, id: { type: "string" }, messageId: { type: "string" },
            spamScore: { type: "number" }, matchedRules: { type: "array", items: { type: "string" } }, reason: { type: "string" },
          },
        },
      }, (input, context) => mail.inboundReceive(context, input as never)),
      ...bp23ImportCapabilities(importJobs, administrative),
      // BP24: Mail AI capabilities (MAI-001 to MAI-005).
      ...((ai ? [
        {
          definition: {
            ...base, kind: "query" as const, effect: "none" as const, idempotent: true, openWorld: true, requires: { scopes: ["write" as const] },
            id: "mail.ai.draft",
            acts: [{ act: "read" as const, resource: "mail.mailbox" as const, target: "mailbox" }, { act: "spend" as const, resource: "models.use" as const, reaches: ["outside" as const] }],
            description: "Drafts a new plain-text email or refines an existing draft body (formalize, elaborate, shorten, or polish) with optional tone and CRM recipient context for a mailbox the caller may send as. Never sends mail; returns proposed text for explicit human review.",
            input: {
              type: "object", additionalProperties: false, required: ["mailbox"],
              properties: {
                mailbox: mailboxField,
                action: { type: "string", enum: [...mailAiDraftActions], description: "Drafting or refinement action: draft (default), formalize, elaborate, shorten, or polish." },
                prompt: { type: "string", maxLength: MAIL_AI_INSTRUCTIONS_LIMIT, description: "Instructions describing what to write or how to refine the draft." },
                body: { type: "string", maxLength: MAIL_AI_BODY_LIMIT, description: "Existing plain-text draft body to refine when formalizing, elaborating, shortening, or polishing." },
                subject: { type: "string", maxLength: 998, description: "Optional current subject line for context." },
                tone: { type: "string", enum: [...mailAiTones], description: "Optional target tone: professional, friendly, concise, or direct." },
                recipients: addresses("Optional recipient addresses used for CRM lookup when includeCrmContext is true."),
                includeCrmContext: { type: "boolean", description: "When true, looks up CRM context for recipients through the workspace CRM connector." },
              },
            },
            output: {
              type: "object", required: ["text", "action", "crmUsed", "notices"],
              properties: {
                text: { type: "string" }, subject: { type: "string" }, action: { type: "string", enum: [...mailAiDraftActions] },
                tone: { type: "string", enum: [...mailAiTones] }, crmUsed: { type: "boolean" }, notices: { type: "array", items: { type: "string" } },
              },
            },
          },
          availability: ai.writingAvailable,
          resources: (input: Input, context: ExecutionContext) => ({
            targets: [
              { workspace: context.workspace, type: MAILBOX_RESOURCE, id: String(input.mailbox).trim().toLowerCase() },
              { workspace: context.workspace, type: "models.use", id: input.includeCrmContext ? MAIL_ASSISTANT_USE : MAIL_WRITING_USE },
            ],
            uses: [],
          }),
          run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => ai.draft(context, input as never, signal),
        },
        {
          definition: {
            ...base, kind: "command" as const, effect: "write" as const, idempotent: false, openWorld: true, requires: { scopes: ["write" as const] },
            id: "mail.ai.reply",
            acts: [
              { act: "read" as const, resource: "mail.mailbox" as const, target: "mailbox" },
              { act: "write_draft" as const, resource: "mail.draft" as const, when: "saveDraft", reaches: ["outside" as const] },
              { act: "spend" as const, resource: "models.use" as const, reaches: ["outside" as const] },
            ],
            description: "Generates context-sensitive reply suggestions and an editable reply draft for a readable email thread in a mailbox the caller may send as, optionally enriched with workspace CRM context and optionally saved into Drafts. Never sends mail without explicit user action.",
            input: {
              type: "object", additionalProperties: false, required: ["mailbox", "message"],
              properties: {
                mailbox: mailboxField,
                message: messageField,
                mode: { type: "string", enum: [...mailAiReplyModes], description: "Reply mode: suggest (default, 3 quick proposals), draft, formalize, elaborate, shorten, or polish." },
                instructions: { type: "string", maxLength: MAIL_AI_INSTRUCTIONS_LIMIT, description: "Optional instructions guiding the reply." },
                currentDraft: { type: "string", maxLength: MAIL_AI_BODY_LIMIT, description: "Optional existing reply draft to refine." },
                tone: { type: "string", enum: [...mailAiTones], description: "Optional target tone for the drafted reply." },
                includeCrmContext: { type: "boolean", description: "Include live workspace CRM context for thread participants when a CRM connector is configured (default true)." },
                saveDraft: { type: "boolean", description: "When true, saves the drafted reply into the mailbox Drafts folder without sending." },
              },
            },
            output: {
              type: "object", required: ["mailbox", "message", "subject", "to", "text", "suggestions", "crmUsed", "notices"],
              properties: {
                mailbox: { type: "string" }, message: { type: "string" }, subject: { type: "string" }, to: { type: "array", items: { type: "string" } },
                text: { type: "string" }, draftId: { type: "string" }, crmUsed: { type: "boolean" }, notices: { type: "array", items: { type: "string" } },
                suggestions: {
                  type: "array",
                  items: {
                    type: "object", required: ["label", "tone", "text"],
                    properties: { label: { type: "string" }, tone: { type: "string", enum: [...mailAiTones] }, text: { type: "string" } },
                  },
                },
              },
            },
          },
          availability: ai.assistantAvailable,
          resources: (input: Input, context: ExecutionContext) => ({
            targets: [
              { workspace: context.workspace, type: MAILBOX_RESOURCE, id: String(input.mailbox).trim().toLowerCase() },
              { workspace: context.workspace, type: "models.use", id: MAIL_ASSISTANT_USE },
            ],
            uses: [],
          }),
          run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => ai.reply(context, input as never, signal),
        },
        {
          definition: {
            ...base, kind: "query" as const, effect: "none" as const, idempotent: true, openWorld: true, requires: { scopes: ["read" as const] },
            id: "mail.ai.summarize",
            acts: [{ act: "read" as const, resource: "mail.mailbox" as const, target: "mailbox" }, { act: "spend" as const, resource: "models.use" as const, reaches: ["outside" as const] }],
            description: "Summarizes a readable email conversation on demand into a concise overview, bullet points, extracted action items, and key participants. Strictly scoped to threads the caller may read, rechecking access before and after calling the model.",
            input: {
              type: "object", additionalProperties: false, required: ["mailbox", "message"],
              properties: {
                mailbox: mailboxField,
                message: messageField,
                maxBullets: { type: "integer", minimum: 1, maximum: 8, description: "Maximum number of summary bullet points to return (default 5)." },
              },
            },
            output: {
              type: "object", required: ["mailbox", "threadId", "subject", "messageCount", "summary", "bullets", "actionItems", "keyParticipants", "notices"],
              properties: {
                mailbox: { type: "string" }, threadId: { type: "string" }, subject: { type: "string" }, messageCount: { type: "integer" },
                summary: { type: "string" }, bullets: { type: "array", items: { type: "string" } },
                actionItems: {
                  type: "array",
                  items: { type: "object", required: ["text"], properties: { text: { type: "string" }, owner: { type: "string" }, due: { type: "string" } } },
                },
                keyParticipants: { type: "array", items: { type: "string" } },
                notices: { type: "array", items: { type: "string" } },
              },
            },
          },
          availability: ai.assistantAvailable,
          resources: (input: Input, context: ExecutionContext) => ({
            targets: [
              { workspace: context.workspace, type: MAILBOX_RESOURCE, id: String(input.mailbox).trim().toLowerCase() },
              { workspace: context.workspace, type: "models.use", id: MAIL_ASSISTANT_USE },
            ],
            uses: [],
          }),
          run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => ai.summarize(context, input as never, signal),
        },
        {
          definition: {
            ...base, kind: "query" as const, effect: "none" as const, idempotent: true, openWorld: true, requires: { scopes: ["read" as const] },
            id: "mail.ai.ask",
            acts: [{ act: "read" as const, resource: "mail.mailbox" as const, target: "mailbox" }, { act: "spend" as const, resource: "models.use" as const, reaches: ["outside" as const] }],
            description: "Answers a question about an open email thread (when message is given) or across the caller's readable mailbox (when message is omitted), returning grounded message citations and optional workspace CRM context while strictly respecting mailbox ACLs and organization isolation.",
            input: {
              type: "object", additionalProperties: false, required: ["mailbox", "question"],
              properties: {
                mailbox: mailboxField,
                question: { type: "string", minLength: 1, maxLength: MAIL_AI_QUESTION_LIMIT, description: "Question to answer from the open thread or readable mailbox." },
                message: { ...messageField, description: "Optional open message ID to scope Q&A to that single thread; omit to search the readable mailbox." },
                includeCrmContext: { type: "boolean", description: "Include live workspace CRM context when a CRM connector is configured." },
              },
            },
            output: {
              type: "object", required: ["mailbox", "scope", "answer", "citations", "notices"],
              properties: {
                mailbox: { type: "string" }, scope: { type: "string", enum: ["thread", "mailbox"] }, answer: { type: "string" },
                citations: {
                  type: "array",
                  items: {
                    type: "object", required: ["mailbox", "message", "subject", "from", "receivedAt", "excerpt"],
                    properties: {
                      mailbox: { type: "string" }, message: { type: "string" }, subject: { type: "string" },
                      from: { type: "string" }, receivedAt: { type: "integer" }, excerpt: { type: "string" },
                    },
                  },
                },
                crmContext: { type: "object", additionalProperties: true, description: "Optional live CRM context matched for the question or thread." },
                notices: { type: "array", items: { type: "string" } },
              },
            },
          },
          availability: ai.assistantAvailable,
          resources: (input: Input, context: ExecutionContext) => ({
            targets: [
              { workspace: context.workspace, type: MAILBOX_RESOURCE, id: String(input.mailbox).trim().toLowerCase() },
              { workspace: context.workspace, type: "models.use", id: MAIL_ASSISTANT_USE },
            ],
            uses: [],
          }),
          run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => ai.ask(context, input as never, signal),
        },
        {
          definition: {
            ...base, kind: "query" as const, effect: "none" as const, idempotent: true, openWorld: true, requires: { scopes: ["read" as const] },
            id: "mail.ai.times.suggest",
            acts: [
              { act: "read" as const, resource: "mail.mailbox" as const, target: "mailbox" },
              { act: "read_freebusy" as const, resource: "calendar.calendar" as const },
              { act: "spend" as const, resource: "models.use" as const, reaches: ["outside" as const] },
            ],
            description: "Inspects a readable email thread for meeting scheduling intent and checks the caller's and internal participants' real Calendar free/busy availability to propose concrete conflict-free meeting time slots and a ready-to-insert reply snippet.",
            input: {
              type: "object", additionalProperties: false, required: ["mailbox", "message"],
              properties: {
                mailbox: mailboxField,
                message: messageField,
                durationMinutes: { type: "integer", minimum: 15, maximum: 240, description: "Meeting duration in minutes (default 30 or inferred from thread)." },
                daysAhead: { type: "integer", minimum: 1, maximum: 14, description: "How many days ahead to search for open working-hour slots (default 5)." },
                maxSlots: { type: "integer", minimum: 1, maximum: 8, description: "Maximum number of proposed slots to return (default 3)." },
                timeZone: { type: "string", minLength: 1, maxLength: 120, description: "IANA time zone for slot display and working hours (defaults to caller's preference or UTC)." },
                title: { type: "string", maxLength: 200, description: "Optional explicit meeting title overriding the inferred thread topic." },
              },
            },
            output: {
              type: "object", required: ["mailbox", "message", "meetingTitle", "durationMinutes", "timeZone", "calendarChecked", "slots", "replySnippet", "notices"],
              properties: {
                mailbox: { type: "string" }, message: { type: "string" }, meetingTitle: { type: "string" },
                durationMinutes: { type: "integer" }, timeZone: { type: "string" }, calendarChecked: { type: "boolean" },
                reason: { type: "string" }, replySnippet: { type: "string" }, notices: { type: "array", items: { type: "string" } },
                slots: {
                  type: "array",
                  items: {
                    type: "object", required: ["start", "end", "localStart", "localEnd", "timeZone", "label", "attendeesAvailable"],
                    properties: {
                      start: { type: "string" }, end: { type: "string" }, localStart: { type: "string" }, localEnd: { type: "string" },
                      timeZone: { type: "string" }, label: { type: "string" }, attendeesAvailable: { type: "array", items: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
          availability: ai.assistantAvailable,
          resources: (input: Input, context: ExecutionContext) => ({
            targets: [
              { workspace: context.workspace, type: MAILBOX_RESOURCE, id: String(input.mailbox).trim().toLowerCase() },
              { workspace: context.workspace, type: "models.use", id: MAIL_ASSISTANT_USE },
            ],
            uses: [],
          }),
          run: (input: Input, context: ExecutionContext, signal?: AbortSignal) => ai.suggestTimes(context, input as never, signal),
        },
        {
          definition: {
            ...base, kind: "query" as const, effect: "none" as const, idempotent: true, openWorld: true, requires: { scopes: ["read" as const] },
            id: "mail.ai.crm.context",
            acts: [
              { act: "read" as const, resource: "mail.mailbox" as const, target: "mailbox", when: "mailbox" },
              { act: "read" as const, resource: "workspace.module" as const, reaches: ["outside" as const] },
            ],
            description: "Looks up live CRM contacts, accounts, opportunities, and recent activities for an email thread, sender address, domain, or query through the workspace CRM connector port, returning a clear unconfigured state when no CRM connector is set up.",
            input: {
              type: "object", additionalProperties: false,
              properties: {
                mailbox: { ...mailboxField, description: "Optional readable mailbox address (required when message is given)." },
                message: { ...messageField, description: "Optional message ID in mailbox whose thread participants are looked up in the CRM." },
                email: { type: "string", maxLength: 320, description: "Optional contact email address to look up." },
                domain: { type: "string", maxLength: 255, description: "Optional company domain to look up." },
                query: { type: "string", maxLength: 300, description: "Optional free-text CRM search query." },
                connectorId: { type: "string", maxLength: 128, description: "Optional specific CRM connector ID." },
                limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum number of CRM records per category (default 5)." },
              },
            },
            output: {
              type: "object", required: ["configured", "connectorCount", "queried", "results"],
              properties: {
                configured: { type: "boolean" }, connectorCount: { type: "integer" }, reason: { type: "string" },
                queried: {
                  type: "object", required: ["emails", "domains"],
                  properties: { emails: { type: "array", items: { type: "string" } }, domains: { type: "array", items: { type: "string" } } },
                },
                results: { type: "array", items: { type: "object", additionalProperties: true } },
                citations: { type: "array", items: { type: "object", additionalProperties: true } },
              },
            },
          },
          run: (input: Input, context: ExecutionContext) => ai.crmContext(context, input as never),
        },
      ] : []) as Capability[]),

      // --- BP42: Mail deliverability (live DNS verification, copy-paste DNS records, outside test send) ---
      administrative({
        id: "mail.deliverability.records", kind: "query", effect: "none", idempotent: true, audited: true,
        acts: [{ act: "read", resource: "mail.server" }],
        description: "For organization administrators: generates copy-paste DNS records (MX, SPF, DKIM with the mail server's active signing key, DMARC, PTR, MTA-STS, and TLS-RPT) tailored to an organization's mail domain and mail host without making live DNS queries.",
        input: {
          type: "object", additionalProperties: false,
          properties: {
            domain: { type: "string", minLength: 3, maxLength: 253, description: "Mail domain to generate DNS records for; defaults to the mail server's primary domain." },
            mailHost: { type: "string", minLength: 3, maxLength: 253, description: "Optional mail server hostname override (e.g. mail.example.com)." },
            outboundIp: { type: "string", minLength: 3, maxLength: 64, description: "Optional public outbound IPv4 or IPv6 address for SPF and PTR templates." },
            dkimSelector: { type: "string", minLength: 1, maxLength: 63, description: "Optional DKIM selector name (e.g. default)." },
          },
        },
        output: {
          type: "object", required: ["domain", "domainVerified", "onMailServer", "records"],
          properties: {
            domain: { type: "string" }, mailHost: { type: "string" }, domainVerified: { type: "boolean" }, onMailServer: { type: "boolean" },
            records: {
              type: "array",
              items: {
                type: "object", required: ["purpose", "required", "host", "type", "value"],
                properties: {
                  purpose: { type: "string", enum: [...deliverabilityCheckIds] }, required: { type: "boolean" },
                  host: { type: "string" }, type: { type: "string", enum: [...deliverabilityRecordTypes] },
                  priority: { type: "integer" }, value: { type: "string" }, note: { type: "string" },
                },
              },
            },
          },
        },
      }, (input, context) => mail.deliverabilityRecords(context, input as never)),
      administrative({
        id: "mail.deliverability.check", kind: "query", effect: "none", idempotent: true, openWorld: true, audited: true,
        acts: [{ act: "read", resource: "mail.server", reaches: ["outside"] }],
        description: "For organization administrators: runs live DNS deliverability checks for a company mail domain covering MX, SPF (RFC 7208 single-record & 10-lookup limit), DKIM public-key match, DMARC policy and alignment, PTR/FCrDNS, MTA-STS, TLS-RPT, and optional BIMI, returning pass/warn/fail results, a 0–100 score, spam/refusal warnings, and copy-paste DNS records. Publishes mail.deliverability.checked.",
        input: {
          type: "object", additionalProperties: false,
          properties: {
            domain: { type: "string", minLength: 3, maxLength: 253, description: "Mail domain to verify; defaults to the mail server's primary domain." },
            mailHost: { type: "string", minLength: 3, maxLength: 253, description: "Optional expected mail server hostname (e.g. mail.example.com)." },
            outboundIp: { type: "string", minLength: 3, maxLength: 64, description: "Optional outbound IPv4 or IPv6 address to check reverse DNS (PTR) and FCrDNS." },
            dkimSelector: { type: "string", minLength: 1, maxLength: 63, description: "Optional DKIM selector to verify; defaults to the mail server's active selector or 'default'." },
            checkMtaStsPolicy: { type: "boolean", description: "When true and supported by the resolver, also validates the HTTPS MTA-STS policy file." },
          },
        },
        output: {
          type: "object", required: ["domain", "checkedAt", "domainVerified", "onMailServer", "status", "score", "warnings", "checks", "records"],
          properties: {
            domain: { type: "string" }, checkedAt: { type: "integer" }, mailHost: { type: "string" },
            domainVerified: { type: "boolean" }, onMailServer: { type: "boolean" },
            status: { type: "string", enum: [...deliverabilityStatuses] }, score: { type: "integer", minimum: 0, maximum: 100 },
            warnings: { type: "array", items: { type: "string" } },
            checks: {
              type: "array",
              items: {
                type: "object", required: ["id", "label", "status", "required", "summary"],
                properties: {
                  id: { type: "string", enum: [...deliverabilityCheckIds] }, label: { type: "string" },
                  status: { type: "string", enum: [...deliverabilityStatuses] }, required: { type: "boolean" },
                  summary: { type: "string" }, detail: { type: "string" }, remediation: { type: "string" },
                  observed: { type: "array", items: { type: "string" } },
                  expected: { type: "object", properties: { purpose: { type: "string" }, required: { type: "boolean" }, host: { type: "string" }, type: { type: "string" }, priority: { type: "integer" }, value: { type: "string" }, note: { type: "string" } } },
                },
              },
            },
            records: {
              type: "array",
              items: {
                type: "object", required: ["purpose", "required", "host", "type", "value"],
                properties: {
                  purpose: { type: "string", enum: [...deliverabilityCheckIds] }, required: { type: "boolean" },
                  host: { type: "string" }, type: { type: "string", enum: [...deliverabilityRecordTypes] },
                  priority: { type: "integer" }, value: { type: "string" }, note: { type: "string" },
                },
              },
            },
          },
        },
      }, (input, context) => mail.deliverabilityCheck(context, input as never)),
      administrative({
        id: "mail.deliverability.test", kind: "command", effect: "external", idempotent: false, openWorld: true, audited: true, requires: { scopes: ["write"] },
        acts: [{ act: "test_connection", resource: "mail.server", reaches: ["people", "outside"] }],
        description: "For organization administrators: sends a diagnostic test email to a chosen external or internal recipient via the organization's native mail server or enabled outgoing SMTP gateway, returning submission diagnostics and DNS preflight warnings. Publishes mail.deliverability.tested.",
        input: {
          type: "object", additionalProperties: false, required: ["to"],
          properties: {
            to: { ...address, description: "Recipient email address to deliver the diagnostic test message to." },
            from: { ...address, description: "Optional sender email address; defaults to no-reply@<domain>." },
            domain: { type: "string", minLength: 3, maxLength: 253, description: "Optional sending domain when 'from' is omitted." },
            subject: { type: "string", maxLength: 200, description: "Optional custom subject for the diagnostic test message." },
          },
        },
        output: {
          type: "object", required: ["ok", "from", "to", "domain", "route", "messageId", "detail", "preflightWarnings"],
          properties: {
            ok: { type: "boolean" }, from: { type: "string" }, to: { type: "string" }, domain: { type: "string" },
            route: { type: "string", enum: ["native", "gateway"] }, messageId: { type: "string" },
            submission: { type: "string" }, envId: { type: "string" }, detail: { type: "string" },
            preflightStatus: { type: "string", enum: [...deliverabilityStatuses] },
            preflightWarnings: { type: "array", items: { type: "string" } },
          },
        },
      }, (input, context) => mail.deliverabilityTestSend(context, input as never)),
      // --- BP40: External mail accounts policy and explicit sync ---
      {
        definition: {
          ...base, id: "mail.external.policy.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
          acts: [{ act: "read", resource: "mail.server" }],
          description: "Reads the organization's external mail accounts policy (mail.externalAccounts.allowed), allowed providers (gmail, microsoft, imap), per-provider availability with reasons, and the OAuth callback redirect URI.",
          input: empty,
          output: {
            type: "object", required: ["allowed", "providers", "options", "redirectUri"],
            properties: {
              allowed: { type: "boolean" },
              providers: { type: "array", items: { type: "string", enum: [...mailConnectKinds] } },
              options: statusProperties.connect,
              redirectUri: { type: "string" },
            },
          },
        },
        run: (_input: Input, context: ExecutionContext) => mail.externalPolicyGet(context),
      },
      administrative({
        id: "mail.external.policy.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        acts: [{ act: "set_policy", resource: "mail.server" }],
        description: "For organization administrators: enables or disables external mail accounts organization-wide (mail.externalAccounts.allowed) and updates the allowed external provider list (mail.connect.providers), publishing mail.external.policy.changed.",
        input: {
          type: "object", additionalProperties: false,
          properties: {
            allowed: { type: "boolean", description: "Whether members may connect and sync external mail accounts." },
            providers: { type: "array", items: { type: "string", enum: [...mailConnectKinds] }, description: "Allowed external mail providers." },
          },
        },
        output: {
          type: "object", required: ["allowed", "providers", "options", "redirectUri"],
          properties: {
            allowed: { type: "boolean" },
            providers: { type: "array", items: { type: "string", enum: [...mailConnectKinds] } },
            options: statusProperties.connect,
            redirectUri: { type: "string" },
          },
        },
      }, (input, context) => mail.externalPolicySet(context, input as never)),
      {
        definition: {
          ...base, id: "mail.external.sync", kind: "command", effect: "write", idempotent: true, openWorld: true, requires: { scopes: ["write"] },
          acts: [{ act: "read", resource: "mail.mailbox", target: "mailbox", reaches: ["outside"] }],
          description: "Syncs a connected external mailbox (Gmail, Microsoft 365, or IMAP) with its provider, automatically refreshing an expired access token if needed, persisting non-secret folder and inbox counts in mail_external_sync, and publishing mail.external.synced. Refused when external mail accounts are disabled by organization policy.",
          input: {
            type: "object", additionalProperties: false, required: ["mailbox"],
            properties: { mailbox: { ...mailboxField, description: "The connected external mailbox address to sync." } },
          },
          output: {
            type: "object", required: ["mailbox", "provider", "status", "syncedAt", "inboxTotal", "inboxUnread", "folderCount", "messages"],
            properties: {
              mailbox: { type: "string" }, provider: { type: "string", enum: [...mailConnectKinds] },
              status: { type: "string", enum: [...mailExternalSyncStatuses] },
              syncedAt: { type: "integer" }, inboxTotal: { type: "integer" }, inboxUnread: { type: "integer" }, folderCount: { type: "integer" },
              messages: { type: "array", items: { type: "object" } },
            },
          },
        },
        run: (input: Input, context: ExecutionContext) => mail.externalSync(context, input as never),
      },
    ];
  }

function bp23ImportCapabilities(
  importJobs: MailImportJobsService | undefined,
  administrative: (definition: Omit<CapabilityDefinition, Exclude<keyof typeof base, "openWorld"> | "requires" | "channels" | "leftOut" | "administrative"> & { requires?: CapabilityDefinition["requires"] }, run: (input: Input, context: ExecutionContext) => unknown) => Capability<Input>,
): Capability[] {
  if (!importJobs) return [];

  const folderProgressSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    required: ["sourceFolder", "targetFolder", "total", "copied", "skipped", "failed"],
    properties: {
      sourceFolder: { type: "string" }, targetFolder: { type: "string" },
      total: { type: "integer" }, copied: { type: "integer" }, skipped: { type: "integer" }, failed: { type: "integer" },
    },
  };
  const itemErrorSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    required: ["code", "message"],
    properties: {
      folder: { type: "string" }, uid: { type: "integer" }, messageId: { type: "string" },
      code: { type: "string" }, message: { type: "string" },
    },
  };
  const itemViewSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    required: ["id", "jobId", "sourceAddress", "sourceUser", "targetAddress", "targetUser", "state", "hasCredentials", "folders", "messagesCopied", "messagesSkipped", "messagesFailed", "errors", "attempts", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" }, jobId: { type: "string" }, sourceAddress: { type: "string" }, sourceUser: { type: "string" },
      targetAddress: { type: "string" }, targetUser: { type: "string" }, state: { type: "string", enum: [...mailImportItemStates] },
      hasCredentials: { type: "boolean" }, folders: { type: "array", items: folderProgressSchema },
      messagesCopied: { type: "integer" }, messagesSkipped: { type: "integer" }, messagesFailed: { type: "integer" },
      errors: { type: "array", items: itemErrorSchema }, lastError: { type: "string" },
      attempts: { type: "integer" }, createdAt: { type: "integer" }, updatedAt: { type: "integer" },
    },
  };
  const jobViewSchema: JsonSchema = {
    type: "object", additionalProperties: false,
    required: ["id", "scope", "sourceKind", "name", "ownerId", "createdBy", "folderMap", "state", "totalItems", "completedItems", "failedItems", "messagesCopied", "messagesSkipped", "messagesFailed", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" }, scope: { type: "string", enum: [...mailImportScopes] },
      sourceKind: { type: "string", enum: [...mailImportSourceKinds] },
      provider: { type: "string", enum: [...mailImportProviderPresets] },
      name: { type: "string" }, ownerId: { type: "string" }, createdBy: { type: "string" },
      sourceHost: { type: "string" }, sourcePort: { type: "integer" }, sourceSecurity: { type: "string", enum: [...mailSecurities] },
      folderMap: { type: "object", additionalProperties: { type: "string" } },
      state: { type: "string", enum: [...mailImportJobStates] },
      totalItems: { type: "integer" }, completedItems: { type: "integer" }, failedItems: { type: "integer" },
      messagesCopied: { type: "integer" }, messagesSkipped: { type: "integer" }, messagesFailed: { type: "integer" },
      error: { type: "string" }, createdAt: { type: "integer" }, updatedAt: { type: "integer" }, completedAt: { type: "integer" },
      items: { type: "array", items: itemViewSchema },
    },
  };

  return [
    // Admin organization bulk migration capabilities (<100-person wizard, MIG-001)
    administrative({
      id: "mail.import.job.create", kind: "command", effect: "external", openWorld: true, idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "mail.import", reaches: ["outside"] }],
      description: "For organization administrators: creates and optionally runs a bulk IMAP mail migration job for up to 100 mailboxes (via structured mappings or CSV), preserving folders/labels, flags, and attachments with SSRF protection, sealed credentials, and idempotent resumption.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          name: { type: "string", maxLength: 120, description: "Optional display name for this bulk migration job." },
          provider: { type: "string", enum: [...mailImportProviderPresets], description: "Source preset: gmail, microsoft, or custom imap." },
          host: { type: "string", minLength: 1, maxLength: 253, description: "Source IMAP host name (optional when using gmail or microsoft preset)." },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "Source IMAP port (defaults to 993 for TLS, 143 for STARTTLS)." },
          security: { type: "string", enum: [...mailSecurities], description: "IMAP transport security: tls, starttls, or none (test mode loopback only)." },
          folderMap: { type: "object", additionalProperties: { type: "string" }, description: "Optional mapping from source folder names to target folder/label names." },
          csv: { type: "string", maxLength: 200_000, description: "Optional CSV mapping rows of sourceAddress,targetAddress[,sourceUser[,password]]." },
          items: {
            type: "array", maxItems: MAIL_IMPORT_MAX_MAILBOXES, description: "Structured mailbox mapping items (up to 100 mailboxes).",
            items: {
              type: "object", additionalProperties: false, required: ["sourceAddress", "targetAddress"],
              properties: {
                sourceAddress: { type: "string", minLength: 3, maxLength: 320, description: "Source mailbox email address." },
                targetAddress: { type: "string", minLength: 3, maxLength: 320, description: "Destination organization mailbox address." },
                sourceUser: { type: "string", maxLength: 320, description: "Optional IMAP login user name; defaults to sourceAddress." },
                password: { type: "string", maxLength: 2048, description: "Optional IMAP password; immediately sealed and never returned or logged." },
                token: { type: "string", maxLength: 8192, description: "Optional IMAP OAuth access token; immediately sealed and never returned or logged." },
              },
            },
          },
          runNow: { type: "boolean", description: "When true (default), executes the migration sync immediately; when false, creates the job queued." },
        },
      },
      output: jobViewSchema,
    }, (input, context) => importJobs.createOrgJob(context, input as never)),
    administrative({
      id: "mail.import.job.list", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "mail.import" }],
      description: "For organization administrators: lists all bulk mail migration jobs for this organization with per-mailbox progress, folder counts, and safe error summaries (never credentials or message content).",
      input: empty,
      output: { type: "object", required: ["jobs"], properties: { jobs: { type: "array", items: jobViewSchema } } },
    }, async (_input, context) => ({ jobs: await importJobs.listOrgJobs(context) })),
    administrative({
      id: "mail.import.job.get", kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "mail.import", target: "jobId" }],
      description: "For organization administrators: returns detailed progress, folder counts, and per-message error reports for one bulk mail migration job without exposing credentials or message bodies.",
      input: {
        type: "object", additionalProperties: false, required: ["jobId"],
        properties: { jobId: { type: "string", minLength: 1, maxLength: 128, description: "The bulk migration job ID." } },
      },
      output: jobViewSchema,
    }, (input, context) => importJobs.getOrgJob(context, String(input.jobId))),
    administrative({
      id: "mail.import.job.cancel", kind: "command", effect: "destructive", openWorld: false, idempotent: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "disconnect", resource: "mail.import", target: "jobId" }],
      description: "For organization administrators: cancels a bulk mail migration job and immediately erases all sealed source credentials while keeping messages already imported into target mailboxes.",
      input: {
        type: "object", additionalProperties: false, required: ["jobId"],
        properties: { jobId: { type: "string", minLength: 1, maxLength: 128, description: "The bulk migration job ID to cancel." } },
      },
      output: jobViewSchema,
    }, (input, context) => importJobs.cancelOrgJob(context, String(input.jobId))),
    administrative({
      id: "mail.import.job.retry", kind: "command", effect: "external", openWorld: true, idempotent: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "mail.import", target: "jobId", reaches: ["outside"] }],
      description: "For organization administrators: resumes a queued/paused migration job or retries failed items idempotently without duplicating messages already copied into target mailboxes.",
      input: {
        type: "object", additionalProperties: false, required: ["jobId"],
        properties: {
          jobId: { type: "string", minLength: 1, maxLength: 128, description: "The bulk migration job ID to resume or retry." },
          credentials: {
            type: "object", description: "Optional replacement credentials keyed by item ID or sourceAddress.",
            additionalProperties: {
              type: "object", additionalProperties: false,
              properties: {
                password: { type: "string", maxLength: 2048, description: "Replacement IMAP password; sealed immediately." },
                token: { type: "string", maxLength: 8192, description: "Replacement OAuth token; sealed immediately." },
              },
            },
          },
        },
      },
      output: jobViewSchema,
    }, (input, context) => importJobs.retryOrgJob(context, input as never)),

    // Member self-service personal mail import capabilities (MIG-002, governed by mail.import.personal)
    {
      definition: {
        ...base, id: "mail.import.personal.job.list", kind: "query", effect: "none", idempotent: true,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.mailbox" }],
        description: "Shows whether personal mail import is enabled by organization policy (with the reason when disabled) and lists the signed-in member's own personal IMAP, MBOX, and EML import jobs.",
        input: empty,
        output: {
          type: "object", required: ["enabled", "jobs"],
          properties: {
            enabled: { type: "boolean", description: "Whether the organization allows member self-service mail import." },
            disabledReason: { type: "string", description: "Why personal mail import is unavailable when enabled is false." },
            jobs: { type: "array", items: jobViewSchema },
          },
        },
      },
      run: (_input, context) => importJobs.listPersonalJobs(context),
    },
    {
      definition: {
        ...base, id: "mail.import.personal.job.get", kind: "query", effect: "none", idempotent: true,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "mail.mailbox" }],
        description: "Reads detailed folder progress and safe error summaries for one personal mail import job owned by the signed-in member. Never exposes another member's jobs or credentials.",
        input: {
          type: "object", additionalProperties: false, required: ["jobId"],
          properties: { jobId: { type: "string", minLength: 1, maxLength: 128, description: "The personal import job ID." } },
        },
        output: jobViewSchema,
      },
      run: (input, context) => importJobs.getPersonalJob(context, String(input.jobId)),
    },
    {
      definition: {
        ...base, id: "mail.import.personal.job.start", kind: "command", effect: "external", openWorld: true, idempotent: false,
        requires: { scopes: ["write"] },
        acts: [{ act: "create", resource: "mail.mailbox", target: "targetAddress", reaches: ["outside"] }],
        description: "Starts a personal mail import (from an IMAP mailbox, an MBOX archive, or EML messages) into the signed-in member's own assigned workspace mailbox when organization policy mail.import.personal allows it.",
        input: {
          type: "object", additionalProperties: false, required: ["sourceKind", "targetAddress"],
          properties: {
            sourceKind: { type: "string", enum: [...mailImportSourceKinds], description: "Source type: imap, mbox, or eml." },
            targetAddress: { type: "string", minLength: 3, maxLength: 320, description: "The member's own assigned organization mailbox address." },
            name: { type: "string", maxLength: 120, description: "Optional display label for this personal import." },
            provider: { type: "string", enum: [...mailImportProviderPresets], description: "Optional IMAP preset: gmail, microsoft, or imap." },
            host: { type: "string", minLength: 1, maxLength: 253, description: "Source IMAP host (for sourceKind imap)." },
            port: { type: "integer", minimum: 1, maximum: 65535, description: "Source IMAP port." },
            security: { type: "string", enum: [...mailSecurities], description: "IMAP transport security: tls, starttls, or none (test mode loopback only)." },
            sourceAddress: { type: "string", minLength: 3, maxLength: 320, description: "Source email address (for sourceKind imap)." },
            sourceUser: { type: "string", maxLength: 320, description: "Optional IMAP login name; defaults to sourceAddress." },
            password: { type: "string", maxLength: 2048, description: "IMAP password; sealed immediately and never returned or logged." },
            token: { type: "string", maxLength: 8192, description: "IMAP OAuth token; sealed immediately and never returned or logged." },
            folderMap: { type: "object", additionalProperties: { type: "string" }, description: "Optional folder name overrides." },
            targetFolder: { type: "string", maxLength: 120, description: "Target folder/label for MBOX or EML uploads (defaults to INBOX)." },
            content: { type: "string", maxLength: 26_214_400, description: "Raw MBOX archive or single EML message text (up to 25 MB)." },
            messages: {
              type: "array", maxItems: 500, description: "Optional list of individual EML messages for batch EML import.",
              items: {
                type: "object", additionalProperties: false, required: ["content"],
                properties: {
                  filename: { type: "string", maxLength: 255, description: "Optional original filename." },
                  folder: { type: "string", maxLength: 120, description: "Optional target folder/label for this message." },
                  content: { type: "string", maxLength: 26_214_400, description: "Raw RFC 5322 EML content." },
                },
              },
            },
            runNow: { type: "boolean", description: "When true (default), executes immediately." },
          },
        },
        output: jobViewSchema,
      },
      run: (input, context) => importJobs.startPersonalJob(context, input as never),
    },
    {
      definition: {
        ...base, id: "mail.import.personal.job.cancel", kind: "command", effect: "destructive", openWorld: false, idempotent: true,
        requires: { scopes: ["write"] },
        acts: [{ act: "disconnect", resource: "mail.mailbox" }],
        description: "Cancels one of the signed-in member's own personal mail import jobs and erases its sealed credentials while keeping already-imported messages.",
        input: {
          type: "object", additionalProperties: false, required: ["jobId"],
          properties: { jobId: { type: "string", minLength: 1, maxLength: 128, description: "The personal import job ID to cancel." } },
        },
        output: jobViewSchema,
      },
      run: (input, context) => importJobs.cancelPersonalJob(context, String(input.jobId)),
    },
  ];
}
