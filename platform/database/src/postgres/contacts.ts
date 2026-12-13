import { contactBook, type ArchivedContact, type Contact, type ContactLabel, type ContactsRepository, type OtherContactSource, type SharedExternalContact, type StoredOtherContact } from "@open-workspace/contacts-server/repository";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

function mapOther(row: {
  id: string; email: string; name: string; phone: string | null; source: string;
  interaction_count: number | string; first_seen_at: number | string; last_seen_at: number | string; dismissed: number | string;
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
    dismissed: Boolean(Number(row.dismissed)),
  };
}

function attachLabels(contact: Contact, labelIds: string[]): Contact {
  const { labelIds: _dropped, ...rest } = contact;
  return labelIds.length ? { ...rest, labelIds } : rest;
}

export function postgresContacts(database: PostgresDatabase): ContactsRepository {
  return repositoryOf<ContactsRepository>(database, {
    async listForIndex(on, workspace, owner, after, limit) {
      return (await on.query<{ owner: string; id: string }>("SELECT owner_id AS owner, id FROM personal_contacts WHERE workspace_id=$1 AND (owner_id,id)>($2,$3) ORDER BY owner_id,id LIMIT $4",
        [workspace, owner, after, limit])).rows;
    },
    async list(on, workspace, owner) {
      const rows = (await on.query<{ id: string; contact: string }>(
        "SELECT id, contact FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 ORDER BY id",
        [workspace, owner],
      )).rows;
      const links = (await on.query<{ contact_id: string; label_id: string }>(
        "SELECT contact_id, label_id FROM contact_label_members WHERE workspace_id=$1 AND owner_id=$2 ORDER BY label_id",
        [workspace, owner],
      )).rows;
      const byContact = new Map<string, string[]>();
      for (const link of links) {
        const list = byContact.get(link.contact_id);
        if (list) list.push(link.label_id);
        else byContact.set(link.contact_id, [link.label_id]);
      }
      return rows.map(row => attachLabels(JSON.parse(row.contact) as Contact, byContact.get(row.id) ?? []));
    },
    async get(on, workspace, owner, id) {
      const row = (await on.query<{ contact: string; labels: string[] }>(
        `SELECT contact, ARRAY(SELECT label_id FROM contact_label_members
          WHERE workspace_id=$1 AND owner_id=$2 AND contact_id=$3 ORDER BY label_id) AS labels
        FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3`,
        [workspace, owner, id],
      )).rows[0];
      return row && attachLabels(JSON.parse(row.contact) as Contact, row.labels);
    },
    async modified(on, workspace, owner, id) {
      const row = (await on.query<{ modified_at: string | null }>(
        "SELECT modified_at FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [workspace, owner, id],
      )).rows[0];
      return row?.modified_at == null ? undefined : Number(row.modified_at);
    },
    async save(on, workspace, owner, contact) {
      const { labelIds: _labels, ...stored } = contact;
      await on.query(
        "INSERT INTO personal_contacts(workspace_id,owner_id,id,contact,modified_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,owner_id,id) DO UPDATE SET contact=excluded.contact,modified_at=excluded.modified_at",
        [workspace, owner, contact.id, JSON.stringify(stored), Date.now()],
      );
    },
    async remove(on, workspace, owner, id) {
      await on.query("DELETE FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id]);
    },

    async archive(on, workspace, owner, entry) {
      await on.query("INSERT INTO contact_trash(workspace_id,owner_id,id,deleted_at,entry) VALUES($1,$2,$3,$4,$5)", [workspace, owner, entry.contact.id, entry.deletedAt, JSON.stringify(entry)]);
    },
    async archived(on, workspace, owner, cutoff) {
      const result = await on.query<{ entry: string }>("SELECT entry FROM contact_trash WHERE workspace_id=$1 AND owner_id=$2 AND deleted_at>$3 ORDER BY deleted_at DESC,id", [workspace, owner, cutoff]);
      return result.rows.map(row => JSON.parse(row.entry) as ArchivedContact);
    },
    async recordFrequency(on, workspace, owner, id, count) {
      await on.query("UPDATE personal_contacts SET interactions=interactions+$4 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id, count]);
    },
    async frequencies(on, workspace, owner) {
      return (await on.query<{ id: string; count: number }>("SELECT id, interactions AS count FROM personal_contacts WHERE workspace_id=$1 AND owner_id=$2 AND interactions>0", [workspace, owner])).rows;
    },
    async sweepTrash(on, cutoff) {
      await on.query("DELETE FROM contact_trash WHERE deleted_at<=$1", [cutoff]);
    },
    async expire(on, workspace, owner, cutoff) {
      await on.query("DELETE FROM contact_trash WHERE workspace_id=$1 AND owner_id=$2 AND deleted_at<=$3", [workspace, owner, cutoff]);
    },
    async forget(on, workspace, owner, id) {
      await on.query("DELETE FROM contact_trash WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id]);
    },
    async dismissPair(on, workspace, owner, pair) {
      await on.query("INSERT INTO dismissed_contact_pairs(workspace_id,owner_id,pair) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [workspace, owner, pair]);
    },
    async dismissedPairs(on, workspace, owner) {
      const result = await on.query<{ pair: string }>("SELECT pair FROM dismissed_contact_pairs WHERE workspace_id=$1 AND owner_id=$2", [workspace, owner]);
      return result.rows.map(row => row.pair);
    },

    /* ---- Labels ---- */
    async listLabels(on, workspace, owner) {
      const rows = (await on.query<{ id: string; name: string; color: string | null; created_at: string; updated_at: string; contact_count: string }>(`
        SELECT l.id, l.name, l.color, l.created_at, l.updated_at, COUNT(m.contact_id) AS contact_count
        FROM contact_labels l
        LEFT JOIN contact_label_members m
          ON m.workspace_id = l.workspace_id AND m.owner_id = l.owner_id AND m.label_id = l.id
        WHERE l.workspace_id=$1 AND l.owner_id=$2
        GROUP BY l.id, l.name, l.color, l.created_at, l.updated_at
        ORDER BY LOWER(l.name), l.id
      `, [workspace, owner])).rows;
      return rows.map((row): ContactLabel => ({
        id: row.id,
        name: row.name,
        ...(row.color ? { color: row.color } : {}),
        contactCount: Number(row.contact_count),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }));
    },
    async getLabel(on, workspace, owner, id) {
      const row = (await on.query<{ id: string; name: string; color: string | null; created_at: string; updated_at: string; contact_count: string }>(`
        SELECT l.id, l.name, l.color, l.created_at, l.updated_at, COUNT(m.contact_id) AS contact_count
        FROM contact_labels l
        LEFT JOIN contact_label_members m
          ON m.workspace_id = l.workspace_id AND m.owner_id = l.owner_id AND m.label_id = l.id
        WHERE l.workspace_id=$1 AND l.owner_id=$2 AND l.id=$3
        GROUP BY l.id, l.name, l.color, l.created_at, l.updated_at
      `, [workspace, owner, id])).rows[0];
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
    async saveLabel(on, workspace, owner, label) {
      await on.query(`
        INSERT INTO contact_labels(workspace_id, owner_id, id, name, color, created_at, updated_at)
        VALUES($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT(workspace_id, owner_id, id) DO UPDATE SET name=excluded.name, color=excluded.color, updated_at=excluded.updated_at
      `, [workspace, owner, label.id, label.name, label.color ?? null, label.createdAt, label.updatedAt]);
    },
    async removeLabel(on, workspace, owner, id) {
      await on.query("DELETE FROM contact_labels WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id]);
    },
    async listLabelContactIds(on, workspace, owner, labelId) {
      const rows = (await on.query<{ contact_id: string }>(
        "SELECT contact_id FROM contact_label_members WHERE workspace_id=$1 AND owner_id=$2 AND label_id=$3 ORDER BY contact_id",
        [workspace, owner, labelId],
      )).rows;
      return rows.map(r => r.contact_id);
    },
    async setContactLabels(on, workspace, owner, contactId, labelIds) {
      await on.query("DELETE FROM contact_label_members WHERE workspace_id=$1 AND owner_id=$2 AND contact_id=$3", [workspace, owner, contactId]);
      for (const labelId of labelIds) {
        await on.query(
          "INSERT INTO contact_label_members(workspace_id, owner_id, label_id, contact_id) VALUES($1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [workspace, owner, labelId, contactId],
        );
      }
    },
    async assignLabelMembers(on, workspace, owner, labelId, add, remove) {
      for (const contactId of add) {
        await on.query(
          "INSERT INTO contact_label_members(workspace_id, owner_id, label_id, contact_id) VALUES($1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [workspace, owner, labelId, contactId],
        );
      }
      for (const contactId of remove) {
        await on.query(
          "DELETE FROM contact_label_members WHERE workspace_id=$1 AND owner_id=$2 AND label_id=$3 AND contact_id=$4",
          [workspace, owner, labelId, contactId],
        );
      }
    },

    /* ---- Other contacts ---- */
    async listOther(on, workspace, owner, options) {
      const sql = options?.includeDismissed
        ? "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=$1 AND owner_id=$2 ORDER BY last_seen_at DESC, id"
        : "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=$1 AND owner_id=$2 AND dismissed=0 ORDER BY last_seen_at DESC, id";
      const rows = (await on.query<Parameters<typeof mapOther>[0]>(sql, [workspace, owner])).rows;
      return rows.map(mapOther);
    },
    async getOther(on, workspace, owner, id) {
      const row = (await on.query<Parameters<typeof mapOther>[0]>(
        "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
        [workspace, owner, id],
      )).rows[0];
      return row && mapOther(row);
    },
    async getOtherByEmail(on, workspace, owner, emailLower) {
      const row = (await on.query<Parameters<typeof mapOther>[0]>(
        "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=$1 AND owner_id=$2 AND email=$3",
        [workspace, owner, emailLower],
      )).rows[0];
      return row && mapOther(row);
    },
    async upsertOther(on, workspace, owner, entry) {
      const existing = (await on.query<Parameters<typeof mapOther>[0]>(
        "SELECT id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed FROM other_contacts WHERE workspace_id=$1 AND owner_id=$2 AND email=$3",
        [workspace, owner, entry.email],
      )).rows[0];
      if (existing) {
        const nextName = entry.name && (existing.name === existing.email || !existing.name) ? entry.name : existing.name;
        const nextPhone = entry.phone ?? existing.phone;
        await on.query(
          "UPDATE other_contacts SET name=$1, phone=$2, interaction_count=interaction_count+1, last_seen_at=$3 WHERE workspace_id=$4 AND owner_id=$5 AND id=$6",
          [nextName, nextPhone ?? null, entry.now, workspace, owner, existing.id],
        );
        return {
          ...mapOther({ ...existing, name: nextName, phone: nextPhone ?? null, interaction_count: Number(existing.interaction_count) + 1, last_seen_at: entry.now }),
          created: false,
        };
      }
      await on.query(
        "INSERT INTO other_contacts(workspace_id, owner_id, id, email, name, phone, source, interaction_count, first_seen_at, last_seen_at, dismissed) VALUES($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, 0)",
        [workspace, owner, entry.id, entry.email, entry.name, entry.phone ?? null, entry.source, entry.now, entry.now],
      );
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
    async dismissOther(on, workspace, owner, id) {
      const res = await on.query("UPDATE other_contacts SET dismissed=1 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id]);
      return (res.rowCount ?? 0) > 0;
    },
    async removeOther(on, workspace, owner, id) {
      await on.query("DELETE FROM other_contacts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3", [workspace, owner, id]);
    },

    /* ---- Shared external contacts ---- */
    async listExternal(on, workspace) {
      const rows = (await on.query<{ contact: string }>(
        "SELECT contact FROM shared_external_contacts WHERE workspace_id=$1 ORDER BY id",
        [workspace],
      )).rows;
      return rows.map(r => JSON.parse(r.contact) as SharedExternalContact);
    },
    async getExternal(on, workspace, id) {
      const row = (await on.query<{ contact: string }>(
        "SELECT contact FROM shared_external_contacts WHERE workspace_id=$1 AND id=$2",
        [workspace, id],
      )).rows[0];
      return row && (JSON.parse(row.contact) as SharedExternalContact);
    },
    async saveExternal(on, workspace, contact) {
      await on.query(`
        INSERT INTO shared_external_contacts(workspace_id, id, version, contact, created_by, created_at, updated_at)
        VALUES($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT(workspace_id, id) DO UPDATE SET version=excluded.version, contact=excluded.contact, updated_at=excluded.updated_at
      `, [workspace, contact.id, contact.version, JSON.stringify(contact), contact.createdBy, contact.createdAt, contact.updatedAt]);
    },
    async removeExternal(on, workspace, id) {
      await on.query("DELETE FROM shared_external_contacts WHERE workspace_id=$1 AND id=$2", [workspace, id]);
    },

    /* ---- CardDAV sync state ---- */
    async getSyncCtag(on, workspace, owner) {
      const row = (await on.query<{ ctag: string }>(
        "SELECT ctag FROM contact_sync_state WHERE workspace_id=$1 AND owner_id=$2",
        [workspace, owner],
      )).rows[0];
      return row?.ctag ?? "0";
    },
    async bumpSyncCtag(on, workspace, owner, ctag, now) {
      await on.query(`
        INSERT INTO contact_sync_state(workspace_id, owner_id, ctag, updated_at)
        VALUES($1, $2, $3, $4)
        ON CONFLICT(workspace_id, owner_id) DO UPDATE SET ctag=excluded.ctag, updated_at=excluded.updated_at
      `, [workspace, owner, ctag, now]);
    },
  }, {
    lock: "contacts",
    partOf(method, [workspace, owner]) {
      // External contacts, index scans and trash collection span multiple address books.
      if (method.endsWith("External") || method === "listForIndex" || method === "sweepTrash") return undefined;
      return contactBook(workspace as string, owner as string);
    },
  });
}
