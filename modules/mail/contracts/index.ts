import type { Availability } from "@open-workspace/core/capability";
import type { SendingRole } from "@open-workspace/core/file-sending";
import type { FileAiDisclosureSummary } from "@open-workspace/core/ai-disclosure";
import type { EventDefinition } from "@open-workspace/core/event";
import type { GroupModerationPolicy, GroupRole } from "@open-workspace/core/groups";
import { mailDeliverabilityEvents } from "./deliverability.ts";
import { mailCoreEvents, type MailCalendarInvite } from "./policies.ts";
import { mailImportJobEvents } from "./import-jobs.ts";
export * from "./deliverability.ts";
export * from "./policies.ts";
export * from "./import-jobs.ts";
export * from "./ai.ts";
export * from "./anchors.ts";

/*
 * Mail's contract (E1; MAIL-001, MAIL-003, MAIL-004; decision 0105). One contract and several providers: Open Workspace's
 * native Apache-2.0 Rust mail engine (`open-workspace-mail`) for self-hosted organization mail, plus Gmail, Microsoft 365
 * and IMAP with SMTP for external mailboxes people connect (E3). Each provider declares what it can do, and what one
 * cannot do is shown unavailable with the reason, never imitated (COM-08). The provider holds the mail; the workspace
 * keeps bindings, the state of sends, delivery metadata and audit events, never a copy of a mail store.
 */

/** A mailbox whose current readers Mail resolves for the workspace. */
export const MAILBOX_RESOURCE = "mail.mailbox";

/** Mail's prompted writing feature sends only the instructions the writer enters. */
export const MAIL_WRITING_USE = "mail.compose";
export const MAIL_WRITING_PROMPT_LIMIT = 4000;
/** Proofread the complete supplied body within the same input budget as the writing prompt. */
export const MAIL_PROOFREAD_BODY_LIMIT = MAIL_WRITING_PROMPT_LIMIT;
/** A correction to the supplied draft, with half-open UTF-16 offsets for plain-text editing. */
export interface MailCorrection { start: number; end: number; replacement: string }
export type MailWritingInput = { mailbox: string; prompt: string } | { mailbox: string; body: string };

/** The demonstration domain of the local test (MAIL-011). `.test` is reserved and never reaches the internet (RFC 2606). */
export const MAIL_TEST_DOMAIN = "openworkspace.test";
/** The two people the local test makes, in the order Web Mail opens them: Alice's inbox first. */
export const MAIL_TEST_PEOPLE = [{ local: "alice", name: "Alice" }, { local: "bob", name: "Bob" }] as const;

/** Whether an address is in the demonstration domain, which is all a test instance accepts and delivers. */
export const isTestAddress = (address: string) => address.trim().toLowerCase().endsWith(`@${MAIL_TEST_DOMAIN}`);

/**
 * How an organization's self-hosted mail stands (MAIL-003): none, the local test on this machine, or an instance of its
 * own connected over the network.
 */
export const mailModes = ["off", "test", "connected"] as const;
export type MailMode = (typeof mailModes)[number];

/** Self-hosted mail backend owned or managed by the organization (decision 0105). */
export const selfHostedProviderKinds = ["native"] as const;
export type SelfHostedProviderKind = (typeof selfHostedProviderKinds)[number];

/** What a mailbox lives in. */
export const mailProviderKinds = ["native", "gmail", "microsoft", "imap"] as const;
export type MailProviderKind = (typeof mailProviderKinds)[number];

/** Whether a provider kind is the organization's self-hosted native mail server. */
export const isSelfHostedProvider = (kind: MailProviderKind): kind is SelfHostedProviderKind =>
  kind === "native";

/** What a provider may be able to do (MAIL-001). Each is declared, never guessed from the provider's name. */
export const mailAbilities = [
  "sharedMailboxes", "sendAs", "deliveryStatus", "serverSearch", "push", "original", "manageAccounts", "threadHistory",
  // E2's second part: drafts kept at the provider, labels, archiving, the Trash, and how many messages each place holds.
  "drafts", "labels", "archive", "trash", "counts", "stars",
] as const;
export type MailAbility = (typeof mailAbilities)[number];
export type MailAbilities = Record<Exclude<MailAbility, "stars">, boolean> & { stars?: boolean };

/**
 * What a provider keeps of a message's time and language, and where it keeps mail (G7; GLB-049, GLB-054). Declared by
 * each provider, never assumed: Microsoft Graph gives the sent date as an instant only, and no Content-Language.
 * - `sentDate`: `offset` when the Date header's own offset comes through, `instant` when only its instant does.
 * - `receivedDate`: whether it says when a message arrived, apart from when it was sent.
 * - `contentLanguage`: whether the languages a message declares come through.
 * - `storage`: `organization` when mail is kept on the organization's own server, `provider` when at an outside
 *   service, whose regions the workspace does not choose.
 */
export interface MailRegionalAbilities {
  sentDate: "offset" | "instant";
  receivedDate: boolean;
  contentLanguage: boolean;
  storage: "organization" | "provider";
  /**
   * G7, for one organization: the region, as the deployment registered it (G9), where this provider keeps its mail.
   * The organization's own region for its own server; for an outside service the one its administrators declared
   * (`mail.<provider>.region`), absent while nobody has.
   */
  region?: string;
  /** G7: whether the organization's residency policy lets mail be kept there, and why not. Absent where no policy is asked. */
  residency?: MailResidency;
}

/** Whether an organization may keep mail at a provider, by its residency policy (G9; GLB-054, GLB-056). */
export interface MailResidency { allowed: boolean; reason?: string }

/**
 * When a message says it was sent: its Date header's instant, in milliseconds since 1970, and the offset of the sender's
 * clock (`+08:00`) where the provider keeps it and the header gave one (G7, GLB-049). The source is never rewritten.
 */
export interface MailSentDate { at: number; offset?: string }

/** What one provider does not do, with why, for the page to show it disabled with the reason. */
export interface MailAbilityState { ability: MailAbility; available: boolean; reason?: string }

