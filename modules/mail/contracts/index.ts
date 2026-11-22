/*
 * What Mail's page and its server agree on (docs/requirements-mail.md, decision 0027): the providers and what each
 * can do, the mailboxes a person may use with their rights, folders, conversations and messages, a send and the
 * delivery of each of its recipients, a local test instance, and an import of old mail. The capabilities `mail.*`
 * answer with these shapes over HTTP, MCP, the command line and flows alike; the routes below carry what is not JSON.
 * Types, constants and pure functions only: this package depends on the core alone.
 */

/** Where a mailbox lives (MAIL-001). */
export type ProviderKind = "stalwart" | "gmail" | "microsoft" | "imap";
export const providerKinds: readonly ProviderKind[] = ["stalwart", "gmail", "microsoft", "imap"];

/** A condition of a search (MAIL-027). `text` matches anywhere: sender, recipients, subject and body. */
export type SearchCondition = "from" | "to" | "subject" | "body" | "text" | "after" | "before" | "hasAttachment";
export const searchConditions: readonly SearchCondition[] = ["from", "to", "subject", "body", "text", "after", "before", "hasAttachment"];

/**
 * What a provider can do, declared once by the provider (MAIL-001, CON-01, COM-08). What it cannot do is shown
 * unavailable with the reason, never imitated: `unsupported` gives that reason for each ability and condition it lacks.
 */
export interface ProviderAbilities {
  sharedMailboxes: boolean;
  sendAs: boolean;
  deliveryStatus: boolean;
  serverSearch: boolean;
  push: boolean;
  original: boolean;
  manageAccounts: boolean;
  /** The search conditions the provider answers on its server. */
  search: SearchCondition[];
  /** Why an ability or a condition is missing, keyed by its name. */
  unsupported: Record<string, string>;
}

export type MailboxKind = "personal" | "shared" | "delegated";

/** What a person may do with a mailbox (MAIL-024): read its mail, send as its address, manage its members. */
export interface MailboxRights { read: boolean; sendAs: boolean; manage: boolean }

/** A mailbox as one person sees it: one entry of the menu of mailboxes (MAIL-022). */
export interface MailboxView {
  id: string;
  address: string;
  name: string;
  kind: MailboxKind;
  provider: ProviderKind;
  rights: MailboxRights;
  /** `reconnect`: the credential stopped working, and the person binds it again (MAIL-007). */
  state: "ok" | "reconnect";
  abilities: ProviderAbilities;
  /** Mail kept only in the workspace's test instance, on the demonstration domain (MAIL-011). */
  test?: boolean;
}

/** The roles a folder can have, from JMAP (RFC 8621, section 2) and IMAP's special use (RFC 6154). */
export type FolderRole = "inbox" | "sent" | "drafts" | "trash" | "junk" | "archive" | "important" | "all" | "flagged";
export const folderRoles: readonly FolderRole[] = ["inbox", "sent", "drafts", "trash", "junk", "archive", "important", "all", "flagged"];

export interface Folder {
  id: string;
  name: string;
  role?: FolderRole;
  parentId?: string;
  total: number;
  unread: number;
}

export interface Address { name?: string; email: string }

/** One message in a list: enough to draw its row (docs/ui/mail.md, The inbox). */
export interface MessageSummary {
  id: string;
  threadId: string;
  folderIds: string[];
  from: Address[];
  to: Address[];
  subject: string;
  /** The first words of the body, as the provider gives them. */
  preview: string;
  receivedAt: number;
  unread: boolean;
  starred: boolean;
  hasAttachment: boolean;
  size: number;
}

/** A conversation in a list: its newest message, how many it holds, and whether any is unread or starred. */
export interface ThreadSummary extends MessageSummary {
  count: number;
  /** Everyone who wrote in it, oldest first, for the sender's cell ("Alice, me 3"). */
  participants: Address[];
}

export interface Attachment {
  /** The provider's id of the part's bytes, read through `mailRoutes.blob`. */
  blobId: string;
  name: string;
  type: string;
  size: number;
  /** A picture shown inside the body, by its Content-ID. */
  cid?: string;
  inline: boolean;
}

/**
 * A sheet, document or presentation shared in a message (MAIL-050): only its title and its link travel with the
 * message. Web Mail draws the card for each reader, asking Drive as that reader.
 */
export interface FileCard { fileId: string; title: string; url: string }

