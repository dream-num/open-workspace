import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { FileSource } from "@univerjs-pro/collaboration-file-service";
import { routes } from "@open-workspace/core/api";
import { filePartOperations, fileSpaceFreedEvent, fileSpaceOperations, type FilePart, type FileSpace, type FileSpaceFreed } from "@open-workspace/core/file-parts";
import type { FileView } from "@open-workspace/core/files";
import type { DocumentWorktree } from "@open-workspace/core/office-review";
import type { PersonalStorageSummary } from "@open-workspace/core/storage-quota";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { openBlobStores } from "@open-workspace/connector-storage";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Freeing a file's space by a person's choice (OD2, step 4; issue #1287) through the composed server, over HTTP and as
 * MCP tools, on SQLite and PostgreSQL, with documents of Office's and files of the image editor. The rules one by one,
 * with what others do at each moment of a freeing, are in modules/drive/server/space.test.ts; the page is in
 * tests/file-space.spec.ts.
 */

type Engine = "sqlite" | "postgres";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// Two pictures of 8 by 8 pixels, red and blue.
const RED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyeHFTEMLQkAid1GAXiz9RcAAAAASUVORK5CYII=", "base64");
const BLUE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGOQk7uDFTEMLQkAKt1GAadPUTUAAAAASUVORK5CYII=", "base64");

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let server!: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, {
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
  } finally {
    // Registered after the server, so stopped after it: a server whose database went first waits for it.
    if (pg) context.after(() => pg.stop());
  }
  const address = await server.server.app.listen({ host: "127.0.0.1", port: 0 });
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const refused = async (id: string, input: object, who: Headers) => {
    const answer = await server.capability(id, input, who);
    return { status: answer.status, reason: (answer.body as { detail?: { reason?: string } }).detail?.reason };
  };
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = (await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    // A tool the caller may not use at all is answered as an error of the protocol.
    if (!result) return { refused: true, output: answer };
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  const add = async (file: string, who: Headers, bytes: Buffer) => {
    const response = await server.server.app.inject({
      method: "POST", url: `${routes.fileParts(file)}?type=image%2Fpng`, payload: bytes,
      headers: { host: "127.0.0.1:4999", ...who, "content-type": "application/octet-stream" },
    });
    assert.ok([200, 201].includes(response.statusCode), response.body);
    return response.json() as FilePart;
  };
  /** The editors' upload of a picture into a document, as the SDK's picture service sends it. */
  const upload = async (unit: string, bytes: Buffer, who: Headers) => {
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: "image/png" }), "photo.png");
    const response = await fetch(`${address}/universer-api/stream/file/upload?size=${bytes.length}&source=${FileSource.UnitEmbedded}&assign=${encodeURIComponent(unit)}`, {
      method: "POST", headers: { ...who, connection: "close" }, body: form,
    });
    assert.equal(response.status, 200);
    return (await response.json() as { FileId: string }).FileId;
  };
  /** A picture as the editors and their version history show it: its signed address, then its bytes there. */
  const picture = async (name: string, who: Headers, unit: string) => {
    const signed = await fetch(`${address}/universer-api/file/${name}/sign-url?unitID=${unit}`, { headers: { ...who, connection: "close" } });
    if (signed.status !== 200) return { status: signed.status, type: "", bytes: undefined };
    const read = await fetch(new URL((await signed.json() as { url: string }).url, address), { headers: { ...who, connection: "close" } });
    return { status: read.status, type: read.headers.get("content-type"), bytes: Buffer.from(await read.arrayBuffer()) };
  };
  const parts = async (id: string, who: Headers) => (await ok(filePartOperations.list, { id }, who) as FilePart[]).map((part) => part.name).sort();
  const revision = async (id: string, who: Headers) => (await server.call("POST", routes.fileUnit(id), {}, who)).body.revision as number;
  const used = async (who: Headers) => (await ok("drive.storage.summary", {}, who) as PersonalStorageSummary).byApp.drive;
  const freed = async () => (await server.database.work.outbox.list({ workspace: "default", type: fileSpaceFreedEvent.type, limit: 100 })).map((event) => event.data as Record<string, unknown>);
  const stored = async (): Promise<number> => {
    let count = 0;
    for await (const _object of openBlobStores(server.config.storage, server.config.data).stores.area("blobs").list()) count += 1;
    return count;
  };
  const grant = (id: string, user: string, role: "viewer" | "editor", who: Headers) => ok("drive.access.grant", { id, subject: { kind: "user", id: user }, role }, who);
  const create = async (kind: string, name: string, who: Headers, parentId: string | null = null) => {
    const made = await server.call("POST", routes.files, { kind, name, parentId }, who);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body as FileView;
  };
  const save = async (id: string, who: Headers, content: unknown) => {
    const saved = await server.call("PUT", routes.fileContent(id), { content, preview: "" }, who);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  };
  /** The content Drive keeps of a document, once it is as `match` says: it follows the editors' a moment later. */
  const saved = async (id: string, who: Headers, match = (_text: string) => true): Promise<unknown> => {
    for (const deadline = Date.now() + 30_000; ; await wait(100)) {
      const { body } = await server.call("GET", routes.fileContent(id), undefined, who);
      const text = typeof body === "string" ? body : JSON.stringify(body);
      if (text.includes(id) && match(text)) return JSON.parse(text);
      assert.ok(Date.now() < deadline, "Drive's copy of the document never followed it");
    }
  };
  return { ...server, ok, refused, tool, saved, add, upload, picture, parts, revision, used, freed, stored, grant, create, save };
}
type Server = Awaited<ReturnType<typeof on>>;

