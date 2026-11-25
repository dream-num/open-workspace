import type { TranslationRepository } from "@open-workspace/translation-server/repository";
import { keptTranslationColumns, keptTranslationOf, keptTranslationValues, type KeptTranslationRow } from "../schema/translation.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresTranslations(database: PostgresDatabase): TranslationRepository {
  return repositoryOf<TranslationRepository>(database, {
    async find(on, workspace, conversation, messages, to, glossary) {
      if (!messages.length) return [];
      const rows = (await on.query<KeptTranslationRow>(`SELECT * FROM translation_messages WHERE workspace_id=$1 AND conversation_id=$2 AND target_language=$3
        AND glossary=$4 AND message_id = ANY($5::text[])`, [workspace, conversation, to, glossary, messages])).rows;
      return rows.map(keptTranslationOf);
    },
    async keep(on, workspace, translation) {
      await on.query(`INSERT INTO translation_messages (${keptTranslationColumns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
        keptTranslationValues(workspace, translation));
    },
    async remove(on, workspace, conversation, message) {
      const result = message === undefined
        ? await on.query("DELETE FROM translation_messages WHERE workspace_id=$1 AND conversation_id=$2", [workspace, conversation])
        : await on.query("DELETE FROM translation_messages WHERE workspace_id=$1 AND conversation_id=$2 AND message_id=$3", [workspace, conversation, message]);
      return result.rowCount ?? 0;
    },
  }, { lock: "translation" });
}
