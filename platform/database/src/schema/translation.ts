import type { KeptTranslation } from "@open-workspace/translation-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Kept translations of Chat messages (A5; CAT-45). A row belongs to one message of one conversation, at the revision
 * that was translated, in one language with one glossary's version; it is removed with the message, after an edit,
 * and with its organization.
 */
const table = (time: string) => `
  CREATE TABLE translation_messages (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    target_language TEXT NOT NULL,
    glossary TEXT NOT NULL,
    source_language TEXT,
    text TEXT NOT NULL,
    mentions TEXT NOT NULL,
    kept_at ${time} NOT NULL,
    PRIMARY KEY (workspace_id, conversation_id, message_id, source_hash, target_language, glossary)
  );
`;
export const translationMigration: Migration = { id: 182, name: "kept translations of Chat messages", sqlite: table("INTEGER"), postgres: table("BIGINT") };
export const translationTables = ["translation_messages"] as const;

export interface KeptTranslationRow {
  conversation_id: string; message_id: string; source_hash: string; target_language: string; glossary: string; source_language: string | null;
  text: string; mentions: string; kept_at: number | string;
}
export const keptTranslationOf = (row: KeptTranslationRow): KeptTranslation => ({
  conversation: row.conversation_id, message: row.message_id, source: row.source_hash, to: row.target_language, glossary: row.glossary,
  ...(row.source_language ? { from: row.source_language } : {}), text: row.text, mentions: JSON.parse(row.mentions), keptAt: Number(row.kept_at),
});
export const keptTranslationColumns = "workspace_id, conversation_id, message_id, source_hash, target_language, glossary, source_language, text, mentions, kept_at";
export const keptTranslationValues = (workspace: string, entry: KeptTranslation) => [workspace, entry.conversation, entry.message, entry.source, entry.to,
  entry.glossary, entry.from ?? null, entry.text, JSON.stringify(entry.mentions), entry.keptAt];
