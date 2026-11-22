import type { AccessRecord, ImportItem, ImportRecord, InstanceRecord, MailboxRecord, PendingSignIn, ProviderRecord, SendRecord } from "@open-workspace/mail-server/repository";
import type { Migration } from "./migration.ts";

/*
 * The mail module's tables (modules/mail, E1 to E4, E8): each organization's instance, its mailboxes with who may use
 * them, its sends with their delivery, its provider applications, its imports with what each copied, and sign-ins at
 * Google or Microsoft in progress. A record is JSON text beside the columns it is found and ordered by, in both
 * databases alike; it holds references to sealed secrets, never a secret, and never a message's content.
 */

const tables = (big: string) => `
  CREATE TABLE mail_instances (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id),
    data TEXT NOT NULL
  );
  CREATE TABLE mail_mailboxes (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE TABLE mail_access (
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, mailbox_id, user_id),
    FOREIGN KEY (workspace_id, mailbox_id) REFERENCES mail_mailboxes (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX mail_access_user ON mail_access (workspace_id, user_id);
  CREATE TABLE mail_sends (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX mail_sends_time ON mail_sends (workspace_id, created_at);
  CREATE TABLE mail_providers (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    provider TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, provider)
  );
  CREATE TABLE mail_imports (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE TABLE mail_import_items (
    workspace_id TEXT NOT NULL,
    import_id TEXT NOT NULL,
    folder TEXT NOT NULL,
    uid_validity ${big} NOT NULL,
    uid ${big} NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, import_id, folder, uid_validity, uid),
    FOREIGN KEY (workspace_id, import_id) REFERENCES mail_imports (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE mail_pending (
    state TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    created_at ${big} NOT NULL,
    data TEXT NOT NULL
  );
`;

export const mailMigrations: Migration[] = [{ id: 100, name: "mail: instances, mailboxes, access, sends, providers, imports", sqlite: tables("INTEGER"), postgres: tables("BIGINT") }];

/** A record as its row keeps it, and back. JSON drops what is undefined, so a record reads back as it was written. */
export const toData = (record: object) => JSON.stringify(record);
export const fromData = <T,>(row: { data: string }): T => JSON.parse(row.data) as T;

export type MailRecords = {
  instance: InstanceRecord; mailbox: MailboxRecord; access: AccessRecord; send: SendRecord; provider: ProviderRecord; import: ImportRecord; item: ImportItem; pending: PendingSignIn;
};
