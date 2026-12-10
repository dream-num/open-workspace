import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { ServerModule } from "@open-workspace/server-core/module";
import { RESOURCE_LINKS, type ResourceLinks } from "@open-workspace/server-core/resource-links";
import { installed } from "./server.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * LK1 end-to-end API integration tests (CHAT-129, CHAT-135) on SQLite and PostgreSQL:
 *   - Drive and Office resource link declarations register on `RESOURCE_LINKS` when the server starts.
 *   - Authorized owner, editor, and viewer resolve Doc, Sheet (?range=), Slide (?slide=), PDF, and folder links
 *     with owner, activity (savedAt, openedAt, lastEditorName), reader capabilities, cover, and summarize flags.
 *   - EN2-protected files and files carrying a `noDownload` sensitivity label omit `cover`.
 *   - Trashed files return `state: "trashed"` with name for authorized readers and `state: "restricted"` for others.
 *   - Unauthorized readers, nonexistent ids, and cross-organization links return strictly `state: "restricted"`
 *     with zero private metadata leaked.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await new Promise<string[]>((resolve) =>
    createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])),
  );
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});

after(() => stub.stop());

const callerContext = (userId: string, name: string, role: ExecutionContext["role"] = "member", workspace = "default"): ExecutionContext => ({
  workspace,
  actor: { id: userId, name, kind: "person" },
  role,
  scopes: ["read", "write"],
  channel: "page",
  requestId: `req-${userId}`,
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: Drive and Office resource links resolve per-reader cards, covers, protection, labels, models, and strict restricted isolation (LK1; CHAT-129, CHAT-135)`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
    timeout: 120_000,
  }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    let resourceLinks!: ResourceLinks;

    const probe: ServerModule = {
      manifest: {
        id: "lk1probe",
        version: "0.1.0",
        platform: 1,
        testing: true,
        requires: [RESOURCE_LINKS],
      },
      start(_server, services) {
        resourceLinks = services.get(RESOURCE_LINKS);
        return {};
      },
    };

    const { call, capability, database, person, organization } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,models,lk1probe",
      WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, probe]).finally(() => {
      if (pg) t.after(() => pg.stop());
    });

    assert.ok(resourceLinks, "RESOURCE_LINKS must be bound by the server host.");
    const declaredModules = resourceLinks.declarations().map((d) => d.module);
    assert.ok(declaredModules.includes("drive"), "Drive must register its resource link declaration.");
    assert.ok(declaredModules.includes("office"), "Office must register its resource link declaration.");

    await database.accounts.addAdministrator("ada@example.com", Date.now());
    const ada = await person("ada", "owner");
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const bob = await person("bob", "member");
    const carol = await person("carol", "member");
    const dave = await person("dave", "member");
    await organization("other-org", "Other Organization");
    await person("eve", "owner", "other-org");

    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    const createFile = async (kind: string, name: string, saveContent = true, actor: Headers = ada) => {
      const created = await call("POST", "/workspace-api/files", { kind, name, parentId: null }, actor);
      assert.equal(created.status, 201, `POST /workspace-api/files (${kind}): ${JSON.stringify(created.body)}`);
      const id = created.body.id as string;
      if (saveContent) {
        const saved = await call("PUT", `/workspace-api/files/${id}/content`, { content: { id, name }, preview: name }, actor);
        assert.equal(saved.status, 200, `PUT content (${kind}): ${JSON.stringify(saved.body)}`);
      }
      return { id };
    };

    // Create Doc, Sheet, Slide, PDF, Folder, Protected Doc, Labelled Sheet, Trashed Doc, and Private Doc.
    const doc = await createFile("doc", "Quarterly Plan");
    const sheet = await createFile("sheet", "Budget 2027");
    const slide = await createFile("slide", "Board Pitch");
    const pdf = await createFile("pdf", "AuditReport.pdf", false);
    const folder = await ok<{ id: string }>("drive.folder.create", { name: "Engineering Docs" }, ada);
    const protectedDoc = await createFile("doc", "Executive Compensation");
    const labelledSheet = await createFile("sheet", "Customer Export");
    const trashedDoc = await createFile("doc", "Deprecated Spec");
    const privateDoc = await createFile("doc", "Top Secret M&A Memo");

    // Share with Bob (editor on doc/sheet, viewer on slide/pdf/folder/protected/labelled/trashed) and Carol (viewer on doc).
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "carol" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: sheet.id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada);
    await ok("drive.access.grant", { id: slide.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: pdf.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: folder.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: protectedDoc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: labelledSheet.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
    await ok("drive.access.grant", { id: trashedDoc.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

    // Record Bob opening `doc` (`openedAt` mark) and Bob editing `doc` (records latest version for `lastEditorName`).
    const openedTs = 1_760_000_000_000;
    const openMarkRes = await call("PATCH", `/workspace-api/files/${doc.id}`, { openedAt: openedTs }, bob);
    assert.equal(openMarkRes.status, 200, JSON.stringify(openMarkRes.body));
    const bobEditRes = await call("PUT", `/workspace-api/files/${doc.id}/content`, { content: { id: doc.id, rev: 2 }, preview: "Bob edited" }, bob);
    assert.equal(bobEditRes.status, 200, JSON.stringify(bobEditRes.body));

    // Protect `protectedDoc` (EN2).
    await ok("authorization.protection.set", {
      resource: { type: "drive.file", id: protectedDoc.id },
      reverifyHours: 1,
      approvers: "administrators",
    }, ada);

    // Create & attach a `noDownload` sensitivity label on `labelledSheet`.
    const noDlLabel = await ok<{ id: string }>("drive.label.definition.create", {
      name: "No Preview / No Download",
      description: "Blocks exports and card previews",
      rules: { noDownload: true },
    }, ada);
    await ok("drive.file.label.set", { id: labelledSheet.id, labelId: noDlLabel.id }, ada);

    // Trash `trashedDoc`.
    const trashRes = await call("PATCH", `/workspace-api/files/${trashedDoc.id}`, { trashedAt: Date.now() }, ada);
    assert.equal(trashRes.status, 200, JSON.stringify(trashRes.body));

    // Parse Drive & Office links carrying range, slide, and heading targets.
    const docLink = resourceLinks.parse(`${PAGE}/#/docs/${doc.id}?heading=Overview`, "default")!;
    const sheetLink = resourceLinks.parse(`${PAGE}/#/sheets/${sheet.id}?range=Sheet1!A1:B2`, "default")!;
    const fileRangeLink = resourceLinks.parse(`${PAGE}/#/file/${sheet.id}?range=B2`, "default")!;
    const slideLink = resourceLinks.parse(`${PAGE}/#/slides/${slide.id}?slide=2`, "default")!;
    const pdfLink = resourceLinks.parse(`${PAGE}/d/${pdf.id}`, "default")!;
    const folderLink = resourceLinks.parse(`${PAGE}/#/drive/folder/${folder.id}`, "default")!;
    const protectedLink = resourceLinks.parse(`${PAGE}/d/${protectedDoc.id}`, "default")!;
    const labelledLink = resourceLinks.parse(`${PAGE}/d/${labelledSheet.id}`, "default")!;
    const trashedLink = resourceLinks.parse(`${PAGE}/d/${trashedDoc.id}`, "default")!;
    const privateLink = resourceLinks.parse(`${PAGE}/d/${privateDoc.id}`, "default")!;
    const missingLink = resourceLinks.parse(`${PAGE}/d/nonexistent-lk1-id`, "default")!;

    assert.deepEqual(docLink.target, { heading: "Overview" });
    assert.deepEqual(sheetLink.target, { range: "Sheet1!A1:B2" });
    assert.deepEqual(fileRangeLink.target, { range: "B2" });
    assert.deepEqual(slideLink.target, { slide: "2" });
    assert.equal(folderLink.ref.type, "drive.folder");

    // Before any AI model is configured, `summarize` must be false.
    const bobCtx = callerContext("bob", "bob", "member", "default");
    const preModelCards = await resourceLinks.resolve(bobCtx, [
      docLink,
      sheetLink,
      slideLink,
      pdfLink,
      folderLink,
      protectedLink,
      labelledLink,
      trashedLink,
      privateLink,
      missingLink,
    ]);

    const [docCard, sheetCard, slideCard, pdfCard, folderCard, protectedCard, labelledCard, trashedCard, privateCard, missingCard] = preModelCards;

    assert.equal(docCard?.state, "ok");
    if (docCard?.state === "ok") {
      assert.equal(docCard.kind, "doc");
      assert.equal(docCard.name, "Quarterly Plan");
      assert.deepEqual(docCard.target, { heading: "Overview" });
      assert.equal(docCard.owner.id, "ada");
      assert.equal(docCard.owner.name, "ada");
      assert.equal(docCard.owner.isCaller, false);
      assert.equal(docCard.activity.openedAt, openedTs);
      assert.equal(docCard.activity.lastEditorName, "bob");
      assert.ok(docCard.activity.savedAt > 0);
      assert.deepEqual(docCard.reader, { role: "editor", canShare: true, canManage: false });
      assert.equal(docCard.cover && "unit" in docCard.cover ? docCard.cover.unit : undefined, "doc");
      assert.equal(docCard.summarize, false);
    }

    assert.equal(sheetCard?.state, "ok");
    if (sheetCard?.state === "ok") {
      assert.equal(sheetCard.kind, "sheet");
      assert.equal(sheetCard.name, "Budget 2027");
      assert.deepEqual(sheetCard.target, { range: "Sheet1!A1:B2" });
      assert.equal(sheetCard.cover && "unit" in sheetCard.cover ? sheetCard.cover.unit : undefined, "sheet");
      assert.deepEqual(sheetCard.reader, { role: "editor", canShare: true, canManage: false });
      assert.equal(sheetCard.summarize, false);
    }

    assert.equal(slideCard?.state, "ok");
    if (slideCard?.state === "ok") {
      assert.equal(slideCard.kind, "slide");
      assert.equal(slideCard.name, "Board Pitch");
      assert.deepEqual(slideCard.target, { slide: "2" });
      assert.equal(slideCard.cover && "unit" in slideCard.cover ? slideCard.cover.unit : undefined, "slide");
      assert.equal(slideCard.cover && "whole" in slideCard.cover ? slideCard.cover.whole : undefined, true);
      assert.deepEqual(slideCard.reader, { role: "viewer", canShare: false, canManage: false });
    }

    assert.equal(pdfCard?.state, "ok");
    if (pdfCard?.state === "ok") {
      assert.equal(pdfCard.kind, "pdf");
      assert.equal(pdfCard.name, "AuditReport.pdf");
      assert.equal(pdfCard.cover && "unit" in pdfCard.cover ? pdfCard.cover.unit : undefined, "doc");
    }

    assert.equal(folderCard?.state, "ok");
    if (folderCard?.state === "ok") {
      assert.equal(folderCard.kind, "folder");
      assert.equal(folderCard.name, "Engineering Docs");
      assert.equal(folderCard.cover, undefined);
      assert.equal(folderCard.summarize, false);
    }

    // EN2-protected doc omits cover and sets summarize: false.
    assert.equal(protectedCard?.state, "ok");
    if (protectedCard?.state === "ok") {
      assert.equal(protectedCard.name, "Executive Compensation");
      assert.equal(protectedCard.cover, undefined);
      assert.equal(protectedCard.summarize, false);
    }

    // Sensitivity-labelled (`noDownload`) sheet omits cover.
    assert.equal(labelledCard?.state, "ok");
    if (labelledCard?.state === "ok") {
      assert.equal(labelledCard.name, "Customer Export");
      assert.equal(labelledCard.cover, undefined);
    }

    // Trashed doc returns state "trashed" with name for authorized reader.
    assert.equal(trashedCard?.state, "trashed");
    if (trashedCard?.state === "trashed") {
      assert.equal(trashedCard.name, "Deprecated Spec");
    }

    // Unauthorized reader & nonexistent id return strictly state: "restricted" with zero private fields leaked.
    assert.deepEqual(privateCard, {
      ref: { workspace: "default", type: "drive.file", id: privateDoc.id },
      url: `${PAGE}/d/${privateDoc.id}`,
      state: "restricted",
      canRequestAccess: true,
    });
    assert.equal(JSON.stringify(privateCard).includes("Top Secret"), false);
    assert.deepEqual(missingCard, {
      ref: { workspace: "default", type: "drive.file", id: "nonexistent-lk1-id" },
      url: `${PAGE}/d/nonexistent-lk1-id`,
      state: "restricted",
      canRequestAccess: true,
    });

    // Carol (viewer) sees viewer reader capabilities on doc, and Dave (unauthorized) sees strictly restricted on all links.
    const [carolDoc] = await resourceLinks.resolve(callerContext("carol", "carol"), [docLink]);
    assert.equal(carolDoc?.state, "ok");
    if (carolDoc?.state === "ok") {
      assert.deepEqual(carolDoc.reader, { role: "viewer", canShare: false, canManage: false });
    }

    const daveCards = await resourceLinks.resolve(callerContext("dave", "dave"), [docLink, sheetLink, trashedLink, folderLink]);
    for (const card of daveCards) {
      assert.equal(card.state, "restricted");
      assert.equal("name" in card, false);
      assert.equal("cover" in card, false);
      assert.equal("owner" in card, false);
      assert.equal("activity" in card, false);
      assert.equal("kind" in card, false);
      assert.equal(JSON.stringify(card).includes("Quarterly Plan"), false);
      assert.equal(JSON.stringify(card).includes("Budget 2027"), false);
      assert.equal(JSON.stringify(card).includes("Deprecated Spec"), false);
    }

    // Cross-organization caller (`eve` in `other-org`) gets strictly restricted without `canRequestAccess`.
    const [crossOrgDrive, crossOrgOffice] = await resourceLinks.resolve(
      callerContext("eve", "eve", "owner", "other-org"),
      [docLink, sheetLink],
    );
    assert.deepEqual(crossOrgDrive, {
      ref: docLink.ref,
      target: { heading: "Overview" },
      url: docLink.url,
      state: "restricted",
    });
    assert.deepEqual(crossOrgOffice, {
      ref: sheetLink.ref,
      target: { range: "Sheet1!A1:B2" },
      url: sheetLink.url,
      state: "restricted",
    });

    // Configure an AI model connection -> `summarize` turns true for readable non-protected files,
    // while staying false for folders and protected files.
    const conn = await ok<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "Stand-in",
      address: stub.url,
      key: KEY,
    }, ada);
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: conn.id }, ada)).ok, true);

    const [adaDoc, adaFolder, adaProtected] = await resourceLinks.resolve(
      callerContext("ada", "ada", "owner", "default"),
      [docLink, folderLink, protectedLink],
    );
    assert.equal(adaDoc?.state, "ok");
    if (adaDoc?.state === "ok") {
      assert.equal(adaDoc.owner.isCaller, true);
      assert.deepEqual(adaDoc.reader, { role: "manager", canShare: true, canManage: true });
      assert.equal(adaDoc.summarize, true);
    }
    assert.equal(adaFolder?.state, "ok");
    if (adaFolder?.state === "ok") {
      assert.equal(adaFolder.summarize, false);
    }
    assert.equal(adaProtected?.state, "ok");
    if (adaProtected?.state === "ok") {
      assert.equal(adaProtected.cover, undefined);
      assert.equal(adaProtected.summarize, false);
    }
  });
}
