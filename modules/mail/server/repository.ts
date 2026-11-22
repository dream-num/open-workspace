import type { DeliveryRecord, ImportFailure, ImportFolderCount, ImportState, InstanceMode, MailboxKind, ProviderKind, SendState } from "@open-workspace/mail-contracts";
import { token } from "@open-workspace/server-core/module";

/*
 * What the mail module keeps (modules/mail/DESIGN.md, Data). The mail itself stays with its provider: the workspace
 * keeps each organization's instance, the mailboxes it bound with the references of their sealed credentials, who
 * may use each and how, the state of each send with the delivery of its recipients, the organization's provider
 * applications, and imports of old mail with what each copied. Never a body, a subject of an import, or a key.
 * Every record carries its organization. SQL is in platform/database; `memory.ts` answers the same in a process.
 */

/** The organization's Stalwart instance (MAIL-002, MAIL-010). */
export interface InstanceRecord {
  workspace: string;
  mode: Exclude<InstanceMode, "off">;
  /** The JMAP address, such as http://127.0.0.1:8080. */
  address: string;
  /** The administrator's account at Stalwart, and the reference of its sealed secret. */
  adminUser: string;
  secretRef: string;
  domains: string[];
  health?: { at: number; ok: boolean; message?: string; version?: string };
  /** In test mode: the instance this server runs itself, under its data directory (MAIL-011). */
  local?: { directory: string; port: number; recoveryPort: number; smtpPort: number; imapPort: number };
  testAddresses?: string[];
  /** The task that sets the local test up, while it runs. */
  task?: string;
  version: number;
  changedAt: number;
  changedBy: string;
}

export interface MailboxRecord {
  workspace: string;
  id: string;
  provider: ProviderKind;
  kind: MailboxKind;
  address: string;
  name: string;
  /** What the provider signs it in as: a Stalwart account's name, an IMAP user. */
  login?: string;
  /** The reference of its sealed credential: a password, or OAuth tokens as JSON. */
  secretRef?: string;
  /** The provider's own settings: IMAP and SMTP servers, Gmail's or Microsoft's account. Never a secret. */
  settings?: Record<string, unknown>;
  state: "ok" | "reconnect";
  /** Made by the local test, on the demonstration domain. */
  test?: boolean;
  /** The provider's id of the account, where it has one. */
  accountId?: string;
  createdAt: number;
  createdBy: string;
}

/** Who may use a mailbox, and how (MAIL-022, MAIL-024). The owner of a personal mailbox may do everything. */
export interface AccessRecord {
  workspace: string;
  mailbox: string;
  user: string;
  name: string;
  read: boolean;
  sendAs: boolean;
  manage: boolean;
  owner: boolean;
  changedAt: number;
  changedBy: string;
}

/** One send (MAIL-021) and the delivery of each recipient (MAIL-030), without the message. */
export interface SendRecord {
  workspace: string;
  id: string;
  mailbox: string;
  user: string;
  userName: string;
  from: string;
  messageId: string;
  subject?: string;
  recipients: string[];
  state: SendState;
  reason?: string;
  submissionId?: string;
  emailId?: string;
  delivery: DeliveryRecord[];
  createdAt: number;
  updatedAt: number;
}

/** The organization's application at a provider, and which mailboxes its people may bind there (MAIL-007). */
export interface ProviderRecord {
  workspace: string;
  provider: ProviderKind;
  enabled: boolean;
  clientId?: string;
  secretRef?: string;
  tenant?: string;
  servers?: string[];
  version: number;
  changedAt: number;
  changedBy: string;
}

/** An import of old mail (MAIL-100 to MAIL-107). */
export interface ImportRecord {
  workspace: string;
  id: string;
  source: { address: string; host: string; port: number; security: "tls" | "starttls" | "none"; login: string; secretRef?: string; binding?: string; kind: "password" | "oauth" };
  target: { mailbox: string; address: string };
  state: ImportState;
  reason?: string;
  current?: string;
  folders: ImportFolderCount[];
  failures: ImportFailure[];
  indexed: boolean;
  engine: "workspace" | "vandelay";
  task?: string;
  /** Retry only these, by folder and UID, when asked to run the failed again. */
  onlyFailed?: boolean;
  createdBy: { id: string; name: string };
  createdAt: number;
  endedAt?: number;
  version: number;
}

/** One source message an import has dealt with: copied, or failed with its reason. Never its content. */
export interface ImportItem {
  workspace: string;
  importId: string;
  folder: string;
  uidValidity: number;
  uid: number;
  /** What tells it apart in the target: its Message-ID, or a hash of its content without one. */
  key: string;
  emailId?: string;
  state: "copied" | "failed";
  reason?: string;
  size: number;
}

/** A person's sign-in at Google or Microsoft in progress, found again by its `state` when they come back. */
export interface PendingSignIn {
  state: string;
  workspace: string;
  user: string;
  userName: string;
  provider: "gmail" | "microsoft";
  verifier: string;
  /** The address the provider sends the person back to, which the code is exchanged with again. */
  redirect?: string;
  createdAt: number;
}

export interface SendFilter { user?: string; mailbox?: string; since?: number; limit: number }

export interface MailRepository {
  instance(workspace: string): Promise<InstanceRecord | undefined>;
  instances(): Promise<InstanceRecord[]>;
  putInstance(record: InstanceRecord): Promise<void>;
  removeInstance(workspace: string): Promise<void>;

  mailboxes(workspace: string): Promise<MailboxRecord[]>;
  mailbox(workspace: string, id: string): Promise<MailboxRecord | undefined>;
  putMailbox(record: MailboxRecord): Promise<void>;
  /** Removes a mailbox with everyone's access to it. */
  removeMailbox(workspace: string, id: string): Promise<void>;

  /** Access rows, of one mailbox or of one person, or both. */
  access(workspace: string, filter: { mailbox?: string; user?: string }): Promise<AccessRecord[]>;
  putAccess(record: AccessRecord): Promise<void>;
  removeAccess(workspace: string, mailbox: string, user: string): Promise<void>;

  send(workspace: string, id: string): Promise<SendRecord | undefined>;
  /** Newest first. */
  sends(workspace: string, filter: SendFilter): Promise<SendRecord[]>;
  putSend(record: SendRecord): Promise<void>;
  /** Forgets sends older than `before`, as the organization's retention says (MAIL-031). Answers how many. */
  forgetSends(workspace: string, before: number): Promise<number>;

  providers(workspace: string): Promise<ProviderRecord[]>;
  putProvider(record: ProviderRecord): Promise<void>;

  imports(workspace: string): Promise<ImportRecord[]>;
  import(workspace: string, id: string): Promise<ImportRecord | undefined>;
  putImport(record: ImportRecord): Promise<void>;
  importItems(workspace: string, importId: string): Promise<ImportItem[]>;
  putImportItem(item: ImportItem): Promise<void>;

  putPending(record: PendingSignIn): Promise<void>;
  /** The sign-in under `state`, taken once: a second call answers nothing. */
  takePending(state: string): Promise<PendingSignIn | undefined>;

  atomically<T>(change: (store: MailRepository) => Promise<T>): Promise<T>;
}

export const MAIL_REPOSITORY = token<MailRepository>("mail.repository", "the mail module's instances, mailboxes, access, sends and imports");
