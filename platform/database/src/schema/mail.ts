import type {
  MailAliasRecord, MailBindingRecord, MailBlockedSenderRecord, MailDeliveryRecord, MailDeliverySearch, MailExternalSyncRecord, MailImportItemRecord, MailImportJobRecord, MailOrgRuleRecord, MailSendRecord, MailSignInRecord, SharedMailboxRecord, SharedMemberRecord,
} from "@open-workspace/mail-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Mail (modules/mail, E2; modules/mail/DESIGN.md, "Data"): which person has which mailbox, the shared mailboxes with
 * their members' rights, and each send until its outcome is known. No subject, body or file is kept here: the mail
 * stays with its provider. A send's outcome is JSON text, per recipient: the address and the mail server's answer.
 */
const tables = (big: string) => `
  CREATE TABLE mail_bindings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    address TEXT NOT NULL,
    provider TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, address)
  );
  CREATE INDEX mail_bindings_address ON mail_bindings (workspace_id, address);
  CREATE TABLE mail_shared (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, address)
  );
  CREATE TABLE mail_shared_members (
    workspace_id TEXT NOT NULL,
    address TEXT NOT NULL,
    user_id TEXT NOT NULL,
    can_read INTEGER NOT NULL,
    can_send INTEGER NOT NULL,
    can_manage INTEGER NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, address, user_id),
    FOREIGN KEY (workspace_id, address) REFERENCES mail_shared (workspace_id, address) ON DELETE CASCADE
  );
  CREATE INDEX mail_shared_members_user ON mail_shared_members (workspace_id, user_id);
  CREATE TABLE mail_sends (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    mailbox TEXT NOT NULL,
    from_address TEXT NOT NULL,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL,
    outcome TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
`;

/** E2's one step: people's mailboxes, shared mailboxes with their members, and sends. */
export const mailMigration: Migration = { id: 200, name: "people's mailboxes, shared mailboxes with their members, and sends kept until their outcome is known", sqlite: tables("INTEGER"), postgres: tables("BIGINT") };

/*
 * E3: a mailbox a person connects at Gmail, Microsoft 365 or by IMAP keeps the reference of its sealed credential
 * (never the credential), whether it is theirs or shared with them and through which, its servers as JSON, its name
 * and why it waits to be reconnected. A sign-in started at Google or Microsoft is kept by the hash of its state until
 * it comes back or expires, with the reference of its sealed PKCE verifier.
 */
const connected = (big: string) => `
  ALTER TABLE mail_bindings ADD COLUMN secret_ref TEXT;
  ALTER TABLE mail_bindings ADD COLUMN kind TEXT;
  ALTER TABLE mail_bindings ADD COLUMN via TEXT;
  ALTER TABLE mail_bindings ADD COLUMN name TEXT;
  ALTER TABLE mail_bindings ADD COLUMN server TEXT;
  ALTER TABLE mail_bindings ADD COLUMN reason TEXT;
  CREATE TABLE mail_sign_ins (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    verifier TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    created_at ${big} NOT NULL,
    expires_at ${big} NOT NULL
  );
  CREATE INDEX mail_sign_ins_expiry ON mail_sign_ins (expires_at);
`;

/** E3's step: mailboxes people connect themselves, and the sign-ins they start at Google and Microsoft. */
export const mailConnectedMigration: Migration = { id: 205, name: "mailboxes people connect at Gmail, Microsoft 365 or by IMAP, and their sign-ins", sqlite: connected("INTEGER"), postgres: connected("BIGINT") };

/*
 * E4: what became of each recipient of a send, as the mail server reported it (MAIL-030, MAIL-031): its state, the
 * server's answer for a failure, how many answers were seen, when. Nothing of the message. Found with its send by
 * sender, recipient, time or Message-ID; forgotten with it once older than the organization's administrators set.
 */
const delivery = (big: string) => `
  CREATE TABLE mail_delivery (
    workspace_id TEXT NOT NULL,
    send_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    attempts INTEGER NOT NULL,
    first_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, send_id, recipient),
    FOREIGN KEY (workspace_id, send_id) REFERENCES mail_sends (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX mail_delivery_recipient ON mail_delivery (workspace_id, recipient);
  CREATE INDEX mail_sends_created ON mail_sends (workspace_id, created_at);
  CREATE INDEX mail_sends_message ON mail_sends (workspace_id, message_id);
`;

