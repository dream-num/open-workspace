import type { MailRepository } from "@open-workspace/mail-server/repository";
import { fromData, toData, type MailRecords } from "../schema/mail.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

type Row = { data: string };

export function sqliteMail(database: SqliteDatabase): MailRepository {
  const sql = (text: string) => database.prepare(text);
  const all = <K extends keyof MailRecords>(rows: unknown[]) => (rows as Row[]).map((row) => fromData<MailRecords[K]>(row));
  const one = <K extends keyof MailRecords>(row: unknown) => (row ? fromData<MailRecords[K]>(row as Row) : undefined);
  const instance = sql("SELECT data FROM mail_instances WHERE workspace_id = ?");
  const instances = sql("SELECT data FROM mail_instances ORDER BY workspace_id");
  const putInstance = sql("INSERT INTO mail_instances (workspace_id, data) VALUES (?, ?) ON CONFLICT (workspace_id) DO UPDATE SET data = excluded.data");
  const removeInstance = sql("DELETE FROM mail_instances WHERE workspace_id = ?");
  const mailboxes = sql("SELECT data FROM mail_mailboxes WHERE workspace_id = ? ORDER BY created_at, id");
  const mailbox = sql("SELECT data FROM mail_mailboxes WHERE workspace_id = ? AND id = ?");
  const putMailbox = sql("INSERT INTO mail_mailboxes (workspace_id, id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO UPDATE SET created_at = excluded.created_at, data = excluded.data");
  const removeAccessOf = sql("DELETE FROM mail_access WHERE workspace_id = ? AND mailbox_id = ?");
  const removeMailbox = sql("DELETE FROM mail_mailboxes WHERE workspace_id = ? AND id = ?");
  const putAccess = sql("INSERT INTO mail_access (workspace_id, mailbox_id, user_id, data) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, mailbox_id, user_id) DO UPDATE SET data = excluded.data");
  const removeAccess = sql("DELETE FROM mail_access WHERE workspace_id = ? AND mailbox_id = ? AND user_id = ?");
  const send = sql("SELECT data FROM mail_sends WHERE workspace_id = ? AND id = ?");
  const putSend = sql(`INSERT INTO mail_sends (workspace_id, id, user_id, mailbox_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET user_id = excluded.user_id, mailbox_id = excluded.mailbox_id, created_at = excluded.created_at, data = excluded.data`);
  const forgetSends = sql("DELETE FROM mail_sends WHERE workspace_id = ? AND created_at < ?");
  const providers = sql("SELECT data FROM mail_providers WHERE workspace_id = ? ORDER BY provider");
  const putProvider = sql("INSERT INTO mail_providers (workspace_id, provider, data) VALUES (?, ?, ?) ON CONFLICT (workspace_id, provider) DO UPDATE SET data = excluded.data");
  const imports = sql("SELECT data FROM mail_imports WHERE workspace_id = ? ORDER BY created_at DESC, id DESC");
  const importOf = sql("SELECT data FROM mail_imports WHERE workspace_id = ? AND id = ?");
  const putImport = sql("INSERT INTO mail_imports (workspace_id, id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO UPDATE SET created_at = excluded.created_at, data = excluded.data");
  const items = sql("SELECT data FROM mail_import_items WHERE workspace_id = ? AND import_id = ? ORDER BY folder, uid_validity, uid");
  const putItem = sql(`INSERT INTO mail_import_items (workspace_id, import_id, folder, uid_validity, uid, data) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, import_id, folder, uid_validity, uid) DO UPDATE SET data = excluded.data`);
  const putPending = sql("INSERT INTO mail_pending (state, workspace_id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (state) DO UPDATE SET data = excluded.data");
  const pending = sql("SELECT data FROM mail_pending WHERE state = ?");
  const removePending = sql("DELETE FROM mail_pending WHERE state = ?");
  return repositoryOf<MailRepository>(database, {
    instance: (workspace) => one<"instance">(instance.get(workspace)),
    instances: () => all<"instance">(instances.all()),
    putInstance: (record) => void putInstance.run(record.workspace, toData(record)),
    removeInstance: (workspace) => void removeInstance.run(workspace),
    mailboxes: (workspace) => all<"mailbox">(mailboxes.all(workspace)),
    mailbox: (workspace, id) => one<"mailbox">(mailbox.get(workspace, id)),
    putMailbox: (record) => void putMailbox.run(record.workspace, record.id, record.createdAt, toData(record)),
    removeMailbox: (workspace, id) => { removeAccessOf.run(workspace, id); removeMailbox.run(workspace, id); },
    access: (workspace, { mailbox: mailboxId, user }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (mailboxId) { where.push("mailbox_id = ?"); values.push(mailboxId); }
      if (user) { where.push("user_id = ?"); values.push(user); }
      return all<"access">(database.prepare(`SELECT data FROM mail_access WHERE ${where.join(" AND ")} ORDER BY mailbox_id, user_id`).all(...values));
    },
    putAccess: (record) => void putAccess.run(record.workspace, record.mailbox, record.user, toData(record)),
    removeAccess: (workspace, mailboxId, user) => void removeAccess.run(workspace, mailboxId, user),
    send: (workspace, id) => one<"send">(send.get(workspace, id)),
    sends: (workspace, { user, mailbox: mailboxId, since, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (user) { where.push("user_id = ?"); values.push(user); }
      if (mailboxId) { where.push("mailbox_id = ?"); values.push(mailboxId); }
      if (since !== undefined) { where.push("created_at >= ?"); values.push(since); }
      return all<"send">(database.prepare(`SELECT data FROM mail_sends WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...values, limit));
    },
    putSend: (record) => void putSend.run(record.workspace, record.id, record.user, record.mailbox, record.createdAt, toData(record)),
    forgetSends: (workspace, before) => Number(forgetSends.run(workspace, before).changes),
    providers: (workspace) => all<"provider">(providers.all(workspace)),
    putProvider: (record) => void putProvider.run(record.workspace, record.provider, toData(record)),
    imports: (workspace) => all<"import">(imports.all(workspace)),
    import: (workspace, id) => one<"import">(importOf.get(workspace, id)),
    putImport: (record) => void putImport.run(record.workspace, record.id, record.createdAt, toData(record)),
    importItems: (workspace, importId) => all<"item">(items.all(workspace, importId)),
    putImportItem: (item) => void putItem.run(item.workspace, item.importId, item.folder, item.uidValidity, item.uid, toData(item)),
    putPending: (record) => void putPending.run(record.state, record.workspace, record.createdAt, toData(record)),
    takePending: (state) => { const found = one<"pending">(pending.get(state)); removePending.run(state); return found; },
  });
}