/** A mailbox a person may use, as the menu of mailboxes lists it (MAIL-022). */
export interface Mailbox {
  /** The full address, which is also how the mailbox is named to capabilities. */
  address: string;
  name: string;
  provider: MailProviderKind;
  kind: "personal" | "shared" | "delegated";
  /** The current person owns a real, active organization mailbox binding for personal settings. */
  personalSettings?: boolean;
  /** What the person may do here: reading, sending as the address, managing members (MAIL-024). */
  rights: { read: boolean; sendAs: boolean; manage: boolean };
  /**
   * The conditions mail is found by here (MAIL-027), each with why not where the provider cannot answer it on its
   * server. The native mail server answers all of them; IMAP, for one, has no condition on attachments (E3).
   */
  conditions?: MailConditionState[];
  /**
   * A mailbox a person connected at Gmail, Microsoft 365 or by IMAP (E3): `reconnect` when its provider stopped
   * taking the workspace's credential, until the person signs in or gives the password again (MAIL-007).
   */
  state?: "active" | "reconnect";
  /** What its provider can do here, each with why not where it cannot (MAIL-001, COM-08). */
  abilities?: MailAbilityState[];
  /** G7: what its provider keeps of time and language, and where (GLB-054). */
  regional?: MailRegionalAbilities;
  /** BP40: persisted external account sync state (last synced time, counts, status), never holding credentials. */
  sync?: MailExternalSync;
}

/** What a person finds mail by (MAIL-027): any of these together. `text` is anywhere in the message. */
export const mailConditions = ["from", "to", "subject", "body", "text", "after", "before", "hasAttachment"] as const;
export type MailCondition = (typeof mailConditions)[number];
export interface MailConditionState { condition: MailCondition; available: boolean; reason?: string }

/**
 * Where Web Mail looks: a folder by the role the provider gives it (RFC 8621, section 2), or the whole mailbox. `all`
 * is Gmail's All Mail: everything but the Trash and spam. `trash` holds what was deleted until it is restored.
 */
export const mailFolders = ["inbox", "sent", "drafts", "all", "spam", "trash"] as const;
export type MailFolder = (typeof mailFolders)[number];

/**
 * How the workspace reaches a mailbox at its provider (E2). A personal mailbox is reached as itself; a shared one
 * through the mailbox of the member who asks (`via`). Whether the person may use it is the module's to check before it asks.
 */
export interface RetainedMailAccess {
  /** The selected deployment and the two existing JMAP accounts. An address can be assigned again. */
  server: string;
  account: string;
  readerAccount: string;
}

export interface MailboxAccess {
  retained?: RetainedMailAccess;
  address: string;
  via?: string;
  /**
   * The person whose connection reaches it (E3): a mailbox at Gmail, Microsoft 365 or on an IMAP server is reached
   * with the credential that person's binding keeps sealed, never another's.
   */
  owner?: string;
}

/** Finding mail in one mailbox (MAIL-027). Dates are milliseconds since 1970; `before` is not included. */
export interface MailSearch {
  folder?: MailFolder;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  text?: string;
  after?: number;
  before?: number;
  hasAttachment?: boolean;
  /** Within one label, by its id as mail.folder.list names it, in place of a folder (Gmail's label:). */
  label?: string;
  limit: number;
  position?: number;
}

/** One page of a folder or of what was found. */
export interface MailPage { messages: MailSummary[]; total: number; position: number }

/** Provider-only hints from the message headers. Mail resolves the links under the reader's Drive rights. */
export interface ProviderMailPage extends MailPage { fileLinkHeaders?: Map<string, string> }

/**
 * A file in a message, named by the provider's blob. Its bytes are read with the message's authorization (MAIL-061).
 * E4: a picture shown inside the message's HTML is `inline`, with the Content-ID its HTML names it by.
 */
export interface MailAttachment { blobId: string; name: string; type: string; size: number; cid?: string; inline?: boolean; aiDisclosure?: FileAiDisclosureSummary }

/** A message as Web Mail reads it: its text, never its HTML as such, which E4 cleans (MAIL-060). */
export interface MailMessage extends MailSummary {
  groupAddresses?: string[];
  replyFrom?: string;
  threadId: string;
  cc: string[];
  bcc: string[];
  replyTo: string[];
  /** The message's text. A message with HTML only has its text taken out of it, with no markup. */
  text: string;
  attachments: MailAttachment[];
  /** The Message-IDs it answers and the conversation's before it, for a reply. */
  inReplyTo: string[];
  references: string[];
  draft: boolean;
  folders: MailFolder[];
  /**
   * E4 (MAIL-060): the message's HTML, cleaned on the server before it leaves it: no script, form, handler or outside
   * style sheet; each remote picture replaced by a placeholder (`data-remote` with its place in `remote`), and each
   * inline one named by its Content-ID (`data-cid`). Absent for a message with text only.
   */
  html?: string;
  /** How many remote pictures the cleaned HTML holds back until the reader asks for them (mail.remote.get). */
  remote?: number;
  /** E4 (MAIL-064): what protects the message, never more than holds. */
  protection?: MailProtection;
  /** G7: the languages its body declares (Content-Language), as written; absent where it declares none or the provider does not say. */
  language?: string[];
  /** BP22: parsed iCalendar invitation carried by the message, for inline RSVP in Web Mail. */
  calendarInvite?: MailCalendarInvite;
  /** BP65: true when the email was authored or sent by an AI assistant/agent. */
  aiGenerated?: boolean;
}

/**
 * What protects a message (MAIL-064). `ordinary`: encrypted between servers only where both support it, kept as the
 * mail server keeps its mail, readable by it. End-to-end encrypted mail is a later step (E7).
 */
export const mailProtections = ["ordinary"] as const;
export type MailProtection = (typeof mailProtections)[number];

/**
 * A workspace file a message links to, drawn as a card in Web Mail (MAIL-050). The message carries only its title and
 * link; whether the reader may open it, and its current name, are the workspace's answer for that reader at the time
 * they read. A reader who may not open it gets `restricted` and nothing of the file.
 */
export interface MailCard {
  file: string;
  link: string;
  access: "open" | "restricted";
  /** The file's current name and kind, for a reader who may open it. */
  name?: string;
  kind?: string;
  /** BP65: AI provenance summary when the linked workspace file carries AI disclosure metadata. */
  aiDisclosure?: FileAiDisclosureSummary;
}

/** Whether each recipient may open a file put in a message as a card, before it is sent (MAIL-050). */
export interface MailCardCheck {
  file: string;
  name: string;
  /** Whether the sender may share the file, to let those who cannot open it in through Drive. */
  share: boolean;
  /** The roles the sender may give on it: none above their own (OD3). */
  grantable?: SendingRole[];
  /** `shareable` for a person who may not open it: whether the sender can give them access from here (OD3). */
  recipients: { address: string; access: "open" | "no_access" | "outside" | "unknown"; user?: string; shareable?: boolean }[];
}

/** A conversation: its messages, oldest first. */
export interface MailThread {
  id: string; subject: string; messages: MailMessage[];
  /** True when the provider returned every message in this conversation. */
  historyComplete?: boolean;
}

