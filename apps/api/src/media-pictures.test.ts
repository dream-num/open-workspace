import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import fastify from "fastify";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * An image file made from a picture and written out as one, for programs (modules/media, P1.3; decision 0100), over
 * HTTP and MCP on both databases. The picture renderer is a stand-in that speaks the service's protocol and records
 * what it is sent; what the real one draws is checked beside it (services/covers/pictures.test.ts) and against the
 * page's own export in a browser (tests/image-server.spec.ts).
 */

const le16 = (value: number) => [value & 255, (value >> 8) & 255], le32 = (value: number) => [...le16(value), ...le16(value >>> 16)];
const be32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
/** The header of a PNG of this size, and enough after it to be one for whoever reads no pixels. */
const png = (width: number, height: number, note = "") => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([...be32(13), ...Buffer.from("IHDR"), ...be32(width), ...be32(height), 8, 6, 0, 0, 0, 0, 0, 0, 0]),
  Buffer.from([...be32(note.length + 10), ...Buffer.from("IDAT")]), deflateSync(Buffer.from("x")), Buffer.from(note), Buffer.alloc(8)]);
/** A JPEG whose camera was held on its side: 1600 by 1000 as it is stored, 1000 by 1600 as it is shown. */
const jpegOnItsSide = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 34, ...Buffer.from("Exif\0\0MM"), 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
  0xff, 0xc0, 0, 17, 8, 1000 >> 8, 1000 & 255, 1600 >> 8, 1600 & 255, 3, 1, 34, 0, 2, 17, 1, 3, 17, 1, 0xff, 0xd9]);
const tiff = Buffer.from([...Buffer.from("II*\0"), ...le32(8), ...le16(2), ...le16(256), ...le16(4), ...le32(1), ...le32(40), ...le16(257), ...le16(4), ...le32(1), ...le32(20), ...le32(0)]);
const heic = Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "latin1");

