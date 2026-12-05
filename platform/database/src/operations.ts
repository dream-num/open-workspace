import { spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "libsql";
import type { Readable } from "node:stream";
import { delegationEnds } from "@open-workspace/core/agent-delegation";
import type { JournalEntry, JournalProblem, RestoreReport, RestoreStep } from "@open-workspace/core/operations";
import type { Subject } from "@open-workspace/core/access";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import type { Config } from "@open-workspace/server-core/config";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { configurationOf, createSet, extractPart, openSet, readManifest, readPart, safeSubpath, type BackupManifest } from "@open-workspace/server-core/operations/backup";
import { checkJournal, journalKey } from "@open-workspace/server-core/operations/journal";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { openWorkspaceDatabase, type DatabaseKind, type WorkspaceDatabase } from "./open.ts";

/*
 * Backing up and restoring the workspace (EN3; ENT-041, ENT-043, ENT-044, decision 0045). The command line puts these
 * together with the deployment's settings and its stores (apps/cli/src/operations.ts); here is what touches the
 * databases.
 *
 * A backup runs while the server runs: SQLite is copied with `VACUUM INTO`, a consistent copy of a database another
 * process writes to; PostgreSQL with `pg_dump`, one transaction's snapshot. The originals are copied after the
 * database, so every original the copy names is in the set (an original is written once and never changed). The
 * journal's last number is read before anything is copied, so a restore applies again whatever came after; what it
 * applies twice it finds already done.
 *
 * A restore writes a set into an empty data directory or database, invalidates every session and token, applies again
 * the journal's revocations newer than the backup, and records itself as held. The server started on it reads that and
 * waits for an administrator (platform/server-core/src/operations/restore.ts).
 */

/** The SQLite files of a data directory: the workspace's own, and the Univer Server SDK's. */
const SQLITE_FILES = ["workspace.sqlite", "collaboration.sqlite"] as const;
/** What a data directory holds that a set keeps otherwise, or never: the databases, the key, the work of the stores. */
const LEFT_OUT = /^(workspace|collaboration)\.sqlite(-wal|-shm|-journal)?$|^secret\.key$|^journal\.syslog\.json$|(^|\/)(\.pending|\.upgrade)(\/|$)/;

// The managed private mail server keeps its own SQLite store, also when the workspace uses PostgreSQL.
const MAIL_DATABASE = "mail/data/stalwart.sqlite3";
const MAIL_DATABASE_FILES = /^mail\/data\/stalwart\.sqlite3(?:-wal|-shm|-journal)?$/;
const MAIL_EXECUTABLE = /^data\/mail\/stalwart-[0-9A-Za-z.-]+\/stalwart$/;
const SQLITE_SIDECAR = /\.sqlite3?-(wal|shm|journal)$/;
const SQLITE_ARCHIVE_FILE = /\.sqlite3?$/;
const mailKeyRequired = "The managed mail server is included in this backup. Give a customer-held backup key with --key-file.";

/** The connection settings a PostgreSQL tool reads from its environment, so that no password is on a command line. */
function postgresEnvironment(url: string): NodeJS.ProcessEnv {
  const address = new URL(url);
  const environment: NodeJS.ProcessEnv = { ...process.env, PGHOST: decodeURIComponent(address.hostname), PGPORT: address.port || "5432", PGDATABASE: decodeURIComponent(address.pathname.slice(1)) };
  if (address.username) environment.PGUSER = decodeURIComponent(address.username);
  if (address.password) environment.PGPASSWORD = decodeURIComponent(address.password);
  const mode = address.searchParams.get("sslmode");
  if (mode) environment.PGSSLMODE = mode;
  return environment;
}

/** Runs one of PostgreSQL's own tools; its message on failure, never the address. */
function runTool(tool: string, args: string[], url: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(tool, args, { env: postgresEnvironment(url), stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => { said += chunk.toString("utf8"); });
    child.on("error", (error) => fail(new Error(`${tool} could not be started: ${error.message}. Install PostgreSQL's client tools, of the server's version or newer.`)));
    child.on("close", (code) => code === 0 ? done() : fail(new Error(`${tool} failed: ${said.trim() || `exit ${code}`}`)));
  });
}

