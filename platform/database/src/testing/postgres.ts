import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestDirectory } from "./directory.ts";
import pg from "pg";

/*
 * A PostgreSQL for tests. WORKSPACE_TEST_DATABASE_URL names one to use, as CI's service does: the tests make
 * databases of their own in it and drop them at the end. Without it, one is started here from the
 * `embedded-postgres` package, in a temporary folder, and removed at the end, so the tests need nothing installed.
 */

export interface TestPostgres {
  /** The address of a new, empty database. */
  database(): Promise<string>;
  /** Drop the databases made by this fixture while keeping its server available. */
  clear(): Promise<void>;
  stop(): Promise<void>;
}

const freePort = () => new Promise<number>((done, fail) => {
  const server = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => done(port));
  });
});

async function run(url: string, statement: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { await client.query(statement); } finally { await client.end(); }
}

export async function startTestPostgres(given = process.env.WORKSPACE_TEST_DATABASE_URL?.trim()): Promise<TestPostgres> {
  let admin: string;
  let end: () => Promise<void>;
  if (given) {
    admin = given;
    end = async () => {};
  } else {
    const { default: EmbeddedPostgres } = await import("embedded-postgres");
    const directory = mkdtempSync(join(tmpdir(), "workspace-postgres-"));
    // Run as root, the package starts PostgreSQL as a user of its own, which has to reach the folder.
    chmodSync(directory, 0o755);
    const port = await freePort();
    const server = new EmbeddedPostgres({
      // The fixture removes the whole directory after stop, including files Windows still has open.
      databaseDir: join(directory, "data"), port, user: "workspace", password: "workspace", persistent: true,
      // On Windows an orphaned I/O worker can keep the test process's output pipes open after stop().
      postgresFlags: process.platform === "win32" ? ["-c", "io_method=sync"] : [],
      createPostgresUser: process.getuid?.() === 0, onLog: () => {}, onError: () => {},
    });
    await server.initialise();
    await server.start();
    admin = `postgres://workspace:workspace@127.0.0.1:${port}/postgres`;
    end = async () => {
      await server.stop();
      removeTestDirectory(directory);
    };
  }
  const made = new Set<string>();
  async function clear() {
    for (const name of made) {
      await run(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      made.delete(name);
    }
  }
  return {
    async database() {
      const name = `workspace_test_${randomBytes(6).toString("hex")}`;
      await run(admin, `CREATE DATABASE ${name}`);
      made.add(name);
      const url = new URL(admin);
      url.pathname = `/${name}`;
      return url.toString();
    },
    clear,
    async stop() {
      // A service outlives the tests, so what they made in it is dropped; an embedded one goes as a whole.
      if (given) await clear();
      await end();
    },
  };
}
