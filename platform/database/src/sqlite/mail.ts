import type { MailRepository } from "@open-workspace/mail-server/repository";
import {
  bindingRow, bindingValues, deliveryRow, deliverySearchSql, deliveryValues, memberRow, memberValues, sendRow, sendValues, sharedRow, sharedValues, signInRow, signInValues,
  type MailBindingRow, type MailDeliveryRow, type MailSendRow, type MailSignInRow, type SharedMailboxRow, type SharedMemberRow,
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
  const pruneDeliveries = sql("DELETE FROM mail_delivery WHERE workspace_id = ? AND send_id IN (SELECT id FROM mail_sends WHERE workspace_id = ? AND created_at < ?)");
  const pruneSends = sql("DELETE FROM mail_sends WHERE workspace_id = ? AND created_at < ?");
  const oneImport = sql("SELECT record FROM mail_imports WHERE workspace_id=? AND id=?");
  const allImports = sql("SELECT record FROM mail_imports WHERE workspace_id=? ORDER BY id");
  const addImport = sql("INSERT INTO mail_imports(workspace_id,id,revision,record) VALUES (?,?,?,?) ON CONFLICT DO NOTHING");
  const updateImport = sql("UPDATE mail_imports SET revision=?,record=? WHERE workspace_id=? AND id=? AND revision=?");
  const star = sql("SELECT record FROM mail_star_operations WHERE workspace_id=? AND id=?");
  const createStar = sql("INSERT INTO mail_star_operations(workspace_id,id,revision,record) VALUES (?,?,?,?) ON CONFLICT DO NOTHING");
  const updateStar = sql("UPDATE mail_star_operations SET revision=?,record=? WHERE workspace_id=? AND id=? AND revision=?");
  const deleteStar = sql("DELETE FROM mail_star_operations WHERE workspace_id=? AND id=? AND revision=?");
  return repositoryOf<MailRepository>(database, {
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
    pruneSends: (workspace, before) => { pruneDeliveries.run(workspace, workspace, before); return pruneSends.run(workspace, before).changes; },
  });
}
