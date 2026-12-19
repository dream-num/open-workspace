import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import fastify from "fastify";
import { localBlobStores } from "@open-workspace/connector-storage";
import { COVER_CROP, COVER_REVISION, coverUnits, routes } from "@open-workspace/core/api";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, suiteDirectories } from "./testing.ts";

const directory = suiteDirectories("workspace-file-covers-");

for (const database of ["sqlite", "postgres"]) {
  test(`optional covers retain the authenticated routes when the service stops and recovers on ${database}`, async (context) => {
    let postgres: TestPostgres | undefined;
    if (database === "postgres") postgres = await startTestPostgres();
    let available = true;
    let hits = 0;
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");
    const provider = fastify();
    provider.get("/private/health/ready", (_request, reply) => available
      ? reply.send({ ready: true }) : reply.code(503).send({ ready: false, reason: "browser" }));
    provider.post<{ Params: { unit: string }; Body: { title: string } }>("/private/cover/:unit", (request, reply) => {
      hits++;
      assert.ok(coverUnits.some((unit) => unit === request.params.unit));
      assert.equal(request.headers.cookie, undefined);
      assert.equal(request.headers.authorization, undefined);
      if (!available) return reply.code(503).send({});
      if (!request.body.title) return reply.code(422).send({});
      return reply.type("image/png").header(COVER_CROP, "0,0,1,1").send(image);
    });
    const address = await provider.listen({ host: "127.0.0.1", port: 0 });
    const config = { WORKSPACE_MODULES: "covers", ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}) };
    const site = await accountsServer(context, { ...config, WORKSPACE_COVERS_URL: address + "/private" });
    const local = await accountsServer(context, config);
    context.after(async () => { await provider.close(); await postgres?.stop(); });
    const member = await site.person("reader", "member");
    const localMember = await local.person("local-reader", "member");
    assert.deepEqual((await local.call("GET", routes.status, undefined, localMember)).body.modules.covers, { ready: false, reason: "unconfigured" });
    assert.equal((await local.call("POST", routes.cover("sheet"), { title: "Budget" }, localMember)).status, 503);
    assert.equal((await site.call("POST", routes.cover("doc"), { title: "Budget" })).status, 401);
    assert.equal(hits, 0);
    for (const unit of coverUnits) {
      const reply = await site.server.app.inject({ method: "POST", url: routes.cover(unit), headers: member, payload: { title: "Budget" } });
      assert.equal(reply.statusCode, 200, reply.body); assert.deepEqual(reply.rawPayload, image); assert.equal(reply.headers[COVER_CROP.toLowerCase()], "0,0,1,1");
    }
    assert.equal((await site.call("POST", routes.cover("sheet"), {}, member)).status, 422);
    available = false;
    assert.deepEqual((await site.call("GET", routes.status, undefined, member)).body.modules.covers, { ready: false, reason: "browser" });
    assert.equal((await site.call("POST", routes.cover("sheet"), { title: "Budget" }, member)).status, 503);
    available = true;
    assert.deepEqual((await site.call("GET", routes.status, undefined, member)).body.modules.covers, { ready: true });
    assert.equal((await site.call("POST", routes.cover("sheet"), { title: "Budget" }, member)).status, 200);
    const tool = await site.mcp("tools/call", { name: "office_page_render", arguments: { unit: "sheet", content: { title: "Budget" } } }, member);
    assert.equal(tool.body.result.content[0].type, "image", JSON.stringify(tool.body));
    assert.equal(tool.body.result.content[0].data, image.toString("base64"));
  });
}

