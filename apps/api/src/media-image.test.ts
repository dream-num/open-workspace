import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

/*
 * The image file for programs (modules/media, P1.2): its state read, its frame set and reset, over HTTP and MCP, by
 * the rules of the contract, under the file's own access. The source inside the file is never changed.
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

    // Over HTTP: the state names the source's size and the result's, and leaves the bytes where they are.
    const read = await app.capability("media.image.get", { id }, ada);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual({ ...read.body, revision: 0 }, { id, name: "Photo", revision: 0, source: { type: "image/png", width: 1600, height: 1000 }, transform: whole, output: { width: 1600, height: 1000 } });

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

    // Reset returns to the whole picture; the source in the file is as it was saved.
    const reset = await app.capability("media.image.reset", { id }, ada);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.deepEqual(reset.body.transform, whole);
    const content = await app.call("GET", `/workspace-api/files/${id}/content`, undefined, ada);
    assert.deepEqual(content.body.source, source);

    // A file of another kind is not an image file, and one no browser has opened yet has no frame to set.
    const refused = await app.capability("media.image.get", { id: await make("doc", "Notes") }, ada);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    const unopened = await app.capability("media.image.get", { id: await make("image", "Unopened") }, ada);
    assert.equal(unopened.status, 412, JSON.stringify(unopened.body));
  });
}
