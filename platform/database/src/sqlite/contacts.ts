import type { ContactsRepository } from "@open-workspace/contacts-server/repository";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteContacts(database: SqliteDatabase): ContactsRepository {
  return repositoryOf<ContactsRepository>(database, {
    list(workspace, owner) {
      const rows = database.prepare("SELECT contact FROM personal_contacts WHERE workspace_id=? AND owner_id=? ORDER BY id")
        .all(workspace, owner) as { contact: string }[];
      return rows.map(row => JSON.parse(row.contact));
    },
    get(workspace, owner, id) {
      const row = database.prepare("SELECT contact FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND id=?").get(workspace, owner, id) as { contact: string } | undefined;
      return row && JSON.parse(row.contact);
    },
    modified(workspace, owner, id) {
      const row = database.prepare("SELECT modified_at FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND id=?").get(workspace, owner, id) as { modified_at: number | null } | undefined;
      return row?.modified_at ?? undefined;
    },
    save(workspace, owner, contact) {
      database.prepare("INSERT INTO personal_contacts(workspace_id,owner_id,id,contact,modified_at) VALUES(?,?,?,?,?) ON CONFLICT(workspace_id,owner_id,id) DO UPDATE SET contact=excluded.contact,modified_at=excluded.modified_at")
        .run(workspace, owner, contact.id, JSON.stringify(contact), Date.now());
    },
    remove(workspace, owner, id) { database.prepare("DELETE FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND id=?").run(workspace, owner, id); },
  });
}
