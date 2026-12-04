import type { EmbedRepository } from "@open-workspace/server-core/embedding";
import { fromEmbedRow, type EmbedRow } from "../schema/embedding.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresEmbedding(database: PostgresDatabase): EmbedRepository {
  return repositoryOf<EmbedRepository>(database, {
    async issue(on, hash, record) {
      await on.query("INSERT INTO embed_sessions(token_hash,workspace_id,expires_at,subject,request,grant_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [hash, record.workspace, record.expiresAt, JSON.stringify(record.actor), JSON.stringify(record.request), record.grantId ?? null, record.createdAt ?? null]);
    },
    async find(on, hash, now) {
      const row = (await on.query<EmbedRow>("SELECT * FROM embed_sessions WHERE token_hash=$1 AND expires_at>$2", [hash, now])).rows[0];
      return row && fromEmbedRow(row);
    },
    async expire(on, now) { await on.query("DELETE FROM embed_sessions WHERE expires_at<=$1", [now]); },
  }, { lock: "embedding" });
}
