import type { SetupRepository } from "@open-workspace/server-core/setup";
import { putSetupStep, setupStepOf, setupValues, type SetupRow } from "../schema/setup.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

/** `?` placeholders as PostgreSQL's numbered ones. */
const numbered = (text: string) => { let index = 0; return text.replace(/\?/g, () => `$${++index}`); };

export function postgresSetup(database: PostgresDatabase): SetupRepository {
  return repositoryOf<SetupRepository>(database, {
    async steps(on, workspace) {
      return (await on.query<SetupRow>("SELECT * FROM setup_steps WHERE workspace_id = $1 ORDER BY step", [workspace])).rows.map(setupStepOf);
    },
    async put(on, entry) { await on.query(numbered(putSetupStep), setupValues(entry)); },
    async remove(on, workspace, step) { await on.query("DELETE FROM setup_steps WHERE workspace_id = $1 AND step = $2", [workspace, step]); },
  }, { lock: "setup", readJoins: ["steps"] });
}
