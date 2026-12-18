import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PostgresFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-database-postgres";
import pg from "pg";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { FileSource, UniverFileService } from "@univerjs-pro/collaboration-file-service";
import type { CollaborationStorage } from "@open-workspace/office-server/storage";
import { UniverType } from "@univerjs/protocol";
import { openWorkspaceDatabase } from "./open.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

const endpoint = process.env.WORKSPACE_TEST_S3_ENDPOINT;
const bucket = process.env.WORKSPACE_TEST_S3_BUCKET ?? "workspace";

async function storeSheet(storage: CollaborationStorage, unitID: string) {
  const dbContext = { userID: "ada", customData: {}, request: {} };
  const type = UniverType.UNIVER_SHEET;
  const block = { id: "sheet-block", startRow: 0, endRow: 0, data: Uint8Array.from([12, 34, 56]) };
  const result = await storage.database.createUnit(dbContext, {
    record: { unitID, type, headRevision: 1, creatorID: "ada", createdAt: 1, metadata: {} },
    snapshot: { unitID, type, rev: 1, workbook: {
      unitID, rev: 1, creator: "ada", name: "Budget", sheetOrder: ["sheet"], sheets: {}, resources: [],
      blockMeta: { sheet: { sheetID: "sheet", blocks: [block.id] } }, originalMeta: new Uint8Array(),
    }, doc: undefined, slide: undefined, board: undefined }, sheetBlocks: [block],
  });
  assert.equal(result.status, "created");
  return block;
}

test("RT1: an API and a live process can open an empty collaboration schema together", async () => {
  const server = await startTestPostgres();
  const url = await server.database();
  const api = await openWorkspaceDatabase("postgres", { directory: "", url, pool: 2 });
  const live = await openWorkspaceDatabase("postgres", { directory: "", url, pool: 1 });
  try {
    const [writer, reader] = await Promise.all([api.collaboration(), live.collaboration()]);
    const block = await storeSheet(writer, "startup");
    const stored = await reader.database.getSheetBlock({ userID: "ada", customData: {}, request: {} }, "startup", block.id);
    assert.deepEqual(stored?.data, block.data);
  } finally {
    await Promise.all([api.close(), live.close()]);
    await server.stop();
  }
});

test("N1: adding an object store to a PostgreSQL core v1 deployment upgrades metadata and preserves sheet blocks", async () => {
  const server = await startTestPostgres();
  const options = { directory: "", url: await server.database() };
  // The existing blocks remain in SQL. Reading them works without connecting to this object store.
  const client = new S3Client({ region: "us-east-1", endpoint: "http://127.0.0.1:1" });
  const pool = new pg.Pool({ connectionString: options.url });
  let db = await openWorkspaceDatabase("postgres", options);
  try {
    const original = await db.collaboration();
    const block = await storeSheet(original, "budget");
    await db.close();
    // These columns were introduced in core v2. Recreate the previous layout with an existing document.
    await pool.query(`
      ALTER TABLE collaboration.units DROP COLUMN metadata;
      ALTER TABLE collaboration.changesets DROP COLUMN metadata;
      UPDATE collaboration.schema_versions SET version = 1 WHERE component = 'core';
    `);
    db = await openWorkspaceDatabase("postgres", options);
    const shared = await db.collaboration({ client, bucket: "workspace" });
    assert.deepEqual((await pool.query("SELECT version FROM collaboration.schema_versions WHERE component = 'core'")).rows, [{ version: 2 }]);
    assert.deepEqual((await pool.query("SELECT metadata FROM collaboration.units WHERE unit_id = 'budget'")).rows, [{ metadata: {} }]);
    assert.ok(shared.fileBlobs);
    assert.match(shared.notes?.join(" ") ?? "", /blocks of sheets stay in PostgreSQL/);
    assert.deepEqual((await shared.database.getSheetBlock({ userID: "ada", customData: {}, request: {} }, "budget", block.id))?.data, block.data);
  } finally {
    await db.close();
    await pool.end();
    client.destroy();
    await server.stop();
  }
});

test("N1: a PostgreSQL ledger for files alone can initialize document storage", async () => {
  const server = await startTestPostgres();
  const url = await server.database();
  const pool = new pg.Pool({ connectionString: url });
  const client = new S3Client({ region: "us-east-1" });
  const db = await openWorkspaceDatabase("postgres", { directory: "", url });
  try {
    await PostgresFileDatabaseAdapter.create({ pool });
    await db.collaboration({ client, bucket: "workspace" });
    assert.deepEqual((await pool.query("SELECT component FROM collaboration.schema_versions WHERE component IN ('core', 'core-s3')")).rows, [{ component: "core-s3" }]);
  } finally {
    await db.close();
    await pool.end();
    client.destroy();
    await server.stop();
  }
});