/**
 * The workspace's record that a person may use a mailbox, with the credential the server keeps for it (MAIL-007). The
 * credential is a reference to a sealed secret: it never reaches the browser or a log. Stored from E2 on.
 */
export interface Binding {
  user: string;
  provider: MailProviderKind;
  address: string;
  secret?: string;
  state: "active" | "reconnect";
  createdAt: number;
}

/** The providers a person connects a mailbox of their own at (E3, MAIL-007); organization mailboxes are given by administrators. */
export const mailConnectKinds = ["gmail", "microsoft", "imap"] as const;
export type MailConnectKind = (typeof mailConnectKinds)[number];

/** Whether a person may connect a mailbox at a provider now, and if not, why (MAIL-007). */
export interface MailConnectOption {
  provider: MailConnectKind; available: boolean; reason?: string;
  /** G7: the region the organization declared its mail is kept in at this provider (G9), when it did. */
  region?: string;
  /**
   * For IMAP (E3): true where the organization set an OAuth application for its IMAP and SMTP servers, so that a
   * person may sign in there (XOAUTH2 or OAUTHBEARER) instead of giving a password for applications. Left out otherwise.
   */
  oauth?: boolean;
}

/** How a connection to an IMAP or SMTP server is protected. `none` is taken only for a server on this machine. */
export const mailSecurities = ["tls", "starttls", "none"] as const;
export type MailSecurity = (typeof mailSecurities)[number];
export interface MailServerAddress { host: string; port: number; security: MailSecurity }

/** BP40: persisted non-secret sync status for a connected external mailbox. */
export const mailExternalSyncStatuses = ["idle", "synced", "error", "reconnect"] as const;
export type MailExternalSyncStatus = (typeof mailExternalSyncStatuses)[number];
export interface MailExternalSync {
  status: MailExternalSyncStatus;
  lastSyncedAt?: number;
  inboxTotal: number;
  inboxUnread: number;
  folderCount: number;
  cursor?: string;
  lastError?: string;
  updatedAt: number;
}

/** BP40: organization policy controlling whether members may connect and sync external mail accounts. */
export interface MailExternalPolicy {
  allowed: boolean;
  providers: MailConnectKind[];
  options: MailConnectOption[];
  redirectUri: string;
}

/** BP40: result of an explicit external mailbox sync (`mail.external.sync`). */
export interface MailExternalSyncResult {
  mailbox: string;
  provider: MailConnectKind;
  status: MailExternalSyncStatus;
  syncedAt: number;
  inboxTotal: number;
  inboxUnread: number;
  folderCount: number;
  messages: MailSummary[];
}

/**
 * A mailbox a person connected, as they and programs see it (E3): never its credential. `via` names the person's own
 * mailbox through which a shared or delegated one is reached.
 */
export interface MailAccount {
  address: string;
  name: string;
  provider: MailConnectKind;
  kind: "personal" | "shared" | "delegated";
  state: "active" | "reconnect";
  reason?: string;
  via?: string;
  imap?: MailServerAddress;
  smtp?: MailServerAddress;
  /** For IMAP (E3): whether the servers are signed in to with a password for applications or an OAuth token. */
  auth?: "password" | "oauth";
  createdAt: number;
  /** BP40: persisted sync metadata for this external account, when present. */
  sync?: MailExternalSync;
}

/**
 * A mailbox Microsoft 365 lets a person open through their own (E3, MAIL-025), as `mail.account.shared.find` found it:
 * one of the shared mailboxes the organization's administrators named, which Microsoft answered for with the person's
 * own sign-in. `opened` when it is in their menu already.
 */
export interface MailSharedCandidate { address: string; name?: string; opened: boolean }

export const mailPolicyFields = ["inbound", "domains", "outbound"] as const;
export const mailExternalPolicySettingKeys = ["mail.externalAccounts.allowed", "mail.connect.providers"] as const;
export const mailPolicySettingKeys = mailPolicyFields.map(field => "mail.external." + field);
export const externalMailModes = ["internal", "replies", "domains", "all"] as const;
export type ExternalMailMode = (typeof externalMailModes)[number];
export const groupMailSenders = ["off", "managers", "members"] as const;
export const groupReplyModes = ["sender", "group", "managers", "custom"] as const;
export const mailDomainLimit = 250;
export function validMailDomain(domain: string) {
  return domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain);
}
export type MailPolicyTarget = "organization" | "department" | "group" | "user" | "address";
export interface MailPolicyValues {
  inbound?: ExternalMailMode;
  domains?: string[];
  outbound?: boolean;
}
export interface GroupMailOptions {
  active?: boolean;
  sendAs: (typeof groupMailSenders)[number];
  reply: (typeof groupReplyModes)[number];
  replyAddress?: string;
}
export interface MailPolicyQuery {
  scope: MailPolicyTarget;
  id?: string;
}
export interface MailPolicyUpdate extends MailPolicyQuery, MailPolicyValues {
  version: string;
  expectedAddress?: string;
  /** Reject a save if the reviewed policy sources or member permissions changed. */
  expectedReview?: string;
  /** Intentionally create or change an address's own outbound rule in an assistant conversation. */
  overrideOutbound?: true;
  /** Intentionally create the address rule paused, for later activation. */
  stageOnly?: true;
  /** Explicitly remove the address's outbound override in an assistant conversation. */
  inheritOutbound?: true;
  options?: GroupMailOptions;
}
export interface GroupMailReview {
  distributionEnabled: boolean;
  moderationPolicy: GroupModerationPolicy;
  selfJoin: boolean;
  total: number;
  complete: boolean;
  members: {
    name: string;
    role: GroupRole;
    hasMailbox: boolean;
    subscribed: boolean;
    personalOutbound: boolean;
    sendAs: "off" | "internal" | "external";
  }[];
}
export interface MailPolicyView {
  own: MailPolicyValues;
  effective: Required<MailPolicyValues>;
  sources: Record<keyof MailPolicyValues, { layer: string; names: string[] }>;
  version: string;
  options?: GroupMailOptions;
  address?: string;
  groupId?: string;
  matchedGroup?: { name: string; by: "exactEmail" | "id"; sameNameCount: number };
  review?: GroupMailReview;
  reviewHash?: string;
  targets?: { scope: MailPolicyTarget; id: string; name: string }[];
  identities?: GroupMailIdentity[];
}
export interface GroupMailIdentity {
  id: string;
  name: string;
  address: string;
  outbound: boolean;
  authority: "managers" | "members";
  groupOutbound: boolean;
}

