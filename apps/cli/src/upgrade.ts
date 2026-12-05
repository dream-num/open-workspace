import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { cp, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RestoreReport } from "@open-workspace/core/operations";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { backUp, clearPostgresDatabase, restore } from "@open-workspace/database/operations";
import { openSet, readManifest, readPart, safeSubpath, verifySet, type BackupPart } from "@open-workspace/server-core/operations/backup";
import { createJournal, readJournalExport } from "@open-workspace/server-core/operations/journal";
import { CliError, exitCodes, type Terminal } from "./cli.ts";
import { checkUpgradeReadiness, type UpgradeCheckItem } from "./host.ts";
import { journalOf, objectAreas, readDeploymentSettings, readKeyFile } from "./operations.ts";

/*
 * Single-machine safe upgrade with verified pre-upgrade backup checkpoints, state manifest persistence,
 * manual `--rollback`, and automatic rollback on failed upgrade/migration/health checks (BP44; BKP-003).
 */

export const UPGRADE_STATE_FORMAT = "open-workspace-upgrade-state";
export const UPGRADE_STATE_FILE = "upgrade-state.json";

const HEALTH_TIMEOUT_MS = 15_000;
const STDERR_CAP_BYTES = 16 * 1024;

export interface UpgradeHealthResult {
  ok: boolean;
  url?: string;
  detail: string;
  checkedAt: number;
}

export interface UpgradeRollbackResult {
  ok: boolean;
  backupPath: string;
  backupId: string;
  restoreId?: string;
  restoreState?: RestoreReport["state"];
  verifiedParts: number;
  verifiedRestoredFiles: number;
  healthCheck?: UpgradeHealthResult;
  error?: string;
}

export interface UpgradeStateManifest {
  format: typeof UPGRADE_STATE_FORMAT;
  version: 1;
  id: string;
  status: "checkpointed" | "in_progress" | "completed" | "rolled_back" | "rollback_failed";
  dataDir: string;
  database: DatabaseKind;
  mailArchiveDir?: string;
  preUpgradeVersion: string;
  targetVersion: string;
  backupPath: string;
  backupId: string;
  backupEncrypted: boolean;
  backupParts: number;
  backupBytes: number;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  rolledBackAt?: number;
  rollbackReason?: string;
  healthCheck?: UpgradeHealthResult;
  rollback?: {
    restoreId?: string;
    restoreState?: RestoreReport["state"];
    verifiedParts: number;
    verifiedRestoredFiles: number;
    healthCheck?: UpgradeHealthResult;
  };
}

export interface SafeUpgradeOptions {
  dataDir: string;
  env: Record<string, string | undefined>;
  backupRoot?: string;
  keyFile?: string;
  passphrase?: string;
  mailArchiveDir?: string;
  journalPath?: string;
  fromVersion?: string;
  toVersion?: string;
  applyCommand?: string;
  applyStep?: () => Promise<void>;
  healthUrl?: string;
  healthCheck?: () => Promise<{ ok: boolean; detail: string }>;
  dryRun?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  progress?: (line: string) => void;
}

export interface SafeUpgradeResult {
  ok: boolean;
  dryRun?: boolean;
  status: UpgradeStateManifest["status"] | "planned" | "blocked";
  dataDir: string;
  backupRoot: string;
  stateFile: string;
  checks?: UpgradeCheckItem[];
  state?: UpgradeStateManifest;
  error?: string;
  rollback?: UpgradeRollbackResult;
}

export interface RollbackUpgradeOptions {
  dataDir: string;
  env: Record<string, string | undefined>;
  backupRoot?: string;
  fromBackup?: string;
  keyFile?: string;
  passphrase?: string;
  secretKeyFile?: string;
  mailArchiveDir?: string;
  journalPath?: string;
  healthUrl?: string;
  healthCheck?: () => Promise<{ ok: boolean; detail: string }>;
  reason?: string;
  automatic?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  progress?: (line: string) => void;
}

function stamp(now: number) {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
}

/** Validates `--health-url`: must be HTTP(S) and carry no embedded credentials. */
export function validateHealthUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError("--health-url must be a valid HTTP or HTTPS URL.", exitCodes.usage);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError("--health-url must use http:// or https://.", exitCodes.usage);
  }
  if (parsed.username || parsed.password) {
    throw new CliError("--health-url must not contain embedded credentials.", exitCodes.usage);
  }
  return parsed.toString();
}

/** Default directory outside `dataDir` that holds pre-upgrade backup checkpoints and `upgrade-state.json`. */
export function defaultUpgradeBackupRoot(dataDir: string): string {
  const resolved = resolve(dataDir);
  return resolve(dirname(resolved), `${basename(resolved)}-upgrades`);
}

