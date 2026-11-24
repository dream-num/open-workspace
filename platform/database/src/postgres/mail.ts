import type { MailRepository } from "@open-workspace/mail-server/repository";
import {
  bindingRow, bindingValues, memberRow, memberValues, sendRow, sendValues, sharedRow, sharedValues, signInRow, signInValues,
  type MailBindingRow, type MailSendRow, type MailSignInRow, type SharedMailboxRow, type SharedMemberRow,
} from "../schema/mail.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresMail(database: PostgresDatabase): MailRepository {
  return repositoryOf<MailRepository>(database, {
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
    async takeSignIn(on, id) {
      const row = (await on.query<MailSignInRow>("DELETE FROM mail_sign_ins WHERE id = $1 RETURNING *", [id])).rows[0];
      return row && signInRow(row);
    },
    expiredSignIns: async (on, before) => (await on.query<MailSignInRow>("DELETE FROM mail_sign_ins WHERE expires_at < $1 RETURNING *", [before])).rows.map(signInRow),
  }, { lock: "mail" });
}
