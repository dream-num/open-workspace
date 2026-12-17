import * as nodeCrypto from "node:crypto";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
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
  /** The leaver and immutable mailbox identities for a retained, read-only organization mailbox binding. */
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

/** Application-specific password record for external IMAP/POP/SMTP client authentication (never stores plaintext). */
export interface MailAppPasswordRecord {
  id: string;
  workspace: string;
  user: string;
  name: string;
  prefix: string;
  secretHash: string;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export interface MailAppPasswordRow {
  id: string;
  workspace_id: string;
  user_id: string;
  name: string;
  prefix: string;
  secret_hash: string;
  created_at: number | string;
  last_used_at: number | string | null;
  revoked_at: number | string | null;
}

export const appPasswordValues = (record: MailAppPasswordRecord) => [
  record.id, record.workspace, record.user, record.name, record.prefix, record.secretHash,
  record.createdAt, record.lastUsedAt ?? null, record.revokedAt ?? null,
];

export const appPasswordRow = (row: MailAppPasswordRow): MailAppPasswordRecord => ({
  id: row.id,
  workspace: row.workspace_id,
  user: row.user_id,
  name: row.name,
  prefix: row.prefix,
  secretHash: row.secret_hash,
  createdAt: Number(row.created_at),
  ...(row.last_used_at !== null && row.last_used_at !== undefined ? { lastUsedAt: Number(row.last_used_at) } : {}),
  ...(row.revoked_at !== null && row.revoked_at !== undefined ? { revokedAt: Number(row.revoked_at) } : {}),
});

type NodeArgon2Callback = (
  algorithm: "argon2d" | "argon2i" | "argon2id",
  parameters: {
    message: string | Uint8Array;
    nonce: string | Uint8Array;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
  },
  callback: (err: Error | null, derivedKey: Buffer) => void,
) => void;

const nodeArgon2 = (nodeCrypto as unknown as { argon2?: NodeArgon2Callback }).argon2;
if (!nodeArgon2) {
  throw new Error("Node.js 24 built-in crypto.argon2 is required.");
}
const argon2Async = promisify(nodeArgon2);
const ARGON2ID_MEMORY_KIB = 19456;
const ARGON2ID_PASSES = 2;
const ARGON2ID_PARALLELISM = 1;
const ARGON2ID_TAG_LENGTH = 32;

/** Extracts the non-secret prefix used to index `mail_app_passwords` lookups. */
export function extractAppPasswordPrefix(secret: string): string {
  const match = /^(owap_[0-9a-f]{8})_/.exec(secret);
  return match ? match[1] : secret.slice(0, 12);
}

/** Hashes an app password with Node 24's built-in Argon2id and returns a standard PHC string. */
export async function hashAppPassword(secret: string): Promise<string> {
  const nonce = randomBytes(16);
  const derived = await argon2Async("argon2id", {
    message: secret,
    nonce,
    memory: ARGON2ID_MEMORY_KIB,
    passes: ARGON2ID_PASSES,
    parallelism: ARGON2ID_PARALLELISM,
    tagLength: ARGON2ID_TAG_LENGTH,
  });
  const saltB64 = nonce.toString("base64").replace(/=+$/, "");
  const tagB64 = Buffer.from(derived).toString("base64").replace(/=+$/, "");
  return `$argon2id$v=19$m=${ARGON2ID_MEMORY_KIB},t=${ARGON2ID_PASSES},p=${ARGON2ID_PARALLELISM}$${saltB64}$${tagB64}`;
}

/** Verifies an app password secret against a standard Argon2id PHC string in constant time. */
export async function verifyAppPasswordHash(secret: string, phc: string): Promise<boolean> {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(phc);
  if (!match) return false;
  const memory = Number(match[1]);
  const passes = Number(match[2]);
  const parallelism = Number(match[3]);
  if (!Number.isSafeInteger(memory) || memory < 1024 || memory > 524288) return false;
  if (!Number.isSafeInteger(passes) || passes < 1 || passes > 64) return false;
  if (!Number.isSafeInteger(parallelism) || parallelism < 1 || parallelism > 16) return false;
  const nonce = Buffer.from(match[4], "base64");
  const expected = Buffer.from(match[5], "base64");
  if (nonce.length < 8 || expected.length < 16 || expected.length > 128) return false;
  const actual = await argon2Async("argon2id", {
    message: secret,
    nonce,
    memory,
    passes,
    parallelism,
    tagLength: expected.length,
  });
  return timingSafeEqual(Buffer.from(actual), expected);
}

export type MailGroupRoute = import("@open-workspace/mail-contracts").MailPolicyValues & import("@open-workspace/mail-contracts").GroupMailOptions & {
  workspace: string; groupId: string; address: string; version: number;
};
export interface MailReplyRoute {
  workspace: string;
  address: string;
  messageId: string;
  peers: string[];
  externalSender?: string;
  messageDigest?: string;
  members?: string[];
  groupId?: string;
  topicId?: string;
  createdAt: number;
}

export interface MailRepository {
  groupRoutes(workspace: string): Promise<MailGroupRoute[]>;
  groupRoute(address: string): Promise<MailGroupRoute | undefined>;
  putGroupRoute(route: MailGroupRoute, expected: number): Promise<boolean>;
  replyRoute(workspace: string, address: string, messageId: string): Promise<MailReplyRoute | undefined>;
  putReplyRoute(route: MailReplyRoute): Promise<boolean>;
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
  /** Decision 0105: per-user application passwords for external IMAP/POP/SMTP clients. */
  listAppPasswords(workspace: string, user: string): Promise<MailAppPasswordRecord[]>;
  appPasswordsByPrefix(prefix: string): Promise<MailAppPasswordRecord[]>;
  createAppPassword(record: MailAppPasswordRecord): Promise<void>;
  verifyAppPassword(prefix: string, secret: string): Promise<MailAppPasswordRecord | undefined>;
  revokeAppPassword(workspace: string, user: string, id: string, revokedAt: number): Promise<boolean>;
  revokeAllAppPasswords(workspace: string, user: string, revokedAt: number): Promise<number>;
  touchAppPassword(workspace: string, id: string, usedAt: number): Promise<void>;
  /** Cross-workspace lookups for internal mail-gateway routing/auth when workspace is inferred from address. */
  bindingsByAddress(address: string): Promise<MailBindingRecord[]>;
  sharedMailboxByAddress(address: string): Promise<SharedMailboxRecord[]>;
  aliasByAddress(aliasAddress: string): Promise<MailAliasRecord[]>;
  atomically<T>(change: (store: MailRepository) => Promise<T>): Promise<T>;
}

export const MAIL_REPOSITORY = token<MailRepository>("mail.repository", "where Mail keeps people's mailboxes, shared mailboxes and sends");
