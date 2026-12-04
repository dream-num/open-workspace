import type { EmbedRecord } from "@open-workspace/server-core/embedding";
import type { Migration } from "./migration.ts";

const tables = (time: string) => `
  CREATE TABLE embed_sessions (
    token_hash TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    expires_at ${time} NOT NULL,
    subject TEXT NOT NULL,
    request TEXT NOT NULL,
    grant_id TEXT
  );
  CREATE INDEX embed_session_expiry ON embed_sessions(expires_at);
`;

export const embeddingMigration: Migration = {
  id: 73, name: "short-lived sessions for embedded workspace entries", sqlite: tables("INTEGER"), postgres: tables("BIGINT"),
};
export interface EmbedRow { workspace_id: string; expires_at: number; subject: string; request: string; grant_id: string | null; created_at?: number | string | null }
export const fromEmbedRow = (row: EmbedRow): EmbedRecord => ({
  workspace: row.workspace_id, expiresAt: row.expires_at, actor: JSON.parse(row.subject),
  request: JSON.parse(row.request), ...(row.grant_id ? { grantId: row.grant_id } : {}),
  ...(row.created_at === null || row.created_at === undefined ? {} : { createdAt: Number(row.created_at) }),
});
