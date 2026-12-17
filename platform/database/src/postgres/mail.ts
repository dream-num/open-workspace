import { appPasswordRow, appPasswordValues, verifyAppPasswordHash, type MailAppPasswordRow, type MailRepository } from "@open-workspace/mail-server/repository";
import {
  aliasRow, aliasValues, bindingRow, bindingValues, blockedSenderRow, blockedSenderValues, deliveryRow, deliverySearchSql, deliveryValues, externalSyncRow, externalSyncValues, importItemRow, importItemValues, importJobRow, importJobValues, memberRow, memberValues, orgRuleRow, orgRuleValues, sendRow, sendValues, sharedRow, sharedValues, signInRow, signInValues,
  type MailAliasRow, type MailBindingRow, type MailBlockedSenderRow, type MailDeliveryRow, type MailExternalSyncRow, type MailImportItemRow, type MailImportJobRow, type MailOrgRuleRow, type MailSendRow, type MailSignInRow, type SharedMailboxRow, type SharedMemberRow,
} from "../schema/mail.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresMail(database: PostgresDatabase): MailRepository {
  return repositoryOf<MailRepository>(database, {
    async groupRoutes(on, workspace) {
      return (await on.query<{ record: string }>("SELECT record FROM mail_group_routes WHERE workspace_id = $1", [workspace])).rows.map(row => JSON.parse(row.record));
    },
    async groupRoute(on, address) {
      const [row] = (await on.query<{ record: string }>("SELECT record FROM mail_group_routes WHERE address = $1", [address])).rows;
      return row && JSON.parse(row.record);
    },
    async putGroupRoute(on, route, expected) {
      const { workspace, groupId, address, version } = route;
      if (!expected) return (await on.query("INSERT INTO mail_group_routes VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        [workspace, groupId, address, version, JSON.stringify(route)])).rowCount === 1;
      return (await on.query("UPDATE mail_group_routes SET address=$3, version=$4, record=$5 WHERE workspace_id=$1 AND group_id=$2 AND version=$6",
        [workspace, groupId, address, version, JSON.stringify(route), expected])).rowCount === 1;
    },
    async replyRoute(on, workspace, address, messageId) {
      const [row] = (await on.query<{ record: string }>("SELECT record FROM mail_reply_routes WHERE workspace_id=$1 AND address=$2 AND message_id=$3", [workspace, address, messageId])).rows;
      return row && JSON.parse(row.record);
    },
    async putReplyRoute(on, route) {
      return (await on.query("INSERT INTO mail_reply_routes VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        [route.workspace, route.address, route.messageId, JSON.stringify(route), route.createdAt])).rowCount === 1;
    },
    async hold(on, workspace, send) {
      const { rows } = await on.query<{ record: string }>("SELECT record FROM mail_send_holds WHERE workspace_id=$1 AND id=$2", [workspace, send]);
      return rows[0] && JSON.parse(rows[0].record);
    },
    async holdByTask(on, workspace, task) {
      const { rows } = await on.query<{ record: string }>("SELECT record FROM mail_send_holds WHERE workspace_id=$1 AND task=$2", [workspace, task]);
      return rows[0] && JSON.parse(rows[0].record);
    },
    async heldDraft(on, workspace, mailbox, draft) {
      return (await on.query("SELECT 1 FROM mail_send_holds WHERE workspace_id=$1 AND mailbox=$2 AND draft=$3 AND state IN ('waiting','sending')", [workspace, mailbox, draft])).rowCount === 1;
    },
    async putHold(on, row, expected) {
      const value = JSON.stringify(row);
      const result = expected === null
        ? await on.query("INSERT INTO mail_send_holds (workspace_id,id,mailbox,draft,state,record,task,undo_until) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING", [row.workspace, row.send, row.mailbox, row.draft ?? null, row.state, value, row.task, row.undoUntil])
        : await on.query("UPDATE mail_send_holds SET state=$1,record=$2,task=$3 WHERE workspace_id=$4 AND id=$5 AND state=$6", [row.state, value, row.task, row.workspace, row.send, expected]);
      return result.rowCount === 1;
    },
    async starOperation(on, workspace, key) {
      const { rows } = await on.query<{ record: string }>("SELECT record FROM mail_star_operations WHERE workspace_id=$1 AND id=$2", [workspace, key]);
      return rows[0] && JSON.parse(rows[0].record);
    },
    async putStarOperation(on, workspace, key, expected, next) {
      if (!next) return (await on.query("DELETE FROM mail_star_operations WHERE workspace_id=$1 AND id=$2 AND revision=$3", [workspace, key, expected])).rowCount === 1;
      const result = expected === null
        ? await on.query("INSERT INTO mail_star_operations(workspace_id,id,revision,record) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [workspace, key, next.version, JSON.stringify(next)])
        : await on.query("UPDATE mail_star_operations SET revision=$1, record=$2 WHERE workspace_id=$3 AND id=$4 AND revision=$5", [next.version, JSON.stringify(next), workspace, key, expected]);
      return result.rowCount === 1;
    },
    async importRecord(on, workspace, id) {
      const { rows } = await on.query<{ record: string }>("SELECT record FROM mail_imports WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return rows[0] && JSON.parse(rows[0].record);
    },
    async imports(on, workspace) {
      const { rows } = await on.query<{ record: string }>("SELECT record FROM mail_imports WHERE workspace_id = $1 ORDER BY id", [workspace]);
      return rows.map((row) => JSON.parse(row.record));
    },
    async putImport(on, record, expected) {
      const result = expected === null
        ? await on.query("INSERT INTO mail_imports(workspace_id, id, revision, record) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [record.workspace, record.id, record.revision, JSON.stringify(record)])
        : await on.query("UPDATE mail_imports SET revision = $1, record = $2 WHERE workspace_id = $3 AND id = $4 AND revision = $5", [record.revision, JSON.stringify(record), record.workspace, record.id, expected]);
      return result.rowCount === 1;
    },
    bindings: async (on, workspace, user) => (user === undefined
      ? await on.query<MailBindingRow>("SELECT * FROM mail_bindings WHERE workspace_id = $1 ORDER BY created_at, address", [workspace])
      : await on.query<MailBindingRow>("SELECT * FROM mail_bindings WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at, address", [workspace, user])).rows.map(bindingRow),
    async putBinding(on, binding) {
      await on.query(`INSERT INTO mail_bindings (workspace_id, user_id, address, provider, state, created_at, secret_ref, kind, via, name, server, reason)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (workspace_id, user_id, address) DO UPDATE SET provider = excluded.provider, state = excluded.state, secret_ref = excluded.secret_ref, kind = excluded.kind,
          via = excluded.via, name = excluded.name, server = excluded.server, reason = excluded.reason`, bindingValues(binding));
    },
    removeBinding: async (on, workspace, user, address) => ((await on.query("DELETE FROM mail_bindings WHERE workspace_id = $1 AND user_id = $2 AND address = $3", [workspace, user, address])).rowCount ?? 0) > 0,
    sharedMailboxes: async (on, workspace) => (await on.query<SharedMailboxRow>("SELECT * FROM mail_shared WHERE workspace_id = $1 ORDER BY address", [workspace])).rows.map(sharedRow),
    async sharedMailbox(on, workspace, address) {
      const row = (await on.query<SharedMailboxRow>("SELECT * FROM mail_shared WHERE workspace_id = $1 AND address = $2", [workspace, address])).rows[0];
      return row && sharedRow(row);
    },
    addSharedMailbox: async (on, entry) => ((await on.query(`INSERT INTO mail_shared (workspace_id, address, name, provider, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT DO NOTHING`, sharedValues(entry))).rowCount ?? 0) > 0,
    async removeSharedMailbox(on, workspace, address) {
      await on.query("DELETE FROM mail_shared_members WHERE workspace_id = $1 AND address = $2", [workspace, address]);
      await on.query("DELETE FROM mail_shared WHERE workspace_id = $1 AND address = $2", [workspace, address]);
    },
    members: async (on, workspace, address) => (await on.query<SharedMemberRow>("SELECT * FROM mail_shared_members WHERE workspace_id = $1 AND address = $2 ORDER BY user_id", [workspace, address])).rows.map(memberRow),
    memberships: async (on, workspace, user) => (await on.query<SharedMemberRow>("SELECT * FROM mail_shared_members WHERE workspace_id = $1 AND user_id = $2 ORDER BY address", [workspace, user])).rows.map(memberRow),
    async putMember(on, member) {
      await on.query(`INSERT INTO mail_shared_members (workspace_id, address, user_id, can_read, can_send, can_manage, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, address, user_id) DO UPDATE SET can_read = excluded.can_read, can_send = excluded.can_send, can_manage = excluded.can_manage, updated_at = excluded.updated_at`, memberValues(member));
    },
    async removeMember(on, workspace, address, user) {
      await on.query("DELETE FROM mail_shared_members WHERE workspace_id = $1 AND address = $2 AND user_id = $3", [workspace, address, user]);
    },
    async send(on, workspace, id) {
      const row = (await on.query<MailSendRow>("SELECT * FROM mail_sends WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && sendRow(row);
    },
    addSend: async (on, entry) => ((await on.query(`INSERT INTO mail_sends (workspace_id, id, user_id, mailbox, from_address, message_id, kind, fingerprint, state, outcome, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT DO NOTHING`, sendValues(entry))).rowCount ?? 0) > 0,
    async updateSend(on, entry) {
      await on.query("UPDATE mail_sends SET state = $1, outcome = $2, updated_at = $3 WHERE workspace_id = $4 AND id = $5", [entry.state, entry.outcome ? JSON.stringify(entry.outcome) : null, entry.updatedAt, entry.workspace, entry.id]);
    },
    async removeSend(on, workspace, id) {
      await on.query("DELETE FROM mail_sends WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    async addSignIn(on, signIn) {
      await on.query("INSERT INTO mail_sign_ins (id, workspace_id, user_id, provider, verifier, redirect_uri, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", signInValues(signIn));
    },
    async takeSignIn(on, id, workspace, user) {
      const row = (await on.query<MailSignInRow>("DELETE FROM mail_sign_ins WHERE id = $1 AND ($2::text IS NULL OR (workspace_id = $2 AND user_id = $3)) RETURNING *", [id, workspace ?? null, user ?? null])).rows[0];
      return row && signInRow(row);
    },
    expiredSignIns: async (on, before) => (await on.query<MailSignInRow>("DELETE FROM mail_sign_ins WHERE expires_at < $1 RETURNING *", [before])).rows.map(signInRow),
    async sendByMessageId(on, workspace, mailbox, messageId) {
      const row = (await on.query<MailSendRow>("SELECT * FROM mail_sends WHERE workspace_id = $1 AND mailbox = $2 AND message_id = $3 ORDER BY created_at DESC LIMIT 1", [workspace, mailbox, messageId])).rows[0];
      return row && sendRow(row);
    },
    deliveries: async (on, workspace, send) => (await on.query<MailDeliveryRow>("SELECT * FROM mail_delivery WHERE workspace_id = $1 AND send_id = $2 ORDER BY recipient", [workspace, send])).rows.map(deliveryRow),
    async putDelivery(on, record) {
      await on.query(`INSERT INTO mail_delivery (workspace_id, send_id, recipient, status, reason, attempts, first_at, updated_at, tries, next_at, queue_id, host) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (workspace_id, send_id, recipient) DO UPDATE SET status = excluded.status, reason = excluded.reason, attempts = excluded.attempts, updated_at = excluded.updated_at,
          tries = excluded.tries, next_at = excluded.next_at, queue_id = excluded.queue_id, host = excluded.host`, deliveryValues(record));
    },
    async searchDeliveries(on, workspace, search) {
      const { sql, values } = deliverySearchSql(workspace, search);
      let index = 0;
      return (await on.query<MailSendRow>(sql.replace(/\?/g, () => `$${++index}`), values)).rows.map(sendRow);
    },
    async pruneSends(on, workspace, before) {
      await on.query("DELETE FROM mail_reply_routes WHERE workspace_id = $1 AND created_at < $2", [workspace, before]);
      await on.query("DELETE FROM mail_send_holds WHERE workspace_id=$1 AND undo_until < $2 AND state IN ('cancelled','finished')", [workspace, before]);
      await on.query("DELETE FROM mail_delivery WHERE workspace_id = $1 AND send_id IN (SELECT id FROM mail_sends WHERE workspace_id = $1 AND created_at < $2 AND NOT EXISTS (SELECT 1 FROM mail_send_holds h WHERE h.workspace_id=mail_sends.workspace_id AND h.id=mail_sends.id AND h.state='sending'))", [workspace, before]);
      return (await on.query("DELETE FROM mail_sends WHERE workspace_id = $1 AND created_at < $2 AND NOT EXISTS (SELECT 1 FROM mail_send_holds h WHERE h.workspace_id=mail_sends.workspace_id AND h.id=mail_sends.id AND h.state='sending')", [workspace, before])).rowCount ?? 0;
    },
    aliases: async (on, workspace, mailbox) => (mailbox === undefined
      ? await on.query<MailAliasRow>("SELECT * FROM mail_aliases WHERE workspace_id = $1 ORDER BY alias_address", [workspace])
      : await on.query<MailAliasRow>("SELECT * FROM mail_aliases WHERE workspace_id = $1 AND target_address = $2 ORDER BY alias_address", [workspace, mailbox])).rows.map(aliasRow),
    async alias(on, workspace, aliasAddress) {
      const row = (await on.query<MailAliasRow>("SELECT * FROM mail_aliases WHERE workspace_id = $1 AND alias_address = $2", [workspace, aliasAddress])).rows[0];
      return row && aliasRow(row);
    },
    addAlias: async (on, record) => ((await on.query("INSERT INTO mail_aliases (workspace_id, alias_address, target_address, created_by, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", aliasValues(record))).rowCount ?? 0) > 0,
    removeAlias: async (on, workspace, aliasAddress) => ((await on.query("DELETE FROM mail_aliases WHERE workspace_id = $1 AND alias_address = $2", [workspace, aliasAddress])).rowCount ?? 0) > 0,
    orgRules: async (on, workspace) => (await on.query<MailOrgRuleRow>("SELECT * FROM mail_org_rules WHERE workspace_id = $1 ORDER BY priority, id", [workspace])).rows.map(orgRuleRow),
    async orgRule(on, workspace, id) {
      const row = (await on.query<MailOrgRuleRow>("SELECT * FROM mail_org_rules WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && orgRuleRow(row);
    },
    async putOrgRule(on, rule) {
      await on.query(`INSERT INTO mail_org_rules (workspace_id, id, name, direction, enabled, priority, conditions, action, created_by, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, direction = excluded.direction, enabled = excluded.enabled, priority = excluded.priority,
          conditions = excluded.conditions, action = excluded.action, updated_at = excluded.updated_at`, orgRuleValues(rule));
    },
    removeOrgRule: async (on, workspace, id) => ((await on.query("DELETE FROM mail_org_rules WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0,
    blockedSenders: async (on, workspace, user) => (await on.query<MailBlockedSenderRow>("SELECT * FROM mail_blocked_senders WHERE workspace_id = $1 AND user_id = $2 ORDER BY sender", [workspace, user])).rows.map(blockedSenderRow),
    async putBlockedSender(on, record) {
      await on.query(`INSERT INTO mail_blocked_senders (workspace_id, user_id, sender, action, created_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, user_id, sender) DO UPDATE SET action = excluded.action`, blockedSenderValues(record));
    },
    removeBlockedSender: async (on, workspace, user, sender) => ((await on.query("DELETE FROM mail_blocked_senders WHERE workspace_id = $1 AND user_id = $2 AND sender = $3", [workspace, user, sender])).rowCount ?? 0) > 0,
    importJobs: async (on, workspace, filter) => (await on.query<MailImportJobRow>(
      "SELECT * FROM mail_import_jobs WHERE workspace_id = $1 AND ($2::text IS NULL OR scope = $2) AND ($3::text IS NULL OR owner_id = $3) ORDER BY created_at DESC, id DESC",
      [workspace, filter?.scope ?? null, filter?.ownerId ?? null],
    )).rows.map(importJobRow),
    async importJob(on, workspace, id) {
      const row = (await on.query<MailImportJobRow>("SELECT * FROM mail_import_jobs WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && importJobRow(row);
    },
    async putImportJob(on, job) {
      await on.query(`INSERT INTO mail_import_jobs (workspace_id, id, scope, source_kind, provider, name, owner_id, created_by, source_host, source_port, source_security, folder_map, state, total_items, completed_items, failed_items, messages_copied, messages_skipped, messages_failed, error, created_at, updated_at, completed_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
        ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, folder_map = excluded.folder_map, state = excluded.state, total_items = excluded.total_items, completed_items = excluded.completed_items, failed_items = excluded.failed_items, messages_copied = excluded.messages_copied, messages_skipped = excluded.messages_skipped, messages_failed = excluded.messages_failed, error = excluded.error, updated_at = excluded.updated_at, completed_at = excluded.completed_at`, importJobValues(job));
    },
    importItems: async (on, workspace, jobId) => (await on.query<MailImportItemRow>(
      "SELECT * FROM mail_import_items WHERE workspace_id = $1 AND job_id = $2 ORDER BY created_at, id",
      [workspace, jobId],
    )).rows.map(importItemRow),
    async importItem(on, workspace, jobId, id) {
      const row = (await on.query<MailImportItemRow>("SELECT * FROM mail_import_items WHERE workspace_id = $1 AND job_id = $2 AND id = $3", [workspace, jobId, id])).rows[0];
      return row && importItemRow(row);
    },
    async putImportItem(on, item) {
      await on.query(`INSERT INTO mail_import_items (workspace_id, job_id, id, source_address, source_user, target_address, target_user, secret_ref, state, folders, imported_keys, messages_copied, messages_skipped, messages_failed, errors, last_error, attempts, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
        ON CONFLICT (workspace_id, job_id, id) DO UPDATE SET source_user = excluded.source_user, secret_ref = excluded.secret_ref, state = excluded.state, folders = excluded.folders, imported_keys = excluded.imported_keys, messages_copied = excluded.messages_copied, messages_skipped = excluded.messages_skipped, messages_failed = excluded.messages_failed, errors = excluded.errors, last_error = excluded.last_error, attempts = excluded.attempts, updated_at = excluded.updated_at`, importItemValues(item));
    },
    externalSyncs: async (on, workspace, user) => (user === undefined
      ? await on.query<MailExternalSyncRow>("SELECT * FROM mail_external_sync WHERE workspace_id = $1 ORDER BY address, user_id", [workspace])
      : await on.query<MailExternalSyncRow>("SELECT * FROM mail_external_sync WHERE workspace_id = $1 AND user_id = $2 ORDER BY address", [workspace, user])).rows.map(externalSyncRow),
    async externalSync(on, workspace, user, address) {
      const row = (await on.query<MailExternalSyncRow>("SELECT * FROM mail_external_sync WHERE workspace_id = $1 AND user_id = $2 AND address = $3", [workspace, user, address])).rows[0];
      return row && externalSyncRow(row);
    },
    async putExternalSync(on, record) {
      await on.query(`INSERT INTO mail_external_sync (workspace_id, user_id, address, provider, status, last_synced_at, inbox_total, inbox_unread, folder_count, cursor, last_error, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (workspace_id, user_id, address) DO UPDATE SET provider = excluded.provider, status = excluded.status, last_synced_at = excluded.last_synced_at,
          inbox_total = excluded.inbox_total, inbox_unread = excluded.inbox_unread, folder_count = excluded.folder_count, cursor = excluded.cursor, last_error = excluded.last_error, updated_at = excluded.updated_at`, externalSyncValues(record));
    },
    removeExternalSync: async (on, workspace, user, address) => ((await on.query("DELETE FROM mail_external_sync WHERE workspace_id = $1 AND user_id = $2 AND address = $3", [workspace, user, address])).rowCount ?? 0) > 0,
    listAppPasswords: async (on, workspace, user) => (await on.query<MailAppPasswordRow>(
      "SELECT * FROM mail_app_passwords WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL ORDER BY created_at DESC, id DESC",
      [workspace, user],
    )).rows.map(appPasswordRow),
    appPasswordsByPrefix: async (on, prefix) => (await on.query<MailAppPasswordRow>(
      "SELECT * FROM mail_app_passwords WHERE prefix = $1 AND revoked_at IS NULL",
      [prefix],
    )).rows.map(appPasswordRow),
    async createAppPassword(on, record) {
      await on.query(
        "INSERT INTO mail_app_passwords (id, workspace_id, user_id, name, prefix, secret_hash, created_at, last_used_at, revoked_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        appPasswordValues(record),
      );
    },
    async verifyAppPassword(on, prefix, secret) {
      const rows = (await on.query<MailAppPasswordRow>("SELECT * FROM mail_app_passwords WHERE prefix = $1 AND revoked_at IS NULL", [prefix])).rows.map(appPasswordRow);
      for (const candidate of rows) {
        if (await verifyAppPasswordHash(secret, candidate.secretHash).catch(() => false)) return candidate;
      }
      return undefined;
    },
    revokeAppPassword: async (on, workspace, user, id, revokedAt) => ((await on.query(
      "UPDATE mail_app_passwords SET revoked_at = $1 WHERE workspace_id = $2 AND user_id = $3 AND id = $4 AND revoked_at IS NULL",
      [revokedAt, workspace, user, id],
    )).rowCount ?? 0) > 0,
    revokeAllAppPasswords: async (on, workspace, user, revokedAt) => (await on.query(
      "UPDATE mail_app_passwords SET revoked_at = $1 WHERE workspace_id = $2 AND user_id = $3 AND revoked_at IS NULL",
      [revokedAt, workspace, user],
    )).rowCount ?? 0,
    async touchAppPassword(on, workspace, id, usedAt) {
      await on.query("UPDATE mail_app_passwords SET last_used_at = $1 WHERE workspace_id = $2 AND id = $3", [usedAt, workspace, id]);
    },
    bindingsByAddress: async (on, address) => (await on.query<MailBindingRow>(
      "SELECT * FROM mail_bindings WHERE LOWER(address) = LOWER($1) ORDER BY created_at, workspace_id",
      [address],
    )).rows.map(bindingRow),
    sharedMailboxByAddress: async (on, address) => (await on.query<SharedMailboxRow>(
      "SELECT * FROM mail_shared WHERE LOWER(address) = LOWER($1) ORDER BY workspace_id",
      [address],
    )).rows.map(sharedRow),
    aliasByAddress: async (on, aliasAddress) => (await on.query<MailAliasRow>(
      "SELECT * FROM mail_aliases WHERE LOWER(alias_address) = LOWER($1) ORDER BY workspace_id",
      [aliasAddress],
    )).rows.map(aliasRow),
  }, { lock: "mail" });
}