test("persisted file covers serve native docs and PDF uploads over HTTP and MCP, cache by revision, and enforce authorization", async (context) => {
  const unitImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");
  const pdfImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  let unitHits = 0;
  let pdfHits = 0;

  const provider = fastify();
  provider.addContentTypeParser("application/pdf", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  provider.get("/health/ready", (_req, reply) => reply.send({ ready: true }));
  provider.post<{ Params: { unit: string } }>("/cover/:unit", (request, reply) => {
    if (request.params.unit === "pdf") {
      pdfHits++;
      return reply.type("image/png").send(pdfImage);
    }
    unitHits++;
    return reply.type("image/png").header(COVER_CROP, "0,0,16,16").send(unitImage);
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  const site = await accountsServer(context, {
    WORKSPACE_COVERS_URL: address,
    WORKSPACE_COVERS_DEBOUNCE_SECONDS: "60",
  });
  context.after(async () => { await provider.close(); });

  const owner = await site.person("owner", "member");
  const stranger = await site.person("stranger", "member");

  // 1. Native document: save snapshot, fetch persisted cover via GET /workspace-api/files/:id/cover & MCP.
  const created = await site.call("POST", routes.files, { kind: "doc", name: "Spec", parentId: null }, owner);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const docId = created.body.id as string;
  const saved = await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "Spec" }, preview: "Spec", base: created.body.createdAt }, owner);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  // Unauthenticated and unauthorized callers are refused.
  assert.equal((await site.call("GET", routes.fileCover(docId))).status, 401);
  assert.equal((await site.call("GET", routes.fileCover(docId), undefined, stranger)).status, 404);

  // Authorized owner renders once and persists in BLOB_STORAGE.
  const first = await site.server.app.inject({ method: "GET", url: routes.fileCover(docId), headers: owner });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.rawPayload, unitImage);
  assert.equal(first.headers[COVER_CROP.toLowerCase()], "0,0,16,16");
  assert.ok(Number(first.headers[COVER_REVISION.toLowerCase()]) > 0);
  assert.equal(first.headers["cache-control"], "private, no-store");
  const hitsAfterFirst = unitHits;
  assert.ok(hitsAfterFirst >= 1);

  // Second request serves from BLOB_STORAGE without hitting the cover renderer again.
  const second = await site.server.app.inject({ method: "GET", url: routes.fileCover(docId), headers: owner });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.rawPayload, unitImage);
  assert.equal(unitHits, hitsAfterFirst, "second request must hit persisted cover store");

  // MCP tool office_file_cover returns the same persisted PNG without extra render.
  const tool = await site.mcp("tools/call", { name: "office_file_cover", arguments: { id: docId } }, owner);
  assert.equal(tool.body.result.content[0].type, "image", JSON.stringify(tool.body));
  assert.equal(tool.body.result.content[0].data, unitImage.toString("base64"));
  assert.equal(unitHits, hitsAfterFirst);

  // Updating the document creates a new revision and writes a fresh write-once cover cleanly.
  const saved2 = await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "Spec v2" }, preview: "Spec v2", base: saved.body.savedAt }, owner);
  assert.equal(saved2.status, 200, JSON.stringify(saved2.body));
  const afterUpdate = await site.server.app.inject({ method: "GET", url: routes.fileCover(docId), headers: owner });
  assert.equal(afterUpdate.statusCode, 200, afterUpdate.body);
  assert.deepEqual(afterUpdate.rawPayload, unitImage);
  assert.ok(Number(afterUpdate.headers[COVER_REVISION.toLowerCase()]) >= saved2.body.savedAt);

  // 2. Uploaded PDF original renders directly via POST /cover/pdf without converting to a Univer doc.
  const pdfCreated = await site.call("POST", routes.files, { kind: "upload", name: "Handbook.pdf", parentId: null, mediaType: "application/pdf", size: 12 }, owner);
  assert.equal(pdfCreated.status, 201, JSON.stringify(pdfCreated.body));
  const pdfId = pdfCreated.body.id as string;
  const pdfPut = await site.server.app.inject({
    method: "PUT",
    url: routes.fileBytes(pdfId),
    headers: { ...owner, "content-type": "application/octet-stream" },
    payload: Buffer.from("%PDF-1.4\n%%EOF"),
  });
  assert.equal(pdfPut.statusCode, 200, pdfPut.body);

  const pdfCover = await site.server.app.inject({ method: "GET", url: routes.fileCover(pdfId), headers: owner });
  assert.equal(pdfCover.statusCode, 200, pdfCover.body);
  assert.deepEqual(pdfCover.rawPayload, pdfImage);
  assert.ok(pdfHits >= 1, "uploaded PDF routed to POST /cover/pdf");

  // 3. Trashed file cover is refused with 404.
  await site.call("PATCH", routes.file(docId), { trashedAt: Date.now() }, owner);
  assert.equal((await site.call("GET", routes.fileCover(docId), undefined, owner)).status, 404);

  // 4. EN2 protection and noDownload sensitivity labels refuse covers with 403 and purge persisted blobs.
  const admin = await site.person("sec-admin", "admin");
  const en2Doc = await site.call("POST", routes.files, { kind: "doc", name: "Secret Spec", parentId: null }, admin);
  const en2Id = en2Doc.body.id as string;
  await site.call("PUT", routes.fileContent(en2Id), { content: { id: en2Id, title: "Secret" }, preview: "Secret", base: en2Doc.body.createdAt }, admin);
  assert.equal((await site.server.app.inject({ method: "GET", url: routes.fileCover(en2Id), headers: admin })).statusCode, 200);

  const protectRes = await site.capability("authorization.protection.set", {
    resource: { type: "drive.file", id: en2Id },
    reverifyHours: 1,
    approvers: "administrators",
  }, admin);
  assert.equal(protectRes.status, 200, JSON.stringify(protectRes.body));
  assert.equal((await site.call("GET", routes.fileCover(en2Id), undefined, admin)).status, 403);

  const labeledDoc = await site.call("POST", routes.files, { kind: "doc", name: "Restricted Doc", parentId: null }, admin);
  const labeledId = labeledDoc.body.id as string;
  await site.call("PUT", routes.fileContent(labeledId), { content: { id: labeledId, title: "Restricted" }, preview: "Restricted", base: labeledDoc.body.createdAt }, admin);
  assert.equal((await site.server.app.inject({ method: "GET", url: routes.fileCover(labeledId), headers: admin })).statusCode, 200);

  const labelDef = await site.capability("drive.label.definition.create", {
    name: "No Download",
    description: "Forbids download and previews",
    rules: { noDownload: true },
  }, admin);
  assert.equal(labelDef.status, 200, JSON.stringify(labelDef.body));
  const labelId = (labelDef.body.output ?? labelDef.body).id as string;
  const assign = await site.capability("drive.file.label.set", { id: labeledId, labelId }, admin);
  assert.equal(assign.status, 200, JSON.stringify(assign.body));
  assert.equal((await site.call("GET", routes.fileCover(labeledId), undefined, admin)).status, 403);
});

