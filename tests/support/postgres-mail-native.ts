import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { discoverMailBinary, nativeMailTestEnv, waitForNativeMailTest } from "../../apps/server/mail.testing.mjs";

const run = promisify(execFile);
type Connection = { endpoint: string; port?: number; secret: string };

export function checkMailDatabase(address: string) {
  assert.ok(URL.canParse(address), "the mail drill needs a valid PostgreSQL URL");
  const url = new URL(address);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && !url.search && !url.hash, "the mail drill needs a plain PostgreSQL URL");
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "the mail drill requires a loopback PostgreSQL service");
  return url;
}

function postgres(address: string) {
  const url = checkMailDatabase(address);
  assert.ok(/^\/workspace_test_[a-f0-9]{12}$/.test(url.pathname), "the mail drill needs a database allocated by the test fixture");
  return { PGHOST: url.hostname, PGPORT: url.port || "5432", PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username) || userInfo().username, PGPASSWORD: decodeURIComponent(url.password) };
}

// Preserve the runner's Docker settings for its client wrappers, and ignore libpq address and service overrides.
const clientEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG")));

export async function isolateOriginals(restored: string, originals: string[]) {
  const target = postgres(restored);
  for (const original of originals) {
    const db = postgres(original);
    assert.ok(db.PGDATABASE !== target.PGDATABASE && db.PGHOST === target.PGHOST && db.PGPORT === target.PGPORT, "only original databases on the fixture server may be isolated");
    await run("psql", ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "--command", "ALTER DATABASE " + db.PGDATABASE + " WITH ALLOW_CONNECTIONS false"],
      { env: { ...clientEnvironment(), ...target } });
  }
}

/** These are the operator's separate mail databases. PostgreSQL clients receive credentials in their environment. */
export async function copyMailDatabase(source: string, target: string, dump: string) {
  const from = postgres(source), destination = postgres(target);
  assert.ok(from.PGDATABASE !== destination.PGDATABASE, "source and destination must be distinct fixture databases");
  await run("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--file=" + dump], { env: { ...clientEnvironment(), ...from } });
  await run("pg_restore", ["--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", "--dbname=" + destination.PGDATABASE, dump],
    { env: { ...clientEnvironment(), ...destination } });
}

/** Run the native `open-workspace-mail` binary against isolated PostgreSQL mail databases for backup/restore drills. */
export async function postgresMail(root: string, _seed: string, local: Connection, source: string, target: string) {
  const binary = await discoverMailBinary();
  assert.ok(binary, "The native open-workspace-mail binary is required for PostgreSQL recovery drills.");
  const origin = local.endpoint;

  const prepare = async (name: string, databaseUrl: string) => {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return { directory, databaseUrl };
  };
  const original = await prepare("source-mail", source);
  const recovered = await prepare("restored-mail", target);

  const start = async (t: TestContext, instance: typeof original) => {
    const env = {
      ...process.env,
      ...nativeMailTestEnv,
      WORKSPACE_DATA: instance.directory,
      WORKSPACE_DATABASE: "postgres",
      WORKSPACE_DATABASE_URL: instance.databaseUrl,
      WORKSPACE_STORAGE: "local",
      WORKSPACE_MAIL_ENDPOINT: origin,
      WORKSPACE_MAIL_INTERNAL_SECRET: local.secret,
      WORKSPACE_TESTING: "1",
    };
    const child = spawn(binary, ["--mode", "standalone", "--test"], { cwd: instance.directory, env, stdio: "ignore" });
    t.after(async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return;
      const closed = once(child, "close");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      child.kill("SIGTERM");
      try { await closed; } finally { clearTimeout(force); }
    });
    await waitForNativeMailTest(child, local);
    return {
      WORKSPACE_MAIL_ENGINE: "native",
      WORKSPACE_MAIL_ENDPOINT: origin,
      WORKSPACE_MAIL_INTERNAL_SECRET: local.secret,
    };
  };
  return { original, recovered, start };
}