/** E4's step: each recipient's delivery of a send. */
export const mailDeliveryMigration: Migration = { id: 208, name: "each recipient's delivery of a sent message, without its content", sqlite: delivery("INTEGER"), postgres: delivery("BIGINT") };

const queue = (big: string) => `
  ALTER TABLE mail_delivery ADD COLUMN tries INTEGER;
  ALTER TABLE mail_delivery ADD COLUMN next_at ${big};
  ALTER TABLE mail_delivery ADD COLUMN queue_id TEXT;
  ALTER TABLE mail_delivery ADD COLUMN host TEXT;
`;
/** E4's step: what the mail server's own queue says of each recipient (MAIL-031), beside its JMAP delivery status. */
export const mailQueueMigration: Migration = { id: 224, name: "what the mail server's queue says of each recipient's delivery", sqlite: queue("INTEGER"), postgres: queue("BIGINT") };

const mailImports = `CREATE TABLE mail_imports (
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  id TEXT NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (workspace_id,id)
);`;
export const mailImportMigration: Migration = { id: 285, name: "private per-workspace mail migration jobs", sqlite: mailImports, postgres: mailImports };

const mailHolds = `CREATE TABLE mail_send_holds (
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  id TEXT NOT NULL, mailbox TEXT NOT NULL, draft TEXT, state TEXT NOT NULL, record TEXT NOT NULL, task TEXT NOT NULL UNIQUE, undo_until BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE UNIQUE INDEX mail_send_holds_active_draft ON mail_send_holds(workspace_id, mailbox, draft)
  WHERE draft IS NOT NULL AND state IN ('waiting','sending');`;
export const mailHoldMigration: Migration = { id: 827, name: "hold outgoing mail during the undo window", sqlite: mailHolds, postgres: mailHolds };

const mailStarOperations = `CREATE TABLE mail_star_operations (
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  id TEXT NOT NULL, revision TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`;
export const mailStarMigration: Migration = { id: 313, name: "recover pending provider message flag changes", sqlite: mailStarOperations, postgres: mailStarOperations };

/*
 * BP22: mailbox aliases, organization mail filtering rules, and per-user blocked senders.
 */
const corePolicies = (big: string) => `
  CREATE TABLE mail_aliases (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    alias_address TEXT NOT NULL,
    target_address TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, alias_address)
  );
  CREATE INDEX mail_aliases_target ON mail_aliases (workspace_id, target_address);
  CREATE TABLE mail_org_rules (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    direction TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    priority INTEGER NOT NULL,
    conditions TEXT NOT NULL,
    action TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX mail_org_rules_priority ON mail_org_rules (workspace_id, priority, id);
  CREATE TABLE mail_blocked_senders (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    action TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, sender)
  );
`;
export const mailCorePoliciesMigration: Migration = {
  id: 455, name: "mail aliases, organization filtering rules, and personal blocked senders",
  sqlite: corePolicies("INTEGER"), postgres: corePolicies("BIGINT"),
};

/*
 * BP23: bulk organization mail import jobs and member personal mail import jobs with per-mailbox progress and
 * idempotent resumption checkpoints. Both tables cascade on workspace deletion.
 */
const importJobsTables = (big: string) => `
  CREATE TABLE mail_import_jobs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    scope TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    provider TEXT,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    source_host TEXT,
    source_port INTEGER,
    source_security TEXT,
    folder_map TEXT NOT NULL,
    state TEXT NOT NULL,
    total_items INTEGER NOT NULL,
    completed_items INTEGER NOT NULL,
    failed_items INTEGER NOT NULL,
    messages_copied INTEGER NOT NULL,
    messages_skipped INTEGER NOT NULL,
    messages_failed INTEGER NOT NULL,
    error TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    completed_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX mail_import_jobs_owner ON mail_import_jobs (workspace_id, scope, owner_id, created_at);
  CREATE TABLE mail_import_items (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    job_id TEXT NOT NULL,
    id TEXT NOT NULL,
    source_address TEXT NOT NULL,
    source_user TEXT NOT NULL,
    target_address TEXT NOT NULL,
    target_user TEXT NOT NULL,
    secret_ref TEXT,
    state TEXT NOT NULL,
    folders TEXT NOT NULL,
    imported_keys TEXT NOT NULL,
    messages_copied INTEGER NOT NULL,
    messages_skipped INTEGER NOT NULL,
    messages_failed INTEGER NOT NULL,
    errors TEXT NOT NULL,
    last_error TEXT,
    attempts INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, job_id, id),
    FOREIGN KEY (workspace_id, job_id) REFERENCES mail_import_jobs (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX mail_import_items_job ON mail_import_items (workspace_id, job_id, id);
`;
export const mailImportJobsMigration: Migration = {
  id: 530, name: "organization bulk mail migration and personal mail import jobs",
  sqlite: importJobsTables("INTEGER"), postgres: importJobsTables("BIGINT"),
};