test("DRV-06: an Office upload gets one background cover per byte revision without opening or editing the original", async (context) => {
  const bytes = await readFile("tests/fixtures/prices.xlsx");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  const provider = fastify();
  let renders = 0;
  provider.post<{ Body: { sheetOrder: string[] } }>("/cover/sheet", (request, reply) => {
    assert.ok(request.body.sheetOrder.length);
    renders++;
    return reply.type("image/png").send(png);
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  context.after(() => provider.close());
  const site = await accountsServer(context, {
    WORKSPACE_MODULES: "files,drive,office,exchange,admin,organization,authorization,covers",
    WORKSPACE_COVERS_URL: address, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
  });
  const owner = await site.person("spreadsheet-owner", "member");
  const created = await site.call("POST", routes.files, { kind: "upload", name: "Prices.xlsx", parentId: null }, owner);
  assert.equal(created.status, 201);
  const id = created.body.id;
  const tasks = async () => (await site.database.work.tasks.list({ workspace: "default", limit: 100 }))
    .filter(task => task.kind === "office.cover.render" && (task.input as { fileId: string }).fileId === id);
  const upload = async (expected: number) => {
    const saved = await site.server.app.inject({
      method: "PUT", url: routes.fileBytes(id), headers: { ...owner, "content-type": "application/octet-stream" }, payload: bytes,
    });
    assert.equal(saved.statusCode, 200);
    const revision = saved.json().savedAt;
    const until = Date.now() + 15_000;
    while (!(await tasks()).some(task => task.state === "done" && (task.output as { revision?: number })?.revision === revision)) {
      if (Date.now() >= until) assert.fail("The worker did not persist the uploaded workbook cover");
      await wait(50);
    }
    assert.equal((await tasks()).length, expected);
    const image = await site.server.app.inject({ method: "GET", url: routes.fileCover(id), headers: owner });
    assert.equal(image.headers[COVER_REVISION.toLowerCase()], String(revision));
    assert.deepEqual(image.rawPayload, png);
    assert.equal(renders, expected);
  };
  await upload(1);
  assert.equal((await site.call("PATCH", routes.file(id), { name: "Renamed.xlsx" }, owner)).status, 200);
  const tool = await site.mcp("tools/call", { name: "office_file_cover", arguments: { id } }, owner);
  assert.equal(tool.body.result.content[0].data, png.toString("base64"));
  assert.equal(renders, 1);
  const original = await site.server.app.inject({ method: "GET", url: routes.fileContent(id), headers: owner });
  assert.deepEqual(original.rawPayload, bytes);
  await upload(2);
});

test("background cover rendering integrates with OWS TASKS covers queue and coalesces continuous saves across nodes", async (context) => {
  const webpImage = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
  const pngImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");
  let unitRenders = 0;
  let pdfRenders = 0;

  const provider = fastify();
  provider.addContentTypeParser("application/pdf", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  provider.get("/health/ready", (_req, reply) => reply.send({ ready: true }));
  provider.post<{ Params: { unit: string } }>("/cover/:unit", (request, reply) => {
    if (request.params.unit === "pdf") {
      pdfRenders++;
      const wantsWebp = String(request.headers.accept ?? "").includes("image/webp");
      return reply.type(wantsWebp ? "image/webp" : "image/png").send(wantsWebp ? webpImage : pngImage);
    }
    unitRenders++;
    return reply.type("image/png").send(pngImage);
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  const site = await accountsServer(context, {
    WORKSPACE_COVERS_URL: address,
    WORKSPACE_COVERS_DEBOUNCE_SECONDS: "300",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
  });
  context.after(async () => { await provider.close(); });

  const owner = await site.person("worker-owner", "member");
  const admin = await site.person("worker-admin", "admin");

  // 1. Uploaded PDF enqueues on OWS's `covers` worker queue, renders WebP via worker, and serves from cache with 0 extra renders.
  const pdfCreated = await site.call("POST", routes.files, { kind: "upload", name: "Cluster.pdf", parentId: null, mediaType: "application/pdf", size: 12 }, owner);
  const pdfId = pdfCreated.body.id as string;
  await site.server.app.inject({
    method: "PUT",
    url: routes.fileBytes(pdfId),
    headers: { ...owner, "content-type": "application/octet-stream" },
    payload: Buffer.from("%PDF-1.4\n%%EOF"),
  });

  const waitFor = async (check: () => Promise<boolean> | boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 40));
    }
  };

  // Drive the OWS embedded worker pipeline (outbox -> office.covers subscriber -> covers TASKS queue -> worker execution).
  await waitFor(() => pdfRenders >= 1);
  assert.equal(pdfRenders, 1, "worker rendered uploaded PDF cover on the covers TASKS queue");

  const fetchedPdf = await site.server.app.inject({ method: "GET", url: routes.fileCover(pdfId), headers: owner });
  assert.equal(fetchedPdf.statusCode, 200);
  assert.equal(fetchedPdf.headers["content-type"], "image/webp");
  assert.deepEqual(fetchedPdf.rawPayload, webpImage);
  assert.equal(pdfRenders, 1, "GET /files/:id/cover served worker-rendered WebP from BLOB_STORAGE");

  // 2. Rapid continuous saves to a doc with an existing cover coalesce into ONE delayed task on the `covers` queue.
  const doc = await site.call("POST", routes.files, { kind: "doc", name: "Burst", parentId: null }, owner);
  const docId = doc.body.id as string;
  const s1 = await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "v1" }, preview: "v1", base: doc.body.createdAt }, owner);
  // Seed initial cover via GET so subsequent saves enter the debounced bucket path.
  const initial = await site.server.app.inject({ method: "GET", url: routes.fileCover(docId), headers: owner });
  assert.equal(initial.statusCode, 200);
  // GET and the creation worker can race. Finish the initial work before
  // measuring renders caused by later saves, even on a busy worker.
  const documentTasks = async () => (await site.database.work.tasks.list({ workspace: "default", limit: 100 }))
    .filter(task => task.kind === "office.cover.render" && task.queue === "covers" && (task.input as { fileId?: string })?.fileId === docId);
  const waitForSaves = async (count: number) => {
    const events = await site.database.work.outbox.list({ workspace: "default", limit: 100 });
    const saves = events.filter(event => event.type === "files.file.saved" && (event.data as { id: string }).id === docId);
    assert.equal(saves.length, count);
    const delivered = async () => {
      const tasks = await site.database.work.tasks.list({ workspace: "default", queue: "events", limit: 100 });
      return saves.every(save => tasks.some(task => {
        const input = task.input as { event?: string; subscriber?: string };
        return task.state === "done" && input.subscriber === "office.covers" && input.event === save.id;
      }));
    };
    await waitFor(delivered);
    assert.ok(await delivered(), "the cover subscriber processed all document saves");
  };
  await waitForSaves(1);
  const initialRenderDone = async () => {
    const immediate = (await documentTasks()).filter(task => !task.idempotencyKey?.startsWith("cover:save:"));
    return immediate.length > 0 && immediate.every(task => task.state === "done");
  };
  await waitFor(initialRenderDone);
  assert.ok(await initialRenderDone(), "worker completed the initial document cover");

  // Avoid straddling the 300s debounce bucket boundary in wall-clock time.
  if (Date.now() % 300_000 > 296_000) await new Promise((r) => setTimeout(r, 4_500));
  const rendersBeforeBurst = unitRenders;
  const s2 = await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "v2" }, preview: "v2", base: s1.body.savedAt }, owner);
  await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "v3" }, preview: "v3", base: s2.body.savedAt }, owner);
  await waitForSaves(3);
  const coverTasks = (await documentTasks()).filter(task => task.state === "queued");
  assert.equal(coverTasks.length, 1, "multiple saves within debounce window coalesced into one delayed OWS task");
  assert.ok(coverTasks[0].runAfter > Date.now(), "the queued cover is scheduled for a future bucket");
  assert.equal(unitRenders, rendersBeforeBurst, "debounced task waits until runAfter before rendering");

  // 3. Attaching a noDownload classification label emits `drive.file.label.changed` and purges persisted cover blobs.
  const coversArea = localBlobStores(site.data).area("covers");
  const countBlobs = async () => {
    let n = 0;
    for await (const _ of coversArea.list()) n++;
    return n;
  };
  const beforeLabelPurge = await countBlobs();
  assert.ok(beforeLabelPurge >= 2, "both pdf and doc covers persisted before label restriction");

  const labelDef = await site.capability("drive.label.definition.create", {
    name: "Worker No Download",
    description: "Purges persisted covers via drive.file.label.changed",
    rules: { noDownload: true },
  }, admin);
  assert.equal(labelDef.status, 200, JSON.stringify(labelDef.body));
  const labelId = (labelDef.body.output ?? labelDef.body).id as string;
  const assign = await site.capability("drive.file.label.set", { id: pdfId, labelId }, owner);
  assert.equal(assign.status, 200, JSON.stringify(assign.body));
  await waitFor(async () => (await countBlobs()) < beforeLabelPurge);
  assert.ok((await countBlobs()) < beforeLabelPurge, "persisted cover blob purged when noDownload label applied");
});

