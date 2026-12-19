import type { GlossaryRepository } from "@open-workspace/server-core/glossaries";
import { filterGlossaryRows, glossaryColumns, glossaryOf, glossaryValues, updateGlossary, type GlossaryRow } from "../schema/glossaries.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteGlossaries(database: SqliteDatabase): GlossaryRepository {
  return repositoryOf<GlossaryRepository>(database, {
    get(workspace, id) {
      const row = database.prepare("SELECT * FROM organization_glossaries WHERE workspace_id=? AND id=?").get(workspace, id) as GlossaryRow | undefined;
      return row && glossaryOf(row);
    },
    list(workspace, filter) {
      const rows = database.prepare("SELECT * FROM organization_glossaries WHERE workspace_id=? ORDER BY id").all(workspace) as GlossaryRow[];
      return filterGlossaryRows(rows, filter);
    },
    put(workspace, glossary) {
      database.prepare(`INSERT INTO organization_glossaries (${glossaryColumns}) VALUES (?,?,?,?,?,?)${updateGlossary}`)
        .run(...glossaryValues(workspace, glossary));
    },
  });
}