/*
 * BP40: persisted non-secret sync metadata for external mail accounts (Gmail, Microsoft 365, IMAP).
 * Stores only counts, status, timestamps, and sanitized error messages — never credentials or message content.
 */
const externalSync = (big: string) => `
  CREATE TABLE mail_external_sync (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    address TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    last_synced_at ${big},
    inbox_total INTEGER NOT NULL DEFAULT 0,
    inbox_unread INTEGER NOT NULL DEFAULT 0,
    folder_count INTEGER NOT NULL DEFAULT 0,
    cursor TEXT,
    last_error TEXT,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, address)
  );
  CREATE INDEX mail_external_sync_user ON mail_external_sync (workspace_id, user_id);
`;
export const mailExternalSyncMigration: Migration = {
  id: 545, name: "external mail account sync metadata without credentials or message content",
  sqlite: externalSync("INTEGER"), postgres: externalSync("BIGINT"),
};

const mailRoutes = `CREATE TABLE mail_group_routes (
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  group_id TEXT NOT NULL, address TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (workspace_id, group_id),
  FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
);
CREATE TABLE mail_reply_routes (
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  address TEXT NOT NULL, message_id TEXT NOT NULL, record TEXT NOT NULL, created_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, address, message_id)
);
CREATE INDEX mail_reply_routes_expiry ON mail_reply_routes(workspace_id, created_at);`;
export const mailRoutesMigration: Migration = { id: 865, name: "group mail identities and verified reply references", sqlite: mailRoutes, postgres: mailRoutes };

export const mailTables = ["mail_group_routes", "mail_reply_routes", "mail_send_holds", "mail_star_operations", "mail_imports", "mail_bindings", "mail_shared", "mail_shared_members", "mail_sends", "mail_sign_ins", "mail_delivery", "mail_aliases", "mail_org_rules", "mail_blocked_senders", "mail_import_jobs", "mail_import_items", "mail_external_sync"] as const;

type Big = number | string;
export interface MailBindingRow {
  workspace_id: string; user_id: string; address: string; provider: string; state: string; created_at: Big;
  secret_ref: string | null; kind: string | null; via: string | null; name: string | null; server: string | null; reason: string | null;
}
export const bindingValues = (binding: MailBindingRecord) => [
  binding.workspace, binding.user, binding.address, binding.provider, binding.state, binding.createdAt,
  binding.secret ?? null, binding.kind ?? null, binding.via ?? null, binding.name ?? null, JSON.stringify(binding.senderGrant ?? binding.retained ?? binding.server) ?? null, binding.reason ?? null,
];
export const bindingRow = (row: MailBindingRow): MailBindingRecord => ({
  workspace: row.workspace_id, user: row.user_id, address: row.address, provider: row.provider as MailBindingRecord["provider"], state: row.state as MailBindingRecord["state"], createdAt: Number(row.created_at),
  ...(row.secret_ref !== null ? { secret: row.secret_ref } : {}), ...(row.kind !== null ? { kind: row.kind as NonNullable<MailBindingRecord["kind"]> } : {}),
  ...(row.via !== null ? { via: row.via } : {}), ...(row.name !== null ? { name: row.name } : {}),
  ...(row.server !== null ? { [row.kind === "organization-sender" ? "senderGrant" : row.provider === "native" && row.kind === "delegated" ? "retained" : "server"]: JSON.parse(row.server) } : {}), ...(row.reason !== null ? { reason: row.reason } : {}),
});

