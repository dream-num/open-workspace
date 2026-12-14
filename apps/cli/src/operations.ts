import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { s3BlobStores, s3Client, openBlobStores } from "@open-workspace/connector-storage";
import type { DatabaseKind } from "@open-workspace/database/open";
import { backUp, restore } from "@open-workspace/database/operations";
import { readConfig, type Config } from "@open-workspace/server-core/config";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { verifySet } from "@open-workspace/server-core/operations/backup";
import { createJournal, journalKey, journalTarget, readJournalExport } from "@open-workspace/server-core/operations/journal";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { CliError, exitCodes, type Terminal } from "./cli.ts";

/*
 * The commands the customer's IT runs on the server's machine (EN3; ENT-041, ENT-043, ENT-044, decision 0045):
 *
 *   ows backup [--to <directory>] [--key-file <file>]
 *   ows backup verify <directory> [--key-file <file>]
 *   ows restore <directory> [--key-file <file>] [--journal <file or directory>] [--secret-key-file <file>]
 *                          [--apart [--address <url>]]
 *
 * Unlike the other commands they do not call the server: they read the deployment's settings (WORKSPACE_DATA,
 * WORKSPACE_DATABASE, WORKSPACE_STORAGE, WORKSPACE_JOURNAL, …) as the server does and reach its data directly, the
 * backup while the server runs, the restore before it starts. They are loaded only when asked for, so the other
 * commands start without the databases' drivers.
 */

const usageError = (message: string) => new CliError(message, exitCodes.usage);

/** The value after a flag (`--name value` or `--name=value`), taken out of the arguments. */
function option(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const at = args.findIndex((entry) => entry === name || entry.startsWith(prefix));
  if (at < 0) return undefined;
  if (args[at]!.startsWith(prefix)) {
    const value = args[at]!.slice(prefix.length);
    if (value === "") throw usageError(`${name} needs a value.`);
    args.splice(at, 1);
    return value;
  }
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw usageError(`${name} needs a value.`);
  args.splice(at, 2);
  return value;
}
function flag(args: string[], name: string): boolean {
  let found = false;
  for (let at = args.indexOf(name); at >= 0; at = args.indexOf(name)) {
    args.splice(at, 1);
    found = true;
  }
  return found;
}
function nothingElse(args: string[]) {
  if (args.length) throw usageError(`${args.join(" ")} is not understood here. ows help lists the commands.`);
}
const wantsHelp = (args: string[]) => args.includes("--help") || args.includes("-h");

const operationsHelp = {
  backup: `Usage: ows backup [--to <directory>] [--key-file <file>] [--mail-dir <directory>]
       ows backup verify <directory> [--key-file <file>]

Take a consistent online backup set on the server machine using its WORKSPACE_* environment settings, or verify an existing backup set.

Options:
  --to <directory>        Destination backup directory (default: workspace-backup-<timestamp>)
  --key-file <file>       File whose first line is the backup encryption passphrase
  --mail-dir <directory>  Optional external mail archive directory to include`,
  "backup verify": `Usage: ows backup verify <directory> [--key-file <file>]

Check every part of a backup set against its manifest sizes and SHA-256 hashes, and decrypt every part when --key-file is supplied.`,
  restore: `Usage: ows restore <directory> [--key-file <file>] [--journal <file>] [--secret-key-file <file>] [--mail-dir <directory>] [--apart [--address <url>]]

Restore a backup set into an empty WORKSPACE_DATA directory (and empty PostgreSQL database when WORKSPACE_DATABASE=postgres).
The restored workspace starts held until an administrator releases it in Admin or with "ows workspace restore release --id <id>".

Options:
  --key-file <file>         Encryption passphrase file for an encrypted backup set
  --journal <file>          Exported revocation journal file (or read automatically from WORKSPACE_JOURNAL)
  --secret-key-file <file>  Base64 32-byte deployment secret key file (required for unencrypted sets without WORKSPACE_SECRET_KEY)
  --mail-dir <directory>    Empty destination directory for restored mail archive files
  --apart                   Restore into an isolated drill environment (pauses outside subscriptions, skips production journal)
  --address <url>           Optional drill workspace address (only valid with --apart)`,
};