/** A message to send. `send` is the id the workspace keeps until the outcome is known (MAIL-021). */
export interface OutgoingMessage {
  /** Keep list addresses in public headers, separate from the delivery envelope. */
  visibleRecipients?: { to: string[]; cc: string[] };
  send: string;
  /** The message's Message-ID, made by the workspace before it is submitted, so that a retry finds the first. */
  messageId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  /** Optional HTML body, used when appending mandatory organization legal signatures or formatting. */
  html?: string;
  /** The Message-ID this answers and the conversation's before it (RFC 5322, section 3.6.4). */
  inReplyTo?: string;
  references?: string[];
  /** Files to attach: ones the provider holds already, by blob, or new ones with their bytes. */
  attachments?: (MailAttachment | { name: string; type: string; bytes: Uint8Array })[];
  /** BP65: marks outbound email as sent or drafted by an AI assistant (adds X-Open-Workspace-AI-Generated header). */
  aiGenerated?: boolean;
  /** Optional safe outbound attribution headers (e.g. X-Open-Workspace-Acted-By, Auto-Submitted) set when sent by an agent (BP66). */
  headers?: Record<string, string>;
}

/** What became of one recipient when a send was submitted. Delivery after that is a delivery record's (E4). */
export interface RecipientOutcome {
  address: string;
  state: "accepted" | "refused";
  reply?: string;
  /** E4: the delivery the provider reported for this recipient, where it declares delivery status (MAIL-030). */
  status?: DeliveryStatus;
}

export const mailUndoSeconds = [5, 10, 15, 20, 30] as const;
export type MailUndoSeconds = typeof mailUndoSeconds[number];
export const DEFAULT_MAIL_UNDO_SECONDS: MailUndoSeconds = 15;
export const MAIL_UNDO_MS = DEFAULT_MAIL_UNDO_SECONDS * 1000;

export interface MailUndoPreference {
  workspace: string;
  member: string;
  organizationSeconds: MailUndoSeconds;
  personalSeconds: MailUndoSeconds | null;
  effectiveSeconds: MailUndoSeconds;
  version: number;
  lockedReason?: string;
}
export interface HeldSend { send: string; task: string; undoUntil: number; remainingMs: number }

export interface SendOutcome {
  send: string;
  messageId: string;
  /** The provider's id of the submission, where it gives one. */
  submission?: string;
  /** `submitted` when every recipient was accepted, `partial` when some were, `refused` when none was. */
  state: "submitted" | "partial" | "refused";
  recipients: RecipientOutcome[];
  /**
   * Set when a send tried again after a timeout found the message the first attempt had submitted, so it was not
   * submitted a second time (MAIL-021). Each recipient is then as the first submission left them, which the provider
   * no longer says: they are given as accepted.
   */
  found?: boolean;
  /**
   * The envelope id the message was submitted with (ENVID, RFC 3461), where the provider gives one: an opaque id, the
   * send's own where that is a UUID. The native mail server keeps it with the message in its outbox queue, which is how
   * delivery tracking finds the message there (MAIL-031). Recipients do not see it in the message; it comes back only in
   * delivery status notifications to the sender, as Original-Envelope-Id.
   */
  envId?: string;
}

/**
 * MAIL-030's states: waiting in the queue, waiting after a temporary failure, delivered to a mailbox of the mail
 * server itself, accepted by the receiving server, bounced; and unavailable where the provider says nothing (MAIL-031).
 */
export const deliveryStatuses = ["queued", "retrying", "delivered", "accepted", "bounced", "unavailable"] as const;
export type DeliveryStatus = (typeof deliveryStatuses)[number];
/** The states after which nothing changes any more. */
export const finalDeliveryStatuses: readonly DeliveryStatus[] = ["delivered", "accepted", "bounced", "unavailable"];

/** One recipient's delivery, as MAIL-030 names its states. Kept without content (MAIL-031). Built in E4. */
export interface DeliveryRecord {
  send: string;
  recipient: string;
  status: DeliveryStatus;
  reason?: string;
  /**
   * How many different answers the workspace saw from the mail server for this recipient: one for a delivery answered
   * at once, more for one that was tried again. JMAP gives no count of the server's own attempts.
   */
  attempts: number;
  /** When the record was last changed, in milliseconds since 1970. */
  at: number;
  /** When the workspace first saw an answer for this recipient. */
  firstAt?: number;
  /**
   * From the mail server's own queue, where it reports one (the native outbox queue, MAIL-031): how many times it
   * tried to deliver to this recipient, when it tries next, the queue entry's id, and the server that answered last.
   */
  tries?: number;
  nextAt?: number;
  queue?: string;
  host?: string;
}

/**
 * One recipient's delivery as a provider reports it now (MAIL-030, MAIL-031): its state with the server's answer for a
 * failure, and what the mail server's queue says of it where the provider reads one.
 */
export interface ReportedDelivery {
  recipient: string;
  status: DeliveryStatus;
  reason?: string;
  tries?: number;
  nextAt?: number;
  queue?: string;
  host?: string;
}

/** One sent message with each recipient's delivery, as Web Mail and Admin show it (MAIL-030). */
export interface MailDelivery {
  send: string;
  mailbox: string;
  messageId: string;
  /** Who sent it, by their id. */
  user: string;
  sentAt: number;
  /** `available` when the provider reported delivery; otherwise why not (MAIL-031, MAIL-032). */
  available: boolean;
  reason?: string;
  recipients: DeliveryRecord[];
}

/** An attached message (`.eml`) opened in the reader, under the same cleaning as any message (MAIL-040). */
export interface MailPreview {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  date?: number;
  text: string;
  /** Cleaned as `MailMessage.html` is; its inline pictures are given in place as data addresses. */
  html?: string;
  remote: number;
  /** Its own files, by their place in it, read with mail.attachment.get and `part`. */
  attachments: { part: string; name: string; type: string; size: number }[];
}

/** A message as a list shows it: who, what and when, never its body. */
export interface MailSummary {
  id: string;
  messageId?: string;
  from: string;
  to: string[];
  subject: string;
  /** When the provider received it: its arrival, never its Date header. */
  receivedAt: number;
  /** G7: when it says it was sent, from its own Date header, apart from when it arrived. */
  sent?: MailSentDate;
  preview: string;
  unread: boolean;
  /** The flag kept on this message at its provider. */
  starred?: boolean;
  /** The conversation it is in, and whether it has files attached (E2). */
  threadId?: string;
  hasAttachment?: boolean;
  /** Named MIME parts, without their contents. Inline body pictures are omitted from the list. */
  attachments?: MailAttachment[];
  /** Drive files referenced in the message, resolved for the current reader. */
  cards?: MailCard[];
  /** The labels it carries, by their ids, where the provider keeps labels. */
  labels?: string[];
}

