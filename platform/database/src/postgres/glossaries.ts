import type { GlossaryRepository } from "@open-workspace/server-core/glossaries";
import { filterGlossaryRows, glossaryColumns, glossaryOf, glossaryValues, updateGlossary, type GlossaryRow } from "../schema/glossaries.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresGlossaries(database: PostgresDatabase): GlossaryRepository {
  return repositoryOf<GlossaryRepository>(database, {
    async get(on, workspace, id) {
      const row = (await on.query<GlossaryRow>("SELECT * FROM organization_glossaries WHERE workspace_id=$1 AND id=$2", [workspace, id])).rows[0];
      return row && glossaryOf(row);
    },
    async list(on, workspace, filter) {
      const rows = (await on.query<GlossaryRow>("SELECT * FROM organization_glossaries WHERE workspace_id=$1 ORDER BY id", [workspace])).rows;
      return filterGlossaryRows(rows, filter);
    },
    async put(on, workspace, glossary) {
      await on.query(`INSERT INTO organization_glossaries (${glossaryColumns}) VALUES ($1,$2,$3,$4,$5,$6)${updateGlossary}`, glossaryValues(workspace, glossary));
    },
  }, { lock: "glossaries" });
}
