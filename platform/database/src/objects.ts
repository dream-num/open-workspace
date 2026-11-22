import { existsSync } from "node:fs";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import type { S3Client } from "@aws-sdk/client-s3";
import { FileError, type IFileBlobStore } from "@univerjs-pro/collaboration-file-service";
import { S3FileBlobStore } from "@univerjs-pro/collaboration-file-blob-s3";

/*
 * The object store the deployment keeps bytes in (WORKSPACE_STORAGE=s3, N1), as the Univer Server SDK's own S3
 * stores take it: the workspace's client, its bucket, and a prefix of the SDK's own beside the workspace's areas.
 */
export interface CollaborationObjects {
  client: S3Client;
  bucket: string;
  /** The deployment's prefix, without a slash at either end. */
  prefix?: string;
}

/** The SDK's place in the bucket: `univer/files` for the files it converts, `univer/blocks` for the blocks of sheets. */
export const univerPrefix = (objects: CollaborationObjects, name: "files" | "blocks") => [objects.prefix, "univer", name].filter(Boolean).join("/");

/**
 * Before S3, file records held the file id as their blob key. Moving the bytes keeps those records intact.
 * The SDK writes new records with the complete object key. Both kinds download through the File Endpoint.
 */
export function univerFileBlobs(objects: CollaborationObjects): (directory: string) => IFileBlobStore {
  const prefix = univerPrefix(objects, "files");
  const remote = new S3FileBlobStore({ client: objects.client, bucket: objects.bucket, prefix });
  return (directory) => ({
    put: (input, context) => remote.put(input, context),
    async open(key, context) {
      if (key.includes("/")) return remote.open(key, context);
      try {
        return await remote.open(`${prefix}/${key}`, context);
      } catch (error) {
        // During a move the original server can still serve a local file that has yet to be copied.
        if (!(error instanceof FileError && error.code === "FILE_NOT_FOUND")) throw error;
        if (!existsSync(directory)) throw error;
        return new LocalFileBlobStore({ directory }).open(key, context);
      }
    },
    async delete(key, context) {
      if (key.includes("/")) return remote.delete(key, context);
      await remote.delete(`${prefix}/${key}`, context);
      if (existsSync(directory)) await new LocalFileBlobStore({ directory }).delete(key, context);
    },
    dispose: () => remote.dispose(),
  });
}
