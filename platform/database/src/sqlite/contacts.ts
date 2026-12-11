import type { ArchivedContact, Contact, ContactLabel, ContactsRepository, OtherContactSource, SharedExternalContact, StoredOtherContact } from "@open-workspace/contacts-server/repository";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

function mapOther(row: {
  id: string; email: string; name: string; phone: string | null; source: string;
  interaction_count: number; first_seen_at: number; last_seen_at: number; dismissed: number;
}): StoredOtherContact {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    ...(row.phone ? { phone: row.phone } : {}),
    source: row.source as OtherContactSource,
    interactionCount: Number(row.interaction_count),
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    dismissed: Boolean(row.dismissed),
  };
}

function attachLabels(contact: Contact, labelIds: string[]): Contact {
  const { labelIds: _dropped, ...rest } = contact;
  return labelIds.length ? { ...rest, labelIds } : rest;
}

export function sqliteContacts(database: SqliteDatabase): ContactsRepository {
  return repositoryOf<ContactsRepository>(database, {
    listForIndex(workspace, owner, after, limit) {
      return database.prepare("SELECT owner_id AS owner, id FROM personal_contacts WHERE workspace_id=? AND (owner_id,id)>(?,?) ORDER BY owner_id,id LIMIT ?")
        .all(workspace, owner, after, limit) as { owner: string; id: string }[];
    },
    list(workspace, owner) {
      const rows = database.prepare("SELECT id, contact FROM personal_contacts WHERE workspace_id=? AND owner_id=? ORDER BY id")
        .all(workspace, owner) as { id: string; contact: string }[];
      const links = database.prepare("SELECT contact_id, label_id FROM contact_label_members WHERE workspace_id=? AND owner_id=? ORDER BY label_id")
        .all(workspace, owner) as { contact_id: string; label_id: string }[];
      const byContact = new Map<string, string[]>();
      for (const link of links) {
        const list = byContact.get(link.contact_id);
        if (list) list.push(link.label_id);
        else byContact.set(link.contact_id, [link.label_id]);
      }
      return rows.map(row => attachLabels(JSON.parse(row.contact) as Contact, byContact.get(row.id) ?? []));
    },
    get(workspace, owner, id) {
      const row = database.prepare("SELECT contact FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND id=?").get(workspace, owner, id) as { contact: string } | undefined;
      if (!row) return undefined;
      const links = database.prepare("SELECT label_id FROM contact_label_members WHERE workspace_id=? AND owner_id=? AND contact_id=? ORDER BY label_id")
        .all(workspace, owner, id) as { label_id: string }[];
      return attachLabels(JSON.parse(row.contact) as Contact, links.map(l => l.label_id));
    },
    modified(workspace, owner, id) {
      const row = database.prepare("SELECT modified_at FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND id=?").get(workspace, owner, id) as { modified_at: number | null } | undefined;
      return row?.modified_at ?? undefined;
    },
    save(workspace, owner, contact) {
      const { labelIds: _labels, ...stored } = contact;
      database.prepare("INSERT INTO personal_contacts(workspace_id,owner_id,id,contact,modified_at) VALUES(?,?,?,?,?) ON CONFLICT(workspace_id,owner_id,id) DO UPDATE SET contact=excluded.contact,modified_at=excluded.modified_at")
        .run(workspace, owner, contact.id, JSON.stringify(stored), Date.now());
    },
    remove(workspace, owner, id) {
      database.prepare("DELETE FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND id=?").run(workspace, owner, id);
    },

    archive(workspace, owner, entry) {
      database.prepare("INSERT INTO contact_trash(workspace_id,owner_id,id,deleted_at,entry) VALUES(?,?,?,?,?)").run(workspace, owner, entry.contact.id, entry.deletedAt, JSON.stringify(entry));
    },
    archived(workspace, owner, cutoff) {
      const rows = database.prepare("SELECT entry FROM contact_trash WHERE workspace_id=? AND owner_id=? AND deleted_at>? ORDER BY deleted_at DESC,id").all(workspace, owner, cutoff) as { entry: string }[];
      return rows.map(row => JSON.parse(row.entry) as ArchivedContact);
    },
    recordFrequency(workspace, owner, id, count) {
      database.prepare("UPDATE personal_contacts SET interactions=interactions+? WHERE workspace_id=? AND owner_id=? AND id=?").run(count, workspace, owner, id);
    },
    frequencies(workspace, owner) {
      return database.prepare("SELECT id, interactions AS count FROM personal_contacts WHERE workspace_id=? AND owner_id=? AND interactions>0").all(workspace, owner) as { id: string; count: number }[];
    },
    sweepTrash(cutoff) {
      database.prepare("DELETE FROM contact_trash WHERE deleted_at<=?").run(cutoff);
    },
    expire(workspace, owner, cutoff) {
      database.prepare("DELETE FROM contact_trash WHERE workspace_id=? AND owner_id=? AND deleted_at<=?").run(workspace, owner, cutoff);
    },
    forget(workspace, owner, id) {
      database.prepare("DELETE FROM contact_trash WHERE workspace_id=? AND owner_id=? AND id=?").run(workspace, owner, id);
    },
    dismissPair(workspace, owner, pair) {
      database.prepare("INSERT INTO dismissed_contact_pairs(workspace_id,owner_id,pair) VALUES(?,?,?) ON CONFLICT DO NOTHING").run(workspace, owner, pair);
    },
    dismissedPairs(workspace, owner) {
      const rows = database.prepare("SELECT pair FROM dismissed_contact_pairs WHERE workspace_id=? AND owner_id=?").all(workspace, owner) as { pair: string }[];
      return rows.map(row => row.pair);
    },

    /* ---- Labels ---- */
    listLabels(workspace, owner) {
      const rows = database.prepare(`
        SELECT l.id, l.name, l.color, l.created_at, l.updated_at, COUNT(m.contact_id) AS contact_count
        FROM contact_labels l
        LEFT JOIN contact_label_members m
          ON m.workspace_id = l.workspace_id AND m.owner_id = l.owner_id AND m.label_id = l.id
        WHERE l.workspace_id=? AND l.owner_id=?
        GROUP BY l.id, l.name, l.color, l.created_at, l.updated_at
        ORDER BY LOWER(l.name), l.id
      `).all(workspace, owner) as { id: string; name: string; color: string | null; created_at: number; updated_at: number; contact_count: number }[];
      return rows.map((row): ContactLabel => ({
        id: row.id,
        name: row.name,
        ...(row.color ? { color: row.color } : {}),
        contactCount: Number(row.contact_count),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }));
    },
    getLabel(workspace, owner, id) {
      const row = database.prepare(`
        SELECT l.id, l.name, l.color, l.created_at, l.updated_at, COUNT(m.contact_id) AS contact_count
        FROM contact_labels l
        LEFT JOIN contact_label_members m
          ON m.workspace_id = l.workspace_id AND m.owner_id = l.owner_id AND m.label_id = l.id
        WHERE l.workspace_id=? AND l.owner_id=? AND l.id=?
        GROUP BY l.id, l.name, l.color, l.created_at, l.updated_at
      `).get(workspace, owner, id) as { id: string; name: string; color: string | null; created_at: number; updated_at: number; contact_count: number } | undefined;
      if (!row) return undefined;
      return {
        id: row.id,
        name: row.name,
        ...(row.color ? { color: row.color } : {}),
        contactCount: Number(row.contact_count),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      };
    },
    saveLabel(workspace, owner, label) {
      database.prepare(`
        INSERT INTO contact_labels(workspace_id, owner_id, id, name, color, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, owner_id, id) DO UPDATE SET name=excluded.name, color=excluded.color, updated_at=excluded.updated_at
      `).run(workspace, owner, label.id, label.name, label.color ?? null, label.createdAt, label.updatedAt);
    },
    removeLabel(workspace, owner, id) {
      database.prepare("DELETE FROM contact_labels WHERE workspace_id=? AND owner_id=? AND id=?").run(workspace, owner, id);
    },
    listLabelContactIds(workspace, owner, labelId) {
      const rows = database.prepare("SELECT contact_id FROM contact_label_members WHERE workspace_id=? AND owner_id=? AND label_id=? ORDER BY contact_id")
        .all(workspace, owner, labelId) as { contact_id: string }[];
      return rows.map(r => r.contact_id);
    },
    setContactLabels(workspace, owner, contactId, labelIds) {
      database.prepare("DELETE FROM contact_label_members WHERE workspace_id=? AND owner_id=? AND contact_id=?").run(workspace, owner, contactId);
      const insert = database.prepare("INSERT OR IGNORE INTO contact_label_members(workspace_id, owner_id, label_id, contact_id) VALUES(?, ?, ?, ?)");
      for (const labelId of labelIds) insert.run(workspace, owner, labelId, contactId);
    },
    assignLabelMembers(workspace, owner, labelId, add, remove) {
      const insert = database.prepare("INSERT OR IGNORE INTO contact_label_members(workspace_id, owner_id, label_id, contact_id) VALUES(?, ?, ?, ?)");
      for (const contactId of add) insert.run(workspace, owner, labelId, contactId);
      const del = database.prepare("DELETE FROM contact_label_members WHERE workspace_id=? AND owner_id=? AND label_id=? AND contact_id=?");
      for (const contactId of remove) del.run(workspace, owner, labelId, contactId);
    },

    /* ---- Other contacts ---- */
    listOther(workspace, owner, options) {
      const sql = options?.includeDismissed
        ? "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=? AND owner_id=? ORDER BY last_seen_at DESC, id"
        : "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=? AND owner_id=? AND dismissed=0 ORDER BY last_seen_at DESC, id";
      const rows = database.prepare(sql).all(workspace, owner) as Parameters<typeof mapOther>[0][];
      return rows.map(mapOther);
    },
    getOther(workspace, owner, id) {
      const row = database.prepare("SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=? AND owner_id=? AND id=?")
        .get(workspace, owner, id) as Parameters<typeof mapOther>[0] | undefined;
      return row && mapOther(row);
    },
    getOtherByEmail(workspace, owner, emailLower) {
      const row = database.prepare("SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=? AND owner_id=? AND email=?")
        .get(workspace, owner, emailLower) as Parameters<typeof mapOther>[0] | undefined;
      return row && mapOther(row);
    },
    upsertOther(workspace, owner, entry) {
      const existing = database.prepare("SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=? AND owner_id=? AND email=?")
        .get(workspace, owner, entry.email) as Parameters<typeof mapOther>[0] | undefined;
      if (existing) {
        const nextName = entry.name && (existing.name === existing.email || !existing.name) ? entry.name : existing.name;
        const nextPhone = entry.phone ?? existing.phone;
        database.prepare("UPDATE other_contacts SET name=?, phone=?, interaction_count=interaction_count+1, last_seen_at=? WHERE workspace_id=? AND owner_id=? AND id=?")
          .run(nextName, nextPhone ?? null, entry.now, workspace, owner, existing.id);
        return {
          ...mapOther({ ...existing, name: nextName, phone: nextPhone ?? null, interaction_count: existing.interaction_count + 1, last_seen_at: entry.now }),
          created: false,
        };
      }
      database.prepare("INSERT INTO other_contacts(workspace_id, owner_id, id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed) VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0)")
        .run(workspace, owner, entry.id, entry.email, entry.name, entry.phone ?? null, entry.source, entry.now, entry.now);
      return {
        id: entry.id,
        email: entry.email,
        name: entry.name,
        ...(entry.phone ? { phone: entry.phone } : {}),
        source: entry.source,
        interactionCount: 1,
        firstSeenAt: entry.now,
        lastSeenAt: entry.now,
        dismissed: false,
        created: true,
      };
    },
    dismissOther(workspace, owner, id) {
      const info = database.prepare("UPDATE other_contacts SET dismissed=1 WHERE workspace_id=? AND owner_id=? AND id=?").run(workspace, owner, id);
      return info.changes > 0;
    },
    removeOther(workspace, owner, id) {
      database.prepare("DELETE FROM other_contacts WHERE workspace_id=? AND owner_id=? AND id=?").run(workspace, owner, id);
    },

    /* ---- Shared external contacts ---- */
    listExternal(workspace) {
      const rows = database.prepare("SELECT contact FROM shared_external_contacts WHERE workspace_id=? ORDER BY id")
        .all(workspace) as { contact: string }[];
      return rows.map(r => JSON.parse(r.contact) as SharedExternalContact);
    },
    getExternal(workspace, id) {
      const row = database.prepare("SELECT contact FROM shared_external_contacts WHERE workspace_id=? AND id=?")
        .get(workspace, id) as { contact: string } | undefined;
      return row && (JSON.parse(row.contact) as SharedExternalContact);
    },
    saveExternal(workspace, contact) {
      database.prepare(`
        INSERT INTO shared_external_contacts(workspace_id, id, version, contact, created_by, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, id) DO UPDATE SET version=excluded.version, contact=excluded.contact, updated_at=excluded.updated_at
      `).run(workspace, contact.id, contact.version, JSON.stringify(contact), contact.createdBy, contact.createdAt, contact.updatedAt);
    },
    removeExternal(workspace, id) {
      database.prepare("DELETE FROM shared_external_contacts WHERE workspace_id=? AND id=?").run(workspace, id);
    },

    /* ---- CardDAV sync state ---- */
    getSyncCtag(workspace, owner) {
      const row = database.prepare("SELECT ctag FROM contact_sync_state WHERE workspace_id=? AND owner_id=?")
        .get(workspace, owner) as { ctag: string } | undefined;
      return row?.ctag ?? "0";
    },
    bumpSyncCtag(workspace, owner, ctag, now) {
      database.prepare(`
        INSERT INTO contact_sync_state(workspace_id, owner_id, ctag, updated_at)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(workspace_id, owner_id) DO UPDATE SET ctag=excluded.ctag, updated_at=excluded.updated_at
      `).run(workspace, owner, ctag, now);
    },
  });
}