/**
 * A label, as Gmail has them (support.google.com/mail/answer/118708): a name a message carries, any number of them per
 * message, besides its folder. On the native mail server a label is a custom folder without a system role; at Gmail it is a label of the person's own.
 */
export interface MailLabel { id: string; name: string; total?: number; unread?: number }
/** How many messages a folder holds and how many of them are unread. */
export interface MailFolderCount { folder: MailFolder; total: number; unread: number }
/** What mail.folder.list answers: each folder and label with its counts, where the provider counts. */
export interface MailFolderList { folders: MailFolderCount[]; labels: MailLabel[] }
/** Where a message goes: back to the inbox (also out of the Trash/Spam), out of it (archived), to Spam, or to the Trash. */
export const mailMoves = ["inbox", "archive", "spam", "trash"] as const;
export type MailMove = (typeof mailMoves)[number];

/**
 * A draft kept in the mailbox's Drafts at its provider (MAIL-023), as it is opened again to go on writing. Its id is
 * the message's in the mailbox, which changes each time it is saved, since a message's content does not change in
 * place (RFC 8621, section 4.6): each save answers the id to name next time.
 */
export interface MailDraft {
  groupFrom?: string;
  id: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  /** Optional sanitized HTML body when the draft uses rich formatting. */
  html?: string;
  /** Its files, which a later save or send keeps by naming their blobId. */
  attachments: MailAttachment[];
  /** The Message-ID it answers and the conversation's before it, for a reply. */
  inReplyTo?: string;
  references?: string[];
  savedAt: number;
}
/** A draft as a provider writes it. `messageId` is kept from save to save. */
export interface OutgoingDraft {
  visibleRecipients?: OutgoingMessage["visibleRecipients"];
  messageId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  /** Optional sanitized HTML body for rich-text drafts. */
  html?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: (MailAttachment | { name: string; type: string; bytes: Uint8Array })[];
  /** BP65: marks outbound email draft as sent or drafted by an AI assistant. */
  aiGenerated?: boolean;
  /** Optional safe outbound attribution headers written into RFC 5322 headers when present (BP66). */
  headers?: Record<string, string>;
}

/** Whether a provider answers now, and if not, why, for a person who can do something about it. */
export interface MailProviderState { configured: boolean; ready: boolean; reason?: string; server?: string }

/**
 * A provider. Calls name the organization and the mailbox; whether the caller may use that mailbox is the module's to
 * check before it asks (MAIL-004), so a provider never decides access.
 */
export type MailStarChange = (starred: boolean, set: (next: boolean) => Promise<void>) => Promise<void>;

export interface MailProvider {
  readonly kind: MailProviderKind;
  readonly abilities: MailAbilities;
  /** G7: what it keeps of a message's time and language, and where it keeps mail (GLB-054). */
  readonly regional?: MailRegionalAbilities;
  state(workspace: string): Promise<MailProviderState>;
  /** The newest messages of a mailbox's inbox. */
  list(workspace: string, mailbox: string, query: { limit: number }): Promise<MailSummary[]>;
  /**
   * Sends as the mailbox. With `retry`, a send that timed out before is looked for by its Message-ID first: one
   * submitted already is answered as found and not submitted again; one left unsubmitted is discarded (MAIL-021).
   */
  send(workspace: string, mailbox: string | MailboxAccess, message: OutgoingMessage, options?: { retry?: boolean; authorize?: () => Promise<void>; beforeSmtpData?: () => Promise<void> }): Promise<SendOutcome>;
  /** Conditions the provider cannot answer on its server, each with why (MAIL-027). The rest it answers. */
  readonly unsupportedConditions?: Partial<Record<MailCondition, string>>;
  /** Finds mail in a folder or the whole mailbox, on the provider's server (MAIL-027), newest first. */
  search(workspace: string, mailbox: MailboxAccess, query: MailSearch): Promise<ProviderMailPage>;
  /** The conversation a message is in, or nothing when the mailbox has no such message. */
  thread(workspace: string, mailbox: MailboxAccess, message: string): Promise<MailThread | undefined>;
  /** Marks messages read or unread. */
  mark(workspace: string, mailbox: MailboxAccess, messages: string[], seen: boolean): Promise<void>;
  /** Read just the flag and offer a setter that preserves all other flags of this message. */
  star?(workspace: string, mailbox: MailboxAccess, message: string, change: MailStarChange): Promise<void>;
  /** The bytes of a file of a message. */
  download(workspace: string, mailbox: MailboxAccess, attachment: MailAttachment): Promise<Uint8Array>;
  /** Shared mailboxes at the provider (MAIL-024): made, a member added or taken away, and given up. */
  createShared(workspace: string, address: string, name: string): Promise<void>;
  setSharedMember(workspace: string, shared: string, member: string, belongs: boolean): Promise<void>;
  removeShared(workspace: string, address: string): Promise<void>;
  /** Whether the provider holds a person's mailbox at this address, for binding it to someone. */
  hasMailbox(workspace: string, address: string): Promise<boolean>;
  /** Lists previously unseen inbox IDs and their delivery times without reading message bodies or file metadata. */
  inboxChanges?(workspace: string, mailbox: MailboxAccess, limit: number, known: ReadonlySet<string> | undefined): Promise<Pick<MailSummary, "id" | "receivedAt">[]>;
  /** Resolves when push stops. An absent implementation or a connection loss falls back to inbox polling. */
  watchInbox?(workspace: string, mailbox: MailboxAccess, signal: AbortSignal, listening: () => void, changed: () => void): Promise<void | "unsupported">;
  /**
   * E2: each folder and label with how many messages it holds and how many are unread, where it declares `counts`;
   * the labels alone, without counts, where it declares `labels` and not `counts`.
   */
  folders?(workspace: string, mailbox: MailboxAccess): Promise<MailFolderList>;
  /** E2: labels made, renamed and deleted, where it declares `labels`. Deleting one leaves its messages in All Mail. */
  createLabel?(workspace: string, mailbox: MailboxAccess, name: string): Promise<MailLabel>;
  renameLabel?(workspace: string, mailbox: MailboxAccess, label: string, name: string): Promise<MailLabel>;
  deleteLabel?(workspace: string, mailbox: MailboxAccess, label: string): Promise<void>;
  /** E2: labels put on messages and taken off them. */
  label?(workspace: string, mailbox: MailboxAccess, messages: string[], add: string[], remove: string[]): Promise<void>;
  /** E2: messages archived, moved to the Trash, or moved back to the inbox (also out of the Trash), where it declares `archive` and `trash`. */
  move?(workspace: string, mailbox: MailboxAccess, messages: string[], to: MailMove): Promise<void>;
  /**
   * E2: a draft written in the mailbox's Drafts, in place of the one named by `replaces`, which goes; answers its id
   * and files. Where it declares `drafts`.
   */
  saveDraft?(workspace: string, mailbox: MailboxAccess, draft: OutgoingDraft, replaces?: string): Promise<{ id: string; attachments: MailAttachment[] }>;
  /** E2: a draft thrown away. One that is gone already is not an error. */
  discardDraft?(workspace: string, mailbox: MailboxAccess, id: string): Promise<void>;
  /** E4: the message as it is, an RFC 5322 file (`.eml`), where the provider declares `original` (MAIL-040). */
  original?(workspace: string, mailbox: MailboxAccess, message: string): Promise<Uint8Array>;
  /**
   * E4: each recipient's delivery of a submission as the provider knows it now, where it declares `deliveryStatus`
   * (MAIL-030, MAIL-031). `envId` is the send outcome's, where it was submitted with one. Nothing when it no longer
   * knows the submission.
   */
  delivery?(workspace: string, mailbox: MailboxAccess, submission: string, envId?: string): Promise<ReportedDelivery[] | undefined>;
}