test("Site covers follow the authorized draft or release and recheck grants before returning cached bytes", async (context) => {
  const provider = fastify();
  const homes: string[] = [];
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  provider.post<{ Body: { files: { path: string; content: string }[] } }>("/cover/site", (request, reply) => {
    assert.deepEqual(request.body.files.map(file => file.path), ["index.html", "style.css"]);
    assert.equal(request.headers.cookie, undefined);
    homes.push(Buffer.from(request.body.files[0].content, "base64").toString());
    return reply.type("image/png").send(png);
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  context.after(() => provider.close());
  const { capability, person, server } = await accountsServer(context, {
    WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites,covers", WORKSPACE_COVERS_URL: address,
    WORKSPACE_SITES_ORIGIN: "http://sites.localhost:4998",
  });
  const owner = await person("ada", "admin");
  const reader = await person("grace", "member");
  const first = "<h1>Published home</h1>";
  const second = "<h1>New draft</h1>";
  const { body: { id: site } } = await capability("sites.project.create", { name: "Home", files: [
    { path: "index.html", content: first }, { path: "style.css", content: "h1 { color: green }" },
    { path: "other.html", content: "Other page" }, { path: "app.js", content: "void 0;" },
  ] }, owner);
  const url = routes.fileCover(site);
  const image = (headers: Record<string, string>) => server.app.inject({ method: "GET", url, headers });
  assert.equal((await image(reader)).statusCode, 404);
  const subject = { kind: "user", id: "grace" };
  assert.equal((await capability("sites.access.grant", { site, role: "viewer", subject }, owner)).status, 200);
  assert.equal((await image(reader)).statusCode, 404);
  const [one, other] = await Promise.all([image(owner), image(owner)]);
  assert.equal(one.statusCode, 200, one.body);
  assert.equal(other.statusCode, 200);
  assert.deepEqual(homes, [first]);
  const revision = one.headers["x-cover-revision"];
  assert.equal(one.headers["cache-control"], "private, no-store");
  assert.equal((await image(owner)).headers["x-cover-revision"], revision);
  assert.equal((await capability("sites.release.publish", { site }, owner)).status, 200);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "index.html", content: second }] }, owner)).status, 200);
  assert.equal((await image(reader)).headers["x-cover-revision"], revision);
  const updated = await image(owner);
  assert.equal(updated.statusCode, 200);
  assert.notEqual(updated.headers["x-cover-revision"], revision);
  assert.deepEqual(homes, [first, second]);
  assert.equal((await capability("sites.access.revoke", { site, subject }, owner)).status, 200);
  assert.equal((await image(reader)).statusCode, 404);
});

