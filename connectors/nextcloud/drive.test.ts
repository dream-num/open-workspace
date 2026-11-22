import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { nextcloudDrive, sourcePath } from "./drive.ts";

/*
 * The Nextcloud connector against the stand-in of tests/support: who a login is, what a folder holds and what the
 * person may do with each item, and bytes only where Nextcloud lets them out (NC-01, NC-04).
 */

const standInPath = fileURLToPath(new URL("../../tests/support/nextcloud-server.mjs", import.meta.url));
let address: string;
let stop: () => void;
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  address = `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`;
  stop = () => child.kill();
});
after(() => stop?.());

const nextcloud = nextcloudDrive();
const alice = () => ({ address, user: "alice", secret: "alice-app-password" });
const code = async (work: Promise<unknown>) => { try { await work; } catch (error) { return isWorkspaceError(error) ? error.code : String(error); } return "not refused"; };
const text = async (bytes: AsyncIterable<Uint8Array>) => { const chunks: Buffer[] = []; for await (const chunk of bytes) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks).toString(); };

test("it states that it only reads", () => {
  assert.deepEqual(nextcloud.supports, { read: true, write: false, conditionalWrite: false, locks: false, versions: false, shares: false, events: false, atomicMove: false });
});

test("a login is who Nextcloud says it is, and a wrong app password is refused", async () => {
  assert.deepEqual(await nextcloud.verify(`${address}/`, "alice", "alice-app-password"), { user: "alice", name: "Alice Archer" });
  assert.equal(await code(nextcloud.verify(address, "alice", "bob-app-password")), "forbidden");
  assert.equal(await code(nextcloud.verify("ftp://example.com", "alice", "x")), "invalid_input");
});

test("a folder's items come with what the person may do with each, as Nextcloud says", async () => {
  const top = await nextcloud.list(alice(), "/");
  assert.deepEqual(top.map(({ path, folder }) => ({ path, folder })), [{ path: "/Documents", folder: true }, { path: "/Shared", folder: true }]);
  const shared = await nextcloud.list(alice(), "/Shared");
  const byName = Object.fromEntries(shared.map((entry) => [entry.name, entry]));
  assert.deepEqual(Object.keys(byName).sort(), ["budget.csv", "notes.txt", "old.txt", "salaries.txt"]);
  assert.deepEqual([byName["budget.csv"].shared, byName["budget.csv"].owner, byName["budget.csv"].mediaType, byName["budget.csv"].size], [true, "Bob Baker", "text/csv", 19]);
  assert.deepEqual(byName["budget.csv"].allowed, { read: true, download: true, edit: false, share: false, manageAccess: false, delete: false, rename: false, createChild: false });
  assert.equal(byName["salaries.txt"].allowed.download, false);
  assert.equal(byName["old.txt"].allowed.download, false);
  assert.deepEqual([byName["notes.txt"].allowed.edit, byName["notes.txt"].allowed.share, byName["notes.txt"].allowed.manageAccess], [true, true, false]);
  assert.equal(byName["budget.csv"].version, "etag-5");
});

test("bytes leave only where Nextcloud lets them, and a path never leaves the person's files", async () => {
  const opened = await nextcloud.open(alice(), "/Shared/budget.csv");
  assert.equal(await text(opened.bytes), "Item,Cost\nPaper,12\n");
  assert.equal(await code(nextcloud.open(alice(), "/Shared/salaries.txt")), "forbidden");
  assert.equal(await code(nextcloud.open(alice(), "/Shared")), "invalid_input");
  assert.equal(await code(nextcloud.open(alice(), "/Documents/../../bob/Private/salary-review.txt")), "invalid_input");
  assert.equal(await code(nextcloud.list(alice(), "/Private")), "not_found");
  assert.equal(await nextcloud.entry(alice(), "/missing.txt"), undefined);
  assert.equal(sourcePath("Documents//./plan.md"), "/Documents/plan.md");
  // An account whose app password was revoked is refused, not served from anything kept.
  assert.equal(await code(nextcloud.list({ ...alice(), secret: "revoked" }, "/")), "forbidden");
});
