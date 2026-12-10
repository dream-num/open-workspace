import type { ExecutionContext } from "@open-workspace/core/context";
import type { ImportSourceServer, MailImportView } from "@open-workspace/core/mail-import";
import type {
  DeliveryStatus, MailBlockedAction, MailConnectKind, MailExternalSyncStatus, MailImportFolderProgress, MailImportItemError, MailImportItemState, MailImportJobState, MailImportProviderPreset, MailImportScope, MailImportSourceKind, MailOrgRuleAction, MailOrgRuleConditions, MailProviderKind, MailRuleDirection, MailSecurity, MailServerAddress, RetainedMailAccess, SendOutcome,
} from "@open-workspace/mail-contracts";
import { token } from "@open-workspace/server-core/module";

/*
 * What Mail keeps in the workspace's database (E2; modules/mail/DESIGN.md, "Data"): which person has which mailbox,
 * the shared mailboxes with their members' rights, and each send until its outcome is known. The mail itself stays
 * with its provider; nothing here holds a subject, a body or a file.
 */

export type ImapFeatures = Record<"drafts" | "push" | "archive" | "trash", boolean>;

/** A person's own mailbox at a provider, as an administrator gave it to them (MAIL-007, MAIL-010). */
export interface MailBindingRecord {
  workspace: string;
  user: string;
  address: string;
  provider: MailProviderKind;
  state: "active" | "reconnect";
  createdAt: number;
  /**
   * E3: what a mailbox a person connected themselves holds besides. `secret` is the reference of its sealed credential
   * (an OAuth grant or a password for applications), never the credential; `kind` says whether it is their own or one
   * the provider shares with them, reached through `via`; `server` the IMAP and SMTP servers; `reason` why it waits to
   * be reconnected.
   */
  secret?: string;
  kind?: "personal" | "shared" | "delegated" | "organization-sender";
  /** The administrator’s current organization sending grant; a new assignment gets a new id. */
  senderGrant?: string;
  via?: string;
  /** The leaver and immutable JMAP account identities for a retained, read-only Stalwart binding. */
  retained?: RetainedMailAccess & { former: string };
  name?: string;
  /** `auth` is `oauth` for servers signed in to with a token (E3's second part); a password for applications otherwise. */
  server?: { imap: MailServerAddress; smtp: MailServerAddress; user: string; auth?: "password" | "oauth"; features?: ImapFeatures };
  reason?: string;
}

/**
 * A sign-in at Google or Microsoft a person started and has not finished (E3): found by the hash of the state the
 * provider sends back, valid until `expiresAt`, once. `verifier` is the reference of the sealed PKCE verifier; for an
 * IMAP server's sign-in service, of the verifier sealed with the mailbox and the servers it is for.
 */
export interface MailSignInRecord {
  workspace: string;
  id: string;
  user: string;
  provider: "gmail" | "microsoft" | "imap";
  verifier: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
}

/** A shared mailbox such as support@ (MAIL-024). */
export interface SharedMailboxRecord {
  workspace: string;
  address: string;
  name: string;
  provider: MailProviderKind;
  createdBy: string;
  createdAt: number;
}

/** What one member may do in a shared mailbox: what the workspace says, which the provider is brought in line with. */
export interface SharedMemberRecord {
  workspace: string;
  address: string;
  user: string;
  read: boolean;
  sendAs: boolean;
  manage: boolean;
  updatedAt: number;
}

/**
 * One send (MAIL-021), kept from before it is submitted until its outcome is known, so that the same send tried again
 * is never submitted twice. `fingerprint` tells the same send from another one given the same id.
 */
export interface MailSendRecord {
  workspace: string;
  id: string;
  user: string;
  mailbox: string;
  from: string;
  messageId: string;
  kind: "new" | "reply" | "forward";
  fingerprint: string;
  state: "pending" | SendOutcome["state"];
  outcome?: SendOutcome;
  createdAt: number;
  updatedAt: number;
}

/**
 * What became of one recipient of a send (E4; MAIL-030, MAIL-031): the mail server's state and answer, never anything
 * of the message. Kept with its send for as long as the organization's administrators set.
 */
export interface MailDeliveryRecord {
  workspace: string;
  send: string;
  recipient: string;
  status: DeliveryStatus;
  reason?: string;
  attempts: number;
  firstAt: number;
  updatedAt: number;
  /** From the mail server's queue, where it reports one (migration 224): its tries, next try, entry and last server. */
  tries?: number;
  nextAt?: number;
  queue?: string;
  host?: string;
}

/** Finding sends with delivery records (MAIL-030): any of these together, newest first. Addresses match in part. */
export interface MailDeliverySearch {
  from?: string;
  recipient?: string;
  messageId?: string;
  /** Only the sends of these mailboxes. */
  mailboxes?: string[];
  after?: number;
  before?: number;
  limit: number;
}

