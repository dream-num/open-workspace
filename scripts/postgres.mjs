// A PostgreSQL for development, and for the end-to-end tests on PostgreSQL, from the `embedded-postgres` package:
// nothing to install. Its data stays in .data/postgres between runs. It makes the databases named on the command
// line, `workspace` and `workspace_accounts` without any, and prints what to set for the server; Ctrl+C stops it.
//
//   pnpm postgres                     then, in another terminal:
//   WORKSPACE_DATABASE=postgres WORKSPACE_DATABASE_URL=postgres://workspace:workspace@127.0.0.1:5433/workspace pnpm serve
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
  console.log([
    "Usage: pnpm postgres [database-name ...]",
    "",
    "Start a persistent local PostgreSQL instance (embedded-postgres) for development or E2E tests.",
    "Creates databases named on the command line (default: workspace, workspace_accounts) in .data/postgres.",
    "",
    "Environment:",
    "  WORKSPACE_POSTGRES_PORT  TCP port on 127.0.0.1 (default: 5433)",
    "  WORKSPACE_DATA           Parent directory for postgres/ data (default: .data)",
  ].join("\n"));
  process.exit(0);
}

const [{ default: EmbeddedPostgres }, { default: pg }] = await Promise.all([
  import("embedded-postgres"),
  import("pg"),
]);

const port = Number(process.env.WORKSPACE_POSTGRES_PORT ?? 5433);
const names = process.argv.slice(2).length ? process.argv.slice(2) : ["workspace", "workspace_accounts"];
const directory = resolve(process.env.WORKSPACE_DATA ?? ".data", "postgres");
// Run as root, the package starts PostgreSQL as a user of its own, which has to reach the folder.
const root = process.getuid?.() === 0;
mkdirSync(directory, { recursive: true });
if (root) chmodSync(directory, 0o777);

const server = new EmbeddedPostgres({
  databaseDir: join(directory, "data"), port, user: "workspace", password: "workspace", persistent: true,
  // Keep the Windows I/O worker from holding the launcher's output pipes after shutdown.
  postgresFlags: process.platform === "win32" ? ["-c", "io_method=sync"] : [],
  createPostgresUser: root, onLog: () => {},
});
if (!existsSync(join(directory, "data", "PG_VERSION"))) await server.initialise();
await server.start();

const client = new pg.Client({ connectionString: `postgres://workspace:workspace@127.0.0.1:${port}/postgres` });
await client.connect();
const existing = new Set((await client.query("SELECT datname FROM pg_database")).rows.map((row) => row.datname));
for (const name of names) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not a database name this script makes: use lowercase letters, digits and _.`);
  if (!existing.has(name)) await client.query(`CREATE DATABASE ${name}`);
}
await client.end();

console.log(`PostgreSQL listens on 127.0.0.1:${port}, with its data in ${directory}. For the server:\n`);
console.log(`  WORKSPACE_DATABASE=postgres`);
console.log(`  WORKSPACE_DATABASE_URL=postgres://workspace:workspace@127.0.0.1:${port}/${names[0]}\n`);
const stop = async () => { await server.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