/** A shared mailbox as the workspace keeps it, with its members and their rights (MAIL-024). */
export interface SharedMailbox {
  address: string;
  name: string;
  provider: MailProviderKind;
  members: SharedMember[];
  moreMembers?: boolean;
  createdAt: number;
}
export interface SharedMember { user: string; name: string; read: boolean; sendAs: boolean; manage: boolean }

/** The link a sheet card carries: the workspace's address of a file (MAIL-050). `origin` is the workspace's own. */
export const mailCardLink = (origin: string, file: string) => `${origin.replace(/\/+$/, "")}/#/file/${encodeURIComponent(file)}`;
/** The files a text links to at the workspace's address, each with the line before its link as its title. */
export function cardLinksOf(text: string, origin: string): { file: string; link: string; title?: string }[] {
  const base = origin.replace(/\/+$/, "");
  const found: { file: string; link: string; title?: string }[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/https?:\/\/[^\s<>"']+/g)) {
      const link = match[0].replace(/[.,;:!?)\]]+$/, "");
      if (!link.startsWith(`${base}/#/file/`)) continue;
      let file: string;
      try { file = decodeURIComponent(link.slice(`${base}/#/file/`.length).split(/[/?#]/)[0]); } catch { continue; }
      if (!file || found.some((entry) => entry.file === file)) continue;
      const before = line.slice(0, match.index).replace(/[:\s]+$/, "").trim() || lines[index - 1]?.trim();
      found.push({ file, link, ...(before && !/^https?:/.test(before) ? { title: before } : {}) });
    }
  });
  return found;
}

export const MAIL_ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** The most a message's files may weigh together, as Gmail allows: 25 MB (support.google.com/mail/answer/6584). */
export const MAIL_ATTACHMENTS_LIMIT = 25 * 1024 * 1024;

/** What `mail.status.get` answers, for anyone in the organization. */
export interface MailStatus {
  writing?: Availability;
  assistant?: Availability;
  /** Whether this deployment offers self-hosted mail at all. */
  selfHosted: boolean;
  mode: MailMode;
  configured: boolean;
  ready: boolean;
  reason?: string;
  provider?: MailProviderKind;
  abilities: MailAbilityState[];
  /** Where the caller may connect a mailbox of their own (E3): Gmail, Microsoft 365, IMAP with SMTP. */
  connect?: MailConnectOption[];
  /** BP40: whether the organization allows members to connect and sync external mail accounts. */
  externalAccountsAllowed?: boolean;
  /** Whether the inbox is strictly advertising-free (no ads or ad trackers). */
  adFree?: boolean;
  /** Effective attachment byte limits and mandatory legal signature indicator. */
  limits?: { outboundAttachmentBytes: number; inboundAttachmentBytes: number };
  /** Active mandatory organization legal signature notice, if configured. */
  legalSignature?: string;
  /** Whether an organization-wide outgoing SMTP gateway is configured and enabled. */
  gatewayEnabled?: boolean;
}

/** What `mail.admin.overview.get` answers, for the organization's administrators (MAIL-010). */
export interface MailOverview extends MailStatus {
  /** Where the instance is reached from the workspace's server. Never its credentials. */
  address?: string;
  domains: string[];
  /** Verified company domains registered in Admin › Account › Domains. */
  verifiedDomains?: { domain: string; verified: boolean; onMailServer: boolean }[];
  accounts: number;
  /** In test mode, the demonstration mailboxes (MAIL-011). */
  testMailboxes: { address: string; name: string }[];
  /** The command that sets up the local test on the machine the workspace runs on. */
  testCommand: string;
  /** Who has which mailbox on the instance, as administrators bound them (E2). */
  bindings?: { user: string; name: string; address: string; retained?: true; active?: boolean }[];
  /** Present when another page of the requested administrator view is available. */
  moreAccounts?: boolean;
  serviceSenders?: { serviceAccount: string; name: string; address: string }[];
  /**
   * The mailboxes people connect themselves (E3): the address the organization's applications at Google and Microsoft
   * send people back to, whether each application is set, the IMAP servers allowed, and how many are connected.
   */
  connected?: {
    allowed?: boolean;
    allowedProviders?: MailConnectKind[];
    redirectUri: string;
    providers: (MailConnectOption & { application?: boolean })[];
    imapServers: string[];
    accounts: { user: string; name: string; address: string; provider: MailConnectKind; state: "active" | "reconnect"; sync?: MailExternalSync }[];
  };
}

/** One step of a connection test and how it went. */
export interface MailCheck { step: "session" | "domains" | "send" | "receive" | "outside"; ok: boolean; detail?: string }
export interface MailConnectionTest { ok: boolean; mode: MailMode; checks: MailCheck[] }

export const MAIL_TEST_COMMAND = "ows add mail --test";

const string = (description: string) => ({ type: "string", description });

/** What Mail publishes (EVT-05). */
export const mailEvents: EventDefinition[] = [{
  type: "mail.import.changed", version: 1, resource: "mail.mailbox",
  description: "An administrator scheduled or completed a change to a mailbox migration. Mailbox owners can receive its state; only administrators can look up the pair.",
  data: { type: "object", additionalProperties: false, required: ["id", "revision", "state"],
    properties: { id: string("The migration ID."), revision: { type: "integer" }, state: string("The migration state.") } },
}, {
  type: "mail.connection.tested", version: 1,
  description: "An administrator tested the organization's mail instance. In test mode the test sent a message from Alice to Bob and one outside the demonstration domain, which must be refused.",
  data: {
    type: "object", required: ["mode", "ok"],
    properties: {
      mode: { type: "string", enum: [...mailModes], description: "The mode the instance was tested in." },
      ok: { type: "boolean", description: "Whether every check passed." },
      failed: { type: "array", items: { type: "string" }, description: "The checks that did not pass: session, domains, send, receive or outside." },
      address: string("The instance's address as the workspace reaches it."),
    },
  },
}, {
  type: "mail.message.sent", version: 1, resource: "mail.mailbox",
  description: "Someone sent a message from a mailbox they may send as: a new one, a reply or a forward. Carries the send's id and its Message-ID, never its subject or text; read the message with the sender's or a member's own rights.",
  data: {
    type: "object", required: ["mailbox", "send", "messageId", "kind", "state", "recipients"],
    properties: {
      mailbox: string("The mailbox it was sent from: its address."),
      send: string("The send's id, which a retry names to be sure it is not sent twice."),
      messageId: string("The message's Message-ID."),
      kind: { type: "string", enum: ["new", "reply", "forward"], description: "Whether it is a new message, a reply or a forward." },
      state: { type: "string", enum: ["submitted", "partial", "refused"], description: "Whether the mail server took it for every recipient, some or none." },
      recipients: { type: "integer", description: "How many recipients it was addressed to." },
      shared: { type: "boolean", description: "Whether it was sent as a shared mailbox, by one of its members, or as a mailbox delegated to the sender." },
      draft: string("The draft it was written in, kept in the mailbox's Drafts until it was sent and now gone."),
    },
  },
}, {
  type: "mail.message.marked", version: 1, resource: "mail.mailbox",
  description: "Someone marked messages of a mailbox read or unread.",
  data: {
    type: "object", required: ["mailbox", "messages", "seen"],
    properties: {
      mailbox: string("The mailbox's address."),
      messages: { type: "array", items: { type: "string" }, description: "The messages' ids in the mailbox." },
      seen: { type: "boolean", description: "True for read, false for unread." },
    },
  },
}, {
  type: "mail.message.starred", version: 1, resource: "mail.mailbox", flowSubjectRead: true,
  description: "A message in a mailbox was starred or unstarred.",
  data: {
    type: "object", required: ["mailbox", "message", "starred"],
    properties: {
      mailbox: string("The mailbox's address."), message: string("The message's id in that mailbox."), starred: { type: "boolean" },
    },
  },
}, {
  type: "mail.binding.changed", version: 1, resource: "mail.mailbox",
  description: "An administrator gave a person a mailbox on the organization's mail server, or took it away.",
  data: {
    type: "object", required: ["user", "address", "bound"],
    properties: {
      user: string("The person's id."), address: string("The mailbox's address."),
      bound: { type: "boolean", description: "True when the person has it now, false when it was taken away." },
    },
  },
}, {
  type: "mail.sender.changed", version: 1, resource: "mail.mailbox",
  description: "An administrator assigned or revoked an existing organization sending address for an organization's reviewed workflow.",
  data: { type: "object", required: ["serviceAccount", "address", "bound"], properties: {
    serviceAccount: string("The service account."), address: string("The dedicated sending address."), bound: { type: "boolean" },
  } },
}, {
  type: "mail.mailbox.retained", version: 1, resource: "mail.mailbox",
  description: "An administrator gave a successor read-only access to the leaver's original organization mailbox after checking its mail folders.",
  data: { type: "object", required: ["former", "successor", "address", "via", "account", "readOnly", "sessionDrain"], properties: {
    former: string("The former member."), successor: string("The successor."), address: string("The retained address."), via: string("The successor's own mailbox."),
    account: string("The original server account id."), readOnly: { type: "boolean" }, sessionDrain: { type: "string", enum: ["operator"] },
  } },
}, {
  type: "mail.shared.created", version: 1, resource: "mail.mailbox",
  description: "An administrator made a shared mailbox, such as support@, which members open with their own accounts.",
  data: { type: "object", required: ["address", "name"], properties: { address: string("The shared mailbox's address."), name: string("Its name as the menu of mailboxes shows it.") } },
}, {
  type: "mail.shared.member.changed", version: 1, resource: "mail.mailbox",
  description: "Someone who manages a shared mailbox changed what a member may do there: read its mail, send as its address, manage its members. All three false means the member was taken away.",
  data: {
    type: "object", required: ["address", "user", "read", "sendAs", "manage"],
    properties: {
      address: string("The shared mailbox's address."), user: string("The member's id."),
      read: { type: "boolean", description: "Whether they may read its mail." }, sendAs: { type: "boolean", description: "Whether they may send as its address." },
      manage: { type: "boolean", description: "Whether they may manage its members." },
    },
  },
}, {
  type: "mail.account.changed", version: 1, resource: "mail.mailbox",
  description: "A person connected a mailbox of their own at Gmail, Microsoft 365 or by IMAP, or opened one the provider shares with them; its provider stopped taking the credential and it waits to be reconnected; or it was removed, by the person or by an administrator. Never carries a credential.",
  data: {
    type: "object", required: ["user", "address", "provider", "state"],
    properties: {
      user: string("The person's id."), address: string("The mailbox's address."),
      provider: { type: "string", enum: ["gmail", "microsoft", "imap"], description: "Where the mailbox lives." },
      kind: { type: "string", enum: ["personal", "shared", "delegated"], description: "The person's own, one Microsoft 365 shares with them, or one delegated to them in Gmail." },
      state: { type: "string", enum: ["connected", "reconnect", "removed"], description: "connected: it works; reconnect: the person signs in or gives the password again; removed: it is gone from the workspace." },
    },
  },
}, {
  type: "mail.external.connected", version: 1, resource: "mail.mailbox",
  description: "A person connected or reconnected an external mailbox (Gmail, Microsoft 365, or IMAP). Never carries credentials or tokens.",
  data: {
    type: "object", required: ["user", "address", "provider", "kind"],
    properties: {
      user: string("The person's id."), address: string("The external mailbox address."),
      provider: { type: "string", enum: ["gmail", "microsoft", "imap"], description: "The external mail provider." },
      kind: { type: "string", enum: ["personal", "shared", "delegated"], description: "Personal, shared, or delegated external mailbox." },
    },
  },
}, {
  type: "mail.external.disconnected", version: 1, resource: "mail.mailbox",
  description: "A person or organization administrator disconnected an external mailbox, wiping its sealed credentials and local sync metadata.",
  data: {
    type: "object", required: ["user", "address", "provider", "kind"],
    properties: {
      user: string("The person's id."), address: string("The disconnected external mailbox address."),
      provider: { type: "string", enum: ["gmail", "microsoft", "imap"], description: "The external mail provider." },
      kind: { type: "string", enum: ["personal", "shared", "delegated"], description: "Personal, shared, or delegated external mailbox." },
    },
  },
}, {
  type: "mail.external.synced", version: 1, resource: "mail.mailbox",
  description: "An external mailbox completed an explicit sync with its provider, updating folder and message counts without storing message content or credentials.",
  data: {
    type: "object", required: ["user", "address", "provider", "status", "inboxTotal", "inboxUnread", "folderCount", "syncedAt"],
    properties: {
      user: string("The person's id."), address: string("The synced external mailbox address."),
      provider: { type: "string", enum: ["gmail", "microsoft", "imap"], description: "The external mail provider." },
      status: { type: "string", enum: [...mailExternalSyncStatuses], description: "Resulting sync status." },
      inboxTotal: { type: "integer", description: "Total inbox messages reported by the provider." },
      inboxUnread: { type: "integer", description: "Unread inbox messages reported by the provider." },
      folderCount: { type: "integer", description: "Number of folders/labels discovered." },
      syncedAt: { type: "integer", description: "Sync timestamp in milliseconds since 1970." },
    },
  },
}, {
  type: "mail.external.policy.changed", version: 1,
  description: "An organization administrator updated the organization policy governing external mail accounts and allowed providers.",
  data: {
    type: "object", required: ["allowed", "providers"],
    properties: {
      allowed: { type: "boolean", description: "Whether external mail accounts are allowed organization-wide." },
      providers: { type: "array", items: { type: "string", enum: ["gmail", "microsoft", "imap"] }, description: "External mail providers permitted by the organization." },
    },
  },
}, {
  type: "mail.delivery.changed", version: 1, resource: "mail.mailbox",
  description: "What became of a sent message for one recipient changed, as the mail server reported it: queued, retrying after a temporary failure, delivered to a mailbox of the server, accepted by the receiving server, or bounced. Carries the send's id, its Message-ID and the recipient, never the subject or text (MAIL-030, MAIL-062).",
  data: {
    type: "object", required: ["mailbox", "send", "messageId", "recipient", "status"],
    properties: {
      mailbox: string("The mailbox it was sent from."), send: string("The send's id."), messageId: string("The message's Message-ID."),
      recipient: string("The recipient's address."),
      status: { type: "string", enum: [...deliveryStatuses], description: "queued, retrying, delivered, accepted, bounced or unavailable." },
      reason: string("The mail server's answer for a failure, where it gave one."),
    },
  },
}, {
  type: "mail.undo.preference.changed", version: 1, resource: "workspace.setting",
  description: "A member changed their personal cancellation window for future outgoing messages.",
  data: { type: "object", required: ["version"], properties: { version: { type: "integer" } } },
}, {
  type: "mail.outbox.changed", version: 1, resource: "mail.mailbox",
  description: "A message entered its undo window or its author cancelled it before submission.",
  data: { type: "object", required: ["mailbox", "send", "state"], properties: {
    mailbox: string("The sending mailbox."), send: string("The send ID."), state: { enum: ["waiting", "cancelled"] },
  } },
}, {
  type: "mail.draft.changed", version: 1, resource: "mail.mailbox",
  description: "A draft in a mailbox's Drafts was saved (a new one, or written again in place of the one named by replaces), sent, or discarded. Carries the draft's id, never its subject or text; read it with mail.draft.get.",
  data: {
    type: "object", required: ["mailbox", "draft", "state"],
    properties: {
      mailbox: string("The mailbox's address."), draft: string("The draft's id in the mailbox."),
      state: { type: "string", enum: ["saved", "sent", "discarded"], description: "saved: it is in Drafts with this id; sent: it went and is no longer a draft; discarded: it was thrown away." },
      replaces: string("For a draft saved again: the id it had before, which is gone."),
    },
  },
}, {
  type: "mail.message.arrived", version: 1, resource: "mail.mailbox",
  description: "New mail arrived in a mailbox's inbox while Web Mail or a program watched it (mail.mailbox.watch). Carries the new messages' ids, never their senders, subjects or text; read them with mail.message.search or mail.thread.get.",
  data: {
    type: "object", required: ["mailbox", "messages"],
    properties: {
      mailbox: string("The mailbox's address."),
      messages: { type: "array", items: { type: "string" }, description: "The new messages' ids in the mailbox, newest first." },
    },
  },
}, {
  type: "mail.message.moved", version: 1, resource: "mail.mailbox",
  description: "Someone archived messages of a mailbox, moved them to the Trash, or moved them back to the inbox (which also takes them out of the Trash).",
  data: {
    type: "object", required: ["mailbox", "messages", "to"],
    properties: {
      mailbox: string("The mailbox's address."), messages: { type: "array", items: { type: "string" }, description: "The messages' ids in the mailbox." },
      to: { type: "string", enum: [...mailMoves], description: "inbox: back in the inbox; archive: out of the inbox, still in All Mail; trash: in the Trash, until restored." },
    },
  },
}, {
  type: "mail.message.labeled", version: 1, resource: "mail.mailbox",
  description: "Someone put labels on messages of a mailbox or took them off.",
  data: {
    type: "object", required: ["mailbox", "messages", "add", "remove"],
    properties: {
      mailbox: string("The mailbox's address."), messages: { type: "array", items: { type: "string" }, description: "The messages' ids in the mailbox." },
      add: { type: "array", items: { type: "string" }, description: "The labels put on, by their ids." }, remove: { type: "array", items: { type: "string" }, description: "The labels taken off, by their ids." },
    },
  },
}, {
  type: "mail.label.changed", version: 1, resource: "mail.mailbox",
  description: "Someone made a label in a mailbox, renamed one, or deleted one; a deleted label's messages stay in All Mail.",
  data: {
    type: "object", required: ["mailbox", "label", "state"],
    properties: {
      mailbox: string("The mailbox's address."), label: string("The label's id."), name: string("Its name, once made or renamed."),
      state: { type: "string", enum: ["created", "renamed", "deleted"], description: "What became of it." },
    },
  },
}, {
  type: "mail.shared.removed", version: 1, resource: "mail.mailbox",
  description: "An administrator removed a shared mailbox from the workspace: nobody opens it here any longer. Its mail stays on the mail server.",
  data: { type: "object", required: ["address"], properties: { address: string("The shared mailbox's address.") } },
}, ...mailCoreEvents, ...mailImportJobEvents, ...mailDeliverabilityEvents];
