import type { SetupRepository } from "@open-workspace/server-core/setup";
import { putSetupStep, setupStepOf, setupValues, type SetupRow } from "../schema/setup.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteSetup(database: SqliteDatabase): SetupRepository {
  return repositoryOf<SetupRepository>(database, {
    steps: (workspace) => (database.prepare("SELECT * FROM setup_steps WHERE workspace_id = ? ORDER BY step").all(workspace) as unknown as SetupRow[]).map(setupStepOf),
    put: (entry) => void database.prepare(putSetupStep).run(...setupValues(entry)),
    remove: (workspace, step) => void database.prepare("DELETE FROM setup_steps WHERE workspace_id = ? AND step = ?").run(workspace, step),
  }, { readJoins: ["steps"] });
}