/**
 * Restores a dump into the database the address names. pg_restore writes the dump's statements and psql runs them, one
 * error stopping all: a dump made by tools newer than the server opens with settings the server does not know yet, such
 * as PostgreSQL 17's `transaction_timeout`, which are dropped, since they only tune the restore's own session.
 */
function restoreDump(dump: string, url: string): Promise<void> {
  return new Promise((done, fail) => {
    const environment = postgresEnvironment(url);
    const writer = spawn("pg_restore", ["--no-owner", "--no-privileges", "--file=-", dump], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
    const runner = spawn("psql", ["--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file=-"], { env: environment, stdio: ["pipe", "ignore", "pipe"] });
    let said = "";
    let stdinError: Error | undefined;
    let settled = false;
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      fail(error);
    };
    for (const child of [writer, runner]) {
      child.stderr!.on("data", (chunk: Buffer) => { said += chunk.toString("utf8"); });
      child.on("error", (error) => {
        (child === writer ? runner : writer).kill();
        rejectOnce(new Error(`${child === writer ? "pg_restore" : "psql"} could not be started: ${error.message}. Install PostgreSQL's client tools, of the server's version or newer.`));
      });
    }
    let rest = "";
    runner.stdin!.on("error", (error: Error) => { stdinError ??= error; });
    writer.stdout!.setEncoding("utf8");
    writer.stdout!.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      const kept = lines.filter((line) => !/^SET transaction_timeout = /.test(line));
      if (kept.length && !runner.stdin!.destroyed) runner.stdin!.write(kept.join("\n") + "\n");
    });
    writer.stdout!.on("end", () => { if (rest && !runner.stdin!.destroyed) runner.stdin!.write(rest); runner.stdin!.end(); });
    const closed = (child: import("node:child_process").ChildProcess) => new Promise<number | null>((ended) => child.on("close", ended));
    void Promise.all([closed(writer), closed(runner)]).then(([written, ran]) => {
      if (settled) return;
      if (written === 0 && ran === 0 && !stdinError) {
        settled = true;
        done();
      } else {
        rejectOnce(new Error(`pg_restore failed: ${said.trim() || stdinError?.message || `exit ${written}, ${ran}`}`));
      }
    });
  });
}

/** Copies the database as it is now, consistent, while the server keeps writing; answers the files made, by their names in a set. */
export async function copyDatabase(kind: DatabaseKind, source: { directory: string; url?: string }, into: string): Promise<{ name: string; role: "database" | "collaboration"; file: string }[]> {
  if (kind === "postgres") {
    if (!source.url) throw new Error("PostgreSQL needs the address of its database.");
    const file = join(into, "workspace.dump");
    // One snapshot of the whole database: the workspace's tables and the SDK's, which share it.
    await runTool("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", `--file=${file}`], source.url);
    return [{ name: "database/workspace.dump", role: "database", file }];
  }
  const copies: { name: string; role: "database" | "collaboration"; file: string }[] = [];
  for (const name of SQLITE_FILES) {
    const from = resolve(source.directory, name);
    if (!existsSync(from)) continue;
    const file = join(into, name);
    const database = new Database(from);
    try {
      database.prepare("VACUUM INTO ?").run(file);
    } finally {
      database.close();
    }
    copies.push({ name: `database/${name}`, role: name === "workspace.sqlite" ? "database" : "collaboration", file });
  }
  if (!copies.some((copy) => copy.role === "database")) throw new Error(`${resolve(source.directory)} holds no workspace database.`);
  return copies;
}

