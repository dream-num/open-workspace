import type { EmbedRepository } from "@open-workspace/server-core/embedding";
import { fromEmbedRow, type EmbedRow } from "../schema/embedding.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteEmbedding(database: SqliteDatabase): EmbedRepository {
  return repositoryOf<EmbedRepository>(database, {
    issue(hash, record) {
      database.prepare("INSERT INTO embed_sessions(token_hash,workspace_id,expires_at,subject,request,grant_id,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(hash, record.workspace, record.expiresAt, JSON.stringify(record.actor), JSON.stringify(record.request), record.grantId ?? null, record.createdAt ?? null);
    },
    find(hash, now) {
      const row = database.prepare("SELECT * FROM embed_sessions WHERE token_hash=? AND expires_at>?").get(hash, now) as EmbedRow | undefined;
      return row && fromEmbedRow(row);
    },
    expire(now) { database.prepare("DELETE FROM embed_sessions WHERE expires_at<=?").run(now); },
  });
}
