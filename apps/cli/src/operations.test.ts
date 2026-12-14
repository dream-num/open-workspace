import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RestoreReport } from "@open-workspace/core/operations";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { createJournal, directoryTarget, journalKey } from "@open-workspace/server-core/operations/journal";
import { exitCodes, main, type Terminal } from "./cli.ts";

/*
 * `ows backup`, `backup verify` and `restore` as the customer's IT runs them on the server's machine (EN3;
 * ENT-041, ENT-043, ENT-044), with the deployment's settings in the environment, on SQLite. Both databases are held to
 * the same steps in platform/database/src/operations.test.ts and apps/api/src/operations.test.ts.
 */

function temporary(context: TestContext, name: string) {
  const directory = mkdtempSync(join(tmpdir(), `workspace-cli-${name}-`));
  context.after(() => removeTestDirectory(directory));
  return directory;
}

function terminal(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const shell: Terminal = {
    fetch: () => { throw new Error("These commands call no server."); },
    configDirectory: cwd, out: (line) => out.push(line), err: (line) => err.push(line),
    sleep: async () => {}, now: Date.now, cwd,
  };
  return { shell, out, err };
}

test("backup, verify and restore apart from the command line, with the journal's later revocation applied again", async (context) => {
  const data = temporary(context, "data");
  const journal = temporary(context, "journal");
  const work = temporary(context, "work");
  const secret = randomBytes(32).toString("base64");
  const deployment = { WORKSPACE_DATA: data, WORKSPACE_JOURNAL: journal, WORKSPACE_SECRET_KEY: secret };
  const database = await openWorkspaceDatabase("sqlite", { directory: data });
  const now = Date.now();
  await database.accounts.putUser({ id: "grace", name: "Grace", email: "grace@example.com" }, now, true);
  await database.organization.putMember("default", "grace", "member", "active", "test", now);
  await database.access.putGrant("default", { type: "drive.file", resource: "budget", subject: { kind: "user", id: "grace" }, role: "viewer", grantedBy: "ada", grantedAt: now });
  mkdirSync(join(data, "blobs"), { recursive: true });
  writeFileSync(join(data, "blobs", "budget"), "Budget: 42");
  const keyFile = join(work, "backup.key");
  writeFileSync(keyFile, "a key the customer keeps apart from the backups\n");

  // The backup, while the database is open.
  const backup = terminal(work);
  assert.equal(await main(["backup", "--to", "nightly", "--key-file", keyFile], backup.shell, deployment), exitCodes.ok, backup.err.join("\n"));
  const summary = JSON.parse(backup.out.join("\n")) as { set: string; encrypted: boolean; parts: number };
  assert.deepEqual([summary.set, summary.encrypted], [join(work, "nightly"), true]);

  const verified = terminal(work);
  assert.equal(await main(["backup", "verify", "nightly", "--key-file", keyFile], verified.shell, deployment), exitCodes.ok, verified.err.join("\n"));
  assert.equal(JSON.parse(verified.out.join("\n")).opened, true);

  // After the backup the share is taken back, and the journal outside the machine keeps it.
  await database.access.removeGrant("default", "drive.file", "budget", { kind: "user", id: "grace" });
  const writer = createJournal({ target: directoryTarget(journal), key: journalKey(Buffer.from(secret, "base64")) });
  writer.observe({
    specversion: "1.0", id: "e1", source: "/workspaces/default/modules/authorization", type: "authorization.access.changed", subject: "budget", time: new Date().toISOString(),
    datacontenttype: "application/json", data: { type: "drive.file", resource: "budget", subject: { kind: "user", id: "grace" }, removed: true },
    typeversion: 1, workspace: "default", module: "authorization", actorid: "ada", actorkind: "person", requestid: "r1", correlationid: "r1",
  });
  await writer.flush();
  await database.close();

  // Restored apart, into a separate data directory, reading the journal where the deployment writes it.
  const drill = temporary(context, "drill");
  const restoring = terminal(work);
  const code = await main(["restore", "nightly", "--key-file", keyFile, "--apart", "--address", "https://drill.example.com"], restoring.shell, { ...deployment, WORKSPACE_DATA: drill });
  assert.equal(code, exitCodes.ok, restoring.err.join("\n"));
  const report = JSON.parse(restoring.out.join("\n")) as RestoreReport;
  assert.deepEqual([report.state, report.apart, report.applied.map((step) => step.seq)], ["held", { address: "https://drill.example.com" }, [1]]);
  assert.match(restoring.err.at(-1)!, /ows workspace restore release --id /);
  assert.equal(readFileSync(join(drill, "blobs", "budget"), "utf8"), "Budget: 42");
  const restored = await openWorkspaceDatabase("sqlite", { directory: drill });
  try {
    assert.deepEqual(await restored.access.grants("default", "drive.file", ["budget"]), []);
  } finally {
    await restored.close();
  }

  // A set changed afterwards, a restore into a directory that is not empty, and a wrong key are refused.
  writeFileSync(join(work, "nightly", "data", "blobs", "budget"), "changed");
  const tampered = terminal(work);
  assert.equal(await main(["backup", "verify", "nightly"], tampered.shell, deployment), exitCodes.failed);
  assert.match(tampered.err.join("\n"), /data\/blobs\/budget has 7 bytes; the manifest says/);
  const again = terminal(work);
  assert.equal(await main(["restore", "nightly", "--key-file", keyFile], again.shell, { ...deployment, WORKSPACE_DATA: drill }), exitCodes.failed);
  assert.match(again.err.join("\n"), /is not empty/);
  writeFileSync(keyFile, "another key, which opens nothing at all\n");
  const wrong = terminal(work);
  assert.equal(await main(["restore", "nightly", "--key-file", keyFile], wrong.shell, { ...deployment, WORKSPACE_DATA: temporary(context, "other") }), exitCodes.failed);
  assert.match(wrong.err.join("\n"), /does not open the backup set/);
  const usage = terminal(work);
  assert.equal(await main(["restore", "nightly", "--address", "https://x.example.com"], usage.shell, deployment), exitCodes.usage);
});

