import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";
import { configurationOf, createSet, MANIFEST, openSet, readManifest, readPart, safeSubpath, verifySet } from "./backup.ts";

/*
 * A backup set (EN3; ENT-041): its parts with their sizes and hashes, a key the customer holds, and `backup verify`
 * finding a part changed, missing or not opening with the key.
 */

const cheap = { n: 2 ** 10, r: 8, p: 1 };
const passphrase = "correct horse battery staple, twice";

function temporary(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), "backup-set-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function text(stream: Readable) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const facts = { takenAt: 1, finishedAt: 2, database: "sqlite" as const, storage: "local" as const, notes: [] as string[] };

test("a set without a key: its parts as they were, each with its hash, and no secret key", async (t) => {
  const set = join(temporary(t), "set");
  const writer = await createSet(set);
  assert.equal(writer.encrypted, false);
  await writer.add("database/workspace.sqlite", "database", "rows");
  await writer.add("originals/blobs/a", "originals", Readable.from([Buffer.from("bytes of a")]));
  const manifest = await writer.finish({ ...facts });
  assert.equal(manifest.parts.length, 2);
  assert.equal(readFileSync(join(set, "originals/blobs/a"), "utf8"), "bytes of a");
  assert.deepEqual(await verifySet(set), { ok: true, id: manifest.id, takenAt: 1, parts: 2, bytes: 14, encrypted: false, opened: false, problems: [] });
  await assert.rejects(createSet(set), /already holds a backup set/);

  writeFileSync(join(set, "originals/blobs/a"), "bytes of b");
  assert.deepEqual((await verifySet(set)).problems, ["originals/blobs/a does not match its SHA-256 in the manifest."]);
  rmSync(join(set, "originals/blobs/a"));
  assert.deepEqual((await verifySet(set)).problems, ["originals/blobs/a is missing."]);
});

test("a set with the customer's key: every part encrypted, the manifest sealed, opened only with the key", async (t) => {
  const set = join(temporary(t), "set");
  const writer = await createSet(set, { passphrase, cost: cheap });
  assert.equal(writer.encrypted, true);
  await writer.add("database/workspace.sqlite", "database", "rows of the database");
  await writer.add("secret.key.sealed", "secret-key", "the deployment's key");
  const manifest = await writer.finish({ ...facts });
  assert.ok(manifest.seal);
  assert.equal(readFileSync(join(set, "database/workspace.sqlite")).includes(Buffer.from("rows")), false);

  const read = await readManifest(set);
  const key = openSet(read, passphrase);
  assert.equal(await text(await readPart(set, read.parts[0]!, key)), "rows of the database");
  assert.throws(() => openSet(read, "another key that is long enough"), /does not open/);
  assert.throws(() => openSet(read, undefined), /encrypted/);

  assert.deepEqual(await verifySet(set, passphrase), { ok: true, id: manifest.id, takenAt: 1, parts: 2, bytes: read.parts[0]!.bytes + read.parts[1]!.bytes, encrypted: true, opened: true, problems: [] });
  // Without the key the sizes and hashes are still checked.
  assert.equal((await verifySet(set)).ok, true);

  // A manifest changed to match a changed part no longer carries its seal.
  const changed = { ...read, takenAt: 99 };
  writeFileSync(join(set, MANIFEST), JSON.stringify(changed));
  assert.deepEqual((await verifySet(set, passphrase)).problems, ["This key does not open the backup set, or its manifest was changed."]);
});

test("the configuration a set keeps leaves every secret out", () => {
  assert.deepEqual(configurationOf({
    WORKSPACE_AUTH: "oidc", WORKSPACE_OIDC_CLIENT_SECRET: "x", WORKSPACE_DATABASE_URL: "postgres://u:p@h/d", WORKSPACE_SECRET_KEY: "k",
    WORKSPACE_S3_ACCESS_KEY_ID: "id", WORKSPACE_S3_SECRET_ACCESS_KEY: "s", WORKSPACE_URL: "https://workspace.example.com", OTHER: "x",
  }), { WORKSPACE_AUTH: "oidc", WORKSPACE_URL: "https://workspace.example.com" });
});

test("safeSubpath and backup verification reject crafted traversal paths", async (t) => {
  const root = temporary(t);
  for (const bad of ["mail-archive/../evil.txt", "data/../evil.txt", "data/..\\evil.txt", "/etc/passwd", "data/./file", "data//file", "data/file/"]) {
    assert.throws(() => safeSubpath(root, bad), /unsafe path traversal|not a safe relative path/);
  }
  const set = join(root, "crafted");
  const writer = await createSet(set);
  await writer.add("database/workspace.sqlite", "database", "rows");
  const manifest = await writer.finish({ ...facts });
  // Craft a traversal path inside the manifest that would normalize inside `set` yet escape a target root after stripping its prefix.
  const crafted = {
    ...manifest,
    parts: [...manifest.parts, { path: "mail-archive/../evil.txt", role: "mail", bytes: 4, sha256: "0".repeat(64) }],
  };
  writeFileSync(join(set, MANIFEST), JSON.stringify(crafted));
  await assert.rejects(verifySet(set), /unsafe path traversal/);
  await assert.rejects(readPart(set, crafted.parts[1] as never, undefined), /unsafe path traversal/);
});
