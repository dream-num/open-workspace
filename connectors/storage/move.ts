import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig } from "@open-workspace/server-core/config";
import type { BlobFacts, BlobStorage } from "@open-workspace/server-core/storage";
import { localBlobStores, objectAreas, openBlobStores, type OpenedStores } from "./index.ts";

/** Copy the same object namespaces on both paths, including the SDK's separate prefix. */
export async function* moveLocalAreas(directory: string, destination: OpenedStores) {
  const areas = objectAreas(destination);
  const source = localBlobStores(directory);
  try {
    await destination.stores.ping();
    for (const [name, target] of Object.entries(areas)) {
      // SQLite and existing PG installations keep their sheet blocks in their database.
      if (name === "univer-blocks") continue;
      const area = name === "univer-files" ? "files" : name;
      yield { area, ...await moveBytes(area, source.area(area), target) };
    }
  } finally {
    await source.close();
  }
}

const legacyDriveUpload = /^[A-Za-z0-9_-]{1,80}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/i;

async function digest(store: BlobStorage, key: string): Promise<BlobFacts> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of await store.read(key)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

/** Copy committed bytes under their original keys. Read back every destination, including objects from an earlier run. */
export async function moveBytes(area: string, source: BlobStorage, target: BlobStorage) {
  const report = { copied: 0, kept: 0, bytes: 0, verifiedBytes: 0 };
  for await (const { key, size } of source.list()) {
    // Drive before N1 staged each PUT beside committed files as <file id>.<request UUID>.part.
    if (area === "blobs" && legacyDriveUpload.test(key)) continue;
    const expected = await digest(source, key);
    if (expected.size !== size) throw new Error(`Source blob ${key} changed during the move. Stop the server and retry.`);
    const existing = await target.stat(key);
    if (!existing) {
      const pending = await target.begin(key);
      try {
        await pending.write(await source.read(key), { final: true });
        await pending.commit(expected);
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
    }
    const actual = await digest(target, key);
    if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
      throw new Error(`Verification failed for destination blob ${key}. Check its contents before retrying.`);
    }
    report.verifiedBytes += actual.size;
    if (existing) report.kept++;
    else {
      report.copied++;
      report.bytes += expected.size;
    }
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    console.log("Usage: WORKSPACE_STORAGE=s3 WORKSPACE_S3_BUCKET=<bucket> pnpm storage:move\n\nCopy and verify local file blobs from WORKSPACE_DATA (default .data) into the configured S3-compatible object store.");
    process.exit(0);
  }
  try {
    const config = readConfig();
    if (config.storage.kind !== "s3") throw new Error("Set WORKSPACE_STORAGE=s3 and configure the destination bucket.");
    if (!(await stat(config.data)).isDirectory()) throw new Error("WORKSPACE_DATA must name the source data directory.");
    const opened = openBlobStores(config.storage, config.data);
    try {
      for await (const { area, copied, kept, bytes } of moveLocalAreas(config.data, opened)) {
        console.log(`${area} verified: ${copied} copied (${bytes} bytes), ${kept} already present.`);
      }
    } finally {
      await opened.stores.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