test("the Forms worker persists each saved cover before it is opened and rechecks audience on cache hits", async (context) => {
  const provider = fastify();
  const titles: string[] = [];
  const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
  provider.post<{ Body: { headerArtwork: string; questions: { title: string }[] } }>("/cover/form", (request, reply) => {
    assert.deepEqual(Object.keys(request.body).sort(), ["accentColor", "backgroundColor", "headerArtwork", "questions", "title"]);
    assert.equal(request.body.headerArtwork, "event-registration");
    assert.deepEqual(Object.keys(request.body.questions[0]).sort(), ["required", "title", "type"]);
    titles.push(request.body.questions[0].title);
    return reply.type("image/webp").send(webp);
  });
  const address = await provider.listen({ host: "127.0.0.1", port: 0 });
  context.after(() => provider.close());
  const site = await accountsServer(context, {
    WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,forms,covers",
    WORKSPACE_COVERS_URL: address, WORKSPACE_COVERS_DEBOUNCE_SECONDS: "0",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
  });
  const owner = await site.person("form-owner", "admin");
  const viewer = await site.person("form-viewer", "member");
  const created = await site.capability("forms.form.create", { title: "Equipment", templateId: "event-registration" }, owner);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const form = created.body;
  const area = localBlobStores(site.data).area("covers");
  const waitForStored = async (version?: number) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const keys: string[] = [];
      for await (const item of area.list()) if (item.key.endsWith(".webp")) keys.push(item.key);
      if (version === undefined ? !keys.length : keys.some(key => key.endsWith("-" + version + ".webp"))) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(version === undefined ? "The worker did not purge the form cover" : "The worker did not persist form version " + version);
  };
  const read = (headers: Record<string, string>) => site.server.app.inject({ method: "GET", url: routes.fileCover(form.fileId), headers });
  await waitForStored(form.version);
  assert.equal((await read(viewer)).statusCode, 404);
  const questions = form.questions.map((q: { title: string }, index: number) => index ? q : { ...q, title: "Department and contact" });
  const updated = await site.capability("forms.form.update", { id: form.id, expectedVersion: form.version, questions }, owner);
  assert.equal(updated.status, 200);
  await waitForStored(updated.body.version);
  assert.equal((await read(owner)).headers["x-cover-revision"], String(updated.body.version));
  const tool = await site.mcp("tools/call", { name: "office_file_cover", arguments: { id: form.fileId } }, owner);
  assert.equal(tool.body.result?.content?.[0]?.mimeType, "image/webp", JSON.stringify(tool.body));
  assert.deepEqual(titles, [form.questions[0].title, "Department and contact"]);
  const published = await site.capability("forms.form.publish", { id: form.id, audience: { kind: "organization" } }, owner);
  assert.equal(published.status, 200);
  await waitForStored(published.body.form.version);
  assert.equal((await read(viewer)).statusCode, 200);
  const label = await site.capability("drive.label.definition.create", { name: "Private responses", rules: { noDownload: true } }, owner);
  assert.equal(label.status, 200);
  const onBase = { id: form.baseFileId, labelId: label.body.id };
  assert.equal((await site.capability("drive.file.label.set", { ...onBase, values: {} }, owner)).status, 200);
  assert.equal((await read(viewer)).statusCode, 404);
  await waitForStored();
  assert.equal((await site.capability("drive.file.label.remove", onBase, owner)).status, 200);
  assert.equal((await read(owner)).statusCode, 200);
  const closed = await site.capability("forms.form.unpublish", { id: form.id }, owner);
  assert.equal(closed.status, 200);
  assert.equal((await read(viewer)).statusCode, 404);
  const removed = await site.capability("forms.form.delete", { id: form.id }, owner);
  assert.equal(removed.status, 200);
  assert.equal((await read(owner)).statusCode, 404);
  await waitForStored();
});