/** A key the customer keeps in a file: the file's first line. */
export async function readKeyFile(path: string | undefined) {
  if (!path) return undefined;
  try {
    return (await readFile(resolve(path), "utf8")).split("\n")[0]!.trim();
  } catch {
    throw new CliError(`The key file ${path} cannot be read.`, exitCodes.failed);
  }
}

export function readDeploymentSettings(env: NodeJS.ProcessEnv): Config {
  try {
    return readConfig(env);
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error), exitCodes.not_configured);
  }
}

/** The areas of an object store a set keeps: the workspace's own, and the Univer Server SDK's under its prefix. */
export function objectAreas(config: Config) {
  if (config.storage.kind !== "s3") return undefined;
  const { objects, stores } = openBlobStores(config.storage, config.data);
  const sdk = s3BlobStores({ ...objects!, prefix: [objects!.prefix, "univer"].filter(Boolean).join("/") });
  const areas: Record<string, BlobStorage> = {
    blobs: stores.area("blobs"), brand: stores.area("brand"), exports: stores.area("exports"),
    "agent-voice": stores.area("agent-voice"), "chat-voice": stores.area("chat-voice"), recording: stores.area("recording"), "recording-speech": stores.area("recording-speech"),
    "univer-files": sdk.area("files"), "univer-blocks": sdk.area("blocks"),
  };
  return { areas, close: async () => { await stores.close(); await sdk.close(); } };
}

export function journalOf(config: Config) {
  if (!config.journal) return undefined;
  const target = journalTarget(config.journal, config.data, config.storage.kind === "s3"
    ? (bucket, prefix) => s3BlobStores({ client: s3Client((config.storage as { s3: Parameters<typeof s3Client>[0] }).s3), bucket, ...(prefix ? { prefix } : {}), owned: true }).area("journal") : undefined);
  return { target, key: () => journalKey(secretKey(config.secretKey, join(config.data, "secret.key"))) };
}

function stamp(now: number) {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
}