export interface MailImportRecord extends MailImportView {
  /** Only enrollments made by the member can be managed from their Web Mail. */
  personal?: true;
  sourceServer?: ImportSourceServer;
  /** The immutable native-worker source version selected by the workspace revision comparison. */
  sourceVersion?: string;
  /** Only the private worker stores this source version’s renewable grant. */
  renewableSource?: true;
  workspace: string;
  sourceOwner: string;
  createdBy: string;
  /** Random, deployment-private archive ID. Two workspaces can choose the same public import ID. */
  archive: string;
}

/** A short-lived reservation for a single provider message. No credentials or message contents. */
export interface MailStarOperation {
  version: string;
  leaseUntil: number;
  event: string;
  starred: boolean;
  changing: boolean;
  origin: Pick<ExecutionContext, "actor" | "requestId" | "correlationId" | "causationId">;
}

/** BP22: an alias address pointing to a primary organization mailbox. */
export interface MailAliasRecord {
  workspace: string;
  alias: string;
  mailbox: string;
  createdBy: string;
  createdAt: number;
}

/** BP22: an organization-wide mail filtering rule evaluated before send or delivery. */
export interface MailOrgRuleRecord {
  workspace: string;
  id: string;
  name: string;
  direction: MailRuleDirection;
  enabled: boolean;
  priority: number;
  conditions: MailOrgRuleConditions;
  action: MailOrgRuleAction;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** BP22: a personally blocked sender address or @domain for one user. */
export interface MailBlockedSenderRecord {
  workspace: string;
  user: string;
  sender: string;
  action: MailBlockedAction;
  createdAt: number;
}

/** BP23: an organization bulk migration or member personal mail import job. Never holds plaintext credentials. */
export interface MailImportJobRecord {
  workspace: string;
  id: string;
  scope: MailImportScope;
  sourceKind: MailImportSourceKind;
  provider?: MailImportProviderPreset;
  name: string;
  ownerId: string;
  createdBy: string;
  sourceHost?: string;
  sourcePort?: number;
  sourceSecurity?: MailSecurity;
  folderMap: Record<string, string>;
  state: MailImportJobState;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  messagesCopied: number;
  messagesSkipped: number;
  messagesFailed: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

/** BP23: one mailbox item inside a mail import job, with sealed credential ref and idempotent dedup keys. */
export interface MailImportItemRecord {
  workspace: string;
  jobId: string;
  id: string;
  sourceAddress: string;
  sourceUser: string;
  targetAddress: string;
  targetUser: string;
  /** Sealed secret ref in SECRETS; erased on completion/cancellation and never exposed in views. */
  secretRef?: string;
  state: MailImportItemState;
  folders: MailImportFolderProgress[];
  /** Deterministic hashes of already-imported (folder, messageId/uid) pairs for idempotent resumption. */
  importedKeys: string[];
  messagesCopied: number;
  messagesSkipped: number;
  messagesFailed: number;
  errors: MailImportItemError[];
  lastError?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

/** BP40: persisted non-secret sync metadata for a connected external mailbox. */
export interface MailExternalSyncRecord {
  workspace: string;
  user: string;
  address: string;
  provider: MailConnectKind;
  status: MailExternalSyncStatus;
  lastSyncedAt?: number;
  inboxTotal: number;
  inboxUnread: number;
  folderCount: number;
  cursor?: string;
  lastError?: string;
  updatedAt: number;
}

export interface MailHold {
  workspace: string;
  send: string;
  owner: string;
  mailbox: string;
  draft?: string;
  task: string;
  undoUntil: number;
  fingerprint: string;
  state: "waiting" | "sending" | "cancelled" | "finished";
  /** Sealed private input, erased when cancelled or finished. */
  sealed?: string;
  /** Set immediately before SMTP DATA leaves the process; a lost final reply cannot be retried safely. */
  smtpStarted?: boolean;
}

export interface MailRepository {
  hold(workspace: string, send: string): Promise<MailHold | undefined>;
  holdByTask(workspace: string, task: string): Promise<MailHold | undefined>;
  heldDraft(workspace: string, mailbox: string, draft: string): Promise<boolean>;
  putHold(record: MailHold, expected: MailHold["state"] | null): Promise<boolean>;
  starOperation(workspace: string, key: string): Promise<MailStarOperation | undefined>;
  /** Insert, replace or remove only the expected revision. */
  putStarOperation(workspace: string, key: string, expected: string | null, next?: MailStarOperation): Promise<boolean>;
  importRecord(workspace: string, id: string): Promise<MailImportRecord | undefined>;
  imports(workspace: string): Promise<MailImportRecord[]>;
  /** Insert when expected is null; otherwise replace this exact revision. */
  putImport(record: MailImportRecord, expected: number | null): Promise<boolean>;
  /** People's mailboxes: one person's, oldest first, or the organization's. */
  bindings(workspace: string, user?: string): Promise<MailBindingRecord[]>;
  /** Adds a binding or replaces what it holds; one there already keeps when it was made. */
  putBinding(binding: MailBindingRecord): Promise<void>;
  /** Answers whether there was one to remove. */
  removeBinding(workspace: string, user: string, address: string): Promise<boolean>;
  sharedMailboxes(workspace: string): Promise<SharedMailboxRecord[]>;
  sharedMailbox(workspace: string, address: string): Promise<SharedMailboxRecord | undefined>;
  /** Adds a shared mailbox; answers false when the organization has it already. */
  addSharedMailbox(shared: SharedMailboxRecord): Promise<boolean>;
  /** Removes a shared mailbox and its members. */
  removeSharedMailbox(workspace: string, address: string): Promise<void>;
  /** A shared mailbox's members, by their ids. */
  members(workspace: string, address: string): Promise<SharedMemberRecord[]>;
  /** The shared mailboxes one person is a member of. */
  memberships(workspace: string, user: string): Promise<SharedMemberRecord[]>;
  /** Adds a member or changes their rights. */
  putMember(member: SharedMemberRecord): Promise<void>;
  removeMember(workspace: string, address: string, user: string): Promise<void>;
  send(workspace: string, id: string): Promise<MailSendRecord | undefined>;
  /** Keeps a new send; answers false when one with its id is there already. */
  addSend(send: MailSendRecord): Promise<boolean>;
  /** Changes a send's state and outcome. */
  updateSend(send: MailSendRecord): Promise<void>;
  removeSend(workspace: string, id: string): Promise<void>;
  /** Keeps a sign-in a person started at Google or Microsoft (E3). */
  addSignIn(signIn: MailSignInRecord): Promise<void>;
  /** Takes a sign-in by its state's hash: answers it and removes it, so that it is finished once. */
  takeSignIn(id: string, workspace?: string, user?: string): Promise<MailSignInRecord | undefined>;
  /** Removes the sign-ins that expired before a time, and answers them, so that their sealed verifiers are forgotten. */
  expiredSignIns(before: number): Promise<MailSignInRecord[]>;
  /** E4: a send by the Message-ID the workspace gave it, sent from a mailbox. */
  sendByMessageId(workspace: string, mailbox: string, messageId: string): Promise<MailSendRecord | undefined>;
  /** E4: a send's delivery records, by recipient. */
  deliveries(workspace: string, send: string): Promise<MailDeliveryRecord[]>;
  /** E4: adds a recipient's delivery record or changes it. */
  putDelivery(record: MailDeliveryRecord): Promise<void>;
  /** E4: the sends that have delivery records, by any conditions together, newest first. */
  searchDeliveries(workspace: string, search: MailDeliverySearch): Promise<MailSendRecord[]>;
  /** E4: forgets the sends made before a time, with their delivery records; answers how many sends went. */
  pruneSends(workspace: string, before: number): Promise<number>;
  /** BP22: alias addresses for a mailbox or the whole organization. */
  aliases(workspace: string, mailbox?: string): Promise<MailAliasRecord[]>;
  alias(workspace: string, aliasAddress: string): Promise<MailAliasRecord | undefined>;
  addAlias(record: MailAliasRecord): Promise<boolean>;
  removeAlias(workspace: string, aliasAddress: string): Promise<boolean>;
  /** BP22: organization mail filtering rules, ordered by priority ascending then id. */
  orgRules(workspace: string): Promise<MailOrgRuleRecord[]>;
  orgRule(workspace: string, id: string): Promise<MailOrgRuleRecord | undefined>;
  putOrgRule(rule: MailOrgRuleRecord): Promise<void>;
  removeOrgRule(workspace: string, id: string): Promise<boolean>;
  /** BP22: personal blocked senders list per user. */
  blockedSenders(workspace: string, user: string): Promise<MailBlockedSenderRecord[]>;
  putBlockedSender(record: MailBlockedSenderRecord): Promise<void>;
  removeBlockedSender(workspace: string, user: string, sender: string): Promise<boolean>;
  /** BP23: organization bulk migration and personal mail import jobs & per-mailbox items. */
  importJobs(workspace: string, filter?: { scope?: MailImportScope; ownerId?: string }): Promise<MailImportJobRecord[]>;
  importJob(workspace: string, id: string): Promise<MailImportJobRecord | undefined>;
  putImportJob(job: MailImportJobRecord): Promise<void>;
  importItems(workspace: string, jobId: string): Promise<MailImportItemRecord[]>;
  importItem(workspace: string, jobId: string, id: string): Promise<MailImportItemRecord | undefined>;
  putImportItem(item: MailImportItemRecord): Promise<void>;
  /** BP40: persisted non-secret sync state for connected external mailboxes. */
  externalSyncs(workspace: string, user?: string): Promise<MailExternalSyncRecord[]>;
  externalSync(workspace: string, user: string, address: string): Promise<MailExternalSyncRecord | undefined>;
  putExternalSync(record: MailExternalSyncRecord): Promise<void>;
  removeExternalSync(workspace: string, user: string, address: string): Promise<boolean>;
  atomically<T>(change: (store: MailRepository) => Promise<T>): Promise<T>;
}

export const MAIL_REPOSITORY = token<MailRepository>("mail.repository", "where Mail keeps people's mailboxes, shared mailboxes and sends");
