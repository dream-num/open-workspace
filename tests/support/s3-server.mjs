// A stand-in for an S3-compatible object store, for the tests of shared storage (N1, connectors/storage): the
// requests the workspace's store and the Univer Server SDK's S3 stores make, answered the way Amazon S3 and SeaweedFS
// answer them, with buckets addressed in the path and the objects in memory. It checks that a request names the
// access key it was started with, and not the signature: a real store does that (connectors/storage/README.md says
// which stores have been run).
//
//   HEAD   /<bucket>                                   HeadBucket
//   PUT    /<bucket>                                   CreateBucket
//   GET    /<bucket>?list-type=2&prefix=…              ListObjectsV2
//   GET    /<bucket>?uploads&prefix=…                  ListMultipartUploads
//   POST   /<bucket>?delete                            DeleteObjects
//   PUT    /<bucket>/<key>                             PutObject, or CopyObject with x-amz-copy-source
//   GET    /<bucket>/<key>, HEAD                       GetObject with Range, HeadObject
//   DELETE /<bucket>/<key>                             DeleteObject
//   POST   /<bucket>/<key>?uploads                     CreateMultipartUpload
//   PUT    /<bucket>/<key>?partNumber=…&uploadId=…     UploadPart
//   GET    /<bucket>/<key>?uploadId=…                  ListParts
//   POST   /<bucket>/<key>?uploadId=…                  CompleteMultipartUpload; parts but the last are 5 MiB at least
//   DELETE /<bucket>/<key>?uploadId=…                  AbortMultipartUpload
//   GET    /_stand-in/requests                         what it was asked, in order: method, bucket, key and operation
//   GET    /_stand-in/objects?bucket=…                 what a bucket holds: each key with its size
//
// `node tests/support/s3-server.mjs` starts one on PORT, or a free port, with the buckets in BUCKETS (comma-separated,
// `workspace` without it) and the access key ACCESS_KEY_ID, and prints {"port":…} on its first line.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

export const STAND_IN_KEY = { accessKeyId: "stand-in-key", secretAccessKey: "stand-in-secret" };
const MIN_PART = 5 * 1024 * 1024;

const xmlEscape = (text) => String(text).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);
const element = (name, value) => `<${name}>${xmlEscape(value)}</${name}>`;
const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

function reply(response, status, body = "", headers = {}) {
  response.writeHead(status, { ...(body ? { "Content-Type": "application/xml" } : {}), ...headers });
  response.end(body);
}
function failure(response, status, code, message, method) {
  // A HEAD answer has no body: the client reads the status alone.
  reply(response, status, method === "HEAD" ? "" : `<?xml version="1.0" encoding="UTF-8"?><Error>${element("Code", code)}${element("Message", message)}</Error>`);
}

