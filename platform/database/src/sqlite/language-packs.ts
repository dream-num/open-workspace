import type { LanguagePackRepository } from "@open-workspace/server-core/language-packs";
import { packColumns, packOf, packValues, versionColumns, versionOf, type LanguagePackRow } from "../schema/language-packs.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteLanguagePacks(database: SqliteDatabase): LanguagePackRepository {
  return repositoryOf<LanguagePackRepository>(database, {
    current(workspace) {
      const rows = database.prepare(`SELECT ${versionColumns} FROM language_packs p WHERE workspace_id=? AND version=(SELECT MAX(version) FROM language_packs q WHERE q.workspace_id=p.workspace_id AND q.locale=p.locale) ORDER BY locale`)
        .all(workspace) as unknown as LanguagePackRow[];
      return rows.map(versionOf);
    },
    latest(workspace, locale) {
      const row = database.prepare(`SELECT ${versionColumns} FROM language_packs WHERE workspace_id=? AND locale=? ORDER BY version DESC LIMIT 1`)
        .get(workspace, locale) as LanguagePackRow | undefined;
      return row && versionOf(row);
    },
    get(workspace, locale, version) {
      const row = database.prepare(`SELECT ${versionColumns}, entries FROM language_packs WHERE workspace_id=? AND locale=? AND version=?`)
        .get(workspace, locale, version) as LanguagePackRow | undefined;
      return row && packOf(row);
    },
    history(workspace, locale) {
      const rows = database.prepare(`SELECT ${versionColumns} FROM language_packs WHERE workspace_id=? AND locale=? ORDER BY version DESC`)
        .all(workspace, locale) as unknown as LanguagePackRow[];
      return rows.map(versionOf);
    },
    add(workspace, pack) {
      database.prepare(`INSERT INTO language_packs (${packColumns}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(...packValues(workspace, pack));
    },
  });
}