export async function operations(command: "backup" | "restore", args: string[], terminal: Terminal, env: NodeJS.ProcessEnv): Promise<number> {
  if (wantsHelp(args)) {
    terminal.out(command === "backup" && args[0] === "verify" ? operationsHelp["backup verify"] : operationsHelp[command]);
    return exitCodes.ok;
  }
  // Paths are the terminal's, as a person typed them where they stand.
  const at = (path: string) => resolve(terminal.cwd ?? ".", path);
  const keyAt = async (path: string | undefined) => readKeyFile(path && at(path));
  if (command === "backup" && args[0] === "verify") {
    args.shift();
    const passphrase = await keyAt(option(args, "--key-file"));
    const directory = args.shift();
    if (!directory || directory.startsWith("--")) throw usageError("Name the backup set to verify: ows backup verify <directory>.");
    nothingElse(args);
    const check = await verifySet(at(directory), passphrase);
    terminal.out(JSON.stringify(check, null, 2));
    if (!check.ok) throw new CliError(`The backup set ${at(directory)} does not hold together: ${check.problems.join(" ")}`, exitCodes.failed);
    if (check.encrypted && !check.opened) terminal.err("The sizes and hashes hold. Give --key-file as well to open every part with the key.");
    return exitCodes.ok;
  }
  const config = readDeploymentSettings(env);
  if (command === "backup") {
    const to = at(option(args, "--to") ?? `workspace-backup-${stamp(terminal.now())}`);
    const passphrase = await keyAt(option(args, "--key-file"));
    const mailDir = option(args, "--mail-dir");
    nothingElse(args);
    const journal = journalOf(config);
    const objects = objectAreas(config);
    const mailArchiveDir = mailDir ? at(mailDir) : config.mailBackupDir;
    try {
      const written = journal && createJournal({ target: journal.target, key: journal.key() });
      const manifest = await backUp({
        config, to, ...(passphrase ? { passphrase } : {}), now: terminal.now, progress: (line) => terminal.err(line),
        ...(mailArchiveDir ? { mailArchiveDir } : {}),
        ...(objects ? { objects: Object.entries(objects.areas).map(([area, store]) => ({ area, store })) } : {}),
        ...(journal && written ? { journal: { target: journal.target.where, last: written.last } } : {}),
      });
      terminal.out(JSON.stringify({ set: to, id: manifest.id, takenAt: manifest.takenAt, parts: manifest.parts.length, encrypted: Boolean(manifest.encryption), mailArchive: manifest.parts.some((part) => part.role === "mail"), journal: manifest.journal ?? null, notes: manifest.notes }, null, 2));
      for (const note of manifest.notes) terminal.err(`note: ${note}`);
      return exitCodes.ok;
    } finally {
      await objects?.close();
    }
  }
  const from = args.shift();
  if (!from || from.startsWith("--")) throw usageError("Name the backup set to restore: ows restore <directory>.");
  const passphrase = await keyAt(option(args, "--key-file"));
  const exported = option(args, "--journal");
  const secretFile = option(args, "--secret-key-file");
  const mailDir = option(args, "--mail-dir");
  const apart = flag(args, "--apart");
  const address = option(args, "--address");
  nothingElse(args);
  if (address && !apart) throw usageError("--address is for a restore apart: add --apart.");
  // The journal: an export of it, given, or else where the deployment writes it, when that can be read back.
  let journal: { lines: string[]; source: string } | undefined;
  if (exported) journal = { lines: await readJournalExport(at(exported)), source: at(exported) };
  else if (config.journal) {
    const own = journalOf(config)!;
    if (!own.target.read) throw new CliError(`The journal goes to ${own.target.where}, which is read where it is collected.`, exitCodes.failed, { hint: "Export its entries from the collector to a file and give it with --journal <file>." });
    journal = { lines: await own.target.read(), source: own.target.where };
  } else {
    terminal.err("note: no journal is given or set (WORKSPACE_JOURNAL): access taken away after the backup cannot be taken away again. The restore starts held all the same.");
  }
  const given = secretFile ? (await keyAt(secretFile))! : config.secretKey;
  let restoredKey: Buffer | undefined;
  if (given) {
    restoredKey = Buffer.from(given, "base64");
    if (restoredKey.length !== 32) throw new CliError("The secret key is 32 bytes in base64.", exitCodes.invalid_input);
  }
  const mailArchiveDir = mailDir ? at(mailDir) : config.mailBackupDir;
  const objects = objectAreas(config);
  try {
    const report = await restore({
      from: at(from), ...(passphrase ? { passphrase } : {}), now: terminal.now, progress: (line) => terminal.err(line),
      target: { database: config.database as DatabaseKind, directory: config.data, ...(config.databaseUrl ? { url: config.databaseUrl } : {}) },
      ...(restoredKey ? { secretKey: restoredKey } : {}), ...(journal ? { journal } : {}),
      ...(mailArchiveDir ? { mailArchiveDir } : {}),
      ...(apart ? { apart: address ? { address } : {} } : {}),
      ...(objects ? { objects: (area: string) => {
        const store = objects.areas[area];
        if (!store) throw new Error(`The set holds objects of an area this version does not know: ${area}.`);
        return store;
      } } : {}),
    });
    terminal.out(JSON.stringify(report, null, 2));
    terminal.err(`Restored and held. Start the server; one of the deployment's administrators checks what was applied in Admin › Reporting › Backup and restore and releases the hold, or runs: ows workspace restore release --id ${report.id}`);
    return exitCodes.ok;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(error instanceof Error ? error.message : String(error), exitCodes.failed);
  } finally {
    await objects?.close();
  }
}
