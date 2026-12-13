import type {
  MailAttachment, MailFolderList, MailLabel, MailMove, MailPage, MailProvider, MailSearch, MailStarChange,
  MailMessage, MailSummary, MailThread, MailboxAccess, OutgoingDraft, OutgoingMessage, ReportedDelivery, RetainedMailAccess,
  SelfHostedProviderKind, SendOutcome,
} from "@open-workspace/mail-contracts";
import type { SenderSignature } from "@open-workspace/mail-contracts/signature";
import type { VacationReply, VacationUpdate } from "@open-workspace/mail-contracts/vacation";

/*
 * Unified contract for the organization's self-hosted mail backend (`open-workspace-mail`, provider `"native"`, decision 0105).
 */

/** One message the workspace sends of its own accord through `OUTBOUND_MAIL`. */
export interface OwnMessage {
  from: { address: string; name?: string };
  to: string;
  subject: string;
  text: string;
  language?: string;
  calendar?: { method: string; content: string };
}

export interface SelfHostedInboundInput {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  folder: "inbox" | "spam" | "trash";
  attachments?: { name: string; type: string; bytes: Uint8Array }[];
  headers?: Record<string, string>;
}

export interface SelfHostedImportInput {
  /** Original RFC 5322 bytes when the source supplies a complete message. */
  raw?: Buffer;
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
}

export interface SelfHostedAppPassword {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt?: number;
}

export type SearchMessage = Pick<MailMessage, "id" | "subject" | "from" | "to" | "cc" | "bcc" | "folders" | "text" | "html" | "receivedAt">;

export interface SelfHostedMailboxClient {
  domains(): Promise<{ id: string; name: string }[]>;
  accounts(): Promise<{ id: string; address: string; name: string }[]>;
  ensureDomain(domainName: string): Promise<{ id: string; name: string }>;
  createUserMailbox(address: string, name?: string): Promise<void>;
  setAlias(targetAddress: string, aliasAddress: string, present: boolean): Promise<void>;
  hasMailbox(address: string): Promise<boolean>;
  createShared(address: string, name: string): Promise<void>;
  setSharedMember(shared: string, member: string, belongs: boolean): Promise<void>;
  removeShared(address: string): Promise<void>;
  deliverInbound(address: string, input: SelfHostedInboundInput): Promise<{ id: string; messageId: string }>;
  importMessage(address: string, input: SelfHostedImportInput): Promise<{ id: string; folderId: string; targetFolder: string }>;
  welcomeLocal(address: string, id: string, message: { subject: string; text: string; language: string }, retry?: boolean): Promise<void>;
  submitOwn(message: OwnMessage): Promise<{ submission: string; envId: string }>;
  dkimRecords(domain: string): Promise<{ selector: string; value: string }[]>;
  retainedAccess(address: string, via: string): Promise<RetainedMailAccess>;
  importTarget(address: string): Promise<{ url: string; account: string; user: string; password: string }>;
  signature(address: string): Promise<{
    get(): Promise<SenderSignature>;
    set(expectedState: string, text: string, authorize: () => Promise<void>): Promise<SenderSignature>;
  }>;
  vacation(address: string): Promise<{
    get(): Promise<VacationReply>;
    update(input: VacationUpdate, authorize: () => Promise<void>): Promise<VacationReply>;
  }>;
  list(address: string, limit: number): Promise<MailSummary[]>;
  watchInbox(access: MailboxAccess, signal: AbortSignal, listening: () => void, changed: () => void): Promise<void | "unsupported">;
  search(access: MailboxAccess, query: MailSearch): Promise<MailPage>;
  thread(access: MailboxAccess, id: string): Promise<MailThread | undefined>;
  /** Undefined lets older mail servers keep using their live conversation reads. */
  searchDetails?(access: MailboxAccess, messageIds: string[]): Promise<SearchMessage[] | undefined>;
  mark(access: MailboxAccess, ids: string[], seen: boolean): Promise<void>;
  star(access: MailboxAccess, id: string, change: MailStarChange): Promise<void>;
  folders(access: MailboxAccess): Promise<MailFolderList>;
  createLabel(access: MailboxAccess, name: string): Promise<MailLabel>;
  renameLabel(access: MailboxAccess, label: string, name: string): Promise<MailLabel>;
  deleteLabel(access: MailboxAccess, label: string): Promise<void>;
  label(access: MailboxAccess, ids: string[], add: string[], remove: string[]): Promise<void>;
  move(access: MailboxAccess, ids: string[], to: MailMove): Promise<void>;
  saveDraft(access: MailboxAccess, draft: OutgoingDraft, replaces?: string): Promise<{ id: string; attachments: MailAttachment[] }>;
  discardDraft(access: MailboxAccess, id: string): Promise<void>;
  download(access: MailboxAccess, attachment: MailAttachment): Promise<Uint8Array>;
  send(mailbox: string | MailboxAccess, message: OutgoingMessage, options?: { retry?: boolean; authorize?: () => Promise<void> }): Promise<SendOutcome>;
  delivery(access: MailboxAccess, submission: string, envId?: string): Promise<ReportedDelivery[] | undefined>;
  original(access: MailboxAccess, id: string): Promise<Uint8Array | undefined>;
  /** Optional external-client app password management supported by the native Rust backend (decision 0105). */
  appPasswords?(userId: string): {
    list(): Promise<SelfHostedAppPassword[]>;
    create(name: string): Promise<SelfHostedAppPassword & { secret: string }>;
    revoke(id: string): Promise<void>;
    revokeAll(): Promise<void>;
  };
}

export interface SelfHostedMailBackend extends MailProvider {
  readonly kind: SelfHostedProviderKind;
  client(workspace: string): Promise<SelfHostedMailboxClient>;
}
