import { createHash, randomUUID } from "node:crypto";
import type { Agent as HttpAgent } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import type { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, ListPartsCommand,
  S3Client, UploadPartCommand, UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { S3Settings } from "@open-workspace/server-core/config";
import type { BlobStorage, BlobStores, PendingBlob, PendingState, StoredBlob } from "@open-workspace/server-core/storage";
import { checkedKey, checkedRange, verify } from "@open-workspace/server-core/storage/memory";

/*
 * Bytes in an S3-compatible object store, which several machines share (N1, decision 0017): SeaweedFS on one's own
 * machines, or a cloud's store. One prefix per area inside the bucket, one object per key. A pending object is a
 * multipart upload in a private staging prefix. Its completed bytes are verified before a conditional copy publishes
 * the visible key. A competing publication leaves the existing object intact.
 *
 * Every part but the last is PART bytes, which is also the granularity of a write that is not the last: S3 takes
 * no part below 5 MiB but the last, and 8 MiB is what Amazon's and Google's clients send by default.
 */

export const PART = 8 * 1024 * 1024;

export interface S3ClientOptions {
  httpAgent?: HttpAgent;
  httpsAgent?: HttpsAgent;
  requestTimeoutMs?: number;
}

/** The workspace's client for a store, with what the settings name. Request checksums only where S3 requires them, as most compatible stores ask. */
export function s3Client(settings: S3Settings, options?: S3ClientOptions) {
  return new S3Client({
    region: settings.region,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    forcePathStyle: settings.pathStyle,
    ...(settings.accessKeyId && settings.secretAccessKey ? { credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey } } : {}),
    ...(options?.httpAgent || options?.httpsAgent || options?.requestTimeoutMs !== undefined
      ? {
          requestHandler: {
            ...(options.httpAgent ? { httpAgent: options.httpAgent } : {}),
            ...(options.httpsAgent ? { httpsAgent: options.httpsAgent } : {}),
            ...(options.requestTimeoutMs !== undefined ? { requestTimeout: options.requestTimeoutMs } : {}),
          },
        }
      : {}),
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 3,
  });
}

const statusOf = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
const nameOf = (error: unknown) => (error as { name?: string })?.name ?? "";
const isMissing = (error: unknown) => ["NoSuchKey", "NotFound", "NoSuchUpload"].includes(nameOf(error)) || statusOf(error) === 404;
const gone = () => new WorkspaceError("not_found", "The upload is gone.");

/**
 * What the store said, as the workspace's refusal: a store that does not answer, or refuses the workspace's key, is
 * `unavailable` (design/cluster.md, section 14). The store's own words name no secret.
 */
function unavailable(error: unknown): never {
  if (error instanceof WorkspaceError) throw error;
  const status = statusOf(error);
  if (status === 412 || nameOf(error) === "ConditionalRequestConflict") throw new WorkspaceError("conflict", "This object key has already been committed.");
  const name = nameOf(error) || (error as { code?: string })?.code || "an error";
  throw new WorkspaceError("unavailable", `The object store ${status ? `answered ${status} (${name})` : `could not be reached (${name})`}.`);
}

interface Part { n: number; etag: string; size: number }

export interface S3Location {
  client: S3Client;
  bucket: string;
  /** Put in front of every key, without a slash at either end. */
  prefix?: string;
  /** Whether the stores own the client and destroy it when they close. */
  owned?: boolean;
  /** The store's address, for `where`; none for Amazon S3. */
  endpoint?: string;
}

export function s3BlobStores(location: S3Location): BlobStores {
  const { client, bucket } = location;
  return {
    kind: "s3",
    where: `bucket ${bucket}${location.prefix ? `/${location.prefix}` : ""} at ${location.endpoint ?? "Amazon S3"}`,
    area: (name) => s3Area(client, bucket, `${location.prefix ? `${location.prefix}/` : ""}${checkedKey(name)}/`),
    async ping() {
      await client.send(new HeadBucketCommand({ Bucket: bucket })).catch(unavailable);
    },
    async close() {
      if (location.owned) client.destroy();
    },
  };
}