export interface MailSignInRow { id: string; workspace_id: string; user_id: string; provider: string; verifier: string; redirect_uri: string; created_at: Big; expires_at: Big }
export const signInValues = (signIn: MailSignInRecord) => [signIn.id, signIn.workspace, signIn.user, signIn.provider, signIn.verifier, signIn.redirectUri, signIn.createdAt, signIn.expiresAt];
export const signInRow = (row: MailSignInRow): MailSignInRecord => ({
  workspace: row.workspace_id, id: row.id, user: row.user_id, provider: row.provider as MailSignInRecord["provider"], verifier: row.verifier, redirectUri: row.redirect_uri,
  createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
});

export interface SharedMailboxRow { workspace_id: string; address: string; name: string; provider: string; created_by: string; created_at: Big }
export const sharedValues = (shared: SharedMailboxRecord) => [shared.workspace, shared.address, shared.name, shared.provider, shared.createdBy, shared.createdAt];
export const sharedRow = (row: SharedMailboxRow): SharedMailboxRecord => ({
  workspace: row.workspace_id, address: row.address, name: row.name, provider: row.provider as SharedMailboxRecord["provider"], createdBy: row.created_by, createdAt: Number(row.created_at),
});

export interface SharedMemberRow { workspace_id: string; address: string; user_id: string; can_read: Big; can_send: Big; can_manage: Big; updated_at: Big }
export const memberValues = (member: SharedMemberRecord) => [member.workspace, member.address, member.user, member.read ? 1 : 0, member.sendAs ? 1 : 0, member.manage ? 1 : 0, member.updatedAt];
export const memberRow = (row: SharedMemberRow): SharedMemberRecord => ({
  workspace: row.workspace_id, address: row.address, user: row.user_id, read: Number(row.can_read) === 1, sendAs: Number(row.can_send) === 1, manage: Number(row.can_manage) === 1, updatedAt: Number(row.updated_at),
});

