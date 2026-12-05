import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertNoSensitiveFields, createZipArchive, dataExportRepositoryContract, dataExporters, memoryDataExports,
  normalizeArchivePath, purgeExpiredExports, readZipArchive, ZIP32_MAX_ENTRIES, ZIP32_MAX_NAME_BYTES,
} from "./data-export.ts";
import { memoryBlobStores } from "./storage.memory.ts";

dataExportRepositoryContract("memoryDataExports", () => memoryDataExports());

test("dataExporters registers unique exporters and lists them sorted", () => {
  const registry = dataExporters();
  registry.register({ id: "drive", name: "Drive", description: "Files", export: async () => {} });
  registry.register({ id: "chat", name: "Chat", description: "Messages", export: async () => {} });
  assert.deepEqual(registry.list().map((entry) => entry.id), ["chat", "drive"]);
  assert.equal(registry.get("drive")?.name, "Drive");
  assert.throws(() => registry.register({ id: "drive", name: "Dup", description: "Dup", export: async () => {} }), /already registered/);
  assert.throws(() => registry.register({ id: "../bad", name: "Bad", description: "Bad", export: async () => {} }), /Invalid data exporter id/);
});

test("ZIP archive writer and reader preserve UTF-8 paths, binary data and CRC-32 integrity", () => {
  const repeated = Buffer.from("Hello Open Workspace! ".repeat(50), "utf8");
  const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47]);
  const empty = Buffer.alloc(0);
  const archive = createZipArchive([
    { path: "manifest.json", data: Buffer.from(JSON.stringify({ ok: true }), "utf8"), mtime: new Date("2026-12-04T00:00:00Z") },
    { path: "drive/files/预算-2026.txt", data: repeated },
    { path: "drive/files/icon.bin", data: binary },
    { path: "chat/empty.txt", data: empty },
  ]);
  const extracted = readZipArchive(archive);
  assert.deepEqual([...extracted.keys()], ["manifest.json", "drive/files/预算-2026.txt", "drive/files/icon.bin", "chat/empty.txt"]);
  assert.deepEqual(JSON.parse(extracted.get("manifest.json")!.toString("utf8")), { ok: true });
  assert.deepEqual(extracted.get("drive/files/预算-2026.txt"), repeated);
  assert.deepEqual(extracted.get("drive/files/icon.bin"), binary);
  assert.deepEqual(extracted.get("chat/empty.txt"), empty);

  // Corrupting a payload byte fails CRC-32 verification.
  const corruptedPayload = Buffer.from(archive);
  corruptedPayload[45] ^= 0xff;
  assert.throws(() => readZipArchive(corruptedPayload));

  // Corrupting a local filename fails header consistency verification.
  const corruptedHeader = Buffer.from(archive);
  corruptedHeader[35] ^= 0xff;
  assert.throws(() => readZipArchive(corruptedHeader), /filename mismatch/);
});

test("normalizeArchivePath refuses traversal and absolute paths", () => {
  assert.equal(normalizeArchivePath("drive/catalog.json"), "drive/catalog.json");
  assert.throws(() => normalizeArchivePath("../etc/passwd"), /Unsafe archive path/);
  assert.throws(() => normalizeArchivePath("drive/../secret.json"), /Unsafe archive path/);
  assert.throws(() => normalizeArchivePath("drive/"), /Invalid archive path/);
});

test("assertNoSensitiveFields refuses password hashes, secrets and tokens anywhere in nested objects", () => {
  assert.doesNotThrow(() => assertNoSensitiveFields({ id: "u-1", name: "Ada", email: "ada@example.com" }, "members"));
  for (const forbidden of [
    { passwordHash: "scrypt$123" },
    { nested: [{ totpSecret: "BASE32" }] },
    { oauth: { client_secret: "shh" } },
    { sessionToken: "tok" },
    { privateKey: "-----BEGIN PRIVATE KEY-----" },
    { privateKeyPem: "-----BEGIN PRIVATE KEY-----" },
    { clientSecretHash: "deadbeef" },
    { tokenHash: "deadbeef" },
    { keyHash: "deadbeef" },
    { linkHash: "abc" },
    { manageHash: "xyz" },
  ]) {
    assert.throws(() => assertNoSensitiveFields(forbidden, "test"), /Refused to export sensitive field/);
  }
});

test("createZipArchive rejects ZIP32 entry count and filename length overflows cleanly", () => {
  const tooMany = Array.from({ length: ZIP32_MAX_ENTRIES + 1 }, () => ({ path: "a", data: Buffer.alloc(0) }));
  assert.throws(() => createZipArchive(tooMany), /ZIP32 archive entry limit exceeded/);

  const longName = "a".repeat(ZIP32_MAX_NAME_BYTES + 1);
  assert.throws(() => createZipArchive([{ path: longName, data: Buffer.alloc(0) }]), /ZIP32 filename length limit exceeded/);
});

test("purgeExpiredExports removes expired blobs and transitions jobs to expired", async () => {
  const repo = memoryDataExports();
  const blobs = memoryBlobStores().area("exports");
  const pending = await blobs.begin("org-a-exp-1.zip");
  await pending.write([Buffer.from("zipbytes")], { final: true });
  await pending.commit();
  await repo.create({
    id: "exp-1", workspace: "org-a", status: "ready", apps: ["drive"],
    requestedBy: { id: "u-ada", name: "Ada" }, createdAt: 1000, completedAt: 1100, expiresAt: 2000,
    archiveKey: "org-a-exp-1.zip", archiveSize: 8, archiveSha256: "a".repeat(64), fileCount: 1,
  });

  const expiredIds: string[] = [];
  assert.equal(await purgeExpiredExports(repo, blobs, 1999, 100, async (entry) => { expiredIds.push(entry.id); }), 0);
  assert.equal(expiredIds.length, 0);
  assert.ok(await blobs.stat("org-a-exp-1.zip"));

  assert.equal(await purgeExpiredExports(repo, blobs, 2000, 100, async (entry) => { expiredIds.push(entry.id); }), 1);
  assert.deepEqual(expiredIds, ["exp-1"]);
  assert.equal(await blobs.stat("org-a-exp-1.zip"), undefined);
  const updated = await repo.get("org-a", "exp-1");
  assert.equal(updated?.status, "expired");
  assert.equal(updated?.archiveKey, undefined);
});
