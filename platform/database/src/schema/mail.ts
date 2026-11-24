import type { MailBindingRecord, MailSendRecord, SharedMailboxRecord, SharedMemberRecord } from "@open-workspace/mail-server/repository";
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

export const mailTables = ["mail_bindings", "mail_shared", "mail_shared_members", "mail_sends"] as const;

type Big = number | string;
export interface MailBindingRow { workspace_id: string; user_id: string; address: string; provider: string; state: string; created_at: Big }
export const bindingValues = (binding: MailBindingRecord) => [binding.workspace, binding.user, binding.address, binding.provider, binding.state, binding.createdAt];
export const bindingRow = (row: MailBindingRow): MailBindingRecord => ({
  workspace: row.workspace_id, user: row.user_id, address: row.address, provider: row.provider as MailBindingRecord["provider"], state: row.state as MailBindingRecord["state"], createdAt: Number(row.created_at),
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
