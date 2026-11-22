import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before } from "node:test";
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

blobStorageContract("object store", async () => ({
  stores: openBlobStores({
    kind: "s3",
    s3: { ...objectStore, region: "us-east-1", prefix: "contract", pathStyle: true },
  }, "").stores,
}));
