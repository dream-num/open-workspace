import type { StorageSettings } from "@open-workspace/server-core/config";
import type { BlobStorage, BlobStores } from "@open-workspace/server-core/storage";
import { localBlobStores } from "./local.ts";
import { s3BlobStores, s3Client, type S3Location } from "./s3.ts";

/*
 * The store of bytes the deployment's settings choose (WORKSPACE_STORAGE): the data directory, or an S3-compatible
 * object store. With an object store, its client and place are handed on as well, so that the Univer Server SDK
 * keeps its files and sheet blocks in the same bucket, each under a prefix of its own.
 */
export interface OpenedStores {
  stores: BlobStores;
  /** The object store, for the Univer Server SDK's own S3 stores; none for the data directory. */
  objects?: Omit<S3Location, "owned">;
}

// Include disabled modules in offline copies. An allowlist excludes deployment keys,
// the external revocation journal and exports sent to a customer-selected bucket.
export const workspaceAreas = [
  "blobs", "brand", "agent-faces", "agent-voice", "chat-voice", "chat-avatars", "chat-emoji", "chat-link-previews",
  "covers", "exports", "imports", "learning-exports", "learning-exports-s3", "recording", "recording-speech",
] as const;

/** Both offline moves and backups use the same destinations. Preserve historical backup area names. */
export function objectAreas({ stores, objects }: OpenedStores) {
  if (!objects) throw new Error("The configured store must be S3.");
  const sdk = s3BlobStores({ ...objects, prefix: [objects.prefix, "univer"].filter(Boolean).join("/") });
  const areas: Record<string, BlobStorage> = {};
  for (const name of workspaceAreas) areas[name] = stores.area(name);
  areas["univer-files"] = sdk.area("files");
  areas["univer-blocks"] = sdk.area("blocks");
  return areas;
}

export function openBlobStores(storage: StorageSettings, data: string): OpenedStores {
  if (storage.kind === "local") return { stores: localBlobStores(data) };
  const { s3 } = storage;
  const objects = { client: s3Client(s3), bucket: s3.bucket, ...(s3.prefix ? { prefix: s3.prefix } : {}), ...(s3.endpoint ? { endpoint: s3.endpoint } : {}) };
  return { stores: s3BlobStores({ ...objects, owned: true }), objects };
}

export { localBlobStores } from "./local.ts";
export { PART, s3BlobStores, s3Client, type S3Location } from "./s3.ts";

/** The connector's skills for the server's registry (server-core/server-skills.ts): where bytes are kept and how to move them. */
export const storageSkills = new URL("./skills/", import.meta.url);
