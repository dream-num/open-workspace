import { mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

type Identities = (folder: string, uidValidity: number, uids: number[]) => Promise<Map<number, string>>;

/** Upstream keeps a separate resumable UID row for each folder. Change only a private snapshot consumed by export. */
export async function withExportArchive<T>(archive: string, identify: Identities, write: (prepared: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(dirname(archive), ".mail-export-"));
  try {
    const snapshot = join(directory, "export.sqlite");
    const file = await open(snapshot, "wx", 0o600);
    await file.close();
    const source = new DatabaseSync(archive, { readOnly: true });
    try { await backup(source, snapshot); } finally { source.close(); }
    const db = new DatabaseSync(snapshot);
    try {
      // Read original UIDs only for candidates with identical bytes and arrival dates in two or more folders.
      db.exec(`CREATE INDEX IF NOT EXISTS ow_export_blobs ON emails(blob_id, received_at);
        CREATE TEMP TABLE candidates AS
          SELECT im.folder, im.uidvalidity, im.uid, e.id, NULL AS original
          FROM sync_id_imap im JOIN emails e ON e.id=im.local_id
          JOIN (SELECT candidate.blob_id, candidate.received_at FROM emails candidate
            JOIN sync_id_imap source ON source.type_name='email' AND source.local_id=candidate.id
            GROUP BY candidate.blob_id,candidate.received_at HAVING COUNT(DISTINCT source.folder)>1) copies
            ON copies.blob_id=e.blob_id AND copies.received_at=e.received_at
          WHERE im.type_name='email';
        CREATE INDEX candidate_folders ON candidates(folder,uidvalidity,uid);`);
      const groups = db.prepare("SELECT DISTINCT folder, uidvalidity FROM candidates ORDER BY folder, uidvalidity");
      const page = db.prepare("SELECT uid FROM candidates WHERE folder=? AND uidvalidity=? AND uid>? ORDER BY uid LIMIT 128");
      const save = db.prepare("UPDATE candidates SET original=? WHERE folder=? AND uidvalidity=? AND uid=?");
      for (const group of groups.iterate()) {
        const folder = String(group.folder), validity = Number(group.uidvalidity);
        let after = 0;
        for (;;) {
          const uids = page.all(folder, validity, after).map((entry) => Number(entry.uid));
          if (!uids.length) break;
          const originals = await identify(folder, validity, uids);
          for (const uid of uids) {
            const original = originals.get(uid);
            if (!original) throw new Error("A source message could not be identified.");
            save.run(original, folder, validity, uid);
          }
          after = uids[uids.length - 1];
        }
      }
      db.exec(`CREATE TEMP TABLE appearances AS
        SELECT e.id, e.blob_id, e.received_at, e.mailbox_ids, e.keywords, c.original
        FROM emails e JOIN candidates c ON c.id=e.id;
        CREATE INDEX appearances_original ON appearances(original,blob_id,received_at);`);
      const repeated = db.prepare("SELECT original,blob_id,received_at,MIN(id) AS keep FROM appearances GROUP BY original,blob_id,received_at HAVING COUNT(*)>1");
      const appearances = db.prepare("SELECT id,mailbox_ids,keywords FROM appearances WHERE original=? AND blob_id=? AND received_at=? ORDER BY id");
      const update = db.prepare("UPDATE emails SET mailbox_ids=?,keywords=? WHERE id=?");
      const remove = db.prepare("DELETE FROM emails WHERE id=?");
      db.exec(`CREATE TABLE ow_source_entries AS SELECT folder, uidvalidity, uid, local_id AS email
        FROM sync_id_imap WHERE type_name='email';
        CREATE INDEX ow_source_email ON ow_source_entries(email);`);
      const fold = db.prepare("UPDATE ow_source_entries SET email=? WHERE email=?");
      db.exec("BEGIN");
      for (const group of repeated.iterate()) {
        const rows = appearances.all(group.original, group.blob_id, group.received_at);
        const boxes = new Set<number>(), keywords = new Set<string>();
        let allSeen = true;
        for (const row of rows) {
          for (const id of JSON.parse(String(row.mailbox_ids)) as number[]) boxes.add(id);
          const flags: string[] = JSON.parse(String(row.keywords));
          for (const flag of flags) keywords.add(flag);
          allSeen &&= flags.includes("$seen");
          if (row.id !== group.keep) { fold.run(group.keep, row.id); remove.run(row.id); }
        }
        // One JMAP email has one read state. Preserve the unread state of any of its source appearances.
        if (!allSeen) keywords.delete("$seen");
        update.run(JSON.stringify([...boxes]), JSON.stringify([...keywords]), group.keep);
      }
      db.exec("COMMIT");
    } finally { db.close(); }
    return await write(snapshot);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
