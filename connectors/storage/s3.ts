import { createHash, type Hash } from "node:crypto";
import type { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, ListPartsCommand,
  PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { S3Settings } from "@open-workspace/server-core/config";
import type { BlobFacts, BlobStorage, BlobStores, PendingBlob, PendingState, StoredBlob } from "@open-workspace/server-core/storage";
import { checkedKey, verify } from "@open-workspace/server-core/storage/memory";

/*
 * Bytes in an S3-compatible object store, which several machines share (N1, decision 0017): SeaweedFS on one's own
 * machines, or a cloud's store. One prefix per area inside the bucket, one object per key. A pending object is a
 * multipart upload, whose parts nobody can read until it is completed, or, for an object smaller than a part, bytes
 * held until the commit puts them whole; a key therefore never names half an object.
 *
 * Every part but the last is PART bytes, which is also the granularity of a write that is not the last: S3 takes
 * no part below 5 MiB but the last, and 8 MiB is what Amazon's and Google's clients send by default.
 */

export const PART = 8 * 1024 * 1024;

/** The workspace's client for a store, with what the settings name. Request checksums only where S3 requires them, as most compatible stores ask. */
export function s3Client(settings: S3Settings) {
  return new S3Client({
    region: settings.region,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    forcePathStyle: settings.pathStyle,
    ...(settings.accessKeyId && settings.secretAccessKey ? { credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey } } : {}),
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

  /** The parts of an upload as the store has them: the run from the first that the next part follows. */
  async function partsOf(key: string, upload: string) {
    const parts: Part[] = [];
    let marker: string | undefined;
    for (;;) {
      const page = await client.send(new ListPartsCommand({ Bucket: bucket, Key: objectKey(key), UploadId: upload, PartNumberMarker: marker }))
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

  /**
   * A pending object. `hash` holds the SHA-256 of the parts this handle wrote from the first byte; picked up again
   * from a recorded state it has none, and the object is read through after it is completed.
   */
  function handle(key: string, upload: string | undefined, parts: Part[], hash: Hash | undefined): PendingBlob {
    const kept = () => parts.reduce((sum, part) => sum + part.size, 0);
    // The bytes of an object smaller than a part, put whole at the commit.
    let tail: Buffer | undefined;
    let state: PendingState = { key, offset: kept(), store: { upload, parts } };
    const record = () => { state = { key, offset: kept() + (tail?.length ?? 0), store: { ...(upload ? { upload } : {}), parts: [...parts] } }; };
    async function put(bytes: Buffer) {
      if (!upload) {
        upload = (await send(client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: objectKey(key) })))).UploadId!;
      }
      const n = parts.length + 1;
      const next = hash?.copy().update(bytes);
      const { ETag } = await send(client.send(new UploadPartCommand({
        Bucket: bucket, Key: objectKey(key), UploadId: upload, PartNumber: n, Body: bytes, ContentLength: bytes.length,
      })));
      parts.push({ n, etag: ETag!, size: bytes.length });
      hash = next;
      record();
    }
    return {
      get state() { return state; },
      async write(bytes, options) {
        if (tail) throw new WorkspaceError("conflict", "The upload already has its last bytes.");
        let buffered: Buffer[] = [];
        let size = 0;
        // Bytes after the last whole part are kept only by the last write: a write that breaks off loses them, and
        // the offset says where to send from again.
        for await (const piece of bytes) {
          buffered.push(Buffer.from(piece));
          size += piece.length;
          while (size >= PART) {
            const all = Buffer.concat(buffered);
            buffered = size > PART ? [all.subarray(PART)] : [];
            size -= PART;
            await put(all.subarray(0, PART));
          }
        }
        if (options?.final) {
          const rest = Buffer.concat(buffered);
          if (upload) {
            if (rest.length) await put(rest);
          } else {
            tail = rest;
            record();
          }
        }
        return state;
      },
      async commit(expect) {
        if (!upload) {
          // Smaller than a part: verified in memory, then put whole.
          if (!tail) throw new WorkspaceError("not_found", "The last bytes of the upload are gone: send them again.");
          const facts = verify({ size: tail.length, sha256: createHash("sha256").update(tail).digest("hex") }, expect);
          await send(client.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey(key), Body: tail, ContentLength: tail.length })));
          tail = undefined;
          return facts;
        }
        const size = kept();
        // What can be checked before the object exists is checked first, so that a wrong one is never readable.
        let facts: BlobFacts | undefined = hash ? { size, sha256: hash.digest("hex") } : undefined;
        hash = undefined;
        try {
          verify(facts ?? { size, sha256: "" }, facts ? expect : { size: expect?.size });
        } catch (error) {
          await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: objectKey(key), UploadId: upload })).catch(() => undefined);
          throw error;
        }
        await client.send(new CompleteMultipartUploadCommand({
          Bucket: bucket, Key: objectKey(key), UploadId: upload,
          MultipartUpload: { Parts: parts.map(({ n, etag }) => ({ PartNumber: n, ETag: etag })) },
        })).catch((error: unknown) => { if (isMissing(error)) throw gone(); return unavailable(error); });
        if (!facts) {
          const digest = createHash("sha256");
          let read = 0;
          for await (const chunk of await area.read(key)) { digest.update(chunk as Buffer); read += (chunk as Buffer).length; }
          facts = { size: read, sha256: digest.digest("hex") };
          try {
            verify(facts, expect);
          } catch (error) {
            await send(client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey(key) })));
            throw error;
          }
        }
        return facts;
      },
      async abort() {
        tail = undefined;
        if (!upload) return;
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: objectKey(key), UploadId: upload }))
          .catch((error: unknown) => { if (!isMissing(error)) unavailable(error); });
      },
    };
  }

  const area: BlobStorage = {
    granularity: PART,
    async begin(key) {
      checkedKey(key);
      return handle(key, undefined, [], createHash("sha256"));
    },
    async resume(state) {
      checkedKey(state.key);
      const upload = typeof state.store.upload === "string" ? state.store.upload : undefined;
      // The store says what was kept: more than recorded when the process ended between a part and its record.
      return handle(state.key, upload, upload ? await partsOf(state.key, upload) : [], undefined);
    },
    async read(key, range) {
      const answer = await client.send(new GetObjectCommand({
        Bucket: bucket, Key: objectKey(key), ...(range ? { Range: `bytes=${range.start}-${range.end ?? ""}` } : {}),
      })).catch((error: unknown) => {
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
      const copied = await client.send(new CopyObjectCommand({ Bucket: bucket, Key: objectKey(to), CopySource: encodeURI(`${bucket}/${objectKey(from)}`) }))
        .then(() => true, (error: unknown) => { if (isMissing(error)) return false; return unavailable(error); });
      return copied ? area.stat(to) : undefined;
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
