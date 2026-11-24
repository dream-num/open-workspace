import type { TranslationRepository } from "@open-workspace/translation-server/repository";
import { keptTranslationColumns, keptTranslationOf, keptTranslationValues, type KeptTranslationRow } from "../schema/translation.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteTranslations(database: SqliteDatabase): TranslationRepository {
  return repositoryOf<TranslationRepository>(database, {
    find(workspace, conversation, messages, to, glossary) {
      if (!messages.length) return [];
      const rows = database.prepare(`SELECT * FROM translation_messages WHERE workspace_id=? AND conversation_id=? AND target_language=? AND glossary=?
        AND message_id IN (${messages.map(() => "?").join(",")})`).all(workspace, conversation, to, glossary, ...messages) as KeptTranslationRow[];
      return rows.map(keptTranslationOf);
    },
    keep(workspace, translation) {
      database.prepare(`INSERT INTO translation_messages (${keptTranslationColumns}) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(...keptTranslationValues(workspace, translation));
    },
    remove(workspace, conversation, message) {
      const result = message === undefined
        ? database.prepare("DELETE FROM translation_messages WHERE workspace_id=? AND conversation_id=?").run(workspace, conversation)
        : database.prepare("DELETE FROM translation_messages WHERE workspace_id=? AND conversation_id=? AND message_id=?").run(workspace, conversation, message);
      return Number(result.changes);
    },
  });
}