function assertBackupRootOutsideData(dataDir: string, backupRoot: string) {
  const data = resolve(dataDir);
  const root = resolve(backupRoot);
  if (root === data || root.startsWith(data + sep)) {
    throw new CliError("--backup-dir must be outside the data directory so rollback can restore cleanly.", exitCodes.usage);
  }
}

async function currentPackageVersion(): Promise<string> {
  const candidates = [
    fileURLToPath(new URL("../../../package.json", import.meta.url)),
    fileURLToPath(new URL("../../../../package.json", import.meta.url)),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as { version?: string };
      if (parsed.version?.trim()) return parsed.version.trim();
    } catch {
      // Try next candidate path (source checkout vs packaged runtime layout).
    }
  }
  return "0.0.0";
}

export async function readUpgradeState(backupRoot: string): Promise<UpgradeStateManifest | undefined> {
  const file = join(resolve(backupRoot), UPGRADE_STATE_FILE);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CliError(`The upgrade state manifest ${file} could not be read.`, exitCodes.failed);
  }
  try {
    const parsed = JSON.parse(raw) as UpgradeStateManifest;
    if (parsed.format !== UPGRADE_STATE_FORMAT || parsed.version !== 1) return undefined;
    return parsed;
  } catch {
    throw new CliError(`The upgrade state manifest ${file} is corrupt or invalid JSON.`, exitCodes.failed);
  }
}

