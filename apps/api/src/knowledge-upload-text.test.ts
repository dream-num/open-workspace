import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { createZipArchive } from "@open-workspace/server-core/data-export";
import { readArchiveSafely } from "@open-workspace/server-core/export-import/zip";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";
import { knowledgePdf } from "./knowledge-pdf.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": local OCR isolates tiers, credentials and document permissions", async t => {
  const calls: string[] = [];
  const local = createServer(async (req, res) => {
    assert.equal(req.headers["x-workspace-ocr"], "1");
    assert.equal(req.headers["ocp-apim-subscription-key"], undefined);
    const tier = req.url?.slice("/ocr/".length);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET") { res.end(JSON.stringify({ tier })); return; }
    for await (const _part of req) { /* Consume the upload. */ }
    calls.push(req.url!);
    if (tier === "medium") { res.writeHead(503).end(); return; }
    const pdf = req.headers["content-type"] === "application/pdf";
    const page = pdf ? 3 : 1;
    assert.equal(req.headers["x-ocr-pages"], String(page));
    assert.equal(req.headers["x-ocr-page-count"], String(page));
    res.end(JSON.stringify({ tier, pages: [{ page, text: (pdf ? "Scanned" : "Receipt") + tier }] }));
  });
  await new Promise<void>(resolve => local.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(done => local.close(() => done())));
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_OCR_PORT: String((local.address() as AddressInfo).port),
    WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,office,exchange,knowledge,models", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await site.person("ada", "owner"), bob = await site.person("bob", "member");
  await site.database.accounts.addAdministrator("ada@example.com", Date.now());
  await site.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object = {}, reader = owner) => {
    const res = await site.capability(id, input, reader);
    assert.equal(res.status, 200, id + " " + JSON.stringify(res.body));
    return res.body;
  };
  const configure = (key: string, value: unknown, expectedVersion = 0) => ok("admin.setting.change", { key: "knowledge." + key, value, expectedVersion });
  const search = async (query: string, reader = owner) => (await ok("knowledge.search", { query, type: "drive.file", ranking: "keyword" }, reader)).passages;
  const upload = async (name: string, mediaType: string, bytes: Buffer) => {
    const row = await site.call("POST", routes.files, { name, kind: "upload", parentId: null, size: bytes.length, mediaType }, owner);
    assert.equal(row.status, 201);
    assert.equal((await site.call("PUT", routes.fileBytes(row.body.id), bytes, { ...owner, "content-type": "application/octet-stream" })).status, 200);
    return row.body.id;
  };
  await configure("ocrUrl", "http://127.0.0.1:" + (local.address() as AddressInfo).port);
  await configure("ocrCredential", "fixture-remote-only");
  await ok("admin.setting.change", { key: "models.policy.privateData", value: ["files"], expectedVersion: 0 });
  await configure("ocrEnabled", true);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "unavailable" });
  await configure("ocrMode", "local");
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "ready" });
  const id = await upload("Document.png", "image/png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC7cAAAAASUVORK5CYII=", "base64"));
  await t.waitFor(async () => assert.equal((await search("Receiptsmall")).length, 1), { timeout: 20000 });
  assert.deepEqual(await search("Receiptsmall", bob), []);
  assert.equal((await ok("drive.image.read", { id })).text, "Receiptsmall");
  const subject = { kind: "user", id: "bob" };
  await ok("drive.access.grant", { id, subject, role: "viewer" });
  const [hit] = await search("Receiptsmall", bob);
  assert.equal(hit.resource.id, id);
  assert.equal((await ok("drive.image.read", { id }, bob)).text, "Receiptsmall");
  await ok("drive.access.revoke", { id, subject });
  assert.ok([403, 404].includes((await site.capability("drive.image.read", { id }, bob)).status));
  assert.deepEqual(await search("Receiptsmall", bob), []);
  await configure("ocrLocalTier", "tiny");
  assert.equal((await site.capability("knowledge.passage.get", { id: hit.id }, owner)).status, 404);
  await t.waitFor(async () => assert.equal((await search("Receipttiny")).length, 1), { timeout: 20000 });
  const historical = { query: "Receipttiny", type: "drive.file", asOf: Date.now() };
  assert.equal((await ok("knowledge.search", historical)).passages.length, 1);
  const mixed = await upload("Mixed.pdf", "application/pdf", Buffer.from(knowledgePdf()));
  const read = await ok("drive.pdf.read", { id: mixed });
  assert.match(JSON.stringify(read.pages), /February/);
  assert.deepEqual(read.pages.at(-1), { page: 3, text: "Scannedtiny" });
  await t.waitFor(async () => assert.deepEqual((await search("Scannedtiny"))[0]?.anchor, { kind: "page", page: 3 }), { timeout: 20000 });
  const fixture = await readFile(new URL("./fixtures/office-picture.docx", import.meta.url));
  const scanned = createZipArchive(readArchiveSafely(fixture).map(({ path, data }) => ({
    path, data: path === "word/document.xml" ? Buffer.from(data.toString().replace("Before the picture", "")) : data,
  })));
  const word = await upload("Scanned.doc", "application/msword", scanned);
  await t.waitFor(async () => assert.ok((await search("Receipttiny")).some((p: KnowledgePassage) =>
    p.resource.id === word && p.anchor.kind === "paragraph" && p.anchor.start === 1)), { timeout: 20000 });
  assert.deepEqual(await search("Receipttiny", bob), []);
  const beforeSwitch = { ...historical, asOf: Date.now() };
  assert.equal((await ok("knowledge.search", beforeSwitch)).passages.length, 2);
  await configure("ocrLocalTier", "medium", 1);
  assert.deepEqual((await ok("knowledge.search", beforeSwitch)).passages, []);
  assert.deepEqual((await ok("knowledge.search", historical)).passages, []);
  await t.waitFor(() => assert.ok(calls.includes("/ocr/medium")), { timeout: 20000 });
  assert.deepEqual(await search("Receipttiny"), []);
  await configure("ocrMode", "off", 1);
  assert.equal((await site.capability("drive.image.read", { id }, owner)).body.code, "not_enabled");
  assert.doesNotMatch(JSON.stringify(await ok("drive.pdf.read", { id: mixed })), /Scanned/);
  assert.deepEqual((await ok("knowledge.search", historical)).passages, []);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "not_configured" });
  await configure("ocrMode", undefined, 2);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "not_configured" }, "reset cannot revive the old remote switch");
  assert.equal((await site.capability("admin.setting.change", { key: "knowledge.ocrEnabled", value: true, expectedVersion: 1 }, owner)).status, 409);
  await t.waitFor(async () => assert.ok((await search("February")).length), { timeout: 20000 });
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a configured OCR service recognizes an upload only within its current indexing and access rules", async t => {
  let address = "", submitted = 0, polls = 0, requests = 0, online = true;
  const postedPages: (string | null)[] = [];
  let pollMode: "ready" | "malformed" | "failed" = "ready";
  const problemPolls = { malformed: 0, failed: 0 };
  const endpoint = createServer(async (req, res) => {
    requests++;
    res.setHeader("content-type", "application/json");
    if (req.headers["ocp-apim-subscription-key"] !== "local-fixture") { res.writeHead(403).end("{}"); return; }
    if (!online) { res.writeHead(503).end("{}"); return; }
    if (req.method === "POST") {
      for await (const _part of req) { /* Consume the uploaded test image. */ }
      submitted++;
      postedPages.push(new URL(req.url!, address).searchParams.get("pages"));
      res.writeHead(202, { "operation-location": address + "/documentintelligence/documentModels/prebuilt-read/analyzeResults/image-" + submitted, "retry-after": "0" }).end();
    } else if (req.url?.includes("analyzeResults")) {
      polls++;
      if (pollMode === "malformed") { problemPolls.malformed++; res.end("{"); return; }
      if (pollMode === "failed") { problemPolls.failed++; res.end(JSON.stringify({ status: "failed" })); return; }
      const submittedId = Number(req.url.match(/image-(\d+)/)?.[1]);
      const pages = postedPages[submittedId - 1] === "3" ? [
        { pageNumber: 3, lines: [{ content: "Amberite scan detail" }] },
        { pageNumber: 2, lines: [{ content: "Unrequested page data" }] },
      ] : [{ pageNumber: 1, lines: [{ content: "Jasperite invoice" }] }];
      res.end(JSON.stringify({ status: "succeeded", analyzeResult: { pages } }));
    } else res.end(JSON.stringify({ modelId: "prebuilt-read" }));
  });
  await new Promise<void>(resolve => endpoint.listen(0, "127.0.0.1", resolve));
  address = "http://127.0.0.1:" + (endpoint.address() as AddressInfo).port;
  t.after(() => new Promise<void>(done => endpoint.close(() => done())));
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,office,exchange,knowledge,models", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await site.person("ada", "owner", "default", 600_000), bob = await site.person("bob", "member", "default", 600_000), admin = await site.person("carol", "admin", "default", 600_000);
  await site.database.accounts.addAdministrator("ada@example.com", Date.now()); await site.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object = {}, reader = owner) => {
    const res = await site.capability(id, input, reader);
    assert.equal(res.status, 200, id + " " + JSON.stringify(res.body)); return res.body;
  };
  const configure = (key: string, value: unknown, expectedVersion = 0) => ok("admin.setting.change", { key: "knowledge." + key, value, expectedVersion });
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "not_configured" });
  assert.equal((await site.capability("knowledge.ocr.test", {}, bob)).status, 403);
  assert.equal((await site.capability("admin.setting.change", { key: "knowledge.ocrUrl", value: address, expectedVersion: 0 }, admin)).status, 403);
  await configure("ocrUrl", address);
  await configure("ocrCredential", "local-fixture");
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "not_configured" });
  assert.equal(requests, 0, "off does not contact the configured service");
  assert.equal(submitted, 0);
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC7cAAAAASUVORK5CYII=", "base64");
  const row = await site.call("POST", routes.files, { name: "Invoice scan", kind: "upload", parentId: null, size: bytes.length, mediaType: "image/png" }, owner);
  assert.equal(row.status, 201); const id = row.body.id;
  assert.equal((await site.call("PUT", routes.fileBytes(id), bytes, { ...owner, "content-type": "application/octet-stream" })).status, 200);
  const search = async (query: string, reader = owner) => (await ok("knowledge.search", { query, type: "drive.file", ranking: "keyword" }, reader)).passages;
  await t.waitFor(async () => assert.ok((await search("scan")).length), { timeout: 15000 });
  assert.deepEqual(await search("Jasperite"), []);
  assert.equal(submitted, 0);
  await configure("ocrEnabled", true);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "ready" });
  await t.waitFor(async () => assert.ok((await search("Jasperite")).length), { timeout: 20000 });
  const [hit] = await search("Jasperite");
  assert.deepEqual(hit.anchor, { kind: "page", page: 1 }); assert.equal(hit.resource.id, id); assert.equal(submitted, 1); assert.ok(polls >= 1);
  assert.deepEqual(await search("Jasperite", bob), []);
  await ok("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  const image = (await site.mcp("tools/call", { name: "drive_image_read", arguments: { id } }, bob)).body.result;
  assert.match(JSON.parse(image.content[0].text).text, /Jasperite/);
  assert.equal(submitted, 1, "reuse the current revision's remote OCR receipt");
  const tool = (await site.mcp("tools/call", { name: "knowledge_search", arguments: { query: "Jasperite", type: "drive.file" } }, bob)).body.result;
  assert.deepEqual(JSON.parse(tool.content[0].text).passages.map((p: { id: string }) => p.id), [hit.id]);
  await ok("drive.access.revoke", { id, subject: { kind: "user", id: "bob" } });
  assert.equal((await site.capability("knowledge.passage.get", { id: hit.id }, bob)).status, 404);
  await configure("ocrEnabled", false, 1);
  assert.deepEqual(await search("Jasperite"), []);
  assert.equal((await site.capability("knowledge.passage.get", { id: hit.id }, owner)).status, 404);
  assert.equal(submitted, 1);
  online = false;
  await configure("ocrEnabled", true, 2);
  await t.waitFor(async () => assert.ok((await search("scan")).some((p: { resource: { id: string } }) => p.resource.id === id)), { timeout: 15000 });
  assert.deepEqual(await search("Jasperite"), []);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "unavailable" });
  await ok("authorization.protection.set", { resource: { type: "drive.file", id } });
  await configure("ocrEnabled", false, 3);
  online = true;
  await configure("ocrEnabled", true, 4);
  await t.waitFor(async () => assert.ok((await search("scan")).some((p: { revision: string }) => p.revision.endsWith(":protected"))), { timeout: 15000 });
  assert.deepEqual(await search("Jasperite"), []);
  assert.equal(submitted, 1);
  async function uploadPdf(name: string, data: Uint8Array) {
    const pdf = Buffer.from(data);
    const created = await site.call("POST", routes.files, { name, kind: "upload", parentId: null, size: pdf.length, mediaType: "application/pdf" }, owner);
    assert.equal(created.status, 201);
    assert.equal((await site.call("PUT", routes.fileBytes(created.body.id), pdf, { ...owner, "content-type": "application/octet-stream" })).status, 200);
    return created.body.id;
  }
  const plain = await uploadPdf("Three-page source.pdf", knowledgePdf());
  await t.waitFor(async () => assert.ok((await search("Amberite")).length), { timeout: 25000 });
  const [pdfPage] = await search("February"), [scan] = await search("Amberite");
  assert.deepEqual([pdfPage.resource.id, pdfPage.anchor, scan.resource.id, scan.anchor], [plain, { kind: "page", page: 2 }, plain, { kind: "page", page: 3 }]);
  assert.deepEqual(await search("Unrequested"), []);
  assert.deepEqual(postedPages, [null, "3"]);
  const inconsistent = Buffer.from(knowledgePdf(true));
  const imported = await site.call("POST", routes.files, { name: "Imported scan", kind: "upload", parentId: null,
    size: inconsistent.length, mediaType: "image/png" }, owner);
  assert.equal(imported.status, 201);
  assert.equal((await site.call("PUT", routes.fileBytes(imported.body.id), inconsistent, { ...owner, "content-type": "application/octet-stream" })).status, 200);
  await t.waitFor(async () => assert.ok((await search("Imported")).some((p: { resource: { id: string } }) => p.resource.id === imported.body.id)), { timeout: 15000 });
  const masked = await uploadPdf("Redacted source.pdf", knowledgePdf(true));
  await t.waitFor(async () => assert.ok((await search("January")).some((p: { resource: { id: string } }) => p.resource.id === masked)), { timeout: 15000 });
  assert.deepEqual((await search("February")).map((p: { resource: { id: string } }) => p.resource.id), [plain]);
  const redacted = await ok("drive.pdf.read", { id: masked });
  assert.equal(redacted.redacted, true);
  assert.doesNotMatch(JSON.stringify(redacted.pages), /February|Amberite/);
  assert.deepEqual(postedPages, [null, "3"]);
  const damaged = await uploadPdf("Truncated source.pdf", Buffer.from("%PDF-1.7\n1 0 obj"));
  await t.waitFor(async () => assert.ok((await search("Truncated")).some((p: { resource: { id: string } }) => p.resource.id === damaged)), { timeout: 15000 });
  assert.deepEqual(postedPages, [null, "3"]);
  // One searchable page does not mean the other PDFs have finished indexing.
  // Keep the provider response and policy stable for each pass, excluding future outage retries.
  const finishIndexing = () => t.waitFor(async () => {
    const jobs = await site.database.work.tasks.list({ workspace: "default", queue: "knowledge.index",
      states: ["running", "queued", "retrying"], limit: 100 });
    assert.ok(jobs.every(job => job.state !== "running" && job.runAfter > Date.now()));
  }, { timeout: 20000 });
  await finishIndexing();
  await configure("ocrEnabled", false, 5);
  await t.waitFor(async () => assert.ok((await search("February")).length), { timeout: 15000 });
  await finishIndexing();
  assert.deepEqual(await search("Amberite"), []);
  const { region } = await ok("region.assignment.get");
  await ok("admin.setting.change", { key: "region.processRegions", value: [region.id], expectedVersion: 0 });
  const before = requests;
  await configure("ocrEnabled", true, 6);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "unavailable" });
  await t.waitFor(async () => assert.ok((await search("February")).length), { timeout: 15000 });
  await finishIndexing();
  assert.deepEqual(await search("Amberite"), []);
  assert.equal(requests, before, "a restricted region blocks the probe and prevents uploading document bytes");
  pollMode = "malformed";
  await configure("ocrRegion", region.id);
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "ready" });
  await t.waitFor(async () => {
    assert.ok(problemPolls.malformed > 0);
    assert.ok((await search("February")).some((p: { resource: { id: string } }) => p.resource.id === plain));
  }, { timeout: 20000 });
  await finishIndexing();
  const submissions = submitted;
  const refresh = async () => {
    for (const enabled of [false, true]) await ok("admin.indexing.change", { module: "drive", enabled, expectedWorkspace: "default",
      expectedVersion: (await ok("admin.indexing.get", { module: "drive" })).version });
  };
  pollMode = "failed";
  await refresh();
  await t.waitFor(async () => {
    assert.ok(problemPolls.failed > 0);
    assert.ok((await search("February")).length);
  }, { timeout: 20000 });
  await finishIndexing();
  assert.equal(submitted, submissions, "a malformed response is polled again with the saved operation");
  pollMode = "ready";
  await refresh();
  await t.waitFor(async () => assert.ok((await search("Amberite")).some((p: { resource: { id: string } }) => p.resource.id === plain)), { timeout: 20000 });
  await finishIndexing();
  assert.equal(submitted, submissions + 1, "only the terminal operation is replaced");

  // Changing the privacy policy reindexes every source. On embedded SQLite,
  // continuous search requests keep the worker at its foreground limit.
  // Leave an idle window between probes while keeping the same deadline.
  const policyWait = { timeout: 20_000, interval: engine === "sqlite" ? 1_500 : 50 };
  const protectedCount = submitted;
  await ok("admin.setting.change", { key: "models.policy.privateData", value: ["files"], expectedVersion: 0 });
  assert.deepEqual(await ok("knowledge.ocr.test"), { state: "unavailable" });
  assert.deepEqual(await search("Amberite"), []);
  const local = await uploadPdf("Private policy scan.pdf", knowledgePdf());
  await t.waitFor(async () => assert.ok((await search("February")).some((p: { resource: { id: string } }) => p.resource.id === local)), policyWait);
  await finishIndexing();
  assert.equal(submitted, protectedCount, "selectable PDF text stays available without sending the original");
  await ok("admin.setting.change", { key: "models.policy.privateData", value: [], expectedVersion: 1 });
  await t.waitFor(async () => assert.ok((await search("Amberite")).some((p: { resource: { id: string } }) => p.resource.id === local)), policyWait);
});
