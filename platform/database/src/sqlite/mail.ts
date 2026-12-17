import { appPasswordRow, appPasswordValues, verifyAppPasswordHash, type MailAppPasswordRow, type MailRepository } from "@open-workspace/mail-server/repository";
import {
  aliasRow, aliasValues, bindingRow, bindingValues, blockedSenderRow, blockedSenderValues, deliveryRow, deliverySearchSql, deliveryValues, externalSyncRow, externalSyncValues, importItemRow, importItemValues, importJobRow, importJobValues, memberRow, memberValues, orgRuleRow, orgRuleValues, sendRow, sendValues, sharedRow, sharedValues, signInRow, signInValues,
  type MailAliasRow, type MailBindingRow, type MailBlockedSenderRow, type MailDeliveryRow, type MailExternalSyncRow, type MailImportItemRow, type MailImportJobRow, type MailOrgRuleRow, type MailSendRow, type MailSignInRow, type SharedMailboxRow, type SharedMemberRow,
} from "../schema/mail.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteMail(database: SqliteDatabase): MailRepository {
  const sql = (text: string) => database.prepare(text);
  const bindingsOf = sql("SELECT * FROM mail_bindings WHERE workspace_id = ? AND user_id = ? ORDER BY created_at, address");
  const allBindings = sql("SELECT * FROM mail_bindings WHERE workspace_id = ? ORDER BY created_at, address");
  const putBinding = sql(`INSERT INTO mail_bindings (workspace_id, user_id, address, provider, state, created_at, secret_ref, kind, via, name, server, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id, address) DO UPDATE SET provider = excluded.provider, state = excluded.state, secret_ref = excluded.secret_ref, kind = excluded.kind,
      via = excluded.via, name = excluded.name, server = excluded.server, reason = excluded.reason`);
  const removeBinding = sql("DELETE FROM mail_bindings WHERE workspace_id = ? AND user_id = ? AND address = ?");
  const shared = sql("SELECT * FROM mail_shared WHERE workspace_id = ? ORDER BY address");
  const oneShared = sql("SELECT * FROM mail_shared WHERE workspace_id = ? AND address = ?");
  const addShared = sql("INSERT INTO mail_shared (workspace_id, address, name, provider, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const removeMembersOf = sql("DELETE FROM mail_shared_members WHERE workspace_id = ? AND address = ?");
  const removeShared = sql("DELETE FROM mail_shared WHERE workspace_id = ? AND address = ?");
  const members = sql("SELECT * FROM mail_shared_members WHERE workspace_id = ? AND address = ? ORDER BY user_id");
  const memberships = sql("SELECT * FROM mail_shared_members WHERE workspace_id = ? AND user_id = ? ORDER BY address");
  const putMember = sql(`INSERT INTO mail_shared_members (workspace_id, address, user_id, can_read, can_send, can_manage, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, address, user_id) DO UPDATE SET can_read = excluded.can_read, can_send = excluded.can_send, can_manage = excluded.can_manage, updated_at = excluded.updated_at`);
  const removeMember = sql("DELETE FROM mail_shared_members WHERE workspace_id = ? AND address = ? AND user_id = ?");
  const send = sql("SELECT * FROM mail_sends WHERE workspace_id = ? AND id = ?");
  const addSend = sql(`INSERT INTO mail_sends (workspace_id, id, user_id, mailbox, from_address, message_id, kind, fingerprint, state, outcome, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const updateSend = sql("UPDATE mail_sends SET state = ?, outcome = ?, updated_at = ? WHERE workspace_id = ? AND id = ?");
  const removeSend = sql("DELETE FROM mail_sends WHERE workspace_id = ? AND id = ?");
  const addSignIn = sql("INSERT INTO mail_sign_ins (id, workspace_id, user_id, provider, verifier, redirect_uri, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const takeSignIn = sql("DELETE FROM mail_sign_ins WHERE id = ? AND (? IS NULL OR (workspace_id = ? AND user_id = ?)) RETURNING *");
  const expiredSignIns = sql("DELETE FROM mail_sign_ins WHERE expires_at < ? RETURNING *");
  const sendByMessageId = sql("SELECT * FROM mail_sends WHERE workspace_id = ? AND mailbox = ? AND message_id = ? ORDER BY created_at DESC LIMIT 1");
  const deliveries = sql("SELECT * FROM mail_delivery WHERE workspace_id = ? AND send_id = ? ORDER BY recipient");
  const putDelivery = sql(`INSERT INTO mail_delivery (workspace_id, send_id, recipient, status, reason, attempts, first_at, updated_at, tries, next_at, queue_id, host) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, send_id, recipient) DO UPDATE SET status = excluded.status, reason = excluded.reason, attempts = excluded.attempts, updated_at = excluded.updated_at,
      tries = excluded.tries, next_at = excluded.next_at, queue_id = excluded.queue_id, host = excluded.host`);
  const pruneHolds = sql("DELETE FROM mail_send_holds WHERE workspace_id=? AND undo_until < ? AND state IN ('cancelled','finished')");
  const pruneDeliveries = sql("DELETE FROM mail_delivery WHERE workspace_id = ? AND send_id IN (SELECT id FROM mail_sends WHERE workspace_id = ? AND created_at < ? AND NOT EXISTS (SELECT 1 FROM mail_send_holds h WHERE h.workspace_id=mail_sends.workspace_id AND h.id=mail_sends.id AND h.state='sending'))");
  const pruneSends = sql("DELETE FROM mail_sends WHERE workspace_id = ? AND created_at < ? AND NOT EXISTS (SELECT 1 FROM mail_send_holds h WHERE h.workspace_id=mail_sends.workspace_id AND h.id=mail_sends.id AND h.state='sending')");
  const oneImport = sql("SELECT record FROM mail_imports WHERE workspace_id=? AND id=?");
  const allImports = sql("SELECT record FROM mail_imports WHERE workspace_id=? ORDER BY id");
  const addImport = sql("INSERT INTO mail_imports(workspace_id,id,revision,record) VALUES (?,?,?,?) ON CONFLICT DO NOTHING");
  const updateImport = sql("UPDATE mail_imports SET revision=?,record=? WHERE workspace_id=? AND id=? AND revision=?");
  const star = sql("SELECT record FROM mail_star_operations WHERE workspace_id=? AND id=?");
  const hold = sql("SELECT record FROM mail_send_holds WHERE workspace_id=? AND id=?");
  const holdByTask = sql("SELECT record FROM mail_send_holds WHERE workspace_id=? AND task=?");
  const heldDraft = sql("SELECT 1 FROM mail_send_holds WHERE workspace_id=? AND mailbox=? AND draft=? AND state IN ('waiting','sending')");
  const insertHold = sql("INSERT INTO mail_send_holds (workspace_id,id,mailbox,draft,state,record,task,undo_until) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING");
  const updateHold = sql("UPDATE mail_send_holds SET state=?,record=?,task=? WHERE workspace_id=? AND id=? AND state=?");
  const createStar = sql("INSERT INTO mail_star_operations(workspace_id,id,revision,record) VALUES (?,?,?,?) ON CONFLICT DO NOTHING");
  const updateStar = sql("UPDATE mail_star_operations SET revision=?,record=? WHERE workspace_id=? AND id=? AND revision=?");
  const deleteStar = sql("DELETE FROM mail_star_operations WHERE workspace_id=? AND id=? AND revision=?");
  const allAliases = sql("SELECT * FROM mail_aliases WHERE workspace_id = ? ORDER BY alias_address");
  const aliasesOf = sql("SELECT * FROM mail_aliases WHERE workspace_id = ? AND target_address = ? ORDER BY alias_address");
  const oneAlias = sql("SELECT * FROM mail_aliases WHERE workspace_id = ? AND alias_address = ?");
  const addAlias = sql("INSERT INTO mail_aliases (workspace_id, alias_address, target_address, created_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const removeAlias = sql("DELETE FROM mail_aliases WHERE workspace_id = ? AND alias_address = ?");
  const allRules = sql("SELECT * FROM mail_org_rules WHERE workspace_id = ? ORDER BY priority, id");
  const oneRule = sql("SELECT * FROM mail_org_rules WHERE workspace_id = ? AND id = ?");
  const putRule = sql(`INSERT INTO mail_org_rules (workspace_id, id, name, direction, enabled, priority, conditions, action, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, direction = excluded.direction, enabled = excluded.enabled, priority = excluded.priority,
      conditions = excluded.conditions, action = excluded.action, updated_at = excluded.updated_at`);
  const removeRule = sql("DELETE FROM mail_org_rules WHERE workspace_id = ? AND id = ?");
  const blockedOf = sql("SELECT * FROM mail_blocked_senders WHERE workspace_id = ? AND user_id = ? ORDER BY sender");
  const putBlocked = sql(`INSERT INTO mail_blocked_senders (workspace_id, user_id, sender, action, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id, sender) DO UPDATE SET action = excluded.action`);
  const removeBlocked = sql("DELETE FROM mail_blocked_senders WHERE workspace_id = ? AND user_id = ? AND sender = ?");
  const allImportJobs = sql("SELECT * FROM mail_import_jobs WHERE workspace_id = ? AND (? IS NULL OR scope = ?) AND (? IS NULL OR owner_id = ?) ORDER BY created_at DESC, id DESC");
  const oneImportJob = sql("SELECT * FROM mail_import_jobs WHERE workspace_id = ? AND id = ?");
  const putImportJob = sql(`INSERT INTO mail_import_jobs (workspace_id, id, scope, source_kind, provider, name, owner_id, created_by, source_host, source_port, source_security, folder_map, state, total_items, completed_items, failed_items, messages_copied, messages_skipped, messages_failed, error, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, folder_map = excluded.folder_map, state = excluded.state, total_items = excluded.total_items, completed_items = excluded.completed_items, failed_items = excluded.failed_items, messages_copied = excluded.messages_copied, messages_skipped = excluded.messages_skipped, messages_failed = excluded.messages_failed, error = excluded.error, updated_at = excluded.updated_at, completed_at = excluded.completed_at`);
  const allImportItems = sql("SELECT * FROM mail_import_items WHERE workspace_id = ? AND job_id = ? ORDER BY created_at, id");
  const oneImportItem = sql("SELECT * FROM mail_import_items WHERE workspace_id = ? AND job_id = ? AND id = ?");
  const putImportItem = sql(`INSERT INTO mail_import_items (workspace_id, job_id, id, source_address, source_user, target_address, target_user, secret_ref, state, folders, imported_keys, messages_copied, messages_skipped, messages_failed, errors, last_error, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, job_id, id) DO UPDATE SET source_user = excluded.source_user, secret_ref = excluded.secret_ref, state = excluded.state, folders = excluded.folders, imported_keys = excluded.imported_keys, messages_copied = excluded.messages_copied, messages_skipped = excluded.messages_skipped, messages_failed = excluded.messages_failed, errors = excluded.errors, last_error = excluded.last_error, attempts = excluded.attempts, updated_at = excluded.updated_at`);
  const allExternalSyncs = sql("SELECT * FROM mail_external_sync WHERE workspace_id = ? ORDER BY address, user_id");
  const userExternalSyncs = sql("SELECT * FROM mail_external_sync WHERE workspace_id = ? AND user_id = ? ORDER BY address");
  const oneExternalSync = sql("SELECT * FROM mail_external_sync WHERE workspace_id = ? AND user_id = ? AND address = ?");
  const putExternalSync = sql(`INSERT INTO mail_external_sync (workspace_id, user_id, address, provider, status, last_synced_at, inbox_total, inbox_unread, folder_count, cursor, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id, address) DO UPDATE SET provider = excluded.provider, status = excluded.status, last_synced_at = excluded.last_synced_at,
      inbox_total = excluded.inbox_total, inbox_unread = excluded.inbox_unread, folder_count = excluded.folder_count, cursor = excluded.cursor, last_error = excluded.last_error, updated_at = excluded.updated_at`);
  const removeExternalSync = sql("DELETE FROM mail_external_sync WHERE workspace_id = ? AND user_id = ? AND address = ?");
  const listAppPasswordsSql = sql("SELECT * FROM mail_app_passwords WHERE workspace_id = ? AND user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC");
  const appPasswordsByPrefixSql = sql("SELECT * FROM mail_app_passwords WHERE prefix = ? AND revoked_at IS NULL");
  const insertAppPasswordSql = sql("INSERT INTO mail_app_passwords (id, workspace_id, user_id, name, prefix, secret_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const revokeAppPasswordSql = sql("UPDATE mail_app_passwords SET revoked_at = ? WHERE workspace_id = ? AND user_id = ? AND id = ? AND revoked_at IS NULL");
  const revokeAllAppPasswordsSql = sql("UPDATE mail_app_passwords SET revoked_at = ? WHERE workspace_id = ? AND user_id = ? AND revoked_at IS NULL");
  const touchAppPasswordSql = sql("UPDATE mail_app_passwords SET last_used_at = ? WHERE workspace_id = ? AND id = ?");
  const bindingsByAddressSql = sql("SELECT * FROM mail_bindings WHERE LOWER(address) = LOWER(?) ORDER BY created_at, workspace_id");
  const sharedByAddressSql = sql("SELECT * FROM mail_shared WHERE LOWER(address) = LOWER(?) ORDER BY workspace_id");
  const aliasByAddressSql = sql("SELECT * FROM mail_aliases WHERE LOWER(alias_address) = LOWER(?) ORDER BY workspace_id");
  type BaseMailRepository = Omit<MailRepository, "verifyAppPassword" | "atomically"> & { atomically<T>(change: (store: BaseMailRepository) => Promise<T>): Promise<T> };
  const attachVerify = (target: BaseMailRepository): MailRepository => ({
    ...target,
    async verifyAppPassword(prefix, secret) {
      const candidates = await target.appPasswordsByPrefix(prefix);
      for (const candidate of candidates) {
        if (await verifyAppPasswordHash(secret, candidate.secretHash).catch(() => false)) return candidate;
      }
      return undefined;
    },
    atomically: (change) => target.atomically((inside) => change(attachVerify(inside))),
  });
  return attachVerify(repositoryOf<BaseMailRepository>(database, {
    groupRoutes(workspace) {
      return (sql("SELECT record FROM mail_group_routes WHERE workspace_id = ?").all(workspace) as { record: string }[]).map(row => JSON.parse(row.record));
    },
    groupRoute(address) {
      const row = sql("SELECT record FROM mail_group_routes WHERE address = ?").get(address) as { record: string } | undefined;
      return row && JSON.parse(row.record);
    },
    putGroupRoute(route, expected) {
      const { workspace, groupId, address, version } = route;
      if (!expected) return sql("INSERT INTO mail_group_routes VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(workspace, groupId, address, version, JSON.stringify(route)).changes > 0;
      return sql("UPDATE mail_group_routes SET address=?, version=?, record=? WHERE workspace_id=? AND group_id=? AND version=?")
        .run(address, version, JSON.stringify(route), workspace, groupId, expected).changes > 0;
    },
    replyRoute(workspace, address, messageId) {
      const row = sql("SELECT record FROM mail_reply_routes WHERE workspace_id=? AND address=? AND message_id=?").get(workspace, address, messageId) as { record: string } | undefined;
      return row && JSON.parse(row.record);
    },
    putReplyRoute(route) {
      return sql("INSERT INTO mail_reply_routes VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(route.workspace, route.address, route.messageId, JSON.stringify(route), route.createdAt).changes > 0;
    },
    hold(workspace, send) {
      const row = hold.get(workspace, send) as { record: string } | undefined;
      return row && JSON.parse(row.record);
    },
    holdByTask(workspace, task) {
      const row = holdByTask.get(workspace, task) as { record: string } | undefined;
      return row && JSON.parse(row.record);
    },
    heldDraft: (workspace, mailbox, draft) => Boolean(heldDraft.get(workspace, mailbox, draft)),
    putHold(row, expected) {
      const value = JSON.stringify(row);
      return (expected === null ? insertHold.run(row.workspace, row.send, row.mailbox, row.draft ?? null, row.state, value, row.task, row.undoUntil)
        : updateHold.run(row.state, value, row.task, row.workspace, row.send, expected)).changes === 1;
    },
    starOperation(workspace, key) {
      const row = star.get(workspace, key) as { record: string } | undefined;
      return row && JSON.parse(row.record);
    },
    putStarOperation(workspace, key, expected, next) {
      if (!next) return deleteStar.run(workspace, key, expected).changes === 1;
      const values = JSON.stringify(next);
      return (expected === null ? createStar.run(workspace, key, next.version, values) : updateStar.run(next.version, values, workspace, key, expected)).changes === 1;
    },
    importRecord: (workspace, id) => {
      const row = oneImport.get(workspace, id) as { record: string } | undefined;
      return row && JSON.parse(row.record);
    },
    imports: (workspace) => (allImports.all(workspace) as { record: string }[]).map((row) => JSON.parse(row.record)),
    putImport: (record, expected) => (expected === null
      ? addImport.run(record.workspace, record.id, record.revision, JSON.stringify(record))
      : updateImport.run(record.revision, JSON.stringify(record), record.workspace, record.id, expected)).changes > 0,
    bindings: (workspace, user) => ((user === undefined ? allBindings.all(workspace) : bindingsOf.all(workspace, user)) as MailBindingRow[]).map(bindingRow),
    putBinding: (binding) => void putBinding.run(...bindingValues(binding)),
    removeBinding: (workspace, user, address) => removeBinding.run(workspace, user, address).changes > 0,
    sharedMailboxes: (workspace) => (shared.all(workspace) as SharedMailboxRow[]).map(sharedRow),
    sharedMailbox: (workspace, address) => { const row = oneShared.get(workspace, address) as SharedMailboxRow | undefined; return row && sharedRow(row); },
    addSharedMailbox: (entry) => addShared.run(...sharedValues(entry)).changes > 0,
    removeSharedMailbox: (workspace, address) => { removeMembersOf.run(workspace, address); removeShared.run(workspace, address); },
    members: (workspace, address) => (members.all(workspace, address) as SharedMemberRow[]).map(memberRow),
    memberships: (workspace, user) => (memberships.all(workspace, user) as SharedMemberRow[]).map(memberRow),
    putMember: (member) => void putMember.run(...memberValues(member)),
    removeMember: (workspace, address, user) => void removeMember.run(workspace, address, user),
    send: (workspace, id) => { const row = send.get(workspace, id) as MailSendRow | undefined; return row && sendRow(row); },
    addSend: (entry) => addSend.run(...sendValues(entry)).changes > 0,
    updateSend: (entry) => void updateSend.run(entry.state, entry.outcome ? JSON.stringify(entry.outcome) : null, entry.updatedAt, entry.workspace, entry.id),
    removeSend: (workspace, id) => void removeSend.run(workspace, id),
    addSignIn: (signIn) => void addSignIn.run(...signInValues(signIn)),
    takeSignIn: (id, workspace, user) => { const row = takeSignIn.get(id, workspace ?? null, workspace ?? null, user ?? null) as MailSignInRow | undefined; return row && signInRow(row); },
    expiredSignIns: (before) => (expiredSignIns.all(before) as MailSignInRow[]).map(signInRow),
    sendByMessageId: (workspace, mailbox, messageId) => { const row = sendByMessageId.get(workspace, mailbox, messageId) as MailSendRow | undefined; return row && sendRow(row); },
    deliveries: (workspace, send) => (deliveries.all(workspace, send) as MailDeliveryRow[]).map(deliveryRow),
    putDelivery: (record) => void putDelivery.run(...deliveryValues(record)),
    searchDeliveries: (workspace, search) => {
      const { sql: text, values } = deliverySearchSql(workspace, search);
      return (database.prepare(text).all(...values as (string | number)[]) as MailSendRow[]).map(sendRow);
    },
    pruneSends: (workspace, before) => {
      sql("DELETE FROM mail_reply_routes WHERE workspace_id = ? AND created_at < ?").run(workspace, before);
      pruneHolds.run(workspace, before);
      pruneDeliveries.run(workspace, workspace, before);
      return pruneSends.run(workspace, before).changes;
    },
    aliases: (workspace, mailbox) => ((mailbox === undefined ? allAliases.all(workspace) : aliasesOf.all(workspace, mailbox)) as MailAliasRow[]).map(aliasRow),
    alias: (workspace, aliasAddress) => { const row = oneAlias.get(workspace, aliasAddress) as MailAliasRow | undefined; return row && aliasRow(row); },
    addAlias: (record) => addAlias.run(...aliasValues(record)).changes > 0,
    removeAlias: (workspace, aliasAddress) => removeAlias.run(workspace, aliasAddress).changes > 0,
    orgRules: (workspace) => (allRules.all(workspace) as MailOrgRuleRow[]).map(orgRuleRow),
    orgRule: (workspace, id) => { const row = oneRule.get(workspace, id) as MailOrgRuleRow | undefined; return row && orgRuleRow(row); },
    putOrgRule: (rule) => void putRule.run(...orgRuleValues(rule)),
    removeOrgRule: (workspace, id) => removeRule.run(workspace, id).changes > 0,
    blockedSenders: (workspace, user) => (blockedOf.all(workspace, user) as MailBlockedSenderRow[]).map(blockedSenderRow),
    putBlockedSender: (record) => void putBlocked.run(...blockedSenderValues(record)),
    removeBlockedSender: (workspace, user, sender) => removeBlocked.run(workspace, user, sender).changes > 0,
    importJobs: (workspace, filter) => (allImportJobs.all(workspace, filter?.scope ?? null, filter?.scope ?? null, filter?.ownerId ?? null, filter?.ownerId ?? null) as MailImportJobRow[]).map(importJobRow),
    importJob: (workspace, id) => { const row = oneImportJob.get(workspace, id) as MailImportJobRow | undefined; return row && importJobRow(row); },
    putImportJob: (job) => void putImportJob.run(...importJobValues(job)),
    importItems: (workspace, jobId) => (allImportItems.all(workspace, jobId) as MailImportItemRow[]).map(importItemRow),
    importItem: (workspace, jobId, id) => { const row = oneImportItem.get(workspace, jobId, id) as MailImportItemRow | undefined; return row && importItemRow(row); },
    putImportItem: (item) => void putImportItem.run(...importItemValues(item)),
    externalSyncs: (workspace, user) => ((user === undefined ? allExternalSyncs.all(workspace) : userExternalSyncs.all(workspace, user)) as MailExternalSyncRow[]).map(externalSyncRow),
    externalSync: (workspace, user, address) => { const row = oneExternalSync.get(workspace, user, address) as MailExternalSyncRow | undefined; return row && externalSyncRow(row); },
    putExternalSync: (record) => void putExternalSync.run(...externalSyncValues(record)),
    removeExternalSync: (workspace, user, address) => removeExternalSync.run(workspace, user, address).changes > 0,
    listAppPasswords: (workspace, user) => (listAppPasswordsSql.all(workspace, user) as MailAppPasswordRow[]).map(appPasswordRow),
    appPasswordsByPrefix: (prefix) => (appPasswordsByPrefixSql.all(prefix) as MailAppPasswordRow[]).map(appPasswordRow),
    createAppPassword: (record) => void insertAppPasswordSql.run(...appPasswordValues(record)),
    revokeAppPassword: (workspace, user, id, revokedAt) => revokeAppPasswordSql.run(revokedAt, workspace, user, id).changes > 0,
    revokeAllAppPasswords: (workspace, user, revokedAt) => revokeAllAppPasswordsSql.run(revokedAt, workspace, user).changes,
    touchAppPassword: (workspace, id, usedAt) => void touchAppPasswordSql.run(usedAt, workspace, id),
    bindingsByAddress: (address) => (bindingsByAddressSql.all(address) as MailBindingRow[]).map(bindingRow),
    sharedMailboxByAddress: (address) => (sharedByAddressSql.all(address) as SharedMailboxRow[]).map(sharedRow),
    aliasByAddress: (aliasAddress) => (aliasByAddressSql.all(aliasAddress) as MailAliasRow[]).map(aliasRow),
  }));
}
