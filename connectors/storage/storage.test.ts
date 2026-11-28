import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { blobStorageContract } from "@open-workspace/server-core/storage/testing";
import { localBlobStores, openBlobStores } from "./index.ts";

/*
 * The contract of a store of bytes (CON-04) on the data directory, and on an object store: the stand-in of
 * tests/support, started as a process of its own, or a real one: the store WORKSPACE_TEST_S3_ENDPOINT names, such as
 * a SeaweedFS, with its bucket and key pair in WORKSPACE_TEST_S3_BUCKET, WORKSPACE_TEST_S3_ACCESS_KEY_ID and
 * WORKSPACE_TEST_S3_SECRET_ACCESS_KEY.
 */

blobStorageContract("data directory", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-blobs-"));
  return { stores: localBlobStores(directory), done: async () => rmSync(directory, { recursive: true, force: true }) };
});

test("copying an old local object starts fresh sweep grace before its catalog entry is recorded", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-copy-"));
  const area = localBlobStores(directory).area("blobs");
  try {
    const upload = await area.begin("original");
    await upload.write([Buffer.from("data")], { final: true });
    await upload.commit();
    await utimes(join(directory, "blobs/original"), new Date(0), new Date(0));
    const copy = await area.copy("original", "copy");
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    assert.ok(copy && copy.modifiedAt > cutoff);
    // A sweep may already know the source is referenced while the copy's catalog transaction is pending.
    for await (const object of area.list()) {
      if (object.key !== "original" && object.modifiedAt < cutoff) await area.remove(object.key);
    }
    assert.equal((await area.stat("copy"))?.size, 4);
    assert.equal((await area.stat("original"))?.modifiedAt, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const standInPath = fileURLToPath(new URL("../../tests/support/s3-server.mjs", import.meta.url));
let objectStore: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; stop(): void };
before(async () => {
  const given = process.env.WORKSPACE_TEST_S3_ENDPOINT?.trim();
  if (given) {
    objectStore = {
      endpoint: given, bucket: process.env.WORKSPACE_TEST_S3_BUCKET ?? "workspace",
      accessKeyId: process.env.WORKSPACE_TEST_S3_ACCESS_KEY_ID ?? "", secretAccessKey: process.env.WORKSPACE_TEST_S3_SECRET_ACCESS_KEY ?? "", stop() {},
    };
    return;
  }
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  const { port } = JSON.parse(line) as { port: number };
  objectStore = { endpoint: `http://127.0.0.1:${port}`, bucket: "workspace", accessKeyId: "stand-in-key", secretAccessKey: "stand-in-secret", stop: () => child.kill() };
});
after(() => objectStore?.stop());

const openObjects = () => openBlobStores({
  kind: "s3",
  s3: { ...objectStore, region: "us-east-1", prefix: process.env.CLOUD_S3_TEST_PREFIX ?? "contract", pathStyle: true },
}, "");

blobStorageContract("object store", async () => ({ stores: openObjects().stores }));

test("a resumed S3 upload stays invisible even while the server reads it back to verify the checksum", async () => {
  const { stores, objects } = openObjects();
  const area = stores.area(`contract-${randomUUID()}`);
  try {
    const upload = await area.begin("document");
    await upload.write([Buffer.from("data")], { final: true });
    const resumed = await area.resume(upload.state);
    let inspected = false;
    objects!.client.middlewareStack.add((next, context) => async (args) => {
      if (context.commandName === "GetObjectCommand") {
        assert.equal(await area.stat("document"), undefined);
        inspected = true;
      }
      return next(args);
    }, { step: "initialize" });
    await assert.rejects(resumed.commit({ sha256: "0".repeat(64) }), { code: "invalid_input" });
    assert.equal(inspected, true);
    assert.equal(await area.stat("document"), undefined);
  } finally {
    await stores.close();
  }
});

test("two simultaneous S3 publications have exactly one winner", async () => {
  const { stores } = openObjects();
  const area = stores.area(`contract-${randomUUID()}`);
  try {
    const attempts = await Promise.all([area.begin("shared"), area.begin("shared")]);
    await Promise.all(attempts.map((pending, i) => pending.write([Buffer.from(String(i))], { final: true })));
    const results = await Promise.allSettled(attempts.map(pending => pending.commit()));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const failed = results.find(result => result.status === "rejected");
    assert.equal(failed?.reason.code, "conflict");
  } finally {
    await stores.close();
  }
});
