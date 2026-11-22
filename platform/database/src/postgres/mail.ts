import type { MailRepository } from "@open-workspace/mail-server/repository";
import { fromData, toData, type MailRecords } from "../schema/mail.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

type Row = { data: string };

export function postgresMail(database: PostgresDatabase): MailRepository {
  const all = <K extends keyof MailRecords>(rows: Row[]) => rows.map((row) => fromData<MailRecords[K]>(row));
  const one = <K extends keyof MailRecords>(rows: Row[]) => (rows[0] ? fromData<MailRecords[K]>(rows[0]) : undefined);
  return repositoryOf<MailRepository>(database, {
    instance: async (on, workspace) => one<"instance">((await on.query<Row>("SELECT data FROM mail_instances WHERE workspace_id = $1", [workspace])).rows),
    instances: async (on) => all<"instance">((await on.query<Row>("SELECT data FROM mail_instances ORDER BY workspace_id")).rows),
    async putInstance(on, record) {
      await on.query("INSERT INTO mail_instances (workspace_id, data) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET data = excluded.data", [record.workspace, toData(record)]);
    },
    async removeInstance(on, workspace) { await on.query("DELETE FROM mail_instances WHERE workspace_id = $1", [workspace]); },
    mailboxes: async (on, workspace) => all<"mailbox">((await on.query<Row>("SELECT data FROM mail_mailboxes WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows),
    mailbox: async (on, workspace, id) => one<"mailbox">((await on.query<Row>("SELECT data FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    async putMailbox(on, record) {
      await on.query("INSERT INTO mail_mailboxes (workspace_id, id, created_at, data) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, id) DO UPDATE SET created_at = excluded.created_at, data = excluded.data",
        [record.workspace, record.id, record.createdAt, toData(record)]);
    },
    async removeMailbox(on, workspace, id) {
      await on.query("DELETE FROM mail_access WHERE workspace_id = $1 AND mailbox_id = $2", [workspace, id]);
      await on.query("DELETE FROM mail_mailboxes WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    async access(on, workspace, { mailbox, user }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (mailbox) { values.push(mailbox); where.push(`mailbox_id = $${values.length}`); }
      if (user) { values.push(user); where.push(`user_id = $${values.length}`); }
      return all<"access">((await on.query<Row>(`SELECT data FROM mail_access WHERE ${where.join(" AND ")} ORDER BY mailbox_id, user_id`, values)).rows);
    },
    async putAccess(on, record) {
      await on.query("INSERT INTO mail_access (workspace_id, mailbox_id, user_id, data) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, mailbox_id, user_id) DO UPDATE SET data = excluded.data",
        [record.workspace, record.mailbox, record.user, toData(record)]);
    },
    async removeAccess(on, workspace, mailbox, user) { await on.query("DELETE FROM mail_access WHERE workspace_id = $1 AND mailbox_id = $2 AND user_id = $3", [workspace, mailbox, user]); },
    send: async (on, workspace, id) => one<"send">((await on.query<Row>("SELECT data FROM mail_sends WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    async sends(on, workspace, { user, mailbox, since, limit }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (user) { values.push(user); where.push(`user_id = $${values.length}`); }
      if (mailbox) { values.push(mailbox); where.push(`mailbox_id = $${values.length}`); }
      if (since !== undefined) { values.push(since); where.push(`created_at >= $${values.length}`); }
      values.push(limit);
      return all<"send">((await on.query<Row>(`SELECT data FROM mail_sends WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`, values)).rows);
    },
    async putSend(on, record) {
      await on.query(`INSERT INTO mail_sends (workspace_id, id, user_id, mailbox_id, created_at, data) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET user_id = excluded.user_id, mailbox_id = excluded.mailbox_id, created_at = excluded.created_at, data = excluded.data`,
      [record.workspace, record.id, record.user, record.mailbox, record.createdAt, toData(record)]);
    },
    forgetSends: async (on, workspace, before) => (await on.query("DELETE FROM mail_sends WHERE workspace_id = $1 AND created_at < $2", [workspace, before])).rowCount ?? 0,
    providers: async (on, workspace) => all<"provider">((await on.query<Row>("SELECT data FROM mail_providers WHERE workspace_id = $1 ORDER BY provider", [workspace])).rows),
    async putProvider(on, record) {
      await on.query("INSERT INTO mail_providers (workspace_id, provider, data) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, provider) DO UPDATE SET data = excluded.data", [record.workspace, record.provider, toData(record)]);
    },
    imports: async (on, workspace) => all<"import">((await on.query<Row>("SELECT data FROM mail_imports WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC", [workspace])).rows),
    import: async (on, workspace, id) => one<"import">((await on.query<Row>("SELECT data FROM mail_imports WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    async putImport(on, record) {
      await on.query("INSERT INTO mail_imports (workspace_id, id, created_at, data) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, id) DO UPDATE SET created_at = excluded.created_at, data = excluded.data",
        [record.workspace, record.id, record.createdAt, toData(record)]);
    },
    importItems: async (on, workspace, importId) => all<"item">((await on.query<Row>("SELECT data FROM mail_import_items WHERE workspace_id = $1 AND import_id = $2 ORDER BY folder, uid_validity, uid", [workspace, importId])).rows),
    async putImportItem(on, item) {
      await on.query(`INSERT INTO mail_import_items (workspace_id, import_id, folder, uid_validity, uid, data) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, import_id, folder, uid_validity, uid) DO UPDATE SET data = excluded.data`, [item.workspace, item.importId, item.folder, item.uidValidity, item.uid, toData(item)]);
    },
    async putPending(on, record) {
      await on.query("INSERT INTO mail_pending (state, workspace_id, created_at, data) VALUES ($1, $2, $3, $4) ON CONFLICT (state) DO UPDATE SET data = excluded.data", [record.state, record.workspace, record.createdAt, toData(record)]);
    },
    takePending: async (on, state) => one<"pending">((await on.query<Row>("DELETE FROM mail_pending WHERE state = $1 RETURNING data", [state])).rows),
  });
}