test("BKP-AT-01: backup, verify and restore include a configured external mail archive directory (--mail-dir / WORKSPACE_MAIL_BACKUP_DIR)", async (context) => {
  const data = temporary(context, "mail-data");
  const mailDir = temporary(context, "mail-archive");
  const work = temporary(context, "mail-work");
  const secret = randomBytes(32).toString("base64");
  const deployment = { WORKSPACE_DATA: data, WORKSPACE_SECRET_KEY: secret, WORKSPACE_MAIL_BACKUP_DIR: mailDir };
  const database = await openWorkspaceDatabase("sqlite", { directory: data });
  await database.accounts.putUser({ id: "ada", name: "Ada", email: "ada@example.com" }, Date.now(), true);
  await database.close();

  mkdirSync(join(mailDir, "attachments"), { recursive: true });
  writeFileSync(join(mailDir, "attachments", "invoice.bin"), Buffer.from([1, 2, 3, 250, 255]));
  const keyFile = join(work, "backup.key");
  writeFileSync(keyFile, "bp44-mail-archive-backup-key-value\n");

  const backup = terminal(work);
  assert.equal(await main(["backup", "--to", "with-mail", "--key-file", keyFile], backup.shell, deployment), exitCodes.ok, backup.err.join("\n"));
  const summary = JSON.parse(backup.out.join("\n")) as { encrypted: boolean; mailArchive: boolean };
  assert.deepEqual([summary.encrypted, summary.mailArchive], [true, true]);

  const verified = terminal(work);
  assert.equal(await main(["backup", "verify", "with-mail", "--key-file", keyFile], verified.shell, deployment), exitCodes.ok, verified.err.join("\n"));
  assert.equal(JSON.parse(verified.out.join("\n")).opened, true);

  // Restore into a clean data dir and clean mail dir.
  const restoredData = temporary(context, "mail-restored-data");
  const restoredMail = temporary(context, "mail-restored-archive");
  const restoring = terminal(work);
  assert.equal(
    await main(["restore", "with-mail", "--key-file", keyFile, "--mail-dir", restoredMail], restoring.shell, { ...deployment, WORKSPACE_DATA: restoredData }),
    exitCodes.ok,
    restoring.err.join("\n"),
  );
  assert.deepEqual(readFileSync(join(restoredMail, "attachments", "invoice.bin")), Buffer.from([1, 2, 3, 250, 255]));

  // Refuses restoring into a non-empty mail archive directory.
  const nonEmpty = terminal(work);
  assert.equal(
    await main(["restore", "with-mail", "--key-file", keyFile, "--mail-dir", restoredMail], nonEmpty.shell, { ...deployment, WORKSPACE_DATA: temporary(context, "mail-empty-data") }),
    exitCodes.failed,
  );
  assert.match(nonEmpty.err.join("\n"), /not empty/);
});

test("backup and restore support --help/-h and --flag=value syntax cleanly", async (context) => {
  const work = temporary(context, "ops-help");
  for (const args of [
    ["backup", "--help"], ["backup", "-h"],
    ["backup", "verify", "--help"], ["backup", "verify", "-h"],
    ["restore", "--help"], ["restore", "-h"],
  ]) {
    const run = terminal(work);
    assert.equal(await main(args, run.shell, {}), exitCodes.ok, args.join(" "));
    assert.match(run.out.join("\n"), /^Usage: ows /m, args.join(" "));
  }
  const badVerify = terminal(work);
  assert.equal(await main(["backup", "verify", "--unknown"], badVerify.shell, {}), exitCodes.usage);
  assert.match(badVerify.err.join("\n"), /Name the backup set to verify/);
});