/** What protects a message, said no stronger than it holds (MAIL-064). */
export interface Protection {
  /** In transit: `tls` where the provider says it was, `unknown` where it cannot say, `local` within one server. */
  transport: "tls" | "local" | "unknown";
  /** Where it is stored: encrypted by the server where it declares it, otherwise unknown. */
  atRest: "encrypted" | "unknown";
  endToEnd: false;
}

export interface Message extends MessageSummary {
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  /** The `Message-ID` header without its brackets. */
  messageId?: string;
  inReplyTo?: string[];
  references?: string[];
  /** The body as HTML, cleaned on the server (MAIL-060): no script, form, handler or outside style sheet. */
  html?: string;
  text?: string;
  attachments: Attachment[];
  /** How many remote pictures were held back; `mailRoutes.remote` fetches one through the workspace on request. */
  remoteContent: number;
  cards: FileCard[];
  protection: Protection;
}

/** What a search or a list asks for (MAIL-027). All the conditions given hold together. */
export interface MailQuery {
  mailbox: string;
  folder?: string;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  text?: string;
  /** Received at or after, and before, in milliseconds since 1970. */
  after?: number;
  before?: number;
  hasAttachment?: boolean;
  starred?: boolean;
  unread?: boolean;
  position?: number;
  limit?: number;
}

export interface ThreadPage { mailbox: string; threads: ThreadSummary[]; position: number; total: number }

/** A file going with a message: uploaded through `mailRoutes.upload` first, or a message attached as `.eml`. */
export interface OutgoingAttachment { blobId: string; name: string; type: string; size: number }

/** One send (MAIL-021). `sendId` is the caller's: sending again with it never sends twice. */
export interface SendInput {
  mailbox: string;
  sendId: string;
  /** The address it goes out as: the mailbox's own unless the caller may send as another it can choose. */
  from?: string;
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  text: string;
  html?: string;
  attachments?: OutgoingAttachment[];
  /** Messages of a mailbox the caller may read, attached as `.eml` files (MAIL-040). */
  messages?: { mailbox: string; id: string }[];
  cards?: FileCard[];
  /** The message replied to, for the headers that keep a conversation together. */
  replyTo?: string;
  /** A draft it was written in, removed once sent. */
  draft?: string;
}

export type SendState = "submitting" | "submitted" | "failed" | "unknown";

/** What happened to a send for one recipient (MAIL-030). */
export type DeliveryStatus = "queued" | "retrying" | "delivered" | "accepted" | "bounced" | "unavailable";
export const deliveryStatuses: readonly DeliveryStatus[] = ["queued", "retrying", "delivered", "accepted", "bounced", "unavailable"];

export interface DeliveryRecord {
  recipient: string;
  status: DeliveryStatus;
  /** The receiving server's answer or the reason of a failure; never the message itself. */
  reason?: string;
  attempts?: number;
  updatedAt?: number;
}

export interface SendView {
  id: string;
  mailbox: string;
  /** The address it went out as. */
  from: string;
  /** Who sent it: the person, also when it went out as a shared address (MAIL-024). */
  sender: { id: string; name: string };
  subject?: string;
  messageId: string;
  state: SendState;
  reason?: string;
  recipients: string[];
  delivery: DeliveryRecord[];
  createdAt: number;
  updatedAt: number;
}

/** The organization's own Stalwart instance (MAIL-010). */
export type InstanceMode = "off" | "test" | "connected";

export interface InstanceView {
  mode: InstanceMode;
  /** Whether self-hosted mail is offered by this deployment at all (MAIL-003). */
  available: boolean;
  /** The JMAP address the server reaches it at; shown, never its credential. */
  address?: string;
  domains: string[];
  health?: { at: number; ok: boolean; message?: string; version?: string };
  /** In test mode: the demonstration addresses (MAIL-011). */
  testAddresses?: string[];
  /** The local test being set up, as a task to follow. */
  task?: string;
  version: number;
}

/** A mailbox of the organization as its administrators manage it. */
export interface MailboxEntry {
  id: string;
  address: string;
  name: string;
  kind: MailboxKind;
  provider: ProviderKind;
  state: "ok" | "reconnect";
  members: { user: string; name: string; rights: MailboxRights; owner: boolean }[];
  createdAt: number;
}

/** The organization's application at Google or Microsoft, and which providers and servers its people may bind (MAIL-007). */
export interface ProviderSetting {
  provider: ProviderKind;
  enabled: boolean;
  /** Google and Microsoft: the application's id; its secret is only said to be set. */
  clientId?: string;
  secretSet?: boolean;
  /** Microsoft: the directory (tenant) the application is registered in. */
  tenant?: string;
  /** IMAP with SMTP: the servers people may bind, by host name. */
  servers?: string[];
  version: number;
}

