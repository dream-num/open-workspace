import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import type { FileView, UploadSession } from "@open-workspace/core/files";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Resumable uploads (K4) on both stores: a file sent in parts, each answered with how much is kept; one broken off at
 * half goes on from there and not from the start; a part from elsewhere is refused with where to go on from; the
 * bytes are checked against the size and SHA-256 announced; and only whoever began an upload, while they may still
 * edit the file, sends its parts.
 */

const standInPath = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
let standIn: { url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn?.stop());

const MiB = 1024 * 1024;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const variables = (store: "local" | "s3"): Record<string, string> => store === "local" ? {} : {
  WORKSPACE_STORAGE: "s3", WORKSPACE_S3_ENDPOINT: standIn.url, WORKSPACE_S3_BUCKET: "workspace", WORKSPACE_S3_PREFIX: `k4-${Date.now()}`,
  WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
};

async function on(context: TestContext, store: "local" | "s3") {
  const server = await accountsServer(context, variables(store));
  await server.server.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (server.server.app.server.address() as AddressInfo).port;
  const json = (who: Headers) => ({ ...who, "content-type": "application/json" });
  const part = (who: Headers, upload: UploadSession, bytes: Buffer, start: number) => server.call("PUT", routes.fileUpload(upload.fileId, upload.id), bytes as unknown as string,
    { ...who, "content-type": "application/octet-stream", "content-range": `bytes ${start}-${start + bytes.length - 1}/${upload.size}` });
  /** Sends `length` bytes of a part over a real connection and drops it after `after` of them, as a network does. */
  const brokenPart = (who: Headers, upload: UploadSession, bytes: Buffer, start: number, length: number, after: number) => new Promise<void>((resolve) => {
    const sent = httpRequest({
      host: "127.0.0.1", port, method: "PUT", path: routes.fileUpload(upload.fileId, upload.id),
      headers: { ...who, host: "127.0.0.1:4999", "content-type": "application/octet-stream", "content-length": String(length), "content-range": `bytes ${start}-${start + length - 1}/${upload.size}` },
    });
    sent.on("error", () => resolve());
    sent.write(bytes.subarray(start, start + after), () => setTimeout(() => { sent.destroy(); resolve(); }, 100));
  });
  async function begin(who: Headers, bytes: Buffer, announced = sha256(bytes)) {
    const file = (await server.call("POST", routes.files, { kind: "upload", name: "Survey.bin", mediaType: "application/octet-stream", parentId: null }, json(who))).body as FileView;
    const begun = await server.call("POST", routes.fileUploads(file.id), { size: bytes.length, sha256: announced }, json(who));
    assert.equal(begun.status, 201, JSON.stringify(begun.body));
    return { file, upload: begun.body as UploadSession };
  }
  return { ...server, json, part, brokenPart, begin };
}