export interface MailSendRow {
  workspace_id: string; id: string; user_id: string; mailbox: string; from_address: string; message_id: string; kind: string; fingerprint: string; state: string; outcome: string | null; created_at: Big; updated_at: Big;
}
export const sendValues = (send: MailSendRecord) => [send.workspace, send.id, send.user, send.mailbox, send.from, send.messageId, send.kind, send.fingerprint, send.state, send.outcome ? JSON.stringify(send.outcome) : null, send.createdAt, send.updatedAt];
export const sendRow = (row: MailSendRow): MailSendRecord => ({
  workspace: row.workspace_id, id: row.id, user: row.user_id, mailbox: row.mailbox, from: row.from_address, messageId: row.message_id, kind: row.kind as MailSendRecord["kind"],
  fingerprint: row.fingerprint, state: row.state as MailSendRecord["state"], ...(row.outcome !== null ? { outcome: JSON.parse(row.outcome) } : {}), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface MailDeliveryRow {
  workspace_id: string; send_id: string; recipient: string; status: string; reason: string | null; attempts: Big; first_at: Big; updated_at: Big;
  tries: Big | null; next_at: Big | null; queue_id: string | null; host: string | null;
}
export const deliveryValues = (record: MailDeliveryRecord) => [
  record.workspace, record.send, record.recipient, record.status, record.reason ?? null, record.attempts, record.firstAt, record.updatedAt,
  record.tries ?? null, record.nextAt ?? null, record.queue ?? null, record.host ?? null,
];
export const deliveryRow = (row: MailDeliveryRow): MailDeliveryRecord => ({
  workspace: row.workspace_id, send: row.send_id, recipient: row.recipient, status: row.status as MailDeliveryRecord["status"], ...(row.reason !== null ? { reason: row.reason } : {}),
  attempts: Number(row.attempts), firstAt: Number(row.first_at), updatedAt: Number(row.updated_at),
  ...(row.tries !== null && row.tries !== undefined ? { tries: Number(row.tries) } : {}), ...(row.next_at !== null && row.next_at !== undefined ? { nextAt: Number(row.next_at) } : {}),
  ...(row.queue_id !== null && row.queue_id !== undefined ? { queue: row.queue_id } : {}), ...(row.host !== null && row.host !== undefined ? { host: row.host } : {}),
});

/** A delivery search's conditions as SQL, with `?` for each value: each database numbers them its own way. */
export function deliverySearchSql(workspace: string, search: MailDeliverySearch) {
  const like = (value: string) => `%${value.toLowerCase().replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
  const where = ["s.workspace_id = ?"];
  const values: unknown[] = [workspace];
  if (search.from) { where.push("s.mailbox LIKE ? ESCAPE '\\'"); values.push(like(search.from)); }
  if (search.messageId) { where.push("s.message_id = ?"); values.push(search.messageId); }
  if (search.mailboxes) {
    if (!search.mailboxes.length) where.push("1 = 0");
    else { where.push(`s.mailbox IN (${search.mailboxes.map(() => "?").join(", ")})`); values.push(...search.mailboxes); }
  }
  if (search.after !== undefined) { where.push("s.created_at >= ?"); values.push(search.after); }
  if (search.before !== undefined) { where.push("s.created_at < ?"); values.push(search.before); }
  const recipient = search.recipient ? " AND d.recipient LIKE ? ESCAPE '\\'" : "";
  if (search.recipient) values.push(like(search.recipient));
  values.push(search.limit);
  return {
    sql: `SELECT s.* FROM mail_sends s WHERE ${where.join(" AND ")} AND EXISTS (SELECT 1 FROM mail_delivery d WHERE d.workspace_id = s.workspace_id AND d.send_id = s.id${recipient}) ORDER BY s.created_at DESC, s.id LIMIT ?`,
    values,
  };
}

export interface MailAliasRow { workspace_id: string; alias_address: string; target_address: string; created_by: string; created_at: Big }
export const aliasValues = (record: MailAliasRecord) => [record.workspace, record.alias, record.mailbox, record.createdBy, record.createdAt];
export const aliasRow = (row: MailAliasRow): MailAliasRecord => ({
  workspace: row.workspace_id, alias: row.alias_address, mailbox: row.target_address, createdBy: row.created_by, createdAt: Number(row.created_at),
});

export interface MailOrgRuleRow {
  workspace_id: string; id: string; name: string; direction: string; enabled: Big; priority: Big;
  conditions: string; action: string; created_by: string; created_at: Big; updated_at: Big;
}
export const orgRuleValues = (rule: MailOrgRuleRecord) => [
  rule.workspace, rule.id, rule.name, rule.direction, rule.enabled ? 1 : 0, rule.priority,
  JSON.stringify(rule.conditions), JSON.stringify(rule.action), rule.createdBy, rule.createdAt, rule.updatedAt,
];
export const orgRuleRow = (row: MailOrgRuleRow): MailOrgRuleRecord => ({
  workspace: row.workspace_id, id: row.id, name: row.name, direction: row.direction as MailOrgRuleRecord["direction"],
  enabled: Number(row.enabled) === 1, priority: Number(row.priority),
  conditions: JSON.parse(row.conditions), action: JSON.parse(row.action),
  createdBy: row.created_by, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface MailBlockedSenderRow { workspace_id: string; user_id: string; sender: string; action: string; created_at: Big }
export const blockedSenderValues = (record: MailBlockedSenderRecord) => [record.workspace, record.user, record.sender, record.action, record.createdAt];
export const blockedSenderRow = (row: MailBlockedSenderRow): MailBlockedSenderRecord => ({
  workspace: row.workspace_id, user: row.user_id, sender: row.sender, action: row.action as MailBlockedSenderRecord["action"], createdAt: Number(row.created_at),
});

export interface MailImportJobRow {
  workspace_id: string; id: string; scope: string; source_kind: string; provider: string | null; name: string;
  owner_id: string; created_by: string; source_host: string | null; source_port: Big | null; source_security: string | null;
  folder_map: string; state: string; total_items: Big; completed_items: Big; failed_items: Big;
  messages_copied: Big; messages_skipped: Big; messages_failed: Big; error: string | null;
  created_at: Big; updated_at: Big; completed_at: Big | null;
}
export const importJobValues = (job: MailImportJobRecord) => [
  job.workspace, job.id, job.scope, job.sourceKind, job.provider ?? null, job.name,
  job.ownerId, job.createdBy, job.sourceHost ?? null, job.sourcePort ?? null, job.sourceSecurity ?? null,
  JSON.stringify(job.folderMap), job.state, job.totalItems, job.completedItems, job.failedItems,
  job.messagesCopied, job.messagesSkipped, job.messagesFailed, job.error ?? null,
  job.createdAt, job.updatedAt, job.completedAt ?? null,
];
export const importJobRow = (row: MailImportJobRow): MailImportJobRecord => ({
  workspace: row.workspace_id, id: row.id, scope: row.scope as MailImportJobRecord["scope"],
  sourceKind: row.source_kind as MailImportJobRecord["sourceKind"],
  ...(row.provider !== null ? { provider: row.provider as NonNullable<MailImportJobRecord["provider"]> } : {}),
  name: row.name, ownerId: row.owner_id, createdBy: row.created_by,
  ...(row.source_host !== null ? { sourceHost: row.source_host } : {}),
  ...(row.source_port !== null ? { sourcePort: Number(row.source_port) } : {}),
  ...(row.source_security !== null ? { sourceSecurity: row.source_security as NonNullable<MailImportJobRecord["sourceSecurity"]> } : {}),
  folderMap: JSON.parse(row.folder_map), state: row.state as MailImportJobRecord["state"],
  totalItems: Number(row.total_items), completedItems: Number(row.completed_items), failedItems: Number(row.failed_items),
  messagesCopied: Number(row.messages_copied), messagesSkipped: Number(row.messages_skipped), messagesFailed: Number(row.messages_failed),
  ...(row.error !== null ? { error: row.error } : {}),
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  ...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
});

export interface MailImportItemRow {
  workspace_id: string; job_id: string; id: string; source_address: string; source_user: string;
  target_address: string; target_user: string; secret_ref: string | null; state: string;
  folders: string; imported_keys: string; messages_copied: Big; messages_skipped: Big; messages_failed: Big;
  errors: string; last_error: string | null; attempts: Big; created_at: Big; updated_at: Big;
}
export const importItemValues = (item: MailImportItemRecord) => [
  item.workspace, item.jobId, item.id, item.sourceAddress, item.sourceUser,
  item.targetAddress, item.targetUser, item.secretRef ?? null, item.state,
  JSON.stringify(item.folders), JSON.stringify(item.importedKeys),
  item.messagesCopied, item.messagesSkipped, item.messagesFailed,
  JSON.stringify(item.errors), item.lastError ?? null, item.attempts, item.createdAt, item.updatedAt,
];
export const importItemRow = (row: MailImportItemRow): MailImportItemRecord => ({
  workspace: row.workspace_id, jobId: row.job_id, id: row.id, sourceAddress: row.source_address, sourceUser: row.source_user,
  targetAddress: row.target_address, targetUser: row.target_user,
  ...(row.secret_ref !== null ? { secretRef: row.secret_ref } : {}),
  state: row.state as MailImportItemRecord["state"],
  folders: JSON.parse(row.folders), importedKeys: JSON.parse(row.imported_keys),
  messagesCopied: Number(row.messages_copied), messagesSkipped: Number(row.messages_skipped), messagesFailed: Number(row.messages_failed),
  errors: JSON.parse(row.errors),
  ...(row.last_error !== null ? { lastError: row.last_error } : {}),
  attempts: Number(row.attempts), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface MailExternalSyncRow {
  workspace_id: string; user_id: string; address: string; provider: string; status: string;
  last_synced_at: Big | null; inbox_total: Big; inbox_unread: Big; folder_count: Big;
  cursor: string | null; last_error: string | null; updated_at: Big;
}
export const externalSyncValues = (record: MailExternalSyncRecord) => [
  record.workspace, record.user, record.address, record.provider, record.status,
  record.lastSyncedAt ?? null, record.inboxTotal, record.inboxUnread, record.folderCount,
  record.cursor ?? null, record.lastError ?? null, record.updatedAt,
];
export const externalSyncRow = (row: MailExternalSyncRow): MailExternalSyncRecord => ({
  workspace: row.workspace_id, user: row.user_id, address: row.address,
  provider: row.provider as MailExternalSyncRecord["provider"],
  status: row.status as MailExternalSyncRecord["status"],
  ...(row.last_synced_at !== null && row.last_synced_at !== undefined ? { lastSyncedAt: Number(row.last_synced_at) } : {}),
  inboxTotal: Number(row.inbox_total), inboxUnread: Number(row.inbox_unread), folderCount: Number(row.folder_count),
  ...(row.cursor !== null ? { cursor: row.cursor } : {}),
  ...(row.last_error !== null ? { lastError: row.last_error } : {}),
  updatedAt: Number(row.updated_at),
});
