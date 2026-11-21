import { expect, test } from "@playwright/test";
import { SERVER, saved, startEmpty } from "./support/workspace";

// The file catalog and the content on the server, through its routes.
test.beforeEach(startEmpty);

test("keeps the catalog and the content on the server, by the catalog's rules", async ({ request }) => {
  const api = `${SERVER}/workspace-api`;
  const json = (response: { json(): Promise<any> }) => response.json();
  const folder = await request.post(`${api}/files`, { data: { kind: "folder", name: "Plans", parentId: null } }).then(json);
  const doc = await request.post(`${api}/files`, { data: { kind: "doc", name: "Notes", parentId: folder.id } }).then(json);
  expect((await request.get(`${api}/files`).then(json)).map((file: { name: string }) => file.name).sort()).toEqual(["Notes", "Plans"]);

  // A file has no content until an editor saves some; saving dates the entry and keeps the preview.
  expect((await request.get(`${api}/files/${doc.id}/content`)).status()).toBe(204);
  const saved = await request.put(`${api}/files/${doc.id}/content`, { data: { content: { id: doc.id, body: { dataStream: "hello\r\n" } }, preview: "hello" } }).then(json);
  expect(saved).toMatchObject({ preview: "hello", savedAt: expect.any(Number) });
  const content = await request.get(`${api}/files/${doc.id}/content`);
  expect(content.headers()["x-content-kind"]).toBe("snapshot");
  expect((await content.json()).body.dataStream).toBe("hello\r\n");

  // Content comes with its revision, and a save says which revision it was made from. One made from
  // content that has been replaced since is refused, so the later save does not undo the earlier one.
  const revision = Number(content.headers()["x-content-revision"]);
  expect(revision).toBe(saved.savedAt);
  const write = (text: string, base?: number) => request.put(`${api}/files/${doc.id}/content`, { data: { content: { id: doc.id, body: { dataStream: text } }, preview: text, base } });
  const second = await write("second\r\n", revision).then(json);
  expect(second.savedAt).toBeGreaterThan(revision);
  const stale = await write("stale\r\n", revision);
  expect(stale.status()).toBe(409);
  expect((await stale.json()).message).toContain("This file was changed somewhere else since it was opened here.");
  expect((await request.get(`${api}/files/${doc.id}/content`).then(json)).body.dataStream).toBe("second\r\n");
  expect((await write("hello\r\n", second.savedAt)).ok()).toBe(true);

  // The rules are the catalog's own: the server refuses what the page would refuse, in the same words.
  const refused = await request.patch(`${api}/files/${folder.id}`, { data: { parentId: folder.id } });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).message).toBe("A folder cannot be moved into itself.");
  expect((await request.patch(`${api}/files/${doc.id}`, { data: { name: "Minutes", starred: true } }).then(json))).toMatchObject({ name: "Minutes", starred: true });
  // A field set to null is cleared: this is how a file leaves Trash.
  expect((await request.patch(`${api}/files/${doc.id}`, { data: { trashedAt: 5 } }).then(json)).trashedAt).toBe(5);
  expect((await request.patch(`${api}/files/${doc.id}`, { data: { trashedAt: null } }).then(json)).trashedAt).toBeUndefined();

  const copy = await request.post(`${api}/files/${doc.id}/copy`, { data: { name: "Copy of Minutes" } }).then(json);
  // A star is each person's own: the copy is a new file, and nobody has starred it.
  expect(copy).toMatchObject({ name: "Copy of Minutes", parentId: folder.id });
  expect(copy.starred).toBeUndefined();
  expect((await request.get(`${api}/files/${copy.id}/content`).then(json)).body.dataStream).toBe("hello\r\n");

  // An upload is an entry and then its bytes, which come back as they went in.
  const entry = await request.post(`${api}/files`, { data: { kind: "upload", name: "table.csv", parentId: null, mediaType: "text/csv" } }).then(json);
  const upload = await request.put(`${api}/files/${entry.id}/bytes`, { headers: { "Content-Type": "application/octet-stream" }, data: Buffer.from("a,b\n1,2\n") }).then(json);
  expect(upload.size).toBe(8);
  const stored = await request.get(`${api}/files/${upload.id}/content`);
  expect(stored.headers()["x-content-kind"]).toBe("bytes");
  expect(stored.headers()["content-type"]).toContain("text/csv");
  expect(await stored.text()).toBe("a,b\n1,2\n");
  // Opening it with an editor adds an editor file that holds the same bytes until they are converted.
  const sheet = await request.post(`${api}/files/${upload.id}/conversion`, { data: { kind: "sheet" } }).then(json);
  expect(sheet).toMatchObject({ kind: "sheet", name: "table", importName: "table.csv" });
  expect(await (await request.get(`${api}/files/${sheet.id}/content`)).text()).toBe("a,b\n1,2\n");
  expect((await request.post(`${api}/files/${doc.id}/conversion`, { data: { kind: "sheet" } })).status()).toBe(409);

  // Programs see the same files through the tools.
  const call = async (name: string, args: object) => (await request.post(`${api}/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  })).json();
  const listed = JSON.parse((await call("drive_file_list", {})).result.content[0].text);
  expect(listed.map((file: { name: string }) => file.name).sort()).toEqual(["Copy of Minutes", "Minutes", "Plans", "table", "table.csv"]);
  expect(JSON.parse((await call("drive_file_read", { id: doc.id })).result.content[0].text).body.dataStream).toBe("hello\r\n");
  expect((await call("drive_file_read", { id: upload.id })).result.content[0].text).toBe("a,b\n1,2\n");

  // Deleting for good needs Trash first, and takes what is inside along.
  expect((await request.delete(`${api}/files/${folder.id}`)).status()).toBe(409);
  await request.patch(`${api}/files/${folder.id}`, { data: { trashedAt: Date.now() } });
  expect((await request.delete(`${api}/files/${folder.id}`).then(json)).removed.sort()).toEqual([folder.id, doc.id, copy.id].sort());
  expect((await request.get(`${api}/files/${doc.id}/content`)).status()).toBe(404);
  // A browser's catalog is taken over only by a workspace that has none.
  expect((await request.post(`${api}/import`, { data: { files: [] } })).status()).toBe(409);
});
