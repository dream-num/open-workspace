import { test, type TestContext } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";

/** Each acceptance test gets fresh Workspace data. Close its API and pools before dropping its database. */
export function copilotScenario(name: string, scenario: (context: TestContext, database: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${name}`, async (context) => {
      const pg = kind === "postgres" ? await startTestPostgres() : undefined;
      try {
        const database: Record<string, string> = { WORKSPACE_DATABASE: kind };
        if (pg) database.WORKSPACE_DATABASE_URL = await pg.database();
        await scenario(context, database);
      } finally {
        if (pg) context.after(() => pg.stop());
      }
    });
  }
}