/** An import of old mail (MAIL-100 to MAIL-107). */
export type ImportState = "ready" | "running" | "stopped" | "failed" | "done" | "ended";

export interface ImportFolderCount {
  folder: string;
  /** The target folder it lands in, by role or by name. */
  target: string;
  /** On the source, by its `STATUS`; in the target, by `Email/query`. */
  source: number;
  inTarget: number;
  copied: number;
  skipped: number;
  failed: number;
}

/** A failure without content: never a subject, a sender or a body (MAIL-103, MAIL-106). */
export interface ImportFailure { folder: string; uid: number; size: number; reason: string }

export interface ImportView {
  id: string;
  /** The source's full address and server; its credential is only said to be set. */
  source: { address: string; host: string; port: number; security: "tls" | "starttls" | "none"; credential: "binding" | "given" | "erased" };
  target: { mailbox: string; address: string };
  state: ImportState;
  reason?: string;
  /** The folder being copied now. */
  current?: string;
  folders: ImportFolderCount[];
  failures: ImportFailure[];
  totals: { source: number; copied: number; skipped: number; failed: number };
  /** Whether the target's search has indexed what was copied (MAIL-027). */
  indexed: boolean;
  engine: "workspace" | "vandelay";
  task?: string;
  createdBy: { id: string; name: string };
  createdAt: number;
  endedAt?: number;
}

/** The domain of the local test (MAIL-011): `.test` is reserved and never reaches the internet (RFC 2606). */
export const TEST_DOMAIN = "openworkspace.test";
export const TEST_PEOPLE = ["alice", "bob"] as const;
export const testAddress = (who: string) => `${who}@${TEST_DOMAIN}`;

/** The attribute that marks a link in a message as a file card, beside the link's address (MAIL-050). */
export const CARD_ATTRIBUTE = "data-open-workspace-card";

const API = "/workspace-api/mail";
/** A part of an address: a route's parameter (`:mailbox`) as it is, a value encoded. */
const part = (value: string) => (value.startsWith(":") ? value : encodeURIComponent(value));
/** What is not JSON: bytes of attachments and originals, uploads, remote pictures, and the providers' sign-in. */
export const mailRoutes = {
  /** GET the bytes of an attachment or an inline picture, read as the caller: `?name=` names the download. */
  blob: (mailbox: string, blobId: string) => `${API}/mailboxes/${part(mailbox)}/blobs/${part(blobId)}`,
  /** POST the bytes of a file to attach, as `application/octet-stream` with `?name=` and `?type=`; answers an `OutgoingAttachment`. */
  upload: (mailbox: string) => `${API}/mailboxes/${part(mailbox)}/blobs`,
  /** GET a message as `.eml` (MAIL-040). */
  original: (mailbox: string, message: string) => `${API}/mailboxes/${part(mailbox)}/messages/${part(message)}/original`,
  /** GET a remote picture of a message through the workspace (MAIL-060): `?url=` names one the message holds. */
  remote: (mailbox: string, message: string) => `${API}/mailboxes/${part(mailbox)}/messages/${part(message)}/remote`,
  /** GET: where a person's consent at Google or Microsoft comes back to (MAIL-007). */
  oauthCallback: (provider: "gmail" | "microsoft") => `${API}/oauth/${provider}/callback`,
} as const;

/** Whether an address is a mailbox address the workspace accepts. */
export const isAddress = (text: string) => /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(text.trim());

/** The domain of an address, in lower case. */
export const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).trim().toLowerCase();

/** An address as a header shows it: `"Alice" <alice@openworkspace.test>`, or the address alone. */
export const formatAddress = (address: Address) =>
  address.name ? `"${address.name.replace(/["\\]/g, "")}" <${address.email}>` : address.email;

/** Addresses typed in a field, separated by commas or semicolons: `Alice <alice@x.test>, bob@x.test`. */
export function parseAddresses(text: string): Address[] {
  const found: Address[] = [];
  for (const part of text.split(/[,;]/).map((each) => each.trim()).filter(Boolean)) {
    const named = /^(.*)<([^>]+)>$/.exec(part);
    const email = (named ? named[2] : part).trim();
    const name = named?.[1].trim().replace(/^"|"$/g, "").trim();
    found.push(name ? { name, email } : { email });
  }
  return found;
}
