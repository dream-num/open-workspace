import assert from "node:assert/strict";
import { test } from "node:test";
import type { FilePart } from "@open-workspace/core/file-parts";
import { filePartsThrough, savedBody } from "./parts.ts";

/*
 * The page's side of file parts (OD1), against a stand-in for the page's way of asking the server. The server's side
 * is tested in modules/drive/server/parts.test.ts and, through HTTP and MCP, in apps/api/src/file-parts.test.ts.
 */

const part: FilePart = { name: "a".repeat(64), sha256: "a".repeat(64), size: 3, mediaType: "image/png", createdAt: 1 };

function server() {
  const asked: { path: string; init?: RequestInit }[] = [];
  const call = async (path: string, init?: RequestInit) => {
    asked.push({ path, init });
    if (init?.method === "POST") return Response.json(part, { status: 201 });
    if (path.endsWith("/parts")) return Response.json([part]);
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } });
  };
  return { asked, parts: filePartsThrough(call) };
}

test("OD1: the page adds a part as bytes, with their type and the name they came under in the address", async () => {
  const { asked, parts } = server();
  const picture = new File([new Uint8Array([1, 2, 3])], "logo & mark.png", { type: "image/png" });
  assert.deepEqual(await parts.put("f1", picture), part);
  assert.equal(asked[0].path, "/workspace-api/files/f1/parts?type=image%2Fpng&fileName=logo+%26+mark.png");
  assert.equal(asked[0].init?.method, "POST");
  assert.deepEqual(asked[0].init?.headers, { "Content-Type": "application/octet-stream" });
  assert.equal(asked[0].init?.body, picture);

  // A blob has no name, and what the caller says of the bytes comes before what the blob says.
  await parts.put("f1", new Blob([new Uint8Array([1])], { type: "image/png" }));
  assert.equal(asked[1].path, "/workspace-api/files/f1/parts?type=image%2Fpng");
  await parts.put("f1", picture, { mediaType: "image/jpeg", fileName: "photo.jpg" });
  assert.equal(asked[2].path, "/workspace-api/files/f1/parts?type=image%2Fjpeg&fileName=photo.jpg");
  await parts.put("f1", new Blob([new Uint8Array([1])]));
  assert.equal(asked[3].path, "/workspace-api/files/f1/parts?type=");
});

test("OD1: the page lists a file's parts and reads one's bytes with their type", async () => {
  const { asked, parts } = server();
  assert.deepEqual(await parts.list("f1"), [part]);
  const bytes = await parts.read("f1", part.name);
  assert.equal(bytes.type, "image/png");
  assert.deepEqual(new Uint8Array(await bytes.arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.deepEqual(asked.map((request) => [request.path, request.init?.method]), [
    ["/workspace-api/files/f1/parts", undefined], [`/workspace-api/files/f1/parts/${part.name}`, undefined],
  ]);
  // A name is one path segment, whatever it holds.
  await parts.read("f1", "a/b");
  assert.equal(asked.at(-1)?.path, "/workspace-api/files/f1/parts/a%2Fb");
});

test("OD1: what the server refuses reaches the caller as it was said", async () => {
  const parts = filePartsThrough(async () => { throw new Error("The file is in Trash. Restore it to reach its parts."); });
  await assert.rejects(parts.put("f1", new Blob([new Uint8Array([1])])), /in Trash/);
  await assert.rejects(parts.list("f1"), /in Trash/);
});

test("OD2: the page's save names the parts its content uses only when the editor says so", () => {
  // An editor of today: nothing is said of parts, and the body is what it always was.
  assert.deepEqual(savedBody({ a: 1 }, "first lines", 7), { content: { a: 1 }, preview: "first lines", base: 7 });
  assert.deepEqual(Object.keys(savedBody({ a: 1 }, "first lines", undefined, {})), ["content", "preview", "base"]);
  // Content that uses parts: each name once; none is an empty list, which is not the same as saying nothing.
  assert.deepEqual(savedBody({}, "", 7, { parts: ["b", "a", "b"] }), { content: {}, preview: "", base: 7, parts: ["b", "a"] });
  assert.deepEqual(savedBody({}, "", 7, { parts: [] }), { content: {}, preview: "", base: 7, parts: [] });
});