/** A presentation of one slide, and pictures placed on it and taken out of it by Office's tools. */
async function presentation(server: Server, who: Headers) {
  const deck = await server.ok("office.document.create", { kind: "slide", name: "Review", slides: [{ layout: "title_and_body", title: "Quarter", body: "Numbers" }] }, who) as FileView;
  const read = async () => await server.ok("office.slide.read", { id: deck.id }, who) as { slides: { id: string; elements: { id: string; type: string }[] }[] };
  const slide = (await read()).slides[0].id;
  const place = async (bytes: Buffer, alt: string) => {
    // Others edit at once in some scenarios: a place refused for a newer revision is asked again.
    for (let attempt = 0; ; attempt += 1) {
      const answer = await server.capability("office.slide.image.place", { id: deck.id, slideId: slide, expectedRevision: await server.revision(deck.id, who), data: bytes.toString("base64"), mediaType: "image/png", alt }, who);
      if (answer.status === 200) return (answer.body as { element: { id: string; fileId: string } }).element;
      assert.ok(answer.status === 409 && attempt < 5, JSON.stringify(answer.body));
    }
  };
  /**
   * Takes a picture out, and waits for the content Drive keeps, which is in use and counts in the storage too. The tool
   * saves it at once and the editors' copy follows with the revision it was made of: from then on nothing saves it again.
   */
  const remove = async (element: string) => {
    await server.ok("office.slide.change", { id: deck.id, slide, change: "delete_element", element }, who);
    for (const deadline = Date.now() + 30_000; ; await wait(100)) {
      const { body } = await server.call("GET", routes.fileContent(deck.id), undefined, who);
      const text = typeof body === "string" ? body : JSON.stringify(body);
      if (!text.includes(element) && (JSON.parse(text) as { rev?: number }).rev === await server.revision(deck.id, who)) return;
      assert.ok(Date.now() < deadline, "Drive's copy of the presentation never followed it");
    }
  };
  return { deck, slide, read, place, remove };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`OD2-AT-26 on ${where}: the picture that fills a shape is in use while the presentation or an open draft of it shows the shape`, async (context) => {
    const server = await on(context, engine);
    const { ok, parts, upload, picture, person } = server;
    const ada = await person("ada", "admin");
    await server.database.accounts.addAdministrator("ada@example.com", Date.now());
    await server.database.accounts.claimAdministrator("ada@example.com", "ada");
    const seed = await presentation(server, ada);
    const content = await server.saved(seed.deck.id, ada);
    // The shape panel uploads the picture and keeps its name in the shape's fill; before the presentation is opened, so
    // that the change is the content its unit is made with.
    const deck = await server.create("slide", "Filled", ada), name = await upload(deck.id, RED, ada);
    const filled = JSON.parse(JSON.stringify(content).replaceAll(seed.deck.id, deck.id)) as { slides: Record<string, { elementOrder: string[]; elements: Record<string, unknown> }> };
    const page = filled.slides[seed.slide];
    page.elementOrder.push("filled");
    page.elements.filled = {
      id: "filled", type: "shape", name: "Filled", transform: { left: 300, top: 200, width: 200, height: 150, rotation: 0 },
      shapeData: { shapeType: "rect", fill: { fillType: 5, fillImageSource: name, fillImageSourceType: "UUID", imageFillMode: 1 } },
    };
    await server.save(deck.id, ada, filled);
    assert.ok(await server.revision(deck.id, ada));
    /** The picture came long ago, so nothing but its use keeps it. */
    const long = () => server.database.files.offerPart("default", deck.id, name, 1);
    await long();
    const space = async () => { const { unused, waiting, judged } = await ok(fileSpaceOperations.get, { id: deck.id }, ada) as FileSpace; return { unused: unused.count, waiting: waiting.count, judged }; };
    const free = async () => (await ok(fileSpaceOperations.free, { id: deck.id }, ada) as FileSpaceFreed).removed.map((part) => part.name);
    assert.deepEqual(await space(), { unused: 0, waiting: 0, judged: true });
    assert.deepEqual(await free(), []);
    assert.deepEqual((await picture(name, ada, deck.id)).bytes, RED);

    // An agent's change waits for review in a draft that still has the shape, while the presentation loses it.
    await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
    await ok("office.review.update", { id: deck.id, expectedVersion: 0, enabled: true }, ada);
    const assistant = await server.app("Slides assistant", ada);
    const drafted = await server.tool("office.slide.change", { id: deck.id, slide: seed.slide, change: "set_title", text: "Drafted" }, assistant.headers);
    assert.equal(drafted.refused, false, JSON.stringify(drafted.output));
    const [worktree] = await ok("office.worktree.list", { id: deck.id }, ada) as DocumentWorktree[];
    await ok("office.slide.change", { id: deck.id, slide: seed.slide, change: "delete_element", element: "filled" }, ada);
    await server.saved(deck.id, ada, (text) => !text.includes(name));
    assert.deepEqual([await space(), await free()], [{ unused: 0, waiting: 0, judged: true }, []]);
    assert.deepEqual(await parts(deck.id, ada), [name]);
    // Without the draft nothing shows it any more.
    await ok("office.worktree.discard", { id: deck.id, worktree: worktree.id }, ada);
    assert.deepEqual(await space(), { unused: 1, waiting: 0, judged: true });
    assert.deepEqual(await free(), [name]);
  });

  test(`OD2-AT-20, OD2-AT-21 and OD2-AT-23 on ${where}: a picture taken out of a document is freed and the storage falls; what an open draft uses stays; the current content is the same and older versions show the picture as removed`, async (context) => {
    const server = await on(context, engine);
    const { ok, tool, picture, parts, used, freed, stored, person, upload } = server;
    const ada = await person("ada", "admin");
    await server.database.accounts.addAdministrator("ada@example.com", Date.now());
    await server.database.accounts.claimAdministrator("ada@example.com", "ada");
    const { deck, slide, read, place, remove } = await presentation(server, ada);
    const id = deck.id, red = sha256(RED), blue = sha256(BLUE);
    const gone = await place(RED, "Red");
    await place(BLUE, "Blue");
    // With both pictures in the content there is nothing to free.
    const all = await ok(fileSpaceOperations.get, { id }, ada) as FileSpace;
    assert.deepEqual([all.parts, all.unused, all.waiting, all.judged], [{ count: 2, bytes: RED.length + BLUE.length }, { count: 0, bytes: 0 }, { count: 0, bytes: 0 }, true]);

    // A draft of an agent's branches from the document with both pictures, and Ada takes one out of the document.
    await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
    await ok("office.review.update", { id, expectedVersion: 0, enabled: true }, ada);
    const assistant = await server.app("Slides assistant", ada);
    assert.equal((await tool("office.slide.change", { id, slide, change: "set_title", text: "Quarter, drafted" }, assistant.headers)).refused, false);
    const [draft] = await ok("office.worktree.list", { id }, ada) as DocumentWorktree[];
    await remove(gone.id);
    // OD2-AT-21. The open draft still shows it: freeing leaves it alone, and an agent may not free a document under review.
    assert.deepEqual((await ok(fileSpaceOperations.free, { id }, ada) as FileSpaceFreed).removed, []);
    assert.equal((await tool(fileSpaceOperations.free, { id }, assistant.headers)).refused, true);
    assert.deepEqual(await parts(id, ada), [red, blue].sort());
    await ok("office.worktree.discard", { id, worktree: draft.id }, ada);

    // A picture an editor has uploaded and not placed yet is on its way in: it waits.
    const arriving = await upload(id, RED, ada);
    const space = (await tool(fileSpaceOperations.get, { id }, ada)).output as FileSpace;
    assert.deepEqual([space.unused, space.waiting], [{ count: 1, bytes: RED.length }, { count: 1, bytes: RED.length }]);

    // OD2-AT-20. Freed over MCP: gone with its bytes, told, recorded and out of the storage.
    const [before, objects, content] = [await used(ada), await stored(), await read()];
    const answer = (await tool(fileSpaceOperations.free, { id }, ada)).output as FileSpaceFreed;
    assert.deepEqual({ ...answer, removed: answer.removed.map((part) => part.name) }, { id, removed: [red], bytes: RED.length, judged: true });
    assert.equal(await used(ada), before - RED.length);
    assert.equal(await stored(), objects - 1);
    assert.deepEqual(await parts(id, ada), [blue, arriving].sort());
    assert.deepEqual(await freed(), [{ id, kind: "slide", names: [red], bytes: RED.length }]);
    const audit = await server.database.work.audit.list({ workspace: "default", capability: fileSpaceOperations.free, limit: 20 });
    assert.ok(audit.some((record) => record.actor.id === "ada" && record.channel === "mcp" && record.outcome === "done"), JSON.stringify(audit));
    const asked = await server.refused(filePartOperations.get, { id, name: red }, ada);
    assert.deepEqual(asked, { status: 404, reason: "part_freed" });

    // OD2-AT-23. The current content is as it was; an older version's picture is the sign for one that was removed.
    assert.deepEqual(await read(), content);
    assert.deepEqual((await picture(blue, ada, id)).bytes, BLUE);
    const removed = await picture(red, ada, id);
    assert.equal(removed.status, 200);
    assert.equal(removed.type, "image/png");
    assert.ok(removed.bytes && !removed.bytes.equals(RED));
    assert.deepEqual([removed.bytes.readUInt32BE(16), removed.bytes.readUInt32BE(20)], [320, 240]);
    // A copy is made of what the file has, and the picture placed again is a picture again.
    const copy = await ok("drive.file.copy", { id }, ada) as FileView;
    assert.deepEqual(await parts(copy.id, ada), [blue, arriving].sort());
    await place(RED, "Red again");
    assert.deepEqual((await picture(red, ada, id)).bytes, RED);
  });

  test(`OD2-AT-22 on ${where}: a picture placed again while its file's space is freed is never missing`, async (context) => {
    const server = await on(context, engine);
    const { ok, picture, parts, person, stored, freed } = server;
    const ada = await person("ada", "member");
    const { deck, place, remove, read } = await presentation(server, ada);
    let element = await place(RED, "Red");
    let went = 0;
    for (let round = 0; round < 12; round += 1) {
      await remove(element.id);
      // Its bytes were handed in long ago, so it may go: placed again a moment ago, it would wait.
      await server.database.files.offerPart("default", deck.id, sha256(RED), 1);
      // Both at once, the freeing started a little earlier or later each time.
      const [again, answer] = await Promise.all([
        wait(round % 4 * 4).then(() => place(RED, `Red ${round}`)),
        wait((round + 2) % 3 * 4).then(() => ok(fileSpaceOperations.free, { id: deck.id }, ada) as Promise<FileSpaceFreed>),
      ]);
      element = again;
      went += answer.removed.length;
      assert.ok((await read()).slides[0].elements.some((shown) => shown.id === element.id));
      assert.deepEqual(await parts(deck.id, ada), [sha256(RED)], `round ${round}, where ${answer.removed.length} went`);
      assert.deepEqual((await picture(sha256(RED), ada, deck.id)).bytes, RED);
    }
    assert.ok(went > 0, "in some rounds the picture went before it was placed again");
    assert.equal(await stored(), 1, "each freed copy's bytes are gone, and the kept one's are not");
    // Asked twice at once, the same part is freed and told once.
    await remove(element.id);
    await server.database.files.offerPart("default", deck.id, sha256(RED), 1);
    const told = (await freed()).length;
    const both = await Promise.all([ok(fileSpaceOperations.free, { id: deck.id }, ada), ok(fileSpaceOperations.free, { id: deck.id }, ada)]) as FileSpaceFreed[];
    assert.equal(both.reduce((sum, answer) => sum + answer.removed.length, 0), 1);
    assert.equal((await freed()).length, told + 1);
    assert.equal(await stored(), 0);
  });

  test(`OD2-AT-24 and OD2-AT-25 on ${where}: only the owner and managers free a file's space, the file's state is respected, and a file whose content cannot be read keeps everything`, async (context) => {
    const server = await on(context, engine);
    const { ok, refused, tool, add, parts, person, grant, create, save, freed } = server;
    const ada = await person("ada", "admin"), grace = await person("grace", "member"), lee = await person("lee", "member"), eve = await person("eve", "member");
    await server.database.accounts.addAdministrator("ada@example.com", Date.now());
    await server.database.accounts.claimAdministrator("ada@example.com", "ada");
    const source = randomBytes(900), name = sha256(source);
    const content = { version: 2, source: { type: "image/png", part: name, width: 1600, height: 1000 }, transform: { turns: 0, angle: 0, frame: { cx: 800, cy: 500, width: 1600, height: 1000 } } };

    // OD2-AT-24. An image file of Ada's with a picture nothing ever named, shared with Grace to view and Lee to edit.
    const photo = await create("image", "Photo", ada);
    await add(photo.id, ada, source);
    const original = await add(photo.id, ada, randomBytes(400));
    await server.database.files.offerPart("default", photo.id, original.name, 1);
    await save(photo.id, ada, { ...content, original: { ...content.source, part: original.name } });
    const other = await add(photo.id, ada, randomBytes(300));
    await grant(photo.id, "grace", "viewer", ada);
    await grant(photo.id, "lee", "editor", ada);
    for (const [who, status] of [[grace, 403], [lee, 403], [eve, 404]] as const) {
      for (const operation of [fileSpaceOperations.get, fileSpaceOperations.free]) {
        assert.equal((await refused(operation, { id: photo.id }, who)).status, status);
        assert.equal((await tool(operation, { id: photo.id }, who)).refused, true);
      }
    }
    const reader = await server.app("Reader", ada, "read");
    assert.equal((await tool(fileSpaceOperations.free, { id: photo.id }, reader.headers)).refused, true, "an app that may only read frees nothing");
    assert.deepEqual((await ok(fileSpaceOperations.get, { id: photo.id }, ada) as FileSpace).waiting, { count: 1, bytes: 300 });
    // Once its time is over it can go, and the picture the image shows stays. The time is the organization's setting.
    const files = server.database.files;
    await files.offerPart("default", photo.id, other.name, Date.now() - 2 * 60 * 60 * 1000);
    assert.deepEqual((await ok(fileSpaceOperations.free, { id: photo.id }, ada) as FileSpaceFreed).removed, []);
    await ok("admin.setting.change", { key: "files.newPartHours", value: 1, expectedVersion: 0 }, ada);

    // Locked, under a legal hold, protected for another browser, in Trash: refused as every other change is.
    await ok("drive.file.lock", { id: photo.id, reason: "Final" }, ada);
    assert.equal((await refused(fileSpaceOperations.free, { id: photo.id }, ada)).status, 409);
    await ok("drive.file.unlock", { id: photo.id, reason: "Not yet" }, ada);
    const hold = await ok("admin.retention.hold.create", { name: "Case", app: "drive", targetResources: [photo.id], reason: "Litigation" }, ada) as { id: string };
    assert.deepEqual(await refused(fileSpaceOperations.free, { id: photo.id }, ada), { status: 403, reason: "LEGAL_HOLD" });
    await ok("admin.retention.hold.release", { id: hold.id, reason: "Closed" }, ada);
    await ok("drive.file.trash", { id: photo.id }, ada);
    assert.deepEqual(await refused(fileSpaceOperations.free, { id: photo.id }, ada), { status: 409, reason: "trashed" });
    await ok("drive.file.restore", { id: photo.id }, ada);
    assert.deepEqual(await parts(photo.id, ada), [name, original.name, other.name].sort());
    const done = await ok(fileSpaceOperations.free, { id: photo.id }, ada) as FileSpaceFreed;
    assert.deepEqual(done.removed.map((part) => part.name), [other.name]);
    assert.deepEqual(await parts(photo.id, ada), [name, original.name].sort());
    await ok("authorization.protection.set", { resource: { type: "drive.file", id: photo.id }, reverifyHours: 1, approvers: "administrators" }, ada);
    for (const operation of [fileSpaceOperations.get, fileSpaceOperations.free]) assert.equal((await refused(operation, { id: photo.id }, ada)).status, 403);

    // In a shared drive its managers do, and who may only edit there does not.
    const drive = await ok(teamDriveOperations.create.id, { name: "Marketing" }, ada) as TeamDrive;
    await ok("drive.drive.member.add", { id: drive.id, userId: "grace", role: "manager" }, ada);
    await ok("drive.drive.member.add", { id: drive.id, userId: "lee", role: "contributor" }, ada);
    const banner = await create("image", "Banner", ada, drive.id);
    const spare = await add(banner.id, ada, randomBytes(200));
    await files.offerPart("default", banner.id, spare.name, 1);
    await save(banner.id, ada, { ...content, source: { type: "image/png", data: "iVBORw0KGgo=", width: 1600, height: 1000 }, version: 1 });
    assert.equal((await refused(fileSpaceOperations.free, { id: banner.id }, lee)).status, 403);
    assert.equal((await ok(fileSpaceOperations.free, { id: banner.id }, grace) as FileSpaceFreed).bytes, 200);

    // OD2-AT-25. Nothing can say what is in use: of a kind no module reads, of a content the module does not know.
    const note = await create("upload", "Scan", ada), strange = await create("image", "From a newer version", ada);
    await save(strange.id, ada, { version: 99 });
    for (const file of [note, strange]) {
      const kept = await add(file.id, ada, randomBytes(100));
      await files.offerPart("default", file.id, kept.name, 1);
      const space = await ok(fileSpaceOperations.get, { id: file.id }, ada) as FileSpace;
      assert.deepEqual([space.parts.count, space.unused.count, space.judged], [1, 0, false]);
      assert.deepEqual(await ok(fileSpaceOperations.free, { id: file.id }, ada), { id: file.id, removed: [], bytes: 0, judged: false });
      assert.deepEqual(await parts(file.id, ada), [kept.name]);
    }
    assert.deepEqual((await freed()).map((event) => [event.id, event.bytes]).sort(), [[photo.id, 300], [banner.id, 200]].sort());
  });
}
