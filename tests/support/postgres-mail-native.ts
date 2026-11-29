import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { nativeMailTestEnv, recoveryAdmin, STALWART, waitForOwnedMail } from "../../apps/server/mail.testing.mjs";

const run = promisify(execFile);
type Connection = { port: number; user: string; secret: string };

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

/** Reuse the pinned install and its private domain, loopback listeners and no-relay policy. Workspace manages neither mail database. */
export async function postgresMail(root: string, seed: string, local: Connection, source: string, target: string) {
  const binary = join(seed, "mail", "stalwart-" + STALWART.version, "stalwart");
  const origin = "http://127.0.0.1:" + local.port;
  const environment = { ...nativeMailTestEnv, PATH: process.env.PATH, STALWART_HOSTNAME: "localhost", STALWART_PUBLIC_URL: origin,
    STALWART_RECOVERY_ADMIN: recoveryAdmin(local) };
  const offline = { ...environment, STALWART_RECOVERY_MODE: "true", STALWART_RECOVERY_MODE_BIND: "127.0.0.1", STALWART_RECOVERY_MODE_PORT: String(local.port) };
  const exported = join(root, "seed-export");
  await run(binary, ["--config", join(seed, "mail/config.json"), "--export", exported], { cwd: join(seed, "mail"), env: offline, timeout: 60_000 });

  const prepare = async (name: string, address: string) => {
    const directory = join(root, name);
    await mkdir(directory, { mode: 0o700 });
    const db = postgres(address);
    const passwordFile = join(directory, "postgres-secret");
    // A trust-authenticated test service still needs a well-formed Stalwart secret reference.
    await writeFile(passwordFile, db.PGPASSWORD || randomBytes(24).toString("hex"), { mode: 0o600 });
    const config = join(directory, "config.json");
    await writeFile(config, JSON.stringify({ "@type": "PostgreSql", host: db.PGHOST, port: Number(db.PGPORT),
      database: db.PGDATABASE, authUsername: db.PGUSER, authSecret: { "@type": "File", filePath: passwordFile }, useTls: false }), { mode: 0o600 });
    return { directory, config };
  };
  const original = await prepare("source-mail", source), recovered = await prepare("restored-mail", target);
  await run(binary, ["--config", original.config, "--import", exported], { cwd: original.directory, env: offline, timeout: 60_000 });
  // The recovered server must read the PostgreSQL dump even if the original seed and export are gone.
  await rm(join(seed, "mail/data"), { recursive: true });
  await rm(exported, { recursive: true });
  const start = async (t: TestContext, instance: typeof original) => {
    const child = spawn(binary, ["--config", instance.config], { cwd: instance.directory, env: environment, stdio: "ignore" });
    t.after(async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return;
      const closed = once(child, "close");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      child.kill("SIGTERM");
      try { await closed; } finally { clearTimeout(force); }
    });
    await waitForOwnedMail(child, local);
    return { WORKSPACE_MAIL_STALWART_MODE: "connected", WORKSPACE_MAIL_STALWART_URL: origin,
      WORKSPACE_MAIL_STALWART_USER: local.user, WORKSPACE_MAIL_STALWART_SECRET: local.secret };
  };
  return { original, recovered, start };
}
