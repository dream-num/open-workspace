import { openBlobStores } from "@open-workspace/connector-storage";
import { moveToPostgres } from "@open-workspace/database/tools/move";
import { readConfig } from "@open-workspace/server-core/config";

if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
  console.log("Usage: WORKSPACE_DATABASE_URL=postgres://user:pass@host:5432/db pnpm db:move\n\nMove a stopped SQLite workspace database (from WORKSPACE_DATA, default .data) into an empty PostgreSQL database.");
  process.exit(0);
}
try {
  const config = readConfig();
  if (!config.databaseUrl) throw new Error("Set WORKSPACE_DATABASE_URL to the empty PostgreSQL database to move into.");
  const destination = openBlobStores(config.storage, config.data);
  try {
    console.log("Moving the stopped workspace to PostgreSQL.");
    const report = await moveToPostgres({ directory: config.data, url: config.databaseUrl, objects: destination.objects });
    for (const { table, rows } of report.tables) console.log(`  ${table}: ${rows}`);
    console.log("Done. Start the server with WORKSPACE_DATABASE=postgres, the same database URL, data directory and file store.");
  } finally { await destination.stores.close(); }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