function s3Area(client: S3Client, bucket: string, prefix: string): BlobStorage {
  const objectKey = (key: string) => `${prefix}${checkedKey(key)}`;
  const send = <T>(work: Promise<T>) => work.catch(unavailable);

  const stagingPrefix = `${prefix}.pending/`;
  const stageKey = (key: string, id: string) => `${stagingPrefix}${checkedKey(key)}/${checkedKey(id)}`;

  /** Copy only into an unused destination. AWS requires multipart copy above 5 GiB. */
  async function publish(source: string, dest: string, size: number, etag: string) {
    const copySource = [bucket, ...source.split("/")].map(encodeURIComponent).join("/");
    if (size <= 5 * 1024 ** 3) {
      await client.send(new CopyObjectCommand({ Bucket: bucket, Key: dest, CopySource: copySource, CopySourceIfMatch: etag, IfNoneMatch: "*" }));
      return;
    }
    const place = { Bucket: bucket, Key: dest };
    const { UploadId } = await client.send(new CreateMultipartUploadCommand(place));
    const upload = { ...place, UploadId };
    try {
      const parts: { PartNumber: number; ETag?: string }[] = [];
      // At most 10,000 parts, each no larger than S3's 5-GiB part limit.
      const step = Math.max(64 * 1024 ** 2, Math.ceil(size / 10_000));
      for (let from = 0; from < size; from += step) {
        const PartNumber = parts.length + 1;
        const result = await client.send(new UploadPartCopyCommand({ ...upload, PartNumber, CopySource: copySource,
          CopySourceIfMatch: etag, CopySourceRange: `bytes=${from}-${Math.min(from + step, size) - 1}` }));
        parts.push({ PartNumber, ETag: result.CopyPartResult!.ETag });
      }
      await client.send(new CompleteMultipartUploadCommand({ ...upload, IfNoneMatch: "*", MultipartUpload: { Parts: parts } }));
    } catch (error) {
      await client.send(new AbortMultipartUploadCommand(upload)).catch(() => undefined);
      throw error;
    }
  }

  /** The parts of an upload as the store has them: the run from the first that the next part follows. */
  async function partsOf(staging: string, upload: string) {
    const parts: Part[] = [];
    let marker: string | undefined;
    for (;;) {
      const page = await client.send(new ListPartsCommand({ Bucket: bucket, Key: staging, UploadId: upload, PartNumberMarker: marker }))
        .catch((error: unknown) => { if (isMissing(error)) throw gone(); return unavailable(error); });
      for (const part of page.Parts ?? []) parts.push({ n: part.PartNumber!, etag: part.ETag!, size: part.Size! });
      if (!page.IsTruncated) break;
      marker = page.NextPartNumberMarker;
    }
    parts.sort((a, b) => a.n - b.n);
    const run: Part[] = [];
    for (const part of parts) {
      if (part.n !== run.length + 1) break;
      run.push(part);
      // Only the last part may be smaller than PART; what follows a small one is not a part of this object.
      if (part.size < PART) break;
    }
    return run;
  }

  // Multipart parts and their completed object stay in a private prefix until the verified bytes are published.
  function handle(key: string, id: string, upload: string, parts: Part[]): PendingBlob {
    const staging = stageKey(key, id);
    const place = { Bucket: bucket, Key: staging, UploadId: upload };
    let state: PendingState = { key, offset: parts.reduce((sum, part) => sum + part.size, 0), store: { id, upload } };
    async function put(bytes: Buffer) {
      const n = parts.length + 1;
      const { ETag } = await send(client.send(new UploadPartCommand({
        ...place, PartNumber: n, Body: bytes, ContentLength: bytes.length,
      })));
      parts.push({ n, etag: ETag!, size: bytes.length });
      state = { ...state, offset: state.offset + bytes.length };
    }
    return {
      get state() { return state; },
      async write(bytes, options) {
        if (parts.length && parts.at(-1)!.size < PART) throw new WorkspaceError("conflict", "The upload already has its last bytes.");
        let pieces: Buffer[] = [];
        let size = 0;
        for await (const piece of bytes) {
          for (let start = 0; start < piece.length;) {
            const length = Math.min(piece.length - start, PART - size);
            pieces.push(Buffer.from(piece.subarray(start, start + length)));
            start += length;
            size += length;
            if (size === PART) {
              await put(Buffer.concat(pieces, size));
              pieces = [];
              size = 0;
            }
          }
        }
        if (options?.final && (size || !parts.length)) await put(Buffer.concat(pieces, size));
        return state;
      },
      async commit(expect) {
        if (!parts.length) await put(Buffer.alloc(0));
        // A resumed handle has no trustworthy digest. Read the actual staged bytes in both cases.
        const sealed = await client.send(new CompleteMultipartUploadCommand({ ...place,
          MultipartUpload: { Parts: parts.map(({ n, etag }) => ({ PartNumber: n, ETag: etag })) },
        })).catch((error: unknown) => { if (isMissing(error)) throw gone(); return unavailable(error); });
        try {
          const { Body } = await send(client.send(new GetObjectCommand({ Bucket: bucket, Key: staging, IfMatch: sealed.ETag })));
          const digest = createHash("sha256");
          let size = 0;
          for await (const chunk of Body as Readable) { digest.update(chunk as Buffer); size += (chunk as Buffer).length; }
          const facts = verify({ size, sha256: digest.digest("hex") }, expect);
          await send(publish(staging, objectKey(key), size, sealed.ETag!));
          return facts;
        } finally {
          // If cleanup fails, abandon() sweeps the sealed staging object. Do not turn a successful publication into a failed write.
          await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: staging })).catch(() => undefined);
        }
      },
      async abort() {
        await client.send(new AbortMultipartUploadCommand(place))
          .catch((error: unknown) => { if (!isMissing(error)) unavailable(error); });
      },
    };
  }

  const area: BlobStorage = {
    granularity: PART,
    async begin(key) {
      const id = randomUUID();
      const { UploadId } = await send(client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: stageKey(key, id) })));
      return handle(key, id, UploadId!, []);
    },
    async resume(state) {
      const { id, upload } = state.store;
      if (typeof id !== "string" || typeof upload !== "string") throw gone();
      return handle(state.key, id, upload, await partsOf(stageKey(state.key, id), upload));
    },
    async read(key, range) {
      if (range) checkedRange(range);
      const answer = await client.send(new GetObjectCommand({
        Bucket: bucket, Key: objectKey(key), ...(range ? { Range: `bytes=${range.start}-${range.end ?? ""}` } : {}),
      })).catch((error: unknown) => {
        if (statusOf(error) === 416) throw new WorkspaceError("invalid_input", "The byte range starts beyond the last byte.");
        if (isMissing(error)) throw new WorkspaceError("not_found", `There are no bytes under ${key}.`);
        return unavailable(error);
      });
      return answer.Body as Readable;
    },
    async stat(key) {
      const answer = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey(key) }))
        .catch((error: unknown) => { if (isMissing(error)) return undefined; return unavailable(error); });
      return answer && { key, size: answer.ContentLength ?? 0, modifiedAt: answer.LastModified?.getTime() ?? 0 };
    },
    async copy(from, to) {
      const source = objectKey(from);
      const destination = objectKey(to);
      const found = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: source }))
        .catch((error: unknown) => { if (!isMissing(error)) unavailable(error); });
      if (!found) return undefined;
      await send(publish(source, destination, found.ContentLength!, found.ETag!));
      return area.stat(to);
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey(key) }))
        .catch((error: unknown) => { if (!isMissing(error)) unavailable(error); });
    },
    async *list(): AsyncIterable<StoredBlob> {
      let token: string | undefined;
      do {
        const page = await send(client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, Delimiter: "/", ContinuationToken: token })));
        for (const object of page.Contents ?? []) {
          yield { key: object.Key!.slice(prefix.length), size: object.Size ?? 0, modifiedAt: object.LastModified?.getTime() ?? 0 };
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },
    async abandon(before) {
      let count = 0;
      // A process can stop after completing its private multipart object and before deleting it.
      let token: string | undefined;
      do {
        const page = await send(client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: stagingPrefix, ContinuationToken: token })));
        for (const object of page.Contents ?? []) {
          if (object.LastModified && object.LastModified.getTime() < before) {
            await send(client.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.Key! })));
            count++;
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      let keyMarker: string | undefined;
      let uploadMarker: string | undefined;
      for (;;) {
        const page = await send(client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker: keyMarker, UploadIdMarker: uploadMarker })));
        for (const upload of page.Uploads ?? []) {
          if ((upload.Initiated?.getTime() ?? 0) >= before) continue;
          await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: upload.Key!, UploadId: upload.UploadId! }))
            .catch((error: unknown) => { if (!isMissing(error)) unavailable(error); });
          count += 1;
        }
        if (!page.IsTruncated) break;
        keyMarker = page.NextKeyMarker;
        uploadMarker = page.NextUploadIdMarker;
      }
      return count;
    },
  };
  return area;
}
