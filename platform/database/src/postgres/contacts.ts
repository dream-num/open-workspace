import type { ContactsRepository } from "@open-workspace/contacts-server/repository";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresContacts(database: PostgresDatabase): ContactsRepository {
  return repositoryOf<ContactsRepository>(database, {
    async list(on, workspace, owner) {
      return (await on.query<{ contact: string }>("SELECT contact FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 ORDER BY id", [workspace, owner])).rows.map(row => JSON.parse(row.contact));
    },
    async get(on, workspace, owner, id) {
      const row = (await on.query<{ contact: string }>("SELECT contact FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id])).rows[0];
      return row && JSON.parse(row.contact);
    },
    async modified(on, workspace, owner, id) {
      const row = (await on.query<{ modified_at: string | null }>("SELECT modified_at FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id])).rows[0];
      return row?.modified_at == null ? undefined : Number(row.modified_at);
    },
    async save(on, workspace, owner, contact) {
      await on.query("INSERT INTO personal_contacts(workspace_id,owner_id,id,contact,modified_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,owner_id,id) DO UPDATE SET contact=excluded.contact,modified_at=excluded.modified_at", [workspace, owner, contact.id, JSON.stringify(contact), Date.now()]);
    },
    async remove(on, workspace, owner, id) { await on.query("DELETE FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id]); },
  }, { lock: "contacts" });
}