function read(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** The payload of a body sent with `aws-chunked` encoding: chunks of `<hex size>[;signature]\r\n<bytes>\r\n`, then trailers. */
function unchunked(body) {
  const parts = [];
  let at = 0;
  for (;;) {
    const end = body.indexOf("\r\n", at);
    if (end < 0) break;
    const size = parseInt(body.subarray(at, end).toString("latin1").split(";")[0], 16);
    if (!size) break;
    parts.push(body.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
  return Buffer.concat(parts);
}
async function payload(request) {
  const body = await read(request);
  const chunked = /aws-chunked/.test(request.headers["content-encoding"] ?? "") || /^STREAMING-/.test(request.headers["x-amz-content-sha256"] ?? "");
  return chunked ? unchunked(body) : body;
}

export async function startS3StandIn({ port = 0, buckets = ["workspace"], key = STAND_IN_KEY, beforeRequest } = {}) {
  /** bucket -> key -> { bytes, etag, contentType, modifiedAt } */
  const store = new Map(buckets.map((name) => [name, new Map()]));
  /** upload id -> { bucket, key, contentType, parts: Map<number, { bytes, etag }>, initiated } */
  const uploads = new Map();
  const requests = [];
  /** What a bucket holds: each key with its size. */
  const objects = (bucket) => Object.fromEntries([...(store.get(bucket) ?? new Map()).entries()].map(([name, object]) => [name, object.bytes.length]));

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://stand-in");
      if (beforeRequest) await beforeRequest(request.method, url.pathname);
      if (url.pathname === "/_stand-in/requests") return reply(response, 200, JSON.stringify(requests), { "Content-Type": "application/json" });
      if (url.pathname === "/_stand-in/objects") return reply(response, 200, JSON.stringify(objects(url.searchParams.get("bucket") ?? buckets[0])), { "Content-Type": "application/json" });
      const [, bucketName, ...rest] = url.pathname.split("/");
      const objectKey = rest.map(decodeURIComponent).join("/");
      const query = url.searchParams;
      const method = request.method;
      const operation = `${method} ${objectKey ? "object" : "bucket"}${[...query.keys()].filter((name) => ["uploads", "uploadId", "partNumber", "delete", "list-type"].includes(name)).map((name) => `?${name}`).join("")}`;
      requests.push({ method, bucket: bucketName, key: objectKey, operation });
      // The key the request is signed with must be the one the stand-in was given.
      const credential = /Credential=([^/]+)\//.exec(request.headers.authorization ?? "")?.[1] ?? query.get("X-Amz-Credential")?.split("/")[0];
      if (credential !== key.accessKeyId) return failure(response, 403, "InvalidAccessKeyId", "The access key is not one this store knows.", method);
      const bucket = store.get(bucketName);

      if (!objectKey) {
        if (method === "PUT") { if (!bucket) store.set(bucketName, new Map()); return reply(response, 200); }
        if (!bucket) return failure(response, 404, "NoSuchBucket", "The bucket does not exist.", method);
        if (method === "HEAD") return reply(response, 200);
        if (method === "GET" && query.has("uploads")) {
          const prefix = query.get("prefix") ?? "";
          const listed = [...uploads.entries()].filter(([, upload]) => upload.bucket === bucketName && upload.key.startsWith(prefix));
          return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><ListMultipartUploadsResult>${element("Bucket", bucketName)}${element("IsTruncated", "false")}${listed.map(([id, upload]) =>
            `<Upload>${element("Key", upload.key)}${element("UploadId", id)}${element("Initiated", new Date(upload.initiated).toISOString())}</Upload>`).join("")}</ListMultipartUploadsResult>`);
        }
        if (method === "GET") {
          const prefix = query.get("prefix") ?? "";
          const delimiter = query.get("delimiter");
          const max = Number(query.get("max-keys") ?? 1000);
          const after = query.get("continuation-token") ?? query.get("start-after") ?? "";
          const all = [...bucket.keys()].filter((name) => name.startsWith(prefix) && name > after).sort();
          const prefixes = new Set();
          const keys = [];
          for (const name of all) {
            const cut = delimiter ? name.indexOf(delimiter, prefix.length) : -1;
            if (cut >= 0) prefixes.add(name.slice(0, cut + delimiter.length)); else keys.push(name);
          }
          const page = keys.slice(0, max);
          const truncated = keys.length > max;
          return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${element("Name", bucketName)}${element("Prefix", prefix)}${element("KeyCount", page.length)}${element("MaxKeys", max)}${element("IsTruncated", String(truncated))}${truncated ? element("NextContinuationToken", page.at(-1)) : ""}${page.map((name) => {
            const object = bucket.get(name);
            return `<Contents>${element("Key", name)}${element("LastModified", new Date(object.modifiedAt).toISOString())}${element("ETag", `"${object.etag}"`)}${element("Size", object.bytes.length)}${element("StorageClass", "STANDARD")}</Contents>`;
          }).join("")}${[...prefixes].map((name) => `<CommonPrefixes>${element("Prefix", name)}</CommonPrefixes>`).join("")}</ListBucketResult>`);
        }
        if (method === "POST" && query.has("delete")) {
          const body = (await payload(request)).toString("utf8");
          const names = [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => match[1].replace(/&lt;|&gt;|&amp;|&apos;|&quot;/g, (entity) => ({ "&lt;": "<", "&gt;": ">", "&amp;": "&", "&apos;": "'", "&quot;": '"' })[entity]));
          for (const name of names) bucket.delete(name);
          return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${names.map((name) => `<Deleted>${element("Key", name)}</Deleted>`).join("")}</DeleteResult>`);
        }
        return failure(response, 405, "MethodNotAllowed", "The stand-in does not answer this request.", method);
      }

      if (!bucket) return failure(response, 404, "NoSuchBucket", "The bucket does not exist.", method);
      const uploadId = query.get("uploadId");
      if (method === "POST" && query.has("uploads")) {
        const id = randomUUID().replace(/-/g, "");
        uploads.set(id, { bucket: bucketName, key: objectKey, contentType: request.headers["content-type"] ?? "application/octet-stream", parts: new Map(), initiated: Date.now() });
        return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult>${element("Bucket", bucketName)}${element("Key", objectKey)}${element("UploadId", id)}</InitiateMultipartUploadResult>`);
      }
      if (uploadId) {
        const upload = uploads.get(uploadId);
        if (!upload || upload.bucket !== bucketName || upload.key !== objectKey) return failure(response, 404, "NoSuchUpload", "The upload does not exist.", method);
        if (method === "PUT") {
          const bytes = await payload(request);
          const etag = md5(bytes);
          upload.parts.set(Number(query.get("partNumber")), { bytes, etag });
          return reply(response, 200, "", { ETag: `"${etag}"` });
        }
        if (method === "GET") {
          const parts = [...upload.parts.entries()].sort(([a], [b]) => a - b);
          return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult>${element("Bucket", bucketName)}${element("Key", objectKey)}${element("UploadId", uploadId)}${element("IsTruncated", "false")}${parts.map(([number, part]) =>
            `<Part>${element("PartNumber", number)}${element("ETag", `"${part.etag}"`)}${element("Size", part.bytes.length)}${element("LastModified", new Date().toISOString())}</Part>`).join("")}</ListPartsResult>`);
        }
        if (method === "DELETE") { uploads.delete(uploadId); return reply(response, 204); }
        if (method === "POST") {
          const body = (await payload(request)).toString("utf8");
          const named = [...body.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((match) => ({
            number: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(match[1])?.[1]), etag: /<ETag>(?:&quot;|")?([^<&"]+)(?:&quot;|")?<\/ETag>/.exec(match[1])?.[1],
          }));
          const parts = named.map(({ number, etag }) => ({ number, etag, part: upload.parts.get(number) }));
          if (!parts.length || parts.some(({ part, etag }) => !part || part.etag !== etag)) return failure(response, 400, "InvalidPart", "A part named is not one that was uploaded.", method);
          if (parts.some(({ number }, index) => index > 0 && number <= parts[index - 1].number)) return failure(response, 400, "InvalidPartOrder", "The parts are not in order.", method);
          if (parts.slice(0, -1).some(({ part }) => part.bytes.length < MIN_PART)) return failure(response, 400, "EntityTooSmall", "A part but the last is smaller than 5 MiB.", method);
          if (request.headers["if-none-match"] === "*" && bucket.has(objectKey)) return failure(response, 412, "PreconditionFailed", "The destination already exists.", method);
          const bytes = Buffer.concat(parts.map(({ part }) => part.bytes));
          const etag = `${md5(Buffer.concat(parts.map(({ part }) => Buffer.from(part.etag, "hex"))))}-${parts.length}`;
          bucket.set(objectKey, { bytes, etag, contentType: upload.contentType, modifiedAt: Date.now() });
          uploads.delete(uploadId);
          return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult>${element("Bucket", bucketName)}${element("Key", objectKey)}${element("ETag", `"${etag}"`)}</CompleteMultipartUploadResult>`);
        }
      }
      if (method === "PUT") {
        const source = request.headers["x-amz-copy-source"];
        if (source) {
          const [sourceBucket, ...sourceKey] = decodeURIComponent(String(source).replace(/^\//, "").split("?")[0]).split("/");
          const original = store.get(sourceBucket)?.get(sourceKey.join("/"));
          if (!original) return failure(response, 404, "NoSuchKey", "The object to copy does not exist.", method);
          if (request.headers["if-none-match"] === "*" && bucket.has(objectKey)) return failure(response, 412, "PreconditionFailed", "The destination already exists.", method);
          const copy = { ...original, modifiedAt: Date.now() };
          bucket.set(objectKey, copy);
          return reply(response, 200, `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult>${element("ETag", `"${copy.etag}"`)}${element("LastModified", new Date(copy.modifiedAt).toISOString())}</CopyObjectResult>`);
        }
        const bytes = await payload(request);
        const etag = md5(bytes);
        bucket.set(objectKey, { bytes, etag, contentType: request.headers["content-type"] ?? "application/octet-stream", modifiedAt: Date.now() });
        return reply(response, 200, "", { ETag: `"${etag}"` });
      }
      const object = bucket.get(objectKey);
      if (method === "DELETE") { bucket.delete(objectKey); return reply(response, 204); }
      if (!object) return failure(response, 404, "NoSuchKey", "The object does not exist.", method);
      const headers = {
        "Content-Type": object.contentType, ETag: `"${object.etag}"`, "Last-Modified": new Date(object.modifiedAt).toUTCString(), "Accept-Ranges": "bytes",
      };
      if (method === "HEAD") return reply(response, 200, "", { ...headers, "Content-Length": object.bytes.length });
      if (method === "GET") {
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
        if (range) {
          const start = Number(range[1]);
          const end = Math.min(range[2] ? Number(range[2]) : object.bytes.length - 1, object.bytes.length - 1);
          if (start >= object.bytes.length) return failure(response, 416, "InvalidRange", "The range is outside the object.", method);
          response.writeHead(206, { ...headers, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${object.bytes.length}` });
          return response.end(object.bytes.subarray(start, end + 1));
        }
        response.writeHead(200, { ...headers, "Content-Length": object.bytes.length });
        return response.end(object.bytes);
      }
      return failure(response, 405, "MethodNotAllowed", "The stand-in does not answer this request.", method);
    } catch (error) {
      if (!response.headersSent) failure(response, 500, "InternalError", error instanceof Error ? error.message : String(error), request.method);
      else response.destroy();
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address();
  return {
    port: bound, url: `http://127.0.0.1:${bound}`,
    /** What it holds, by bucket: the keys and their sizes. */
    objects,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const standIn = await startS3StandIn({
    port: Number(process.env.PORT ?? 0),
    buckets: (process.env.BUCKETS ?? "workspace").split(",").map((name) => name.trim()).filter(Boolean),
    key: { ...STAND_IN_KEY, ...(process.env.ACCESS_KEY_ID ? { accessKeyId: process.env.ACCESS_KEY_ID } : {}) },
  });
  console.log(JSON.stringify({ port: standIn.port }));
}
