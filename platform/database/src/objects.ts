import type { S3Client } from "@aws-sdk/client-s3";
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

/** The SDK's File Service keeps its uploads and results here. Downloads go through its proxy route: no direct links. */
export const univerFileBlobs = (objects: CollaborationObjects) =>
  new S3FileBlobStore({ client: objects.client, bucket: objects.bucket, prefix: univerPrefix(objects, "files") });
