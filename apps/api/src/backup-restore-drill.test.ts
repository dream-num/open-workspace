import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { clearPostgresDatabase } from "@open-workspace/database/operations";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { suiteDirectories } from "./testing.ts";

/*
 * Automated CI backup-wipe-restore-compare and upgrade-rollback drill (BP44; BKP-001 to BKP-004, BKP-AT-01 to BKP-AT-03).
 *
 * Self-contained and deterministic on BOTH SQLite and PostgreSQL without external cloud secrets:
 *   1. Populates a live workspace (users, Drive files/blobs, mail metadata & external mail archive/attachments,
 *      organization settings, and post-backup revocations).
 *   2. Takes an online encrypted backup via `ows backup` while running and verifies it with `backup verify`.
 *   3. Wipes the database, data directory, and mail archive directory completely.
 *   4. Restores from the encrypted backup (replaying external revocation journal entries per decision 0045).
 *   5. Compares every user, file content hash, mail record/attachment hash, setting, and revocation byte-for-byte.
 *   6. Runs `ows upgrade` with a simulated failed post-upgrade health check and verifies automatic rollback
 *      restores all pre-upgrade state intact.
 */

const execFileAsync = promisify(execFile);
const fixture = fileURLToPath(new URL("./backup-restore-drill.testing.ts", import.meta.url));
const temporary = suiteDirectories("workspace-bp44-drill-");

let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
after(async () => { await postgres?.stop(); });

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

// A stopped server process releases all SQLite handles, including native prepared statements on Windows.
async function runStage(stage: "backup" | "restore" | "upgrade", work: string, env: Record<string, string>) {
  const child = execFileAsync(process.execPath, [fixture, stage, work], {
    windowsHide: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  child.child.stdin!.end(JSON.stringify(env));
  await child;
}

for (const engine of ["sqlite", "postgres"] as const) {
  const label = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`BKP-AT-01/BKP-AT-03 on ${label}: online encrypted backup, verify, full wipe, restore with revocation replay, byte-for-byte compare, and upgrade auto-rollback`, async (context) => {
    let dbUrl: string | undefined;
    if (engine === "postgres") {
      postgres ??= await startTestPostgres();
      dbUrl = await postgres.database();
      if (!await dumpable(dbUrl)) {
        context.skip("pg_dump of the server's version or newer is not installed here");
        return;
      }
    }

    const work = temporary("work-");
    const dataDir = join(work, "data");
    const mailDir = join(work, "mail-archive");
    writeFileSync(join(work, "backup.key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    const env = {
      WORKSPACE_DATA: dataDir, WORKSPACE_DATABASE: engine,
      ...(dbUrl ? { WORKSPACE_DATABASE_URL: dbUrl } : {}),
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,mail",
      WORKSPACE_JOURNAL: join(work, "journal"), WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64"),
      WORKSPACE_MAIL_BACKUP_DIR: mailDir, WORKSPACE_TESTING: "1",
    };

    await runStage("backup", work, env);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(mailDir, { recursive: true, force: true });
    if (engine === "postgres") await clearPostgresDatabase(dbUrl!);
    assert.equal(existsSync(dataDir), false);
    assert.equal(existsSync(mailDir), false);
    await runStage("restore", work, env);
    await runStage("upgrade", work, env);
  });
}