test("a restarted workspace serves the saved Form WebP with no renderer configured", async (context) => {
  const config = { WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,forms,covers", WORKSPACE_DATA: directory("form-restart-") };
  let fileId = "";
  let revision: string | undefined;
  let saved: Buffer | undefined;
  await context.test("persist the updated question", async step => {
    const provider = fastify();
    const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
    provider.post<{ Body: { questions: { title: string }[] } }>("/cover/form", (request, reply) => {
      assert.equal(request.body.questions[0].title, "Department");
      return reply.type("image/webp").send(webp);
    });
    const address = await provider.listen({ host: "127.0.0.1", port: 0 });
    step.after(() => provider.close());
    const site = await accountsServer(step, { ...config, WORKSPACE_COVERS_URL: address });
    const owner = await site.person("form-owner", "admin");
    const created = await site.capability("forms.form.create", { title: "Equipment", templateId: "event-registration" }, owner);
    assert.equal(created.status, 200);
    fileId = created.body.fileId;
    const questions = created.body.questions.map((q: { title: string }, i: number) => i ? q : { ...q, title: "Department" });
    const update = await site.capability("forms.form.update", { id: created.body.id, expectedVersion: created.body.version, questions }, owner);
    assert.equal(update.status, 200);
    const image = await site.server.app.inject({ method: "GET", url: routes.fileCover(fileId), headers: owner });
    assert.equal(image.statusCode, 200);
    assert.deepEqual(image.rawPayload, webp);
    revision = String(update.body.version);
    saved = image.rawPayload;
  });
  await context.test("read from disk after both services stopped", async step => {
    const restarted = await accountsServer(step, config);
    const owner = await restarted.person("form-owner", "admin");
    const image = await restarted.server.app.inject({ method: "GET", url: routes.fileCover(fileId), headers: owner });
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers["x-cover-revision"], revision);
    assert.equal(image.headers["content-type"], "image/webp");
    assert.deepEqual(image.rawPayload, saved);
  });
});
