import { fileURLToPath } from "node:url";
import { readConfig } from "@open-workspace/server-core/config";
import type { BlobStores } from "@open-workspace/server-core/storage";
import { openBlobStores } from "./index.ts";
import { localBlobStores } from "./local.ts";

/*
 * Copies the bytes a deployment kept in its data directory into the object store it is about to use (N1, decision
 * 0047), before the server starts with WORKSPACE_STORAGE=s3. Every committed object of each area goes under the same
 * key; one the store already has at the same size is left. Nothing in the data directory is changed, so the server
 * can go back to it until the move is trusted. The files the Univer SDK converted are not moved: they are made again.
 *
 *   WORKSPACE_STORAGE=s3 WORKSPACE_S3_BUCKET=… WORKSPACE_S3_ENDPOINT=… pnpm storage:move
 */

/** The areas of the data directory that hold the bytes rows name: Drive's. */
export const MOVED_AREAS = ["blobs"];

export async function moveBytes(from: BlobStores, to: BlobStores, areas = MOVED_AREAS) {
  const report: { area: string; copied: number; kept: number; bytes: number }[] = [];
  for (const name of areas) {
    const source = from.area(name);
    const target = to.area(name);
    const done = { area: name, copied: 0, kept: 0, bytes: 0 };
    for await (const { key, size } of source.list()) {
      if ((await target.stat(key))?.size === size) { done.kept += 1; continue; }
      const pending = await target.begin(key);
      try {
        await pending.write(await source.read(key), { final: true });
        await pending.commit({ size });
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
      done.copied += 1;
      done.bytes += size;
    }
    report.push(done);
  }
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = readConfig();
  if (config.storage.kind !== "s3") {
    console.error("Set WORKSPACE_STORAGE=s3 and the object store's settings (WORKSPACE_S3_BUCKET and the others) to move the bytes there.");
    process.exit(1);
  }
  const target = openBlobStores(config.storage, config.data).stores;
  try {
    await target.ping();
    for (const { area, copied, kept, bytes } of await moveBytes(localBlobStores(config.data), target)) {
      console.info(`${area}: ${copied} copied (${bytes} bytes), ${kept} already there, into ${target.where}.`);
    }
  } catch (error) {
    console.error(`The bytes were not all moved: ${error instanceof Error ? error.message : String(error)}. Run the command again; what is there is kept.`);
    process.exitCode = 1;
  } finally {
    await target.close();
  }
}
