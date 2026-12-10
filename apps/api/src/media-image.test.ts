import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

/*
 * The image file for programs (modules/media, P1.2): its state read, its frame set and reset, over HTTP and MCP, by
 * the rules of the contract, under the file's own access. The source's pixels are never changed. Its bytes are a part
 * of the file in content version 2 (OD2, decision 0093); a file of version 1, which keeps them inside its content,
 * still works, and is version 2 after its first change.
 */

const source = { type: "image/png", data: "iVBORw0KGgo=", width: 1600, height: 1000 };
const whole = { turns: 0, angle: 0, frame: { cx: 800, cy: 500, width: 1600, height: 1000 } };
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} is not ${expected}`);

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a program reads an image file's state and sets and resets its frame, as far as the file's access lets it`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,organization,authorization,files,drive,media",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
    const ada = await app.person("ada", "member"), grace = await app.person("grace", "member");
    const make = async (kind: string, name: string, content?: unknown) => {
      const made = await app.call("POST", "/workspace-api/files", { kind, name, parentId: null }, ada);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      if (content !== undefined) {
        const saved = await app.call("PUT", `/workspace-api/files/${made.body.id}/content`, { content, preview: "" }, ada);
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
      }
      return made.body.id as string;
    };
    const id = await make("image", "Photo", { version: 1, source, transform: whole });

    // Over HTTP: the state names the source's size and the result's, and leaves the bytes where they are. A file of
    // version 1 keeps them inside its content, so there is no part to name yet, and reading it changes nothing.
    const read = await app.capability("media.image.get", { id }, ada);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual({ ...read.body, revision: 0 }, { id, name: "Photo", revision: 0, source: { type: "image/png", width: 1600, height: 1000 }, transform: whole, output: { width: 1600, height: 1000 } });
    assert.deepEqual((await app.call("GET", `/workspace-api/files/${id}/content`, undefined, ada)).body.source, source);
    assert.deepEqual((await app.capability("drive.file.part.list", { id }, ada)).body, []);

    // Over MCP, as an app the person signed in: a proportion takes the largest frame of it around the centre.
    const program = await app.app("Picture tools", ada);
    const squared = (await app.mcp("tools/call", { name: "media_image_transform", arguments: { id, ratio: 1, base: read.body.revision } }, program.headers)).body.result;
    assert.ok(!squared.isError, JSON.stringify(squared));
    const answered = squared.structuredContent ?? JSON.parse(squared.content[0].text);
    near(answered.transform.frame.width, 1000);
    assert.deepEqual(answered.output, { width: 1000, height: 1000 });

    // A revision read before that save no longer holds: nothing changes.
    const stale = await app.capability("media.image.transform", { id, angle: 10, base: read.body.revision }, ada);
    assert.equal(stale.status, 409, JSON.stringify(stale.body));

    // A quarter turn turns the frame with the picture, and an angle makes it smaller so that no corner leaves it.
    const turned = await app.capability("media.image.transform", { id, turns: 1, angle: 10 }, ada);
    assert.equal(turned.status, 200, JSON.stringify(turned.body));
    assert.equal(turned.body.transform.turns, 1);
    assert.equal(turned.body.transform.angle, 10);
    assert.ok(turned.body.transform.frame.width < 1000);
    near(turned.body.transform.frame.width, turned.body.transform.frame.height);

    // A frame that reaches beyond the picture is refused with the reason, and so is a call that names nothing to set.
    const beyond = await app.capability("media.image.transform", { id, turns: 0, angle: 0, frame: { cx: 800, cy: 500, width: 1601, height: 1000 } }, ada);
    assert.equal(beyond.status, 400, JSON.stringify(beyond.body));
    assert.match(beyond.body.message, /beyond the picture/);
    assert.equal((await app.capability("media.image.transform", { id }, ada)).status, 400);
    assert.equal((await app.capability("media.image.transform", { id, ratio: 1, frame: whole.frame }, ada)).status, 400);

    // Someone the file is not shared with finds no such file, to read or to change.
    assert.equal((await app.capability("media.image.get", { id }, grace)).status, 404);
    assert.equal((await app.capability("media.image.reset", { id }, grace)).status, 404);

    // Reset returns to the whole picture. The first change put the source's bytes, as they were saved, into a part of
    // the file and saved version 2, which names it: the content no longer carries them.
    const reset = await app.capability("media.image.reset", { id }, ada);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.deepEqual(reset.body.transform, whole);
    const content = await app.call("GET", `/workspace-api/files/${id}/content`, undefined, ada);
    const { data, ...size } = source;
    assert.deepEqual(content.body, { version: 2, source: { ...size, part: content.body.source.part }, transform: whole });
    assert.equal(JSON.stringify(content.body).includes(data), false);
    const part = await app.capability("drive.file.part.get", { id, name: content.body.source.part }, ada);
    assert.equal(part.status, 200, JSON.stringify(part.body));
    assert.deepEqual({ data: part.body.data, mediaType: part.body.mediaType }, { data, mediaType: "image/png" });
    assert.deepEqual(reset.body.source, { ...size, part: content.body.source.part, url: `/workspace-api/files/${id}/parts/${content.body.source.part}` });

    // A file of another kind is not an image file, and one no browser has opened yet has no frame to set.
    const refused = await app.capability("media.image.get", { id: await make("doc", "Notes") }, ada);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    const unopened = await app.capability("media.image.get", { id: await make("image", "Unopened") }, ada);
    assert.equal(unopened.status, 412, JSON.stringify(unopened.body));
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an image file of version 2 names its picture as a part, which programs read and never get in base64`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    // The largest part a file takes is set to 1 MB here, below what an image file's source may be (24 MB).
    const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,organization,authorization,files,drive,media", WORKSPACE_FILES_MAX_PART_MEGABYTES: "1",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
    const ada = await app.person("ada", "member"), grace = await app.person("grace", "member");
    const program = await app.app("Picture tools", ada);
    const tool = async (name: string, args: object) => {
      const result = (await app.mcp("tools/call", { name, arguments: args }, program.headers)).body.result;
      assert.ok(!result.isError, JSON.stringify(result));
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    };
    const make = async (name: string) => {
      const made = await app.call("POST", "/workspace-api/files", { kind: "image", name, parentId: null }, ada);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return made.body.id as string;
    };
    const save = async (id: string, content: unknown) => {
      const saved = await app.call("PUT", `/workspace-api/files/${id}/content`, { content, preview: "" }, ada);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
    };
    const stored = async (id: string) => (await app.call("GET", `/workspace-api/files/${id}/content`, undefined, ada)).body;

    // A program puts the picture as a part of the file over MCP, and the content names it.
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4096, 7)]), data = bytes.toString("base64");
    const id = await make("Photo");
    const part = await tool("drive_file_part_put", { id, data, mediaType: "image/png", fileName: "photo.png" });
    const named = { type: "image/png", part: part.name, width: 1600, height: 1000 };
    await save(id, { version: 2, source: named, transform: whole });

    // Read over HTTP and MCP: the part's name and its address, never the bytes.
    const url = `/workspace-api/files/${id}/parts/${part.name}`;
    const read = await app.capability("media.image.get", { id }, ada);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.source, { type: "image/png", width: 1600, height: 1000, part: part.name, url });
    assert.deepEqual(read.body.output, { width: 1600, height: 1000 });
    const overMcp = await tool("media_image_get", { id });
    assert.deepEqual(overMcp.source, read.body.source);
    for (const answer of [read.body, overMcp]) {
      assert.equal(JSON.stringify(answer).includes(data.slice(0, 32)), false);
      assert.equal("data" in answer.source, false);
    }
    // The address answers the bytes to whoever may read the file, and the part capability reads them by the name.
    assert.equal((await app.call("GET", url, undefined, ada)).status, 200);
    assert.equal((await tool("drive_file_part_get", { id, name: part.name })).data, data);

    // Transformed over MCP and reset over HTTP: the frame changes, the content keeps naming the same part.
    const squared = await tool("media_image_transform", { id, ratio: 1, turns: 1, base: read.body.revision });
    assert.equal(squared.transform.turns, 1);
    near(squared.transform.frame.width, 1000);
    assert.deepEqual(squared.source, read.body.source);
    assert.deepEqual(await stored(id), { version: 2, source: named, transform: squared.transform });
    const reset = await app.capability("media.image.reset", { id }, ada);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.deepEqual(reset.body.transform, whole);
    assert.deepEqual(await stored(id), { version: 2, source: named, transform: whole });
    assert.deepEqual((await app.capability("drive.file.part.list", { id }, ada)).body.map((entry: { name: string }) => entry.name), [part.name]);

    // Someone who may only view the file reads where the picture is, and changes nothing.
    const granted = await app.capability("drive.access.grant", { id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.deepEqual((await app.capability("media.image.get", { id }, grace)).body.source, read.body.source);
    assert.equal((await app.capability("media.image.transform", { id, angle: 5 }, grace)).status, 403);

    // A file of version 1 still works. Its first change moves the source into a part, as the page does on opening.
    const small = { type: "image/png", data, width: 1600, height: 1000 };
    const old = await make("Old photo");
    await save(old, { version: 1, source: small, transform: whole });
    await app.capability("drive.access.grant", { id: old, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
    // A viewer neither changes it nor moves its picture, and reading it moves nothing.
    assert.deepEqual((await app.capability("media.image.get", { id: old }, grace)).body.source, { type: "image/png", width: 1600, height: 1000 });
    assert.equal((await app.capability("media.image.reset", { id: old }, grace)).status, 403);
    assert.deepEqual((await stored(old)).source, small);
    assert.deepEqual((await app.capability("drive.file.part.list", { id: old }, ada)).body, []);
    const turned = await tool("media_image_transform", { id: old, turns: 2 });
    assert.equal(turned.transform.turns, 2);
    // The same bytes have the same name, their SHA-256, in whichever file they are a part of.
    assert.deepEqual(turned.source, { type: "image/png", width: 1600, height: 1000, part: part.name, url: `/workspace-api/files/${old}/parts/${part.name}` });
    assert.deepEqual(await stored(old), { version: 2, source: named, transform: turned.transform });

    // A source larger than the largest part here cannot become a part: the change is made, and the file stays version 1.
    const large = { type: "image/jpeg", data: Buffer.alloc(1536 * 1024, 9).toString("base64"), width: 3000, height: 2000 };
    const big = await make("Large photo");
    await save(big, { version: 1, source: large, transform: { turns: 0, angle: 0, frame: { cx: 1500, cy: 1000, width: 3000, height: 2000 } } });
    const framed = await app.capability("media.image.transform", { id: big, ratio: 1 }, ada);
    assert.equal(framed.status, 200, JSON.stringify(framed.body));
    assert.deepEqual(framed.body.source, { type: "image/jpeg", width: 3000, height: 2000 });
    const kept = await stored(big);
    assert.equal(kept.version, 1);
    assert.deepEqual(kept.source, large);
    near(kept.transform.frame.width, 2000);
    assert.deepEqual((await app.capability("drive.file.part.list", { id: big }, ada)).body, []);
  });
}
