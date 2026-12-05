import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RestoreReport } from "@open-workspace/core/operations";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { backUp, clearPostgresDatabase, restore } from "@open-workspace/database/operations";
import { openSet, readManifest, readPart, verifySet, type BackupPart } from "@open-workspace/server-core/operations/backup";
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
  fetch?: typeof fetch;
  now?: () => number;
  progress?: (line: string) => void;
}

function stamp(now: number) {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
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
  const rootPkg = fileURLToPath(new URL("../../../package.json", import.meta.url));
  try {
    const parsed = JSON.parse(await readFile(rootPkg, "utf8")) as { version?: string };
    return parsed.version?.trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export async function readUpgradeState(backupRoot: string): Promise<UpgradeStateManifest | undefined> {
  const file = join(resolve(backupRoot), UPGRADE_STATE_FILE);
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as UpgradeStateManifest;
    if (parsed.format !== UPGRADE_STATE_FORMAT || parsed.version !== 1) return undefined;
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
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
      await checkPart(part, join(dataDir, part.path.slice("data/".length)));
    } else if (part.role === "mail") {
      const relativeMail = part.path.startsWith("mail-archive/") ? part.path.slice("mail-archive/".length) : part.path;
      const base = mailArchiveDir ? resolve(mailArchiveDir) : join(dataDir, "restored", "mail-archive");
      await checkPart(part, join(base, relativeMail));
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
    const checkedAt = options.now();
    const doFetch = options.fetch ?? globalThis.fetch;
    try {
      const response = await doFetch(options.healthUrl, { method: "GET" });
      if (!response.ok) {
        return { ok: false, url: options.healthUrl, detail: `Health endpoint returned HTTP ${response.status}.`, checkedAt };
      }
      return { ok: true, url: options.healthUrl, detail: `Health endpoint returned HTTP ${response.status}.`, checkedAt };
    } catch (error) {
      return { ok: false, url: options.healthUrl, detail: error instanceof Error ? error.message : String(error), checkedAt };
    }
  }
  return undefined;
}

function runShellCommand(command: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(command, { shell: true, env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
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
): Promise<{ lines: string[]; source: string } | undefined> {
  if (journalPath) {
    const resolved = resolve(journalPath);
    return { lines: await readJournalExport(resolved), source: resolved };
  }
  if (!config.journal) return undefined;
  const own = journalOf(config);
  if (!own?.target.read) return undefined;
  return { lines: await own.target.read(), source: own.target.where };
}

/**
 * Restores the last verified pre-upgrade backup checkpoint (or an explicit `--from` backup set),
 * verifying backup integrity before modifying live state and verifying restored files and DB health afterwards.
 */
export async function rollbackUpgrade(options: RollbackUpgradeOptions): Promise<UpgradeRollbackResult> {
  const now = options.now ?? Date.now;
  const dataDir = resolve(options.dataDir);
  const backupRoot = resolve(options.backupRoot ?? defaultUpgradeBackupRoot(dataDir));
  assertBackupRootOutsideData(dataDir, backupRoot);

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

  const config = readDeploymentSettings({ ...options.env, WORKSPACE_DATA: dataDir } as NodeJS.ProcessEnv);
  const databaseKind = config.database as DatabaseKind;
  const mailArchiveDir = options.mailArchiveDir ? resolve(options.mailArchiveDir) : (existingState?.mailArchiveDir ?? config.mailBackupDir);

  // Preserve the existing unencrypted deployment secret.key before moving dataDir aside.
  let preservedSecretText: string | undefined;
  let restoredKey: Buffer | undefined;
  const givenSecret = options.secretKeyFile ? await readKeyFile(options.secretKeyFile) : config.secretKey;
  if (givenSecret) {
    restoredKey = Buffer.from(givenSecret, "base64");
    if (restoredKey.length !== 32) throw new CliError("The secret key is 32 bytes in base64.", exitCodes.invalid_input);
  } else if (!check.encrypted && existsSync(join(dataDir, "secret.key"))) {
    preservedSecretText = (await readFile(join(dataDir, "secret.key"), "utf8")).trim();
    restoredKey = Buffer.from(preservedSecretText, "base64");
  }

  const journal = await readJournalForRestore(config, options.journalPath);
  const manifest = await readManifest(backupPath);
  const hasMailParts = manifest.parts.some((part) => part.role === "mail");
  const objects = objectAreas(config);

  const failedStaging = join(backupRoot, `.rollback-staging-${stamp(now())}-${randomUUID().slice(0, 8)}`);
  const stagedData = join(failedStaging, "data");
  const stagedMail = join(failedStaging, "mail-archive");
  let movedData = false;
  let movedMail = false;

  await mkdir(failedStaging, { recursive: true, mode: 0o700 });
  try {
    if (existsSync(dataDir)) {
      await rename(dataDir, stagedData);
      movedData = true;
    }
    if (hasMailParts && mailArchiveDir && existsSync(mailArchiveDir)) {
      await rename(mailArchiveDir, stagedMail);
      movedMail = true;
    }
    if (databaseKind === "postgres") {
      if (!config.databaseUrl) throw new Error("PostgreSQL rollback requires WORKSPACE_DATABASE_URL.");
      await clearPostgresDatabase(config.databaseUrl);
    }
    if (objects) {
      // Remove post-checkpoint objects in backed-up areas so rollback matches the checkpoint cleanly.
      const areasInSet = new Set(manifest.parts.filter((part) => part.path.startsWith("objects/")).map((part) => part.path.split("/")[1]!));
      for (const areaName of areasInSet) {
        const store = objects.areas[areaName];
        if (!store) continue;
        for await (const { key } of store.list()) await store.remove(key);
      }
    }

    const report = await restore({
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
    const verifiedRestoredFiles = await verifyRestoredFiles(backupPath, dataDir, hasMailParts ? mailArchiveDir : undefined, passphrase);
    await verifyDatabaseHealth(databaseKind, dataDir, config.databaseUrl, report.id);
    const healthCheck = await runHealthCheck({
      healthUrl: options.healthUrl,
      healthCheck: options.healthCheck,
      fetch: options.fetch,
      now,
    });
    if (healthCheck && !healthCheck.ok) {
      throw new Error(`Post-rollback health check failed: ${healthCheck.detail}`);
    }

    await rm(failedStaging, { recursive: true, force: true });

    const completedAt = now();
    const updatedState: UpgradeStateManifest = {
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
      ...(healthCheck ? { healthCheck } : {}),
      rollback: {
        restoreId: report.id,
        restoreState: report.state,
        verifiedParts: check.parts,
        verifiedRestoredFiles,
        ...(healthCheck ? { healthCheck } : {}),
      },
    };
    await writeUpgradeState(backupRoot, updatedState);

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
  } catch (error) {
    // Restore staged directories if rollback failed before completing so live files are not stranded.
    if (movedData && existsSync(stagedData)) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
      await rename(stagedData, dataDir).catch(() => undefined);
    }
    if (movedMail && mailArchiveDir && existsSync(stagedMail)) {
      await rm(mailArchiveDir, { recursive: true, force: true }).catch(() => undefined);
      await rename(stagedMail, mailArchiveDir).catch(() => undefined);
    }
    await rm(failedStaging, { recursive: true, force: true }).catch(() => undefined);
    if (existingState) {
      await writeUpgradeState(backupRoot, {
        ...existingState,
        status: "rollback_failed",
        updatedAt: now(),
        rollbackReason: `${options.reason ?? "Rollback"}: ${error instanceof Error ? error.message : String(error)}`,
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    await objects?.close();
  }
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