/** Every file of a directory under it, by its path from it with forward slashes. */
async function* filesUnder(root: string, at = root): AsyncGenerator<string> {
  let names: import("node:fs").Dirent[];
  try { names = await readdir(at, { withFileTypes: true }); } catch { return; }
  for (const entry of names) {
    const path = join(at, entry.name);
    if (entry.isDirectory()) yield* filesUnder(root, path);
    else if (entry.isFile()) yield relative(root, path).split(sep).join("/");
  }
}

export interface BackupOptions {
  config: Config;
  /** The directory the set is written to: new, or empty. */
  to: string;
  /** The customer's key, read from the file they keep it in. */
  passphrase?: string;
  /** With an object store, its areas by name: their objects are the originals. With the data directory, none. */
  objects?: { area: string; store: BlobStorage }[];
  /** The journal's target and its last entry, read before the copy begins. */
  journal?: { target: string; last(): Promise<{ seq: number; at: number } | undefined> };
  /** Optional external Stalwart mail archive or backup directory to include in the set (BP44; BKP-001). */
  mailArchiveDir?: string;
  now?: () => number;
  /** Told of each part as it goes in, for a terminal to show progress. */
  progress?(line: string): void;
}

/** Takes one backup set while the server runs (`open-workspace backup`). */
export async function backUp(options: BackupOptions): Promise<BackupManifest> {
  const { config } = options;
  const now = options.now ?? Date.now;
  const managed = existsSync(join(config.data, "mail"));
  if (managed && !options.passphrase) throw new Error(mailKeyRequired);
  const configuredMailDir = options.mailArchiveDir ?? config.mailBackupDir;
  let mailArchiveRoot: string | undefined;
  if (configuredMailDir) {
    const resolvedMail = resolve(configuredMailDir);
    const dataRoot = resolve(config.data);
    // Avoid duplicating a directory already backed up inside WORKSPACE_DATA.
    if (resolvedMail !== dataRoot && !resolvedMail.startsWith(dataRoot + sep)) {
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(resolvedMail);
      } catch {
        throw new Error(`The configured mail archive directory ${resolvedMail} does not exist.`);
      }
      if (!info.isDirectory()) throw new Error(`The configured mail archive directory ${resolvedMail} is not a directory.`);
      mailArchiveRoot = resolvedMail;
    }
  }
  const set = await createSet(options.to, { ...(options.passphrase ? { passphrase: options.passphrase } : {}) });
  const notes: string[] = [];
  const last = await options.journal?.last();
  const takenAt = now();
  const work = await mkdtemp(join(tmpdir(), "workspace-backup-"));
  const inside = resolve(options.to);
  let mailCopied = false;
  let mailArchiveCount = 0;
  try {
    const copies = await copyDatabase(config.database as DatabaseKind, { directory: config.data, url: config.databaseUrl }, work);
    for (const copy of copies) {
      await set.add(copy.name, copy.role, createReadStream(copy.file));
      options.progress?.(`${copy.name}`);
    }
    if (managed) {
      const bootstrap = join(config.data, "mail", "config.json");
      if (!existsSync(bootstrap) || !existsSync(join(config.data, "mail", "connection.json"))) {
        throw new Error("The managed mail installation is incomplete. Finish installing it before taking a backup.");
      }
      const settings = JSON.parse(await readFile(bootstrap, "utf8"));
      const from = join(config.data, MAIL_DATABASE);
      if (settings["@type"] !== "Sqlite" || typeof settings.path !== "string" || resolve(config.data, "mail", settings.path) !== resolve(from)) {
        throw new Error("The mail bootstrap does not point to its managed SQLite store. Back up a custom mail deployment separately.");
      }
      if (!existsSync(from)) throw new Error("The managed mail database is missing. Check the mail service before taking a backup.");
      const snapshot = join(work, "stalwart.sqlite3");
      const mail = new Database(from, { readonly: true });
      try {
        mail.prepare("VACUUM INTO ?").run(snapshot);
      } finally {
        mail.close();
      }
      await set.add(`data/${MAIL_DATABASE}`, "originals", createReadStream(snapshot));
      mailCopied = true;
      options.progress?.("managed mail database");
    }
    if (mailArchiveRoot) {
      let dbIndex = 0;
      for await (const path of filesUnder(mailArchiveRoot)) {
        if (SQLITE_SIDECAR.test(path)) continue;
        const full = resolve(mailArchiveRoot, path);
        if (full === inside || full.startsWith(inside + sep)) continue;
        if (SQLITE_ARCHIVE_FILE.test(path)) {
          const snapshot = join(work, `mail-archive-${dbIndex++}.sqlite`);
          const mailDb = new Database(full, { readonly: true });
          try {
            mailDb.prepare("VACUUM INTO ?").run(snapshot);
          } finally {
            mailDb.close();
          }
          await set.add(`mail-archive/${path}`, "mail", createReadStream(snapshot));
        } else {
          await set.add(`mail-archive/${path}`, "mail", createReadStream(full));
        }
        mailArchiveCount++;
      }
      options.progress?.(`${mailArchiveCount} files of the mail archive directory`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  // The originals, and whatever else the data directory holds: brand images, extensions, the license.
  let count = 0;
  for await (const path of filesUnder(config.data)) {
    if (path.startsWith("mail/")) {
      if (!set.encrypted) throw new Error(mailKeyRequired);
      if (!mailCopied) throw new Error("The managed mail installation is incomplete or changed during backup. Finish installing it and retry.");
    }
    if (LEFT_OUT.test(path) || MAIL_DATABASE_FILES.test(path) || path === "mail/stalwart.log") continue;
    const full = resolve(config.data, path);
    if (full === inside || full.startsWith(inside + sep)) continue;
    await set.add(`data/${path}`, "originals", createReadStream(full));
    count++;
  }
  for (const { area, store } of options.objects ?? []) {
    for await (const { key } of store.list()) {
      await set.add(`objects/${area}/${key}`, "originals", await store.read(key));
      count++;
    }
  }
  options.progress?.(`${count} files of the data directory and the object store`);
  if (config.configFile && existsSync(config.configFile)) await set.add("configuration/deployment.json", "configuration", await readFile(config.configFile));
  await set.add("configuration/environment.json", "configuration", `${JSON.stringify(configurationOf(config.variables), null, 2)}\n`);
  notes.push("Settings that hold a secret (passwords, client secrets, access keys, the database's address) are not in the set: keep them in your own store of secrets.");
  if (set.encrypted) {
    await set.add("secret.key.sealed", "secret-key", secretKey(config.secretKey, join(config.data, "secret.key")).toString("base64"));
  } else {
    notes.push("The set is not encrypted, so it holds no secret key: keep the deployment's key (WORKSPACE_SECRET_KEY, or secret.key in the data directory) apart, and give it to the restore.");
  }
  if (!options.journal) notes.push("This deployment writes no journal (WORKSPACE_JOURNAL): a restore cannot apply again what is taken away after this backup.");
  return set.finish({
    takenAt, finishedAt: now(), database: config.database as DatabaseKind, storage: config.storage.kind,
    ...(options.journal ? { journal: { target: options.journal.target, ...(last ? { last } : {}) } } : {}),
    notes,
  });
}

export interface RestoreOptions {
  /** The set's directory. */
  from: string;
  passphrase?: string;
  /** Where to restore: an empty data directory, and with PostgreSQL an empty database. */
  target: { database: DatabaseKind; directory: string; url?: string };
  /** The secret key the restored server will run with, when the set holds none: WORKSPACE_SECRET_KEY or the key's file. */
  secretKey?: Buffer;
  /**
   * The journal's lines, read from where the deployment keeps it, and the key it was signed with: by default the one
   * the restored deployment's secret key gives.
   */
  journal?: { lines: string[]; key?: Buffer; source: string };
  /** A restore apart, for a drill (ENT-044): outside subscriptions paused, the server under another address. */
  apart?: { address?: string };
  /** With an object store, where each area's objects go back. */
  objects?: (area: string) => BlobStorage;
  /** Optional empty directory where archived mail files (`mail-archive/...`) are restored (BP44; BKP-002). */
  mailArchiveDir?: string;
  now?: () => number;
  progress?(line: string): void;
}

async function isEmptyDirectory(directory: string) {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/** Restores a set into an empty place, held, and answers what it did (`open-workspace restore`). */
export async function restore(options: RestoreOptions): Promise<RestoreReport> {
  const now = options.now ?? Date.now;
  const manifest = await readManifest(options.from);
  const key = openSet(manifest, options.passphrase);
  const { target } = options;
  if (manifest.database !== target.database) {
    throw new Error(`This set holds a ${manifest.database === "sqlite" ? "SQLite" : "PostgreSQL"} database: restore it into the same kind, then move it with pnpm db:move.`);
  }
  const hasManagedMail = manifest.parts.some(part => part.path.startsWith("data/mail/"));
  if (hasManagedMail && !key) throw new Error(mailKeyRequired);
  const directory = resolve(target.directory);
  if (!await isEmptyDirectory(directory)) throw new Error(`${directory} is not empty. A restore goes into an empty data directory, so that nothing of another installation mixes in.`);
  const mailParts = manifest.parts.filter((entry) => entry.role === "mail");
  const mailTarget = mailParts.length > 0 && options.mailArchiveDir ? resolve(options.mailArchiveDir) : undefined;
  if (mailTarget && !await isEmptyDirectory(mailTarget)) {
    throw new Error(`${mailTarget} is not empty. Restore mail archive data into an empty directory.`);
  }
  await mkdir(directory, { recursive: true });
  const database = manifest.parts.filter((part) => part.role === "database" || part.role === "collaboration");
  if (target.database === "postgres") {
    if (!target.url) throw new Error("PostgreSQL needs the address of the database to restore into.");
    await emptyPostgres(target.url);
    const work = await mkdtemp(join(tmpdir(), "workspace-restore-"));
    try {
      const dump = database.find((part) => part.path === "database/workspace.dump");
      if (!dump) throw new Error("The set holds no PostgreSQL dump.");
      await extractPart(options.from, dump, key, join(work, "workspace.dump"));
      // The database by its name alone: where it is and who connects come from the environment, as for pg_dump.
      await restoreDump(join(work, "workspace.dump"), target.url);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  } else {
    for (const part of database) {
      if (!part.path.startsWith("database/")) throw new Error(`Unexpected database part path in manifest: ${part.path}`);
      await extractPart(options.from, part, key, safeSubpath(directory, part.path.slice("database/".length)));
    }
  }
  options.progress?.("database restored");
  if (hasManagedMail) await mkdir(join(directory, "mail"), { mode: 0o700 });
  for (const part of manifest.parts.filter((entry) => entry.role === "originals")) {
    if (part.path.startsWith("data/")) {
      const file = safeSubpath(directory, part.path.slice("data/".length));
      await extractPart(options.from, part, key, file);
      // Only this installed upstream binary needs executable permission after its authenticated part has opened.
      if (key && MAIL_EXECUTABLE.test(part.path)) await chmod(file, 0o700);
    }
    else if (part.path.startsWith("objects/")) {
      const [, area, ...rest] = part.path.split("/");
      if (!options.objects) throw new Error("The set holds objects of an object store: restore with the deployment's object store set (WORKSPACE_STORAGE=s3).");
      const store = options.objects(area!);
      const pending = await store.begin(rest.join("/"));
      try {
        await pending.write(await readPart(options.from, part, key) as Readable & AsyncIterable<Uint8Array>, { final: true });
        await pending.commit();
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
    } else {
      throw new Error(`Unexpected originals part path in manifest: ${part.path}`);
    }
  }
  if (mailParts.length > 0) {
    const mailDestination = mailTarget ?? join(directory, "restored", "mail-archive");
    await mkdir(mailDestination, { recursive: true, mode: 0o700 });
    for (const part of mailParts) {
      if (!part.path.startsWith("mail-archive/")) {
        throw new Error(`Unexpected mail archive part path in manifest: ${part.path}`);
      }
      const relativeMail = part.path.slice("mail-archive/".length);
      await extractPart(options.from, part, key, safeSubpath(mailDestination, relativeMail));
    }
    options.progress?.("mail archive restored");
  }
  for (const part of manifest.parts.filter((entry) => entry.role === "configuration")) {
    if (!part.path.startsWith("configuration/")) {
      throw new Error(`Unexpected configuration part path in manifest: ${part.path}`);
    }
    // Kept for the administrators to compare with the new deployment's own; nothing applies it by itself.
    await extractPart(options.from, part, key, safeSubpath(join(directory, "restored"), part.path));
  }
  const sealed = manifest.parts.find((part) => part.role === "secret-key");
  let deploymentKey = options.secretKey;
  if (sealed) {
    const chunks: Buffer[] = [];
    for await (const chunk of await readPart(options.from, sealed, key)) chunks.push(chunk as Buffer);
    const restoredKey = Buffer.concat(chunks).toString("utf8").trim();
    if (options.secretKey && options.secretKey.toString("base64") !== restoredKey) {
      throw new Error("The set's secret key is not the one this deployment gives (WORKSPACE_SECRET_KEY): the restored secrets would not open. Leave the variable out, or give the set's key.");
    }
    if (!options.secretKey) await writeFile(join(directory, "secret.key"), restoredKey, { mode: 0o600, flag: "wx" });
    deploymentKey = Buffer.from(restoredKey, "base64");
  } else if (!options.secretKey) {
    throw new Error("The set holds no secret key, being unencrypted: give the deployment's key with WORKSPACE_SECRET_KEY or --secret-key-file, or the restored secrets will not open.");
  }
  options.progress?.("files restored");

  const opened = await openWorkspaceDatabase(target.database, { directory, ...(target.url ? { url: target.url } : {}) });
  try {
    const restoredAt = now();
    const invalidated = await opened.operations.invalidate(restoredAt);
    const journal = options.journal && { ...options.journal, key: options.journal.key ?? journalKey(deploymentKey!) };
    const { applied, passedOver, problems, read } = await applyJournal(opened, manifest, journal, restoredAt);
    const paused = options.apart ? await opened.operations.pauseSubscriptions(restoredAt) : 0;
    const report: RestoreReport = {
      id: randomUUID(), state: "held", restoredAt,
      backup: { id: manifest.id, takenAt: manifest.takenAt, database: manifest.database },
      ...(options.apart ? { apart: options.apart.address ? { address: options.apart.address } : {} } : {}),
      journal: { ...(options.journal ? { source: options.journal.source } : {}), read, problems },
      applied, passedOver, invalidated, paused,
    };
    await opened.operations.restores.put(report);
    return report;
  } finally {
    await opened.close();
  }
}

/** Refuses a database that already holds tables: a restore does not mix two installations. */
async function emptyPostgres(url: string) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ count: string }>("SELECT count(*) AS count FROM pg_tables WHERE schemaname = 'public'");
    if (Number(rows[0]?.count ?? 0) > 0) throw new Error("The PostgreSQL database to restore into is not empty. Make a new database for the restore.");
  } finally {
    await client.end();
  }
}

/**
 * Empties the public schema of a PostgreSQL database transactionally before a verified rollback restore (BP44; BKP-003).
 * Drops non-extension relations, routines and types owned in `public` without requiring superuser `DROP SCHEMA`.
 */
export async function clearPostgresDatabase(url: string): Promise<void> {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    const { rows: relations } = await client.query<{ ident: string; relkind: string }>(
      `SELECT quote_ident(c.relname) AS ident, c.relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind IN ('m', 'v', 'r', 'p', 'S')
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`,
    );
    const kindOrder: [string, string][] = [
      ["m", "MATERIALIZED VIEW"],
      ["v", "VIEW"],
      ["r", "TABLE"],
      ["p", "TABLE"],
      ["S", "SEQUENCE"],
    ];
    for (const [relkind, sqlKind] of kindOrder) {
      for (const row of relations) {
        if (row.relkind === relkind) await client.query(`DROP ${sqlKind} IF EXISTS "public".${row.ident} CASCADE`);
      }
    }
    const { rows: routines } = await client.query<{ signature: string; prokind: string }>(
      `SELECT quote_ident(n.nspname) || '.' || quote_ident(p.proname) || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature,
              p.prokind
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
    );
    for (const { signature, prokind } of routines) {
      const kind = prokind === "a" ? "AGGREGATE" : prokind === "p" ? "PROCEDURE" : "FUNCTION";
      await client.query(`DROP ${kind} IF EXISTS ${signature} CASCADE`);
    }
    const { rows: types } = await client.query<{ ident: string }>(
      `SELECT quote_ident(t.typname) AS ident
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'public'
         AND t.typtype IN ('e', 'd')
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')`,
    );
    for (const { ident } of types) await client.query(`DROP TYPE IF EXISTS "public".${ident} CASCADE`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Applies again, in order, the journal's revocations newer than the backup, and restores the audit records of the calls
 * that made them. An entry about what the backup does not hold, or already shows as taken away, is passed over with
 * the reason; a revocation every restore makes anyway (a token, a browser's approval) is passed over as covered.
 */
async function applyJournal(database: WorkspaceDatabase, manifest: BackupManifest, journal: { lines: string[]; key: Buffer } | undefined, now: number) {
  const applied: RestoreStep[] = [];
  const passedOver: RestoreStep[] = [];
  if (!journal) return { applied, passedOver, problems: [] as JournalProblem[], read: 0 };
  const after = manifest.journal?.last?.seq;
  const checked = checkJournal(journal.key, journal.lines, after !== undefined ? { after } : {});
  // Without the journal's number at the backup, everything written since the copy began is newer.
  const newer = after !== undefined ? checked.entries : checked.entries.filter((entry) => entry.at >= manifest.takenAt);
  for (const entry of newer) {
    const step = await applyEntry(database, entry, now);
    (step.reason ? passedOver : applied).push(step);
  }
  return { applied, passedOver, problems: checked.problems, read: newer.length };
}

async function applyEntry(database: WorkspaceDatabase, entry: JournalEntry, now: number): Promise<RestoreStep> {
  const base = { seq: entry.seq, at: entry.at, workspace: entry.workspace };
  if (entry.kind === "audit" && entry.audit) {
    const record = entry.audit as unknown as AuditRecord;
    await database.work.audit.add(record, { ifAbsent: true });
    return { ...base, type: "audit", summary: `The audit record of ${record.capability} by ${record.actor?.name ?? record.actor?.id} is kept.` };
  }
  const event = entry.event;
  if (!event) return { ...base, type: entry.kind, summary: "An entry without an event.", reason: "It names nothing to apply." };
  const data = event.data;
  const step = { ...base, type: event.type };
  const workspace = entry.workspace;
  if (event.type === "authorization.access.changed" && data.removed === true) {
    const subject = data.subject as Subject;
    const who = subject.kind === "members" ? "everyone in the organization" : `${subject.kind} ${subject.id}`;
    const summary = `Took ${who}'s access to ${data.type} ${data.resource} away again.`;
    const grants = await database.access.grants(workspace, String(data.type), [String(data.resource)]);
    const held = grants.some((grant) => grant.subject.kind === subject.kind && (subject.kind === "members" || (grant.subject as { id?: string }).id === subject.id));
    if (!held) return { ...step, summary, reason: "The backup does not hold this access: the file is not in it, or it was taken away before." };
    await database.access.removeGrant(workspace, String(data.type), String(data.resource), subject);
    return { ...step, summary };
  }
  if (event.type === "drive.drive.member.removed") {
    const summary = `Removed ${data.userId} from the shared drive ${data.id} again.`;
    const members = await database.files.teamDriveMembers(workspace, String(data.id)).catch(() => []);
    if (!members.some((member) => member.userId === data.userId)) return { ...step, summary, reason: "The backup does not hold this membership: the shared drive is not in it, or the person had left it." };
    await database.files.putTeamDriveMember(workspace, String(data.id), String(data.userId), null);
    return { ...step, summary };
  }
  if (event.type === "organization.member.changed" && (data.state === "suspended" || data.removed === true)) {
    const user = String(data.userId);
    const member = await database.organization.member(workspace, user);
    const summary = data.removed === true ? `Removed ${user} from the organization again.` : `Suspended ${user} again.`;
    if (!member) return { ...step, summary, reason: "The backup does not hold this membership." };
    if (data.removed === true) await database.organization.removeMember(workspace, user);
    else if (member.state === "suspended") return { ...step, summary, reason: "The backup already shows them suspended." };
    else await database.organization.putMember(workspace, user, member.role, "suspended", member.source ?? "restore", now);
    return { ...step, summary };
  }
  if (event.type === "identity.grant.item.revoked") {
    const changed = await database.apps.atomically(async store => {
      const grant = await store.grant(String(data.grant));
      if (grant?.workspace !== workspace || !(await store.grantItems(grant.id)).some(item => item.id === data.item)) return false;
      return store.revokeGrantItem(String(data.item), now);
    });
    return { ...step, summary: "Reapplied the resource grant revocation.", ...(changed ? {} : { reason: "The backup has no standing item with this id." }) };
  }
  if (event.type === "identity.grant.revoked") {
    const summary = `Took ${data.user}'s grant to the app ${data.app} back again.`;
    const grant = await database.apps.grant(String(data.grant));
    if (!grant) return { ...step, summary, reason: "The backup does not hold this grant." };
    if (grant.revokedAt) return { ...step, summary, reason: "The backup already shows it taken back." };
    await database.apps.atomically(store => store.revokeGrant(String(data.grant), now));
    return { ...step, summary };
  }
  if (event.type === "identity.delegation.ended") {
    // An agent's appointment that ended after the backup was taken does not stand again (AX1, AGH-004).
    const summary = `Ended the appointment of the agent ${data.agent} to ${(data.place as { type?: string } | undefined)?.type ?? "its place"} again.`;
    const delegation = await database.apps.delegations?.get(String(data.delegation));
    if (!delegation || delegation.workspace !== workspace) return { ...step, summary, reason: "The backup does not hold this appointment." };
    if (delegation.endedAt !== undefined) return { ...step, summary, reason: "The backup already shows it ended." };
    await database.apps.delegations!.end(delegation.id, { at: now, reason: delegationEnds.find((reason) => reason === data.reason) ?? "stopped", ...(typeof data.by === "string" && { by: data.by }) });
    return { ...step, summary };
  }
  if (event.type.endsWith(".revoked")) {
    return { ...step, summary: `${event.type} about ${event.subject ?? "a resource"}.`, reason: "Covered by the restore: every session, token and approval it holds was invalidated." };
  }
  return { ...step, summary: `${event.type} about ${event.subject ?? "a resource"}.`, reason: "This version does not know how to apply it: check it by hand before releasing the hold." };
}

/** The size of a set on disk, for the command line's summary. */
export async function setSize(directory: string): Promise<number> {
  let total = 0;
  for await (const path of filesUnder(resolve(directory))) total += (await stat(join(resolve(directory), path))).size;
  return total;
}
