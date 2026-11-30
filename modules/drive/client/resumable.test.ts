import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { uploadInParts } from "./resumable.ts";
import { sha256Stream } from "@open-workspace/client-core/sha256";

/*
 * The page's side of a resumable upload (K4), against a server that keeps what it is sent and a connection that
 * drops: the page asks the offset kept and goes on from there. The server's side is tested in
 * modules/drive/server/uploads.test.ts and, through HTTP, in apps/api/src/uploads.test.ts.
 */

test("K4: the page's SHA-256 in pieces is the SHA-256 of the whole", () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_003]) {
    const bytes = randomBytes(size);
    const hash = sha256Stream();
    for (let at = 0; at < size; at += 37) hash.update(bytes.subarray(at, at + 37));
    assert.equal(hash.digest(), createHash("sha256").update(bytes).digest("hex"), `${size} bytes`);
  }
});

/** A server that keeps whole parts of `granularity` bytes, as the workspace's protocol says. */
function server(granularity: number, drops: Set<number>) {
  let kept = Buffer.alloc(0);
  let size = 0;
  let declared = "";
  const patches: number[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (init?.method === "POST") {
      const start = JSON.parse(String(init.body));
      size = start.size;
      declared = start.sha256;
      return Response.json({ id: "u", url: "/workspace-api/uploads/u", size, offset: 0, partSize: granularity, expiresAt: 0, finished: false, fileId: "f" }, { status: 201 });
    }
    assert.equal(url, "https://workspace.test/workspace-api/uploads/u");
    if (init?.method === "HEAD") return new Response(null, { status: 200, headers: { "Upload-Offset": String(kept.length) } });
    const offset = Number((init?.headers as Record<string, string>)["Upload-Offset"]);
    patches.push(offset);
    if (offset !== kept.length) return new Response(null, { status: 409, headers: { "Upload-Offset": String(kept.length) } });
    const bytes = Buffer.from(await (init!.body as Blob).arrayBuffer());
    if (drops.delete(offset)) {
      // Half of it arrived before the connection dropped; the server keeps the whole parts of that.
      const half = bytes.subarray(0, Math.floor(bytes.length / 2));
      kept = Buffer.concat([kept, half.subarray(0, Math.floor(half.length / granularity) * granularity)]);
      throw new TypeError("Failed to fetch");
    }
    kept = Buffer.concat([kept, bytes]);
    if (kept.length < size) return new Response(null, { status: 204, headers: { "Upload-Offset": String(kept.length) } });
    assert.equal(createHash("sha256").update(kept).digest("hex"), declared);
    return Response.json({ id: "f", name: "Survey.bin", kind: "upload", parentId: null, createdAt: 1, modifiedAt: 1, size }, { status: 200 });
  };
  return { fetch, patches, kept: () => kept };
}

for (const granularity of [1, 1024 * 1024]) {
  test(`K4: the page goes on from the offset the server kept after a dropped connection (parts of ${granularity} bytes)`, async () => {
    const bytes = randomBytes(8 * 1024 * 1024 * 2 + 300_000);
    const second = 8 * 1024 * 1024;
    const remote = server(granularity, new Set([second]));
    const waits: number[] = [];
    const retries: number[] = [];
    const progress: number[] = [];
    const file = await uploadInParts(new Blob([bytes]), {
      name: "Survey.bin", parentId: null, fetch: remote.fetch as typeof fetch, origin: "https://workspace.test",
      wait: async (milliseconds) => { waits.push(milliseconds); }, onRetry: (sent) => retries.push(sent), onProgress: (sent) => progress.push(sent),
    });
    assert.equal(file.id, "f");
    assert.deepEqual(remote.kept(), bytes);
    const resumedAt = second + Math.floor(second / 2 / granularity) * granularity;
    // The first part was sent once; after the break, the second goes on from what was kept of it.
    assert.deepEqual(remote.patches.slice(0, 3), [0, second, resumedAt]);
    assert.equal(remote.patches.filter((offset) => offset === 0).length, 1);
    assert.deepEqual(waits, [1000]);
    assert.deepEqual(retries, [second]);
    assert.equal(progress.at(-1), bytes.length);
  });
}

test("K4: the page gives up after eight failures in a row, waiting longer each time", async () => {
  const waits: number[] = [];
  const failing = async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ id: "u", url: "/workspace-api/uploads/u", size: 10, offset: 0, partSize: 1, expiresAt: 0, finished: false, fileId: "f" }, { status: 201 });
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(uploadInParts(new Blob([randomBytes(10)]), {
    name: "x", parentId: null, fetch: failing as typeof fetch, origin: "https://workspace.test", wait: async (milliseconds) => { waits.push(milliseconds); },
  }), /Failed to fetch/);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 64000]);
});