for (const kind of ["sqlite", "postgres"] as const) {
  test(`N1: ${kind} serves existing and moved SDK files and reopens new sheet blocks`, { skip: !endpoint && "requires a test S3 gateway" }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-office-objects-"));
    const server = kind === "postgres" ? await startTestPostgres() : undefined;
    const options = { directory, url: await server?.database() };
    const client = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: {
      accessKeyId: process.env.WORKSPACE_TEST_S3_ACCESS_KEY_ID ?? "workspace",
      secretAccessKey: process.env.WORKSPACE_TEST_S3_SECRET_ACCESS_KEY ?? "workspace-test-only",
    } });
    const objects = { client, bucket, prefix: `${process.env.CLOUD_S3_TEST_PREFIX ?? "office-tests"}/${randomUUID()}` };
    const owner = { userID: "ada" };
    const dbContext = { ...owner, customData: {}, request: {} };
    let db = await openWorkspaceDatabase(kind, options);
    try {
      const storage = await db.collaboration(objects);
      const localPath = join(directory, "files");
      const local = new LocalFileBlobStore({ directory: localPath });
      const previous = new UniverFileService({ database: storage.files, blobStore: local, cleanup: false });
      const file = (bytes: string) => ({ source: FileSource.HttpExport, assign: owner.userID, name: "budget.xlsx",
        contentType: "application/octet-stream", content: Readable.from([Buffer.from(bytes)]) });
      const legacy = await previous.createFile(file("preexisting bytes"), owner);
      assert.equal(legacy.blobKey, legacy.fileID);
      const files = new UniverFileService({ database: storage.files, blobStore: storage.fileBlobs!(localPath), cleanup: false });
      assert.equal(await text((await files.openDownload({ fileID: legacy.fileID }, owner)).content), "preexisting bytes");
      const legacyKey = `${objects.prefix}/univer/files/${legacy.fileID}`;
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: legacyKey, Body: await readFile(join(localPath, legacy.fileID)) }));
      await rm(join(localPath, legacy.fileID)); // Model a second server which has only the shared object.
      assert.equal(await text((await files.openDownload({ fileID: legacy.fileID }, owner)).content), "preexisting bytes");
      const emptyLocalPath = join(directory, "absent", "files");
      const remoteNode = new UniverFileService({ database: storage.files, blobStore: storage.fileBlobs!(emptyLocalPath), cleanup: false });
      const created = await remoteNode.createFile(file("new bytes"), owner);
      assert.equal(existsSync(emptyLocalPath), false);
      assert.equal(created.blobKey, `${objects.prefix}/univer/files/${created.fileID}`);
      assert.equal((await client.send(new HeadObjectCommand({ Bucket: bucket, Key: created.blobKey }))).ContentLength, 9);
      assert.equal((await files.signUrl({ fileID: created.fileID }, owner)).direct, undefined);
      await assert.rejects(files.openDownload({ fileID: created.fileID }, { userID: "grace" }));
      assert.equal(await text((await files.openDownload({ fileID: created.fileID }, owner)).content), "new bytes");
      await files.deleteFile(legacy.fileID, owner);
      await files.deleteFile(created.fileID, owner);
      assert.deepEqual((await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${objects.prefix}/univer/files/` }))).Contents ?? [], []);

      const unitID = "budget";
      const block = await storeSheet(storage, unitID);
      await db.close();
      db = await openWorkspaceDatabase(kind, options);
      const reopened = await db.collaboration(objects);
      assert.deepEqual((await reopened.database.getSheetBlock(dbContext, unitID, block.id))?.data, block.data);
      const blocks = (await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${objects.prefix}/univer/blocks/` }))).Contents ?? [];
      assert.equal(blocks.length, kind === "postgres" ? 1 : 0);
      await reopened.database.deleteUnits(dbContext, { unitIDs: [unitID], hardDelete: true });
      if (kind === "postgres") {
        await db.close();
        db = await openWorkspaceDatabase(kind, options);
        await assert.rejects(db.collaboration(), /WORKSPACE_STORAGE=s3/);
      }
    } finally {
      await db.close();
      client.destroy();
      await server?.stop();
      removeTestDirectory(directory);
    }
  });
}
