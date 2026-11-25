import type { LanguagePackRepository } from "@open-workspace/server-core/language-packs";
import { packColumns, packOf, packValues, versionColumns, versionOf, type LanguagePackRow } from "../schema/language-packs.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresLanguagePacks(database: PostgresDatabase): LanguagePackRepository {
  return repositoryOf<LanguagePackRepository>(database, {
    async current(on, workspace) {
      const rows = (await on.query<LanguagePackRow>(`SELECT ${versionColumns} FROM language_packs p WHERE workspace_id=$1 AND version=(SELECT MAX(version) FROM language_packs q WHERE q.workspace_id=p.workspace_id AND q.locale=p.locale) ORDER BY locale`, [workspace])).rows;
      return rows.map(versionOf);
    },
    async latest(on, workspace, locale) {
      const row = (await on.query<LanguagePackRow>(`SELECT ${versionColumns} FROM language_packs WHERE workspace_id=$1 AND locale=$2 ORDER BY version DESC LIMIT 1`, [workspace, locale])).rows[0];
      return row && versionOf(row);
    },
    async get(on, workspace, locale, version) {
      const row = (await on.query<LanguagePackRow>(`SELECT ${versionColumns}, entries FROM language_packs WHERE workspace_id=$1 AND locale=$2 AND version=$3`, [workspace, locale, version])).rows[0];
      return row && packOf(row);
    },
    async history(on, workspace, locale) {
      const rows = (await on.query<LanguagePackRow>(`SELECT ${versionColumns} FROM language_packs WHERE workspace_id=$1 AND locale=$2 ORDER BY version DESC`, [workspace, locale])).rows;
      return rows.map(versionOf);
    },
    async add(on, workspace, pack) {
      await on.query(`INSERT INTO language_packs (${packColumns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, packValues(workspace, pack));
    },
  }, { lock: "language-packs" });
}