async function renderer(context: TestContext) {
  const orders: { order: any; bytes: Buffer; headers: Record<string, unknown> }[] = [];
  // `heic` stands for a service whose operator added a reader for HEIC (decision 0100, point 4).
  const state = { busy: 0, away: false, heic: false };
  const provider = fastify({ bodyLimit: 8 * 1024 * 1024 });
  provider.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  provider.post<{ Body: Buffer }>("/picture/draw", (request, reply) => {
    if (state.away) return reply.code(503).send({});
    if (state.busy > 0) { state.busy--; return reply.code(429).header("retry-after", "1").send({}); }
    const order = JSON.parse(String(request.headers["x-picture-order"]));
    orders.push({ order, bytes: request.body, headers: request.headers });
    if (request.body.includes("damaged")) return reply.code(422).send({ reason: "decode" });
    if (request.body.includes("ftypheic") && !state.heic) return reply.code(422).send({ reason: "heic" });
    if (request.body.includes("ftypheic")) return reply.type(order.type).header("x-picture-source-size", "30,40").send(png(30, 40));
    const { width, height } = order.source ?? (request.body[0] === 0x49 ? { width: 40, height: 20 } : { width: 1, height: 1 });
    return reply.type(order.type).header("x-picture-source-size", `${width},${height}`).send(order.type === "image/png" && !order.transform ? png(width, height) : Buffer.from(`drawn as ${order.type}`));
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  context.after(() => provider.close());
  return { address, orders, state };
}

const MODULES = "admin,organization,authorization,files,drive,media";
async function workspace(context: TestContext, engine: "sqlite" | "postgres", variables: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const app = await accountsServer(context, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...variables,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
  const ended = async (id: string, who: Headers) => {
    for (const deadline = Date.now() + 30_000; ;) {
      const task = (await app.capability("workspace.task.get", { id }, who)).body;
      if (["done", "failed", "cancelled"].includes(task.state)) return task;
      assert.ok(Date.now() < deadline, `The task stayed ${task.state}: ${JSON.stringify(task)}`);
      await wait(40);
    }
  };
  return {
    app, ended,
    /** Runs a capability that answers with a task, to its end. */
    async run(id: string, input: object, who: Headers) {
      const asked = await app.capability(id, input, who);
      assert.equal(asked.body.kind, "workspace.capability.run", `${id}: ${JSON.stringify(asked.body)}`);
      return ended(asked.body.id, who);
    },
    async upload(name: string, mediaType: string, bytes: Buffer, who: Headers, parentId: string | null = null) {
      const made = await app.call("POST", routes.files, { kind: "upload", name, parentId, mediaType, size: bytes.length }, who);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const put = await app.server.app.inject({ method: "PUT", url: routes.fileBytes(made.body.id), headers: { ...who, "content-type": "application/octet-stream" }, payload: bytes });
      assert.equal(put.statusCode, 200, put.body);
      return made.body.id as string;
    },
    bytes: async (id: string, who: Headers) => (await app.server.app.inject({ method: "GET", url: routes.fileContent(id), headers: who })).rawPayload,
    listed: async (who: Headers) => (await app.call("GET", routes.files, undefined, who)).body as { id: string; name: string; kind: string; parentId: string | null; preview?: string; trashedAt?: number }[],
    told: async (type: string) => (await app.database.work.outbox.list({ workspace: "default", type, limit: 100 })).map((event) => event.data as Record<string, unknown>),
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a program makes an image file from a picture, changes its frame and writes out the result`, async (context) => {
    const service = await renderer(context);
    const { app, run, ended, upload, bytes, listed, told } = await workspace(context, engine, { WORKSPACE_COVERS_URL: service.address });
    const ada = await app.person("ada", "member"), grace = await app.person("grace", "member");
    const program = await app.app("Picture tools", ada);
    const folder = (await app.call("POST", routes.files, { kind: "folder", name: "Trip", parentId: null }, ada)).body.id as string;

    // From an upload, over HTTP: beside it, upright by the orientation the camera wrote, the bytes as they arrived.
    const photo = await upload("Harbour.jpg", "image/jpeg", jpegOnItsSide, ada, folder);
    const made = await run("media.image.create", { file: photo }, ada);
    assert.equal(made.state, "done", JSON.stringify(made));
    const { id } = made.output;
    assert.equal(made.output.name, "Harbour");
    assert.deepEqual(made.output.output, { width: 1000, height: 1600 });
    assert.equal(made.output.source.type, "image/jpeg");
    const part = await app.capability("drive.file.part.get", { id, name: made.output.source.part }, ada);
    assert.equal(part.body.data, jpegOnItsSide.toString("base64"));
    const entry = (await listed(ada)).find((file) => file.id === id)!;
    assert.equal(entry.kind, "image");
    assert.equal(entry.parentId, folder);
    assert.equal(entry.preview, `data:image/webp;base64,${Buffer.from("drawn as image/webp").toString("base64")}`);
    assert.deepEqual(await told("media.image.created"), [{ id, source: photo }]);

    // The state a program reads is the one the task gave, and its frame can be set at once, with no browser.
    const read = await app.capability("media.image.get", { id }, ada);
    assert.deepEqual(read.body, made.output);
    const before = service.orders.length;
    const squared = await app.capability("media.image.transform", { id, ratio: 1, turns: 1 }, ada);
    assert.equal(squared.status, 200, JSON.stringify(squared.body));
    assert.deepEqual(squared.body.output, { width: 1000, height: 1000 });

    // The small picture lists show is drawn again from the new frame, and the file is not changed by that.
    for (const deadline = Date.now() + 15_000; service.orders.length === before; await wait(40)) assert.ok(Date.now() < deadline, "The small picture was not drawn again.");
    const small = service.orders.at(-1)!;
    assert.deepEqual(small.order, { type: "image/webp", width: 416, source: { width: 1000, height: 1600 }, transform: squared.body.transform });
    for (const deadline = Date.now() + 15_000; !(await told("files.file.changed")).some((data) => data.id === id); await wait(40)) assert.ok(Date.now() < deadline, "No list was told.");
    assert.deepEqual((await told("files.file.changed")).filter((data) => data.id === id), [{ id, kind: "image", fields: ["preview"] }]);
    assert.equal((await app.capability("media.image.get", { id }, ada)).body.revision, squared.body.revision);

    // Written out over MCP: the source's own bytes and the frame go to the renderer, and nothing of whose they are.
    const asked = (await app.mcp("tools/call", { name: "media_image_export", arguments: { id, format: "jpg" } }, program.headers)).body.result;
    assert.ok(!asked.isError, JSON.stringify(asked));
    const exported = await ended((asked.structuredContent ?? JSON.parse(asked.content[0].text)).id, ada);
    assert.equal(exported.state, "done", JSON.stringify(exported));
    assert.equal(exported.output.name, "Harbour.jpg");
    assert.equal(exported.output.kind, "upload");
    assert.equal(exported.output.parentId, folder);
    assert.equal(exported.output.mediaType, "image/jpeg");
    assert.equal((await bytes(exported.output.id, ada)).toString(), "drawn as image/jpeg");
    const sent = service.orders.at(-1)!;
    assert.deepEqual(sent.order, { type: "image/jpeg", source: { width: 1000, height: 1600 }, transform: squared.body.transform });
    assert.deepEqual(sent.bytes, jpegOnItsSide);
    for (const name of ["cookie", "authorization", "x-forwarded-for"]) assert.equal(sent.headers[name], undefined);
    assert.equal(JSON.stringify([sent.order, sent.headers]).includes(id), false);
    assert.deepEqual(await told("media.image.exported"), [{ id, format: "jpg", file: exported.output.id }]);

    // PNG unless asked otherwise, named and placed as asked; a renderer that is busy is waited for.
    service.state.busy = 1;
    const again = await run("media.image.export", { id, name: "Cover.PNG", folder: null }, ada);
    assert.equal(again.state, "done", JSON.stringify(again));
    assert.deepEqual([again.output.name, again.output.parentId, again.output.mediaType], ["Cover.PNG", null, "image/png"]);

    // Whoever may read the file and not take a copy of it exports nothing, and a stranger finds no such file.
    assert.equal((await app.capability("drive.access.grant", { id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    assert.equal((await run("media.image.export", { id }, grace)).state, "done");
    assert.equal((await app.capability("drive.access.settings.update", { id, key: "take_out", value: "editor", expectedVersion: 0 }, ada)).status, 200);
    const refused = await app.capability("media.image.export", { id }, grace);
    if (refused.status === 200) assert.equal((await ended(refused.body.id, grace)).error.code, "forbidden"); else assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const linus = await app.person("linus", "member");
    const unknown = await app.capability("media.image.export", { id }, linus);
    if (unknown.status === 200) assert.equal((await ended(unknown.body.id, linus)).error.code, "not_found"); else assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  });

  test(`${engine}: what cannot become an image file leaves none behind, and says why`, async (context) => {
    const service = await renderer(context);
    const { app, run, upload, listed } = await workspace(context, engine, { WORKSPACE_COVERS_URL: service.address, WORKSPACE_FILES_MAX_PART_MEGABYTES: "1" });
    const ada = await app.person("ada", "member");
    const images = async () => (await listed(ada)).filter((file) => file.kind === "image" && !file.trashedAt).length;

    // A picture a program carries in the call, over MCP's and HTTP's one implementation; a TIFF is kept as a PNG.
    const carried = await run("media.image.create", { data: png(64, 32).toString("base64"), name: "Logo" }, ada);
    assert.equal(carried.state, "done", JSON.stringify(carried));
    assert.deepEqual([carried.output.name, carried.output.output], ["Logo", { width: 64, height: 32 }]);
    const scan = await run("media.image.create", { file: await upload("Scan.tiff", "image/tiff", tiff, ada) }, ada);
    assert.equal(scan.state, "done", JSON.stringify(scan));
    assert.deepEqual([scan.output.name, scan.output.source.type, scan.output.output], ["Scan", "image/png", { width: 40, height: 20 }]);
    assert.equal(await images(), 2);

    const reason = async (input: object) => { const { state, error } = await run("media.image.create", input, ada); assert.equal(state, "failed"); return error; };
    const of = (bytes: Buffer) => ({ data: bytes.toString("base64") });
    const unread = await reason(of(heic));
    assert.deepEqual([unread.code, unread.detail.picture], ["not_configured", "heic"]);
    assert.match(unread.message, /no reader for HEIC pictures\. An administrator can add one .*JPEG or PNG/);
    assert.match((await reason(of(Buffer.from("GIF89a\x01\0\x01\0;")))).message, /PNG, JPEG, WebP, BMP, AVIF or TIFF/);
    assert.match((await reason(of(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).message, /vector/);
    assert.match((await reason(of(png(100_000, 100_000)))).message, /more pixels/);
    assert.match((await reason(of(png(64, 32, "damaged")))).message, /could not be read/);
    assert.equal((await reason({})).code, "invalid_input");
    assert.equal((await reason({ data: "AAAA", file: "x" })).code, "invalid_input");
    assert.equal((await reason({ file: "no-such-file" })).code, "not_found");
    assert.equal((await reason({ file: carried.output.id })).code, "invalid_input");
    // Refused by Drive after the file was made: the file is in Trash, not left as one that opens in no editor.
    const large = await reason({ file: await upload("Large.png", "image/png", png(64, 32, "x".repeat(1536 * 1024)), ada) });
    assert.match(large.message, /MB/);
    assert.equal(await images(), 2);
  });

  test(`${engine}: a picture larger than a part of a file may be is refused before an image file is made, for a program and for Drive's Edit`, async (context) => {
    const { app, upload, run, listed } = await workspace(context, engine, { WORKSPACE_FILES_MAX_PART_MEGABYTES: "1" });
    const ada = await app.person("ada", "member");
    const large = await upload("Large.png", "image/png", png(800, 600, "x".repeat(1024 * 1024)), ada), small = await upload("Small.png", "image/png", png(80, 60), ada);
    const refused = await run("media.image.create", { file: large }, ada);
    assert.equal(refused.state, "failed");
    assert.match(refused.error.message, /1 MB/);
    const edit = (id: string, body: object = { kind: "image", asPart: true }) => app.call("POST", routes.fileConversion(id), body, ada);
    const edited = await edit(large);
    assert.equal(edited.status, 400, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.detail, { reason: "too_large", limit: 1024 * 1024 });
    assert.deepEqual((await listed(ada)).filter((file) => file.kind === "image"), []);
    assert.equal((await edit(small)).status, 201);

    // A shared drive says how much it takes to whoever may add to it. Anyone else hears what they hear of no folder at all.
    const hedy = await app.person("hedy", "owner"), linus = await app.person("linus", "member");
    const drive = (await app.capability("drive.drive.create", { name: "Plans" }, ada)).body.id;
    assert.equal((await app.capability("admin.storage.limits.set", { driveLimit: { driveId: drive, limitBytes: 5000 } }, hedy)).status, 200);
    const into = async (folder: string, bytes: number, who: typeof ada) => (await run("media.image.create", { data: png(9, 9, "x".repeat(bytes)).toString("base64"), folder }, who)).error;
    assert.match((await into(drive, 6000, ada)).message, /4.9 KB quota/);
    for (const bytes of [10, 6000, 1024 * 1024 + 1]) assert.deepEqual([(await into(drive, bytes, linus)).code, (await into("nothing-here", bytes, linus)).code], ["not_found", "not_found"], String(bytes));
    // An editor that keeps the bytes as its file's content, as Office does, is held to no part's limit.
    assert.equal((await edit(large, { kind: "doc" })).status, 201);
  });

  test(`${engine}: a HEIC becomes an image file once the service's operator has added a reader`, async (context) => {
    const service = await renderer(context);
    const { app, ended, upload, bytes, listed } = await workspace(context, engine, { WORKSPACE_COVERS_URL: service.address });
    const ada = await app.person("ada", "member"), program = await app.app("Picture tools", ada);
    const photo = await upload("Beach.heic", "image/heic", heic, ada);
    const overHttp = async () => ended((await app.capability("media.image.create", { file: photo }, ada)).body.id, ada);
    assert.equal((await overHttp()).error.code, "not_configured");
    // The workspace needs no word of it: it asks the service each time.
    service.state.heic = true;
    const asked = (await app.mcp("tools/call", { name: "media_image_create", arguments: { file: photo } }, program.headers)).body.result;
    assert.ok(!asked.isError, JSON.stringify(asked));
    for (const made of [await overHttp(), await ended((asked.structuredContent ?? JSON.parse(asked.content[0].text)).id, ada)]) {
      assert.equal(made.state, "done", JSON.stringify(made));
      // Kept as the PNG it was drawn to, with a small picture, and the upload stays as it arrived.
      assert.deepEqual([made.output.name, made.output.source.type, made.output.output], ["Beach", "image/png", { width: 30, height: 40 }]);
      assert.match((await listed(ada)).find((file) => file.id === made.output.id)!.preview!, /^data:image\/webp;base64,/);
    }
    assert.deepEqual(await bytes(photo, ada), heic);
  });

  test(`${engine}: without the renderer browsers' pictures still become image files, and what needs it says what is missing`, async (context) => {
    const { app, run, upload, listed } = await workspace(context, engine);
    const ada = await app.person("ada", "member");
    const made = await run("media.image.create", { data: jpegOnItsSide.toString("base64") }, ada);
    assert.equal(made.state, "done", JSON.stringify(made));
    assert.deepEqual([made.output.name, made.output.output], ["Untitled image", { width: 1000, height: 1600 }]);
    const scan = await run("media.image.create", { file: await upload("Scan.tif", "image/tiff", tiff, ada) }, ada);
    assert.equal(scan.error.code, "not_configured");
    const phone = await run("media.image.create", { data: heic.toString("base64") }, ada);
    assert.deepEqual([phone.error.code, phone.error.detail.picture], ["not_configured", "heic"]);
    assert.equal((await listed(ada)).filter((file) => file.kind === "image").length, 1);
    const refused = await app.capability("media.image.export", { id: made.output.id }, ada);
    assert.equal(refused.body.code, "not_configured");
    assert.match(refused.body.message, /WORKSPACE_COVERS_URL/);
    const catalog = (await app.call("GET", routes.capabilities, undefined, ada)).body as { id: string; availability: { state: string } }[];
    assert.equal(catalog.find((entry) => entry.id === "media.image.export")?.availability.state, "not_configured");
    assert.equal(catalog.find((entry) => entry.id === "media.image.create")?.availability.state, "ready");
  });

  test(`${engine}: an image file Drive's Edit made is read and changed before anyone opens it`, async (context) => {
    const { app, upload } = await workspace(context, engine);
    const ada = await app.person("ada", "member");
    const converted = async (name: string, bytes: Buffer) => {
      const made = await app.call("POST", routes.fileConversion(await upload(name, "image/png", bytes, ada)), { kind: "image" }, ada);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return made.body.id as string;
    };
    const id = await converted("Plan.png", png(300, 200));
    const read = await app.capability("media.image.get", { id }, ada);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual([read.body.source, read.body.output], [{ type: "image/png", width: 300, height: 200 }, { width: 300, height: 200 }]);
    const changed = await app.capability("media.image.transform", { id, ratio: 1, base: read.body.revision }, ada);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const kept = (await app.capability("drive.file.part.list", { id }, ada)).body;
    assert.deepEqual(kept.map((part: { name: string; fileName?: string }) => [part.name, part.fileName]), [[changed.body.source.part, "Plan.png"]]);
    assert.equal((await app.call("GET", routes.fileContent(id), undefined, ada)).body.version, 2);
    assert.equal((await app.call("GET", routes.file(id), undefined, ada)).body.importName, undefined);
    const vector = await app.capability("media.image.get", { id: await converted("Logo.svg", Buffer.from("<svg/>")) }, ada);
    assert.equal(vector.status, 412, JSON.stringify(vector.body));
    const broken = await app.capability("media.image.get", { id: await converted("Notes.png", Buffer.from("not a picture")) }, ada);
    assert.equal(broken.status, 412, JSON.stringify(broken.body));
  });
}