for (const store of ["local", "s3"] as const) {
  test(`K4 on the ${store === "local" ? "data directory" : "object store"}: an upload broken off at half goes on from there`, async (context) => {
    const { call, person, part, brokenPart, begin } = await on(context, store);
    const ada = await person("ada", "member");
    const bytes = randomBytes(20 * MiB + 12_345);
    const { file, upload } = await begin(ada, bytes);
    assert.equal(upload.offset, 0);
    assert.equal(upload.chunkSize, 8 * MiB);
    assert.ok(upload.expiresAt > Date.now() + 6 * 24 * 60 * 60 * 1000, "it can go on for a week");
    let sent = 0;

    // The first part is kept whole.
    const first = await part(ada, upload, bytes.subarray(0, upload.chunkSize), 0);
    sent += upload.chunkSize;
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.offset, upload.chunkSize);

    // The second breaks off at half of the file: what the store kept of it stands, and nothing before it is sent again.
    const half = bytes.length / 2 - upload.chunkSize;
    await brokenPart(ada, upload, bytes, upload.chunkSize, upload.chunkSize, Math.floor(half));
    sent += Math.floor(half);
    let status: UploadSession | undefined;
    for (let tries = 0; tries < 50; tries++) {
      await wait(100);
      status = (await call("GET", routes.fileUpload(file.id, upload.id), undefined, ada)).body as UploadSession;
      if (status.offset === (store === "local" ? upload.chunkSize + Math.floor(half) : upload.chunkSize)) break;
    }
    // The data directory keeps every byte that arrived; the object store whole parts.
    assert.equal(status!.offset, store === "local" ? upload.chunkSize + Math.floor(half) : upload.chunkSize);
    assert.ok(status!.offset >= upload.chunkSize);

    // A part from anywhere else is refused, with where to go on from.
    const elsewhere = await part(ada, upload, bytes.subarray(0, 10), 0);
    assert.equal(elsewhere.status, 409);
    assert.equal(elsewhere.body.offset, status!.offset);

    // The rest follows from there.
    let offset = status!.offset;
    let last: { status: number; body: UploadSession } | undefined;
    while (offset < bytes.length) {
      const next = bytes.subarray(offset, Math.min(bytes.length, offset + upload.chunkSize));
      last = await part(ada, upload, next, offset);
      assert.equal(last.status, 200, JSON.stringify(last.body));
      sent += next.length;
      offset = last.body.offset;
    }
    assert.equal(last!.body.file?.id, file.id);
    assert.equal(last!.body.file?.size, bytes.length);
    assert.ok(sent < bytes.length * 1.5, `${sent} bytes were sent for a file of ${bytes.length}`);
    const content = await call("GET", routes.fileContent(file.id), undefined, ada);
    assert.equal(content.status, 200);
    assert.equal(Number(content.headers["content-length"]), bytes.length);
    // The session ends with the upload.
    assert.equal((await call("GET", routes.fileUpload(file.id, upload.id), undefined, ada)).status, 404);
  });
}

test("K4: the bytes must be the ones announced, and only their uploader, while allowed, sends them", async (context) => {
  const { call, person, part, begin, capability, json } = await on(context, "local");
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const bytes = randomBytes(3000);

  // Announced with another hash: the last part is refused, and the file keeps nothing.
  const wrong = await begin(ada, bytes, sha256(randomBytes(10)));
  const refused = await part(ada, wrong.upload, bytes, 0);
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /SHA-256/);
  assert.equal((await call("GET", routes.fileContent(wrong.file.id), undefined, ada)).status, 204);

  // A part that names bytes beyond the file is refused.
  const edge = await begin(ada, bytes);
  const beyond = await call("PUT", routes.fileUpload(edge.file.id, edge.upload.id), "x", { ...ada, "content-type": "application/octet-stream", "content-range": `bytes 0-${bytes.length}/${bytes.length}` });
  assert.equal(beyond.status, 400);

  // Someone else's upload is not found, and a file one may not edit takes none.
  const { file, upload } = await begin(ada, bytes);
  assert.equal((await part(grace, upload, bytes, 0)).status, 404);
  assert.equal((await call("GET", routes.fileUpload(file.id, upload.id), undefined, grace)).status, 404);
  assert.equal((await call("POST", routes.fileUploads(file.id), { size: 10 }, json(grace))).status, 404);
  // Larger than the workspace takes.
  assert.equal((await call("POST", routes.fileUploads(file.id), { size: 2 * 1024 * MiB }, json(ada))).status, 413);

  // Access taken away between parts: the next part is refused.
  assert.equal((await capability("drive.access.grant", { id: file.id, subject: { kind: "user", id: "grace" }, role: "editor" }, ada)).status, 200);
  const graces = (await call("POST", routes.fileUploads(file.id), { size: bytes.length }, json(grace))).body as UploadSession;
  assert.equal((await part(grace, graces, bytes.subarray(0, 1000), 0)).body.offset, 1000);
  assert.equal((await capability("drive.access.revoke", { id: file.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
  assert.ok([403, 404].includes((await part(grace, graces, bytes.subarray(1000), 1000)).status));

  // Given up, an upload is gone; an empty file is one part with no bytes.
  assert.equal((await call("DELETE", routes.fileUpload(file.id, upload.id), undefined, ada)).status, 204);
  assert.equal((await call("GET", routes.fileUpload(file.id, upload.id), undefined, ada)).status, 404);
  const empty = await begin(ada, Buffer.alloc(0));
  const done = await call("PUT", routes.fileUpload(empty.file.id, empty.upload.id), "", { ...ada, "content-type": "application/octet-stream", "content-range": "bytes */0" });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.file.size, 0);
});
