import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { exitCodes, main, type Terminal } from "./cli.ts";
import { readUpgradeState, runSafeUpgrade, UPGRADE_STATE_FILE } from "./upgrade.ts";

/*
 * Safe single-machine upgrade with verified pre-upgrade checkpoints, state manifests,
 * manual `--rollback`, and automatic rollback on failure (BP44; BKP-003, BKP-AT-02).
 */

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function temporary(context: TestContext, name: string) {
  const directory = mkdtempSync(join(tmpdir(), `workspace-cli-upgrade-${name}-`));
  context.after(() => removeTestDirectory(directory));
  return directory;
}

function terminal(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const shell: Terminal = {
    fetch: globalThis.fetch,
    configDirectory: cwd,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: async () => {},
    now: Date.now,
    cwd,
  };
  return { shell, out, err };
}

async function healthServer(context: TestContext, statusCode: number) {
  const server = createServer((_request, response) => {
    response.writeHead(statusCode, { "content-type": "application/json" }).end(JSON.stringify({ ready: statusCode === 200 }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/workspace-api/health/ready`;
}

async function dumpable(url: string) {
  try {
    const tool = Number(/(\d+)/.exec(execFileSync("pg_dump", ["--version"], { encoding: "utf8" }).replace(/^\D+/, ""))?.[1]);
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    const version = Number((await client.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10_000;
    await client.end();
    return tool >= Math.floor(version);
  } catch {
    return false;
  }
}

let pgServer: TestPostgres | undefined;
before(async () => {
  pgServer = await startTestPostgres();
});
after(async () => {
  await pgServer?.stop();
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BKP-AT-02 (${engine}): upgrade creates verified checkpoint, rolls back automatically on failure, and supports manual --rollback`, async (context) => {
    const work = temporary(context, engine);
    const dataDir = join(work, "data");
    const mailDir = join(work, "mail-archive");
    const backupRoot = join(work, "upgrades");
    mkdirSync(join(dataDir, "blobs"), { recursive: true });
    mkdirSync(join(mailDir, "attachments"), { recursive: true });

    const dbUrl = engine === "postgres" ? await pgServer!.database() : undefined;
    if (engine === "postgres" && !await dumpable(dbUrl!)) {
      context.skip("pg_dump of the server's version or newer is not installed here");
      return;
    }

    const secret = randomBytes(32).toString("base64");
    const passphrase = "bp44-upgrade-passphrase-never-logged";
    const keyFile = join(work, "backup.key");
    writeFileSync(keyFile, `${passphrase}\n`, { mode: 0o600 });

    const env: Record<string, string> = {
      WORKSPACE_DATA: dataDir,
      WORKSPACE_DATABASE: engine,
      ...(dbUrl ? { WORKSPACE_DATABASE_URL: dbUrl } : {}),
      WORKSPACE_SECRET_KEY: secret,
      WORKSPACE_MAIL_BACKUP_DIR: mailDir,
    };

    // Seed initial database, Drive blob, and external mail archive attachment.
    const db = await openWorkspaceDatabase(engine, { directory: dataDir, ...(dbUrl ? { url: dbUrl } : {}) });
    const now = Date.now();
    await db.accounts.putUser({ id: "ada", name: "Ada", email: "ada@example.com" }, now, true);
    await db.organization.putMember("default", "ada", "owner", "active", "test", now);
    await db.close();

    const originalBlob = Buffer.from("quarterly-plan-v1-bytes");
    const originalAttachment = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]);
    writeFileSync(join(dataDir, "blobs", "plan-1"), originalBlob);
    writeFileSync(join(mailDir, "attachments", "receipt.bin"), originalAttachment);

    // 1. Dry-run plans without modifying disk or writing a state manifest.
    const dryRun = terminal(work);
    assert.equal(await main(["upgrade", "--dry-run", "--data", dataDir, "--backup-dir", backupRoot, "--json"], dryRun.shell, env), exitCodes.ok, dryRun.err.join("\n"));
    const dryJson = JSON.parse(dryRun.out.join("\n")) as { ok: boolean; dryRun: boolean; status: string };
    assert.deepEqual([dryJson.ok, dryJson.dryRun, dryJson.status], [true, true, "planned"]);
    assert.equal(existsSync(join(backupRoot, UPGRADE_STATE_FILE)), false);

    // 2. Successful upgrade captures verified checkpoint, persists state manifest, and checks health endpoint.
    const healthyUrl = await healthServer(context, 200);
    const okUpgrade = terminal(work);
    assert.equal(
      await main([
        "upgrade", "--data", dataDir, "--backup-dir", backupRoot, "--key-file", keyFile,
        "--from-version", "1.0.0", "--to-version", "1.1.0", "--health-url", healthyUrl, "--json",
      ], okUpgrade.shell, env),
      exitCodes.ok,
      okUpgrade.err.join("\n"),
    );
    const okResult = JSON.parse(okUpgrade.out.join("\n")) as { ok: boolean; status: string; state: { preUpgradeVersion: string; targetVersion: string; backupPath: string; backupEncrypted: boolean } };
    assert.equal(okResult.ok, true);
    assert.equal(okResult.status, "completed");
    assert.deepEqual([okResult.state.preUpgradeVersion, okResult.state.targetVersion, okResult.state.backupEncrypted], ["1.0.0", "1.1.0", true]);

    // Never leak passphrase or secret key in CLI output or state manifest.
    const stateText = readFileSync(join(backupRoot, UPGRADE_STATE_FILE), "utf8");
    const combinedLogs = [...okUpgrade.out, ...okUpgrade.err, stateText].join("\n");
    assert.equal(combinedLogs.includes(passphrase), false);
    assert.equal(combinedLogs.includes(secret), false);

    // `upgrade status` reports the completed upgrade.
    const statusRun = terminal(work);
    assert.equal(await main(["upgrade", "status", "--data", dataDir, "--backup-dir", backupRoot, "--json"], statusRun.shell, env), exitCodes.ok);
    assert.equal(JSON.parse(statusRun.out.join("\n")).state.status, "completed");

    // 3. Simulated post-upgrade mutation + failed health check -> automatic rollback restores intact state!
    const unhealthyUrl = await healthServer(context, 503);
    const failedResult = await runSafeUpgrade({
      dataDir,
      env,
      backupRoot,
      keyFile,
      fromVersion: "1.1.0",
      toVersion: "1.2.0",
      healthUrl: unhealthyUrl,
      applyStep: async () => {
        // Mutate database, blob, and mail archive before health check fails.
        const mut = await openWorkspaceDatabase(engine, { directory: dataDir, ...(dbUrl ? { url: dbUrl } : {}) });
        await mut.accounts.putUser({ id: "corrupt-user", name: "Corrupt", email: "corrupt@example.com" }, Date.now(), true);
        await mut.close();
        writeFileSync(join(dataDir, "blobs", "plan-1"), "CORRUPTED-BY-FAILED-UPGRADE");
        writeFileSync(join(mailDir, "attachments", "receipt.bin"), "CORRUPTED-MAIL");
      },
    });
    assert.equal(failedResult.ok, false);
    assert.equal(failedResult.status, "rolled_back", failedResult.error);
    assert.equal(failedResult.rollback?.ok, true);
    assert.ok((failedResult.rollback?.verifiedRestoredFiles ?? 0) >= 2);
    assert.equal(sha256(readFileSync(join(dataDir, "blobs", "plan-1"))), sha256(originalBlob));
    assert.equal(sha256(readFileSync(join(mailDir, "attachments", "receipt.bin"))), sha256(originalAttachment));
    const afterAuto = await openWorkspaceDatabase(engine, { directory: dataDir, ...(dbUrl ? { url: dbUrl } : {}) });
    try {
      assert.equal(await afterAuto.accounts.hasUser("ada"), true);
      assert.equal(await afterAuto.accounts.hasUser("corrupt-user"), false);
    } finally {
      await afterAuto.close();
    }

    // 4. Manual `open-workspace upgrade --rollback` restores the last verified checkpoint on demand.
    writeFileSync(join(dataDir, "blobs", "plan-1"), "DRIFTED-AFTER-UPGRADE");
    writeFileSync(join(mailDir, "attachments", "receipt.bin"), "DRIFTED-MAIL");
    const manualRollback = terminal(work);
    assert.equal(
      await main([
        "upgrade", "--rollback", "--data", dataDir, "--backup-dir", backupRoot,
        "--key-file", keyFile, "--health-url", healthyUrl, "--json",
      ], manualRollback.shell, env),
      exitCodes.ok,
      manualRollback.err.join("\n"),
    );
    const manualJson = JSON.parse(manualRollback.out.join("\n")) as { ok: boolean; verifiedRestoredFiles: number; healthCheck?: { ok: boolean } };
    assert.equal(manualJson.ok, true);
    assert.ok(manualJson.verifiedRestoredFiles >= 2);
    assert.equal(manualJson.healthCheck?.ok, true);
    assert.equal(sha256(readFileSync(join(dataDir, "blobs", "plan-1"))), sha256(originalBlob));
    assert.equal(sha256(readFileSync(join(mailDir, "attachments", "receipt.bin"))), sha256(originalAttachment));
    assert.equal((await readUpgradeState(backupRoot))?.status, "rolled_back");
  });
}

test("BKP-AT-02: rollback refuses a tampered checkpoint without destroying current data, and --backup-dir inside data is rejected", async (context) => {
  const work = temporary(context, "tampered");
  const dataDir = join(work, "data");
  const backupRoot = join(work, "upgrades");
  mkdirSync(join(dataDir, "blobs"), { recursive: true });
  const db = await openWorkspaceDatabase("sqlite", { directory: dataDir });
  await db.accounts.putUser({ id: "ada", name: "Ada", email: "ada@example.com" }, Date.now(), true);
  await db.close();
  writeFileSync(join(dataDir, "blobs", "keep"), "live-bytes");

  const env = { WORKSPACE_DATA: dataDir, WORKSPACE_DATABASE: "sqlite", WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64") };

  // --backup-dir inside dataDir must be rejected.
  const nested = terminal(work);
  assert.equal(await main(["upgrade", "--data", dataDir, "--backup-dir", join(dataDir, "nested")], nested.shell, env), exitCodes.usage);

  // Take a valid unencrypted checkpoint via upgrade.
  const upgraded = terminal(work);
  assert.equal(await main(["upgrade", "--data", dataDir, "--backup-dir", backupRoot, "--json"], upgraded.shell, env), exitCodes.ok, upgraded.err.join("\n"));
  const state = await readUpgradeState(backupRoot);
  assert.ok(state?.backupPath);

  // Tamper with a backed-up file in the checkpoint.
  writeFileSync(join(state.backupPath, "data", "blobs", "keep"), "tampered-backup-bytes");

  // Manual rollback must fail verification AND leave live data untouched.
  const badRollback = terminal(work);
  assert.equal(await main(["upgrade", "--rollback", "--data", dataDir, "--backup-dir", backupRoot], badRollback.shell, env), exitCodes.failed);
  assert.match(badRollback.err.join("\n"), /failed verification/);
  assert.equal(readFileSync(join(dataDir, "blobs", "keep"), "utf8"), "live-bytes");
});

test("BKP-AT-02: flag conflicts, health-url validation, >64KB stdout apply command, post-rollback health failure preservation, syslog refusal, and corrupt state", async (context) => {
  const work = temporary(context, "hardening");
  const dataDir = join(work, "data");
  const backupRoot = join(work, "upgrades");
  mkdirSync(join(dataDir, "blobs"), { recursive: true });
  const db = await openWorkspaceDatabase("sqlite", { directory: dataDir });
  await db.accounts.putUser({ id: "ada", name: "Ada", email: "ada@example.com" }, Date.now(), true);
  await db.close();
  writeFileSync(join(dataDir, "blobs", "doc-1"), "original-bytes");
  const env = { WORKSPACE_DATA: dataDir, WORKSPACE_DATABASE: "sqlite", WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64") };

  // `upgrade --help` works cleanly.
  const help = terminal(work);
  assert.equal(await main(["upgrade", "--help"], help.shell, env), exitCodes.ok);
  assert.match(help.out.join("\n"), /--rollback/);

  // Conflicting flags are refused with usage exit code without modifying anything.
  for (const args of [
    ["upgrade", "--rollback", "--dry-run", "--data", dataDir, "--backup-dir", backupRoot],
    ["upgrade", "--rollback", "--apply-command", "true", "--data", dataDir, "--backup-dir", backupRoot],
    ["upgrade", "--rollback", "--to-version", "2.0.0", "--data", dataDir, "--backup-dir", backupRoot],
    ["upgrade", "status", "--rollback", "--data", dataDir, "--backup-dir", backupRoot],
    ["upgrade", "status", "--dry-run", "--data", dataDir, "--backup-dir", backupRoot],
    ["upgrade", "status", "--health-url", "http://127.0.0.1/health", "--data", dataDir, "--backup-dir", backupRoot],
    ["upgrade", "--check", "--rollback", "--data", dataDir],
    ["upgrade", "--data", dataDir, "--health-url", "file:///etc/passwd"],
    ["upgrade", "--data", dataDir, "--health-url", "http://user:pass@127.0.0.1:3010/health"],
  ]) {
    const run = terminal(work);
    assert.equal(await main(args, run.shell, env), exitCodes.usage, `Expected usage error for ${args.join(" ")}`);
  }

  // `--apply-command` writing >128 KB to stdout must not deadlock on a full pipe buffer.
  const noisyScript = join(work, "noisy-apply.mjs");
  writeFileSync(noisyScript, "process.stdout.write('x'.repeat(200_000));\n");
  const noisy = terminal(work);
  assert.equal(
    await main(["upgrade", "--data", dataDir, "--backup-dir", backupRoot, "--apply-command", `"${process.execPath}" "${noisyScript}"`, "--json"], noisy.shell, env),
    exitCodes.ok,
    noisy.err.join("\n"),
  );
  assert.equal(JSON.parse(noisy.out.join("\n")).status, "completed");

  // Manual rollback refuses write-only syslog:// journal without --journal BEFORE touching live files.
  writeFileSync(join(dataDir, "blobs", "doc-1"), "mutated-before-syslog-check");
  const syslogRollback = terminal(work);
  assert.equal(
    await main(["upgrade", "--rollback", "--data", dataDir, "--backup-dir", backupRoot], syslogRollback.shell, { ...env, WORKSPACE_JOURNAL: "syslog://127.0.0.1:514" }),
    exitCodes.failed,
  );
  assert.match(syslogRollback.err.join("\n"), /--journal/);
  assert.equal(readFileSync(join(dataDir, "blobs", "doc-1"), "utf8"), "mutated-before-syslog-check", "live data untouched on preflight refusal");

  // Manual rollback with a failing `--health-url` commits & keeps verified restored files intact (never reverts to broken staging).
  const unhealthyUrl = await healthServer(context, 503);
  const rbBadHealth = terminal(work);
  assert.equal(
    await main(["upgrade", "--rollback", "--data", dataDir, "--backup-dir", backupRoot, "--health-url", unhealthyUrl], rbBadHealth.shell, env),
    exitCodes.failed,
  );
  assert.equal(readFileSync(join(dataDir, "blobs", "doc-1"), "utf8"), "original-bytes", "verified restored data is preserved even if post-rollback HTTP probe fails");
  const afterBadProbe = await readUpgradeState(backupRoot);
  assert.equal(afterBadProbe?.status, "rolled_back");
  assert.equal(afterBadProbe?.healthCheck?.ok, false);

  // Corrupt upgrade-state.json throws a clean CliError.
  writeFileSync(join(backupRoot, UPGRADE_STATE_FILE), "{not-valid-json");
  const corruptStatus = terminal(work);
  assert.equal(await main(["upgrade", "status", "--data", dataDir, "--backup-dir", backupRoot], corruptStatus.shell, env), exitCodes.failed);
  assert.match(corruptStatus.err.join("\n"), /corrupt or invalid JSON/);
});