async function writeUpgradeState(backupRoot: string, state: UpgradeStateManifest): Promise<string> {
  const root = resolve(backupRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const target = join(root, UPGRADE_STATE_FILE);
  const temporary = join(root, `.upgrade-state-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await handle.sync();
    await handle.close();
    await rename(temporary, target);
  } finally {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true });
  }
  return target;
}

/** Moves a directory via atomic rename, falling back to recursive copy + remove across filesystems (EXDEV). */
async function moveDirectory(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(from, to, { recursive: true, preserveTimestamps: true });
    await rm(from, { recursive: true, force: true });
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function sha256Stream(stream: AsyncIterable<Buffer | Uint8Array>): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyRestoredFiles(backupPath: string, dataDir: string, mailArchiveDir: string | undefined, passphrase: string | undefined): Promise<number> {
  const manifest = await readManifest(backupPath);
  const key = openSet(manifest, passphrase);
  let checked = 0;
  const checkPart = async (part: BackupPart, targetPath: string) => {
    const expectedHash = key
      ? await sha256Stream(await readPart(backupPath, part, key))
      : part.sha256;
    const actualHash = await sha256File(targetPath);
    if (actualHash !== expectedHash) {
      throw new Error(`Restored file checksum mismatch for ${part.path}.`);
    }
    checked++;
  };
  for (const part of manifest.parts) {
    if (part.role === "originals" && part.path.startsWith("data/")) {
      await checkPart(part, safeSubpath(dataDir, part.path.slice("data/".length)));
    } else if (part.role === "mail") {
      if (!part.path.startsWith("mail-archive/")) {
        throw new Error(`Unexpected mail archive part path in manifest: ${part.path}`);
      }
      const relativeMail = part.path.slice("mail-archive/".length);
      const base = mailArchiveDir ? resolve(mailArchiveDir) : join(dataDir, "restored", "mail-archive");
      await checkPart(part, safeSubpath(base, relativeMail));
    }
  }
  return checked;
}

async function verifyDatabaseHealth(databaseKind: DatabaseKind, dataDir: string, databaseUrl?: string, expectedRestoreId?: string): Promise<void> {
  const opened = await openWorkspaceDatabase(databaseKind, { directory: dataDir, ...(databaseUrl ? { url: databaseUrl } : {}) });
  try {
    const latest = await opened.operations.restores.latest();
    if (expectedRestoreId && latest?.id !== expectedRestoreId) {
      throw new Error("Restored database did not record the expected rollback restore report.");
    }
  } finally {
    await opened.close();
  }
}

async function runHealthCheck(options: {
  healthUrl?: string;
  healthCheck?: () => Promise<{ ok: boolean; detail: string }>;
  fetch?: typeof fetch;
  now: () => number;
}): Promise<UpgradeHealthResult | undefined> {
  if (options.healthCheck) {
    const checkedAt = options.now();
    try {
      const result = await options.healthCheck();
      return { ok: result.ok, detail: result.detail, checkedAt };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error), checkedAt };
    }
  }
  if (options.healthUrl) {
    const url = validateHealthUrl(options.healthUrl);
    const checkedAt = options.now();
    const doFetch = options.fetch ?? globalThis.fetch;
    try {
      const response = await doFetch(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, url, detail: `Health endpoint returned HTTP ${response.status}.`, checkedAt };
      }
      return { ok: false, url, detail: `Health endpoint returned HTTP ${response.status}.`, checkedAt };
    } catch (error) {
      return { ok: false, url, detail: error instanceof Error ? error.message : String(error), checkedAt };
    }
  }
  return undefined;
}

function runShellCommand(command: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done, fail) => {
    // Discard stdout so commands emitting >64 KB never deadlock on a full pipe buffer.
    const child = spawn(command, { shell: true, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > STDERR_CAP_BYTES) stderr = stderr.slice(-STDERR_CAP_BYTES);
    });
    child.on("error", (error) => fail(new Error(`Upgrade command could not be started: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) done();
      else fail(new Error(`Upgrade command failed with exit code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

async function readJournalForRestore(
  config: ReturnType<typeof readDeploymentSettings>,
  journalPath: string | undefined,
  options: { automatic: boolean; progress?: (line: string) => void },
): Promise<{ lines: string[]; source: string } | undefined> {
  if (journalPath) {
    const resolved = resolve(journalPath);
    return { lines: await readJournalExport(resolved), source: resolved };
  }
  if (!config.journal) return undefined;
  const own = journalOf(config);
  if (!own) return undefined;
  if (!own.target.read) {
    if (!options.automatic) {
      throw new CliError(
        `The journal goes to ${own.target.where}, which cannot be read back automatically.`,
        exitCodes.failed,
        { hint: "Export its entries from the collector to a file and pass --journal <file>." },
      );
    }
    options.progress?.(`warning: the journal goes to ${own.target.where}, which cannot be read back during automatic rollback; replay any post-backup revocations before releasing the hold.`);
    return undefined;
  }
  return { lines: await own.target.read(), source: own.target.where };
}

/**
 * Restores the last verified pre-upgrade backup checkpoint (or an explicit `--from` backup set),
 * validating every precondition before modifying live state, staging on the same filesystem,
 * committing once DB + files are verified, and running any optional HTTP health probe afterwards.
 */
export async function rollbackUpgrade(options: RollbackUpgradeOptions): Promise<UpgradeRollbackResult> {
  const now = options.now ?? Date.now;
  const dataDir = resolve(options.dataDir);
  const backupRoot = resolve(options.backupRoot ?? defaultUpgradeBackupRoot(dataDir));
  assertBackupRootOutsideData(dataDir, backupRoot);
  if (options.healthUrl) validateHealthUrl(options.healthUrl);

  const existingState = await readUpgradeState(backupRoot);
  const backupPath = options.fromBackup ? resolve(options.fromBackup) : existingState?.backupPath;
  if (!backupPath) {
    throw new CliError(`No upgrade state manifest found at ${join(backupRoot, UPGRADE_STATE_FILE)}. Supply --from <backup-dir> or check --backup-dir.`, exitCodes.not_found);
  }

  const passphrase = options.passphrase ?? await readKeyFile(options.keyFile);
  options.progress?.(`Verifying pre-upgrade backup checkpoint at ${backupPath}`);
  const check = await verifySet(backupPath, passphrase);
  if (!check.ok) {
    throw new CliError(`Pre-upgrade backup checkpoint failed verification and cannot be restored: ${check.problems.join(" ")}`, exitCodes.failed);
  }
  if (check.encrypted && !check.opened) {
    throw new CliError("Pre-upgrade backup checkpoint is encrypted: supply --key-file to verify and roll back.", exitCodes.failed);
  }

  // --- Pre-flight validation: verify EVERY restore precondition before moving live files or wiping DB/S3 ---
  const config = readDeploymentSettings({ ...options.env, WORKSPACE_DATA: dataDir } as NodeJS.ProcessEnv);
  const databaseKind = config.database as DatabaseKind;
  const mailArchiveDir = options.mailArchiveDir ? resolve(options.mailArchiveDir) : (existingState?.mailArchiveDir ?? config.mailBackupDir);

  const manifest = await readManifest(backupPath);
  const key = openSet(manifest, passphrase);
  if (manifest.database !== databaseKind) {
    throw new CliError(
      `Checkpoint holds a ${manifest.database} database, which does not match configured WORKSPACE_DATABASE=${databaseKind}.`,
      exitCodes.precondition_failed,
    );
  }
  if (databaseKind === "postgres") {
    if (!config.databaseUrl) throw new CliError("PostgreSQL rollback requires WORKSPACE_DATABASE_URL.", exitCodes.not_configured);
    if (!manifest.parts.some((part) => part.path === "database/workspace.dump")) {
      throw new CliError("The backup checkpoint holds no PostgreSQL dump.", exitCodes.failed);
    }
  }
  const hasManagedMail = manifest.parts.some((part) => part.path.startsWith("data/mail/"));
  if (hasManagedMail && !key) {
    throw new CliError("The managed mail server is included in this checkpoint. Supply --key-file to roll back.", exitCodes.failed);
  }

  // Validate all manifest part paths upfront so a crafted path fails before live state is touched.
  const hasMailParts = manifest.parts.some((part) => part.role === "mail");
  const mailDestinationPreview = mailArchiveDir ? resolve(mailArchiveDir) : join(dataDir, "restored", "mail-archive");
  for (const part of manifest.parts) {
    if (part.role === "database" || part.role === "collaboration") {
      if (!part.path.startsWith("database/")) throw new CliError(`Unexpected database part path in manifest: ${part.path}`, exitCodes.failed);
      safeSubpath(dataDir, part.path.slice("database/".length));
    } else if (part.role === "originals") {
      if (part.path.startsWith("data/")) safeSubpath(dataDir, part.path.slice("data/".length));
      else if (!part.path.startsWith("objects/")) throw new CliError(`Unexpected originals part path in manifest: ${part.path}`, exitCodes.failed);
    } else if (part.role === "mail") {
      if (!part.path.startsWith("mail-archive/")) throw new CliError(`Unexpected mail archive part path in manifest: ${part.path}`, exitCodes.failed);
      safeSubpath(mailDestinationPreview, part.path.slice("mail-archive/".length));
    } else if (part.role === "configuration") {
      if (!part.path.startsWith("configuration/")) throw new CliError(`Unexpected configuration part path in manifest: ${part.path}`, exitCodes.failed);
      safeSubpath(join(dataDir, "restored"), part.path);
    }
  }

  // Validate secret key availability and match before modifying live directories.
  let preservedSecretText: string | undefined;
  let restoredKey: Buffer | undefined;
  const givenSecret = options.secretKeyFile ? await readKeyFile(options.secretKeyFile) : config.secretKey;
  if (givenSecret) {
    restoredKey = Buffer.from(givenSecret, "base64");
    if (restoredKey.length !== 32) throw new CliError("The secret key is 32 bytes in base64.", exitCodes.invalid_input);
  } else if (!check.encrypted && existsSync(join(dataDir, "secret.key"))) {
    preservedSecretText = (await readFile(join(dataDir, "secret.key"), "utf8")).trim();
    restoredKey = Buffer.from(preservedSecretText, "base64");
    if (restoredKey.length !== 32) throw new CliError("The existing secret.key is invalid.", exitCodes.failed);
  }

  const sealedPart = manifest.parts.find((part) => part.role === "secret-key");
  if (sealedPart) {
    if (restoredKey) {
      const chunks: Buffer[] = [];
      for await (const chunk of await readPart(backupPath, sealedPart, key)) chunks.push(chunk as Buffer);
      const checkpointKeyText = Buffer.concat(chunks).toString("utf8").trim();
      if (restoredKey.toString("base64") !== checkpointKeyText) {
        throw new CliError(
          "The checkpoint's secret key does not match WORKSPACE_SECRET_KEY / --secret-key-file. Leave the variable out or pass the matching key.",
          exitCodes.precondition_failed,
        );
      }
    }
  } else if (!restoredKey) {
    throw new CliError(
      "The unencrypted checkpoint holds no secret key: supply WORKSPACE_SECRET_KEY or --secret-key-file before rolling back.",
      exitCodes.precondition_failed,
    );
  }

  const objects = objectAreas(config);
  const objectParts = manifest.parts.filter((part) => part.path.startsWith("objects/"));
  if (objectParts.length > 0) {
    if (!objects) {
      throw new CliError("The checkpoint holds S3 object store parts: configure WORKSPACE_STORAGE=s3 before rolling back.", exitCodes.precondition_failed);
    }
    for (const part of objectParts) {
      const areaName = part.path.split("/")[1];
      if (!areaName || !objects.areas[areaName]) {
        await objects.close();
        throw new CliError(`The checkpoint holds objects of an unknown area: ${areaName ?? part.path}.`, exitCodes.failed);
      }
    }
  }

  const journal = await readJournalForRestore(config, options.journalPath, {
    automatic: Boolean(options.automatic),
    progress: options.progress,
  });

  // Stage live directories as siblings on the SAME filesystem to avoid EXDEV across mounts.
  const tag = `${stamp(now())}-${randomUUID().slice(0, 8)}`;
  const stagedData = join(dirname(dataDir), `.${basename(dataDir)}.rollback-${tag}`);
  const stagedMail = hasMailParts && mailArchiveDir
    ? join(dirname(mailArchiveDir), `.${basename(mailArchiveDir)}.rollback-${tag}`)
    : undefined;
  let movedData = false;
  let movedMail = false;
  let report: RestoreReport;
  let verifiedRestoredFiles: number;

  try {
    if (existsSync(dataDir)) {
      await moveDirectory(dataDir, stagedData);
      movedData = true;
    }
    if (stagedMail && mailArchiveDir && existsSync(mailArchiveDir)) {
      await moveDirectory(mailArchiveDir, stagedMail);
      movedMail = true;
    }
    if (databaseKind === "postgres") {
      await clearPostgresDatabase(config.databaseUrl!);
    }
    if (objects && objectParts.length > 0) {
      const areasInSet = new Set(objectParts.map((part) => part.path.split("/")[1]!));
      for (const areaName of areasInSet) {
        const store = objects.areas[areaName]!;
        for await (const { key: objectKey } of store.list()) await store.remove(objectKey);
      }
    }

    report = await restore({
      from: backupPath,
      ...(passphrase ? { passphrase } : {}),
      target: { database: databaseKind, directory: dataDir, ...(config.databaseUrl ? { url: config.databaseUrl } : {}) },
      ...(restoredKey ? { secretKey: restoredKey } : {}),
      ...(journal ? { journal } : {}),
      ...(mailArchiveDir && hasMailParts ? { mailArchiveDir } : {}),
      ...(objects ? {
        objects: (area: string) => {
          const store = objects.areas[area];
          if (!store) throw new Error(`The backup set holds objects of an unknown area: ${area}.`);
          return store;
        },
      } : {}),
      now,
      progress: options.progress,
    });

    if (!check.encrypted && preservedSecretText && !config.secretKey && !existsSync(join(dataDir, "secret.key"))) {
      await writeFile(join(dataDir, "secret.key"), preservedSecretText, { mode: 0o600, flag: "wx" });
    }

    options.progress?.("Verifying restored file checksums and database health");
    verifiedRestoredFiles = await verifyRestoredFiles(backupPath, dataDir, hasMailParts ? mailArchiveDir : undefined, passphrase);
    await verifyDatabaseHealth(databaseKind, dataDir, config.databaseUrl, report.id);
  } catch (error) {
    // Attempt to restore staged original directories; preserve any staging dir that could not be restored!
    const preservedNotes: string[] = [];
    if (movedData && existsSync(stagedData)) {
      try {
        await rm(dataDir, { recursive: true, force: true });
        await moveDirectory(stagedData, dataDir);
      } catch {
        preservedNotes.push(`Original data preserved at ${stagedData}`);
      }
    }
    if (movedMail && stagedMail && mailArchiveDir && existsSync(stagedMail)) {
      try {
        await rm(mailArchiveDir, { recursive: true, force: true });
        await moveDirectory(stagedMail, mailArchiveDir);
      } catch {
        preservedNotes.push(`Original mail archive preserved at ${stagedMail}`);
      }
    }
    const baseMessage = error instanceof Error ? error.message : String(error);
    const fullMessage = preservedNotes.length ? `${baseMessage} (${preservedNotes.join("; ")})` : baseMessage;
    if (existingState) {
      await writeUpgradeState(backupRoot, {
        ...existingState,
        status: "rollback_failed",
        updatedAt: now(),
        rollbackReason: `${options.reason ?? "Rollback"}: ${fullMessage}`,
      }).catch(() => undefined);
    }
    if (preservedNotes.length) throw new CliError(fullMessage, exitCodes.failed);
    throw error;
  } finally {
    await objects?.close();
  }

  // --- Commit rollback: restored files and database are verified; remove staging dirs & persist state ---
  if (movedData) await rm(stagedData, { recursive: true, force: true }).catch(() => undefined);
  if (movedMail && stagedMail) await rm(stagedMail, { recursive: true, force: true }).catch(() => undefined);

  const completedAt = now();
  const baseState: UpgradeStateManifest = {
    format: UPGRADE_STATE_FORMAT,
    version: 1,
    id: existingState?.id ?? randomUUID(),
    status: "rolled_back",
    dataDir,
    database: databaseKind,
    ...(mailArchiveDir ? { mailArchiveDir } : {}),
    preUpgradeVersion: existingState?.preUpgradeVersion ?? "unknown",
    targetVersion: existingState?.targetVersion ?? await currentPackageVersion(),
    backupPath,
    backupId: manifest.id,
    backupEncrypted: check.encrypted,
    backupParts: check.parts,
    backupBytes: check.bytes,
    startedAt: existingState?.startedAt ?? completedAt,
    updatedAt: completedAt,
    rolledBackAt: completedAt,
    rollbackReason: options.reason ?? "Manual rollback requested",
    rollback: {
      restoreId: report.id,
      restoreState: report.state,
      verifiedParts: check.parts,
      verifiedRestoredFiles,
    },
  };
  await writeUpgradeState(backupRoot, baseState);

  // Run optional post-rollback HTTP health probe AFTER commit without reverting verified restored state.
  const healthCheck = await runHealthCheck({
    healthUrl: options.healthUrl,
    healthCheck: options.healthCheck,
    fetch: options.fetch,
    now,
  });
  if (healthCheck) {
    await writeUpgradeState(backupRoot, {
      ...baseState,
      updatedAt: now(),
      healthCheck,
      rollback: { ...baseState.rollback!, healthCheck },
    });
    if (!healthCheck.ok) {
      throw new CliError(
        `Rollback restored and verified checkpoint ${backupPath} (restore id ${report.id}), but post-rollback health probe failed: ${healthCheck.detail}`,
        exitCodes.failed,
      );
    }
  }

  return {
    ok: true,
    backupPath,
    backupId: manifest.id,
    restoreId: report.id,
    restoreState: report.state,
    verifiedParts: check.parts,
    verifiedRestoredFiles,
    ...(healthCheck ? { healthCheck } : {}),
  };
}

/**
 * Full safe single-machine upgrade lifecycle (BP44; BKP-003):
 * 1. Pre-upgrade readiness checks
 * 2. Online pre-upgrade backup checkpoint + SHA-256 / decryption verification
 * 3. Upgrade state manifest persisted atomically
 * 4. Apply upgrade step + database migrations
 * 5. Post-upgrade health verification
 * 6. Automatic rollback to verified checkpoint on any failure in steps 4-5
 */
export async function runSafeUpgrade(options: SafeUpgradeOptions): Promise<SafeUpgradeResult> {
  const now = options.now ?? Date.now;
  const dataDir = resolve(options.dataDir);
  const backupRoot = resolve(options.backupRoot ?? defaultUpgradeBackupRoot(dataDir));
  assertBackupRootOutsideData(dataDir, backupRoot);
  if (options.healthUrl) validateHealthUrl(options.healthUrl);
  const stateFile = join(backupRoot, UPGRADE_STATE_FILE);

  const readiness = await checkUpgradeReadiness(dataDir, options.env);
  if (!readiness.ok) {
    return {
      ok: false,
      ...(options.dryRun ? { dryRun: true } : {}),
      status: "blocked",
      dataDir,
      backupRoot,
      stateFile,
      checks: readiness.checks,
      error: "Pre-upgrade readiness checks failed.",
    };
  }

  const config = readDeploymentSettings({ ...options.env, WORKSPACE_DATA: dataDir } as NodeJS.ProcessEnv);
  const databaseKind = config.database as DatabaseKind;
  const mailArchiveDir = options.mailArchiveDir ? resolve(options.mailArchiveDir) : config.mailBackupDir;
  const previousState = await readUpgradeState(backupRoot);
  const detectedVersion = await currentPackageVersion();
  const preUpgradeVersion = options.fromVersion
    ?? (previousState?.status === "completed" ? previousState.targetVersion : previousState?.preUpgradeVersion)
    ?? detectedVersion;
  const targetVersion = options.toVersion ?? detectedVersion;

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      status: "planned",
      dataDir,
      backupRoot,
      stateFile,
      checks: readiness.checks,
    };
  }

  const passphrase = options.passphrase ?? await readKeyFile(options.keyFile);
  const id = randomUUID();
  const startedAt = now();
  const backupPath = join(backupRoot, `pre-upgrade-${stamp(startedAt)}-${id.slice(0, 8)}`);

  options.progress?.(`Capturing pre-upgrade backup checkpoint at ${backupPath}`);
  const journal = journalOf(config);
  const objects = objectAreas(config);
  let manifest;
  try {
    const written = journal && createJournal({ target: journal.target, key: journal.key() });
    manifest = await backUp({
      config,
      to: backupPath,
      ...(passphrase ? { passphrase } : {}),
      ...(mailArchiveDir ? { mailArchiveDir } : {}),
      ...(objects ? { objects: Object.entries(objects.areas).map(([area, store]) => ({ area, store })) } : {}),
      ...(journal && written ? { journal: { target: journal.target.where, last: written.last } } : {}),
      now,
      progress: options.progress,
    });
  } finally {
    await objects?.close();
  }

  options.progress?.("Verifying pre-upgrade backup checkpoint");
  const verified = await verifySet(backupPath, passphrase);
  if (!verified.ok || (verified.encrypted && !verified.opened)) {
    throw new CliError(`Pre-upgrade backup checkpoint verification failed: ${verified.problems.join(" ")}`, exitCodes.failed);
  }

  let state: UpgradeStateManifest = {
    format: UPGRADE_STATE_FORMAT,
    version: 1,
    id,
    status: "checkpointed",
    dataDir,
    database: databaseKind,
    ...(mailArchiveDir ? { mailArchiveDir } : {}),
    preUpgradeVersion,
    targetVersion,
    backupPath,
    backupId: manifest.id,
    backupEncrypted: verified.encrypted,
    backupParts: verified.parts,
    backupBytes: verified.bytes,
    startedAt,
    updatedAt: now(),
  };
  await writeUpgradeState(backupRoot, state);

  try {
    state = { ...state, status: "in_progress", updatedAt: now() };
    await writeUpgradeState(backupRoot, state);

    if (options.applyStep) {
      options.progress?.("Applying upgrade step");
      await options.applyStep();
    } else if (options.applyCommand) {
      options.progress?.("Running upgrade apply command");
      await runShellCommand(options.applyCommand, {
        ...process.env,
        ...options.env,
        WORKSPACE_DATA: dataDir,
        WORKSPACE_PRE_UPGRADE_VERSION: preUpgradeVersion,
        WORKSPACE_TARGET_VERSION: targetVersion,
        WORKSPACE_UPGRADE_BACKUP: backupPath,
      });
    }

    // Verify migrations and schema health on the upgraded database.
    options.progress?.("Running post-upgrade database migration and health checks");
    await verifyDatabaseHealth(databaseKind, dataDir, config.databaseUrl);

    const healthCheck = await runHealthCheck({
      healthUrl: options.healthUrl,
      healthCheck: options.healthCheck,
      fetch: options.fetch,
      now,
    });
    if (healthCheck && !healthCheck.ok) {
      throw new Error(`Post-upgrade health check failed: ${healthCheck.detail}`);
    }

    const finishedAt = now();
    state = {
      ...state,
      status: "completed",
      updatedAt: finishedAt,
      completedAt: finishedAt,
      ...(healthCheck ? { healthCheck } : {}),
    };
    await writeUpgradeState(backupRoot, state);
    return {
      ok: true,
      status: "completed",
      dataDir,
      backupRoot,
      stateFile,
      checks: readiness.checks,
      state,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    options.progress?.(`Upgrade failed (${reason}); starting automatic rollback to ${backupPath}`);
    try {
      const rollback = await rollbackUpgrade({
        dataDir,
        env: options.env,
        backupRoot,
        fromBackup: backupPath,
        ...(passphrase ? { passphrase } : {}),
        ...(mailArchiveDir ? { mailArchiveDir } : {}),
        ...(options.journalPath ? { journalPath: options.journalPath } : {}),
        reason: `Automatic rollback after upgrade failure: ${reason}`,
        automatic: true,
        fetch: options.fetch,
        now,
        progress: options.progress,
      });
      const finalState = await readUpgradeState(backupRoot);
      return {
        ok: false,
        status: "rolled_back",
        dataDir,
        backupRoot,
        stateFile,
        checks: readiness.checks,
        ...(finalState ? { state: finalState } : {}),
        error: reason,
        rollback,
      };
    } catch (rollbackError) {
      const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      const finalState = await readUpgradeState(backupRoot);
      return {
        ok: false,
        status: "rollback_failed",
        dataDir,
        backupRoot,
        stateFile,
        checks: readiness.checks,
        ...(finalState ? { state: finalState } : {}),
        error: `${reason}; automatic rollback also failed: ${rollbackMessage}`,
        rollback: {
          ok: false,
          backupPath,
          backupId: manifest.id,
          verifiedParts: verified.parts,
          verifiedRestoredFiles: 0,
          error: rollbackMessage,
        },
      };
    }
  }
}

/** CLI handler for `open-workspace upgrade` (apply, `--rollback`, `--dry-run`, `status`). */
export async function executeUpgradeCommand(options: {
  sub?: string;
  rollback: boolean;
  dryRun: boolean;
  data: string;
  backupDir?: string;
  fromBackup?: string;
  keyFile?: string;
  secretKeyFile?: string;
  mailDir?: string;
  journalPath?: string;
  fromVersion?: string;
  toVersion?: string;
  applyCommand?: string;
  healthUrl?: string;
  json: boolean;
  terminal: Terminal;
  env: Record<string, string | undefined>;
}): Promise<number> {
  const at = (path: string) => resolve(options.terminal.cwd ?? ".", path);
  const backupRoot = options.backupDir ? at(options.backupDir) : defaultUpgradeBackupRoot(options.data);
  assertBackupRootOutsideData(options.data, backupRoot);
  if (options.healthUrl) validateHealthUrl(options.healthUrl);

  if (options.sub === "status") {
    const state = await readUpgradeState(backupRoot);
    if (options.json) {
      options.terminal.out(JSON.stringify({ dataDir: options.data, backupRoot, state: state ?? null }, null, 2));
    } else if (!state) {
      options.terminal.out(`No upgrade history found in ${backupRoot}.`);
    } else {
      options.terminal.out(`Upgrade ${state.id}: ${state.status}`);
      options.terminal.out(`  Version: ${state.preUpgradeVersion} -> ${state.targetVersion}`);
      options.terminal.out(`  Backup:  ${state.backupPath} (${state.backupParts} parts${state.backupEncrypted ? ", encrypted" : ""})`);
      if (state.rollbackReason) options.terminal.out(`  Reason:  ${state.rollbackReason}`);
    }
    return exitCodes.ok;
  }

  if (options.rollback) {
    const result = await rollbackUpgrade({
      dataDir: options.data,
      env: options.env,
      backupRoot,
      ...(options.fromBackup ? { fromBackup: at(options.fromBackup) } : {}),
      ...(options.keyFile ? { keyFile: at(options.keyFile) } : {}),
      ...(options.secretKeyFile ? { secretKeyFile: at(options.secretKeyFile) } : {}),
      ...(options.mailDir ? { mailArchiveDir: at(options.mailDir) } : {}),
      ...(options.journalPath ? { journalPath: at(options.journalPath) } : {}),
      ...(options.healthUrl ? { healthUrl: options.healthUrl } : {}),
      fetch: options.terminal.fetch,
      now: options.terminal.now,
      progress: (line) => options.terminal.err(line),
    });
    if (options.json) {
      options.terminal.out(JSON.stringify(result, null, 2));
    } else {
      options.terminal.out(`Rolled back ${options.data} from verified checkpoint ${result.backupPath}.`);
      options.terminal.out(`  Verified backup parts: ${result.verifiedParts}; restored files verified: ${result.verifiedRestoredFiles}`);
      if (result.restoreId) options.terminal.out(`  Restored and held: release with open-workspace workspace restore release --id ${result.restoreId}`);
    }
    return exitCodes.ok;
  }

  const result = await runSafeUpgrade({
    dataDir: options.data,
    env: options.env,
    backupRoot,
    ...(options.keyFile ? { keyFile: at(options.keyFile) } : {}),
    ...(options.mailDir ? { mailArchiveDir: at(options.mailDir) } : {}),
    ...(options.journalPath ? { journalPath: at(options.journalPath) } : {}),
    ...(options.fromVersion ? { fromVersion: options.fromVersion } : {}),
    ...(options.toVersion ? { toVersion: options.toVersion } : {}),
    ...(options.applyCommand ? { applyCommand: options.applyCommand } : {}),
    ...(options.healthUrl ? { healthUrl: options.healthUrl } : {}),
    dryRun: options.dryRun,
    fetch: options.terminal.fetch,
    now: options.terminal.now,
    progress: (line) => options.terminal.err(line),
  });

  if (options.json) {
    options.terminal.out(JSON.stringify(result, null, 2));
  } else if (result.status === "blocked") {
    options.terminal.out(`Upgrade blocked for ${result.dataDir}:`);
    for (const item of result.checks ?? []) options.terminal.out(`  [${item.status}] ${item.name}: ${item.message}`);
  } else if (result.dryRun) {
    options.terminal.out(`Upgrade dry run for ${result.dataDir}: ready`);
    options.terminal.out(`  Checkpoint root: ${result.backupRoot}`);
    options.terminal.out(`  State manifest:  ${result.stateFile}`);
  } else if (result.ok && result.state) {
    options.terminal.out(`Upgrade completed (${result.state.preUpgradeVersion} -> ${result.state.targetVersion}).`);
    options.terminal.out(`  Pre-upgrade backup: ${result.state.backupPath}`);
    options.terminal.out(`  State manifest:     ${result.stateFile}`);
  } else if (result.status === "rolled_back") {
    options.terminal.err(`Upgrade failed: ${result.error}`);
    options.terminal.out(`Automatic rollback succeeded from ${result.rollback?.backupPath}.`);
    if (result.rollback?.restoreId) {
      options.terminal.out(`  Restored and held: release with open-workspace workspace restore release --id ${result.rollback.restoreId}`);
    }
  } else {
    options.terminal.err(`Upgrade failed: ${result.error}`);
  }

  if (result.status === "blocked") return exitCodes.precondition_failed;
  return result.ok ? exitCodes.ok : exitCodes.failed;
}
