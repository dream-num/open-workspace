import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import { localBlobStores } from "@open-workspace/connector-storage";
import { COVER_CROP, COVER_REVISION, coverUnits, routes } from "@open-workspace/core/api";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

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
  await new Promise((r) => setTimeout(r, 150));
  const rendersBeforeBurst = unitRenders;

  // Avoid straddling the 300s debounce bucket boundary in wall-clock time.
  if (Date.now() % 300_000 > 296_000) await new Promise((r) => setTimeout(r, 4_500));
  const s2 = await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "v2" }, preview: "v2", base: s1.body.savedAt }, owner);
  await site.call("PUT", routes.fileContent(docId), { content: { id: docId, title: "v3" }, preview: "v3", base: s2.body.savedAt }, owner);
  const queuedBurst = async () => (await site.database.work.tasks.list({ workspace: "default", limit: 100 }))
    .filter((task) => task.kind === "office.cover.render" && task.queue === "covers" && (task.input as { fileId?: string })?.fileId === docId && task.state === "queued");
  await waitFor(async () => (await queuedBurst()).length >= 1);
  await new Promise((r) => setTimeout(r, 200));
  const coverTasks = await queuedBurst();
  assert.equal(coverTasks.length, 1, "multiple saves within debounce window coalesced into one delayed OWS task");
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
