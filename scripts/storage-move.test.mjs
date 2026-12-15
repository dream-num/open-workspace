import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localBlobStores } from "../connectors/storage/index.ts";
import { moveBytes } from "../connectors/storage/move.ts";
import { startS3StandIn, STAND_IN_KEY } from "../tests/support/s3-server.mjs";

const run = promisify(execFile);
const command = fileURLToPath(new URL("../connectors/storage/move.ts", import.meta.url));

test("storage:move verifies existing Drive and SDK files under their stable keys, and resumes after a partial copy", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-move-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const gateway = await startS3StandIn();
  t.after(() => gateway.close());
  await mkdir(join(directory, "blobs", ".pending"), { recursive: true });
  await writeFile(join(directory, "blobs", "legacy-id"), "original");
  await writeFile(join(directory, "blobs", "empty-id"), "");
  await writeFile(join(directory, "blobs", ".pending", "upload"), "incomplete");
  const oldUpload = "legacy-id.40000000-0000-4000-8000-000000000001.part";
  await writeFile(join(directory, "blobs", oldUpload), "unfinished PUT");
  const env = { ...process.env, WORKSPACE_DATA: directory, WORKSPACE_STORAGE: "s3",
    WORKSPACE_S3_ENDPOINT: gateway.url, WORKSPACE_S3_REGION: "us-east-1", WORKSPACE_S3_BUCKET: "workspace",
    WORKSPACE_S3_PREFIX: "example", WORKSPACE_S3_FORCE_PATH_STYLE: "true",
    WORKSPACE_S3_ACCESS_KEY_ID: STAND_IN_KEY.accessKeyId, WORKSPACE_S3_SECRET_ACCESS_KEY: STAND_IN_KEY.secretAccessKey,
  };
  const move = () => run(process.execPath, ["--experimental-strip-types", command], { env });
  assert.match((await move()).stdout, /blobs verified: 2 copied \(8 bytes\), 0 already present/);

  await mkdir(join(directory, "files"));
  await writeFile(join(directory, "files", "sdk-id"), "document");
  await writeFile(join(directory, "files", oldUpload), "sdk");
  const areas = ["agent-faces", "agent-voice", "brand", "chat-voice", "chat-emoji", "chat-avatars", "chat-link-previews",
    "covers", "exports", "imports", "learning-exports", "learning-exports-s3", "recording", "recording-speech"];
  for (const area of [...areas, "private-local"]) {
    await mkdir(join(directory, area));
    await writeFile(join(directory, area, "same-id"), area);
  }
  const resumed = (await move()).stdout;
  assert.match(resumed, /blobs verified: 0 copied \(0 bytes\), 2 already present/);
  assert.match(resumed, /files verified: 2 copied \(11 bytes\), 0 already present/);
  assert.deepEqual(gateway.objects("workspace"), { ...Object.fromEntries(areas.map(area => [`example/${area}/same-id`, area.length])), "example/blobs/empty-id": 0, "example/blobs/legacy-id": 8, "example/univer/files/sdk-id": 8, [`example/univer/files/${oldUpload}`]: 3 });
  assert.equal(await readFile(join(directory, "blobs", "legacy-id"), "utf8"), "original");
  assert.equal(await readFile(join(directory, "files", "sdk-id"), "utf8"), "document");
  assert.equal(await readFile(join(directory, "blobs", oldUpload), "utf8"), "unfinished PUT");

  // Different bytes at the same key and size must not count as a successful migration.
  await writeFile(join(directory, "blobs", "legacy-id"), "conflict");
  await assert.rejects(move(), (error) => error.code === 1 && error.stderr.includes("Verification failed for destination blob legacy-id"));
  await writeFile(join(directory, "blobs", "legacy-id"), "original");
  assert.match((await move()).stdout, /files verified: 0 copied \(0 bytes\), 2 already present/);
});

test("a destination returning different bytes after commit fails readback", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-move-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "blobs"));
  await writeFile(join(directory, "blobs", "file-id"), "good");
  const local = localBlobStores(directory);
  const target = { ...local.area("destination"), async read() { return Readable.from([Buffer.from("oops")]); } };
  await assert.rejects(moveBytes("blobs", local.area("blobs"), target), /Verification failed for destination blob file-id/);
});
